// Listing, previewing and importing conversations of other harnesses.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ExternalSession, ExternalSessionPage, ExternalTranscript, ImportSessionsRequest, ImportSessionsResult, ImportSource } from '../../shared/import-types.ts';
import type { Attachment, ID, Item, ModelRef, Session, Thread, Workspace } from '../../shared/types.ts';
import { dataDir, threadDir } from '../paths.ts';
import type { Runtime } from '../runtime.ts';
import { emptyStats } from '../store.ts';
import { HttpError, Semaphore, errMessage, newId, now, writeFileAtomic } from '../util.ts';
import { estimateHistoryTokens, statsFrom, toHistory, toItems } from './convert.ts';
import { ImportIndex } from './index-cache.ts';
import { ALL_IMPORTERS } from './sources/index.ts';
import type { Candidate, ImportEnv, Importer, NImage, ParsedConversation, SessionMeta } from './types.ts';
import { withUpload } from './upload.ts';
import { existsSync, opaqueId, titleLine, yieldToLoop } from './util.ts';
import { uploadedConversations } from './worker-client.ts';

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const PREVIEW_ITEMS = 400;
const SCAN_FRESH_MS = 4000;
const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

interface Entry {
  id: string;
  importer: Importer;
  cand: Candidate;
  meta: SessionMeta;
}

interface Scan {
  at: number;
  entries: Entry[];
  byId: Map<string, Entry>;
}

export function defaultImportEnv(): ImportEnv {
  const override = process.env.SUPER_CODEX_IMPORT_HOME;
  if (override) {
    // A sandboxed home (tests, demos): only explicitly named locations come from the environment.
    return { home: path.resolve(override), env: {} };
  }
  return { home: os.homedir(), env: { ...process.env } };
}

/** Match the workspace store's case rules, including Windows paths in copied logs. */
export function cwdKey(p: string, platform = process.platform): string {
  const raw = p.trim();
  if (!raw) return '';
  const win = platform === 'win32' || /^[A-Za-z]:[\\/]/.test(raw) || raw.startsWith('\\\\');
  const paths = win ? path.win32 : path.posix;
  const normalized = paths.normalize(raw);
  const key = normalized.endsWith(paths.sep) && normalized !== paths.parse(normalized).root ? normalized.slice(0, -1) : normalized;
  return win || platform === 'darwin' ? key.toLowerCase() : key;
}

const fold = (s: string): string => s.normalize('NFKC').toLowerCase();

/** `importedMap` key of a source's own conversation id (origin ids never contain `\0`). */
const nativeKey = (source: string, nativeId: string): string => `${source}\0\0${nativeId}`;

export class ImportService {
  readonly runtime: Runtime;
  readonly env: ImportEnv;
  readonly importers: Importer[];
  private index: ImportIndex | undefined;
  private scans = new Map<string, Scan>();
  private scanning = new Map<string, Promise<Scan>>();
  private loaded: { key: string; conv: ParsedConversation }[] = [];
  private chain: Promise<unknown> = Promise.resolve();

  constructor(runtime: Runtime, opts: { env?: ImportEnv; importers?: Importer[] } = {}) {
    this.runtime = runtime;
    this.env = opts.env ?? defaultImportEnv();
    this.importers = opts.importers ?? ALL_IMPORTERS;
  }

  private get idx(): ImportIndex {
    this.index ??= new ImportIndex();
    return this.index;
  }

  importer(id: string): Importer {
    const imp = this.importers.find((i) => i.id === id);
    if (!imp) throw new HttpError(404, `Unknown import source: ${id}`);
    return imp;
  }

  async flush(): Promise<void> {
    await this.index?.flush();
  }

  // ───────────── discovery ─────────────

  async sources(): Promise<ImportSource[]> {
    return this.importers.map((imp) => {
      let location = '';
      let error: string | undefined;
      try {
        location = imp.locate(this.env);
      } catch (e) {
        error = errMessage(e);
      }
      const available = !!location && existsSync(location);
      const scan = this.scans.get(imp.id);
      const count = scan ? scan.entries.length : available ? this.idx.count(imp.id) : 0;
      // Count in the background so the next request has fresh numbers.
      if (available && (!scan || Date.now() - scan.at > 60_000)) void this.scan(imp).catch(() => {});
      return { id: imp.id, label: imp.label, icon: imp.icon, location, available, count, error };
    });
  }

