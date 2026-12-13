import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AcpAgentConfig, AssistantItem, EngineStatus, FileDiff, ModelInfo, PermissionMode, Provider, ReasoningItem, Settings, TodoItem, ToolItem, ToolKind } from '../../../shared/types.ts';
import { appVersion, dataDir } from '../../paths.ts';
import { PRESETS } from '../../providers/presets.ts';
import { CLI_DEFAULT_MODEL } from '../../providers/registry.ts';
import type { Runtime } from '../../runtime.ts';
import { HttpError, abortError, errMessage, expandHome, fromShellPath, isInside, isWindows, normPath, oneLine, toPosix } from '../../util.ts';
import type { EngineController, EngineManager } from '../manager.ts';
import { makeDiff } from '../native/tools/core.ts';
import { killTree } from '../native/tools/shell.ts';
import { RpcError, RpcPeer, childEnv, openTerminal as openTerminalWindow, resolveCli, runCli, spawnCli } from '../proc.ts';
import type { ResolvedCli } from '../proc.ts';
import type { Engine, TurnContext, TurnOutcome } from '../types.ts';
import { handoffText, unseenItems, withHandoff } from '../handoff.ts';
import {
  approvalKind,
  approvalOptions,
  argumentsFromText,
  blockText,
  callPaths,
  commandOutput,
  catalogKey,
  chooseOption,
  clipInput,
  clipText,
  exitCodeOf,
  findOption,
  flattenOptions,
  inputEdit,
  isAllow,
  isPlanMode,
  modelCatalog,
  pickMode,
  planTodos,
  rawOutputText,
  rowTitle,
  usageFromMeta,
  summarizeContent,
  toolKind,
  toolStatus,
} from './mapping.ts';
import { ACP_AUTH_REQUIRED, ACP_METHOD_NOT_FOUND, ACP_NOT_FOUND, ACP_PROTOCOL_VERSION } from './protocol.ts';
import type {
  AcpAuthMethod,
  AcpAvailableCommand,
  AcpConfigOption,
  AcpContentBlock,
  AcpInitializeResponse,
  AcpLegacyModels,
  AcpModeState,
  AcpPermissionOutcome,
  AcpPermissionRequest,
  AcpPromptResponse,
  AcpSessionResponse,
  AcpSessionUpdate,
  AcpToolCall,
} from './protocol.ts';
import { TerminalManager } from './terminals.ts';
import type { CreateTerminalParams } from './terminals.ts';
import { decodeAcpText, encodeAcpText } from './text.ts';
import type { AcpText } from './text.ts';

// Agent Client Protocol engine: one agent process per provider (ACP multiplexes sessions),
// one ACP session per thread. The agent keeps its own conversation and its own account login;
// we stream its session updates into transcript items and serve the client half of the protocol
// (permission prompts, file access inside the workspace, terminals).

export type KnownAgent = 'gemini' | 'kimi' | 'opencode' | 'qwen';

interface AgentInfo {
  label: string;
  installHint: string;
  fallback: { command: string; args: string[] };
}

export const KNOWN_AGENTS: Record<KnownAgent, AgentInfo> = {
  gemini: { label: 'Gemini CLI', installHint: 'npm i -g @google/gemini-cli', fallback: { command: 'gemini', args: ['--acp'] } },
  // The Python `kimi-cli` package (uv / pip) is no longer maintained: 1.52 only prints a pointer to Kimi Code and exits.
  kimi: { label: 'Kimi Code CLI', installHint: 'npm i -g @moonshot-ai/kimi-code', fallback: { command: 'kimi', args: ['acp'] } },
  opencode: { label: 'opencode', installHint: 'npm i -g opencode-ai', fallback: { command: 'opencode', args: ['acp'] } },
  qwen: { label: 'Qwen Code', installHint: 'npm i -g @qwen-code/qwen-code', fallback: { command: 'qwen', args: ['--acp'] } },
};

const isKnown = (a: string | undefined): a is KnownAgent => !!a && Object.prototype.hasOwnProperty.call(KNOWN_AGENTS, a);

/** The launch configuration a known agent gets when no provider overrides it. */
function defaultConfig(agent: KnownAgent): AcpAgentConfig {
  const preset = PRESETS.find((p) => p.type === 'acp' && p.acp?.agent === agent)?.acp;
  const fb = KNOWN_AGENTS[agent].fallback;
  return { agent, command: preset?.command || fb.command, args: preset?.args ?? fb.args, env: preset?.env };
}

/** Agents that take an API key from their environment, and the variables they read. */
const KEY_ENV: Partial<Record<KnownAgent, { key: string; baseUrl: string; model: string }>> = {
  gemini: { key: 'GEMINI_API_KEY', baseUrl: 'GOOGLE_GEMINI_BASE_URL', model: 'GEMINI_MODEL' },
  qwen: { key: 'OPENAI_API_KEY', baseUrl: 'OPENAI_BASE_URL', model: 'OPENAI_MODEL' },
};

/**
 * How to start a provider's agent. A provider that carries an API key hands it to the agent the
 * way the agent's own documentation says (with its endpoint and default model), so a third-party
 * endpoint is set up in the provider form like any other. Variables written by hand win.
 */
export function launchConfig(p: Pick<Provider, 'acp' | 'apiKey' | 'baseUrl' | 'defaultModel'>): AcpAgentConfig {
  const cfg = p.acp!;
  const vars = isKnown(cfg.agent) ? KEY_ENV[cfg.agent] : undefined;
  if (!vars || !p.apiKey) return cfg;
  const env: Record<string, string> = { [vars.key]: p.apiKey };
  if (p.baseUrl) env[vars.baseUrl] = p.baseUrl;
  if (p.defaultModel && p.defaultModel !== CLI_DEFAULT_MODEL) env[vars.model] = p.defaultModel;
  return { ...cfg, env: { ...env, ...(cfg.env ?? {}) } };
}

function agentLabel(provider: Pick<Provider, 'name' | 'acp'>): string {
  const a = provider.acp?.agent;
  return isKnown(a) ? KNOWN_AGENTS[a].label : provider.name || 'The ACP agent';
}

export interface AcpEngineOptions {
  /** How long a cancelled prompt may take to wind down before the agent process is killed. */
  cancelGraceMs?: number;
  initTimeoutMs?: number;
  sessionTimeoutMs?: number;
  /** Replaceable for tests: opens the console window for terminal-type sign-in methods. */
  openTerminal?: typeof openTerminalWindow;
  /** Run `--version` during refresh (tests may turn it off). */
  detectVersion?: boolean;
  /**
   * An agent that holds conversations but has not been used for this long is stopped; the next
   * message starts it again and it reopens its session. 0 = never.
   */
  idleMs?: number;
  /** The same for an agent that holds no conversation (started only to look at its account or models). */
  spareIdleMs?: number;
}

// ───────────────────────────── per-process / per-session state ─────────────────────────────

interface Target {
  /** Process pool key: the provider id, or `preset:<agent>` when signing in before a provider exists. */
  key: string;
  cfg: AcpAgentConfig;
  label: string;
  provider?: Provider;
}

interface AgentProcess {
  key: string;
  fingerprint: string;
  label: string;
  agent: AcpAgentConfig['agent'];
  providerId?: string;
  peer: RpcPeer;
  init: AcpInitializeResponse;
  startedAt: number;
  /** The last time something was asked of it (a turn, a session, a look at its account). */
  lastUsed: number;
  exited: boolean;
  /** Stopped on purpose (cancellation, restart, shutdown): no crash warning. */
  killed?: boolean;
  /** Conversations getting it ready (opening a session, signing in, setting the model): in use. */
  preparing: number;
  /** Only an in-process authenticate RPC needs this client to stay alive. */
  authenticating?: Promise<unknown>;
  sessions: Map<string, AcpSession>;
  /** Updates for sessions we have not registered yet (sent before the `session/new` answer). */
  early: Map<string, AcpSessionUpdate[]>;
  stderr: string[];
}

interface ToolEntry {
  item: ToolItem;
  started: number;
  contentText: string;
  rawOutput?: unknown;
  terminalIds: string[];
  termText: Map<string, string>;
  diffsCounted: boolean;
  declined: boolean;
  /** What the agent called this step; the row shows something more uniform (see `rowTitle`). */
  agentTitle?: string;
  rawInput?: unknown;
  /** Files this call names, absolute. */
  paths: string[];
  /** Those files as they were before the tool ran (null: absent, undefined: not readable as text). */
  before: Map<string, string | null | undefined>;
  /** The agent described the change itself. */
  agentDiffs: boolean;
  /** Changes written through `fs/write_text_file` while this call ran. */
  wrote: FileDiff[];
  /** A terminal's new output waits for this before the row's output is rebuilt (see `follow`). */
  outputTimer?: NodeJS.Timeout;
}

interface TurnState {
  ctx: TurnContext;
  text?: AssistantItem;
  textBuf: string;
  textMsgId?: string | null;
  reasoning?: ReasoningItem;
  reasoningBuf: string;
  reasoningStart: number;
  tools: Map<string, ToolEntry>;
  todo?: TodoItem;
  /** Lines of files written through `fs/write_text_file`, already counted (path → number of writes). */
  counted: Map<string, number>;
  followers: Map<string, { stop(): void }>;
  cancelled: boolean;
  killTimer?: NodeJS.Timeout;
  abandon?: () => void;
  /** The agent reported its context use during this turn. */
  sawUsage: boolean;
  /** Token counts already came with the updates; the answer's total must not be added again. */
  tokensCounted?: boolean;
  onUsage?: () => void;
}

interface AcpSession {
  id: string;
  threadId: string;
  providerId: string;
  proc: AgentProcess;
  cwd: string;
  /** Fingerprint only: the server configurations include credentials. */
  mcpKey?: string;
  modes?: AcpModeState;
  configOptions?: AcpConfigOption[];
  legacyModels?: AcpLegacyModels;
  initialModel?: string;
  initialEffort?: string;
  /** Modes the agent would not switch to (Gemini CLI: privileged modes in a folder it does not trust). */
  refusedModes?: Set<string>;
  commands: AcpAvailableCommand[];
  title?: string;
  /** Last cumulative cost the agent reported (usage_update.cost is a session total). */
  cost: number;
  /** True while `session/load` replays history; those updates are not added again. */
  replaying: boolean;
  queue: Promise<unknown>;
  turn?: TurnState;
}

const MUTATING: ToolKind[] = ['edit', 'write', 'patch', 'delete', 'shell'];

function isAuthError(ap: AgentProcess | undefined, e: unknown): boolean {
  return e instanceof RpcError && e.code === ACP_AUTH_REQUIRED && !!ap?.init.authMethods?.length;
}

function isMethodMissing(e: unknown): boolean {
  return e instanceof RpcError && e.code === ACP_METHOD_NOT_FOUND;
}

/** Reject when the signal fires; the underlying request keeps running. */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

