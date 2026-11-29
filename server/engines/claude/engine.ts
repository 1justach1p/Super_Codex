import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { EngineStatus, ID, Item, ModelInfo, Provider, RateLimitInfo, Settings, Thread } from '../../../shared/types.ts';
import { dataDir } from '../../paths.ts';
import { enrichModel } from '../../providers/models.ts';
import { CLI_DEFAULT_MODEL } from '../../providers/registry.ts';
import { claudeImage } from '../native/protocols/common.ts';
import type { Runtime } from '../../runtime.ts';
import { HttpError, debounce, errMessage, expandHome, isAbort, oneLine } from '../../util.ts';
import type { EngineController, EngineManager } from '../manager.ts';
import { openTerminal, resolveCli, runCli } from '../proc.ts';
import type { ResolvedCli } from '../proc.ts';
import { handoffText, unseenItems, withHandoff } from '../handoff.ts';
import type { Engine, TurnContext, TurnInput, TurnOutcome } from '../types.ts';
import { claudeEnv, isOfficial, providerKey } from './env.ts';
import { ClaudeMapper, apiErrorMessage } from './mapper.ts';
import type { MapperSink } from './mapper.ts';
import { bundledExecutable, loadRealSdk, sdkPackageDir, sdkPackageInfo } from './sdk.ts';
import type { QueryLike, SdkLoader, SdkMessage, SdkOptions, SdkUserMessage } from './sdk.ts';

// Claude Code as an engine: the official binary runs the agent loop and talks to Anthropic (or
// to a gateway it is pointed at); we feed it prompts through the Agent SDK and render what it does.
// Authentication is entirely Claude Code's own — no token ever passes through this process.

type SdkPermissionMode = NonNullable<SdkOptions['permissionMode']>;
type SdkEffort = NonNullable<SdkOptions['effort']>;
type PermissionResult = NonNullable<Awaited<ReturnType<NonNullable<SdkOptions['canUseTool']>>>>;

const EFFORTS: readonly string[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const IDLE_MS = 10 * 60_000;
const MAX_IDLE_SESSIONS = 3;
const INSTALL_HINT = 'npm install @anthropic-ai/claude-agent-sdk   (run in the Super Codex folder), or set the path of an existing `claude` executable in Settings.';

export interface ClaudeEngineOptions {
  /** Replaces the Agent SDK (tests). */
  loadSdk?: SdkLoader;
  idleMs?: number;
  /** Skip probing the real CLI for its version and account (tests). */
  detect?: boolean;
}

/** Messages for the CLI's stdin, fed as the SDK's streaming input. */
class InputQueue implements AsyncIterable<SdkUserMessage> {
  private items: SdkUserMessage[] = [];
  private wake?: () => void;
  private ended = false;

  push(m: SdkUserMessage): boolean {
    if (this.ended) return false;
    this.items.push(m);
    this.wake?.();
    return true;
  }

  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SdkUserMessage> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.ended) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = undefined;
    }
  }
}

type UsageSum = ReturnType<typeof sumUsage>;

interface TurnState {
  ctx: TurnContext;
  mapper: ClaudeMapper;
  promise: Promise<TurnOutcome>;
  settle(o: TurnOutcome): void;
  settled: boolean;
  /** Usage of every result this turn produced (a turn can span queued follow-ups); recorded once at the end. */
  usage: UsageSum;
  costUnknown?: boolean;
  /** The last result, while follow-up messages sent mid-turn are still to be answered. */
  waitingResult?: SdkMessage;
  /** Last main-thread assistant message, the point a fork of this turn resumes at. */
  lastUuid?: string;
  contextTokens?: number;
  contextWindow?: number;
}

/** Cumulative figures Claude Code reported for a session, kept in the thread so a resumed process is not double-counted. */
interface UsageTotals {
  session: string;
  models: Record<string, Record<string, number>>;
  cost: number;
}

interface LiveSession {
  threadId: ID;
  /** Endpoint + credentials + working directory + start-up options this process was started with. */
  key: string;
  providerKey: string;
  official: boolean;
  query: QueryLike;
  input: InputQueue;
  abort: AbortController;
  sessionId?: string;
  /** system/init arrived: the CLI started and accepted its options. */
  started: boolean;
  resumed: boolean;
  closed: boolean;
  turn?: TurnState;
  idleTimer?: NodeJS.Timeout;
  lastUsed: number;
  stderr: string;
  applied: { mode: SdkPermissionMode; model: string; effort: string | null; fast: boolean };
  /** Started with adaptive thinking (a start-up option: a model that differs here needs a new process). */
  thinking: boolean;
  /** The process may switch to bypassPermissions (only when started with the explicit opt-in). */
  allowBypass: boolean;
  /** Model a third-party process has in ANTHROPIC_MODEL: going back to the default needs a new process. */
  pinnedModel?: string;
  /** Cumulative per-model usage and cost reported so far in this session (results carry running totals). */
  usage: Map<string, Record<string, number>>;
  cost: number;
  /** Uuids of messages sent mid-turn that Claude Code has not yet reported as consumed. */
  pendingSteers: Set<string>;
  /** The running totals start from a known point (a fresh session, or a resumed one whose totals we saved). */
  baseline: boolean;
  stopping?: boolean;
}

function sdkMode(thread: Thread): SdkPermissionMode {
  if (thread.planMode || thread.permissionMode === 'readonly') return 'plan';
  if (thread.permissionMode === 'full') return 'bypassPermissions';
  if (thread.permissionMode === 'auto') return 'acceptEdits';
  return 'default';
}

function sdkEffort(effort: string | null): SdkEffort | undefined {
  return effort && EFFORTS.includes(effort) ? (effort as SdkEffort) : undefined;
}

/**
 * Claude 4.6+ models take adaptive thinking (asked for explicitly so the reasoning is summarised
 * rather than omitted); anything else keeps Claude Code's own default. `known` is what Claude
 * Code's own model list says about the model, when it lists it.
 */
function adaptiveThinking(provider: Provider, modelId: string, known: boolean | undefined): boolean {
  if (known !== undefined) return known;
  return /^(default|opus|sonnet|fable)(\[1m\])?$|claude-(fable|mythos|opus-(5|4-[6-9])|sonnet-(5|4-[6-9])|haiku-5)/i.test(modelId);
}

function sameDir(a: string | undefined, b: string): boolean {
  if (!a) return false;
  const x = path.resolve(a);
  const y = path.resolve(b);
  return process.platform === 'win32' ? x.toLowerCase() === y.toLowerCase() : x === y;
}

async function userMessage(input: TurnInput, priority?: 'now' | 'next' | 'later'): Promise<SdkUserMessage> {
  const files = input.attachments.filter((a) => a.kind === 'file' && a.path);
  let text = input.text;
  if (files.length) text += `\n\nAttached files:\n${files.map((f) => `- ${f.path}`).join('\n')}`;
  const blocks: unknown[] = [];
  for (const a of input.attachments) {
    if (a.kind !== 'image' || !a.path) continue;
    const pic = await claudeImage(a.path, a.mediaType);
    if (pic) blocks.push({ type: 'image', source: { type: 'base64', media_type: pic.mediaType, data: pic.b64 } });
    else text += `\n\n[image ${a.name} could not be read]`;
  }
  const content = blocks.length ? [...blocks, { type: 'text', text }] : text;
  // Typed by a person: stamped as such (unattributed input fails Claude Code's trust gates), with a
  // uuid that results echo back once the message has been consumed.
  const msg = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, uuid: randomUUID(), origin: { kind: 'human' }, ...(priority ? { priority } : {}) };
  return msg as unknown as SdkUserMessage;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => resolve('timeout'), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

