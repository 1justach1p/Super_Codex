import { useMemo } from 'react';
import { create } from 'zustand';
import type {
  Attachment,
  Bootstrap,
  EngineStatus,
  GitStatus,
  ID,
  Item,
  Locale,
  ModelInfo,
  ModelRef,
  PermissionMode,
  Provider,
  Schedule,
  ServerEvent,
  Session,
  SessionKind,
  Settings,
  Thread,
  ThreadSnapshot,
  UsageSummary,
  Workspace,
} from '../../shared/types.ts';
import type { McpServerState } from '../../shared/mcp-types.ts';
import { parseGoalCommand } from '../../shared/goal.ts';
import { ApiError, api, connectEvents } from './api.ts';
import type { RequestOptions, SendMode } from './api.ts';
import { currentCss } from './fonts.ts';
import { detectLocale, setLocale, t } from './i18n/index.ts';
import { splitQuoted } from './quotes.ts';
import type { Quote, QuoteDraft } from './quotes.ts';
import { refusalText } from './servertext.ts';
import { hasUnsaved } from './unsaved.ts';
import { load, providerHints, save, uid } from './util.ts';

export type View = 'chat' | 'history' | 'search' | 'plans';
export type PanelTab = 'files' | 'changes';
export type SettingsTab = 'general' | 'providers' | 'runtimes' | 'mcp' | 'remote' | 'usage' | 'about';

export type ModalState =
  | { type: 'settings'; tab?: SettingsTab }
  | { type: 'folder' }
  | { type: 'commit'; workspaceId: ID; push?: boolean }
  | { type: 'provider'; providerId?: ID; presetId?: string }
  | { type: 'import' }
  /** Import conversations from other harnesses (Codex, Claude Code…). */
  | { type: 'import-sessions'; source?: string }
  | { type: 'schedule'; scheduleId?: ID }
  | { type: 'help' }
  | { type: 'confirm'; title: string; message?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void>; onCancel?: () => void }
  | { type: 'prompt'; title: string; label?: string; value?: string; placeholder?: string; confirmLabel?: string; multiline?: boolean; onSubmit: (value: string) => void | Promise<void> }
  | null;

export interface Toast {
  id: string;
  level: 'info' | 'warn' | 'error' | 'success';
  text: string;
}

export interface AppState {
  phase: 'loading' | 'pairing' | 'ready';
  pairingError?: 'pair.invalid' | 'pair.qrExpired' | 'pair.tooMany' | 'pair.failed' | 'err.network' | 'err.timeout';
  /** Live event stream is up. */
  connected: boolean;
  version: string;
  platform: string;
  hostname: string;
  home: string;
  dataDir?: string;
  local: boolean;
  deviceName?: string;
  settings: Settings | null;
  workspaces: Workspace[];
  sessions: Record<ID, Session>;
  threads: Record<ID, Thread>;
  providers: Provider[];
  engines: EngineStatus[];
  usage: UsageSummary | null;
  schedules: Schedule[];
  /** MCP servers and their connection state; null until the settings page asked for them. */
  mcp: McpServerState[] | null;
  git: Record<ID, GitStatus>;
  /** Transcripts of the threads that have been opened. */
  items: Record<ID, Item[]>;
  loaded: Record<ID, boolean>;
  /** Bumped when files in a workspace change, so file views refetch. */
  fsVersion: Record<ID, number>;

  view: View;
  activeSessionId: ID | null;
  /**
   * With no conversation open: the workspace whose start page shows (as in Codex). A
   * conversation is created by the first message sent there, not before.
   */
  startWorkspaceId: ID | null;
  /** The kind of conversation the start page creates. */
  startKind: SessionKind;
  /** The start page's composer: its model, effort and access choices until the conversation exists. */
  startDraft: Thread | null;
  /** The start page makes the conversation in a new worktree (from this branch; '' = the current one). */
  startWorktree: { base: string } | null;
  /** The start page is making the conversation's worktree. */
  startBusy: boolean;
  sidebarOpen: boolean;
  panelOpen: boolean;
  panelTab: PanelTab;
  /** The right panel's tabs, in order; a closed one comes back from its "+" menu. */
  panelTabs: PanelTab[];
  /** File shown in the right panel's viewer (workspace-relative path). */
  panelFile: string | null;
  /** Changed file whose diff is shown in the right panel. */
  panelDiff: string | null;
  modal: ModalState;
  toasts: Toast[];
  locale: Locale;
  isMobile: boolean;
  drafts: Record<ID, string>;
  /** Passages quoted into each conversation's composer (Reply on a selection), until sent. */
  quotes: Record<ID, Quote[]>;
  /** The reply box asked this conversation's composer to send now; the composer takes it (and clears it). */
  sendNow: { threadId: ID; n: number } | null;
  /** Per device: show every tool call instead of folding finished steps into one summary row. */
  expandTools: boolean;
  /** A call to bring into view in the conversation (opened, with a brief highlight); `n` counts requests. */
  reveal: { id: ID; n: number } | null;
  /** The host's IANA time zone (scheduled tasks run on its clock); unset until it says. */
  hostTimeZone?: string;
}

const MOBILE_QUERY = '(max-width: 760px)';
// One id per page load: two tabs on the same device are separate event subscribers — a duplicated
// tab too, which copies sessionStorage (a shared id made the two streams replace each other endlessly).
const clientId = uid('cl');

export const useStore = create<AppState>(() => ({
  phase: 'loading',
  connected: false,
  version: '',
  platform: '',
  hostname: '',
  home: '',
  local: true,
  settings: null,
  workspaces: [],
  sessions: {},
  threads: {},
  providers: [],
  engines: [],
  usage: null,
  schedules: [],
  mcp: null,
  git: {},
  items: {},
  loaded: {},
  fsVersion: {},
  view: 'chat',
  activeSessionId: load<ID | null>('sc.active', null),
  startWorkspaceId: load<ID | null>('sc.start', null),
  startKind: 'coding',
  startDraft: null,
  startWorktree: null,
  startBusy: false,
  sidebarOpen: window.matchMedia(MOBILE_QUERY).matches ? false : load('sc.sidebar', true),
  panelOpen: window.matchMedia(MOBILE_QUERY).matches ? false : load('sc.panel.open', false),
  panelTab: load<PanelTab>('sc.panel.tab', 'files'),
  panelTabs: panelTabsOf(load<unknown>('sc.panel.tabs', null)),
  panelFile: null,
  panelDiff: null,
  modal: null,
  toasts: [],
  locale: load<Locale | null>('sc.locale', null) ?? detectLocale(),
  isMobile: window.matchMedia(MOBILE_QUERY).matches,
  drafts: load<Record<ID, string>>('sc.drafts', {}),
  quotes: load<Record<ID, Quote[]>>('sc.quotes', {}),
  sendNow: null,
  expandTools: load('sc.tools.expand', false),
  reveal: null,
}));

const set = useStore.setState;
const get = useStore.getState;

setLocale(get().locale);

// ───────────────────────────── derived helpers ─────────────────────────────

