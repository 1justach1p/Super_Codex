// Shared contract between the server and the web client.
// Type-only file: it is erased at runtime on both sides.

export type ID = string;

// ───────────────────────────── Workspaces / sessions / threads ─────────────────────────────

export interface Workspace {
  id: ID;
  name: string;
  path: string;
  color: string;
  createdAt: number;
  order: number;
  collapsed?: boolean;
  /**
   * Set when this is a Git worktree the app made for one conversation (Codex's managed
   * worktrees): it is not listed as a project of its own, its conversation shows under the
   * project it was made from.
   */
  worktree?: WorktreeInfo;
}

/** A managed Git worktree: where it came from and what became of it. */
export interface WorktreeInfo {
  /** The project it is a worktree of (the local checkout). */
  parentId: ID;
  /** The worktree's top folder; the workspace is a subfolder of it when the project is one of its repository. */
  root: string;
  /** Where it started: the branch the local checkout was on ('' when detached), and its commit. */
  baseBranch: string;
  baseCommit: string;
  /**
   * The state hand-off to local measures the worktree's changes from: its base, plus the local
   * changes it was given a copy of, which the local checkout still has (kept alive under
   * `refs/super-codex/worktree-start/<id>`). Unset in records made before it existed: the base.
   */
  startCommit?: string;
  /** The branch "Create branch here" made; the worktree is on a detached HEAD until then. */
  branch?: string;
  createdAt: number;
  /** The folder is gone; `snapshot` (when kept) brings back what it held. */
  removedAt?: number;
  removedWhy?: 'archived' | 'limit' | 'handoff' | 'user' | 'missing';
  /** A commit holding the worktree's last state (tracked and untracked files, not ignored ones). */
  snapshot?: string;
}

export type SessionKind = 'coding' | 'chat';

/** A sidebar entry. Owns an ordered list of threads, shown as tabs. */
export interface Session {
  id: ID;
  workspaceId: ID;
  title: string;
  /** True once the user renamed it, so automatic titling stops. */
  titleLocked?: boolean;
  kind: SessionKind;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  pinned?: boolean;
  threadIds: ID[];
  activeThreadId?: ID;
  /** Set when the session was created by a scheduled task. */
  scheduleId?: ID;
  /** Set when the conversation was imported from another harness (see `import-types.ts`). */
  origin?: { source: string; id: string; label?: string; importedAt: number; /** The source harness's own id of the conversation (stable when its file moves). */ nativeId?: string };
  /**
   * The managed worktree of this conversation — also while it is handed off to the local
   * checkout, so that handing it back returns to the same worktree (as in Codex).
   */
  worktreeId?: ID;
}

export type ThreadStatus = 'idle' | 'running' | 'waiting' | 'error';
export type PermissionMode = 'readonly' | 'ask' | 'auto' | 'full';

export interface ModelRef {
  providerId: ID;
  modelId: string;
}

/**
 * Where the context window goes, by the built-in engine's estimate in tokens: its own
 * instructions, the tool definitions, the skills it is told about, the conversation, and what
 * is neither (pictures). The app scales them to the total the provider reports.
 */
export interface ContextParts {
  system: number;
  tools: number;
  skills: number;
  skillCount: number;
  messages: number;
  other: number;
}

export interface ThreadStats {
  /** Lines added / removed by this thread (or the worktree diff when under git). */
  added: number;
  removed: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  reasoningTokens: number;
  /** Tokens occupied in the context window after the last model call. */
  contextTokens: number;
  contextWindow: number;
  /** What the context is made of (built-in engine only). */
  contextParts?: ContextParts;
  costUsd: number;
  turns: number;
}

export interface QueuedMessage {
  id: ID;
  text: string;
  attachments?: Attachment[];
  ts: number;
  /**
   * Typed in during a turn that ended before it got to it: the transcript shows it already (as
   * a steered message), so sending it writes no second user row.
   */
  recorded?: boolean;
}

/**
 * Where a standing goal stands, as in Codex: `active` (being pursued — the agent keeps going
 * turn after turn), `paused` (by the user, or because a turn was stopped, failed or stalled),
 * `blocked` (the agent hit the same impasse three goal turns running), `usageLimited` (the
 * provider's usage limit), `budgetLimited` (its token budget is spent) and `complete`.
 */
