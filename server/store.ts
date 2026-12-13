import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type {
  ID,
  Item,
  ServerEvent,
  Session,
  Settings,
  Thread,
  ThreadStats,
  Workspace,
} from '../shared/types.ts';
import { dataDir, threadDir } from './paths.ts';
import { maskProxy, unmaskProxy } from './proxy-url.ts';
import { HttpError, debounce, errMessage, newId, now, readJson, readJsonSync, writeFileAtomic, writeFileAtomicSync } from './util.ts';
import { normalizeGoal } from './goal.ts';

export const DEFAULT_SETTINGS: Settings = {
  locale: 'auto',
  theme: 'dark',
  defaultModel: null,
  defaultEffort: null,
  defaultPermissionMode: 'auto',
  utilityModel: null,
  shell: 'auto',
  sendKey: 'enter',
  proxy: { mode: 'env' },
  lan: { enabled: true, port: 4680 },
  usage: { weeklyBudgetUsd: 0, weeklyBudgetTokens: 0 },
  autoCompact: true,
  checkpoints: true,
  showReasoning: true,
  notifications: true,
  customInstructions: '',
  codex: { home: '', path: '' },
  claude: { path: '' },
  externalRuntimes: [],
  fontSize: 13,
  codeFontSize: 13,
  fontFamily: '',
  codeFontFamily: '',
  proseFontFamily: '',
  voice: { providerId: null, model: '' },
  worktrees: { root: '', keep: 15, autoDelete: true },
};

export function emptyStats(): ThreadStats {
  return {
    added: 0,
    removed: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    reasoningTokens: 0,
    contextTokens: 0,
    contextWindow: 0,
    costUsd: 0,
    turns: 0,
  };
}

type Listener = (ev: ServerEvent) => void;

export class EventBus {
  private listeners = new Set<Listener>();
  on(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(ev: ServerEvent): void {
    for (const fn of this.listeners) {
      try {
        fn(ev);
      } catch (e) {
        console.error('[bus]', errMessage(e));
      }
    }
  }
}

interface ThreadLog {
  items: Item[];
  index: Map<ID, number>;
  needsNewline?: boolean;
  /** Number of lines currently in the file; used to decide when to compact it. */
  lines: number;
  chain: Promise<void>;
}

const WORKSPACE_COLORS = ['#e5484d', '#30a46c', '#f76b15', '#8e4ec6', '#0090ff', '#d6409f', '#12a594', '#ffb224', '#6e56cf', '#46a758'];

/**
 * In-memory state with file persistence.
 *
 *   state.json                 workspaces + sessions
 *   settings.json              settings
 *   threads/<id>/thread.json   thread metadata
 *   threads/<id>/items.jsonl   append-only transcript (last write per item id wins)
 */
export class Store {
  readonly bus = new EventBus();
  settings: Settings = structuredClone(DEFAULT_SETTINGS);
  readonly workspaces = new Map<ID, Workspace>();
  readonly sessions = new Map<ID, Session>();
  readonly threads = new Map<ID, Thread>();
  private logs = new Map<ID, ThreadLog>();
  private dirtyThreads = new Set<ID>();
  private loaded = false;
  /**
   * Threads deleted while this process runs. Work still unwinding for one (a turn that was
   * stopped, a write already queued) must not bring its files or its record back. Ids are
   * never reused, so the set only grows by one per deleted thread.
   */
  private deleted = new Set<ID>();

  private saveState = debounce(() => this.writeState(), 250);
  private saveThreads = debounce(() => this.writeThreads(), 400);
  private saveSettingsDebounced = debounce(() => writeFileAtomic(dataDir('settings.json'), JSON.stringify(this.settings, null, 2), 0o600), 150);

