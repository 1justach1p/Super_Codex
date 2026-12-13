import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Attachment, Bootstrap, EngineStatus, PermissionMode, Provider, RemoteInfo, Schedule, SessionKind, Settings, ThreadSnapshot } from '../shared/types.ts';
import type { Auth } from './auth.ts';
import { describeError, generateCommitMessage } from './engines/native/engine.ts';
import * as fsapi from './fsapi.ts';
import * as git from './git.ts';
import { HANDLED, Router, mimeFor, readBody, sendFileStream } from './http.ts';
import type { SseHub } from './http.ts';
import { appVersion, dataDir, webBuildId } from './paths.ts';
import { registerImportRoutes } from './importers/routes.ts';
import type { McpManager } from './mcp/manager.ts';
import { installedFonts } from './fonts.ts';
import { exportFileName, langOf, threadMarkdown } from './transcript.ts';
import { mediaType, resolveMediaPath, sendMedia } from './media.ts';
import { registerMcpRoutes } from './mcp/routes.ts';
import { registerProviderAccountRoutes } from './providers/accounts/manager.ts';
import type { ProviderAccountManager } from './providers/accounts/manager.ts';
import { applyImport, currentInCcSwitch, previewImport } from './providers/ccswitch.ts';
import { PRESETS } from './providers/presets.ts';
import { externalRuntimeOf, isNativeType } from './providers/registry.ts';
import { registerProviderToolRoutes } from './providers/routes.ts';
import { redactSecrets } from './providers/tools/draft.ts';
import type { Runtime } from './runtime.ts';
import { searchTranscripts } from './search.ts';
import { listCommands } from './skills.ts';
import type { ProxyInUse } from './sysproxy.ts';
import { transcribe } from './transcribe.ts';
import { HttpError, errMessage, expandHome, isInside, localIPs, newId } from './util.ts';

/** Official-CLI runtimes (Codex, Claude Code, ACP agents): status and account actions. */
export interface EngineControl {
  statuses(): EngineStatus[];
  refresh(opts?: { probe?: boolean }): Promise<EngineStatus[]>;
  login(id: string, method?: string): Promise<EngineStatus>;
  cancelLogin(id: string): Promise<EngineStatus>;
  logout(id: string): Promise<EngineStatus>;
}

export interface SchedulerControl {
  list(): Schedule[];
  create(input: Partial<Schedule>): Schedule;
  update(id: string, patch: Partial<Schedule>): Schedule;
  remove(id: string): void;
  runNow(id: string): Promise<void>;
}

export interface ApiDeps {
  runtime: Runtime;
  auth: Auth;
  sse: SseHub;
  engines: EngineControl;
  scheduler: SchedulerControl;
  /** MCP servers offered to the built-in engine; absent in setups that do not use them (tests). */
  mcp?: McpManager;
  providerAccounts: ProviderAccountManager;
  /** Current listening port (may differ from the configured one when that was taken). */
  port(): number;
  https: boolean;
  /** Started with --port / --host: the network setting does not move the server (see `RemoteInfo.pinned`). */
  pinnedAddress?: boolean;
  relisten(): Promise<void>;
  /** The outbound route in effect, for the settings page. */
  proxy?(): ProxyInUse | Promise<ProxyInUse>;
}

const IMAGE_TYPES = /^image\/(png|jpe?g|gif|webp)$/;

/**
 * A network path (`\\host\share`, `//host/share`, `\\?\…`, `\\.\…`). Merely looking at one makes
 * Windows connect to that host and offer it the user's credentials, so it is refused before
 * anything touches the file system, whoever asks.
 */
function assertNotNetworkPath(p: string | undefined | null): void {
  if (p && /^\s*[\\/]{2}/.test(p)) throw new HttpError(400, 'Network paths are not supported', 'NETWORK_PATH');
}

/** Names Windows keeps for devices (`con.txt` is the console, whatever its extension). */
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Pages and drawings from attachments and workspaces must not run as the app's origin. */
const INERT = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox";