export type GoalStatus = 'active' | 'paused' | 'blocked' | 'usageLimited' | 'budgetLimited' | 'complete';

/**
 * A standing objective set with `/goal …` (or by the agent when the user asks it to): after each
 * turn the agent is sent back to it, until it reports the goal complete — or blocked — after
 * auditing the evidence, the user pauses or clears it, or its token budget runs out.
 */
export interface ThreadGoal {
  id: ID;
  objective: string;
  status: GoalStatus;
  /** Tokens the goal may spend in all; none = no limit. */
  tokenBudget?: number;
  /** Tokens spent (input + output) and time worked while the goal was being pursued. */
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt: number;
  updatedAt: number;
  /** Turns the agent was sent back to the goal without being asked (continuations). */
  continuations: number;
  /** Why it is paused: `user`, `interrupted` (a turn was stopped), `error`, `stalled`. */
  reason?: 'user' | 'interrupted' | 'error' | 'stalled';
  /** Consecutive goal turns that did nothing at all (no tool call, no answer): two of them stall the goal. */
  emptyTurns?: number;
}

/** One conversation with an agent; a tab inside a session. */
export interface Thread {
  id: ID;
  sessionId: ID;
  workspaceId: ID;
  title: string;
  titleLocked?: boolean;
  createdAt: number;
  updatedAt: number;
  status: ThreadStatus;
  model: ModelRef | null;
  effort: string | null;
  permissionMode: PermissionMode;
  fast: boolean;
  planMode: boolean;
  stats: ThreadStats;
  queued: QueuedMessage[];
  runStartedAt?: number;
  lastError?: string;
  /** Opaque per-engine resume state (Codex thread id, Claude session id, ACP session id…). */
  engineState?: Record<string, unknown>;
  forkedFrom?: { threadId: ID; itemId?: ID };
  goal?: ThreadGoal;
  /**
   * The tab was closed: it is off the tab strip, its conversation is kept. Opening it again (from
   * the sidebar, History or Search) brings the tab back.
   */
  closed?: boolean;
  /** Told to the model with the next message: the conversation moved to another folder. */
  cwdNote?: string;
}

// ───────────────────────────── Transcript items ─────────────────────────────

export interface Attachment {
  id: ID;
  kind: 'image' | 'file';
  name: string;
  mediaType: string;
  size: number;
  /** Server-relative URL for previews. */
  url?: string;
  /** Absolute path on the host (attachments are stored on disk). */
  path?: string;
}

export type ToolKind =
  | 'shell'
  | 'read'
  | 'edit'
  | 'write'
  | 'patch'
  | 'delete'
  | 'search'
  | 'glob'
  | 'list'
  | 'fetch'
  | 'web_search'
  | 'todo'
  | 'task'
  | 'mcp'
  | 'think'
  | 'image'
  | 'question'
  /** Codex's goal tools: read, start or end the standing goal (`/goal`). */
  | 'goal'
  | 'other';

export type ToolStatus = 'pending' | 'running' | 'completed' | 'failed' | 'declined' | 'cancelled';

export interface FileDiff {
  path: string;
  kind: 'add' | 'update' | 'delete' | 'move';
  movedFrom?: string;
  /** Unified diff text (may be truncated for very large changes). */
  diff: string;
  added: number;
  removed: number;
}

export type ApprovalDecision = 'allow' | 'allow_session' | 'allow_always' | 'deny';

export interface ApprovalOption {
  id: string;
  label: string;
  kind: ApprovalDecision;
}

export interface ApprovalRequest {
  id: ID;
  kind: 'command' | 'edit' | 'network' | 'tool' | 'question';
  reason?: string;
  /** Engine-specific choices (ACP agents supply their own); otherwise the defaults are used. */
  options?: ApprovalOption[];
  questions?: { id: string; question: string; header?: string; options?: { label: string; description?: string }[]; multiSelect?: boolean }[];
  state: 'pending' | 'approved' | 'denied' | 'expired';
  /** Who answered (a device name); `timeout` when nobody did in time and the action was skipped. */
  decidedBy?: string;
  /** When it is skipped if nobody has answered (ms since the epoch). Questions have none: they wait. */
  expiresAt?: number;
}