  load(): void {
    this.loaded = false;
    const s = readJsonSync<Partial<Settings>>(dataDir('settings.json'), {});
    this.settings = mergeSettings(DEFAULT_SETTINGS, s);

    const state = readJsonSync<{ workspaces?: Workspace[]; sessions?: Session[] }>(dataDir('state.json'), {});
    for (const w of state.workspaces ?? []) this.workspaces.set(w.id, w);
    for (const se of state.sessions ?? []) this.sessions.set(se.id, se);

    const tdir = dataDir('threads');
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(tdir, { withFileTypes: true });
    } catch (e) {
      // An unreadable index is not an empty one: pruning would unlink every session's threads.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const meta = readJsonSync<Thread | null>(path.join(tdir, entry.name, 'thread.json'), null);
      if (!meta || !meta.id) continue;
      meta.stats = { ...emptyStats(), ...(meta.stats ?? {}) };
      meta.queued ??= [];
      // Goals stored by an earlier version (checks instead of Codex's statuses) are brought up to date.
      if (meta.goal) {
        const goal = normalizeGoal(meta.goal);
        if (goal !== meta.goal) {
          meta.goal = goal;
          this.dirtyThreads.add(meta.id);
        }
      }
      // A thread can only be "running" while this process is alive; recover from a crash.
      // ("error" is how a finished turn left it: kept, and its transcript is complete.)
      if (meta.status === 'running' || meta.status === 'waiting') {
        meta.status = 'idle';
        meta.runStartedAt = undefined;
        this.dirtyThreads.add(meta.id);
        this.markInterruptedSync(meta.id);
      }
      this.threads.set(meta.id, meta);
    }

    // Drop dangling references so the UI never points at a missing object.
    for (const se of this.sessions.values()) {
      se.threadIds = se.threadIds.filter((id) => this.threads.has(id));
      if (se.activeThreadId && !this.threads.has(se.activeThreadId)) se.activeThreadId = se.threadIds[0];
    }
    for (const [id, se] of this.sessions) if (!this.workspaces.has(se.workspaceId)) this.sessions.delete(id);
    this.loaded = true;
    if (this.dirtyThreads.size) this.saveThreads();
  }