function apiKeyMethod(m: AcpAuthMethod): boolean {
  const meta = (m as { _meta?: Record<string, unknown> })._meta;
  return !!meta && typeof meta === 'object' && 'api-key' in meta;
}

const metaOf = (m: AcpAuthMethod) => (m as { _meta?: Record<string, unknown> })._meta;

/**
 * The `authenticate` request that signs an agent in with a provider's API key:
 *  - a custom endpoint goes through the agent's gateway method when it has one (Gemini CLI);
 *  - otherwise the key travels in `_meta` to the method that accepts one;
 *  - agents that read the key from their environment (Qwen Code) only need the method selected,
 *    the launch environment already carries the key (see `launchConfig`).
 */
export function keyAuth(methods: AcpAuthMethod[], provider: Pick<Provider, 'apiKey' | 'baseUrl'>, agent?: string): { method: AcpAuthMethod; params: Record<string, unknown> } | undefined {
  const key = provider.apiKey;
  if (!key) return undefined;
  const gateway = provider.baseUrl ? methods.find((m) => !!metaOf(m) && 'gateway' in metaOf(m)!) : undefined;
  if (gateway) return { method: gateway, params: { methodId: gateway.id, _meta: { 'api-key': key, gateway: { baseUrl: provider.baseUrl } } } };
  const keyed = methods.find(apiKeyMethod);
  if (keyed) return { method: keyed, params: { methodId: keyed.id, _meta: { 'api-key': key } } };
  const vars = isKnown(agent) ? KEY_ENV[agent] : undefined;
  const fromEnv = vars ? methods.find((m) => m.type === 'env_var' || (m.description ?? '').includes(vars.key)) : undefined;
  if (fromEnv) return { method: fromEnv, params: { methodId: fromEnv.id } };
  return undefined;
}

function methodNames(methods: AcpAuthMethod[]): string | undefined {
  return methods.length ? methods.map((m) => m.name || m.id).join(' · ') : undefined;
}

/** Resolve a path an agent sent; agents must send absolute paths but some send workspace-relative ones. */
function resolveAgentPath(cwd: string, p: unknown): string {
  if (typeof p !== 'string' || !p.trim()) throw new RpcError(-32602, 'A file path is required');
  let s = expandHome(p.trim());
  if (s.startsWith('file://')) {
    // Decoded: `%20`, and every character of a non-ASCII folder name, stand for themselves.
    try {
      s = fileURLToPath(s);
    } catch {
      throw new RpcError(-32602, `Invalid file URI: ${s}`);
    }
  }
  // Agents run their commands in our terminal: a path copied from Git Bash names the same file here.
  s = fromShellPath(s);
  if (s.includes('\0')) throw new RpcError(-32602, 'Invalid path');
  return path.resolve(cwd, s);
}

/**
 * Where a path really leads, with every link and junction in it followed. For a file that does
 * not exist yet: its nearest existing folder's real place, and a dangling link's target (writing
 * through the link would create that).
 */
export function realPath(p: string): string {
  let cur = path.resolve(p);
  const rest: string[] = [];
  for (let hops = 0; hops < 64; hops++) {
    try {
      return path.join(fs.realpathSync.native(cur), ...[...rest].reverse());
    } catch {
      /* missing, or a link to something missing */
    }
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        cur = path.resolve(path.dirname(cur), fs.readlinkSync(cur));
        continue;
      }
    } catch {
      /* not there at all */
    }
    const up = path.dirname(cur);
    if (up === cur) break;
    rest.push(path.basename(cur));
    cur = up;
  }
  return path.resolve(p);
}

async function readAgentText(file: string, limit = 50 * 1024 * 1024): Promise<AcpText> {
  const st = await fsp.stat(file);
  if (st.isDirectory()) throw new RpcError(-32602, `Is a directory: ${file}`);
  if (!st.isFile()) throw new RpcError(-32602, `Not a regular file: ${file}`);
  if (st.size > limit) throw new RpcError(-32603, `File is too large to read as text: ${file}`);
  return decodeAcpText(await fsp.readFile(file));
}

/** A text file's content for diffing: null when it does not exist, undefined when it is no small text file. */
async function readSmallText(file: string): Promise<string | null | undefined> {
  try {
    return (await readAgentText(file, 1024 * 1024)).text;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : undefined;
  }
}

/**
 * Agents that are not offered `fs/read_text_file`. Gemini CLI (0.70) cannot tell "no such file"
 * from a failed read when the answer comes from the client (the error reaches its write tool as
 * a plain object without a code), and then refuses to create any new file. It reads from disk
 * itself instead; its writes still come through us, where they are checked and counted.
 */
const READS_FROM_DISK: AcpAgentConfig['agent'][] = ['gemini'];

const samePath = (a: string, b: string) => (isWindows ? a.toLowerCase() === b.toLowerCase() : a === b);
const FILE_KINDS: ToolKind[] = ['edit', 'write', 'delete'];
/** How much of a terminal's output a tool row keeps (it shows at most this much, see `clipText`). */
const TERM_KEEP = 200_000;
const OUTPUT_EVERY_MS = 50;

// ───────────────────────────── engine ─────────────────────────────

export class AcpEngine implements Engine {
  readonly id = 'acp' as const;
  private readonly runtime: Runtime;
  private readonly opts: Required<Omit<AcpEngineOptions, 'openTerminal' | 'detectVersion'>>;
  private idleTimer?: NodeJS.Timeout;
  readonly openTerminal: typeof openTerminalWindow;
  private procs = new Map<string, AgentProcess>();
  /** Every child not yet exited, including ones already replaced or being killed. */
  private alive = new Set<AgentProcess>();
  private starting = new Map<string, Promise<AgentProcess>>();
  private byThread = new Map<string, AcpSession>();
  private published = new Map<string, string>();
  private terminals = new TerminalManager();
  private controllers = new Map<KnownAgent, AcpController>();
  private closed = false;

  constructor(runtime: Runtime, opts: AcpEngineOptions = {}) {
    this.runtime = runtime;
    this.opts = {
      cancelGraceMs: opts.cancelGraceMs ?? 5000,
      initTimeoutMs: opts.initTimeoutMs ?? 90_000,
      sessionTimeoutMs: opts.sessionTimeoutMs ?? 180_000,
      idleMs: opts.idleMs ?? 10 * 60_000,
      spareIdleMs: opts.spareIdleMs ?? 45_000,
    };
    this.openTerminal = opts.openTerminal ?? openTerminalWindow;
  }

  attach(c: AcpController): void {
    this.controllers.set(c.id, c);
  }

  private controllerFor(agent: string | undefined): AcpController | undefined {
    return isKnown(agent) ? this.controllers.get(agent) : undefined;
  }

  private get settings(): Settings {
    return this.runtime.store.settings;
  }

  /** What a controller drives: the first configured provider for that agent, else the preset command. */
  targetFor(agent: KnownAgent): Target {
    const candidates = this.runtime.registry.list().filter((p) => p.type === 'acp' && p.acp?.agent === agent && p.acp.command);
    const provider = candidates.find((p) => p.enabled) ?? candidates[0];
    if (provider) return { key: provider.id, cfg: launchConfig(provider), label: KNOWN_AGENTS[agent].label, provider };
    return { key: `preset:${agent}`, cfg: defaultConfig(agent), label: KNOWN_AGENTS[agent].label };
  }

  /** A running agent for a target, if any. */
  running(key: string): AgentProcess | undefined {
    const ap = this.procs.get(key);
    return ap && !ap.exited ? ap : undefined;
  }

  private busy(ap: AgentProcess): boolean {
    if (ap.preparing > 0) return true;
    for (const s of ap.sessions.values()) if (s.turn) return true;
    return false;
  }

  /** Mark the agent in use while `fn` gets a conversation ready, so it is not stopped as idle meanwhile. */
  private async whilePreparing<T>(ap: AgentProcess, fn: () => Promise<T>): Promise<T> {
    ap.preparing++;
    try {
      return await fn();
    } finally {
      ap.preparing--;
      ap.lastUsed = Date.now();
    }
  }

  // ───────────── idle agents ─────────────
  //
  // Each of these programs is a few hundred megabytes of somebody else's runtime. One that is
  // not being used is stopped: after a while when it holds conversations (the next message
  // starts it again and it reopens its session), almost at once when it was only started to
  // look at an account or a model list.

  private touch(ap: AgentProcess): void {
    ap.lastUsed = Date.now();
    this.watchIdle();
  }