  /** Enumerate a source; metadata comes from the index cache unless the file changed. */
  scan(imp: Importer, force = false): Promise<Scan> {
    const prev = this.scans.get(imp.id);
    if (!force && prev && Date.now() - prev.at < SCAN_FRESH_MS) return Promise.resolve(prev);
    const running = this.scanning.get(imp.id);
    if (running) return running;
    const p = this.doScan(imp).finally(() => this.scanning.delete(imp.id));
    this.scanning.set(imp.id, p);
    return p;
  }

  private async doScan(imp: Importer): Promise<Scan> {
    const location = imp.locate(this.env);
    const cands = location && existsSync(location) ? await imp.discover(this.env) : [];
    const sem = new Semaphore(8);
    const results = await Promise.all(
      cands.map((cand) =>
        sem.run(async (): Promise<{ cand: Candidate; meta: SessionMeta | null } | undefined> => {
          if (cand.meta !== undefined) return { cand, meta: cand.meta };
          const stamp = `${imp.version}|${cand.stamp}`;
          const cached = this.idx.get(imp.id, cand.ref, stamp);
          if (cached !== undefined) return { cand, meta: cached };
          try {
            const meta = await imp.meta(this.env, cand);
            this.idx.set(imp.id, cand.ref, stamp, meta);
            return { cand, meta };
          } catch {
            return undefined; // unreadable right now: retried on the next scan
          }
        }),
      ),
    );
    this.idx.prune(imp.id, new Set(cands.filter((c) => c.meta === undefined).map((c) => c.ref)));
    let found = results.filter((r): r is { cand: Candidate; meta: SessionMeta } => !!r && !!r.meta).map((r) => ({ cand: r.cand, meta: { ...r.meta } }));
    if (imp.decorate) await imp.decorate(this.env, found).catch(() => {});
    // The same conversation in several files (copies, continuations): keep the newest.
    const byNative = new Map<string, { cand: Candidate; meta: SessionMeta }>();
    const rest: { cand: Candidate; meta: SessionMeta }[] = [];
    for (const f of found) {
      if (!f.meta.nativeId) {
        rest.push(f);
        continue;
      }
      const other = byNative.get(f.meta.nativeId);
      if (!other || f.meta.updatedAt > other.meta.updatedAt || (f.meta.updatedAt === other.meta.updatedAt && (f.cand.size ?? 0) > (other.cand.size ?? 0))) byNative.set(f.meta.nativeId, f);
    }
    found = [...rest, ...byNative.values()];
    const entries: Entry[] = found.map((f) => ({ id: opaqueId(imp.id, f.cand.ref), importer: imp, cand: f.cand, meta: f.meta }));
    entries.sort((a, b) => b.meta.updatedAt - a.meta.updatedAt);
    const scan: Scan = { at: Date.now(), entries, byId: new Map(entries.map((e) => [e.id, e])) };
    this.scans.set(imp.id, scan);
    return scan;
  }

  /** Resolve a client id; only conversations discovered under the source's root are reachable. */
  async resolve(source: string, id: string): Promise<Entry> {
    const imp = this.importer(source);
    if (typeof id !== 'string' || !/^[\w-]{8,64}$/.test(id)) throw new HttpError(404, 'Conversation not found');
    let scan = await this.scan(imp);
    let e = scan.byId.get(id);
    if (!e && Date.now() - scan.at > 500) {
      scan = await this.scan(imp, true);
      e = scan.byId.get(id);
    }
    if (!e) throw new HttpError(404, 'Conversation not found');
    return e;
  }