function sumUsage(rows: Record<string, number>[]): { inputTokens: number; outputTokens: number; cachedTokens: number; cacheWriteTokens: number; reasoningTokens: number; costUsd: number } {
  const out = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, costUsd: 0 };
  for (const u of rows) {
    const read = u.cacheReadInputTokens ?? 0;
    const write = u.cacheCreationInputTokens ?? 0;
    out.inputTokens += (u.inputTokens ?? 0) + read + write;
    out.outputTokens += u.outputTokens ?? 0;
    out.cachedTokens += read;
    out.cacheWriteTokens += write;
    out.reasoningTokens += u.thinkingTokens ?? 0;
    out.costUsd += u.costUSD ?? 0;
  }
  return out;
}

const USAGE_FIELDS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'thinkingTokens', 'costUSD'];

export class ClaudeEngine implements Engine {
  readonly id = 'claude-code' as const;
  private readonly runtime: Runtime;
  private readonly controller: ClaudeController;
  private readonly loadSdk: SdkLoader;
  private readonly idleMs: number;
  private sessions = new Map<ID, LiveSession>();

  constructor(runtime: Runtime, controller: ClaudeController, opts: ClaudeEngineOptions = {}) {
    this.runtime = runtime;
    this.controller = controller;
    this.loadSdk = opts.loadSdk ?? loadRealSdk;
    this.idleMs = opts.idleMs ?? IDLE_MS;
  }

  // ───────────────────────── session lifecycle ─────────────────────────

  private close(s: LiveSession): void {
    if (s.idleTimer) clearTimeout(s.idleTimer);
    s.idleTimer = undefined;
    if (this.sessions.get(s.threadId) === s) this.sessions.delete(s.threadId);
    if (s.closed) return;
    s.closed = true;
    s.input.end();
    try {
      s.query.close();
    } catch {
      /* already gone */
    }
  }

  /** Servers configured in Super Codex, next to the ones Claude Code loads from its own settings. */
  private mcpServers(): NonNullable<SdkOptions['mcpServers']> {
    const servers = this.runtime.mcp?.exportConfigs('claude-code') ?? [];
    return Object.fromEntries(servers.map((sv) => [sv.name, sv.type === 'stdio' ? { type: 'stdio' as const, command: sv.command!, args: sv.args ?? [], env: sv.env } : { type: sv.type, url: sv.url!, headers: sv.headers }]));
  }

  /**
   * What a process is started with and cannot change later: endpoint and credentials, folder, and
   * the start-up options taken from the settings (instructions, proxy, MCP servers). A parked
   * process whose key differs is replaced by a new one that resumes the session.
   */
  private sessionKey(ctx: TurnContext, pKey: string): string {
    const startup = createHash('sha256')
      .update(JSON.stringify([ctx.settings.customInstructions.trim(), ctx.settings.proxy, this.mcpServers()]))
      .digest('hex')
      .slice(0, 16);
    return `${pKey}|${ctx.cwd}|${startup}`;
  }

  private sink(ctx: TurnContext): MapperSink {
    const store = this.runtime.store;
    return {
      cwd: ctx.cwd,
      add: (item) => ctx.add(item),
      update: (item) => ctx.update(item),
      touch: async (item: Item) => {
        await store.putItem(item, { persist: false });
      },
      remove: (item: Item) => store.deleteItem(item.threadId, item.id),
      delta: (id, field, text) => ctx.delta(id, field, text),
      filesChanged: (lines) => ctx.filesChanged(lines),
    };
  }

  private async start(ctx: TurnContext, opts: { resume?: string; fork?: boolean; resumeAt?: string }): Promise<LiveSession> {
    const sdk = await this.loadSdk();
    const { thread, resolved, settings } = ctx;
    const exe = this.controller.executablePath();
    const pKey = providerKey(resolved.provider, exe);
    const mode = sdkMode(thread);
    // `full` threads may enter bypass mode (also after leaving plan mode); others never can.
    const allowBypass = thread.permissionMode === 'full';
    const modelId = resolved.model.id;
    const effort = sdkEffort(thread.effort);
    const fast = thread.fast && !!resolved.model.fast;
    const custom = settings.customInstructions.trim();
    const thinking = this.thinkingFor(resolved.provider, modelId);

    // Keep the number of parked processes small; each one is a full Claude Code instance.
    const idle = [...this.sessions.values()].filter((x) => !x.turn).sort((a, b) => a.lastUsed - b.lastUsed);
    while (idle.length >= MAX_IDLE_SESSIONS) this.close(idle.shift()!);

    const input = new InputQueue();
    const abort = new AbortController();
    // A resumed (or forked) session reports totals that include the turns its transcript saved.
    const saved = (thread.engineState?.claudeUsage ?? undefined) as UsageTotals | undefined;
    const seed = opts.resume && !opts.resumeAt && saved && saved.session === opts.resume ? saved : undefined;
    const official = isOfficial(resolved.provider);
    const session = {
      threadId: thread.id,
      key: this.sessionKey(ctx, pKey),
      providerKey: pKey,
      official,
      pinnedModel: !official && modelId !== CLI_DEFAULT_MODEL ? modelId : undefined,
      input,
      abort,
      started: false,
      resumed: !!opts.resume,
      closed: false,
      lastUsed: Date.now(),
      stderr: '',
      applied: { mode, model: modelId, effort: effort ?? null, fast },
      thinking,
      allowBypass,
      usage: new Map(Object.entries(seed?.models ?? {})),
      cost: seed?.cost ?? 0,
      pendingSteers: new Set(),
      baseline: !opts.resume || !!seed,
    } as unknown as LiveSession;

    const options: SdkOptions = {
      cwd: ctx.cwd,
      env: claudeEnv(settings, resolved.provider, modelId),
      includePartialMessages: true,
      settingSources: ['user', 'project', 'local'],
      systemPrompt: custom ? { type: 'preset', preset: 'claude_code', append: custom } : { type: 'preset', preset: 'claude_code' },
      permissionMode: mode,
      abortController: abort,
      stderr: (data: string) => {
        session.stderr = (session.stderr + data).slice(-4000);
      },
      canUseTool: (toolName, toolInput, o) => this.onPermission(session, toolName, toolInput, o),
    };
    if (modelId !== CLI_DEFAULT_MODEL) options.model = modelId;
    if (effort) options.effort = effort;
    if (thinking) options.thinking = { type: 'adaptive', display: 'summarized' };
    if (allowBypass) options.allowDangerouslySkipPermissions = true;
    if (fast) options.settings = { fastMode: true };
    if (exe) options.pathToClaudeCodeExecutable = exe;
    const servers = this.mcpServers();
    if (Object.keys(servers).length) {
      options.mcpServers = servers;
      // Over stdin, so keys in `env` / `headers` stay off the command line. Needs Claude Code 2.1.261+:
      // guaranteed for the bundled binary, not for one the user pointed us at.
      if (!exe) options.mcpServersDelivery = 'initialize';
    }
    if (opts.resume) {
      options.resume = opts.resume;
      if (opts.fork) options.forkSession = true;
      if (opts.resumeAt) options.resumeSessionAt = opts.resumeAt;
    }

    session.query = sdk.query({ prompt: input, options });
    this.sessions.set(thread.id, session);
    void this.pump(session);
    return session;
  }