  private watchIdle(): void {
    if (this.idleTimer || this.closed) return;
    const every = Math.min(...[this.opts.idleMs, this.opts.spareIdleMs].filter((n) => n > 0), 15_000);
    if (!Number.isFinite(every)) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      this.stopIdle();
      if (this.alive.size || [...this.controllers.values()].some((c) => c.terminalLoginPending)) this.watchIdle();
    }, Math.max(20, Math.min(every, 15_000)));
    this.idleTimer.unref?.();
  }

  /** Stop the agents that have been idle long enough. Returns how many were stopped. */
  stopIdle(now = Date.now()): number {
    for (const c of this.controllers.values()) c.expireTerminalLogin(now);
    let stopped = 0;
    for (const ap of [...this.alive]) {
      if (ap.exited || ap.killed || this.procs.get(ap.key) !== ap) continue;
      // Terminal sign-in runs in a separate window, not in this process.
      if (this.busy(ap) || this.terminals.running(ap.sessions.keys()) || ap.authenticating) {
        ap.lastUsed = now;
        continue;
      }
      const holds = ap.sessions.size > 0;
      // An agent that cannot reopen a session would lose its memory of the conversation: left running.
      if (holds && !ap.init.agentCapabilities?.loadSession) continue;
      const limit = holds ? this.opts.idleMs : this.opts.spareIdleMs;
      if (limit > 0 && now - ap.lastUsed >= limit) {
        this.kill(ap);
        stopped++;
      }
    }
    return stopped;
  }

  // ───────────── process lifecycle ─────────────

  async process(target: Target): Promise<AgentProcess> {
    if (this.closed) throw new Error('The server is shutting down');
    const fingerprint = JSON.stringify([target.cfg.command, target.cfg.args ?? [], target.cfg.env ?? {}]);
    const cur = this.procs.get(target.key);
    if (cur && !cur.exited) {
      if (cur.fingerprint === fingerprint || this.busy(cur)) {
        this.touch(cur);
        return cur;
      }
      // The provider's launch settings changed: start over with the new command.
      this.kill(cur);
    }
    const pending = this.starting.get(target.key);
    if (pending) return pending;
    const p = this.spawn(target, fingerprint).finally(() => this.starting.delete(target.key));
    this.starting.set(target.key, p);
    return p;
  }

  private async spawn(target: Target, fingerprint: string): Promise<AgentProcess> {
    const { cfg, label } = target;
    const cli = resolveCli(expandHome(cfg.command));
    if (!cli) {
      const hint = isKnown(cfg.agent) ? ` Install it with \`${KNOWN_AGENTS[cfg.agent].installHint}\`, or set the command in the provider settings.` : ' Check the command in the provider settings.';
      throw new Error(`${label} is not installed: \`${cfg.command}\` was not found.${hint}`);
    }
    const cwd = dataDir('runtime');
    fs.mkdirSync(cwd, { recursive: true });
    // Own process group on POSIX so the agent's helpers can be stopped with it.
    const child = spawnCli(cli, cfg.args ?? [], { cwd, env: childEnv(this.settings, cfg.env ?? {}), detached: !isWindows });
    const ap: AgentProcess = {
      key: target.key,
      fingerprint,
      label,
      agent: cfg.agent,
      providerId: target.provider?.id,
      peer: undefined as unknown as RpcPeer,
      init: { protocolVersion: ACP_PROTOCOL_VERSION },
      startedAt: Date.now(),
      lastUsed: Date.now(),
      exited: false,
      preparing: 0,
      sessions: new Map(),
      early: new Map(),
      stderr: [],
    };
    this.alive.add(ap);
    this.watchIdle();
    ap.peer =new RpcPeer(child, {
      name: label,
      jsonrpc: true,
      onNotification: (method, params) => this.onNotification(ap, method, params),
      onRequest: (method, params) => this.onRequest(ap, method, params),
      onExit: (code, tail) => this.onExit(ap, code, tail),
      onStderr: (line) => {
        ap.stderr.push(line);
        if (ap.stderr.length > 40) ap.stderr.shift();
      },
    });
    let init: AcpInitializeResponse;
    try {
      init = await ap.peer.request<AcpInitializeResponse>(
        'initialize',
        {
          protocolVersion: ACP_PROTOCOL_VERSION,
          clientInfo: { name: 'super-codex', title: 'Super Codex', version: appVersion() },
          clientCapabilities: { fs: { readTextFile: !READS_FROM_DISK.includes(cfg.agent), writeTextFile: true }, terminal: true, auth: { terminal: true } },
        },
        this.opts.initTimeoutMs,
      );
    } catch (e) {
      this.kill(ap);
      const tail = ap.stderr.slice(-3).join(' | ');
      throw new Error(`${label} did not start in ACP mode (\`${[cfg.command, ...(cfg.args ?? [])].join(' ')}\`): ${errMessage(e)}${tail && !errMessage(e).includes(tail) ? ` — ${oneLine(tail, 300)}` : ''}`);
    }
    if (!init || typeof init !== 'object') init = { protocolVersion: ACP_PROTOCOL_VERSION };
    if (typeof init.protocolVersion === 'number' && init.protocolVersion !== ACP_PROTOCOL_VERSION) {
      this.kill(ap);
      throw new Error(`${label} speaks ACP version ${init.protocolVersion}; Super Codex supports version ${ACP_PROTOCOL_VERSION}.`);
    }
    ap.init = init;
    // The idle clock starts now: starting up can take a good part of the spare agent's allowance.
    ap.lastUsed = Date.now();
    this.procs.set(target.key, ap);
    this.controllerFor(cfg.agent)?.noteInit(init);
    return ap;
  }

  private kill(ap: AgentProcess): void {
    ap.killed = true;
    if (this.procs.get(ap.key) === ap) this.procs.delete(ap.key);
    try {
      ap.peer.proc.stdin?.end();
    } catch {
      /* already closed */
    }
    killTree(ap.peer.proc);
  }

  private onExit(ap: AgentProcess, code: number | null, tail: string): void {
    ap.exited = true;
    this.alive.delete(ap);
    if (this.procs.get(ap.key) === ap) this.procs.delete(ap.key);
    for (const s of ap.sessions.values()) {
      this.terminals.releaseSession(s.id);
      // A turn still waiting for the prompt answer has already been rejected by the RPC layer.
      s.turn?.abandon?.();
    }
    if (!this.closed && !ap.killed && code !== 0 && code !== null) console.warn(`[acp] ${ap.label} exited with code ${code}${tail.trim() ? `: ${oneLine(tail.trim().split('\n').slice(-2).join(' | '), 300)}` : ''}`);
  }

  // ───────────── sessions ─────────────

  private registerSession(ap: AgentProcess, id: string, ctx: TurnContext, res: AcpSessionResponse | undefined, replaying: boolean): AcpSession {
    const s: AcpSession = {
      id,
      threadId: ctx.thread.id,
      providerId: ctx.resolved.provider.id,
      proc: ap,
      cwd: ctx.cwd,
      commands: [],
      cost: 0,
      replaying,
      queue: Promise.resolve(),
    };
    ap.sessions.set(id, s);
    this.byThread.set(ctx.thread.id, s);
    if (res) this.applySessionResponse(s, res);
    const early = ap.early.get(id);
    if (early) {
      ap.early.delete(id);
      for (const u of early) this.enqueue(s, () => this.handleUpdate(s, u, true));
    }
    return s;
  }

  private applySessionResponse(s: AcpSession, res: AcpSessionResponse): void {
    if (res.modes && Array.isArray(res.modes.availableModes)) s.modes = { currentModeId: res.modes.currentModeId, availableModes: res.modes.availableModes };
    if (Array.isArray(res.configOptions)) s.configOptions = res.configOptions;
    if (res.models && typeof res.models === 'object') s.legacyModels = res.models;
    const cat = modelCatalog(s.configOptions, s.legacyModels);
    s.initialModel ??= cat.currentModel;
    s.initialEffort ??= cat.currentEffort;
    this.publishModels(s);
  }

  private forget(s: AcpSession): void {
    s.proc.sessions.delete(s.id);
    if (this.byThread.get(s.threadId) === s) this.byThread.delete(s.threadId);
    this.terminals.releaseSession(s.id);
  }

  /**
   * MCP servers configured in Super Codex, in the Agent Client Protocol's shape. Remote
   * servers are only offered to agents that declare the transport; servers imported from
   * this agent's own configuration are left out (it loads those itself).
   */
  private mcpServers(ap: AgentProcess): unknown[] {
    const caps = ap.init.agentCapabilities?.mcpCapabilities;
    const own: Record<string, string> = { gemini: 'gemini-cli', qwen: 'qwen-code', kimi: 'kimi-code', opencode: 'opencode', copilot: 'copilot-cli' };
    const pairs = (m: Record<string, string> | undefined) => Object.entries(m ?? {}).map(([name, value]) => ({ name, value }));
    const out: unknown[] = [];
    for (const sv of this.runtime.mcp?.exportConfigs(own[ap.agent]) ?? []) {
      // ACP passes the server itself, with no way to restrict its individual tools.
      if (sv.disabledTools?.length) continue;
      if (sv.type === 'stdio') out.push({ name: sv.name, command: sv.command, args: sv.args ?? [], env: pairs(sv.env) });
      else if ((sv.type === 'http' && caps?.http) || (sv.type === 'sse' && caps?.sse)) out.push({ type: sv.type, name: sv.name, url: sv.url, headers: pairs(sv.headers) });
    }
    return out;
  }

  private async newSession(ap: AgentProcess, ctx: TurnContext, mcpServers: unknown[]): Promise<AcpSession> {
    const res = await untilAborted(ap.peer.request<AcpSessionResponse>('session/new', { cwd: ctx.cwd, mcpServers }, this.opts.sessionTimeoutMs), ctx.signal);
    if (!res || typeof res.sessionId !== 'string') throw new Error(`${ap.label} did not return a session id`);
    return this.registerSession(ap, res.sessionId, ctx, res, false);
  }

  private async loadSession(ap: AgentProcess, ctx: TurnContext, sessionId: string, mcpServers: unknown[]): Promise<AcpSession> {
    // Registered first so the history the agent replays is recognised and dropped.
    const s = this.registerSession(ap, sessionId, ctx, undefined, true);
    try {
      const res = await untilAborted(ap.peer.request<AcpSessionResponse>('session/load', { sessionId, cwd: ctx.cwd, mcpServers }, this.opts.sessionTimeoutMs), ctx.signal);
      if (res && typeof res === 'object') this.applySessionResponse(s, res);
      else this.publishModels(s);
      const st = ctx.thread.engineState as { acpCost?: number } | undefined;
      if (typeof st?.acpCost === 'number') s.cost = st.acpCost;
      return s;
    } catch (e) {
      this.forget(s);
      throw e;
    } finally {
      s.replaying = false;
    }
  }

  /** Find or create the agent session for a thread, resuming it after a restart when the agent can. */
  private async session(ctx: TurnContext, ap: AgentProcess, label: string): Promise<AcpSession> {
    const mcpServers = this.mcpServers(ap);
    const mcpKey = createHash('sha256').update(JSON.stringify(mcpServers)).digest('hex');
    const existing = this.byThread.get(ctx.thread.id);
    if (existing && existing.proc === ap && !ap.exited && ap.sessions.get(existing.id) === existing) {
      if (existing.mcpKey === mcpKey) return existing;
      // The agent only receives the tool configuration on new/load. Close first
      // so a late session/close cannot take down the newly loaded session.
      await this.dispose(ctx.thread.id);
    } else if (existing) {
      this.forget(existing);
      // Switched to another provider: free the old agent's session.
      const old = existing.proc;
      if (old !== ap && !old.exited && old.init.agentCapabilities?.sessionCapabilities?.close) void old.peer.request('session/close', { sessionId: existing.id }, 10_000).catch(() => {});
    }
    const provider = ctx.resolved.provider;
    const st = (ctx.thread.engineState ?? {}) as { acpSessionId?: string; acpProviderId?: string };
    let s: AcpSession | undefined;
    let note: string | undefined;
    if (st.acpSessionId && st.acpProviderId === provider.id) {
      if (ap.init.agentCapabilities?.loadSession) {
        try {
          s = await this.loadSession(ap, ctx, st.acpSessionId, mcpServers);
        } catch (e) {
          if (ctx.signal.aborted || isAuthError(ap, e)) throw e;
          note = `${label} could not reopen its previous session (${oneLine(errMessage(e), 200)}). A new session was started; it receives the conversation so far as a text record instead of its own memory of it.`;
        }
      } else note = `${label} cannot reopen earlier sessions after a restart. A new session was started; it receives the conversation so far as a text record instead of its own memory of it.`;
    } else if (ctx.thread.stats.turns > 0) {
      note = `This conversation continues in a new ${label} session, which receives the earlier messages as a text record.`;
    }
    const fresh = !s;
    if (!s) s = await this.newSession(ap, ctx, mcpServers);
    s.mcpKey = mcpKey;
    if (note) await ctx.notice(fresh && !st.acpSessionId ? 'info' : 'warn', note, 'ACP_CONTEXT_RESET');
    // `acpSeen` = the last turn this agent session knows about; '' = none (see handoff.ts).
    ctx.setEngineState(fresh ? { acpSessionId: s.id, acpProviderId: provider.id, acpSeen: '' } : { acpSessionId: s.id, acpProviderId: provider.id });
    return s;
  }

  /** Publish the agent's model list (and thinking levels) as the provider's models. */
  private publishModels(s: AcpSession): void {
    const cat = modelCatalog(s.configOptions, s.legacyModels);
    if (cat.models.length <= 1 && !cat.efforts.length) return;
    const key = catalogKey(cat);
    if (this.published.get(s.providerId) === key) return;
    const p = this.runtime.registry.get(s.providerId);
    if (!p) return;
    this.published.set(s.providerId, key);
    const prev = new Map(p.models.map((m) => [m.id, m]));
    // Agents that route one model through several backends repeat its name; keep the entries apart.
    const names = new Map<string, number>();
    for (const m of cat.models) if (m.name) names.set(m.name, (names.get(m.name) ?? 0) + 1);
    const models: ModelInfo[] = cat.models.map((m) => {
      const out: ModelInfo = m.name && (names.get(m.name) ?? 0) > 1 ? { ...m, name: `${m.name} (${m.id})` } : m;
      return prev.get(m.id)?.hidden ? { ...out, hidden: true } : out;
    });
    for (const m of p.models) if (m.custom && !models.some((x) => x.id === m.id)) models.push(m);
    this.runtime.registry.setModels(p.id, models);
  }

  // ───────────── agent → client traffic ─────────────

  private enqueue<T>(s: AcpSession, fn: () => Promise<T> | T): Promise<T> {
    const next = s.queue.then(fn);
    s.queue = next.catch((e) => console.error(`[acp] ${s.proc.label}: update failed:`, errMessage(e)));
    return next;
  }

  private onNotification(ap: AgentProcess, method: string, params: any): void {
    if (method !== 'session/update' || !params || typeof params !== 'object') return;
    const u = params.update as AcpSessionUpdate | undefined;
    if (!u || typeof u !== 'object' || typeof (u as { sessionUpdate?: unknown }).sessionUpdate !== 'string') return;
    const s = ap.sessions.get(params.sessionId);
    if (!s) {
      // Sessions never registered (a sign-in check's, one given up on) are not held forever:
      // the oldest makes room, so a new session's first updates are not the ones lost.
      if (!ap.early.has(params.sessionId) && ap.early.size >= 20) ap.early.delete(ap.early.keys().next().value!);
      const list = ap.early.get(params.sessionId) ?? [];
      if (list.length < 50) {
        list.push(u);
        ap.early.set(params.sessionId, list);
      }
      return;
    }
    // Decided now, not when the queue gets to it: a replay ends when `session/load` answers.
    const replayed = s.replaying;
    this.enqueue(s, () => this.handleUpdate(s, u, replayed));
  }

  private async onRequest(ap: AgentProcess, method: string, params: any): Promise<unknown> {
    const p = params && typeof params === 'object' ? params : {};
    switch (method) {
      case 'session/request_permission':
        return { outcome: await this.permission(ap, p as AcpPermissionRequest) };
      case 'fs/read_text_file':
        return this.readFile(ap, p);
      case 'fs/write_text_file':
        return this.writeFile(ap, p);
      case 'terminal/create': {
        const s = this.sessionOf(ap, p.sessionId);
        if (this.permissionMode(s) === 'readonly') throw new RpcError(-32603, 'This conversation is read-only; Super Codex refused to start a terminal.');
        if (typeof p.command !== 'string' || !p.command.trim()) throw new RpcError(-32602, 'A command is required');
        const cwd = typeof p.cwd === 'string' && p.cwd ? resolveAgentPath(s.cwd, p.cwd) : s.cwd;
        const terminalId = this.terminals.create({ ...(p as CreateTerminalParams), sessionId: s.id, cwd }, { settings: this.settings, cwd: s.cwd });
        return { terminalId };
      }
      case 'terminal/output': {
        const out = this.terminals.output(String(p.terminalId));
        if (!out) throw new RpcError(ACP_NOT_FOUND, `Unknown terminal: ${p.terminalId}`);
        return out;
      }
      case 'terminal/wait_for_exit': {
        const w = this.terminals.waitForExit(String(p.terminalId));
        if (!w) throw new RpcError(ACP_NOT_FOUND, `Unknown terminal: ${p.terminalId}`);
        return await w;
      }
      case 'terminal/kill':
        if (!this.terminals.kill(String(p.terminalId))) throw new RpcError(ACP_NOT_FOUND, `Unknown terminal: ${p.terminalId}`);
        return {};
      case 'terminal/release': {
        const id = String(p.terminalId);
        for (const s of ap.sessions.values()) {
          const f = s.turn?.followers.get(id);
          if (f) {
            f.stop();
            s.turn!.followers.delete(id);
          }
        }
        this.terminals.release(id);
        return {};
      }
      default:
        throw new RpcError(ACP_METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private sessionOf(ap: AgentProcess, sessionId: unknown): AcpSession {
    const s = typeof sessionId === 'string' ? ap.sessions.get(sessionId) : undefined;
    if (!s) throw new RpcError(ACP_NOT_FOUND, `Unknown session: ${String(sessionId)}`);
    return s;
  }

  private permissionMode(s: AcpSession): PermissionMode {
    const th = this.runtime.store.threads.get(s.threadId) ?? s.turn?.ctx.thread;
    // Plan mode changes nothing. An agent in its own plan mode keeps to it; one that has none (or
    // would not switch to it) is held to read-only here.
    if (th?.planMode && !isPlanMode(s.modes?.currentModeId ?? findOption(s.configOptions, 'mode')?.currentValue)) return 'readonly';
    return th?.permissionMode ?? 'ask';
  }

  /** Is the file inside the workspace, where it really is (a link inside may lead out of it)? */
  private inside(s: AcpSession, file: string, root = s.cwd): boolean {
    return isInside(root, file) && isInside(realPath(root), realPath(file));
  }

  /** May the agent touch this path? Inside the workspace always; elsewhere only with full access. */
  private checkPath(s: AcpSession, file: string, write: boolean): void {
    const mode = this.permissionMode(s);
    if (write && mode === 'readonly') throw new RpcError(-32603, 'This conversation is read-only; Super Codex refused the file write.');
    if (mode === 'full' || this.inside(s, file)) return;
    if (!write && this.inside(s, file, dataDir('attachments'))) return;
    throw new RpcError(-32603, `Access outside the workspace is not allowed: ${file}`);
  }

  private async readFile(ap: AgentProcess, p: any): Promise<{ content: string }> {
    const s = this.sessionOf(ap, p.sessionId);
    const file = resolveAgentPath(s.cwd, p.path);
    this.checkPath(s, file, false);
    let text: string;
    try {
      text = (await readAgentText(file)).text;
    } catch (e) {
      if (e instanceof RpcError) throw e;
      // Agents (Gemini CLI among them) recognise a missing file by these words in the message.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new RpcError(ACP_NOT_FOUND, `Resource not found: ${file} (ENOENT: no such file)`);
      throw new RpcError(-32603, errMessage(e));
    }
    const line = typeof p.line === 'number' && p.line > 0 ? Math.floor(p.line) : 1;
    const limit = typeof p.limit === 'number' && p.limit >= 0 ? Math.floor(p.limit) : undefined;
    if (line === 1 && limit === undefined) return { content: text };
    const lines = text.split('\n');
    return { content: lines.slice(line - 1, limit === undefined ? undefined : line - 1 + limit).join('\n') };
  }

  private async writeFile(ap: AgentProcess, p: any): Promise<Record<string, never>> {
    const s = this.sessionOf(ap, p.sessionId);
    const file = resolveAgentPath(s.cwd, p.path);
    if (typeof p.content !== 'string') throw new RpcError(-32602, '`content` must be a string');
    this.checkPath(s, file, true);
    let original: AcpText | undefined;
    try {
      // Some agents read directly from disk. Check the current file even without
      // a preceding client read, and never treat a decoding or access error as ENOENT.
      original = await readAgentText(file).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
        return undefined;
      });
      const bytes = encodeAcpText(p.content, original);
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, bytes);
    } catch (e) {
      if (e instanceof RpcError) throw e;
      throw new RpcError(-32603, errMessage(e));
    }
    const t = s.turn;
    if (t) {
      const before = original?.text ?? null;
      const d = makeDiff(file, before, p.content, before === null ? 'add' : 'update');
      const key = normPath(file);
      t.counted.set(key, (t.counted.get(key) ?? 0) + 1);
      t.ctx.filesChanged({ added: d.added, removed: d.removed });
      // Agents that write through us often send no diff with the step (Kimi's Write): keep ours
      // for its row. Queued, so the update that names the step's file has landed first.
      void this.enqueue(s, () => {
        const open = [...t.tools.values()].filter((e) => FILE_KINDS.includes(e.item.kind) && (e.item.status === 'running' || e.item.status === 'pending'));
        const entry = open.reverse().find((e) => e.paths.some((x) => samePath(x, file))) ?? (open.length === 1 ? open[0] : undefined);
        entry?.wrote.push(d);
      });
    }
    return {};
  }

  /** The files a call names, absolute; anything that is no usable path is dropped. */
  private absPaths(s: AcpSession, call: AcpToolCall): string[] {
    const out: string[] = [];
    for (const p of callPaths(call)) {
      try {
        const abs = resolveAgentPath(s.cwd, p);
        if (!out.some((x) => samePath(x, abs))) out.push(abs);
      } catch {
        /* not a path */
      }
    }
    return out;
  }

  /** Workspace-relative when inside the workspace, like the built-in tools' titles. */
  private shownPath(s: AcpSession, abs: string): string {
    const r = path.relative(s.cwd, abs);
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? toPosix(r) : toPosix(abs);
  }

  /** What an edit is about to change, from its arguments, so an approval card has a diff to show. */
  private proposeDiff(entry: ToolEntry): void {
    const file = entry.paths[0];
    const edit = file ? inputEdit(entry.rawInput) : undefined;
    if (!file || !edit) return;
    const before = entry.before.get(file);
    if (edit.oldText === null) {
      if (before !== edit.newText) entry.item.diffs = [makeDiff(file, before ?? null, edit.newText, before === null ? 'add' : 'update')];
      return;
    }
    const all = (entry.rawInput as { replace_all?: unknown; replaceAll?: unknown }).replace_all === true || (entry.rawInput as { replaceAll?: unknown }).replaceAll === true;
    if (typeof before === 'string' && edit.oldText && before.includes(edit.oldText)) {
      const after = all ? before.split(edit.oldText).join(edit.newText) : before.replace(edit.oldText, () => edit.newText);
      entry.item.diffs = [makeDiff(file, before, after, 'update')];
    } else entry.item.diffs = [makeDiff(file, edit.oldText, edit.newText, 'update')];
  }

  /** Work out what an edit changed when the agent sent no diff of its own. */
  private async inferDiffs(entry: ToolEntry): Promise<void> {
    const it = entry.item;
    if (entry.wrote.length) {
      it.diffs = entry.wrote;
      return;
    }
    const diffs: FileDiff[] = [];
    for (const [file, before] of entry.before) {
      if (before === undefined) continue;
      const after = await readSmallText(file);
      if (after === undefined || after === before) continue;
      diffs.push(makeDiff(file, before, after, before === null ? 'add' : after === null ? 'delete' : 'update'));
    }
    // Nothing to compare (the file was written before we saw the step): go by the tool's arguments.
    if (!diffs.length && entry.paths.length) {
      const edit = inputEdit(entry.rawInput);
      if (edit && edit.newText !== (edit.oldText ?? '')) diffs.push(makeDiff(entry.paths[0], edit.oldText, edit.newText, 'update'));
    }
    if (diffs.length) it.diffs = diffs;
  }

  private async permission(ap: AgentProcess, req: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    const cancelled: AcpPermissionOutcome = { outcome: 'cancelled' };
    const s = ap.sessions.get(req.sessionId);
    const t = s?.turn;
    const options = Array.isArray(req.options) ? req.options.filter((o) => o && typeof o.optionId === 'string') : [];
    if (!s || !t || t.cancelled || t.ctx.signal.aborted || !options.length) return cancelled;
    const ctx = t.ctx;
    const call: AcpToolCall = req.toolCall && typeof req.toolCall === 'object' && typeof req.toolCall.toolCallId === 'string' ? req.toolCall : { ...(req.toolCall ?? {}), toolCallId: `perm_${Date.now()}` };
    const entry = await this.enqueue(s, () => this.applyTool(s, t, call, true));
    const item = entry.item;
    const mode = this.permissionMode(s);
    const settle = async (allowed: boolean) => {
      await this.enqueue(s, async () => {
        if (allowed) {
          if (item.status === 'pending') item.status = 'running';
        } else {
          item.status = 'declined';
          entry.declined = true;
        }
        await ctx.update(item);
      });
    };
    // Answering for the user is always "this once": an agent may take "always" as an order to
    // change its own mode (Gemini CLI then fails the step in a folder it does not trust).
    const once = () => {
      const opt = chooseOption(options, 'allow');
      return isAllow(opt) ? ({ outcome: 'selected', optionId: opt!.optionId } as AcpPermissionOutcome) : undefined;
    };
    if (mode === 'full') {
      const yes = once();
      if (yes) return yes;
    }
    // "Auto" approves edits inside the workspace, whether or not the agent has such a mode itself.
    if (mode === 'auto' && approvalKind(item.kind) === 'edit' && item.kind !== 'delete' && entry.paths.length > 0 && entry.paths.every((x) => this.inside(s, x))) {
      const yes = once();
      if (yes) return yes;
    }
    if (mode === 'readonly' && MUTATING.includes(item.kind)) {
      const opt = chooseOption(options, 'deny');
      await settle(false);
      return opt ? { outcome: 'selected', optionId: opt.optionId } : cancelled;
    }
    try {
      const out = await ctx.requestApproval(item, { kind: approvalKind(item.kind), options: approvalOptions(options) });
      const opt = chooseOption(options, out.decision, out.optionId);
      await settle(isAllow(opt));
      return opt ? { outcome: 'selected', optionId: opt.optionId } : cancelled;
    } catch {
      // The turn was interrupted while the question was open.
      return cancelled;
    }
  }

  // ───────────── session updates → transcript ─────────────

  private async handleUpdate(s: AcpSession, u: AcpSessionUpdate, replayed: boolean): Promise<void> {
    switch (u.sessionUpdate) {
      case 'available_commands_update':
        s.commands = Array.isArray(u.availableCommands) ? u.availableCommands.filter((c) => c && typeof c.name === 'string') : [];
        return;
      case 'current_mode_update':
        if (typeof u.currentModeId !== 'string') return;
        if (s.modes) s.modes.currentModeId = u.currentModeId;
        else s.modes = { currentModeId: u.currentModeId, availableModes: [] };
        return;
      case 'config_option_update':
        if (Array.isArray(u.configOptions)) {
          s.configOptions = u.configOptions;
          this.publishModels(s);
        }
        return;
      case 'session_info_update':
        if (u.title !== undefined) s.title = u.title ?? undefined;
        return;
    }
    const t = s.turn;
    if (replayed || !t) return;
    const ctx = t.ctx;
    const metaUsage = usageFromMeta((u as { _meta?: unknown })._meta);
    if (metaUsage) {
      // Qwen Code reports each model request's tokens this way, on an otherwise empty chunk.
      const size = s.legacyModels?.availableModels?.find((m) => m.modelId === s.legacyModels?.currentModelId) as { _meta?: { contextLimit?: unknown } } | undefined;
      const limit = typeof size?._meta?.contextLimit === 'number' && size._meta.contextLimit > 0 ? size._meta.contextLimit : undefined;
      ctx.addUsage({ ...metaUsage, costUsd: 0, contextTokens: metaUsage.inputTokens + metaUsage.outputTokens, contextWindow: limit });
      t.sawUsage = true;
      t.tokensCounted = true;
      t.onUsage?.();
    }
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = blockText(u.content);
        if (!text) return;
        await this.closeReasoning(t);
        if (t.text && u.messageId && t.textMsgId && u.messageId !== t.textMsgId) await this.closeText(t);
        if (!t.text) {
          t.text = await ctx.add({ type: 'assistant', text: '', streaming: true });
          t.textBuf = '';
          t.textMsgId = u.messageId ?? null;
        }
        t.textBuf += text;
        ctx.delta(t.text.id, 'text', text);
        return;
      }
      case 'agent_thought_chunk': {
        const text = blockText(u.content);
        if (!text) return;
        await this.closeText(t);
        if (!t.reasoning) {
          t.reasoning = await ctx.add({ type: 'reasoning', text: '', streaming: true });
          t.reasoningBuf = '';
          t.reasoningStart = Date.now();
        }
        t.reasoningBuf += text;
        ctx.delta(t.reasoning.id, 'text', text);
        return;
      }
      case 'user_message_chunk':
        return;
      case 'tool_call':
      case 'tool_call_update':
        if (typeof u.toolCallId === 'string') await this.applyTool(s, t, u);
        return;
      case 'plan': {
        const todos = planTodos(u.entries);
        if (!t.todo) {
          if (!todos.length) return;
          await this.closeText(t);
          await this.closeReasoning(t);
          t.todo = await ctx.add({ type: 'todo', todos });
        } else {
          t.todo.todos = todos;
          await ctx.update(t.todo);
        }
        return;
      }
      case 'usage_update': {
        const used = typeof u.used === 'number' && u.used >= 0 ? u.used : undefined;
        const size = typeof u.size === 'number' && u.size > 0 ? u.size : undefined;
        let costUsd: number | undefined;
        const c = u.cost;
        if (c && typeof c.amount === 'number' && Number.isFinite(c.amount) && (!c.currency || c.currency.toUpperCase() === 'USD')) {
          costUsd = Math.max(0, c.amount - s.cost);
          s.cost = Math.max(s.cost, c.amount);
          ctx.setEngineState({ acpCost: s.cost });
        }
        ctx.addUsage({ inputTokens: 0, outputTokens: 0, contextTokens: used, contextWindow: size, costUsd: costUsd ?? 0 });
        t.sawUsage = true;
        t.onUsage?.();
        return;
      }
      case 'notice': {
        if (typeof u.title !== 'string' || !u.title) return;
        const level = u.severity === 'error' ? 'error' : u.severity === 'warning' || u.severity === 'warn' ? 'warn' : 'info';
        await ctx.notice(level, u.description ? `${u.title}: ${u.description}` : u.title);
        return;
      }
      default:
        return;
    }
  }

  private async closeText(t: TurnState): Promise<void> {
    if (!t.text) return;
    const it = t.text;
    t.text = undefined;
    it.text = t.textBuf;
    it.streaming = false;
    t.textBuf = '';
    await t.ctx.update(it);
  }

  private async closeReasoning(t: TurnState): Promise<void> {
    if (!t.reasoning) return;
    const it = t.reasoning;
    t.reasoning = undefined;
    it.text = t.reasoningBuf;
    it.streaming = false;
    it.durationMs = Date.now() - t.reasoningStart;
    t.reasoningBuf = '';
    await t.ctx.update(it);
  }

  /** Create or update the tool row for a `tool_call` / `tool_call_update` / permission request. */
  private async applyTool(s: AcpSession, t: TurnState, call: AcpToolCall, forApproval = false): Promise<ToolEntry> {
    const ctx = t.ctx;
    let e = t.tools.get(call.toolCallId);
    if (!e) {
      await this.closeText(t);
      await this.closeReasoning(t);
      const kind = toolKind(call.kind);
      const paths = this.absPaths(s, call);
      const item = await ctx.add({
        type: 'tool',
        kind,
        name: call.name || call.kind || 'tool',
        title: rowTitle(kind, { agentTitle: call.title, name: call.name, rawInput: call.rawInput, paths: paths.map((x) => this.shownPath(s, x)) }),
        status: toolStatus(call.status) ?? 'running',
        input: call.rawInput !== undefined ? clipInput(call.rawInput) : undefined,
      });
      e = { item, started: Date.now(), contentText: '', terminalIds: [], termText: new Map(), diffsCounted: false, declined: false, paths: [], before: new Map(), agentDiffs: false, wrote: [] };
      t.tools.set(call.toolCallId, e);
    }
    const entry = e;
    const it = entry.item;
    if (call.kind) it.kind = toolKind(call.kind);
    if (call.name) it.name = call.name;
    if (call.title?.trim()) entry.agentTitle = call.title.trim();
    // An update repeats only what changed; an empty object is "no arguments yet" (opencode).
    if (call.rawInput !== undefined && call.rawInput !== null && !(entry.rawInput !== undefined && typeof call.rawInput === 'object' && !Object.keys(call.rawInput).length)) {
      entry.rawInput = call.rawInput;
      it.input = clipInput(call.rawInput);
    }
    const shown = Array.isArray(call.content) ? summarizeContent(call.content) : undefined;
    // Kimi shows arguments as text in or immediately before a permission request.
    // Outside that context even an in-progress JSON block may be the tool's result.
    const previousText = entry.contentText;
    if (shown) entry.contentText = shown.text;
    if (forApproval && entry.rawInput === undefined && entry.rawOutput === undefined && call.rawOutput == null) {
      const current = argumentsFromText(entry.contentText);
      const args = current ?? argumentsFromText(previousText);
      if (args) {
        entry.rawInput = args;
        it.input = clipInput(args);
        if (current) entry.contentText = '';
      }
    }
    for (const x of this.absPaths(s, { ...call, rawInput: entry.rawInput })) if (!entry.paths.some((y) => samePath(x, y))) entry.paths.push(x);
    it.title = rowTitle(it.kind, { agentTitle: entry.agentTitle, name: it.name, rawInput: entry.rawInput, paths: entry.paths.map((x) => this.shownPath(s, x)) });
    const st = toolStatus(call.status);
    // Not every agent reports a diff (opencode's `write`): remember each file as it is now, so
    // one can be worked out when the step completes.
    if (FILE_KINDS.includes(it.kind) && st !== 'completed' && st !== 'failed' && it.status !== 'completed' && it.status !== 'failed') {
      for (const file of entry.paths) if (!entry.before.has(file) && this.inside(s, file)) entry.before.set(file, await readSmallText(file));
    }
    if (shown) {
      if (shown.diffs.length) {
        entry.agentDiffs = true;
        it.diffs = shown.diffs.map((d) => {
          let file = d.path;
          try {
            file = resolveAgentPath(s.cwd, d.path);
          } catch {
            // Keep a display-only label even when it cannot name a workspace file.
          }
          return makeDiff(file, d.oldText, d.newText, d.oldText === null ? 'add' : it.kind === 'delete' ? 'delete' : 'update');
        });
      }
      for (const tid of shown.terminalIds) if (!entry.terminalIds.includes(tid)) this.follow(t, entry, tid);
    }
    if (call.rawOutput !== undefined && call.rawOutput !== null) {
      entry.rawOutput = call.rawOutput;
      const code = exitCodeOf(call.rawOutput);
      if (code !== undefined) it.exitCode = code;
    }
    if (st && !entry.declined) {
      it.status = st;
      if ((st === 'completed' || st === 'failed') && it.durationMs === undefined) it.durationMs = Date.now() - entry.started;
    }
    this.composeOutput(entry);
    if (!entry.agentDiffs && FILE_KINDS.includes(it.kind) && (it.status === 'running' || it.status === 'pending') && !entry.wrote.length) this.proposeDiff(entry);
    if (it.status === 'completed' && !entry.diffsCounted && !entry.agentDiffs && FILE_KINDS.includes(it.kind)) await this.inferDiffs(entry);
    if (it.status === 'completed' && !entry.diffsCounted) {
      entry.diffsCounted = true;
      let added = 0;
      let removed = 0;
      for (const d of it.diffs ?? []) {
        // Writes that went through fs/write_text_file were counted exactly already.
        const key = normPath(d.path);
        const n = t.counted.get(key) ?? 0;
        if (n > 0) {
          if (n === 1) t.counted.delete(key);
          else t.counted.set(key, n - 1);
          continue;
        }
        added += d.added;
        removed += d.removed;
      }
      if (added || removed) ctx.filesChanged({ added, removed });
      else if (it.diffs?.length || MUTATING.includes(it.kind)) ctx.filesChanged();
    }
    // A command that ran and returned non-zero reads as failed, as with the built-in shell.
    if (it.kind === 'shell' && it.status === 'completed' && typeof it.exitCode === 'number' && it.exitCode !== 0) it.status = 'failed';
    await ctx.update(it);
    return entry;
  }

  private composeOutput(e: ToolEntry): string {
    const parts = [e.contentText, ...e.terminalIds.map((id) => e.termText.get(id) ?? '')].filter((x) => x);
    let out = parts.join('\n');
    const done = e.item.status === 'completed' || e.item.status === 'failed';
    const plain = done && e.item.kind === 'shell' && !e.terminalIds.length ? commandOutput(e.rawOutput) : undefined;
    if (plain !== undefined) out = plain;
    else if (!out && e.rawOutput !== undefined && done) out = rawOutputText(e.rawOutput, !!e.item.diffs?.length);
    const c = clipText(out);
    e.item.output = c.text || undefined;
    e.item.outputTruncated = c.truncated || undefined;
    return c.text;
  }

  /** Mirror a terminal's output into the tool row that embeds it. */
  private follow(t: TurnState, e: ToolEntry, terminalId: string): void {
    e.terminalIds.push(terminalId);
    const f = this.terminals.follow(
      terminalId,
      (chunk) => {
        // Only the start and the end of long output are shown (see `clipText`): the copy kept for
        // the row stays bounded, trimmed in batches.
        let text = (e.termText.get(terminalId) ?? '') + chunk;
        if (text.length > 2 * TERM_KEEP) text = clipText(text, TERM_KEEP).text;
        e.termText.set(terminalId, text);
        // Rebuilt at most every so often, not for every chunk of a chatty command.
        e.outputTimer ??= setTimeout(() => {
          e.outputTimer = undefined;
          const before = e.item.output ?? '';
          const after = this.composeOutput(e);
          if (after.startsWith(before) && after.length > before.length) t.ctx.delta(e.item.id, 'output', after.slice(before.length));
        }, OUTPUT_EVERY_MS);
      },
      (exit) => {
        if (typeof exit.exitCode === 'number') e.item.exitCode = exit.exitCode;
      },
    );
    if (!f) return;
    e.termText.set(terminalId, f.text.length > 2 * TERM_KEEP ? clipText(f.text, TERM_KEEP).text : f.text);
    if (f.exit && typeof f.exit.exitCode === 'number') e.item.exitCode = f.exit.exitCode;
    t.followers.get(terminalId)?.stop();
    t.followers.set(terminalId, f);
  }

  // ───────────── turns ─────────────

  private async configure(s: AcpSession, ctx: TurnContext, label: string): Promise<void> {
    const peer = s.proc.peer;
    const thread = ctx.thread;
    const setOption = async (opt: AcpConfigOption, value: string) => {
      const res = await peer.request<{ configOptions?: AcpConfigOption[] }>('session/set_config_option', { sessionId: s.id, configId: opt.id, value }, 60_000);
      if (res && Array.isArray(res.configOptions)) s.configOptions = res.configOptions;
      else opt.currentValue = value;
      this.publishModels(s);
    };
    // The reason is often in the error's details ("Internal error" alone says nothing).
    const why = (e: unknown) => {
      const details = e instanceof RpcError && e.data && typeof e.data === 'object' ? (e.data as { details?: unknown }).details : undefined;
      return oneLine(typeof details === 'string' && details.trim() ? details : errMessage(e), 240);
    };
    const warn = (what: string, e: unknown) => ctx.notice('warn', `${label} did not accept ${what}: ${why(e)}`);

    // Permission mode → the agent's own mode (its approval policy).
    const modeOpt = findOption(s.configOptions, 'mode');
    const modeState: AcpModeState | undefined = s.modes?.availableModes.length
      ? s.modes
      : modeOpt
        ? { currentModeId: String(modeOpt.currentValue), availableModes: flattenOptions(modeOpt).map((o) => ({ id: o.value, name: o.name })) }
        : undefined;
    const mode = pickMode(modeState, thread.permissionMode, thread.planMode);
    if (mode && modeState && mode !== modeState.currentModeId && !s.refusedModes?.has(mode)) {
      try {
        if (s.modes?.availableModes.length) {
          await peer.request('session/set_mode', { sessionId: s.id, modeId: mode }, 60_000);
          s.modes.currentModeId = mode;
          if (modeOpt) modeOpt.currentValue = mode;
        } else if (modeOpt) await setOption(modeOpt, mode);
      } catch (e) {
        (s.refusedModes ??= new Set()).add(mode);
        // The agent then keeps asking before it acts. Under Full access and Auto those questions
        // are answered here, so the conversation behaves the same and there is nothing to warn of.
        const answeredHere = !thread.planMode && (thread.permissionMode === 'full' || thread.permissionMode === 'auto');
        if (!answeredHere) await warn(`the “${mode}” mode`, e);
      }
    }

    // Model.
    const wanted = ctx.resolved.model.id === CLI_DEFAULT_MODEL ? s.initialModel : ctx.resolved.model.id;
    const modelOpt = findOption(s.configOptions, 'model');
    if (wanted && modelOpt) {
      const offered = flattenOptions(modelOpt).some((o) => o.value === wanted);
      if (offered && modelOpt.currentValue !== wanted) {
        try {
          await setOption(modelOpt, wanted);
        } catch (e) {
          await warn(`the model “${wanted}”`, e);
        }
      } else if (!offered && ctx.resolved.model.id !== CLI_DEFAULT_MODEL) await ctx.notice('warn', `${label} does not offer the model “${wanted}”; it keeps using “${String(modelOpt.currentValue)}”.`);
    } else if (wanted && !modelOpt && s.legacyModels?.availableModels?.length) {
      const legacy = s.legacyModels;
      if (legacy.currentModelId !== wanted && legacy.availableModels!.some((m) => m.modelId === wanted)) {
        try {
          await peer.request('session/set_model', { sessionId: s.id, modelId: wanted }, 60_000);
          legacy.currentModelId = wanted;
        } catch (e) {
          if (!isMethodMissing(e)) await warn(`the model “${wanted}”`, e);
        }
      }
    }

    // Reasoning effort → the agent's thinking-level option.
    const thought = findOption(s.configOptions, 'thought_level');
    const effort = thread.effort ?? s.initialEffort;
    if (thought && effort && thought.currentValue !== effort && flattenOptions(thought).some((o) => o.value === effort)) {
      try {
        await setOption(thought, effort);
      } catch (e) {
        await warn(`the thinking level “${effort}”`, e);
      }
    }
  }

  private async promptBlocks(ctx: TurnContext, ap: AgentProcess, textOverride?: string): Promise<AcpContentBlock[]> {
    const blocks: AcpContentBlock[] = [];
    let text = textOverride ?? ctx.input.text;
    if (textOverride === undefined) {
      // Turns this agent session has not seen (imported, or run by another engine) go in front
      // as text. An agent only recognises a slash command at the start, so those go untouched.
      const seen = (ctx.thread.engineState as { acpSeen?: string } | undefined)?.acpSeen;
      const preamble = seen === undefined ? undefined : handoffText(await unseenItems(ctx, seen || undefined));
      if (!(preamble && text.startsWith('/'))) {
        text = withHandoff(preamble, text);
        ctx.setEngineState({ acpSeen: ctx.turnId });
      }
    }
    if (text) blocks.push({ type: 'text', text });
    if (textOverride === undefined) {
      const images = !!ap.init.agentCapabilities?.promptCapabilities?.image;
      for (const a of ctx.input.attachments) {
        if (a.kind === 'image' && images && a.path) {
          try {
            const data = await fsp.readFile(a.path);
            blocks.push({ type: 'image', data: data.toString('base64'), mimeType: a.mediaType || 'image/png' });
            continue;
          } catch {
            /* fall back to a link */
          }
        }
        if (a.path) blocks.push({ type: 'resource_link', uri: pathToFileURL(a.path).href, name: a.name || path.basename(a.path), mimeType: a.mediaType || null, size: a.size ?? null });
      }
    }
    if (!blocks.length) blocks.push({ type: 'text', text: '' });
    return blocks;
  }

  runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    return this.turn(ctx);
  }

  /** `/compact` goes to the agent's own compaction command when it has one. */
  async compact(ctx: TurnContext): Promise<TurnOutcome> {
    const s = this.byThread.get(ctx.thread.id);
    const label = agentLabel(ctx.resolved.provider);
    const cmd = s?.commands.find((c) => c.name === 'compact' || c.name === 'compress');
    if (!s || s.proc.exited) return { status: 'failed', error: `${label} has no running session for this conversation to compact.` };
    if (!cmd) return { status: 'failed', error: `${label} does not offer a compaction command.` };
    return this.turn(ctx, `/${cmd.name}`);
  }

  private async turn(ctx: TurnContext, textOverride?: string): Promise<TurnOutcome> {
    const provider = ctx.resolved.provider;
    const label = agentLabel(provider);
    const cfg = provider.acp;
    if (!cfg?.command) return { status: 'failed', error: `The provider “${provider.name}” has no ACP agent command configured.` };
    const controller = this.controllerFor(cfg.agent);
    const target: Target = { key: provider.id, cfg: launchConfig(provider), label, provider };

    let ap: AgentProcess | undefined;
    let s: AcpSession;
    try {
      // A terminal sign-in may have finished since the agent started: let it read fresh credentials.
      const cur = this.running(target.key);
      if (cur && controller?.loginOpenedSince(cur.startedAt) && !this.busy(cur)) this.kill(cur);
      ap = await untilAborted(this.process(target), ctx.signal);
      const agent = ap;
      s = await this.whilePreparing(agent, async () => {
        let ready: AcpSession;
        try {
          ready = await this.session(ctx, agent, label);
        } catch (e) {
          if (!isAuthError(agent, e) || !(await this.autoAuthenticate(agent, provider))) throw e;
          ready = await this.session(ctx, agent, label);
        }
        if (agent.init.authMethods?.length) controller?.noteSignedIn();
        await this.configure(ready, ctx, label);
        return ready;
      });
    } catch (e) {
      if (ctx.signal.aborted) return { status: 'interrupted' };
      if (isAuthError(ap, e)) return this.authFailure(ap!, label, controller);
      return { status: 'failed', error: errMessage(e) };
    }
    if (ctx.signal.aborted) return { status: 'interrupted' };

    const t: TurnState = { ctx, textBuf: '', reasoningBuf: '', reasoningStart: 0, tools: new Map(), counted: new Map(), followers: new Map(), cancelled: false, sawUsage: false };
    s.turn = t;
    const peer = ap.peer;
    let res: AcpPromptResponse | undefined;
    let err: unknown;
    const onAbort = () => this.cancel(s);
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const blocks = await this.promptBlocks(ctx, ap, textOverride);
      if (ctx.signal.aborted) throw abortError();
      const prompt = peer.request<AcpPromptResponse>('session/prompt', { sessionId: s.id, prompt: blocks });
      const abandoned = new Promise<undefined>((resolve) => (t.abandon = () => resolve(undefined)));
      res = await Promise.race([prompt, abandoned]);
      prompt.catch(() => {});
    } catch (e) {
      err = e;
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      if (t.killTimer) clearTimeout(t.killTimer);
    }
    // Some agents (Kimi Code) report the context size just after answering: give that a moment.
    if (res && !t.sawUsage && !ctx.signal.aborted && !t.cancelled) {
      await Promise.race([new Promise<void>((resolve) => (t.onUsage = resolve)), new Promise((resolve) => setTimeout(resolve, 400))]);
    }
    // Everything the agent sent before its answer is in the queue; let it land first.
    await s.queue;
    await this.closeText(t);
    await this.closeReasoning(t);
    for (const f of t.followers.values()) f.stop();
    for (const e of t.tools.values()) {
      if (e.outputTimer) clearTimeout(e.outputTimer);
      e.outputTimer = undefined;
      if (!e.terminalIds.length) continue;
      this.composeOutput(e);
      await ctx.update(e.item);
    }
    if (s.turn === t) s.turn = undefined;
    // The idle clock starts when the agent stops working, not when it was asked.
    if (!ap.exited) this.touch(ap);

    if (ctx.signal.aborted || t.cancelled) return { status: 'interrupted' };
    if (err !== undefined || !res) {
      if (isAuthError(ap, err)) return this.authFailure(ap, label, controller);
      return { status: 'failed', error: err !== undefined ? errMessage(err) : `${label} stopped responding.` };
    }
    const usage = res.usage;
    if (!t.tokensCounted && usage && typeof usage === 'object' && (typeof usage.inputTokens === 'number' || typeof usage.outputTokens === 'number')) {
      ctx.addUsage({
        inputTokens: usage.inputTokens ?? 0,
        outputTokens: usage.outputTokens ?? 0,
        cachedTokens: usage.cachedReadTokens ?? undefined,
        cacheWriteTokens: usage.cachedWriteTokens ?? undefined,
        reasoningTokens: usage.thoughtTokens ?? undefined,
        costUsd: 0,
      });
    }
    switch (res.stopReason) {
      case 'cancelled':
        return { status: 'interrupted' };
      case 'refusal':
        await ctx.notice('warn', `${label} declined to continue with this request.`, 'ACP_REFUSAL');
        break;
      case 'max_tokens':
        await ctx.notice('warn', `${label} stopped: the model reached its output token limit.`, 'ACP_MAX_TOKENS');
        break;
      case 'max_turn_requests':
        await ctx.notice('warn', `${label} stopped: it reached its limit of model requests for one turn.`, 'ACP_MAX_TURN_REQUESTS');
        break;
    }
    return { status: 'completed', model: this.answeredBy(s, ctx) };
  }

  /** The model that answered, when the conversation left the choice to the agent ("Default"). */
  private answeredBy(s: AcpSession, ctx: TurnContext): string | undefined {
    if (ctx.resolved.model.id !== CLI_DEFAULT_MODEL) return undefined;
    const opt = findOption(s.configOptions, 'model');
    const current = opt ? (typeof opt.currentValue === 'string' ? opt.currentValue : undefined) : s.legacyModels?.currentModelId;
    if (!current) return undefined;
    const name = opt ? flattenOptions(opt).find((o) => o.value === current)?.name : s.legacyModels?.availableModels?.find((m) => m.modelId === current)?.name;
    return name?.trim() || current;
  }

  /** Providers that carry an API key can sign an agent in through its API-key method. */
  private async autoAuthenticate(ap: AgentProcess, provider: Provider): Promise<boolean> {
    const choice = keyAuth(ap.init.authMethods ?? [], provider, ap.agent);
    if (!choice) return false;
    try {
      await ap.peer.request('authenticate', choice.params, 120_000);
      this.controllerFor(ap.agent)?.noteSignedIn(choice.method.name);
      return true;
    } catch {
      return false;
    }
  }

  private authFailure(ap: AgentProcess, label: string, controller: AcpController | undefined): TurnOutcome {
    controller?.noteSignedOut();
    const methods = methodNames(ap.init.authMethods ?? []);
    const where = controller ? 'Sign in from Settings → Outside clients' : `Sign in with ${label}'s own command line`;
    return { status: 'failed', error: `${label} is not signed in. ${where}${methods ? ` (${methods})` : ''}, then try again.` };
  }

  private cancel(s: AcpSession): void {
    const t = s.turn;
    if (!t || t.cancelled) return;
    t.cancelled = true;
    s.proc.peer.notify('session/cancel', { sessionId: s.id });
    t.killTimer = setTimeout(() => {
      if (s.turn !== t) return;
      const others = [...s.proc.sessions.values()].some((x) => x !== s && x.turn);
      // A stuck agent: stop waiting. Kill it unless other conversations are using the same process.
      if (!others) {
        console.warn(`[acp] ${s.proc.label} did not stop after cancellation; restarting it`);
        this.kill(s.proc);
      } else {
        // The process stays for the other conversations, but this session is still busy with the
        // old prompt: it is dropped, so the next message neither waits for that prompt nor gets
        // its late updates. The next turn starts a new session from the transcript.
        this.forget(s);
        t.ctx.setEngineState({ acpSessionId: undefined });
        if (s.proc.init.agentCapabilities?.sessionCapabilities?.close) void s.proc.peer.request('session/close', { sessionId: s.id }, 10_000).catch(() => {});
      }
      t.abandon?.();
    }, this.opts.cancelGraceMs);
    t.killTimer.unref?.();
  }

  async interrupt(thread: { id: string }): Promise<void> {
    const s = this.byThread.get(thread.id);
    if (s) this.cancel(s);
  }

  async dispose(threadId: string): Promise<void> {
    const s = this.byThread.get(threadId);
    if (!s) return;
    this.forget(s);
    if (!s.proc.exited && s.proc.init.agentCapabilities?.sessionCapabilities?.close) {
      await s.proc.peer.request('session/close', { sessionId: s.id }, 10_000).catch(() => {});
    }
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    const all = [...this.alive];
    for (const ap of all) this.kill(ap);
    this.procs.clear();
    this.byThread.clear();
    this.terminals.releaseAll();
    for (const c of this.controllers.values()) c.dispose();
    // Wait briefly for the children to go, so their working folders are released.
    const deadline = Date.now() + 3000;
    while (all.some((ap) => !ap.exited) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  }

  /**
   * End the agent processes the user no longer allows: `on` holds the clients that are switched
   * on (`gemini`, `kimi`…, and `acp` for agents configured by hand).
   */
  stopDisallowed(on: ReadonlySet<string>): void {
    for (const ap of [...this.alive]) {
      const id = isKnown(ap.agent) ? ap.agent : 'acp';
      if (!on.has(id)) this.kill(ap);
    }
  }

  // ───────────── helpers for the controllers ─────────────

  /** Start (or reuse) the agent for a controller so it can list and run its sign-in methods. */
  async ensureFor(agent: KnownAgent, opts: { fresh?: boolean } = {}): Promise<{ ap: AgentProcess; target: Target }> {
    const target = this.targetFor(agent);
    const cur = this.running(target.key);
    if (opts.fresh && cur && !this.busy(cur)) this.kill(cur);
    return { ap: await this.process(target), target };
  }

  killIdle(agent: KnownAgent): void {
    const ap = this.running(this.targetFor(agent).key);
    if (ap && !this.busy(ap)) this.kill(ap);
  }

  /** Is the agent signed in? Opens (and closes) a throwaway session in the runtime folder. */
  async probe(agent: KnownAgent): Promise<boolean | undefined> {
    const cur = this.running(this.targetFor(agent).key);
    // An agent started before the terminal sign-in may still hold the old credentials.
    const { ap } = await this.ensureFor(agent, { fresh: !!cur && !!this.controllers.get(agent)?.loginOpenedSince(cur.startedAt) });
    try {
      await this.whilePreparing(ap, async () => {
        const res = await ap.peer.request<AcpSessionResponse>('session/new', { cwd: dataDir('runtime'), mcpServers: [] }, this.opts.sessionTimeoutMs);
        if (res?.sessionId && ap.init.agentCapabilities?.sessionCapabilities?.close) await ap.peer.request('session/close', { sessionId: res.sessionId }, 10_000).catch(() => {});
      });
      return true;
    } catch (e) {
      if (isAuthError(ap, e)) return false;
      return undefined;
    }
  }
}