  /** Imported sessions by origin id, and by the source's own conversation id (which survives its file moving). */
  private importedMap(): Map<string, ID> {
    const store = this.runtime.store;
    const m = new Map<string, ID>();
    for (const s of store.sessions.values()) {
      if (!s.origin) continue;
      m.set(`${s.origin.source}\0${s.origin.id}`, s.id);
      let native = s.origin.nativeId;
      // Sessions imported before origins recorded it: the thread's engine state has it.
      for (const tid of native ? [] : s.threadIds) {
        const st = (store.threads.get(tid)?.engineState as { imported?: { source?: string; nativeId?: unknown } } | undefined)?.imported;
        if (st?.source === s.origin.source && typeof st.nativeId === 'string' && st.nativeId) {
          native = st.nativeId;
          break;
        }
      }
      if (native) m.set(nativeKey(s.origin.source, native), s.id);
    }
    return m;
  }

  /** The session this conversation was imported as, by origin id or by native id. */
  private priorImport(imported: Map<string, ID>, source: string, id: string, nativeId: string | undefined): ID | undefined {
    return imported.get(`${source}\0${id}`) ?? (nativeId ? imported.get(nativeKey(source, nativeId)) : undefined);
  }

  private external(e: Entry, imported?: Map<string, ID>): ExternalSession {
    const m = e.meta;
    return {
      source: e.importer.id,
      id: e.id,
      title: m.title,
      cwd: m.cwd,
      createdAt: m.createdAt,
      updatedAt: m.updatedAt,
      messages: m.messages,
      model: m.model,
      preview: m.preview,
      sizeBytes: m.sizeBytes ?? e.cand.size,
      archived: m.archived || e.cand.archived || undefined,
      importedAs: imported ? this.priorImport(imported, e.importer.id, e.id, m.nativeId) : undefined,
    };
  }