  /** Read the CLI's output for as long as the process lives, routing it to the turn in progress. */
  private async pump(s: LiveSession): Promise<void> {
    let failure: unknown;
    try {
      for await (const msg of s.query) await this.onMessage(s, msg);
    } catch (e) {
      failure = e;
    }
    const turn = s.turn;
    const wasClosed = s.closed;
    this.close(s);
    if (!turn || turn.settled) return;
    if (turn.ctx.signal.aborted || (wasClosed && s.stopping)) {
      turn.settle({ status: 'interrupted' });
      return;
    }
    // The exchange had an answer; only follow-up messages were still outstanding.
    if (turn.waitingResult && !failure) {
      this.finish(s, turn, turn.waitingResult);
      return;
    }
    const tail = s.stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' | ');
    const base = failure ? errMessage(failure) : 'Claude Code exited before the turn finished.';
    turn.settle({ status: 'failed', error: turn.mapper.lastApiError ? apiErrorMessage(turn.mapper.lastApiError.kind, turn.mapper.lastApiError.text) : tail && !base.includes(tail) ? `${base} (${oneLine(tail, 400)})` : base });
  }

  private async onMessage(s: LiveSession, msg: SdkMessage): Promise<void> {
    if (msg.type === 'system' && msg.subtype === 'init') {
      s.started = true;
      if (typeof msg.session_id === 'string') {
        s.sessionId = msg.session_id;
        s.turn?.ctx.setEngineState({ claudeSessionId: s.sessionId, claudeProviderKey: s.providerKey, claudeFork: false, claudeResumeAt: undefined });
      }
    } else if (msg.type === 'rate_limit_event') {
      if (s.official) this.controller.onRateLimit(msg.rate_limit_info);
      return;
    }
    // Messages sent mid-turn are acknowledged by uuid once Claude Code has taken them in.
    if (Array.isArray(msg.user_message_uuids)) for (const u of msg.user_message_uuids) s.pendingSteers.delete(u);
    if (msg.type === 'command_lifecycle') {
      if (typeof msg.command_uuid !== 'string' || msg.state === 'queued' || !s.pendingSteers.delete(msg.command_uuid)) return;
      // A message that will not run after all (cancelled) must not keep the turn open.
      const t = s.turn;
      if (t && !t.settled && t.waitingResult && msg.state !== 'started' && !s.pendingSteers.size) this.finish(s, t, t.waitingResult);
      return;
    }
    const turn = s.turn;
    if (!turn || turn.settled) return; // output between turns (background tasks) has no transcript to go to
    if (msg.type === 'assistant' && !msg.parent_tool_use_id && typeof msg.uuid === 'string') turn.lastUuid = msg.uuid;
    try {
      if (msg.type === 'result') await this.onResult(s, turn, msg);
      else await turn.mapper.handle(msg);
    } catch (e) {
      // One malformed message must not take the whole turn down.
      console.error('[claude-code] could not handle message', msg.type, msg.subtype ?? '', errMessage(e));
    }
  }

  /** What one result adds to the turn: results carry running totals for the whole session. */
  private resultUsage(s: LiveSession, msg: SdkMessage): { sum: UsageSum; totals: Record<string, Record<string, number>>; costUsd: number | undefined } {
    const totals = (msg.modelUsage && typeof msg.modelUsage === 'object' ? msg.modelUsage : {}) as Record<string, Record<string, number>>;
    const known = s.baseline;
    s.baseline = true;
    // Current CLIs also report the per-model usage since the previous result, which is exact.
    const since = msg.model_usage_since_last_result && typeof msg.model_usage_since_last_result === 'object' ? (msg.model_usage_since_last_result as Record<string, Record<string, number>>) : undefined;
    // Resumed without saved totals, the first result's totals include earlier turns of unknown size;
    // count only this turn's main-loop usage, and take the totals as the starting point.
    let rows = !known ? [] : since ? Object.values(since) : Object.entries(totals).map(([model, u]) => {
      const prev = s.usage.get(model);
      if (!prev) return u;
      const d: Record<string, number> = {};
      for (const f of USAGE_FIELDS) d[f] = (u[f] ?? 0) - (prev[f] ?? 0);
      // Totals that went down were reset (`/clear`, a transcript without saved totals): take them as they are.
      return USAGE_FIELDS.some((f) => d[f] < 0) ? u : d;
    });
    if (Object.keys(totals).length) s.usage = new Map(Object.entries(totals).map(([m, u]) => [m, { ...u }]));
    if (!rows.length && msg.usage) {
      // No per-model figures (startup failures, old CLIs): the main loop's own usage for this turn.
      const u = msg.usage;
      rows = [{ inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0, cacheReadInputTokens: u.cache_read_input_tokens ?? 0, cacheCreationInputTokens: u.cache_creation_input_tokens ?? 0, costUSD: 0 }];
    }
    const sum = sumUsage(rows);
    // The cost is Claude Code's own estimate (list-price equivalent on subscription plans), also a running total.
    let costUsd: number | undefined = sum.costUsd;
    if (typeof msg.total_cost_usd === 'number' && Number.isFinite(msg.total_cost_usd)) {
      const d = msg.total_cost_usd - s.cost;
      costUsd = !known ? undefined : since ? sum.costUsd : d >= 0 ? d : msg.total_cost_usd;
      s.cost = msg.total_cost_usd;
    } else if (!known) costUsd = undefined;
    return { sum, totals, costUsd };
  }

  private async onResult(s: LiveSession, turn: TurnState, msg: SdkMessage): Promise<void> {
    const { ctx, mapper } = turn;
    await mapper.finish();

    const { sum, totals, costUsd } = this.resultUsage(s, msg);
    for (const k of Object.keys(turn.usage) as (keyof UsageSum)[]) if (k !== 'costUsd') turn.usage[k] += sum[k];
    // Unknown cost (resumed without saved totals): leave it to the runtime's price-based estimate.
    if (costUsd === undefined) turn.costUnknown = true;
    else turn.usage.costUsd += costUsd;
    const main = (mapper.model && totals[mapper.model]) || Object.values(totals)[0];
    const contextTokens = mapper.context.input + mapper.context.output;
    if (contextTokens) turn.contextTokens = contextTokens;
    if (main?.contextWindow) turn.contextWindow = main.contextWindow;
    if (s.sessionId) ctx.setEngineState({ claudeUsage: { session: s.sessionId, models: Object.fromEntries(s.usage), cost: s.cost } satisfies UsageTotals });

    // Messages sent while the turn was running may still be waiting; Claude Code runs them as
    // follow-up turns of the same exchange, so keep listening until they have all been answered.
    const waiting = (msg.queued_turn_count ?? 0) > 0 || (Array.isArray(msg.user_message_uuids) && s.pendingSteers.size > 0);
    if (waiting && !ctx.signal.aborted && !s.closed && !s.stopping) {
      turn.waitingResult = msg;
      return;
    }
    this.finish(s, turn, msg);
  }

  /** Settle the turn from its last result. */
  private finish(s: LiveSession, turn: TurnState, msg: SdkMessage): void {
    const { ctx, mapper } = turn;
    const aborted = ctx.signal.aborted || s.stopping || /^aborted/.test(String(msg.terminal_reason ?? ''));
    if (aborted) {
      turn.settle({ status: 'interrupted' });
      return;
    }
    if (msg.is_error || msg.subtype !== 'success') {
      turn.settle({ status: 'failed', error: resultError(msg, mapper) });
      if (mapper.lastApiError?.kind === 'authentication_failed' && s.official) void this.controller.refresh().catch(() => {});
      return;
    }
    turn.settle({ status: 'completed' });
  }

  // ───────────────────────── permissions ─────────────────────────

  private async onPermission(s: LiveSession, toolName: string, input: Record<string, unknown>, o: { suggestions?: unknown[]; decisionReason?: string; decisionReasonType?: string; toolUseID: string; agentID?: string; title?: string; description?: string; suppressAlwaysAllowRule?: boolean }): Promise<PermissionResult> {
    const turn = s.turn;
    if (!turn || turn.settled) return { behavior: 'deny', message: 'No turn is in progress.' };
    const { ctx, mapper } = turn;
    const thread = ctx.thread;
    try {
      const item = await mapper.toolItemFor(o.toolUseID, toolName, input, { child: !!o.agentID });

      if (toolName === 'AskUserQuestion') {
        const raw = Array.isArray(input.questions) ? (input.questions as any[]) : [];
        const questions = raw.map((q, i) => ({
          id: `q${i + 1}`,
          question: String(q?.question ?? ''),
          header: q?.header ? String(q.header) : undefined,
          options: Array.isArray(q?.options) ? q.options.map((x: any) => ({ label: String(x?.label ?? ''), description: x?.description ? String(x.description) : undefined })) : undefined,
          multiSelect: !!q?.multiSelect,
        }));
        const out = await ctx.requestApproval(item, { kind: 'question', questions });
        if (out.decision === 'deny') return { behavior: 'deny', message: 'The user dismissed the question without answering.' };
        // Claude Code expects the answers keyed by the question text, multi-selects joined by commas.
        const answers: Record<string, string> = {};
        questions.forEach((q) => {
          answers[q.question] = (out.answers?.[q.id] ?? []).join(', ');
        });
        await mapper.resumeTool(item);
        return { behavior: 'allow', updatedInput: { ...input, answers } };
      }

      if (toolName === 'ExitPlanMode') {
        if (!thread.planMode && thread.permissionMode === 'readonly') {
          return { behavior: 'deny', message: 'This session is read-only. Present the plan in your reply instead; the user will switch modes if they want it carried out.' };
        }
        const out = await ctx.requestApproval(item, { kind: 'tool', reason: 'Approve this plan and let Claude carry it out?' });
        if (out.timedOut) return { behavior: 'deny', message: 'Nobody answered within a minute, so the plan was not approved and nothing was carried out. Stay in plan mode: end your turn with the plan for the user to approve later.' };
        if (out.decision === 'deny') {
          const note = out.answers?.feedback?.[0];
          return { behavior: 'deny', message: `The user did not approve the plan.${note ? ` Their note: ${note}` : ''} Revise it or ask what to change.` };
        }
        // Leaving plan mode: continue in the mode the thread is otherwise set to.
        const next = sdkMode({ ...thread, planMode: false });
        const target: SdkPermissionMode = next === 'bypassPermissions' && !s.allowBypass ? 'acceptEdits' : next === 'plan' ? 'default' : next;
        s.applied.mode = target;
        if (thread.planMode) this.runtime.updateThread(thread.id, { planMode: false });
        await mapper.resumeTool(item);
        return { behavior: 'allow', updatedInput: input, updatedPermissions: [{ type: 'setMode', mode: target, destination: 'session' }] };
      }

      const kind = toolName === 'Bash' ? 'command' : ['Edit', 'MultiEdit', 'Write', 'NotebookEdit'].includes(toolName) ? 'edit' : toolName === 'WebFetch' || toolName === 'WebSearch' ? 'network' : 'tool';
      const out = await ctx.requestApproval(item, { kind, reason: approvalReason(o, item.title) });
      if (out.timedOut) return { behavior: 'deny', message: "Nobody answered the approval request within a minute, so this action was skipped (it did not run). Carry on without it if you can; otherwise finish your turn and say what needs the user's approval." };
      if (out.decision === 'deny') {
        const note = out.answers?.feedback?.[0];
        return { behavior: 'deny', message: `The user declined this action.${note ? ` Their note: ${note}` : ''} Do not attempt it again in another form; adjust your approach or ask how to proceed.` };
      }
      await mapper.resumeTool(item);
      const suggestions = Array.isArray(o.suggestions) ? (o.suggestions as any[]) : [];
      if (out.decision === 'allow' || !suggestions.length) return { behavior: 'allow', updatedInput: input };
      // "For this session" keeps the grant in memory; "always" lets Claude Code store its suggested
      // rule where it proposed to (unless it says the rule would grant more than this one action).
      const session = out.decision === 'allow_session' || o.suppressAlwaysAllowRule;
      const updated = session ? suggestions.map((x) => ({ ...x, destination: 'session' })) : suggestions;
      return { behavior: 'allow', updatedInput: input, updatedPermissions: updated };
    } catch (e) {
      if (isAbort(e) || ctx.signal.aborted) return { behavior: 'deny', message: 'Interrupted by the user.', interrupt: true };
      return { behavior: 'deny', message: `The approval request failed: ${errMessage(e)}` };
    }
  }

  // ───────────────────────── turns ─────────────────────────

  private newTurn(ctx: TurnContext): TurnState {
    let settle!: (o: TurnOutcome) => void;
    const promise = new Promise<TurnOutcome>((r) => (settle = r));
    const turn: TurnState = {
      ctx,
      mapper: new ClaudeMapper(this.sink(ctx)),
      promise,
      settled: false,
      usage: sumUsage([]),
      settle: (o) => {
        if (turn.settled) return;
        turn.settled = true;
        const u = turn.usage;
        if (u.inputTokens || u.outputTokens || u.costUsd || turn.contextTokens) {
          ctx.addUsage({ ...u, costUsd: turn.costUnknown ? undefined : u.costUsd, contextTokens: turn.contextTokens, contextWindow: turn.contextWindow });
        }
        if (turn.lastUuid) {
          // Remember where each turn ended in Claude Code's transcript (for forks from that point).
          const ends = { ...((ctx.thread.engineState?.claudeTurnEnds ?? {}) as Record<string, string>), [ctx.turnId]: turn.lastUuid };
          const keys = Object.keys(ends);
          for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete ends[k];
          ctx.setEngineState({ claudeTurnEnds: ends });
        }
        settle(o);
      },
    };
    return turn;
  }

  /** Bring a parked process in line with the thread's current model, effort and permission mode. */
  private async applySettings(s: LiveSession, ctx: TurnContext): Promise<void> {
    const { thread, resolved } = ctx;
    const mode = sdkMode(thread);
    const model = resolved.model.id;
    const effort = sdkEffort(thread.effort) ?? null;
    const fast = thread.fast && !!resolved.model.fast;
    if (mode !== s.applied.mode) {
      await s.query.setPermissionMode(mode);
      s.applied.mode = mode;
    }
    if (model !== s.applied.model) {
      await s.query.setModel(model === CLI_DEFAULT_MODEL ? undefined : model);
      s.applied.model = model;
    }
    if (effort !== s.applied.effort || fast !== s.applied.fast) {
      await s.query.applyFlagSettings({ effortLevel: effort, fastMode: fast }).catch((e) => console.error('[claude-code] could not apply effort / fast mode:', errMessage(e)));
      s.applied.effort = effort;
      s.applied.fast = fast;
    }
  }

  private thinkingFor(provider: Provider, modelId: string): boolean {
    return adaptiveThinking(provider, modelId, isOfficial(provider) ? this.controller.adaptiveFor(modelId) : undefined);
  }

  private async session(ctx: TurnContext, forceFresh = false): Promise<LiveSession> {
    const { thread, resolved } = ctx;
    const exe = this.controller.executablePath();
    const pKey = providerKey(resolved.provider, exe);
    const key = this.sessionKey(ctx, pKey);
    const mode = sdkMode(thread);
    let s = this.sessions.get(thread.id);
    // A process can only enter bypass mode if it was started with the explicit opt-in, and the
    // thinking configuration is fixed at start-up; either change means a new (resumed) process.
    // So does going back to the default model where ANTHROPIC_MODEL still names the old one.
    const restart =
      s && ((mode === 'bypassPermissions' && !s.allowBypass) || s.thinking !== this.thinkingFor(resolved.provider, resolved.model.id) || (!!s.pinnedModel && resolved.model.id === CLI_DEFAULT_MODEL));
    if (s && (s.closed || s.key !== key || restart)) {
      this.close(s);
      s = undefined;
    }
    if (s) {
      if (s.idleTimer) clearTimeout(s.idleTimer);
      s.idleTimer = undefined;
      try {
        await this.applySettings(s, ctx);
        return s;
      } catch (e) {
        console.error('[claude-code] restarting after a failed settings change:', errMessage(e));
        this.close(s);
      }
    }
    const st = (thread.engineState ?? {}) as { claudeSessionId?: string; claudeProviderKey?: string; claudeFork?: boolean; claudeResumeAt?: string; claudeImportTried?: boolean; imported?: { source?: string; nativeId?: string; cwd?: string } };
    let resume = !forceFresh && st.claudeSessionId && st.claudeProviderKey === pKey ? st.claudeSessionId : undefined;
    let fork = !!resume && !!st.claudeFork;
    let resumeAt = fork ? st.claudeResumeAt : undefined;
    // A conversation imported from Claude Code itself continues as a fork of the original
    // session (full native context; the original transcript is left untouched). Claude Code
    // looks sessions up by working folder, so this only applies in the same folder.
    const imp = st.imported;
    if (!resume && !forceFresh && !st.claudeSessionId && !st.claudeImportTried && imp?.source === 'claude-code' && imp.nativeId && sameDir(imp.cwd, ctx.cwd)) {
      const prior = await ctx.priorItems();
      ctx.setEngineState({ claudeImportTried: true, claudeSeen: prior[prior.length - 1]?.turnId });
      resume = imp.nativeId;
      fork = true;
      resumeAt = undefined;
    } else if (!resume) {
      // A brand-new Claude Code session has seen none of the transcript ('' = nothing yet).
      ctx.setEngineState({ claudeSeen: '', claudeTurnEnds: undefined });
    }
    return this.start(ctx, { resume, fork, resumeAt });
  }

  /**
   * The user's text, preceded by the turns this Claude Code session has not seen (see `handoff.ts`).
   * `seen` is the marker to record once the message has actually been sent.
   */
  private async promptText(ctx: TurnContext, text: string, catchUp: boolean): Promise<{ text: string; seen?: ID }> {
    if (!catchUp) return { text };
    const st = (ctx.thread.engineState ?? {}) as { claudeSeen?: string; claudeTurnEnds?: Record<string, string> };
    // Threads from before this bookkeeping existed have no marker: their last recorded turn stands in.
    const seen = st.claudeSeen !== undefined ? st.claudeSeen || undefined : Object.keys(st.claudeTurnEnds ?? {}).pop();
    const preamble = handoffText(await unseenItems(ctx, seen));
    // Claude Code only recognises a slash command at the very start of a message: send it
    // untouched and let the next ordinary message carry the catch-up.
    if (preamble && text.startsWith('/')) return { text };
    return { text: withHandoff(preamble, text), seen: ctx.turnId };
  }

  /** Leave a process between turns; it is closed when nothing has used it for a while. */
  private park(s: LiveSession): void {
    s.lastUsed = Date.now();
    if (s.idleTimer) clearTimeout(s.idleTimer);
    s.idleTimer = undefined;
    if (s.closed) return;
    s.idleTimer = setTimeout(() => this.close(s), this.idleMs);
    s.idleTimer.unref?.();
  }

  private async run(ctx: TurnContext, text: string, catchUp = false): Promise<TurnOutcome> {
    if (ctx.signal.aborted) return { status: 'interrupted' };
    for (let attempt = 0; ; attempt++) {
      let s: LiveSession;
      try {
        s = await this.session(ctx, attempt > 0);
      } catch (e) {
        if (ctx.signal.aborted) return { status: 'interrupted' };
        if (!sdkPackageDir()) return { status: 'failed', error: `The Claude Agent SDK is not installed. ${INSTALL_HINT}` };
        return { status: 'failed', error: `Claude Code could not be started: ${errMessage(e)}` };
      }
      const prompt = await this.promptText(ctx, text, catchUp);
      const message = await userMessage({ text: prompt.text, attachments: ctx.input.attachments });
      // Stopped while the process was being readied (nothing listened yet): send nothing at all.
      if (ctx.signal.aborted) {
        this.park(s);
        return { status: 'interrupted' };
      }
      const turn = this.newTurn(ctx);
      s.turn = turn;
      s.stopping = false;
      s.lastUsed = Date.now();
      if (s.sessionId) ctx.setEngineState({ claudeSessionId: s.sessionId, claudeProviderKey: s.providerKey, claudeFork: false, claudeResumeAt: undefined });
      const onAbort = () => void this.stop(s, turn);
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      s.input.push(message);
      if (prompt.seen) ctx.setEngineState({ claudeSeen: prompt.seen });

      const outcome = await turn.promise;
      ctx.signal.removeEventListener('abort', onAbort);
      await turn.mapper.finish().catch(() => {});
      if (s.turn === turn) s.turn = undefined;
      s.pendingSteers.clear();
      this.park(s);

      // A saved session can be gone (deleted transcripts, another machine): start over once. Only
      // when Claude Code says so: any other start-up failure keeps the session for the next try.
      const lostSession = outcome.status === 'failed' && s.resumed && attempt === 0 && /no conversation found|session.{0,40}not found|could not resume/i.test(`${outcome.error ?? ''} ${s.stderr}`);
      if (lostSession && !ctx.signal.aborted) {
        this.close(s);
        ctx.setEngineState({ claudeSessionId: undefined, claudeFork: false, claudeResumeAt: undefined, claudeUsage: undefined });
        await ctx.notice('warn', 'The previous Claude Code session could not be resumed, so a new one was started. It receives the conversation so far as a text record instead of its own memory of it.', 'SESSION_LOST');
        continue;
      }
      return outcome;
    }
  }

  runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    return this.run(ctx, ctx.input.text, true);
  }

  /** Claude Code compacts its own context when sent its `/compact` command. */
  compact(ctx: TurnContext): Promise<TurnOutcome> {
    return this.run(ctx, '/compact');
  }

  async steer(thread: Thread, input: TurnInput): Promise<boolean> {
    const s = this.sessions.get(thread.id);
    if (!s || s.closed || !s.turn || s.turn.settled || s.stopping) return false;
    const msg = await userMessage(input, 'next');
    // Re-check: reading the attachments took a moment, and the turn may have ended meanwhile.
    if (s.closed || !s.turn || s.turn.settled || s.stopping) return false;
    // Delivered at the next opportunity inside the running turn (after the current tool call); the
    // turn stays open until Claude Code reports it consumed the message (see onResult).
    const uuid = (msg as { uuid?: string }).uuid;
    if (!s.input.push(msg)) return false;
    if (uuid) s.pendingSteers.add(uuid);
    return true;
  }

  private async stop(s: LiveSession, turn: TurnState): Promise<void> {
    if (s.stopping || turn.settled) return;
    s.stopping = true;
    let hard = false;
    try {
      const receipt = await withTimeout(s.query.interrupt(), 5000);
      // Queued messages would otherwise start a new turn on their own after the interrupt.
      if (receipt === 'timeout' || (receipt && Array.isArray((receipt as { still_queued?: unknown[] }).still_queued) && (receipt as { still_queued: unknown[] }).still_queued.length > 0)) hard = true;
    } catch {
      hard = true;
    }
    if (hard) {
      this.close(s);
      turn.settle({ status: 'interrupted' });
      return;
    }
    // The CLI answers an interrupt with a result message; do not wait for it forever.
    const t = setTimeout(() => {
      if (turn.settled) return;
      this.close(s);
      turn.settle({ status: 'interrupted' });
    }, 8000);
    t.unref?.();
  }

  async interrupt(thread: Thread): Promise<void> {
    const s = this.sessions.get(thread.id);
    if (s?.turn && !s.turn.settled) await this.stop(s, s.turn);
  }

  async fork(from: Thread, to: Thread, keepItems: Item[]): Promise<void> {
    const st = (from.engineState ?? {}) as { claudeSessionId?: string; claudeProviderKey?: string; claudeTurnEnds?: Record<string, string>; claudeUsage?: UsageTotals; claudeSeen?: string };
    if (!st.claudeSessionId) return;
    const ends = st.claudeTurnEnds ?? {};
    const kept = [...new Set(keepItems.map((i) => i.turnId))];
    // The copy resumes the source session as a fork, so the two conversations diverge from here.
    // It resumes Claude Code's transcript at the end of the last kept turn Claude Code ran (never
    // later), and has seen the conversation up to there: kept turns after it, run elsewhere or
    // without a recorded end, reach it as a text record.
    let lastTurn: string | undefined;
    for (let i = kept.length - 1; i >= 0 && !lastTurn; i--) if (ends[kept[i]]) lastTurn = kept[i];
    if (lastTurn) {
      const keptEnds = Object.fromEntries(kept.filter((t) => ends[t]).map((t) => [t, ends[t]]));
      to.engineState = { claudeSessionId: st.claudeSessionId, claudeProviderKey: st.claudeProviderKey, claudeFork: true, claudeResumeAt: ends[lastTurn], claudeTurnEnds: keptEnds, claudeSeen: lastTurn };
      return;
    }
    // No recorded turn ends: only a copy that keeps everything the session saw can take all of it.
    if (!Object.keys(ends).length && st.claudeSeen && kept.includes(st.claudeSeen)) {
      to.engineState = { claudeSessionId: st.claudeSessionId, claudeProviderKey: st.claudeProviderKey, claudeFork: true, claudeSeen: st.claudeSeen, claudeUsage: st.claudeUsage };
    }
    // Otherwise the session holds turns after the fork point: the copy starts one of its own.
  }

  async dispose(threadId: ID): Promise<void> {
    const s = this.sessions.get(threadId);
    if (s) this.close(s);
  }

  /** End every Claude Code process this engine started; new turns start new ones. */
  closeAll(): void {
    for (const s of [...this.sessions.values()]) this.close(s);
  }

  async shutdown(): Promise<void> {
    this.closeAll();
    this.controller.dispose();
  }
}