// ───────────────────────────── controllers ─────────────────────────────

export class AcpController implements EngineController {
  readonly id: KnownAgent;
  private readonly engine: AcpEngine;
  private readonly runtime: Runtime;
  private readonly manager: EngineManager;
  private readonly detectVersion: boolean;
  private st: EngineStatus;
  private methods: AcpAuthMethod[] = [];
  private usedMethod?: string;
  private loginSeq = 0;
  private terminalLoginAt = 0;
  private versionOf?: { path: string; version?: string };

  constructor(id: KnownAgent, engine: AcpEngine, runtime: Runtime, manager: EngineManager, detectVersion = true) {
    this.id = id;
    this.engine = engine;
    this.runtime = runtime;
    this.manager = manager;
    this.detectVersion = detectVersion;
    this.st = { id, label: KNOWN_AGENTS[id].label, installed: false, login: { state: 'unknown' } };
  }

  private get label(): string {
    return KNOWN_AGENTS[this.id].label;
  }

  status(): EngineStatus {
    const s = structuredClone(this.st);
    if (s.login) {
      const names = methodNames(this.methods);
      if ((s.login.state === 'signed_in' || s.login.state === 'pending') && this.usedMethod) s.login.method = this.usedMethod;
      else if (names) s.login.method = names;
    }
    return s;
  }

