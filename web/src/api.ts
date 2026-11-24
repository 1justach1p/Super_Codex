import type {
  ApprovalDecision,
  Attachment,
  Bootstrap,
  CommandInfo,
  EngineStatus,
  FsEntry,
  GitStatus,
  ID,
  ModelInfo,
  ModelRef,
  OfficialAccountAttempt,
  OfficialAccountStart,
  OfficialAccountStatus,
  PermissionMode,
  Provider,
  ProviderPreset,
  ProviderType,
  RemoteInfo,
  Schedule,
  SearchHit,
  ServerEvent,
  Session,
  Settings,
  Thread,
  ThreadSnapshot,
  UsageSummary,
  Workspace,
} from '../../shared/types.ts';

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(method: string, url: string, body?: unknown, raw?: { body: Blob | ArrayBuffer; type: string }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers: raw ? { 'content-type': raw.type || 'application/octet-stream' } : body !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: raw ? raw.body : body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'NETWORK');
  }
  const text = await res.text();
  let data: any = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = { error: text.slice(0, 300) };
    }
  }
  if (!res.ok) throw new ApiError(res.status, data?.error ?? res.statusText, data?.code);
  return data as T;
}

const get = <T>(url: string) => request<T>('GET', url);
const post = <T>(url: string, body?: unknown) => request<T>('POST', url, body ?? {});
const patch = <T>(url: string, body: unknown) => request<T>('PATCH', url, body);
const del = <T>(url: string) => request<T>('DELETE', url);
const q = (params: Record<string, string | number | boolean | undefined>) => {
  const s = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') s.set(k, String(v));
  const out = s.toString();
  return out ? `?${out}` : '';
};

/** Low-level helpers for feature modules that keep their own endpoints next to their UI. */
export const http = { request, get, post, patch, del, q };

export interface ImportCandidate {
  key: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  app: string;
  models: ModelInfo[];
  hasKey: boolean;
  exists: boolean;
  /** Already here, brought in from CC Switch earlier, and CC Switch says something else about it now. */
  differs?: boolean;
  /** One of its profiles is the one in use in its app. */
  current?: boolean;
}

export interface BrowseResult {
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
  roots: { name: string; path: string }[];
  home: string;
  sep: string;
}

export interface FileContent {
  path: string;
  size: number;
  mtime: number;
  kind: 'text' | 'image' | 'binary' | 'too_large';
  content?: string;
  mediaType?: string;
}