/**
 * Why the user is asked: Claude Code's reason when it is specific (a rule, a safety check), else
 * the model's own description of the call (Bash's `description`) when it adds to the row's title.
 */
function approvalReason(o: { decisionReason?: string; decisionReasonType?: string; description?: string }, title: string): string | undefined {
  const generic = !o.decisionReasonType || o.decisionReasonType === 'other';
  if (o.decisionReason && !generic) return o.decisionReason;
  if (o.description && o.description.trim() !== title.trim() && !title.endsWith(o.description.trim())) return o.description;
  return o.decisionReason || undefined;
}

function resultError(msg: SdkMessage, mapper: ClaudeMapper): string {
  if (mapper.lastApiError) return apiErrorMessage(mapper.lastApiError.kind, mapper.lastApiError.text);
  switch (msg.subtype) {
    case 'error_max_turns':
      return 'Claude Code stopped after reaching its maximum number of turns.';
    case 'error_max_budget_usd':
      return 'Claude Code stopped after reaching the spending limit set for the session.';
    case 'error_max_structured_output_retries':
      return 'Claude Code could not produce the requested structured output.';
    default:
      break;
  }
  const errors = Array.isArray(msg.errors) ? msg.errors.filter((e: unknown) => typeof e === 'string' && e.trim()).join('; ') : '';
  if (errors) return errors;
  if (typeof msg.result === 'string' && msg.result.trim()) return msg.result.trim();
  const reason = msg.terminal_reason ?? msg.startup_failure_reason ?? msg.subtype;
  return `Claude Code ended the turn with an error${reason ? ` (${reason})` : ''}.`;
}