  private setLogin(login: NonNullable<EngineStatus['login']>): void {
    const before = JSON.stringify(this.st.login);
    this.st.login = login;
    if (JSON.stringify(login) !== before) this.manager.changed();
  }

  // Events reported by the engine.

  noteInit(init: AcpInitializeResponse): void {
    this.methods = Array.isArray(init.authMethods) ? init.authMethods.filter((m) => m && typeof m.id === 'string') : [];
    if (init.agentInfo?.version && !this.st.version) this.st.version = init.agentInfo.version;
    this.manager.changed();
  }

  noteSignedIn(method?: string): void {
    if (method) this.usedMethod = method;
    this.terminalLoginAt = 0;
    this.setLogin({ state: 'signed_in' });
  }

  noteSignedOut(): void {
    this.usedMethod = undefined;
    this.terminalLoginAt = 0;
    this.setLogin({ state: 'signed_out' });
  }

  /** True when a terminal sign-in was opened after the given time (the agent may hold stale credentials). */
  loginOpenedSince(t: number): boolean {
    return this.terminalLoginAt > t;
  }

  get terminalLoginPending(): boolean {
    return this.terminalLoginAt !== 0 && this.st.login?.state === 'pending';
  }

  /** The settings page need not remain open and polling for a login to expire. */
  expireTerminalLogin(now: number): void {
    if (this.terminalLoginPending && now - this.terminalLoginAt >= 10 * 60_000) this.noteSignedOut();
  }