export interface TodoEntry {
  text: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export interface UsageInfo {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
}

interface ItemBase {
  id: ID;
  threadId: ID;
  turnId: ID;
  ts: number;
}

export interface UserItem extends ItemBase {
  type: 'user';
  text: string;
  attachments?: Attachment[];
  /** Injected while a turn was already running. */
  steered?: boolean;
}

export interface AssistantItem extends ItemBase {
  type: 'assistant';
  text: string;
  streaming?: boolean;
  phase?: 'commentary' | 'final';
}

export interface ReasoningItem extends ItemBase {
  type: 'reasoning';
  text: string;
  streaming?: boolean;
  durationMs?: number;
}

export interface ToolItem extends ItemBase {
  type: 'tool';
  kind: ToolKind;
  /** Raw tool name as the model called it. */
  name: string;
  /** One-line summary shown in the collapsed row (the command, the path…). */
  title: string;
  status: ToolStatus;
  input?: unknown;
  output?: string;
  outputTruncated?: boolean;
  exitCode?: number | null;
  durationMs?: number;
  diffs?: FileDiff[];
  approval?: ApprovalRequest;
  background?: boolean;
  /** MCP server or sub-agent name. */
  source?: string;
  error?: string;
}

export interface TodoItem extends ItemBase {
  type: 'todo';
  todos: TodoEntry[];
  explanation?: string;
}

export interface NoticeItem extends ItemBase {
  type: 'notice';
  level: 'info' | 'warn' | 'error';
  text: string;
  code?: string;
  /** Figures the sentence mentions, for showing it in the interface's language. */
  data?: Record<string, string | number>;
}

export interface CompactionItem extends ItemBase {
  type: 'compaction';
  auto?: boolean;
  /** The model-written summary that stands in for everything before this point (handoff and history use it). */
  summary?: string;
  /** Display-only status (token figures, failure reason). Never treated as a summary of the conversation. */
  note?: string;
  streaming?: boolean;
}

export interface TurnEndItem extends ItemBase {
  type: 'turn_end';
  status: 'completed' | 'interrupted' | 'failed';
  durationMs: number;
  usage?: UsageInfo;
  error?: string;
  model?: string;
  providerName?: string;
}

export type Item =
  | UserItem
  | AssistantItem
  | ReasoningItem
  | ToolItem
  | TodoItem
  | NoticeItem
  | CompactionItem
  | TurnEndItem;

export type ItemType = Item['type'];

// ───────────────────────────── Providers / models ─────────────────────────────

/**
 * How a provider is reached.
 *  - the four wire protocols are spoken by the built-in engine (or, for `runner: 'cli'`,
 *    by the matching official CLI pointed at the third-party endpoint);
 *  - `codex` / `claude-code` use the official CLI with its own (official) login;
 *  - `acp` drives any Agent Client Protocol agent (Gemini CLI, Kimi CLI, opencode…).
 */
export type ProviderType =
  | 'openai-responses'
  | 'openai-chat'
  | 'anthropic'
  | 'gemini'
  | 'codex'
  | 'claude-code'
  | 'acp';

export type ModelFamily =
  | 'gpt'
  | 'claude'
  | 'gemini'
  | 'kimi'
  | 'deepseek'
  | 'qwen'
  | 'glm'
  | 'grok'
  | 'minimax'
  | 'mistral'
  | 'llama'
  /** Xiaomi MiMo */
  | 'mimo'
  /** Tencent Hunyuan / HY */
  | 'hunyuan'
  /** ByteDance Doubao / Seed (Volcengine Ark, BytePlus) */
  | 'doubao'
  | 'stepfun'
  /** Baidu ERNIE (Qianfan) */
  | 'ernie'
  /** iFlytek Spark / Astron */
  | 'spark'
  | 'other';

/**
 * Which tool vocabulary and prompt style the built-in engine presents to the model: the tool
 * names and argument shapes of the vendor's own coding agent.
 *  - `codex` Codex CLI · `claude` Claude Code · `gemini` Gemini CLI · `qwen` Qwen Code
 *  - `kimi` Kimi CLI 1.x · `kimi-code` Kimi Code 2.x · `deepseek` DeepSeek Harness (dsh)
 *  - `glm` Zhipu ZCode · `grok` xAI Grok Build · `mimo` Xiaomi MiMo Code
 *  - `minimax` MiniMax Code · `hunyuan` Tencent CodeBuddy Code · `generic` neutral default
 */
export type ToolProfile =
  | 'codex'
  | 'claude'
  | 'gemini'
  | 'qwen'
  | 'kimi'
  | 'kimi-code'
  | 'deepseek'
  | 'glm'
  | 'grok'
  | 'mimo'
  | 'minimax'
  | 'hunyuan'
  | 'generic';

export interface ModelInfo {
  id: string;
  name?: string;
  description?: string;
  family?: ModelFamily;
  profile?: ToolProfile;
  contextWindow?: number;
  maxOutput?: number;
  /** Supported reasoning-effort levels, in ascending order. Empty/undefined = not configurable. */
  efforts?: string[];
  defaultEffort?: string;
  vision?: boolean;
  /** Supports a faster service tier (the ⚡ toggle). */
  fast?: boolean;
  hidden?: boolean;
  /** Added by the user rather than discovered. */
  custom?: boolean;
  /** USD per million tokens, used for the usage meter. */
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
  /** Fields the user changed by hand (set by the server); refreshing the model list keeps them. */
  edited?: string[];
}

export interface AcpAgentConfig {
  /** Known agents get tailored defaults; `custom` is a free-form command. */
  agent: 'gemini' | 'kimi' | 'opencode' | 'qwen' | 'copilot' | 'custom';
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/** Browser-authorized accounts used by the built-in engine. */
export type OfficialAccountVendor = 'chatgpt' | 'gemini' | 'claude';

export interface OfficialAccountConnection {
  providerId: ID;
  label: string;
  email?: string;
  status: 'connected' | 'expired' | 'signed-out' | 'consent-required';
}

export interface OfficialAccountChannel {
  id: string;
  name: string;
  mode: 'oauth' | 'api-key';
  billing?: 'chatgpt-plan' | 'api' | 'cloud' | 'coding-plan';
  icon?: string;
  presetIds: string[];
  website?: string;
  connections: OfficialAccountConnection[];
}

export interface OfficialAccountStatus {
  local: boolean;
  channels: OfficialAccountChannel[];
}

export interface OfficialAccountAttempt {
  id: string;
  status: 'pending' | 'connected' | 'failed';
  authorizationUrl?: string;
  providerId?: ID;
  showPlanWelcome?: boolean;
  warning?: string;
  error?: string;
}

export interface OfficialAccountStart {
  vendor: OfficialAccountVendor;
  providerId?: ID;
  google?: { clientId: string; clientSecret?: string; project: string };
}

export interface Provider {
  id: ID;
  name: string;
  type: ProviderType;
  enabled: boolean;
  /** `builtin` = our engine speaks the protocol; `cli` = official CLI pointed at this endpoint. */
  runner?: 'builtin' | 'cli';
  baseUrl?: string;
  /** Never sent to clients; they receive `hasKey` instead. */
  apiKey?: string;
  hasKey?: boolean;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /** `auto` follows the global proxy setting. */
  proxy?: 'auto' | 'direct' | string;
  models: ModelInfo[];
  defaultModel?: string;
  /** Official account login handled by the vendor's own CLI. */
  official?: boolean;
  /** Official OAuth managed by Super Codex. The credential is stored separately. */
  officialAccount?: OfficialAccountVendor;
  /**
   * Client view only: this provider needs an official account connection or an outside client that is switched off.
   */
  dormant?: boolean;
  acp?: AcpAgentConfig;
  /** Extra environment for CLI runners (Claude Code model aliases and the like). */
  env?: Record<string, string>;
  /**
   * Protocol tweaks for unusual endpoints:
   *  `geminiApi`: `interactions` | `generate` · `anthropicAuth`: `x-api-key` | `bearer` | `both`
   *  `anthropicVersion`: value for the `anthropic-version` header · `fallbacks`: `off`
   *  `webSearch`: `on` | `off` · `maxOutput`: number of tokens
   *  `fullUrl`: `on` = `baseUrl` is the complete request URL, used verbatim (no `/v1/...` suffix)
   *  `userAgent`: replaces the default `User-Agent` header
   *  `dialect`: treat this endpoint as that vendor's own host (`glm`, `kimi`, `minimax`…), for a
   *    proxy in front of it: vendor-only request fields are then sent as on the real host.
   *  Xiaomi MiMo's web search is a paid plugin, so it is only requested with `webSearch`: `on`.
   */
  options?: Record<string, string>;
  icon?: string;
  color?: string;
  notes?: string;
  website?: string;
  /** Where this entry came from. */
  source?: 'preset' | 'user' | 'cc-switch' | 'builtin' | 'deeplink';
  sourceRef?: string;
  order: number;
  createdAt: number;
  modelsFetchedAt?: number;
  /**
   * Alternative request addresses for the same account (mirrors, regional entry points),
   * newest first. Switching `baseUrl` to one of them stamps its `lastUsedAt`.
   */
  endpoints?: { url: string; addedAt: number; lastUsedAt?: number }[];
  /** Complete model-listing URL, overriding the candidates derived from `baseUrl`. */
  modelsUrl?: string;
  /** Page where the user creates an API key for this provider. */
  keyUrl?: string;
}

export interface ProviderPreset {
  id: string;
  name: string;
  type: ProviderType;
  baseUrl?: string;
  website?: string;
  keyUrl?: string;
  icon?: string;
  /** `cloud` = cloud platforms (Azure, Cloudflare…), `third_party` = relays and resellers. */
  category: 'official' | 'cn' | 'global' | 'aggregator' | 'local' | 'cli' | 'cloud' | 'third_party';
  models?: ModelInfo[];
  description?: { 'zh-CN': string; fr: string; en: string };
  acp?: AcpAgentConfig;
  official?: boolean;
  /** Model selected by default; the first seed model otherwise. */
  defaultModel?: string;
  /** Initial `Provider.options` (e.g. `anthropicAuth`). */
  options?: Record<string, string>;
  /** Initial `Provider.headers` (non-secret request headers the endpoint expects). */
  headers?: Record<string, string>;
  /** Initial `Provider.env` (model aliases used when the official Claude Code CLI runs this endpoint). */
  env?: Record<string, string>;
  iconColor?: string;
  /** Mirrors of `baseUrl` worth offering in an endpoint picker / speed test. */
  endpointCandidates?: string[];
  /** Complete model-listing URL when the default candidates do not work. */
  modelsUrl?: string;
  /**
   * `${KEY}` placeholders the user must fill in before the preset is usable (in `baseUrl`,
   * model ids, headers). Pass the values as `templateValues` to `POST /api/providers`.
   */
  templateValues?: Record<string, { label: string; placeholder?: string; defaultValue?: string }>;
  /**
   * Edition grouping: every protocol / plan / region edition of one vendor shares `vendor`,
   * so a picker can show one row per vendor (`vendorName`) with an edition switch.
   */
  vendor?: string;
  vendorName?: string;
  /** Short protocol name for the edition switch: `Anthropic`, `OpenAI Responses`, `OpenAI Chat`, `Gemini`. */
  protocolLabel?: string;
  /** Plan key (`payg`, `coding`, `codingPlan`, `tokenPlan`…) when the vendor sells several. */
  plan?: string;
  /** `cn` (mainland China site) or `intl`. */
  region?: string;
  /** Ready-made label for the edition, e.g. `Anthropic · Coding · intl`. */
  editionLabel?: string;
  /** CC Switch family id the edition belongs to, when it has one. */
  family?: string;
  /** Extra search terms (Chinese names, company names, old names). */
  aliases?: string[];
  /** Listed as a commercial partner by the upstream catalogue. */
  isPartner?: boolean;
  /**
   * The edition to offer first for its vendor: the protocol that vendor's own endpoints are
   * best used with for agent work (see `server/engines/native/protocols/dialects.ts`).
   */
  recommended?: boolean;
  /** Catalogue the entry was converted from, and which of its app catalogues contributed. */
  origin?: 'cc-switch';
  originApps?: string[];
}

/** Status of an official CLI runtime. */
export interface EngineStatus {
  id: 'codex' | 'claude-code' | 'gemini' | 'kimi' | 'opencode' | 'qwen' | 'copilot';
  label: string;
  /**
   * Whether the user switched this client on (`Settings.externalRuntimes`). While it is off
   * the app does not look for it, so `installed` and `login` say nothing.
   */
  enabled?: boolean;
  /** Just switched on: the app is looking for it right now, so `installed` is not known yet. */
  checking?: boolean;
  installed: boolean;
  version?: string;
  path?: string;
  /** How to install it when missing. */
  installHint?: string;
  login?: {
    state: 'unknown' | 'signed_out' | 'signed_in' | 'pending' | 'error';
    account?: string;
    plan?: string;
    method?: string;
    error?: string;
    /** Present while a browser / device-code login is in flight. */
    authUrl?: string;
    userCode?: string;
  };
  rateLimits?: RateLimitInfo[];
  error?: string;
}

export interface RateLimitInfo {
  /** e.g. `5h`, `wk`. */
  window: string;
  usedPercent: number;
  resetsAt?: number;
  label?: string;
}

// ───────────────────────────── Settings ─────────────────────────────

export type Locale = 'zh-CN' | 'fr' | 'en';

export interface Settings {
  locale: Locale | 'auto';
  theme: 'dark' | 'light' | 'system';
  defaultModel: ModelRef | null;
  defaultEffort: string | null;
  defaultPermissionMode: PermissionMode;
  /** Model used for titles / commit messages; falls back to the thread model. */
  utilityModel: ModelRef | null;
  shell: 'auto' | 'bash' | 'powershell' | 'cmd';
  sendKey: 'enter' | 'mod+enter';
  proxy: { mode: 'env' | 'none' | 'custom'; url?: string };
  lan: { enabled: boolean; port: number };
  usage: { weeklyBudgetUsd: number; weeklyBudgetTokens: number };
  autoCompact: boolean;
  /** Snapshot the workspace around every turn so the files a turn changed can be restored. */
  checkpoints: boolean;
  showReasoning: boolean;
  notifications: boolean;
  /** Extra instructions appended to every system prompt. */
  customInstructions: string;
  codex: { home: string; path: string };
  claude: { path: string };
  /**
   * Other vendors' command-line clients the app may run conversations through — `codex`,
   * `claude-code`, `gemini`, `kimi`, `opencode`, `qwen`, and `acp` for an agent the user
   * configured by hand. A subscription account can only be used through its vendor's own
   * client, which is what these are for. Empty by default: every conversation then runs in
   * the built-in engine, and no other client is looked for, loaded or started.
   */
  externalRuntimes: string[];
  fontSize: number;
  codeFontSize: number;
  /** CSS font-family lists; empty = the built-in system-font stacks (which MacType can hook). */
  fontFamily: string;
  codeFontFamily: string;
  /** The conversation (messages and answers); empty = the interface font. */
  proseFontFamily: string;
  /** Desktop shell preferences. */
  desktop: { controls: 'mac' | 'native'; closeToTray: boolean };
  /**
   * Server-side speech-to-text for dictation where the browser has none (desktop shell).
   * `providerId` null = the first provider with an OpenAI-style transcription endpoint.
   */
  voice: { providerId: ID | null; model: string };
  /**
   * Managed worktrees: where they are made (empty = `worktrees` in the data folder), how many
   * are kept, and whether the oldest are deleted (after a snapshot) beyond that.
   */
  worktrees: { root: string; keep: number; autoDelete: boolean };
}

export interface UsageSummary {
  /** Start of the current week (ms). */
  weekStart: number;
  weekTokens: number;
  weekCostUsd: number;
  /** 0–100, from the configured budget or the active official account's weekly window. */
  weekPercent: number | null;
  source: 'budget' | 'codex' | 'claude' | 'none';
  resetsAt?: number;
  windows?: RateLimitInfo[];
  today: { tokens: number; costUsd: number };
  byModel: { model: string; provider: string; tokens: number; costUsd: number }[];
}

// ───────────────────────────── Files / git ─────────────────────────────

export interface FsEntry {
  name: string;
  path: string;
  dir: boolean;
  size?: number;
  mtime?: number;
  /** Git status letter when known (M, A, D, ?, R). */
  git?: string;
  ignored?: boolean;
}

export interface GitFileStatus {
  path: string;
  /** Combined porcelain XY, e.g. ` M`, `??`, `A `. */
  status: string;
  staged: boolean;
  added: number;
  removed: number;
  renamedFrom?: string;
  binary?: boolean;
}

export interface GitStatus {
  isRepo: boolean;
  branch?: string;
  upstream?: string;
  ahead?: number;
  behind?: number;
  files: GitFileStatus[];
  added: number;
  removed: number;
  root?: string;
}

// ───────────────────────────── Scheduled tasks ─────────────────────────────

export interface Schedule {
  id: ID;
  name: string;
  workspaceId: ID;
  prompt: string;
  model: ModelRef | null;
  effort: string | null;
  permissionMode: PermissionMode;
  enabled: boolean;
  /** `interval`: every N minutes · `daily`: HH:MM local · `weekly`: weekdays + HH:MM · `once`: at timestamp. */
  trigger:
    | { type: 'interval'; minutes: number }
    | { type: 'daily'; time: string }
    | { type: 'weekly'; days: number[]; time: string }
    | { type: 'once'; at: number };
  createdAt: number;
  lastRunAt?: number;
  nextRunAt?: number;
  lastSessionId?: ID;
  lastStatus?: 'completed' | 'failed' | 'running';
}

// ───────────────────────────── Commands / skills ─────────────────────────────

export interface CommandInfo {
  name: string;
  description: string;
  kind: 'builtin' | 'command' | 'skill';
  argumentHint?: string;
  source?: string;
}

// ───────────────────────────── Remote access ─────────────────────────────

export interface PairedDevice {
  id: ID;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  userAgent?: string;
  ip?: string;
  current?: boolean;
}

export interface RemoteInfo {
  enabled: boolean;
  port: number;
  urls: string[];
  /** Short numeric code to type on the other device; rotates. */
  pairingCode: string;
  pairingCodeExpiresAt: number;
  /** URL with a one-time token in the fragment, rendered as a QR code. */
  qrUrl: string;
  qrSvg: string;
  devices: PairedDevice[];
  https: boolean;
  /** Started with --port / --host: the switch and port above apply the next time it starts without them. */
  pinned?: boolean;
}

// ───────────────────────────── Bootstrap + live events ─────────────────────────────

export interface Bootstrap {
  version: string;
  platform: string;
  hostname: string;
  home: string;
  /** True when this client reached the server over loopback. */
  local: boolean;
  deviceName?: string;
  settings: Settings;
  workspaces: Workspace[];
  sessions: Session[];
  threads: Thread[];
  providers: Provider[];
  engines: EngineStatus[];
  usage: UsageSummary;
  schedules: Schedule[];
  /** The host's IANA time zone (scheduled tasks run on its clock). */
  timeZone?: string;
}

/**
 * Events of one thread carry `seq`: numbered per thread, in the order they happened, for the
 * run of the server that sent them (see `ThreadSnapshot.seq`).
 */
export type ServerEvent =
  | { t: 'hello'; clientId: string; serverId: string }
  | { t: 'workspace'; op: 'put' | 'del'; workspace: Workspace }
  | { t: 'session'; op: 'put' | 'del'; session: Session }
  | { t: 'thread'; op: 'put' | 'del'; thread: Thread }
  | { t: 'item'; threadId: ID; item: Item; seq?: number }
  | { t: 'item_del'; threadId: ID; itemId: ID; seq?: number }
  | { t: 'delta'; threadId: ID; itemId: ID; field: 'text' | 'output'; text: string; seq?: number }
  | { t: 'providers'; providers: Provider[] }
  | { t: 'engines'; engines: EngineStatus[] }
  | { t: 'settings'; settings: Settings }
  | { t: 'usage'; usage: UsageSummary }
  | { t: 'schedules'; schedules: Schedule[] }
  | { t: 'git'; workspaceId: ID; status: GitStatus }
  | { t: 'fs'; workspaceId: ID }
  | { t: 'mcp'; servers: import('./mcp-types.ts').McpServerState[] }
  | { t: 'toast'; level: 'info' | 'warn' | 'error'; text: string };

export interface ThreadSnapshot {
  thread: Thread;
  items: Item[];
  /** The `seq` of the thread's last event the items include: later events apply on top, earlier ones are in them. */
  seq?: number;
  /** The run of the server that numbered them (the `serverId` of its `hello`); numbers restart with it. */
  server?: string;
}

export interface SearchHit {
  sessionId: ID;
  threadId: ID;
  workspaceId: ID;
  sessionTitle: string;
  threadTitle: string;
  itemId?: ID;
  snippet: string;
  ts: number;
  role?: 'user' | 'assistant' | 'title';
}

export interface ApiError {
  error: string;
  code?: string;
}