// ───────────────────────── controller: detection, account, limits ─────────────────────────

/** What `claude auth status --json` prints (Claude Code 2.1). */
interface AuthStatus {
  loggedIn?: boolean;
  authMethod?: string;
  apiProvider?: string;
  email?: string;
  orgId?: string;
  orgName?: string;
  subscriptionType?: string;
  planTier?: string;
  loginExpiresAt?: string;
}

/** Changes whenever a sign-in completes, even when it is the same account signing in again. */
function loginSignature(a: AuthStatus | undefined): string {
  return a?.loggedIn ? [a.authMethod, a.email, a.orgId, a.loginExpiresAt].join('|') : '';
}

const MODEL_PROBE_INTERVAL = 6 * 3600_000;

/** `max_5x` → `Max 5x`, `claude_pro` → `Pro`. */
export function planLabel(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const words = raw.replace(/^claude[\s_-]*/i, '').split(/[\s_-]+/).filter(Boolean);
  return words.length ? words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : undefined;
}

export class ClaudeController implements EngineController {
  readonly id = 'claude-code' as const;
  private readonly runtime: Runtime;
  private readonly manager: EngineManager;
  private readonly loadSdk: SdkLoader;
  private readonly detect: boolean;
  private st: EngineStatus = { id: 'claude-code', label: 'Claude Code', installed: false, login: { state: 'unknown' } };
  private cli?: ResolvedCli;
  private exePath?: string;
  private models: ModelInfo[] = [];
  /** Whether Claude Code says a model takes adaptive thinking, by model id. */
  private adaptive = new Map<string, boolean>();
  private modelsAt = 0;
  private poll?: NodeJS.Timeout;
  private notify = debounce(() => this.manager.changed(), 400);