export interface ModelChoice {
  provider: Provider;
  model: ModelInfo;
  ref: ModelRef;
}

export function allModels(providers: Provider[]): ModelChoice[] {
  const out: ModelChoice[] = [];
  for (const p of providers) {
    // Dormant: the provider needs an outside client that is switched off.
    if (!p.enabled || p.dormant) continue;
    for (const m of p.models) if (!m.hidden) out.push({ provider: p, model: m, ref: { providerId: p.id, modelId: m.id } });
  }
  return out;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
function isLocalEndpoint(url?: string): boolean {
  try {
    return !!url && LOCAL_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Find the model for the next turn. Keep explicitly selected managed providers on their billing
 * source when their session or model becomes unavailable.
 */
export function usableModel(providers: Provider[], ref: ModelRef | null | undefined, preferred?: ModelRef | null): ModelChoice | undefined {
  const ok = (c: ModelChoice | undefined) => (c && c.provider.enabled && !c.provider.dormant ? c : undefined);
  const own = ok(resolveModel(providers, ref));
  if (own) return own;
  if (ref && providers.some((p) => p.id === ref.providerId && p.officialAccount)) return undefined;
  const pref = ok(resolveModel(providers, preferred));
  if (pref) return pref;
  const api = ['openai-responses', 'openai-chat', 'anthropic', 'gemini'];
  for (const p of providers) {
    if (!p.enabled || p.dormant) continue;
    if (api.includes(p.type) && !p.officialAccount && !p.hasKey && !isLocalEndpoint(p.baseUrl)) continue;
    const id = p.defaultModel ?? p.models.find((m) => !m.hidden)?.id;
    if (id) return resolveModel(providers, { providerId: p.id, modelId: id });
  }
  return undefined;
}

export function resolveModel(providers: Provider[], ref: ModelRef | null | undefined): ModelChoice | undefined {
  if (!ref) return undefined;
  const provider = providers.find((p) => p.id === ref.providerId);
  if (!provider) return undefined;
  const model = provider.models.find((m) => m.id === ref.modelId);
  if (!model && provider.officialAccount) return undefined;
  return { provider, model: model ?? { id: ref.modelId }, ref };
}

/** The tab the active session shows: never a closed one. */
export function activeThreadOf(s: AppState): Thread | undefined {
  const se = s.activeSessionId ? s.sessions[s.activeSessionId] : undefined;
  if (!se) return undefined;
  const open = (id: ID | undefined) => (id && s.threads[id] && !s.threads[id].closed ? s.threads[id] : undefined);
  return open(se.activeThreadId) ?? se.threadIds.map(open).find(Boolean);
}

/** The tabs of a session that are on its tab strip. */
export function openThreadIds(s: Pick<AppState, 'threads'>, se: Session): ID[] {
  return se.threadIds.filter((id) => s.threads[id] && !s.threads[id].closed);
}

/** The workspace in view: the active conversation's, or the one whose start page shows. */
export function activeWorkspaceId(s: AppState): ID | null {
  const se = s.activeSessionId ? s.sessions[s.activeSessionId] : undefined;
  return se ? se.workspaceId : s.startWorkspaceId;
}

/** The project a workspace belongs to: itself, or the one a worktree was made from. */
export function projectOf(list: Workspace[], id: ID | null | undefined): Workspace | undefined {
  const ws = id ? list.find((w) => w.id === id) : undefined;
  return ws?.worktree ? (list.find((w) => w.id === ws.worktree!.parentId) ?? ws) : ws;
}

/** The projects (worktrees are not listed on their own: their conversations show under their project). */
export function topWorkspaces(list: Workspace[]): Workspace[] {
  return list.filter((w) => !w.worktree);
}

export const useActiveSession = () => useStore((s) => (s.activeSessionId ? s.sessions[s.activeSessionId] : undefined));
export const useActiveThread = () => useStore(activeThreadOf);
export const useActiveWorkspace = () =>
  useStore((s) => {
    const id = activeWorkspaceId(s);
    return id ? s.workspaces.find((w) => w.id === id) : undefined;
  });

// ───────────────────────────── start page ─────────────────────────────

const DRAFT = 'draft:';
/** The start page's composer stands on a draft tab with this id prefix; it never reaches the server. */
export const isDraftId = (id: ID) => id.startsWith(DRAFT);
/** The id of a project's start-page draft (its unsent text is kept under it, as a tab's is). */
export const draftIdOf = (workspaceId: ID): ID => DRAFT + workspaceId;

/** Keep the draft's effort, fast mode and context size right for its model, as the server does for a tab. */
function fitDraft(th: Thread, providers: Provider[], preferred?: ModelRef | null): Thread {
  const choice = usableModel(providers, th.model, preferred);
  const efforts = choice?.model.efforts ?? [];
  const effort = !efforts.length ? null : th.effort && efforts.includes(th.effort) ? th.effort : (choice?.model.defaultEffort ?? efforts[0]);
  return { ...th, effort, fast: th.fast && !!choice?.model.fast, stats: { ...th.stats, contextWindow: choice?.model.contextWindow ?? 0 } };
}

/**
 * The draft for a workspace's start page. Its model, effort and access come from the tab the user
 * was just in (as a new tab's do), else from the start page's last choices, else from Settings.
 */
function makeDraft(s: AppState, workspaceId: ID, from?: Thread): Thread {
  const st = s.settings;
  const blank: Thread = {
    id: draftIdOf(workspaceId),
    sessionId: '',
    workspaceId,
    title: '',
    createdAt: 0,
    updatedAt: 0,
    status: 'idle',
    model: st?.defaultModel ?? null,
    effort: st?.defaultEffort ?? null,
    permissionMode: st?.defaultPermissionMode ?? 'ask',
    fast: false,
    planMode: false,
    stats: { added: 0, removed: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, contextTokens: 0, contextWindow: 0, costUsd: 0, turns: 0 },
    queued: [],
  };
  const like = from ?? s.startDraft;
  const draft = like ? { ...blank, model: like.model, effort: like.effort, permissionMode: like.permissionMode, fast: like.fast, planMode: like.planMode } : blank;
  return fitDraft(draft, s.providers, st?.defaultModel);
}

// ───────────────────────────── right panel tabs ─────────────────────────────

const PANEL_TABS: PanelTab[] = ['files', 'changes'];

/**
 * The saved panel tabs, in the user's order; nothing saved (or nothing left) means the usual pair.
 * (Called while the store is created, before the constants below it exist: it keeps its own list.)
 */
function panelTabsOf(v: unknown): PanelTab[] {
  const all: PanelTab[] = ['files', 'changes'];
  const ordered = Array.isArray(v) ? [...new Set(v.filter((x): x is PanelTab => all.includes(x as PanelTab)))] : [];
  return ordered.length ? ordered : all;
}

/** The panel tabs with `tab` among them (added at the end when it had been closed). */
function withPanelTab(tab: PanelTab): PanelTab[] {
  const tabs = get().panelTabs;
  if (tabs.includes(tab)) return tabs;
  const next = [...tabs, tab];
  save('sc.panel.tabs', next);
  return next;
}
const EMPTY: Item[] = [];
export const useItems = (threadId: ID | undefined) => useStore((s) => (threadId ? (s.items[threadId] ?? EMPTY) : EMPTY));
/** Every selectable model. Memoised on the provider list: `allModels` builds new objects on each call. */
export function useModels(): ModelChoice[] {
  const providers = useStore((s) => s.providers);
  return useMemo(() => allModels(providers), [providers]);
}
/** What tells apart the usable providers that carry the same name (see `providerHints`). */
export function useProviderHints(): Map<string, string> {
  const providers = useStore((s) => s.providers);
  return useMemo(() => providerHints(providers.filter((p) => p.enabled && !p.dormant)), [providers]);
}

// ───────────────────────────── toasts ─────────────────────────────

export function toast(text: string, level: Toast['level'] = 'info', ms = 4200): void {
  const id = uid('t');
  set((s) => ({ toasts: [...s.toasts.slice(-3), { id, level, text }] }));
  window.setTimeout(() => set((s) => ({ toasts: s.toasts.filter((x) => x.id !== id) })), ms);
}

/** Report a failed request to the user in their language. */
export function reportError(e: unknown): void {
  if (e instanceof ApiError) {
    if (e.status === 401) {
      set({ phase: 'pairing' });
      return;
    }
    // Called off on purpose (`RequestOptions.signal`): nothing to report.
    if (e.status === 0 && e.message === 'ABORTED') return;
    toast(e.message === 'NETWORK' ? t('err.network') : e.status === 0 && e.message === 'TIMEOUT' ? t('err.timeout') : refusalText(e.code, e.message, t), 'error', 6000);
  } else toast(e instanceof Error ? e.message : String(e), 'error', 6000);
}

/** Run an async action, surfacing failures as a toast. Returns undefined on failure. */
export async function run<T>(fn: () => Promise<T>): Promise<T | undefined> {
  try {
    return await fn();
  } catch (e) {
    reportError(e);
    return undefined;
  }
}

// ───────────────────────────── live events ─────────────────────────────

let serverId: string | null = null;
let webBuild: string | undefined;
let disconnect: (() => void) | null = null;

/**
 * Threads whose transcript here may have missed events: the server streams only the thread on
 * screen, and nothing while the stream is down. They are loaded again when shown.
 */
const stale = new Set<ID>();
const markStale = () => {
  for (const id of Object.keys(get().loaded)) stale.add(id);
};

// Keep only recently viewed transcripts. Thread metadata and unsent drafts stay
// available for all live tabs; deleted tabs cannot be resurrected by a late load.
const recent = new Set<ID>();
function forgetTranscripts(ids: ID[]): void {
  if (!ids.length) return;
  const items = { ...get().items };
  const loaded = { ...get().loaded };
  for (const id of ids) {
    recent.delete(id);
    stale.delete(id);
    buffered.delete(id);
    applied.delete(id);
    loadSeq.delete(id);
    loading.delete(id);
    delete items[id];
    delete loaded[id];
  }
  set({ items, loaded });
}

function rememberTranscript(id: ID): void {
  recent.delete(id);
  recent.add(id);
  if (recent.size > 8) {
    const first = [...recent].find((tid) => tid !== activeThreadOf(get())?.id);
    if (first) forgetTranscripts([first]);
  }
}

function hasDraftOwner(id: ID): boolean {
  return isDraftId(id) ? get().workspaces.some((w) => draftIdOf(w.id) === id) : !!get().threads[id];
}

function pruneDrafts(): void {
  const { drafts, quotes } = get();
  const removed = [...new Set([...Object.keys(drafts), ...Object.keys(quotes)])].filter((id) => !hasDraftOwner(id));
  if (!removed.length) return;
  const next = { drafts: { ...drafts }, quotes: { ...quotes } };
  for (const id of removed) {
    delete next.drafts[id];
    delete next.quotes[id];
  }
  set(next);
  save('sc.drafts', next.drafts);
  save('sc.quotes', next.quotes);
}

function pairingError(e: unknown, qr = false): AppState['pairingError'] {
  if (e instanceof ApiError) {
    if (!e.status) return e.message === 'TIMEOUT' ? 'err.timeout' : 'err.network';
    if (e.status === 429) return 'pair.tooMany';
    if (e.status === 401 || e.code === 'BAD_CODE') return qr ? 'pair.qrExpired' : 'pair.invalid';
  }
  return 'pair.failed';
}

function applyBootstrap(b: Bootstrap): void {
  if ((get().version && get().version !== b.version) || (webBuild && b.webBuild && webBuild !== b.webBuild)) {
    toast(t('conn.updated'), 'info', 30_000);
  }
  webBuild = b.webBuild;
  const sessions: Record<ID, Session> = {};
  for (const se of b.sessions) sessions[se.id] = se;
  const threads: Record<ID, Thread> = {};
  for (const th of b.threads) threads[th.id] = th;
  let active = get().activeSessionId;
  if (active && !sessions[active]) active = null;
  let start = get().startWorkspaceId;
  if (start && !b.workspaces.some((w) => w.id === start)) start = null;
  // A conversation whose tabs are all closed shows its project's start page.
  if (active && !sessions[active].threadIds.some((id) => threads[id] && !threads[id].closed)) {
    start = projectOf(b.workspaces, sessions[active].workspaceId)?.id ?? null;
    active = null;
  }
  if (start) start = projectOf(b.workspaces, start)?.id ?? null;
  if (!active && !start) {
    const latest = b.sessions.filter((x) => !x.archived && x.threadIds.some((id) => threads[id] && !threads[id].closed)).sort((a, c) => c.updatedAt - a.updatedAt)[0];
    active = latest?.id ?? null;
    if (!active) start = topWorkspaces(b.workspaces)[0]?.id ?? null;
  }
  set({
    phase: 'ready',
    pairingError: undefined,
    version: b.version,
    platform: b.platform,
    hostname: b.hostname,
    home: b.home,
    dataDir: b.dataDir,
    local: b.local,
    deviceName: b.deviceName,
    settings: b.settings,
    workspaces: b.workspaces,
    sessions,
    threads,
    providers: b.providers,
    engines: b.engines,
    usage: b.usage,
    schedules: b.schedules,
    hostTimeZone: b.timeZone,
    activeSessionId: active,
    startWorkspaceId: active ? null : start,
  });
  forgetTranscripts([...new Set([...Object.keys(get().loaded), ...loading.keys()])].filter((id) => !threads[id]));
  pruneDrafts();
  if (!active && start) {
    set({ startDraft: makeDraft(get(), start) });
    // The start page shows the branch, and offers a worktree, from the project's Git status.
    void actions.refreshGit(start);
  }
  applyAppearance(b.settings);
}

export function applyAppearance(s: Settings): void {
  const root = document.documentElement;
  const dark = s.theme === 'dark' || (s.theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  root.dataset.theme = dark ? 'dark' : 'light';
  root.style.setProperty('--font-size', `${s.fontSize}px`);
  root.style.setProperty('--code-font-size', `${s.codeFontSize}px`);
  if (s.fontFamily?.trim()) {
    root.style.setProperty('--font-ui', currentCss(s.fontFamily));
    root.dataset.font = 'custom';
  } else {
    root.style.removeProperty('--font-ui');
    delete root.dataset.font;
  }
  if (s.codeFontFamily?.trim()) root.style.setProperty('--font-mono', currentCss(s.codeFontFamily));
  else root.style.removeProperty('--font-mono');
  // The conversation may have a face of its own (Claude's "chat font"); otherwise it follows the interface.
  if (s.proseFontFamily?.trim()) root.style.setProperty('--font-prose', currentCss(s.proseFontFamily));
  else root.style.removeProperty('--font-prose');
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#191919' : '#ffffff');
}

function upsertItem(list: Item[], item: Item): Item[] {
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i].id === item.id) {
      const next = list.slice();
      next[i] = item;
      return next;
    }
  }
  return [...list, item];
}

type ThreadEvent = Extract<ServerEvent, { t: 'item' | 'item_del' | 'delta' }>;

/**
 * Live events of a thread whose snapshot is on its way, with the server run that numbered
 * them: once it lands, those it does not include yet are applied on top of it.
 */
const buffered = new Map<ID, { server: string | null; ev: ThreadEvent }[]>();
/** Per thread: the `seq` of the last event its transcript here includes, and the server run that numbered it. */
const applied = new Map<ID, { seq: number; server: string | null }>();

function applyThreadEvent(ev: ThreadEvent, server: string | null = serverId): void {
  if (!get().threads[ev.threadId]) return;
  const waiting = buffered.get(ev.threadId);
  if (waiting) {
    waiting.push({ server, ev });
    return;
  }
  if (ev.seq !== undefined) {
    const at = applied.get(ev.threadId);
    // Already in what is shown (a snapshot taken after it), or sent twice.
    if (at && at.server === server && ev.seq <= at.seq) return;
    // Numbered by another run of the server than what is shown: no comparing them, and what is
    // shown is out of date (a restart reloads the thread on screen).
    if (at && at.server !== server) stale.add(ev.threadId);
    // Some were never streamed here (the connection dropped them): reload rather than show a
    // transcript with a hole in it.
    else if (at && ev.seq > at.seq + 1) {
      stale.add(ev.threadId);
      if (wanted === ev.threadId) void actions.loadThread(ev.threadId);
    }
    applied.set(ev.threadId, { seq: ev.seq, server });
  }
  reduceThreadEvent(ev);
}

function reduceThreadEvent(ev: ThreadEvent): void {
  switch (ev.t) {
    case 'item':
      set((s) => (s.loaded[ev.threadId] ? { items: { ...s.items, [ev.threadId]: upsertItem(s.items[ev.threadId] ?? [], ev.item) } } : s));
      break;
    case 'item_del':
      set((s) => (s.loaded[ev.threadId] ? { items: { ...s.items, [ev.threadId]: (s.items[ev.threadId] ?? []).filter((i) => i.id !== ev.itemId) } } : s));
      break;
    case 'delta':
      set((s) => {
        const list = s.items[ev.threadId];
        if (!list) return s;
        for (let i = list.length - 1; i >= 0; i--) {
          const it = list[i];
          if (it.id !== ev.itemId) continue;
          const next = list.slice();
          const rec = it as unknown as Record<string, unknown>;
          next[i] = { ...it, [ev.field]: ((rec[ev.field] as string) ?? '') + ev.text } as Item;
          return { items: { ...s.items, [ev.threadId]: next } };
        }
        return s;
      });
      break;
  }
}

/** The latest load of a thread is over: show its snapshot (if any), then what came meanwhile that it does not include. */
function settleLoad(threadId: ID, snap: ThreadSnapshot | undefined, requested: Thread): void {
  const waiting = buffered.get(threadId) ?? [];
  buffered.delete(threadId);
  if (!get().threads[threadId]) return;
  if (snap) {
    rememberTranscript(threadId);
    // Up to date only while the server streams it here; otherwise it is loaded again when shown.
    if (wanted === threadId) stale.delete(threadId);
    else stale.add(threadId);
    set((s) => ({ items: { ...s.items, [threadId]: snap.items }, loaded: { ...s.loaded, [threadId]: true }, threads: s.threads[threadId] === requested ? { ...s.threads, [threadId]: snap.thread } : s.threads }));
    if (snap.seq !== undefined) applied.set(threadId, { seq: snap.seq, server: snap.server ?? null });
    else applied.delete(threadId);
  } else if (get().loaded[threadId]) stale.add(threadId);
  for (const x of waiting) applyThreadEvent(x.ev, x.server);
}

function showAfterDelete(workspaceId: ID | null, kind: SessionKind = 'coding'): void {
  if (get().view === 'chat') {
    unguarded(() => actions.showStart(workspaceId, kind));
    return;
  }
  // History, search and plans keep their current view and scroll position.
  const ws = projectOf(get().workspaces, workspaceId);
  set({ activeSessionId: null, startWorkspaceId: ws?.id ?? null, startDraft: ws ? makeDraft(get(), ws.id) : null, startKind: kind, startWorktree: null });
  save('sc.active', null);
  save('sc.start', ws?.id ?? null);
}

function applyEvent(ev: ServerEvent): void {
  switch (ev.t) {
    case 'hello':
      // A different server id means the host restarted: everything we hold may be stale.
      if (serverId && serverId !== ev.serverId) void actions.resync();
      serverId = ev.serverId;
      // The stream is (re)established: the server knows nothing about this connection's threads yet.
      void syncSubscriptions(true);
      break;
    case 'workspace':
      set((s) => ({ workspaces: ev.op === 'del' ? s.workspaces.filter((w) => w.id !== ev.workspace.id) : [...s.workspaces.filter((w) => w.id !== ev.workspace.id), ev.workspace].sort((a, b) => a.order - b.order) }));
      // (The project is gone: there is nothing to stay on, unsaved edits or not.)
      if (ev.op === 'del') {
        pruneDrafts();
        if (get().startWorkspaceId === ev.workspace.id) showAfterDelete(topWorkspaces(get().workspaces)[0]?.id ?? null);
      }
      break;
    case 'session': {
      // The conversation in view was deleted: its workspace's start page shows, not some other conversation.
      const shown = ev.op === 'del' && get().activeSessionId === ev.session.id;
      set((s) => {
        const sessions = { ...s.sessions };
        if (ev.op === 'del') delete sessions[ev.session.id];
        else sessions[ev.session.id] = ev.session;
        return { sessions };
      });
      if (shown) showAfterDelete(ev.session.workspaceId, ev.session.kind);
      break;
    }
    case 'thread':
      if (ev.op === 'del') {
        forgetTranscripts([ev.thread.id]);
      }
      set((s) => {
        const threads = { ...s.threads };
        if (ev.op === 'del') {
          delete threads[ev.thread.id];
          return { threads };
        }
        threads[ev.thread.id] = ev.thread;
        return { threads };
      });
      if (ev.op === 'del') pruneDrafts();
      break;
    case 'item':
    case 'item_del':
    case 'delta':
      applyThreadEvent(ev);
      break;
    case 'providers':
      set({ providers: ev.providers });
      break;
    case 'engines':
      set({ engines: ev.engines });
      break;
    case 'settings':
      set({ settings: ev.settings });
      applyAppearance(ev.settings);
      break;
    case 'usage':
      set({ usage: ev.usage });
      break;
    case 'schedules':
      set({ schedules: ev.schedules });
      break;
    case 'mcp':
      set({ mcp: ev.servers });
      break;
    case 'git':
      set((s) => ({ git: { ...s.git, [ev.workspaceId]: ev.status } }));
      break;
    case 'fs':
      set((s) => ({ fsVersion: { ...s.fsVersion, [ev.workspaceId]: (s.fsVersion[ev.workspaceId] ?? 0) + 1 } }));
      break;
    case 'toast':
      toast(ev.text, ev.level);
      break;
  }
}

/** The thread the server should stream to this tab ('' = none), and what it was last told successfully. */
let wanted = '';
let told: string | null = null;
let telling: Promise<void> = Promise.resolve();
function syncSubscriptions(force = false): Promise<void> {
  const th = activeThreadOf(get());
  const key = th ? th.id : '';
  // A thread leaving the subscription stops receiving its events: what is held of it goes stale.
  if (wanted && wanted !== key) stale.add(wanted);
  wanted = key;
  if (!force && key === told) return telling;
  // One request at a time, the latest wish last: an earlier one that is slow to arrive cannot
  // overwrite a later one on the server.
  telling = telling.then(async () => {
    if (!force && told === wanted) return;
    const now = wanted;
    try {
      await api.subscribe(clientId, now ? [now] : []);
      told = now;
    } catch (e) {
      told = null;
      // Not told: try again while the stream is up (a new stream subscribes again by itself).
      if (!(e instanceof ApiError && e.status >= 400 && e.status < 500) && get().connected) window.setTimeout(() => void syncSubscriptions(), 2000);
    }
  });
  return telling;
}

// ───────────────────────────── unsaved edits ─────────────────────────────

/** Set while a navigation runs that the user already agreed to, or that has to happen anyway. */
let leaving = false;

/** Ask whether to discard the unsaved changes of an editor (the file viewer) that leaving would unmount. */
function confirmLeave(): Promise<boolean> {
  return new Promise((resolve) =>
    actions.confirm({ title: t('files.discardTitle'), confirmLabel: t('files.discard'), danger: true, onConfirm: () => resolve(true), onCancel: () => resolve(false) }),
  );
}

/** Whether a navigation may go ahead now. With unsaved edits the user is asked, and `retry` runs once they agree. */
function mayLeave(retry: () => void): boolean {
  if (leaving || !hasUnsaved()) return true;
  void confirmLeave().then((ok) => ok && unguarded(retry));
  return false;
}

/** Run a navigation without asking about unsaved edits. */
function unguarded<T>(fn: () => T): T {
  const was = leaving;
  leaving = true;
  try {
    return fn();
  } finally {
    leaving = was;
  }
}

/** Snapshot requests per thread: only the latest one's answer is kept (they can come back out of order). */
const loadSeq = new Map<ID, symbol>();
let initialized = false;
let navigation = 0;
const loading = new Map<ID, Promise<void>>();

/** The conversation a start page is creating, so that a second message sent meanwhile goes into it. */
let starting: { workspaceId: ID; thread: Promise<ID | undefined> } | null = null;

// ───────────────────────────── actions ─────────────────────────────

export const actions = {
  async init(): Promise<void> {
    // StrictMode mounts twice in development. Consume the one-time QR only once.
    if (initialized) return;
    initialized = true;
    // A QR code carries a one-time pairing token in the URL fragment.
    const m = location.hash.match(/pair=([\w-]+)/);
    if (m) {
      history.replaceState(null, '', location.pathname + location.search);
      await api.pair({ token: m[1] }).catch((e) => set({ pairingError: pairingError(e, true) }));
    }
    window.matchMedia(MOBILE_QUERY).addEventListener('change', (e) => set({ isMobile: e.matches, ...(e.matches ? { sidebarOpen: false, panelOpen: false } : { sidebarOpen: load('sc.sidebar', true), panelOpen: load('sc.panel.open', false) }) }));
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      const st = get().settings;
      if (st) applyAppearance(st);
    });
    await actions.resync();
  },

  async resync(): Promise<void> {
    // (Called at start and when the host restarted: nothing held of the transcripts can be trusted.)
    markStale();
    try {
      applyBootstrap(await api.bootstrap());
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        set({ phase: 'pairing' });
        return;
      }
      // The host is not reachable yet; keep trying quietly.
      window.setTimeout(() => void actions.resync(), 2000);
      return;
    }
    if (!disconnect) {
      disconnect = connectEvents(clientId, {
        onEvent: applyEvent,
        onOpen: () => {
          const was = get().connected;
          set({ connected: true });
          // After a dropped connection we may have missed events: reload what is on screen.
          if (!was && serverId) void actions.refreshVisible();
        },
        onDown: () => set({ connected: false }),
        onUnauthorized: () => {
          // The device was unpaired: stop the stream and ask to pair again (pairing starts a new one).
          disconnect?.();
          disconnect = null;
          set({ phase: 'pairing', connected: false });
        },
      });
    }
    const th = activeThreadOf(get());
    if (th) void actions.loadThread(th.id, true);
    const se = get().activeSessionId ? get().sessions[get().activeSessionId!] : undefined;
    if (se) void actions.refreshGit(se.workspaceId);
  },

  async refreshVisible(): Promise<void> {
    // Events were missed while the stream was down: every transcript held here is out of date.
    markStale();
    try {
      applyBootstrap(await api.bootstrap());
    } catch {
      return;
    }
    told = null;
    const th = activeThreadOf(get());
    if (th) await actions.loadThread(th.id, true);
  },

  async pair(code: string): Promise<boolean> {
    try {
      await api.pair({ code });
    } catch (e) {
      set({ pairingError: pairingError(e) });
      return false;
    }
    set({ phase: 'loading' });
    await actions.resync();
    return true;
  },

  setLocale(locale: Locale): void {
    save('sc.locale', locale);
    setLocale(locale);
    set({ locale });
  },

  setView(view: View): void {
    // Another view takes the place of the conversation and its panel.
    if (view !== 'chat' && get().view === 'chat' && !mayLeave(() => actions.setView(view))) return;
    navigation++;
    set({ view, ...(get().isMobile ? { sidebarOpen: false } : {}) });
  },

  toggleSidebar(open?: boolean): void {
    const next = open ?? !get().sidebarOpen;
    set({ sidebarOpen: next });
    if (!get().isMobile) save('sc.sidebar', next);
  },

  togglePanel(open?: boolean, tab?: PanelTab): void {
    const next = open ?? !get().panelOpen;
    if (((!next && get().panelOpen) || (tab && tab !== get().panelTab)) && !mayLeave(() => actions.togglePanel(open, tab))) return;
    if (tab) set({ panelTab: tab, panelTabs: withPanelTab(tab) });
    else if (!get().panelTabs.includes(get().panelTab)) set({ panelTab: get().panelTabs[0] });
    set({ panelOpen: next });
    if (!get().isMobile) save('sc.panel.open', next);
    if (tab) save('sc.panel.tab', tab);
  },

  setPanelTab(tab: PanelTab): void {
    if (!mayLeave(() => actions.setPanelTab(tab))) return;
    set({ panelTab: tab, panelTabs: withPanelTab(tab), panelFile: null, panelDiff: null });
    save('sc.panel.tab', tab);
  },

  /** Close a tab of the right panel; closing the last one closes the panel, which opens again with both. */
  closePanelTab(tab: PanelTab): void {
    const tabs = get().panelTabs;
    const at = tabs.indexOf(tab);
    if (at < 0) return;
    const rest = tabs.filter((x) => x !== tab);
    // Closing the files tab, or the panel, takes the file viewer away.
    if ((tab === 'files' || !rest.length) && !mayLeave(() => actions.closePanelTab(tab))) return;
    if (!rest.length) {
      set({ panelTabs: [...PANEL_TABS] });
      save('sc.panel.tabs', PANEL_TABS);
      unguarded(() => actions.togglePanel(false));
      return;
    }
    const was = get().panelTab;
    const active = was === tab ? (rest[at] ?? rest[at - 1]) : was;
    set({ panelTabs: rest, panelTab: active, ...(active !== was ? { panelFile: null, panelDiff: null } : {}) });
    save('sc.panel.tabs', rest);
    save('sc.panel.tab', active);
  },

  openFile(path: string | null): void {
    if (path !== get().panelFile && !mayLeave(() => actions.openFile(path))) return;
    set({ panelOpen: true, panelTab: 'files', panelTabs: withPanelTab('files'), panelFile: path, panelDiff: null });
  },

  openDiff(path: string | null): void {
    if (!mayLeave(() => actions.openDiff(path))) return;
    set({ panelOpen: true, panelTab: 'changes', panelTabs: withPanelTab('changes'), panelDiff: path, panelFile: null });
  },

  modal(modal: ModalState): void {
    set({ modal });
  },

  async loadThread(threadId: ID, force = false): Promise<void> {
    const requested = get().threads[threadId];
    if (!requested) return;
    if (!force && get().loaded[threadId] && !stale.has(threadId)) {
      rememberTranscript(threadId);
      void syncSubscriptions();
      return;
    }
    // Already on its way (opening a conversation asks twice: openSession and the subscription listener).
    const pending = loading.get(threadId);
    if (pending && !force) return pending;
    const seq = Symbol();
    loadSeq.set(threadId, seq);
    // What streams in from now on waits for the snapshot, and is applied on top of it where newer.
    if (!buffered.has(threadId)) buffered.set(threadId, []);
    const job = (async () => {
      let snap: ThreadSnapshot | undefined;
      try {
        // Subscribe first so nothing streamed during the fetch is lost.
        await syncSubscriptions(true);
        snap = await run(() => api.thread(threadId));
      } finally {
        // A later request for this thread was made meanwhile: its answer is the one to keep.
        // (Settled even on a failure, so the events held back for it are not held forever.)
        if (loadSeq.get(threadId) === seq) settleLoad(threadId, snap, requested);
      }
    })();
    loading.set(threadId, job);
    try {
      await job;
    } finally {
      if (loading.get(threadId) === job) loading.delete(threadId);
    }
  },

  async openSession(sessionId: ID, threadId?: ID): Promise<void> {
    if (!get().sessions[sessionId]) return;
    const visit = ++navigation;
    // Another conversation (or tab) closes the file the panel shows: unsaved edits are asked about first.
    if (!leaving && hasUnsaved() && !(await confirmLeave())) return;
    const se = get().sessions[sessionId];
    if (!se) return;
    const threads = get().threads;
    const isOpen = (id: ID | undefined) => !!id && !!threads[id] && !threads[id].closed;
    // The tab it showed last; with every tab closed, the one it showed last comes back.
    const tid = threadId ?? (isOpen(se.activeThreadId) ? se.activeThreadId : (se.threadIds.find(isOpen) ?? se.activeThreadId ?? se.threadIds[se.threadIds.length - 1]));
    // Do not navigate optimistically to a closed tab. A rejected update must
    // leave the previous tab, editor and session selection intact.
    if (tid && threads[tid]?.closed) {
      const opened = await run(() => api.updateThread(tid, { closed: false }));
      if (!opened || visit !== navigation || !get().threads[tid] || !get().sessions[sessionId]) return;
      set((s) => ({ threads: { ...s.threads, [tid]: { ...s.threads[tid], closed: undefined } }, sessions: { ...s.sessions, [sessionId]: { ...s.sessions[sessionId], activeThreadId: tid } } }));
    }
    if (visit !== navigation) return;
    set({ activeSessionId: sessionId, startWorkspaceId: null, view: 'chat', panelFile: null, panelDiff: null, ...(get().isMobile ? { sidebarOpen: false } : {}) });
    save('sc.active', sessionId);
    save('sc.start', null);
    if (tid && !threads[tid]?.closed && se.activeThreadId !== tid) {
      set((s) => ({ sessions: { ...s.sessions, [sessionId]: { ...s.sessions[sessionId], activeThreadId: tid } } }));
      void api.updateSession(sessionId, { activeThreadId: tid }).catch(() => {});
    }
    if (tid) await actions.loadThread(tid);
    void actions.refreshGit(se.workspaceId);
  },

  /**
   * Show a workspace's start page, as Codex does for a new chat: nothing is created until the
   * first message is sent from it. `null` (no workspace left) shows the empty window.
   */
  showStart(workspaceId: ID | null, kind: SessionKind = 'coding', from: Thread | undefined = activeThreadOf(get()), worktree?: { base: string } | null): void {
    if (!mayLeave(() => actions.showStart(workspaceId, kind, from, worktree))) return;
    navigation++;
    const s = get();
    // A worktree has no start page of its own: a new conversation starts from its project.
    const ws = projectOf(s.workspaces, workspaceId);
    const keep = ws && ws.id === s.startWorkspaceId ? s.startWorktree : null;
    set({ activeSessionId: null, startWorkspaceId: ws?.id ?? null, startKind: kind, startWorktree: kind === 'chat' ? null : worktree !== undefined ? worktree : keep, view: 'chat', panelFile: null, panelDiff: null, ...(ws ? { startDraft: makeDraft(s, ws.id, from) } : {}), ...(s.isMobile ? { sidebarOpen: false } : {}) });
    save('sc.active', null);
    save('sc.start', ws?.id ?? null);
    if (ws) void actions.refreshGit(ws.id);
  },

  /** The first message on a start page: create the conversation with the choices made there, then send it. */
  async sendFromStart(text: string, attachments: Attachment[] = []): Promise<boolean> {
    const s = get();
    const draft = s.startDraft;
    const wsId = s.startWorkspaceId;
    if (!draft || !wsId) return false;
    // Sent again while the first message is still making the conversation (a worktree takes a
    // moment): it goes into that conversation, after the first one, instead of making another.
    if (starting?.workspaceId === wsId) {
      const id = await starting.thread;
      return id ? actions.send(id, text, attachments) : false;
    }
    // The conversation that opens closes the file the panel shows: unsaved edits are asked about first.
    if (!leaving && hasUnsaved() && !(await confirmLeave())) return false;
    let created: { session: Session; thread: Thread } | undefined;
    const worktree = s.startKind === 'chat' ? null : s.startWorktree;
    let settle: (id: ID | undefined) => void = () => {};
    const mine = { workspaceId: wsId, thread: new Promise<ID | undefined>((resolve) => (settle = resolve)) };
    starting = mine;
    try {
      // Making a worktree takes a moment (a checkout of the repository): say so meanwhile.
      if (worktree) set({ startBusy: true });
      created = await api.createSession(wsId, { kind: s.startKind, model: draft.model, effort: draft.effort, permissionMode: draft.permissionMode, ...(worktree ? { worktree } : {}) }).finally(() => set({ startBusy: false }));
      let thread = created.thread;
      if (draft.fast || draft.planMode) thread = await api.updateThread(thread.id, { fast: draft.fast, planMode: draft.planMode });
      const { session } = created;
      set((st) => ({ sessions: { ...st.sessions, [session.id]: session }, threads: { ...st.threads, [thread.id]: thread } }));
      // Open (and subscribe to) the conversation first, so the message and the answer stream into it.
      await unguarded(() => actions.openSession(session.id, thread.id));
      await api.send(thread.id, text, attachments);
      settle(thread.id);
      return true;
    } catch (e) {
      settle(undefined);
      reportError(e);
      // Nothing was said in it: do not leave an empty conversation behind.
      if (created) await api.deleteSession(created.session.id).catch(() => {});
      return false;
    } finally {
      if (starting === mine) starting = null;
    }
  },

  /** "New session" opens the workspace's start page; the conversation exists once something is sent. */
  async newSession(workspaceId: ID, kind: SessionKind = 'coding', worktree?: { base: string } | null): Promise<void> {
    actions.showStart(workspaceId, kind, undefined, worktree);
  },

  /** The start page's Local / Worktree choice. */
  setStartWorktree(worktree: { base: string } | null): void {
    set({ startWorktree: worktree });
  },

  async openThread(threadId: ID): Promise<void> {
    const th = get().threads[threadId];
    if (th) await actions.openSession(th.sessionId, threadId);
  },

  /** Open a new tab in the active session, optionally with text waiting in its composer. */
  async newThread(draft?: string): Promise<void> {
    const sid = get().activeSessionId;
    if (!sid) return;
    // Asked before the tab exists (the new tab closes the file the panel shows).
    if (!leaving && hasUnsaved() && !(await confirmLeave())) return;
    const th = await run(() => api.createThread(sid));
    if (!th) return;
    stale.delete(th.id);
    rememberTranscript(th.id);
    set((s) => ({ threads: { ...s.threads, [th.id]: th }, items: { ...s.items, [th.id]: [] }, loaded: { ...s.loaded, [th.id]: true } }));
    if (draft) actions.restoreDraft(th.id, draft);
    await unguarded(() => actions.openSession(sid, th.id));
  },

  /**
   * Close a tab. Its conversation is kept (the sidebar, History, Search and the tab menu's
   * "recently closed" bring it back); an untouched tab is simply dropped. Closing the last open
   * tab shows the workspace's start page.
   */
  async closeTab(threadId: ID): Promise<void> {
    const shown = (st: AppState) => !!st.threads[threadId] && st.activeSessionId === st.threads[threadId].sessionId && activeThreadOf(st)?.id === threadId;
    // Closing the tab on screen leaves it: unsaved edits are asked about first (keeping them keeps the tab).
    if (shown(get()) && !leaving && hasUnsaved() && !(await confirmLeave())) return;
    const s = get();
    const th = s.threads[threadId];
    if (!th) return;
    const se = s.sessions[th.sessionId];
    const items = s.items[threadId];
    const untouched = th.stats.turns === 0 && th.status === 'idle' && !th.queued.length && !items?.length;
    const visit = navigation;
    const ok = await run(async () => {
      if (untouched) await api.deleteThread(threadId);
      else await api.updateThread(threadId, { closed: true });
      return true;
    });
    if (!ok) return;
    // An SSE event may already have selected another tab. Never put an old
    // Thread object back over new stream events, even when the request fails.
    if (visit === navigation && shown(s) && get().activeSessionId === th.sessionId && get().view === 'chat') {
      const open = se ? openThreadIds(s, se) : [];
      const at = open.indexOf(threadId);
      const next = open[at + 1] ?? open[at - 1];
      unguarded(() => {
        if (se && next && get().threads[next] && !get().threads[next].closed) void actions.openSession(se.id, next);
        else actions.showStart(th.workspaceId, se?.kind ?? 'coding', th);
      });
    }
    if (!untouched && get().threads[threadId] === th) {
      set((st) => ({ threads: { ...st.threads, [threadId]: { ...th, closed: true } } }));
    }
  },

  async addWorkspace(path: string, create = false): Promise<Workspace | undefined> {
    const ws = await run(() => api.createWorkspace(path, { create }));
    if (ws) {
      set((s) => ({ workspaces: [...s.workspaces.filter((w) => w.id !== ws.id), ws].sort((a, b) => a.order - b.order) }));
      await actions.newSession(ws.id);
    }
    return ws;
  },

  async pickWorkspace(): Promise<void> {
    set({ modal: { type: 'folder' } });
  },

  /** Bring a call of the open conversation into view: its folded step opens, the call opens and is highlighted. */
  revealItem(id: ID): void {
    set({ reveal: { id, n: (get().reveal?.n ?? 0) + 1 } });
  },

  setExpandTools(on: boolean): void {
    set({ expandTools: on });
    save('sc.tools.expand', on);
  },

  setDraft(threadId: ID, text: string): void {
    if (text && !hasDraftOwner(threadId)) return;
    const drafts = { ...get().drafts };
    if (text) drafts[threadId] = text;
    else delete drafts[threadId];
    set({ drafts });
    save('sc.drafts', drafts);
  },

  setQuotes(threadId: ID, list: Quote[], sendNow = false): void {
    if (list.length && !hasDraftOwner(threadId)) return;
    const quotes = { ...get().quotes };
    if (list.length) quotes[threadId] = list;
    else delete quotes[threadId];
    // One update: the composer sees the new quote and the request to send together.
    set({ quotes, ...(sendNow ? { sendNow: { threadId, n: (get().sendNow?.n ?? 0) + 1 } } : {}) });
    save('sc.quotes', quotes);
  },

  /** Quote a passage into the conversation's composer (Reply); `sendNow`: and send the message at once. */
  addQuote(threadId: ID, q: QuoteDraft, sendNow = false): void {
    const reply = q.reply?.trim();
    actions.setQuotes(threadId, [...(get().quotes[threadId] ?? []), { id: uid('q'), text: q.text, ...(reply ? { reply } : {}) }], sendNow);
  },

  /** Change what a quote card says in reply; `sendNow`: and send the message at once. */
  updateQuote(threadId: ID, id: string, reply: string, sendNow = false): void {
    const r = reply.trim();
    actions.setQuotes(
      threadId,
      (get().quotes[threadId] ?? []).map((q) => (q.id === id ? { id: q.id, text: q.text, ...(r ? { reply: r } : {}) } : q)),
      sendNow,
    );
  },

  removeQuote(threadId: ID, id: string): void {
    actions.setQuotes(
      threadId,
      (get().quotes[threadId] ?? []).filter((q) => q.id !== id),
    );
  },

  /** The composer takes a send request made for its conversation (once). */
  takeSendNow(threadId: ID): boolean {
    if (get().sendNow?.threadId !== threadId) return false;
    set({ sendNow: null });
    return true;
  },

  /** Put a sent message back into a composer: its leading quotes as quote cards again, the rest as text. */
  restoreDraft(threadId: ID, body: string): void {
    const { quotes, text } = splitQuoted(body);
    if (quotes.length) actions.setQuotes(threadId, [...(get().quotes[threadId] ?? []), ...quotes.map((q) => ({ id: uid('q'), ...q }))]);
    actions.setDraft(threadId, text);
  },

  /** `mode`: for a message typed while the agent works, into its turn (`steer`) or after it (`queue`). */
  async send(threadId: ID, text: string, attachments: Attachment[] = [], mode?: SendMode): Promise<boolean> {
    if (isDraftId(threadId)) return actions.sendFromStart(text, attachments);
    const goalCmd = parseGoalCommand(text);
    const goal = get().threads[threadId]?.goal;
    if (goalCmd?.kind === 'edit' && goal) {
      actions.editGoal(threadId);
      return true;
    }
    // As in Codex, a new goal does not silently replace one that is not finished.
    if (goalCmd?.kind === 'set' && goal && goal.status !== 'complete') {
      const replace = await new Promise<boolean>((resolve) =>
        actions.confirm({
          title: t('goal.replaceTitle'),
          message: t('goal.replaceMessage', { objective: goal.objective }),
          confirmLabel: t('goal.replace'),
          cancelLabel: t('goal.keep'),
          onConfirm: () => resolve(true),
          onCancel: () => resolve(false),
        }),
      );
      if (!replace) return false;
    }
    try {
      await api.send(threadId, text, attachments, mode);
      return true;
    } catch (e) {
      reportError(e);
      return false;
    }
  },

  interrupt(threadId: ID): void {
    void run(() => api.interrupt(threadId));
  },

  /** Edit the standing goal's objective (Codex's `/goal edit`). */
  editGoal(threadId: ID): void {
    const goal = get().threads[threadId]?.goal;
    if (!goal) return;
    actions.prompt({
      title: t('goal.editTitle'),
      value: goal.objective,
      confirmLabel: t('goal.editSave'),
      multiline: true,
      onSubmit: (objective) => void run(() => api.editGoal(threadId, objective)),
    });
  },

  async patchThread(threadId: ID, p: { model?: ModelRef | null; effort?: string | null; permissionMode?: PermissionMode; fast?: boolean; planMode?: boolean; title?: string }): Promise<void> {
    if (isDraftId(threadId)) {
      // The start page's choices stay here until its conversation exists; like a tab's, they become the defaults.
      const d = get().startDraft;
      if (d) set({ startDraft: fitDraft({ ...d, ...p } as Thread, get().providers, get().settings?.defaultModel) });
      const next: Partial<Settings> = {};
      if (p.model !== undefined) next.defaultModel = p.model;
      if (p.effort !== undefined) next.defaultEffort = p.effort;
      if (p.permissionMode !== undefined) next.defaultPermissionMode = p.permissionMode;
      if (Object.keys(next).length) await actions.updateSettings(next);
      return;
    }
    // Optimistic: the pickers should feel instant.
    const prev = get().threads[threadId];
    if (!prev) return;
    const optimistic = { ...prev, ...p } as Thread;
    set((s) => ({ threads: { ...s.threads, [threadId]: optimistic } }));
    const th = await run(() => api.updateThread(threadId, p));
    // Neither rollback nor success can undo a newer pick, event or deletion.
    if (get().threads[threadId] === optimistic) set((s) => ({ threads: { ...s.threads, [threadId]: th ?? prev } }));
  },

  async refreshGit(workspaceId: ID): Promise<void> {
    try {
      const status = await api.gitStatus(workspaceId);
      set((s) => ({ git: { ...s.git, [workspaceId]: status } }));
    } catch {
      /* not fatal: the changes pill just stays empty */
    }
  },

  async updateSettings(p: Partial<Settings>, opts?: RequestOptions): Promise<void> {
    const prev = get().settings;
    const next = prev ? ({ ...prev, ...p } as Settings) : null;
    if (next) {
      set({ settings: next });
      applyAppearance(next);
    }
    const s = await run(() => api.updateSettings(p, opts));
    if (s) {
      set({ settings: s });
      applyAppearance(s);
    } else if (prev && next) {
      // Refused: put back what it was — only where nothing else (a later change, the server's
      // own word) has replaced the value shown meanwhile.
      const cur = get().settings;
      if (!cur) return;
      const back = { ...cur } as Record<string, unknown>;
      let undo = false;
      for (const k of Object.keys(p) as (keyof Settings)[]) {
        if (cur[k] !== next[k]) continue;
        back[k] = prev[k];
        undo = true;
      }
      if (undo) {
        set({ settings: back as unknown as Settings });
        applyAppearance(back as unknown as Settings);
      }
    }
  },

  confirm(opts: { title: string; message?: string; confirmLabel?: string; cancelLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void>; onCancel?: () => void }): void {
    set({ modal: { type: 'confirm', ...opts } });
  },

  prompt(opts: { title: string; label?: string; value?: string; placeholder?: string; confirmLabel?: string; multiline?: boolean; onSubmit: (value: string) => void | Promise<void> }): void {
    set({ modal: { type: 'prompt', ...opts } });
  },
};

// Keep the server-side subscription in step with whichever thread is on screen.
useStore.subscribe((s, prev) => {
  const a = activeThreadOf(s)?.id;
  const b = activeThreadOf(prev)?.id;
  if (a !== b) {
    // A thread seen before may have missed events while it was not on screen: it is loaded again.
    if (a && (!s.loaded[a] || stale.has(a))) void actions.loadThread(a);
    else void syncSubscriptions();
  }
});
