// The subset of the Codex app-server protocol (v2, CLI 0.170) this engine uses.
// Transcribed from `codex app-server generate-ts`; field names must match exactly.

export type AskForApproval = 'untrusted' | 'on-request' | 'never';
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type SandboxPolicy =
  | { type: 'dangerFullAccess' }
  | { type: 'readOnly'; networkAccess: boolean }
  | { type: 'workspaceWrite'; writableRoots: string[]; networkAccess: boolean; excludeTmpdirEnvVar: boolean; excludeSlashTmp: boolean };

export type UserInput =
  | { type: 'text'; text: string; text_elements: unknown[] }
  | { type: 'localImage'; path: string }
  | { type: 'image'; url: string };

export interface InitializeResponse {
  userAgent: string;
  codexHome: string;
  platformFamily: string;
  platformOs: string;
}

export type Account = { type: 'apiKey' } | { type: 'chatgpt'; email: string | null; planType: string; workspaceName?: string | null } | { type: 'amazonBedrock' } | { type: 'gcp' };

export interface GetAccountResponse {
  account: Account | null;
  requiresOpenaiAuth: boolean;
}

export type LoginAccountResponse =
  | { type: 'apiKey' }
  | { type: 'chatgpt'; loginId: string; authUrl: string }
  | { type: 'chatgptDeviceCode'; loginId: string; verificationUrl: string; userCode: string }
  | { type: 'chatgptAuthTokens' }
  | { type: 'amazonBedrock' };

export interface AccountLoginCompletedNotification {
  loginId: string | null;
  success: boolean;
  error: string | null;
}

export interface RateLimitWindow {
  usedPercent: number;
  windowDurationMins: number | null;
  resetsAt: number | null;
}

export interface RateLimitSnapshot {
  limitId: string | null;
  limitName: string | null;
  primary: RateLimitWindow | null;
  secondary: RateLimitWindow | null;
  planType?: string | null;
}

export interface GetAccountRateLimitsResponse {
  rateLimits: RateLimitSnapshot;
  rateLimitsByLimitId: Record<string, RateLimitSnapshot | undefined> | null;
}

export interface Model {
  id: string;
  model: string;
  displayName: string;
  description: string;
  hidden: boolean;
  supportedReasoningEfforts: { reasoningEffort: string; description: string }[];
  defaultReasoningEffort: string;
  inputModalities: string[];
  additionalSpeedTiers?: string[];
  serviceTiers?: { id: string; name: string; description: string }[];
  defaultServiceTier?: string | null;
  isDefault: boolean;
}

export interface ModelListResponse {
  data: Model[];
  nextCursor: string | null;
}

export interface CodexThread {
  id: string;
  model?: string | null;
  modelProvider?: string;
}

export interface ThreadStartResponse {
  thread: CodexThread;
  model: string;
  modelProvider: string;
  serviceTier: string | null;
  sandbox: SandboxPolicy;
}

export interface TurnError {
  message: string;
  codexErrorInfo: unknown;
  additionalDetails: string | null;
}

export interface Turn {
  id: string;
  status: 'completed' | 'interrupted' | 'failed' | 'inProgress';
  error: TurnError | null;
  durationMs?: number | null;
}

export type PatchChangeKind = { type: 'add' } | { type: 'delete' } | { type: 'update'; move_path: string | null };

export interface FileUpdateChange {
  path: string;
  kind: PatchChangeKind;
  diff: string;
}

/** Legacy (v1) patch description used by `applyPatchApproval`. */
export type LegacyFileChange = { type: 'add'; content: string } | { type: 'delete'; content: string } | { type: 'update'; unified_diff: string; move_path: string | null };

export type ThreadItem = { startedAtMs?: number | null; completedAtMs?: number | null } & (
  | { type: 'userMessage'; id: string }
  | { type: 'agentMessage'; id: string; text: string; phase: 'commentary' | 'partial_answer' | 'final_answer' | null }
  | { type: 'plan'; id: string; text: string }
  | { type: 'reasoning'; id: string; summary: string[]; content: string[] }
  | {
      type: 'commandExecution';
      id: string;
      command: string;
      cwd: string;
      status: 'inProgress' | 'completed' | 'failed' | 'declined';
      aggregatedOutput: string | null;
      exitCode: number | null;
      durationMs: number | null;
    }
  | { type: 'fileChange'; id: string; changes: FileUpdateChange[]; status: 'inProgress' | 'completed' | 'failed' | 'declined' }
  | {
      type: 'mcpToolCall';
      id: string;
      server: string;
      tool: string;
      status: 'inProgress' | 'completed' | 'failed';
      arguments: unknown;
      result: { content: unknown[]; structuredContent: unknown } | null;
      error: { message: string } | null;
      durationMs: number | null;
    }
  | { type: 'dynamicToolCall'; id: string; tool: string; arguments: unknown; status: 'inProgress' | 'completed' | 'failed'; contentItems: unknown[] | null; success: boolean | null; durationMs: number | null }
  | { type: 'collabAgentToolCall'; id: string; tool: string; status: string; prompt: string | null; model: string | null }
  | { type: 'webSearch'; id: string; query: string; action: { type: string; query?: string | null; queries?: string[] | null; url?: string | null; pattern?: string | null } | null }
  | { type: 'imageView'; id: string; path: string }
  | { type: 'imageGeneration'; id: string; status: string; revisedPrompt: string | null; savedPath?: string }
  | { type: 'enteredReviewMode'; id: string; review: string }
  | { type: 'exitedReviewMode'; id: string; review: string }
  | { type: 'contextCompaction'; id: string }
  | { type: 'hookPrompt' | 'functionCallOutput' | 'subAgentActivity' | 'sleep'; id: string }
);

export interface TokenUsageBreakdown {
  totalTokens: number;
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

export interface ThreadTokenUsage {
  total: TokenUsageBreakdown;
  last: TokenUsageBreakdown;
  modelContextWindow: number | null;
}

export interface TurnPlanStep {
  step: string;
  status: 'pending' | 'inProgress' | 'completed';
}

export type CommandApprovalDecision = 'accept' | 'acceptForSession' | 'decline' | 'cancel';
export type ReviewDecision = 'approved' | 'approved_for_session' | { denied: { rejection: string } } | 'abort';

export interface RequestPermissionProfile {
  network: { enabled: boolean | null } | null;
  fileSystem: { read: string[] | null; write: string[] | null } | null;
}

export interface UserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: { label: string; description: string }[] | null;
}