  constructor(runtime: Runtime, manager: EngineManager, opts: ClaudeEngineOptions = {}) {
    this.runtime = runtime;
    this.manager = manager;
    this.loadSdk = opts.loadSdk ?? loadRealSdk;
    this.detect = opts.detect ?? true;
  }

  status(): EngineStatus {
    return structuredClone(this.st);
  }

  private get settings(): Settings {
    return this.runtime.store.settings;
  }

  /** What Claude Code's model list says about adaptive thinking for a model (undefined = not listed). */
  adaptiveFor(modelId: string): boolean | undefined {
    return this.adaptive.get(modelId);
  }

  /** The executable handed to the SDK: the user's override, the SDK's bundled binary, or `claude` from PATH. */
  executablePath(): string | undefined {
    if (!this.exePath && this.detect) this.locate();
    return this.exePath;
  }

  private locate(): { source: 'custom' | 'bundled' | 'path' | 'none'; error?: string } {
    this.cli = undefined;
    this.exePath = undefined;
    const use = (cli: ResolvedCli | undefined): boolean => {
      if (!cli) return false;
      // A plain binary, or a script the SDK runs with Node. Anything needing a shell wrapper is not usable.
      if (cli.prefix.length > 1) return false;
      this.cli = cli;
      this.exePath = cli.prefix[0] ?? cli.file;
      return true;
    };
    const custom = this.settings.claude.path.trim();
    if (custom) {
      if (use(resolveCli(expandHome(custom)))) return { source: 'custom' };
      return { source: 'none', error: `The configured Claude Code path was not found or cannot be started directly: ${custom}` };
    }
    const bundled = bundledExecutable();
    if (bundled && use({ file: bundled, prefix: [], resolved: bundled })) return { source: 'bundled' };
    if (use(resolveCli('claude'))) return { source: 'path' };
    return { source: 'none' };
  }