  async listSessions(p: { source?: string | null; q?: string | null; cwd?: string | null; offset?: number; limit?: number }): Promise<ExternalSessionPage> {
    if (!p.source) throw new HttpError(400, 'source is required');
    const imp = this.importer(p.source);
    const scan = await this.scan(imp);
    const imported = this.importedMap();
    const q = fold((p.q ?? '').trim());
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];
    const matches = terms.length
      ? scan.entries.filter((e) => {
          const hay = fold([e.meta.title, e.meta.preview, e.meta.cwd, e.meta.model].filter(Boolean).join('\n'));
          return terms.every((t) => hay.includes(t));
        })
      : scan.entries;
    const folders = new Map<string, { cwd: string; count: number; at: number }>();
    for (const e of matches) {
      if (!e.meta.cwd) continue;
      const k = cwdKey(e.meta.cwd);
      const f = folders.get(k);
      if (f) {
        f.count++;
        f.at = Math.max(f.at, e.meta.updatedAt);
      } else folders.set(k, { cwd: e.meta.cwd, count: 1, at: e.meta.updatedAt });
    }
    const want = p.cwd ? cwdKey(p.cwd) : '';
    const filtered = want ? matches.filter((e) => e.meta.cwd && cwdKey(e.meta.cwd) === want) : matches;
    const limit = Math.max(1, Math.min(200, Math.floor(p.limit ?? 60) || 60));
    const offset = Math.max(0, Math.floor(p.offset ?? 0) || 0);
    return {
      sessions: filtered.slice(offset, offset + limit).map((e) => this.external(e, imported)),
      total: filtered.length,
      folders: [...folders.values()].sort((a, b) => b.at - a.at).map((f) => ({ cwd: f.cwd, count: f.count })),
    };
  }

  // ───────────── loading ─────────────

  private async load(e: Entry): Promise<ParsedConversation> {
    const key = `${e.importer.id}|${e.cand.ref}|${e.cand.stamp}`;
    const hit = this.loaded.find((l) => l.key === key);
    if (hit) return hit.conv;
    const conv = await e.importer.load(this.env, e.cand);
    // A title the log states (renamed conversation) wins over the listing's, which is read from the
    // head and tail of the file only and always has a fallback.
    conv.session = { ...this.external(e), ...conv.session, source: e.importer.id, id: e.id, title: titleLine(conv.session.title, 200) || e.meta.title };
    conv.nativeId ??= e.meta.nativeId;
    conv.path ??= e.cand.path;
    conv.cwd ??= e.meta.cwd;
    this.loaded = [{ key, conv }, ...this.loaded.filter((l) => l.key !== key)].slice(0, 2);
    return conv;
  }

  async preview(source: string, id: string): Promise<ExternalTranscript> {
    const e = await this.resolve(source, id);
    const conv = await this.load(e);
    let n = 0;
    const placeholders = new Map<NImage, Attachment>();
    for (const img of conversationImages(conv)) placeholders.set(img, { id: `at_preview_${++n}`, kind: 'image', name: img.name ?? `image-${n}`, mediaType: img.mediaType, size: img.data ? Math.floor((img.data.length * 3) / 4) : 0 });
    let k = 0;
    const items = toItems(conv, { threadId: 'th_preview', newId: (p) => `${p}_preview_${++k}`, providerName: e.importer.label, attachments: placeholders });
    let start = Math.max(0, items.length - PREVIEW_ITEMS);
    if (start > 0) {
      // Start on a turn boundary when that does not drop too much.
      let s = start;
      while (s < items.length && s - start < 100 && items[s].turnId === items[s - 1].turnId) s++;
      if (s < items.length && s - start < 100) start = s;
    }
    const session = { ...conv.session, importedAs: this.priorImport(this.importedMap(), source, id, e.meta.nativeId ?? conv.nativeId), messages: items.filter((i) => i.type === 'user' || i.type === 'assistant').length };
    return { session, items: items.slice(start), truncated: start > 0, totalItems: items.length };
  }

  // ───────────── importing ─────────────

  /** Imports run one at a time so two requests never create the same session twice. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => {});
    return next;
  }

  /**
   * `signal`: the client gave up (stopped the import, closed the dialog, timed out). Conversations
   * already imported stay; the ones not started yet are left alone.
   */
  importSessions(req: ImportSessionsRequest, opts: { signal?: AbortSignal } = {}): Promise<ImportSessionsResult> {
    if (!req || !Array.isArray(req.sessions)) throw new HttpError(400, 'sessions must be an array');
    const target = req.target === 'workspace' ? 'workspace' : 'cwd';
    const store = this.runtime.store;
    if (target === 'workspace' && (!req.workspaceId || !store.workspaces.has(req.workspaceId))) throw new HttpError(400, 'workspaceId must name an existing workspace');
    if (req.workspaceId && !store.workspaces.has(req.workspaceId)) throw new HttpError(400, 'Workspace not found');
    return this.serial(async () => {
      const out: ImportSessionsResult = { imported: [], skipped: [], failed: [] };
      for (const ref of req.sessions) {
        if (opts.signal?.aborted) break;
        const source = String(ref?.source ?? '');
        const id = String(ref?.id ?? '');
        try {
          const imp = this.importer(source);
          const prior = this.importedMap().get(`${source}\0${id}`);
          if (prior && !req.duplicate) {
            out.skipped.push({ source, id, reason: 'already_imported', sessionId: prior });
            continue;
          }
          const e = await this.resolve(source, id);
          // Imported before under another id (its file was archived, renamed or moved).
          const moved = req.duplicate ? undefined : this.priorImport(this.importedMap(), source, id, e.meta.nativeId);
          if (moved) {
            out.skipped.push({ source, id, reason: 'already_imported', sessionId: moved });
            continue;
          }
          const conv = await this.load(e);
          if (!conv.turns.length) {
            out.skipped.push({ source, id, reason: 'empty' });
            continue;
          }
          const ws = this.workspaceFor(conv, imp, target, req.workspaceId);
          const r = await this.create(conv, imp.id, imp.label, ws, e.meta.nativeId ?? conv.nativeId);
          out.imported.push({ source, id, ...r });
        } catch (err) {
          out.failed.push({ source, id, error: errMessage(err) });
        }
        await yieldToLoop();
      }
      return out;
    });
  }

  /** Import one uploaded log / export file (it may hold several conversations). `signal`: as for `importSessions`. */
  async importFile(name: string, body: Buffer | AsyncIterable<Buffer>, opts: { workspaceId?: string; duplicate?: boolean; signal?: AbortSignal } = {}): Promise<ImportSessionsResult> {
    const store = this.runtime.store;
    if (opts.workspaceId && !store.workspaces.has(opts.workspaceId)) throw new HttpError(400, 'Workspace not found');
    const out: ImportSessionsResult = { imported: [], skipped: [], failed: [] };
    if (opts.signal?.aborted) return out;
    // Don't hold the import lock while waiting for the network. Only one parser runs at a time.
    return withUpload(body, opts.signal, (file) => this.serial(async () => {
      if (opts.signal?.aborted) return out;
      let ws: Workspace | undefined = opts.workspaceId ? store.workspaces.get(opts.workspaceId) : undefined;
      if (opts.workspaceId && !ws) throw new HttpError(400, 'Workspace not found');
      for await (const item of uploadedConversations(name, file, opts.signal)) {
        if (opts.signal?.aborted) break;
        const { source, id } = item;
        try {
          if ('error' in item) throw new Error(item.error);
          const conv = item.value;
          conv.session = { ...conv.session, source, id };
          const prior = this.priorImport(this.importedMap(), source, id, conv.nativeId);
          if (prior && !opts.duplicate) {
            out.skipped.push({ source, id, reason: 'already_imported', sessionId: prior });
            continue;
          }
          if (!conv.turns.length) {
            out.skipped.push({ source, id, reason: 'empty' });
            continue;
          }
          if (!ws) {
            const dir = dataDir('imported');
            await fsp.mkdir(dir, { recursive: true });
            ws = store.createWorkspace(dir, 'Imported');
          }
          const label = this.importers.find((i) => i.id === item.format)?.label ?? item.label;
          const r = await this.create(conv, source, label, ws, conv.nativeId);
          out.imported.push({ source, id, ...r });
        } catch (err) {
          out.failed.push({ source, id, error: errMessage(err) });
        }
        await yieldToLoop();
      }
      return out;
    }));
  }

  private workspaceFor(conv: ParsedConversation, imp: Importer, target: 'cwd' | 'workspace', workspaceId?: string): Workspace {
    const store = this.runtime.store;
    if (target === 'workspace' && workspaceId) return store.workspaces.get(workspaceId)!;
    if (conv.cwd) {
      try {
        if (fs.statSync(conv.cwd).isDirectory()) return store.createWorkspace(conv.cwd);
      } catch {
        /* the folder is gone */
      }
    }
    if (workspaceId && store.workspaces.has(workspaceId)) return store.workspaces.get(workspaceId)!;
    const dir = dataDir('imported', imp.id);
    fs.mkdirSync(dir, { recursive: true });
    return store.createWorkspace(dir, `${imp.label} (imported)`);
  }

  /** Best model for continuing the conversation. */
  pickModel(source: string, model: string | undefined): ModelRef | null {
    const reg = this.runtime.registry;
    const providers = reg.list().filter((p) => p.enabled);
    const fromType = (type: 'codex' | 'claude-code'): ModelRef | null => {
      const p = providers.find((x) => x.type === type);
      if (!p) return null;
      if (model && p.models.some((m) => m.id === model)) return { providerId: p.id, modelId: model };
      const mid = p.defaultModel ?? p.models.find((m) => !m.hidden)?.id ?? p.models[0]?.id;
      return mid ? { providerId: p.id, modelId: mid } : null;
    };
    const typed = source === 'codex' ? fromType('codex') : source === 'claude-code' ? fromType('claude-code') : null;
    if (typed) return typed;
    if (model) {
      const p = providers.find((x) => x.models.some((m) => m.id === model));
      if (p) return { providerId: p.id, modelId: model };
    }
    return reg.defaultModel();
  }

  private async storeImages(conv: ParsedConversation): Promise<Map<NImage, Attachment>> {
    const out = new Map<NImage, Attachment>();
    let n = 0;
    for (const img of conversationImages(conv)) {
      n++;
      try {
        let buf: Buffer | undefined;
        if (img.data) {
          if ((img.data.length * 3) / 4 > MAX_IMAGE_BYTES) continue;
          buf = Buffer.from(img.data, 'base64');
        } else if (img.path) {
          const st = await fsp.stat(img.path).catch(() => null);
          if (!st?.isFile() || st.size > MAX_IMAGE_BYTES) continue;
          buf = await fsp.readFile(img.path);
        }
        if (!buf?.length || buf.length > MAX_IMAGE_BYTES) continue;
        const ext = IMAGE_EXT[img.mediaType.toLowerCase()] ?? 'png';
        const base = (img.name ? path.basename(img.name) : `image-${n}.${ext}`).replace(/[^\w.\- ()[\]一-鿿À-ɏ]/g, '_').slice(0, 120) || `image-${n}.${ext}`;
        const name = /\.\w{2,5}$/.test(base) ? base : `${base}.${ext}`;
        const id = newId('at');
        const dir = dataDir('attachments', id);
        await fsp.mkdir(dir, { recursive: true });
        const file = path.join(dir, name);
        await fsp.writeFile(file, buf);
        out.set(img, { id, kind: 'image', name, mediaType: img.mediaType, size: buf.length, url: `/api/attachments/${id}/${encodeURIComponent(name)}`, path: file });
      } catch {
        /* skip unreadable images */
      }
    }
    return out;
  }

  /** Create the session, its thread, the transcript and the model history. */
  private async create(conv: ParsedConversation, source: string, label: string, ws: Workspace, nativeId?: string): Promise<{ sessionId: ID; threadId: ID; workspaceId: ID; title: string }> {
    const { store, registry } = this.runtime;
    const threadId = newId('th');
    const sessionId = newId('se');
    const attachments = await this.storeImages(conv);
    const items: Item[] = toItems(conv, { threadId, newId: (p) => newId(p), cwd: conv.cwd ?? ws.path, providerName: label, attachments });
    const history = toHistory(conv, { protocol: conv.protocol, providerId: `import:${source}`, attachments });
    const model = this.pickModel(source, conv.model);
    const resolved = registry.resolve(model);
    const efforts = resolved?.model.efforts ?? [];
    const pref = store.settings.defaultEffort;
    const effort = efforts.length ? (pref && efforts.includes(pref) ? pref : (resolved?.model.defaultEffort ?? efforts[0])) : null;
    const stats = { ...emptyStats(), contextWindow: resolved?.model.contextWindow ?? conv.contextWindow ?? 0, ...statsFrom(items, conv.turns) };
    if (!stats.contextTokens) stats.contextTokens = estimateHistoryTokens(history);
    const t = now();
    const firstTs = items[0]?.ts;
    const lastTs = items[items.length - 1]?.ts;
    const createdAt = conv.session.createdAt ?? firstTs ?? t;
    const updatedAt = Math.max(conv.session.updatedAt ?? 0, lastTs ?? 0, createdAt);
    const firstUser = conv.turns.find((x) => x.user?.text.trim())?.user?.text;
    const title = (titleLine(conv.session.title, 200) || titleLine(firstUser, 80) || `${label} conversation`).slice(0, 200);
    const thread: Thread = {
      id: threadId,
      sessionId,
      workspaceId: ws.id,
      title,
      titleLocked: true,
      createdAt,
      updatedAt,
      status: 'idle',
      model,
      effort,
      permissionMode: store.settings.defaultPermissionMode,
      fast: false,
      planMode: false,
      stats,
      queued: [],
      engineState: { imported: { source, id: conv.session.id, nativeId: conv.nativeId, path: conv.path, cwd: conv.cwd } },
    };
    const session: Session = {
      id: sessionId,
      workspaceId: ws.id,
      title,
      titleLocked: true,
      kind: conv.kind ?? 'coding',
      createdAt,
      updatedAt,
      threadIds: [threadId],
      activeThreadId: threadId,
      origin: { source, id: conv.session.id, label, importedAt: t, nativeId: nativeId || conv.nativeId || undefined },
    };
    await store.replaceItems(threadId, items);
    await writeFileAtomic(path.join(threadDir(threadId), 'history.jsonl'), `${JSON.stringify({ reset: history })}\n`);
    store.putThread(thread);
    store.putSession(session);
    return { sessionId, threadId, workspaceId: ws.id, title };
  }
}

function* conversationImages(conv: ParsedConversation): Generator<NImage> {
  for (const t of conv.turns) {
    for (const img of t.user?.images ?? []) yield img;
    for (const e of t.events) if (e.t === 'user') for (const img of e.user.images ?? []) yield img;
  }
}