  async refresh(opts: { probe?: boolean } = {}): Promise<EngineStatus> {
    const target = this.engine.targetFor(this.id);
    let cli: ResolvedCli | undefined;
    try {
      cli = resolveCli(expandHome(target.cfg.command));
    } catch {
      cli = undefined;
    }
    const login = this.st.login ?? { state: 'unknown' as const };
    this.st = { id: this.id, label: this.label, installed: !!cli, login };
    if (!cli) {
      this.st.installHint = KNOWN_AGENTS[this.id].installHint;
      this.st.login = { state: 'unknown' };
      this.terminalLoginAt = 0;
      this.versionOf = undefined;
      return this.status();
    }
    this.st.path = cli.resolved;
    // Re-read the version only when the executable changed (path or modification time).
    let stamp = cli.resolved;
    try {
      stamp += `|${fs.statSync(cli.resolved).mtimeMs}`;
    } catch {
      /* keep the path alone */
    }
    if (this.versionOf?.path === stamp) this.st.version = this.versionOf.version;
    else if (this.detectVersion) {
      const r = await runCli(cli, ['--version'], { timeoutMs: 30_000, env: childEnv(this.runtime.store.settings, target.cfg.env ?? {}), cwd: dataDir('runtime') });
      const version = `${r.out}\n${r.err}`.match(/\d+\.\d+\.\d+(?:[-.][\w.]+)?/)?.[0];
      this.versionOf = { path: stamp, version };
      this.st.version = version;
    }
    const ap = this.engine.running(target.key);
    if (ap) {
      this.methods = ap.init.authMethods ?? this.methods;
      if (!this.st.version && ap.init.agentInfo?.version) this.st.version = ap.init.agentInfo.version;
    }
    // After a terminal sign-in, check whether it went through.
    if (this.terminalLoginPending) {
      const started = this.terminalLoginAt;
      try {
        const ok = await this.engine.probe(this.id);
        if (started !== this.terminalLoginAt) return this.status();
        if (ok === true) this.noteSignedIn();
        else this.expireTerminalLogin(Date.now());
      } catch (e) {
        if (started === this.terminalLoginAt) this.st.error = errMessage(e);
      }
    } else if (opts.probe && (this.st.login?.state ?? 'unknown') === 'unknown') {
      // Asked to look: an agent only says whether it is signed in when a session is opened.
      try {
        const ok = await this.engine.probe(this.id);
        this.methods = this.engine.running(target.key)?.init.authMethods ?? this.methods;
        if (ok === true) this.noteSignedIn();
        else if (ok === false) this.noteSignedOut();
      } catch (e) {
        this.st.error = oneLine(errMessage(e), 300);
      }
    }
    return this.status();
  }