  private async authStatus(): Promise<AuthStatus | undefined> {
    if (!this.cli) return undefined;
    const r = await runCli(this.cli, ['auth', 'status', '--json'], { env: claudeEnv(this.settings) as NodeJS.ProcessEnv, timeoutMs: 30_000, cwd: dataDir('runtime') });
    const start = r.out.indexOf('{');
    if (start < 0) return undefined;
    try {
      return JSON.parse(r.out.slice(start)) as AuthStatus;
    } catch {
      return undefined;
    }
  }

  private applyAuth(a: AuthStatus | undefined): void {
    if (!a) {
      this.st.login = { state: 'unknown' };
      return;
    }
    if (!a.loggedIn) {
      this.st.login = { state: 'signed_out' };
      return;
    }
    this.st.login = {
      state: 'signed_in',
      account: a.email ?? a.orgName,
      plan: planLabel(a.planTier ?? a.subscriptionType),
      method: a.authMethod ?? a.apiProvider,
    };
  }

  /** Ask a short-lived CLI process for its model catalogue. No prompt is sent, so nothing is billed. */
  private async probeModels(): Promise<void> {
    const sdk = await this.loadSdk();
    const input = new InputQueue();
    const options: SdkOptions = {
      cwd: dataDir('runtime'),
      env: claudeEnv(this.settings),
      persistSession: false,
      settingSources: ['user'],
      permissionMode: 'plan',
    };
    if (this.exePath) options.pathToClaudeCodeExecutable = this.exePath;
    const q = sdk.query({ prompt: input, options });
    try {
      const init = await withTimeout(q.initializationResult(), 90_000);
      if (init === 'timeout') throw new Error('Claude Code did not answer in time');
      const listed = (init.models ?? []) as { value: string; displayName: string; description?: string; resolvedModel?: string; supportedEffortLevels?: string[]; supportsFastMode?: boolean; supportsAdaptiveThinking?: boolean }[];
      this.adaptive = new Map(listed.filter((m) => typeof m.supportsAdaptiveThinking === 'boolean').map((m) => [m.value, !!m.supportsAdaptiveThinking]));
      this.models = listed.map((m): ModelInfo => {
        const known = m.resolvedModel ? enrichModel({ id: m.resolvedModel }) : undefined;
        // `displayName` is the alias ("Opus"); the description usually leads with the versioned
        // name ("Opus 5.5 · Best for…"), which is what the model picker should show.
        const versioned = m.description?.includes(' · ') ? m.description.split(' · ')[0].trim() : undefined;
        return {
          id: m.value,
          name: m.value === CLI_DEFAULT_MODEL ? (versioned ? `Default (${versioned})` : m.displayName) : (versioned ?? m.displayName),
          description: m.description,
          family: 'claude',
          profile: 'claude',
          efforts: m.supportedEffortLevels ?? [],
          defaultEffort: known?.defaultEffort && m.supportedEffortLevels?.includes(known.defaultEffort) ? known.defaultEffort : undefined,
          contextWindow: known?.contextWindow,
          maxOutput: known?.maxOutput,
          fast: !!m.supportsFastMode,
          vision: true,
          price: known?.price,
        };
      });
      this.modelsAt = Date.now();
      // The same answer carries the account, which covers CLIs without `auth status`.
      const acc = init.account as { email?: string; organization?: string; subscriptionType?: string; apiProvider?: string } | undefined;
      if (this.st.login?.state === 'unknown' && acc && (acc.email || acc.subscriptionType)) {
        this.applyAuth({ loggedIn: true, email: acc.email, orgName: acc.organization, subscriptionType: acc.subscriptionType, apiProvider: acc.apiProvider });
      }
    } finally {
      input.end();
      try {
        q.close();
      } catch {
        /* already gone */
      }
    }
  }

