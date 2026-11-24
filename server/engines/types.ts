import type {
  ApprovalDecision,
  ApprovalRequest,
  Attachment,
  ContextParts,
  ID,
  Item,
  Settings,
  Thread,
  ThreadGoal,
  ToolItem,
  UsageInfo,
  Workspace,
} from '../../shared/types.ts';
import type { ResolvedModel } from '../providers/registry.ts';

export interface TurnInput {
  text: string;
  attachments: Attachment[];
}

export interface ApprovalOutcome {
  decision: ApprovalDecision;
  /** For engine-supplied option lists. */
  optionId?: string;
  /** For question-type requests: question id → chosen labels / free text. */
  answers?: Record<string, string[]>;
  /** Nobody answered in time: `decision` is `deny` and the action was skipped, not refused. */
  timedOut?: boolean;
}

/** Fields an engine supplies when creating an item; ids and timestamps are filled in. */
export type NewItem = Item extends infer T ? (T extends Item ? Omit<T, 'id' | 'threadId' | 'turnId' | 'ts'> & { id?: ID } : never) : never;

export interface TurnOutcome {
  status: 'completed' | 'interrupted' | 'failed';
  error?: string;
  /** The model that answered, when it is not simply the one the conversation names (a CLI's own default). */
  model?: string;
}

/**
 * The conversation's standing goal, for Codex's goal tools (get_goal / create_goal /
 * update_goal). Errors are thrown with the sentence the model should read.
 */
export interface GoalAccess {
  get(): ThreadGoal | undefined;
  /** Start a goal; fails while an unfinished one exists. */
  create(objective: string, tokenBudget?: number): ThreadGoal;
  /** Mark the goal complete or blocked, or paused at the user's explicit request. */
  update(status: 'complete' | 'blocked' | 'paused'): ThreadGoal;
}

/** Read access to the conversations the user referenced. */
export interface ThreadAccess {
  title(id: string): string | undefined;
  /** Its prompts and final replies as Markdown (the end of a long one); undefined when it does not exist. */
  read(id: string): Promise<string | undefined>;
}

/** Everything an engine needs to run one turn and report progress. */
export interface TurnContext {
  readonly thread: Thread;
  readonly workspace: Workspace;
  readonly cwd: string;
  readonly turnId: ID;
  readonly input: TurnInput;
  readonly resolved: ResolvedModel;
  readonly settings: Settings;
  readonly signal: AbortSignal;

  /** Create an item (assigns id / thread / turn / timestamp). */
  add<T extends Item['type']>(item: Extract<NewItem, { type: T }>): Promise<Extract<Item, { type: T }>>;
  /** Persist and broadcast a changed item. */
  update<T extends Item>(item: T): Promise<T>;
  /** Stream text into an existing item. */
  delta(itemId: ID, field: 'text' | 'output', text: string): void;
  /** Block until the user (on any connected device) answers; rejects with AbortError if the turn is cancelled. */
  requestApproval(tool: ToolItem, req: Omit<ApprovalRequest, 'id' | 'state'>): Promise<ApprovalOutcome>;
  /**
   * Transcript items of this thread's earlier turns (not the current one). Engines use them to
   * catch up on turns they did not run themselves: see `handoff.ts`.
   */
  priorItems(): Promise<Item[]>;
  /** Messages the user sent while this turn was running. */
  takeSteer(): TurnInput | undefined;
  hasSteer(): boolean;
  /** Record token usage for the usage meter and the thread counters. */
  addUsage(u: UsageInfo & { contextTokens?: number; contextWindow?: number }): void;
  setEngineState(patch: Record<string, unknown>): void;
  /** What the context window holds, for the breakdown under the context ring (engines that know). */
  setContextParts?(parts: ContextParts): void;
  /** Tell the UI that files / git state may have changed; `lines` feeds the +/- counter outside git. */
  filesChanged(lines?: { added: number; removed: number }): void;
  notice(level: 'info' | 'warn' | 'error', text: string, code?: string): Promise<void>;
  /** The standing goal (`/goal`); engines that can offer the model tools expose it as Codex's goal tools. */
  readonly goal?: GoalAccess;
  /**
   * Other conversations the user referenced (`@` a chat), for Codex's read_thread tool. Present
   * only when this conversation references one; engines without tools get them inline instead.
   */
  readonly threads?: ThreadAccess;
}

/** What the runtime offers an engine outside of a turn. */
export interface EngineHost {
  /**
   * Start a turn nobody typed, because something the agent was waiting for happened (a
   * background command ended). `notice` is shown in the transcript in place of a user message.
   * Does nothing while the thread is busy: the running turn picks the news up itself.
   */
  wake(threadId: ID, notice: string): void;
}

export interface Engine {
  readonly id: 'native' | 'codex' | 'claude-code' | 'acp';
  /** Called once when the engine is registered. */
  bindHost?(host: EngineHost): void;
  runTurn(ctx: TurnContext): Promise<TurnOutcome>;
  /** Deliver a mid-turn message immediately when the engine supports it; false = leave it queued. */
  steer?(thread: Thread, input: TurnInput): Promise<boolean>;
  /** Extra cancellation beyond the abort signal (e.g. telling a child process to stop). */
  interrupt?(thread: Thread): Promise<void>;
  /** Summarise the conversation to free context. */
  compact?(ctx: TurnContext): Promise<TurnOutcome>;
  /** Copy engine-side conversation state when a thread is forked. */
  fork?(from: Thread, to: Thread, keepItems: Item[]): Promise<void>;
  /** Release anything held for a thread (child processes, caches). */
  dispose?(threadId: ID): Promise<void>;
  /** Whether news (e.g. a finished background command) is waiting for the thread's next turn. */
  hasPendingNotes?(threadId: ID): boolean;
  /** Stop one running tool call (its row `itemId`) without ending the turn; false when it runs nothing for that row. */
  stopTool?(threadId: ID, itemId: ID): boolean;
  shutdown?(): Promise<void>;
}