export const api = {
  authStatus: () => get<{ authorized: boolean; local: boolean; device?: string; version: string; hostname: string }>('/api/auth/status'),
  pair: (input: { code?: string; token?: string; name?: string }) => post<{ ok: true }>('/api/auth/pair', input),
  logout: () => post('/api/auth/logout'),
  bootstrap: () => get<Bootstrap>('/api/bootstrap'),
  subscribe: (clientId: string, threadIds: ID[]) => post('/api/events/subscribe', { clientId, threadIds }),
  updateSettings: (p: Partial<Settings>) => patch<Settings>('/api/settings', p),

  createWorkspace: (path: string, opts: { name?: string; create?: boolean } = {}) => post<Workspace>('/api/workspaces', { path, ...opts }),
  updateWorkspace: (id: ID, p: Partial<Workspace>) => patch<Workspace>(`/api/workspaces/${id}`, p),
  deleteWorkspace: (id: ID) => del(`/api/workspaces/${id}`),
  browse: (path?: string) => get<BrowseResult>(`/api/fs/browse${q({ path })}`),
  mkdir: (parent: string, name: string) => post<{ path: string }>('/api/fs/mkdir', { parent, name }),

  createSession: (workspaceId: ID, opts: { kind?: 'coding' | 'chat'; model?: ModelRef | null; effort?: string | null; permissionMode?: PermissionMode; worktree?: { base?: string } } = {}) => post<{ session: Session; thread: Thread }>('/api/sessions', { workspaceId, ...opts }),
  /** Codex's Hand off: the conversation and its code move between the local checkout and its worktree. */
  handOff: (sessionId: ID, to: 'worktree' | 'local', opts: { carry?: 'move' | 'copy'; discard?: boolean } = {}) => post<Session>(`/api/sessions/${sessionId}/handoff`, { to, ...opts }),
  worktreeBranch: (workspaceId: ID, name: string) => post<Workspace>(`/api/workspaces/${workspaceId}/worktree/branch`, { name }),
  worktreeRestore: (workspaceId: ID) => post<Workspace>(`/api/workspaces/${workspaceId}/worktree/restore`),
  worktreeRemove: (workspaceId: ID) => post<Workspace>(`/api/workspaces/${workspaceId}/worktree/remove`),
  /** The branches a worktree of the project can start from (most recently used first). */
  gitBranches: (workspaceId: ID) => get<{ isRepo: boolean; current: string; branches: string[]; hasCommits: boolean }>(`/api/ws/${workspaceId}/git/branches`),
  updateSession: (id: ID, p: Partial<Session>) => patch<Session>(`/api/sessions/${id}`, p),
  deleteSession: (id: ID) => del(`/api/sessions/${id}`),
  createThread: (sessionId: ID) => post<Thread>(`/api/sessions/${sessionId}/threads`),

  thread: (id: ID) => get<ThreadSnapshot>(`/api/threads/${id}`),
  updateThread: (id: ID, p: Partial<Pick<Thread, 'title' | 'model' | 'effort' | 'permissionMode' | 'fast' | 'planMode' | 'closed'>>) => patch<Thread>(`/api/threads/${id}`, p),
  deleteThread: (id: ID) => del(`/api/threads/${id}`),
  send: (id: ID, text: string, attachments: Attachment[] = []) => post<{ queued: boolean }>(`/api/threads/${id}/messages`, { text, attachments }),
  interrupt: (id: ID) => post(`/api/threads/${id}/interrupt`),
  /** Codex's `/goal edit`: a new objective for the standing goal. */
  editGoal: (id: ID, objective: string) => post(`/api/threads/${id}/goal`, { objective }),
  approve: (id: ID, approvalId: ID, decision: ApprovalDecision, extra: { optionId?: string; answers?: Record<string, string[]> } = {}) => post(`/api/threads/${id}/approvals/${approvalId}`, { decision, ...extra }),
  fork: (id: ID, itemId?: ID) => post<Thread>(`/api/threads/${id}/fork`, { itemId }),
  /** Files that restoring the workspace to just before this message would put back or remove. */
  checkpoint: (id: ID, itemId: ID) => get<{ available: boolean; reason?: string; files: { path: string; action: 'restore' | 'delete' }[] }>(`/api/threads/${id}/checkpoint${q({ itemId })}`),
  restoreCode: (id: ID, itemId: ID) => post<{ restored: string[]; removed: string[]; failed: string[] }>(`/api/threads/${id}/restore`, { itemId }),
  compact: (id: ID) => post(`/api/threads/${id}/compact`),
  removeQueued: (id: ID, qid: ID) => del(`/api/threads/${id}/queued/${qid}`),
  commands: (id: ID) => get<CommandInfo[]>(`/api/threads/${id}/commands`),
  /** Commands and skills of a workspace, for its start page (no conversation yet). */
  workspaceCommands: (id: ID) => get<CommandInfo[]>(`/api/workspaces/${id}/commands`),
  /** Font families installed on the computer running the app (for the font picker). */
  installedFonts: (refresh = false) => get<{ fonts: string[] }>(`/api/fonts${refresh ? '?refresh=1' : ''}`),

  upload: (file: File) => request<Attachment>('POST', `/api/upload${q({ name: file.name })}`, undefined, { body: file, type: file.type }),
  /** Server-side speech-to-text of a recorded clip (dictation where the browser has no speech recognition). */
  transcribe: (audio: Blob, lang?: string) => request<{ text: string; provider: string; model: string }>('POST', `/api/transcribe${q({ lang })}`, undefined, { body: audio, type: audio.type || 'audio/webm' }),

  tree: (ws: ID, path = '') => get<FsEntry[]>(`/api/ws/${ws}/tree${q({ path })}`),
  file: (ws: ID, path: string) => get<FileContent>(`/api/ws/${ws}/file${q({ path })}`),
  saveFile: (ws: ID, path: string, content: string, mtime?: number) => request<{ mtime: number }>('PUT', `/api/ws/${ws}/file`, { path, content, mtime }),
  fsOp: (ws: ID, op: { op: 'create'; path: string; dir?: boolean } | { op: 'rename'; from: string; to: string } | { op: 'delete'; path: string }) => post(`/api/ws/${ws}/fs`, op),
  rawUrl: (ws: ID, path: string) => `/api/ws/${ws}/raw${q({ path })}`,
  findFiles: (ws: ID, query: string) => get<{ path: string; dir: boolean }[]>(`/api/ws/${ws}/files${q({ q: query })}`),

  gitStatus: (ws: ID) => get<GitStatus>(`/api/ws/${ws}/git/status`),
  gitDiff: (ws: ID, path: string, staged = false) => get<{ diff: string }>(`/api/ws/${ws}/git/diff${q({ path, staged: staged ? 1 : undefined })}`),
  gitCommit: (ws: ID, message: string, opts: { files?: string[]; push?: boolean } = {}) => post<{ hash: string; pushed: boolean; output: string }>(`/api/ws/${ws}/git/commit`, { message, ...opts }),
  gitInit: (ws: ID) => post(`/api/ws/${ws}/git/init`),
  gitDiscard: (ws: ID, path: string) => post(`/api/ws/${ws}/git/discard`, { path }),
  gitMessage: (ws: ID, model?: ModelRef | null, files?: string[]) => post<{ message: string }>(`/api/ws/${ws}/git/message`, { model, files }),

  officialAccounts: () => get<OfficialAccountStatus>('/api/provider-accounts'),
  startOfficialAccount: (input: OfficialAccountStart) => post<OfficialAccountAttempt>('/api/provider-accounts/start', input),
  officialAccountAttempt: (id: string) => get<OfficialAccountAttempt>(`/api/provider-accounts/attempt/${encodeURIComponent(id)}`),
  cancelOfficialAccountAttempt: (id: string) => del<void>(`/api/provider-accounts/attempt/${encodeURIComponent(id)}`),
  disconnectOfficialAccount: (id: ID) => del<{ remoteRevoked: boolean }>(`/api/provider-accounts/${encodeURIComponent(id)}`),

  presets: () => get<ProviderPreset[]>('/api/providers/presets'),
  createProvider: (p: Partial<Provider> & { presetId?: string }) => post<Provider>('/api/providers', p),
  updateProvider: (id: ID, p: Partial<Provider>) => patch<Provider>(`/api/providers/${id}`, p),
  deleteProvider: (id: ID) => del(`/api/providers/${id}`),
  refreshModels: (id: ID) => post<Provider>(`/api/providers/${id}/models`),
  importPreview: () => get<{ found: boolean; error?: string; candidates: ImportCandidate[] }>('/api/providers/import'),
  importApply: (keys: string[]) => post<Provider[]>('/api/providers/import', { keys }),

  engines: (refresh = false) => get<EngineStatus[]>(`/api/engines${q({ refresh: refresh ? 1 : undefined })}`),
  engineLogin: (id: string, method?: string) => post<EngineStatus>(`/api/engines/${id}/login`, { method }),
  engineLoginCancel: (id: string) => post<EngineStatus>(`/api/engines/${id}/login/cancel`),
  engineLogout: (id: string) => post<EngineStatus>(`/api/engines/${id}/logout`),

  search: (query: string) => get<SearchHit[]>(`/api/search${q({ q: query })}`),
  usage: () => get<UsageSummary>('/api/usage'),

  schedules: () => get<Schedule[]>('/api/schedules'),
  createSchedule: (s: Partial<Schedule>) => post<Schedule>('/api/schedules', s),
  updateSchedule: (id: ID, s: Partial<Schedule>) => patch<Schedule>(`/api/schedules/${id}`, s),
  deleteSchedule: (id: ID) => del(`/api/schedules/${id}`),
  runSchedule: (id: ID) => post(`/api/schedules/${id}/run`),

  remote: () => get<RemoteInfo>('/api/remote'),
  revokeDevice: (id: ID) => del(`/api/remote/devices/${id}`),
};