  async refresh(): Promise<EngineStatus> {
    const sdkDir = sdkPackageDir();
    const found = this.detect ? this.locate() : { source: 'none' as const, error: undefined };
    const installed = this.detect ? !!sdkDir && !!this.exePath : true;
    const before = this.st.login?.state;
    this.st = { id: 'claude-code', label: 'Claude Code', installed, login: this.st.login ?? { state: 'unknown' }, rateLimits: this.st.rateLimits };
    if (!installed) {
      this.st.installHint = INSTALL_HINT;
      this.st.login = { state: 'unknown' };
      if (found.error) this.st.error = found.error;
      else if (sdkDir && !this.exePath) this.st.error = 'The Claude Code binary for this platform is missing from the SDK package.';
      return this.status();
    }
    if (this.detect) {
      this.st.path = this.cli?.resolved;
      if (found.source === 'bundled') this.st.version = sdkPackageInfo().claudeCodeVersion;
      else if (this.cli) {
        const v = await runCli(this.cli, ['--version'], { timeoutMs: 20_000, env: claudeEnv(this.settings) as NodeJS.ProcessEnv });
        this.st.version = v.out.match(/\d+\.\d+\.\d+/)?.[0];
      }
      if (this.st.login?.state !== 'pending') {
        try {
          this.applyAuth(await this.authStatus());
        } catch (e) {
          this.st.login = { state: 'error', error: errMessage(e) };
        }
      }
    }
    const signedInNow = this.st.login?.state === 'signed_in' && before !== 'signed_in';
    if (!this.models.length || signedInNow || Date.now() - this.modelsAt > MODEL_PROBE_INTERVAL) {
      try {
        await this.probeModels();
      } catch (e) {
        // Keep whatever list we had; the provider still offers the CLI's default model.
        if (!this.models.length) this.st.error = `Could not read the model list from Claude Code: ${oneLine(errMessage(e), 200)}`;
      }
    }
    this.runtime.registry.ensureBuiltin('claude-code', this.models);
    return this.status();
  }

  /** Open the official sign-in in a console window; Claude Code completes it and stores its own credentials. */
  async login(method?: string): Promise<EngineStatus> {
    if (!this.cli && this.detect) this.locate();
    if (!this.cli) throw new HttpError(400, `Claude Code is not installed. ${INSTALL_HINT}`);
    const args = ['auth', 'login'];
    if (method === 'console') args.push('--console');
    else if (method === 'sso') args.push('--sso');
    else args.push('--claudeai');
    // Signing in again (another account, or the same one) must not count as done straight away.
    const before = loginSignature(await this.authStatus().catch(() => undefined));
    const ok = openTerminal(this.cli, args, { env: claudeEnv(this.settings) as NodeJS.ProcessEnv, title: 'Claude Code sign-in', cwd: dataDir('runtime') });
    if (!ok) throw new HttpError(500, 'Could not open a terminal window. Run `claude auth login` yourself, then refresh.');
    this.st.login = { state: 'pending', method: method === 'console' ? 'console' : method === 'sso' ? 'sso' : 'claude.ai' };
    this.stopPolling();
    const deadline = Date.now() + 10 * 60_000;
    let busy = false;
    this.poll = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        try {
          if (Date.now() > deadline) {
            this.stopPolling();
            this.applyAuth(await this.authStatus().catch(() => undefined));
            this.notify();
            return;
          }
          const a = await this.authStatus().catch(() => undefined);
          if (!a?.loggedIn || loginSignature(a) === before || this.st.login?.state !== 'pending') return;
          this.stopPolling();
          this.applyAuth(a);
          // A new account can mean a different model catalogue.
          await this.probeModels().catch(() => {});
          this.runtime.registry.ensureBuiltin('claude-code', this.models);
          this.notify();
        } finally {
          busy = false;
        }
      })();
    }, 3000);
    this.poll.unref?.();
    return this.status();
  }

  private stopPolling(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = undefined;
  }

  async cancelLogin(): Promise<EngineStatus> {
    this.stopPolling();
    this.st.login = { state: 'unknown' };
    this.applyAuth(await this.authStatus().catch(() => undefined));
    return this.status();
  }

  async logout(): Promise<EngineStatus> {
    if (!this.cli) throw new HttpError(400, 'Claude Code is not installed.');
    this.stopPolling();
    const r = await runCli(this.cli, ['auth', 'logout'], { env: claudeEnv(this.settings) as NodeJS.ProcessEnv, timeoutMs: 30_000, cwd: dataDir('runtime') });
    this.applyAuth(await this.authStatus().catch(() => undefined));
    if (this.st.login?.state === 'signed_in') throw new HttpError(500, `Claude Code did not sign out: ${oneLine(r.err || r.out, 200)}`);
    this.st.rateLimits = undefined;
    this.runtime.usage.setOfficial('claude', []);
    return this.status();
  }

  /** Usage windows of the signed-in account, reported by Claude Code after each request. */
  onRateLimit(info: any): void {
    if (!info || typeof info !== 'object') return;
    // `utilization` is the fraction of the window used (0–1; above 1 when usage ran past the cap);
    // `resetsAt` is in epoch seconds.
    const pct = (u: unknown) => (typeof u === 'number' && Number.isFinite(u) ? Math.max(0, Math.min(100, Math.round(u * 1000) / 10)) : undefined);
    const ms = (t: unknown) => (typeof t === 'number' && t > 0 ? (t < 1e12 ? t * 1000 : t) : undefined);
    const describe = (type: string): { window: string; label?: string; order: number } | undefined => {
      if (type === 'five_hour') return { window: '5h', order: 0 };
      if (type === 'seven_day') return { window: 'wk', order: 1 };
      const m = type.match(/^seven_day_(.+)$/);
      if (m && m[1] !== 'overage_included') return { window: 'wk', label: m[1].replace(/^./, (c) => c.toUpperCase()), order: 2 };
      return undefined;
    };
    const next = new Map<string, RateLimitInfo & { order: number }>();
    for (const w of this.st.rateLimits ?? []) next.set(`${w.window}|${w.label ?? ''}`, { ...w, order: w.window === '5h' ? 0 : w.label ? 2 : 1 });
    const put = (type: string, utilization: unknown, resetsAt: unknown) => {
      const d = describe(type);
      const used = pct(utilization);
      if (!d || used === undefined) return;
      next.set(`${d.window}|${d.label ?? ''}`, { window: d.window, label: d.label, usedPercent: used, resetsAt: ms(resetsAt), order: d.order });
    };
    if (info.unifiedWindows && typeof info.unifiedWindows === 'object') {
      for (const [type, w] of Object.entries(info.unifiedWindows as Record<string, any>)) put(type, w?.utilization, w?.resetsAt);
    } else if (typeof info.rateLimitType === 'string') put(info.rateLimitType, info.utilization, info.resetsAt);
    if (!next.size) return;
    const windows = [...next.values()].sort((a, b) => a.order - b.order).map(({ order: _order, ...w }) => w);
    this.st.rateLimits = windows;
    this.runtime.usage.setOfficial('claude', windows);
    this.notify();
  }

  dispose(): void {
    this.stopPolling();
  }

  /** Set by the runtime: ends the engine's processes when the user switches Claude Code off. */
  onStop?: () => void;

  async stop(): Promise<void> {
    this.stopPolling();
    this.onStop?.();
  }
}

export interface ClaudeRuntime {
  engine: ClaudeEngine;
  controller: ClaudeController;
}

/** Build the engine and its controller (exported so tests can inject a fake SDK). */
export function createClaudeRuntime(deps: { runtime: Runtime; manager: EngineManager }, opts: ClaudeEngineOptions = {}): ClaudeRuntime {
  const controller = new ClaudeController(deps.runtime, deps.manager, opts);
  const engine = new ClaudeEngine(deps.runtime, controller, opts);
  controller.onStop = () => engine.closeAll();
  return { engine, controller };
}

export async function register(deps: { runtime: Runtime; manager: EngineManager }): Promise<void> {
  const { engine, controller } = createClaudeRuntime(deps);
  deps.runtime.registerEngine(engine);
  deps.manager.register(controller);
}