  private pick(method: string | undefined): AcpAuthMethod | undefined {
    if (method) {
      const m = method.trim().toLowerCase();
      return this.methods.find((x) => x.id.toLowerCase() === m) ?? this.methods.find((x) => (x.name || '').toLowerCase() === m);
    }
    // Prefer the agent's own account flow over API keys.
    return this.methods.find((x) => !apiKeyMethod(x) && x.type !== 'env_var') ?? this.methods[0];
  }

  async login(method?: string): Promise<EngineStatus> {
    let ap: AgentProcess;
    let target: Target;
    try {
      ({ ap, target } = await this.engine.ensureFor(this.id));
    } catch (e) {
      throw new HttpError(400, errMessage(e));
    }
    this.methods = ap.init.authMethods ?? [];
    if (!this.methods.length) throw new HttpError(400, `${this.label} does not offer a sign-in method over ACP; sign in with its own command line.`);
    const m = this.pick(method);
    if (!m) throw new HttpError(400, `${this.label} has no sign-in method “${method}”. Available: ${methodNames(this.methods)}.`);
    const seq = ++this.loginSeq;

    if (m.type === 'terminal') {
      const cli = resolveCli(expandHome(target.cfg.command));
      if (!cli) throw new HttpError(400, `${this.label} is not installed. Install it with \`${KNOWN_AGENTS[this.id].installHint}\`.`);
      const env = childEnv(this.runtime.store.settings, { ...(target.cfg.env ?? {}), ...(m.env ?? {}) });
      const args = [...(target.cfg.args ?? []), ...(Array.isArray(m.args) ? m.args.map(String) : [])];
      const ok = this.engine.openTerminal(cli, args, { env, title: `${this.label} sign-in`, cwd: dataDir('runtime') });
      if (!ok) throw new HttpError(500, `Could not open a terminal window. Run \`${[target.cfg.command, ...args].join(' ')}\` yourself, then refresh.`);
      this.terminalLoginAt = Date.now();
      this.usedMethod = m.name || m.id;
      this.setLogin({ state: 'pending' });
      return this.status();
    }

    const params: Record<string, unknown> = { methodId: m.id };
    // API-key methods get the provider's key; without one the agent falls back to its environment (e.g. GEMINI_API_KEY).
    const key = target.provider?.apiKey;
    if (apiKeyMethod(m) && key) params._meta = { 'api-key': key };
    this.terminalLoginAt = 0;
    this.usedMethod = m.name || m.id;
    this.setLogin({ state: 'pending' });
    // Agents such as Gemini CLI open the browser themselves and answer once the user is done.
    const request = ap.peer.request('authenticate', params, 15 * 60_000);
    ap.authenticating = request;
    const done = request.then(
      () => {
        if (seq !== this.loginSeq) return;
        this.noteSignedIn(m.name || m.id);
      },
      (e) => {
        if (seq !== this.loginSeq) return;
        this.setLogin({ state: 'error', error: oneLine(errMessage(e), 300) });
      },
    ).finally(() => {
      if (ap.authenticating === request) ap.authenticating = undefined;
    });
    await Promise.race([done, new Promise((r) => setTimeout(r, 1500).unref?.())]);
    return this.status();
  }