/** Live event stream with automatic reconnection. */
export function connectEvents(clientId: string, handlers: { onEvent(ev: ServerEvent): void; onOpen(): void; onDown(): void }): () => void {
  let es: EventSource | null = null;
  let closed = false;
  let retry: number | undefined;
  let attempts = 0;
  const open = () => {
    if (closed) return;
    es = new EventSource(`/api/events?client=${encodeURIComponent(clientId)}`);
    es.onopen = () => {
      attempts = 0;
      handlers.onOpen();
    };
    es.onmessage = (m) => {
      try {
        handlers.onEvent(JSON.parse(m.data) as ServerEvent);
      } catch {
        /* ignore malformed frames */
      }
    };
    es.onerror = () => {
      handlers.onDown();
      es?.close();
      es = null;
      if (closed) return;
      // Back off a little, but stay responsive: phones drop connections whenever the screen locks.
      retry = window.setTimeout(open, Math.min(8000, 500 * 2 ** attempts++));
    };
  };
  open();
  const wake = () => {
    if (document.visibilityState === 'visible' && !es && !closed) {
      window.clearTimeout(retry);
      attempts = 0;
      open();
    }
  };
  document.addEventListener('visibilitychange', wake);
  window.addEventListener('online', wake);
  return () => {
    closed = true;
    window.clearTimeout(retry);
    document.removeEventListener('visibilitychange', wake);
    window.removeEventListener('online', wake);
    es?.close();
  };
}