/** A session is one of two kinds; anything else a client sends is not stored. */
function permissionModeOf(v: unknown): PermissionMode | undefined {
  return v === 'readonly' || v === 'ask' || v === 'auto' || v === 'full' ? v : undefined;
}

function sessionKind(v: unknown): SessionKind | undefined {
  return v === 'coding' || v === 'chat' ? v : undefined;
}

export function buildApi(d: ApiDeps): Router {
  const r = new Router();
  const { runtime, auth, sse } = d;
  const { store, registry, usage } = runtime;

  const workspace = (id: string) => {
    const ws = store.workspaces.get(id);
    if (!ws) throw new HttpError(404, 'Workspace not found');
    return ws;
  };
  const thread = (id: string) => {
    const th = store.threads.get(id);
    if (!th) throw new HttpError(404, 'Thread not found');
    return th;
  };

  // ───────────── auth / pairing (reachable before a device is authorised) ─────────────

  r.get(
    '/api/auth/status',
    (c) => {
      const a = auth.check(c.req);
      return { authorized: a.authorized, local: a.local, device: a.device?.name, version: appVersion(), hostname: os.hostname() };
    },
    { open: true },
  );

  r.post(
    '/api/auth/pair',
    (c) => {
      const a = auth.check(c.req);
      if (!a.hostOk) throw new HttpError(403, 'Unknown host');
      auth.assertSameOrigin(c.req);
      const { device, cookie } = auth.pair({ code: c.body?.code, token: c.body?.token, name: c.body?.name, userAgent: String(c.req.headers['user-agent'] ?? ''), ip: a.ip });
      c.res.setHeader('set-cookie', cookie);
      return { ok: true, device };
    },
    { open: true },
  );

  r.post('/api/auth/logout', (c) => {
    if (c.device) {
      auth.revoke(c.device.id);
      sse.closeDevice(c.device.id);
    }
    c.res.setHeader('set-cookie', auth.clearCookie());
    return { ok: true };
  });

  // ───────────── bootstrap & live events ─────────────

  const webBuild = webBuildId();
  r.get('/api/bootstrap', (c): Bootstrap => {
    return {
      version: appVersion(),
      webBuild,
      platform: process.platform,
      hostname: os.hostname(),
      home: os.homedir(),
      dataDir: dataDir(),
      local: c.local,
      deviceName: c.device?.name,
      settings: store.publicSettings(),
      workspaces: [...store.workspaces.values()].sort((a, b) => a.order - b.order),
      sessions: [...store.sessions.values()],
      threads: [...store.threads.values()],
      providers: registry.publicList(),
      engines: d.engines.statuses(),
      usage: usage.summary(),
      schedules: d.scheduler.list(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  });

  r.get('/api/events', (c) => {
    sse.open(c.req, c.res, { local: c.local, deviceId: c.device?.id, clientId: c.query.get('client') ?? undefined });
    return HANDLED;
  });

  r.post('/api/events/subscribe', (c) => {
    sse.subscribe(String(c.body?.clientId ?? ''), Array.isArray(c.body?.threadIds) ? c.body.threadIds.map(String) : []);
    return { ok: true };
  });

  // ───────────── settings ─────────────

  r.get('/api/proxy', async () => (await d.proxy?.()) ?? { source: 'none' });

  r.patch('/api/settings', async (c) => {
    const before = store.settings.lan;
    if (!c.local && c.body?.lan?.port !== undefined && c.body.lan.port !== before.port) throw new HttpError(403, 'Change the port from the host computer.');
    const next = store.updateSettings((c.body ?? {}) as Partial<Settings>);
    if (next.lan.port !== before.port) {
      try {
        await d.relisten();
        c.res.setHeader('x-super-codex-port', d.port());
      } catch (e) {
        if (store.settings.lan === next.lan) store.updateSettings({ lan: before });
        throw e;
      }
    } else if (next.lan.enabled !== before.enabled) void d.relisten().catch((e) => console.error('[server]', errMessage(e)));
    return store.publicSettings();
  });

  // ───────────── workspaces ─────────────

  r.post('/api/workspaces', async (c) => {
    assertNotNetworkPath(String(c.body?.path ?? ''));
    const p = path.resolve(expandHome(String(c.body?.path ?? '').trim()));
    if (!c.body?.path) throw new HttpError(400, 'A folder path is required');
    assertNotNetworkPath(p);
    if (c.body?.create) await fsp.mkdir(p, { recursive: true });
    const st = await fsp.stat(p).catch(() => null);
    if (!st?.isDirectory()) throw new HttpError(400, `Not a folder: ${p}`);
    return store.createWorkspace(p, c.body?.name);
  });

  r.patch('/api/workspaces/:id', (c) => {
    const ws = workspace(c.params.id);
    for (const k of ['name', 'color', 'collapsed', 'order'] as const) if (c.body?.[k] !== undefined) (ws as unknown as Record<string, unknown>)[k] = c.body[k];
    store.putWorkspace(ws);
    // A project's worktrees go by its name and colour.
    for (const child of runtime.worktrees.children(ws.id)) {
      if (child.name === ws.name && child.color === ws.color) continue;
      child.name = ws.name;
      child.color = ws.color;
      store.putWorkspace(child);
    }
    return ws;
  });

  // Managed worktrees (Codex's Local / Worktree): see `worktrees.ts`.
  r.post('/api/workspaces/:id/worktree/branch', (c) => runtime.branchWorktree(c.params.id, String(c.body?.name ?? '')));
  r.post('/api/workspaces/:id/worktree/restore', (c) => runtime.restoreWorktree(c.params.id));
  r.post('/api/workspaces/:id/worktree/remove', (c) => runtime.removeWorktree(c.params.id));
  r.get('/api/ws/:id/git/branches', (c) => runtime.worktrees.branches(runtime.worktrees.projectOf(workspace(c.params.id))));

  r.del('/api/workspaces/:id', async (c) => {
    workspace(c.params.id);
    await runtime.deleteWorkspace(c.params.id);
    return { ok: true };
  });

  r.get('/api/fs/browse', (c) => {
    assertNotNetworkPath(c.query.get('path'));
    return fsapi.browse(c.query.get('path') ?? undefined);
  });
  r.post('/api/fs/mkdir', async (c) => {
    assertNotNetworkPath(String(c.body?.parent ?? ''));
    return { path: await fsapi.makeDir(String(c.body?.parent ?? ''), String(c.body?.name ?? '')) };
  });

  // ───────────── sessions ─────────────

  r.post('/api/sessions', (c) => {
    workspace(String(c.body?.workspaceId ?? ''));
    const effort = typeof c.body?.effort === 'string' || c.body?.effort === null ? c.body.effort : undefined;
    const permissionMode = permissionModeOf(c.body?.permissionMode);
    const opts = { kind: sessionKind(c.body?.kind), model: c.body?.model, effort, permissionMode };
    // In a new worktree of the project, from a branch of the user's choice.
    if (c.body?.worktree) return runtime.createWorktreeSession(c.body.workspaceId, { ...opts, base: typeof c.body.worktree.base === 'string' && c.body.worktree.base ? c.body.worktree.base : undefined });
    return runtime.createSession(c.body.workspaceId, opts);
  });

  r.post('/api/sessions/:id/handoff', (c) => {
    const to = c.body?.to === 'local' ? 'local' : c.body?.to === 'worktree' ? 'worktree' : null;
    if (!to) throw new HttpError(400, 'Unknown operation');
    return runtime.handOff(c.params.id, to, { carry: c.body?.carry === 'copy' ? 'copy' : 'move', discard: !!c.body?.discard });
  });

  r.patch('/api/sessions/:id', (c) => {
    const se = store.sessions.get(c.params.id);
    if (!se) throw new HttpError(404, 'Session not found');
    if (typeof c.body?.title === 'string') {
      se.title = c.body.title.trim().slice(0, 200);
      se.titleLocked = true;
    }
    const archiving = c.body?.archived === true && !se.archived;
    for (const k of ['archived', 'pinned'] as const) if (c.body?.[k] !== undefined) se[k] = !!c.body[k];
    // As in Codex, an archived conversation's worktree is deleted (after a snapshot).
    if (archiving) void runtime.onArchived(se);
    if (c.body?.kind !== undefined) se.kind = sessionKind(c.body.kind) ?? se.kind;
    if (typeof c.body?.activeThreadId === 'string' && se.threadIds.includes(c.body.activeThreadId)) se.activeThreadId = c.body.activeThreadId;
    if (Array.isArray(c.body?.threadIds)) {
      // A reordering only: the same tabs, each once (a repeated id would push another tab out).
      const next = [...new Set((c.body.threadIds as unknown[]).map(String))].filter((id) => se.threadIds.includes(id));
      if (next.length === se.threadIds.length) se.threadIds = next;
    }
    store.putSession(se);
    return se;
  });

  r.del('/api/sessions/:id', async (c) => {
    await runtime.deleteSession(c.params.id);
    return { ok: true };
  });

  r.post('/api/sessions/:id/threads', (c) => runtime.createThread(c.params.id, { model: c.body?.model }));

  // ───────────── threads ─────────────

  r.get('/api/threads/:id', async (c): Promise<ThreadSnapshot> => {
    thread(c.params.id);
    const items = await store.getItems(c.params.id);
    // Taken in one tick with the number of the last event they include: the items are live
    // objects that streamed text keeps changing, so they are copied here, not when the answer
    // is written out (later, and after compression).
    return { thread: { ...thread(c.params.id) }, items: items.map((it) => ({ ...it })), seq: sse.seqOf(c.params.id), server: sse.serverId };
  });

  r.patch('/api/threads/:id', (c) => runtime.updateThread(c.params.id, c.body ?? {}));

  r.del('/api/threads/:id', async (c) => {
    thread(c.params.id);
    await runtime.deleteThread(c.params.id);
    return { ok: true };
  });

  r.post('/api/threads/:id/messages', (c) => {
    const attachments: Attachment[] = Array.isArray(c.body?.attachments) ? c.body.attachments : [];
    // Engines read an attachment from its path.
    for (const a of attachments) assertNotNetworkPath(typeof a?.path === 'string' ? a.path : undefined);
    // `mode: 'queue'`: after the running turn rather than into it.
    return runtime.sendMessage(c.params.id, { text: String(c.body?.text ?? ''), attachments, mode: c.body?.mode === 'queue' ? 'queue' : 'steer' });
  });

  // Codex's `/goal edit`: a new objective for the standing goal.
  r.post('/api/threads/:id/goal', (c) => runtime.editGoal(c.params.id, String(c.body?.objective ?? '')));
  r.post('/api/threads/:id/interrupt', async (c) => {
    await runtime.interrupt(c.params.id);
    return { ok: true };
  });

  r.post('/api/threads/:id/approvals/:approvalId', async (c) => {
    const decision = c.body?.decision;
    if (!['allow', 'allow_session', 'allow_always', 'deny'].includes(decision)) throw new HttpError(400, 'Invalid decision');
    await runtime.resolveApproval(c.params.id, c.params.approvalId, { decision, optionId: c.body?.optionId, answers: c.body?.answers }, c.device?.name ?? (c.local ? 'this computer' : undefined));
    return { ok: true };
  });

  r.post('/api/threads/:id/fork', (c) => runtime.forkThread(c.params.id, c.body?.itemId));
  // The conversation as Markdown (Codex's /export): to download, or to copy.
  r.get('/api/threads/:id/export', async (c) => {
    const th = store.threads.get(c.params.id);
    if (!th) throw new HttpError(404, 'Thread not found');
    const md = threadMarkdown(th, await store.getItems(th.id), { session: store.sessions.get(th.sessionId), workspace: store.workspaces.get(th.workspaceId) }, { lang: langOf(c.query.get('lang')), tools: c.query.get('tools') !== '0' });
    const headers: Record<string, string> = { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    if (c.query.get('download') === '1') {
      const name = exportFileName(th.title || store.sessions.get(th.sessionId)?.title || '');
      headers['content-disposition'] = `attachment; filename="conversation.md"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    c.res.writeHead(200, headers);
    c.res.end(md);
    return HANDLED;
  });
  // Files changed since just before a message: preview, then put them back.
  r.get('/api/threads/:id/checkpoint', (c) => runtime.checkpoint(c.params.id, c.query.get('itemId') ?? ''));
  r.post('/api/threads/:id/restore', (c) => runtime.restoreCode(c.params.id, String(c.body?.itemId ?? '')));

  r.post('/api/threads/:id/compact', (c) => {
    void runtime.compact(c.params.id).catch(() => {});
    return { ok: true };
  });

  // The stop button on one running tool call (the turn goes on).
  r.post('/api/threads/:id/items/:itemId/stop', (c) => runtime.stopItem(c.params.id, c.params.itemId));
  // A queued message sent now: into the running turn, or as the next one.
  r.post('/api/threads/:id/queued/:queuedId/send', (c) => runtime.sendQueuedNow(c.params.id, c.params.queuedId));
  r.del('/api/threads/:id/queued/:queuedId', (c) => {
    // A successful DELETE lets the composer restore the draft. A turn (or another
    // device) may already have claimed it, so this is not an idempotent success.
    const th = thread(c.params.id);
    if (!th.queued.some((q) => q.id === c.params.queuedId)) throw new HttpError(409, 'This message is no longer queued', 'NOT_QUEUED');
    runtime.removeQueued(th.id, c.params.queuedId);
    return { ok: true };
  });

  r.get('/api/threads/:id/commands', async (c) => listCommands(workspace(thread(c.params.id).workspaceId).path));
  // For a conversation that does not exist yet (the start page of a workspace).
  r.get('/api/workspaces/:id/commands', async (c) => listCommands(workspace(c.params.id).path));

  // ───────────── attachments ─────────────

  r.post(
    '/api/upload',
    async (c) => {
      let name =
        path
          .basename(String(c.query.get('name') ?? 'file'))
          .replace(/[^\w.\- ()\[\]一-鿿À-ɏ]/g, '_')
          .slice(0, 120)
          // Windows drops trailing dots and spaces, and gives device names to the device.
          .replace(/[. ]+$/, '') || 'file';
      if (RESERVED_NAME.test(name)) name = `_${name}`;
      const mediaType = String(c.req.headers['content-type'] ?? 'application/octet-stream').split(';')[0];
      const buf = await readBody(c.req, 40 * 1024 * 1024);
      if (!buf.length) throw new HttpError(400, 'Empty upload');
      const id = newId('at');
      const dir = dataDir('attachments', id);
      await fsp.mkdir(dir, { recursive: true });
      const file = path.join(dir, name);
      await fsp.writeFile(file, buf);
      const att: Attachment = { id, kind: IMAGE_TYPES.test(mediaType) ? 'image' : 'file', name, mediaType, size: buf.length, url: `/api/attachments/${id}/${encodeURIComponent(name)}`, path: file };
      return att;
    },
    { raw: true },
  );

  // Dictation fallback: the page records audio and we transcribe it through a provider.
  r.post(
    '/api/transcribe',
    async (c) => {
      const mediaType = String(c.req.headers['content-type'] ?? 'audio/webm').split(';')[0];
      const audio = await readBody(c.req, 25 * 1024 * 1024);
      if (audio.length < 200) throw new HttpError(400, 'The recording is empty');
      const lang = (c.query.get('lang') ?? '').slice(0, 5).toLowerCase() || undefined;
      return transcribe(registry, store.settings, audio, mediaType, lang);
    },
    { raw: true },
  );

  r.get('/api/attachments/:id/:name', async (c) => {
    if (!/^at_[\w-]+$/.test(c.params.id)) throw new HttpError(400, 'Bad attachment id');
    const file = path.join(dataDir('attachments', c.params.id), path.basename(c.params.name));
    const st = await fsp.stat(file).catch(() => null);
    if (!st?.isFile()) throw new HttpError(404, 'Not found');
    c.res.writeHead(200, { 'content-type': mimeFor(file), 'content-length': st.size, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff', 'content-security-policy': INERT });
    sendFileStream(fs.createReadStream(file), c.res);
    return HANDLED;
  });

  /**
   * A file a conversation refers to by its path on the host (an attachment, a link in an answer),
   * read for a preview as the file viewer reads workspace files. Attachments and files in a
   * workspace are open to every paired device; anything else only to this computer.
   */
  r.get('/api/hostfile', async (c) => {
    const raw = c.query.get('path') ?? '';
    const root = store.workspaces.get(c.query.get('ws') ?? '')?.path;
    assertNotNetworkPath(raw);
    assertNotNetworkPath(root);
    const file = resolveMediaPath(raw, root, os.homedir());
    assertNotNetworkPath(file);
    const allowed = isInside(dataDir('attachments'), file) || [...store.workspaces.values()].some((w) => isInside(w.path, file));
    if (!allowed && !c.local) throw new HttpError(403, 'This file is outside the workspaces', 'OUTSIDE_WORKSPACES');
    return fsapi.readFile(path.dirname(file), path.basename(file));
  });

  // ───────────── workspace files ─────────────

  r.get('/api/ws/:id/tree', (c) => fsapi.listDir(workspace(c.params.id).path, c.query.get('path') ?? '', { hidden: c.query.get('hidden') !== '0' }));
  r.get('/api/ws/:id/file', (c) => fsapi.readFile(workspace(c.params.id).path, c.query.get('path') ?? ''));
  r.put('/api/ws/:id/file', async (c) => {
    const ws = workspace(c.params.id);
    const out = await fsapi.writeFile(ws.path, String(c.body?.path ?? ''), String(c.body?.content ?? ''), c.body?.mtime);
    runtime.scheduleGitRefresh(ws, 100);
    return out;
  });
  r.post('/api/ws/:id/fs', async (c) => {
    const ws = workspace(c.params.id);
    const op = c.body?.op;
    if (op === 'create') await fsapi.create(ws.path, String(c.body.path ?? ''), !!c.body.dir);
    else if (op === 'rename') await fsapi.rename(ws.path, String(c.body.from ?? ''), String(c.body.to ?? ''));
    else if (op === 'delete') await fsapi.remove(ws.path, String(c.body.path ?? ''));
    else throw new HttpError(400, 'Unknown operation');
    runtime.scheduleGitRefresh(ws, 100);
    return { ok: true };
  });
  r.get('/api/ws/:id/raw', async (c) => {
    const file = fsapi.inWorkspace(workspace(c.params.id).path, c.query.get('path') ?? '');
    const st = await fsp.stat(file).catch(() => null);
    if (!st?.isFile()) throw new HttpError(404, 'Not found');
    c.res.writeHead(200, { 'content-type': mimeFor(file), 'content-length': st.size, 'cache-control': 'no-cache', 'x-content-type-options': 'nosniff', 'content-security-policy': INERT });
    sendFileStream(fs.createReadStream(file), c.res);
    return HANDLED;
  });
  r.get('/api/ws/:id/files', (c) => fsapi.searchFiles(workspace(c.params.id).path, c.query.get('q') ?? ''));

  // Media a conversation shows (a song or clip the agent made, a picture), streamed so the player
  // can seek. Inside a workspace it is served to every paired device; elsewhere on the disk only
  // to this computer itself.
  // The font families installed on this computer, for the font picker in Settings.
  r.get('/api/fonts', async (c) => ({ fonts: await installedFonts(c.query.get('refresh') === '1').catch(() => []) }));

  r.get('/api/media', async (c) => {
    const root = store.workspaces.get(c.query.get('ws') ?? '')?.path;
    assertNotNetworkPath(c.query.get('path'));
    assertNotNetworkPath(root);
    const file = resolveMediaPath(c.query.get('path') ?? '', root, os.homedir());
    assertNotNetworkPath(file);
    const type = mediaType(file);
    if (!type) throw new HttpError(415, 'Not a media file', 'NOT_MEDIA');
    const inside = [...store.workspaces.values()].some((w) => isInside(w.path, file));
    if (!inside && !c.local) throw new HttpError(403, 'This file is outside the workspaces', 'OUTSIDE_WORKSPACES');
    await sendMedia(c.req, c.res, file, type);
    return HANDLED;
  });

  // ───────────── git ─────────────

  r.get('/api/ws/:id/git/status', (c) => git.status(workspace(c.params.id).path));
  r.get('/api/ws/:id/git/diff', async (c) => ({ diff: await git.diffFile(workspace(c.params.id).path, c.query.get('path') ?? '', { staged: c.query.get('staged') === '1', from: c.query.get('from') || undefined }) }));
  r.post('/api/ws/:id/git/commit', async (c) => {
    const ws = workspace(c.params.id);
    const out = await git.commit(ws.path, String(c.body?.message ?? ''), { files: Array.isArray(c.body?.files) && c.body.files.length ? c.body.files : undefined, push: !!c.body?.push });
    runtime.scheduleGitRefresh(ws, 50);
    return out;
  });
  r.post('/api/ws/:id/git/init', async (c) => {
    const ws = workspace(c.params.id);
    await git.init(ws.path);
    runtime.scheduleGitRefresh(ws, 50);
    return { ok: true };
  });
  r.post('/api/ws/:id/git/discard', async (c) => {
    const ws = workspace(c.params.id);
    await git.discard(ws.path, String(c.body?.path ?? ''), c.body?.status);
    runtime.scheduleGitRefresh(ws, 50);
    return { ok: true };
  });
  r.post('/api/ws/:id/git/stage', async (c) => {
    const ws = workspace(c.params.id);
    await git.stage(ws.path, String(c.body?.path ?? ''), c.body?.staged !== false);
    runtime.scheduleGitRefresh(ws, 50);
    return { ok: true };
  });
  r.post('/api/ws/:id/git/message', async (c) => {
    const ws = workspace(c.params.id);
    // Prefer the configured utility model, then the given thread's model, then any usable API model.
    const candidates = [store.settings.utilityModel, c.body?.model, store.settings.defaultModel, registry.defaultModel()];
    const resolved = candidates.map((m) => registry.resolve(m)).find((x) => x && isNativeType(x.provider.type) && registry.engineOf(x.provider) === 'native');
    if (!resolved) throw new HttpError(400, 'No API-based model is configured to write commit messages.', 'NO_MODEL');
    const diff = await git.diffAll(ws.path, Array.isArray(c.body?.files) && c.body.files.length ? c.body.files : undefined);
    if (!diff.trim()) throw new HttpError(400, 'There are no changes to describe.');
    try {
      return { message: await generateCommitMessage(resolved, store.settings, diff, await git.recentSubjects(ws.path), runtime.auxUsage(resolved)) };
    } catch (e) {
      throw new HttpError(502, describeError(e));
    }
  });

  // ───────────── providers ─────────────

  // Feature modules register their own routes (static paths, so they go before the `:id` routes).
  registerProviderToolRoutes(r, { runtime });
  registerProviderAccountRoutes(r, d.providerAccounts);
  registerImportRoutes(r, { runtime });
  if (d.mcp) registerMcpRoutes(r, { runtime, mcp: d.mcp });

  r.get('/api/providers/presets', () => PRESETS);
  // Adding a provider that runs through an outside client, or pointing an endpoint at one, is the
  // user asking for that client: it is switched on with it (and stays off for everyone who never asks).
  const optIn = (p: Provider): Provider => {
    const ext = externalRuntimeOf(p);
    const on = store.settings.externalRuntimes ?? [];
    if (ext && !on.includes(ext)) store.updateSettings({ externalRuntimes: [...on, ext] });
    return p;
  };
  r.post('/api/providers', (c) => registry.view(optIn(registry.create(c.body ?? {}))));
  r.patch('/api/providers/:id', (c) => {
    const before = registry.get(c.params.id);
    const wasCli = before?.runner === 'cli';
    const p = registry.update(c.params.id, c.body ?? {});
    // Only a change the user just made counts: an old provider is not a reason to start its client.
    if (c.body?.runner === 'cli' && !wasCli) optIn(p);
    return registry.view(p);
  });
  r.del('/api/providers/:id', (c) => {
    registry.remove(c.params.id);
    return { ok: true };
  });
  r.post('/api/providers/:id/models', async (c) => {
    try {
      return registry.view(await registry.refreshModels(c.params.id));
    } catch (e) {
      // An endpoint may echo the key (or a secret header) back in its error.
      const p = registry.get(c.params.id);
      const clean = (s: string) => (p ? redactSecrets(s, p) : s);
      if (e instanceof HttpError) throw new HttpError(e.status, clean(e.message), e.code);
      throw new HttpError(502, clean(describeError(e)));
    }
  });
  r.get('/api/providers/import', () => previewImport(registry));
  r.post('/api/providers/import', (c) => {
    const done = applyImport(registry, Array.isArray(c.body?.keys) ? c.body.keys.map(String) : []);
    // Until a model has been chosen here, new conversations start with the one CC Switch has
    // in use (once that profile is here, whether this import or an earlier one brought it).
    if (done.length && !store.settings.defaultModel) {
      const current = currentInCcSwitch(registry);
      if (current) store.updateSettings({ defaultModel: current });
    }
    return done.map((p) => registry.view(p));
  });

  // ───────────── official CLI runtimes ─────────────

  // An explicit refresh (the button on the Runtimes page) may start a CLI to learn whether it is signed in.
  r.get('/api/engines', async (c) => (c.query.get('refresh') === '1' ? d.engines.refresh({ probe: true }) : d.engines.statuses()));
  r.post('/api/engines/:id/login', (c) => d.engines.login(c.params.id, c.body?.method));
  r.post('/api/engines/:id/login/cancel', (c) => d.engines.cancelLogin(c.params.id));
  r.post('/api/engines/:id/logout', (c) => d.engines.logout(c.params.id));

  // ───────────── search / usage ─────────────

  r.get('/api/search', (c) => searchTranscripts(store, c.query.get('q') ?? ''));
  r.get('/api/usage', () => usage.summary());

  // ───────────── scheduled tasks ─────────────

  r.get('/api/schedules', () => d.scheduler.list());
  r.post('/api/schedules', (c) => d.scheduler.create(c.body ?? {}));
  r.patch('/api/schedules/:id', (c) => d.scheduler.update(c.params.id, c.body ?? {}));
  r.del('/api/schedules/:id', (c) => {
    d.scheduler.remove(c.params.id);
    return { ok: true };
  });
  r.post('/api/schedules/:id/run', async (c) => {
    await d.scheduler.runNow(c.params.id);
    return { ok: true };
  });

  // ───────────── remote access (phone / tablet on the LAN) ─────────────

  r.get('/api/remote', async (c): Promise<RemoteInfo> => {
    const port = d.port();
    const scheme = d.https ? 'https' : 'http';
    const enabled = store.settings.lan.enabled;
    const urls = enabled ? localIPs().map((ip) => `${scheme}://${ip}:${port}`) : [];
    const code = enabled ? auth.currentCode() : { code: '', expiresAt: 0 };
    // The one-time token travels in the URL fragment, which browsers never send to servers or log.
    const qrUrl = urls.length ? `${urls[0]}/#pair=${auth.newQrToken()}` : '';
    // The drawing code is loaded when the first code is asked for.
    const qrSvg = qrUrl ? await (await import('qrcode')).default.toString(qrUrl, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } }) : '';
    return { enabled, port, urls, pairingCode: code.code, pairingCodeExpiresAt: code.expiresAt, qrUrl, qrSvg, devices: auth.listDevices(c.device?.id), https: d.https, ...(d.pinnedAddress ? { pinned: true } : {}) };
  });

  r.del('/api/remote/devices/:id', (c) => {
    auth.revoke(c.params.id);
    sse.closeDevice(c.params.id);
    return { ok: true };
  });

  r.patch('/api/remote/devices/:id', (c) => {
    auth.renameDevice(c.params.id, String(c.body?.name ?? ''));
    return { ok: true };
  });

  return r;
}