  async cancelLogin(): Promise<EngineStatus> {
    const pending = this.st.login?.state === 'pending';
    this.loginSeq++;
    this.terminalLoginAt = 0;
    // An `authenticate` call cannot be withdrawn; restarting the idle agent drops it.
    if (pending) this.engine.killIdle(this.id);
    this.usedMethod = undefined;
    this.setLogin({ state: 'unknown' });
    return this.status();
  }

  async logout(): Promise<EngineStatus> {
    let ap: AgentProcess;
    try {
      ({ ap } = await this.engine.ensureFor(this.id));
    } catch (e) {
      throw new HttpError(400, errMessage(e));
    }
    if (!ap.init.agentCapabilities?.auth?.logout) throw new HttpError(400, `${this.label} signs out through its own command line.`);
    try {
      await ap.peer.request('logout', {}, 60_000);
    } catch (e) {
      throw new HttpError(500, `${this.label} did not sign out: ${oneLine(errMessage(e), 200)}`);
    }
    this.noteSignedOut();
    return this.status();
  }

  dispose(): void {
    this.loginSeq++;
  }
}

// ───────────────────────────── wiring ─────────────────────────────

export interface AcpRuntime {
  engine: AcpEngine;
  controllers: AcpController[];
}

/** Build the engine and its controllers (exported so tests can pass options). */
export function createAcpRuntime(deps: { runtime: Runtime; manager: EngineManager }, opts: AcpEngineOptions = {}): AcpRuntime {
  const engine = new AcpEngine(deps.runtime, opts);
  const controllers = (Object.keys(KNOWN_AGENTS) as KnownAgent[]).map((id) => {
    const c = new AcpController(id, engine, deps.runtime, deps.manager, opts.detectVersion ?? true);
    engine.attach(c);
    return c;
  });
  return { engine, controllers };
}

export async function register(deps: { runtime: Runtime; manager: EngineManager }): Promise<void> {
  const { engine, controllers } = createAcpRuntime(deps);
  deps.runtime.registerEngine(engine);
  for (const c of controllers) deps.manager.register(c);
  // One module runs several clients: whenever the setting changes, the ones switched off go.
  deps.manager.onSync((on) => engine.stopDisallowed(on));
}