  /** After an unclean shutdown, close the dangling turn so the transcript does not look "stuck". */
  private markInterruptedSync(threadId: ID): void {
    const file = path.join(threadDir(threadId), 'items.jsonl');
    try {
      const text = fs.readFileSync(file, 'utf8');
      const items = foldLog(text).items;
      const last = items[items.length - 1];
      if (!last || last.type === 'turn_end') return;
      const fixes: Item[] = [];
      for (const it of items) {
        if ((it.type === 'assistant' || it.type === 'reasoning') && it.streaming) fixes.push({ ...it, streaming: false });
        if (it.type === 'tool' && (it.status === 'running' || it.status === 'pending')) {
          fixes.push({ ...it, status: 'cancelled', approval: it.approval ? { ...it.approval, state: 'expired' } : undefined });
        }
      }
      fixes.push({ id: newId('it'), threadId, turnId: last.turnId, ts: now(), type: 'turn_end', status: 'interrupted', durationMs: 0 });
      fs.appendFileSync(file, (text.endsWith('\n') ? '' : '\n') + fixes.map((i) => JSON.stringify(i)).join('\n') + '\n');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }

  // ─────────── settings ───────────

  publicSettings(): Settings {
    const { proxy } = this.settings;
    return { ...this.settings, proxy: { mode: proxy.mode, url: maskProxy(proxy.url) } };
  }

  updateSettings(patch: Partial<Settings>): Settings {
    if (patch.proxy !== undefined) {
      const proxy = patch.proxy;
      if (!proxy || typeof proxy !== 'object' || Array.isArray(proxy) || (proxy.mode !== undefined && !['env', 'none', 'custom'].includes(proxy.mode))) {
        throw new HttpError(400, 'Invalid proxy settings');
      }
      if (proxy.url !== undefined) patch = { ...patch, proxy: { ...proxy, url: unmaskProxy(proxy.url, this.settings.proxy.url) } };
    }
    this.settings = mergeSettings(this.settings, patch);
    this.saveSettingsDebounced();
    const settings = this.publicSettings();
    this.bus.emit({ t: 'settings', settings });
    return settings;
  }

  // ─────────── workspaces ───────────

  createWorkspace(dir: string, name?: string): Workspace {
    // Folder names differ by case only on case-sensitive file systems (Linux, as a rule).
    const key = (p: string) => (process.platform === 'win32' || process.platform === 'darwin' ? path.resolve(p).toLowerCase() : path.resolve(p));
    const existing = [...this.workspaces.values()].find((w) => key(w.path) === key(dir));
    if (existing) return existing;
    const order = Math.max(-1, ...[...this.workspaces.values()].map((w) => w.order)) + 1;
    const ws: Workspace = {
      id: newId('ws'),
      name: name?.trim() || path.basename(dir) || dir,
      path: path.resolve(dir),
      color: WORKSPACE_COLORS[this.workspaces.size % WORKSPACE_COLORS.length],
      createdAt: now(),
      order,
    };
    this.putWorkspace(ws);
    return ws;
  }

  putWorkspace(ws: Workspace): void {
    this.workspaces.set(ws.id, ws);
    this.saveState();
    this.bus.emit({ t: 'workspace', op: 'put', workspace: ws });
  }

  async deleteWorkspace(id: ID): Promise<void> {
    const ws = this.workspaces.get(id);
    if (!ws) return;
    for (const se of [...this.sessions.values()]) if (se.workspaceId === id) await this.deleteSession(se.id);
    this.workspaces.delete(id);
    this.saveState();
    this.bus.emit({ t: 'workspace', op: 'del', workspace: ws });
  }

  // ─────────── sessions ───────────

  putSession(se: Session, touch = false): void {
    if (touch) se.updatedAt = now();
    this.sessions.set(se.id, se);
    this.saveState();
    this.bus.emit({ t: 'session', op: 'put', session: se });
  }

  async deleteSession(id: ID): Promise<void> {
    const se = this.sessions.get(id);
    if (!se) return;
    for (const tid of [...se.threadIds]) await this.deleteThread(tid, false);
    this.sessions.delete(id);
    this.saveState();
    this.bus.emit({ t: 'session', op: 'del', session: se });
  }

  // ─────────── threads ───────────

  /** The thread was deleted (in this process); nothing may be written for it any more. */
  isDeleted(id: ID): boolean {
    return this.deleted.has(id);
  }

  putThread(th: Thread, opts: { touch?: boolean; silent?: boolean } = {}): void {
    if (this.deleted.has(th.id)) return;
    if (opts.touch) th.updatedAt = now();
    this.threads.set(th.id, th);
    this.dirtyThreads.add(th.id);
    this.saveThreads();
    if (!opts.silent) this.bus.emit({ t: 'thread', op: 'put', thread: th });
  }

  updateThread(id: ID, patch: Partial<Thread>, opts: { touch?: boolean; silent?: boolean } = {}): Thread | undefined {
    const th = this.threads.get(id);
    if (!th) return undefined;
    Object.assign(th, patch);
    this.putThread(th, opts);
    return th;
  }

  async deleteThread(id: ID, updateSession = true): Promise<void> {
    const th = this.threads.get(id);
    if (!th) return;
    this.deleted.add(id);
    this.threads.delete(id);
    const log = this.logs.get(id);
    this.logs.delete(id);
    this.dirtyThreads.delete(id);
    if (updateSession) {
      const se = this.sessions.get(th.sessionId);
      if (se) {
        se.threadIds = se.threadIds.filter((t) => t !== id);
        if (se.activeThreadId === id) se.activeThreadId = se.threadIds[se.threadIds.length - 1];
        this.putSession(se);
      }
    }
    this.bus.emit({ t: 'thread', op: 'del', thread: th });
    // Writes already queued go first, so the folder is not made again behind the removal.
    await log?.chain;
    await fsp.rm(threadDir(id), { recursive: true, force: true }).catch(() => {});
  }

  // ─────────── transcript items ───────────

  private async log(threadId: ID): Promise<ThreadLog> {
    let log = this.logs.get(threadId);
    if (log) return log;
    // A deleted thread reads as empty and is not kept in memory.
    if (this.deleted.has(threadId)) return { items: [], index: new Map(), lines: 0, chain: Promise.resolve() };
    let text = '';
    try {
      text = await fsp.readFile(path.join(threadDir(threadId), 'items.jsonl'), 'utf8');
    } catch (e) {
      // Only a missing file is a new thread. A file that could not be read this time (locked,
      // say) is not taken for an empty transcript: the next call tries again.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    // Another caller may have loaded it while we were reading.
    log = this.logs.get(threadId);
    if (log) return log;
    if (this.deleted.has(threadId)) return { items: [], index: new Map(), lines: 0, chain: Promise.resolve() };
    const folded = foldLog(text);
    log = { needsNewline: !!text && !text.endsWith('\n'), items: folded.items, index: new Map(folded.items.map((it, i) => [it.id, i])), lines: folded.lines, chain: Promise.resolve() };
    this.logs.set(threadId, log);
    // Rewrite logs that have accumulated many superseded lines.
    if (folded.lines > folded.items.length * 3 + 50) void this.compactLog(threadId, log);
    return log;
  }

  private compactLog(threadId: ID, log: ThreadLog): Promise<void> {
    const write = log.chain.then(async () => {
      if (this.deleted.has(threadId)) return;
      const body = log.items.map((i) => JSON.stringify(i)).join('\n') + (log.items.length ? '\n' : '');
      await writeFileAtomic(path.join(threadDir(threadId), 'items.jsonl'), body);
      log.lines = log.items.length;
      log.needsNewline = false;
    });
    // Explicit replacements need the error, but the next append must not inherit it.
    log.chain = write.catch((e) => console.error('[store] compact failed', errMessage(e)));
    return write;
  }

  async getItems(threadId: ID): Promise<Item[]> {
    return (await this.log(threadId)).items;
  }

  /**
   * The items of a thread for a one-off read (search): the loaded log when there is one, else read
   * from disk without keeping it, so going through every conversation does not hold them all in memory.
   */
  async peekItems(threadId: ID): Promise<Item[]> {
    const log = this.logs.get(threadId);
    if (log) return log.items;
    if (this.deleted.has(threadId)) return [];
    try {
      return foldLog(await fsp.readFile(path.join(threadDir(threadId), 'items.jsonl'), 'utf8')).items;
    } catch {
      return [];
    }
  }

  async getItem(threadId: ID, itemId: ID): Promise<Item | undefined> {
    const log = await this.log(threadId);
    const i = log.index.get(itemId);
    return i === undefined ? undefined : log.items[i];
  }

  /**
   * Insert or replace an item. Streaming items are broadcast but only written to disk
   * once they settle, which keeps the log compact.
   */
  async putItem(item: Item, opts: { persist?: boolean; broadcast?: boolean } = {}): Promise<Item> {
    if (this.deleted.has(item.threadId)) return item;
    const log = await this.log(item.threadId);
    if (this.deleted.has(item.threadId)) return item;
    const i = log.index.get(item.id);
    if (i === undefined) {
      log.index.set(item.id, log.items.length);
      log.items.push(item);
    } else log.items[i] = item;
    if (opts.broadcast !== false) this.bus.emit({ t: 'item', threadId: item.threadId, item });
    const streaming = (item.type === 'assistant' || item.type === 'reasoning' || item.type === 'compaction') && item.streaming;
    if (opts.persist ?? !streaming) this.appendLine(item.threadId, log, JSON.stringify(item));
    return item;
  }

  /** Append streamed text to an in-memory item and notify subscribers. */
  async appendDelta(threadId: ID, itemId: ID, field: 'text' | 'output', text: string): Promise<void> {
    if (!text) return;
    const log = await this.log(threadId);
    const i = log.index.get(itemId);
    if (i === undefined) return;
    const item = log.items[i] as unknown as Record<string, unknown>;
    item[field] = ((item[field] as string) ?? '') + text;
    this.bus.emit({ t: 'delta', threadId, itemId, field, text });
  }

  async deleteItem(threadId: ID, itemId: ID): Promise<void> {
    const log = await this.log(threadId);
    const i = log.index.get(itemId);
    if (i === undefined) return;
    log.items.splice(i, 1);
    log.index = new Map(log.items.map((it, idx) => [it.id, idx]));
    this.appendLine(threadId, log, JSON.stringify({ $del: itemId }));
    this.bus.emit({ t: 'item_del', threadId, itemId });
  }

  /** Replace a whole transcript (used by fork and by engines that rebuild history). */
  async replaceItems(threadId: ID, items: Item[]): Promise<void> {
    if (this.deleted.has(threadId)) return;
    const previous = this.logs.get(threadId);
    const log: ThreadLog = { items, index: new Map(items.map((it, i) => [it.id, i])), lines: items.length, chain: previous?.chain ?? Promise.resolve(), needsNewline: true };
    this.logs.set(threadId, log);
    const write = this.compactLog(threadId, log);
    const tail = log.chain;
    try { await write; }
    catch (e) {
      // The old file still exists. Reload it on demand if no newer write has arrived.
      if (this.logs.get(threadId) === log && log.chain === tail) this.logs.delete(threadId);
      throw e;
    }
  }

  private appendLine(threadId: ID, log: ThreadLog, line: string): void {
    log.lines++;
    log.chain = log.chain
      .then(async () => {
        if (this.deleted.has(threadId)) return;
        const dir = threadDir(threadId);
        await fsp.mkdir(dir, { recursive: true });
        await fsp.appendFile(path.join(dir, 'items.jsonl'), (log.needsNewline ? '\n' : '') + line + '\n');
        log.needsNewline = false;
      })
      .catch((e) => {
        log.needsNewline = true; // the failed write may have put only part of the line on disk
        console.error('[store] append failed', errMessage(e));
      });
  }

  // ─────────── per-thread side files (model history, snapshots…) ───────────

  readThreadFile<T>(threadId: ID, name: string, fallback: T): Promise<T> {
    return readJson(path.join(threadDir(threadId), name), fallback);
  }

  async writeThreadFile(threadId: ID, name: string, value: unknown): Promise<void> {
    if (this.deleted.has(threadId)) return;
    await writeFileAtomic(path.join(threadDir(threadId), name), JSON.stringify(value));
    await this.dropIfDeleted(threadId);
  }

  /** The thread was deleted while a write for it was under way: take away what the write made. */
  private async dropIfDeleted(threadId: ID): Promise<void> {
    if (this.deleted.has(threadId)) await fsp.rm(threadDir(threadId), { recursive: true, force: true }).catch(() => {});
  }

  // ─────────── persistence ───────────

  /** Persist a recovery checkpoint before a worktree is touched on disk. */
  async checkpointWorkspace(ws: Workspace): Promise<void> {
    this.putWorkspace(ws);
    await this.saveState.flush();
  }

  private async writeState(): Promise<void> {
    if (!this.loaded) throw new Error('Cannot save state before a successful load');
    await writeFileAtomic(
      dataDir('state.json'),
      JSON.stringify({ workspaces: [...this.workspaces.values()], sessions: [...this.sessions.values()] }, null, 1),
    );
  }

  private async writeThreads(): Promise<void> {
    const ids = [...this.dirtyThreads];
    this.dirtyThreads.clear();
    await Promise.all(
      ids.map(async (id) => {
        const th = this.threads.get(id);
        if (!th || this.deleted.has(id)) return;
        try {
          await writeFileAtomic(path.join(threadDir(id), 'thread.json'), JSON.stringify(th));
          await this.dropIfDeleted(id);
        } catch (e) {
          if (!this.deleted.has(id)) {
            this.dirtyThreads.add(id);
            this.saveThreads();
          }
          console.error('[store] thread save failed', errMessage(e));
        }
      }),
    );
  }

  /** Flush everything; called on shutdown. */
  async flush(): Promise<void> {
    // A failed settings write must not let shutdown race a pending transcript or metadata write.
    const saves = await Promise.allSettled([this.saveState.flush(), this.saveThreads.flush(), this.saveSettingsDebounced.flush()]);
    await Promise.all([...this.logs.values()].map((l) => l.chain));
    for (const save of saves) if (save.status === 'rejected') throw save.reason;
  }

  /** Last-resort synchronous flush (process exit handlers cannot await). */
  flushSync(): void {
    if (!this.loaded) return; // a failed load must never replace the original state with defaults
    try {
      writeFileAtomicSync(dataDir('state.json'), JSON.stringify({ workspaces: [...this.workspaces.values()], sessions: [...this.sessions.values()] }, null, 1));
      for (const id of this.dirtyThreads) {
        const th = this.threads.get(id);
        if (th && !this.deleted.has(id)) writeFileAtomicSync(path.join(threadDir(id), 'thread.json'), JSON.stringify(th));
      }
      this.dirtyThreads.clear();
    } catch (e) {
      console.error('[store] flushSync failed', errMessage(e));
    }
  }
}

function foldLog(text: string): { items: Item[]; lines: number } {
  const order: ID[] = [];
  const map = new Map<ID, Item>();
  let lines = 0;
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    lines++;
    try {
      const obj = JSON.parse(line) as Item | { $del: ID };
      if ('$del' in obj) {
        map.delete(obj.$del);
        continue;
      }
      if (!map.has(obj.id)) order.push(obj.id);
      map.set(obj.id, obj);
    } catch {
      /* torn last line after a crash — skip */
    }
  }
  // An item deleted and written again is listed twice in `order`: it belongs at its last place.
  const last = new Map<ID, number>();
  order.forEach((id, i) => last.set(id, i));
  const items: Item[] = [];
  order.forEach((id, i) => {
    const it = map.get(id);
    if (it && last.get(id) === i) items.push(it);
  });
  return { items, lines };
}

function mergeSettings(base: Settings, patch: Partial<Settings>): Settings {
  const out = structuredClone(base) as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (v === undefined || !Object.hasOwn(DEFAULT_SETTINGS, k)) continue;
    const cur = out[k];
    if (v && typeof v === 'object' && !Array.isArray(v) && cur && typeof cur === 'object' && !('providerId' in (v as object))) {
      out[k] = { ...(cur as object), ...(v as object) };
    } else out[k] = v;
  }
  return out as unknown as Settings;
}
