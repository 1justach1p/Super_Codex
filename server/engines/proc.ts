import { spawn } from 'node:child_process';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Settings } from '../../shared/types.ts';
import { APP_ROOT } from '../paths.ts';
import { errMessage, isWindows, which } from '../util.ts';
import { killTree } from './native/tools/shell.ts';

// Helpers shared by the engines that drive an official CLI as a child process.

export interface ResolvedCli {
  file: string;
  /** Arguments that must precede the caller's own (e.g. the script path when run through node). */
  prefix: string[];
  /** The path the command resolved to, for display. */
  resolved: string;
  /** A batch file run through cmd.exe (`file`), whose command line needs cmd's own quoting. */
  viaCmd?: string;
}

/** Characters cmd.exe treats specially (the set cross-spawn escapes). */
const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/**
 * One argument for a batch file started through `cmd /s /c`: quoted for the program the batch
 * runs, then caret-escaped twice (once for this command line, once more for the batch's `%*`).
 */
function cmdArg(arg: string): string {
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1');
}

/**
 * Locate a CLI and work out how to start it without a shell.
 * On Windows, npm installs `.cmd` shims that Node refuses to spawn directly; we read the shim
 * to find the JavaScript entry point and run that with our own Node instead.
 */
/** CLIs that are not on PATH but ship inside their vendor's desktop app, under another file name. */
function bundledCli(command: string): string | undefined {
  const name = path.basename(command).toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
  const candidates: string[] = [];
  const localAppData = process.env.LOCALAPPDATA;
  if (name === 'opencode' && isWindows && localAppData) candidates.push(path.join(localAppData, 'Programs', '@opencode-aidesktop', 'resources', 'opencode-cli.exe'));
  return candidates.find((c) => fs.existsSync(c));
}

const SHIM_JS = /\.(?:c?js|mjs)$/i;

/**
 * The script (relative to the shim's folder) a `.cmd` shim runs with Node. The line that passes the
 * arguments on (`%*`) decides: Node's own `npm.cmd` / `npx.cmd` first run `npm-prefix.js` to find
 * the prefix, and name their scripts through variables (`SET "NPX_CLI_JS=%~dp0\…\npx-cli.js"`).
 */
export function shimScript(text: string): string | undefined {
  const vars = new Map<string, string>();
  for (const m of text.matchAll(/^\s*SET\s+"?([A-Za-z_][\w]*)=%(?:~dp0|dp0%)\\?([^"\r\n]+?)"?\s*$/gim)) vars.set(m[1].toUpperCase(), m[2]);
  for (const line of text.split(/\r?\n/).filter((l) => l.includes('%*'))) {
    for (const q of line.matchAll(/"([^"]+)"/g)) {
      const direct = /^%(?:~dp0|dp0%)\\?(.+)$/i.exec(q[1]);
      if (direct && SHIM_JS.test(direct[1])) return direct[1];
      const named = /^%([A-Za-z_]\w*)%$/.exec(q[1]);
      const value = named && vars.get(named[1].toUpperCase());
      if (value && SHIM_JS.test(value)) return value;
    }
  }
  // Older or hand-written shims: the first script named after the shim's folder.
  const m = text.match(/"%(?:~dp0|dp0%)\\?([^"]+?\.(?:c?js|mjs))"/i) ?? text.match(/%~dp0\\?([^\s"]+?\.(?:c?js|mjs))/i);
  return m?.[1];
}

export function resolveCli(command: string, extraDirs: string[] = []): ResolvedCli | undefined {
  const local = path.join(APP_ROOT, 'node_modules', '.bin');
  const found = path.isAbsolute(command) && fs.existsSync(command) ? command : (which(command, [...extraDirs, local]) ?? bundledCli(command));
  if (!found) return undefined;
  if (!isWindows) return { file: found, prefix: [], resolved: found };
  const ext = path.extname(found).toLowerCase();
  if (ext === '.exe' || ext === '.com') return { file: found, prefix: [], resolved: found };
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return { file: process.execPath, prefix: [found], resolved: found };
  // npm shim (`foo.cmd`, or the extensionless sh script next to it).
  const cmdFile = ext === '.cmd' || ext === '.bat' ? found : fs.existsSync(`${found}.cmd`) ? `${found}.cmd` : undefined;
  if (cmdFile) {
    try {
      const text = fs.readFileSync(cmdFile, 'utf8');
      const rel = shimScript(text);
      if (rel) {
        const script = path.resolve(path.dirname(cmdFile), rel);
        if (fs.existsSync(script)) return { file: process.execPath, prefix: [script], resolved: script };
      }
      const exe = text.match(/"%(?:~dp0|dp0%)\\?([^"]+?\.exe)"/i);
      if (exe) {
        const target = path.resolve(path.dirname(cmdFile), exe[1]);
        if (fs.existsSync(target)) return { file: target, prefix: [], resolved: target };
      }
    } catch {
      /* fall through to the shell */
    }
    // Last resort: let cmd.exe interpret the shim.
    return { file: process.env.ComSpec || 'cmd.exe', prefix: ['/d', '/s', '/c', cmdFile], resolved: cmdFile, viaCmd: cmdFile };
  }
  return { file: found, prefix: [], resolved: found };
}

export function spawnCli(cli: ResolvedCli, args: string[], opts: SpawnOptions = {}): ChildProcess {
  if (cli.viaCmd) {
    // cmd.exe parses the command line itself: escape every part, and wrap the whole in one more
    // pair of quotes for `/s` to strip (otherwise a path with spaces is cut at its first quote).
    const line = [cli.viaCmd.replace(CMD_META, '^$1'), ...args.map(cmdArg)].join(' ');
    return spawn(cli.file, ['/d', '/s', '/c', `"${line}"`], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], ...opts, windowsVerbatimArguments: true });
  }
  // killTree targets a process group on POSIX. Include short-lived probes and app-servers
  // as well as interactive agents: any of them can run through a launcher.
  return spawn(cli.file, [...cli.prefix, ...args], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], detached: !isWindows, ...opts });
}

/** Also reap descendants that closed their pipes before the launcher exited. Don't schedule
 * killTree's escalation timer for a process group which is already gone. */
function stopCli(proc: ChildProcess): void {
  if (!isWindows && proc.pid && (proc.exitCode !== null || proc.signalCode)) {
    try {
      process.kill(-proc.pid, 0);
    } catch {
      return; // no remaining process group
    }
  }
  killTree(proc);
}

/** Even a descendant that detached from our process group may still hold the pipes. */
function drainTimeout(proc: ChildProcess, finish: () => void): NodeJS.Timeout {
  // Keep the deadline referenced: there may be pending requests but no other live handles.
  return setTimeout(() => {
    finish();
    proc.stdin?.destroy();
    proc.stdout?.destroy();
    proc.stderr?.destroy();
  }, 2000);
}

/** Run a CLI briefly and capture its output (version checks and the like). */
export function runCli(cli: ResolvedCli, args: string[], opts: { timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    let out = '';
    let err = '';
    let proc: ChildProcess;
    try {
      proc = spawnCli(cli, args, { env: opts.env, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, out: '', err: errMessage(e) });
      return;
    }
    let settled = false;
    let stopping = false;
    let drain: NodeJS.Timeout | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      stopCli(proc);
    };
    const done = (r: { code: number | null; out: string; err: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      if (!isWindows) stop();
      resolve(r);
    };
    // A wrapper (cmd.exe, a Node launcher) must not leave the real program running.
    const timer = setTimeout(stop, opts.timeoutMs ?? 15_000);
    proc.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    proc.stderr?.setEncoding('utf8').on('data', (d: string) => (err += d));
    proc.on('error', (e) => done({ code: null, out, err: err + e.message }));
    proc.on('close', (code) => done({ code, out, err }));
    // A child that inherited the pipes can hold them open after the process itself has gone, so
    // 'close' may never come: give the output a moment to drain, then answer with what arrived.
    proc.once('exit', (code) => {
      if (settled) return;
      drain = drainTimeout(proc, () => {
        stop();
        done({ code, out, err });
      });
    });
  });
}

/** An explicit provider route takes precedence over the app and inherited proxy variables. */
export function providerProxyEnv(proxy?: string): Record<string, string | undefined> {
  if (!proxy || proxy === 'auto') return {};
  const vars = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
  const extra: Record<string, string | undefined> = Object.fromEntries(vars.map((v) => [v, undefined]));
  if (proxy !== 'direct') {
    extra.NO_PROXY = extra.no_proxy = undefined;
    extra.HTTP_PROXY = extra.HTTPS_PROXY = proxy;
  }
  return extra;
}

/**
 * Environment for a child CLI: the user's environment, minus the variables matching `strip`,
 * with the app's proxy setting applied and `extra` on top (undefined removes a variable).
 */
export function childEnv(settings: Settings, extra: Record<string, string | undefined> = {}, strip: RegExp[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || strip.some((re) => re.test(isWindows ? k.toUpperCase() : k))) continue;
    env[k] = v;
  }
  const proxy = settings.proxy.mode === 'none' ? 'direct' : settings.proxy.mode === 'custom' ? settings.proxy.url : undefined;
  const overrides = { ...providerProxyEnv(proxy), ...extra };
  if (isWindows) {
    // Windows resolves names case-insensitively; the JS object passed to spawn does not.
    const replaced = new Set(Object.keys(overrides).map((key) => key.toUpperCase()));
    for (const key of Object.keys(env)) if (replaced.has(key.toUpperCase())) delete env[key];
  }
  for (const [k, v] of Object.entries(overrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.data = data;
  }
}

export interface RpcPeerOptions {
  name: string;
  /** Add `"jsonrpc": "2.0"` to outgoing messages (ACP requires it; the Codex app-server omits it). */
  jsonrpc?: boolean;
  onNotification(method: string, params: any): void;
  /** Requests initiated by the child; the returned value becomes the result, a thrown RpcError the error. */
  onRequest(method: string, params: any): Promise<unknown> | unknown;
  onExit(code: number | null, stderrTail: string): void;
  onStderr?(line: string): void;
}

/**
 * Protocol trace for working out what an agent really sends: set `SUPER_CODEX_RPC_TRACE` to a
 * file path and every message to and from the official CLIs is appended to it, one per line.
 * Credentials never reach the file, and long strings are cut, so it stays readable.
 */
const TRACE_FILE = process.env.SUPER_CODEX_RPC_TRACE?.trim() || '';
const SECRET_KEY = /api[-_]?key|authori[sz]ation|secret|passw(or)?d|cookie|credential|token/i;
/** Token *counts* (`inputTokens`, `max_tokens`) are numbers, not secrets. */
const isCount = (key: string, value: unknown) => typeof value === 'number' && /tokens$/i.test(key);

/** `sent` is true for what goes to the agent: only there does `_meta` carry an API key. */
export function redactForTrace(value: unknown, sent = false, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 600 ? `${value.slice(0, 600)}… (${value.length} chars)` : value;
  if (value === null || typeof value !== 'object') return value;
  if (depth > 12) return '…';
  if (Array.isArray(value)) {
    const shown = value.slice(0, 40).map((v) => redactForTrace(v, sent, depth + 1));
    return value.length > 40 ? [...shown, `… (${value.length} items)`] : shown;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    // `env` holds a launch environment; `_meta` is where an API key travels during `authenticate`.
    const secret = (SECRET_KEY.test(k) && !isCount(k, v)) || k === 'env' || (sent && k === '_meta');
    if (secret) out[k] = v === undefined || v === null ? v : '[redacted]';
    else out[k] = redactForTrace(v, sent, depth + 1);
  }
  return out;
}

function trace(name: string, dir: '>' | '<', msg: unknown): void {
  if (!TRACE_FILE) return;
  try {
    fs.appendFileSync(TRACE_FILE, `${new Date().toISOString()} ${name} ${dir} ${JSON.stringify(redactForTrace(msg, dir === '>'))}\n`);
  } catch {
    /* a trace must never break the conversation */
  }
}

/** Newline-delimited JSON-RPC 2.0 over a child process's stdio, in both directions. */
export class RpcPeer {
  private nextId = 1;
  private pending = new Map<number | string, { resolve(v: any): void; reject(e: Error): void; timer?: NodeJS.Timeout; method: string }>();
  private buf = '';
  private stderrTail = '';
  private closed = false;
  private closing?: NodeJS.Timeout;
  private stopped = false;
  readonly proc: ChildProcess;
  private readonly opts: RpcPeerOptions;

  constructor(proc: ChildProcess, opts: RpcPeerOptions) {
    this.proc = proc;
    this.opts = opts;
    const dec = new TextDecoder('utf-8');
    proc.stdout?.on('data', (chunk: Buffer) => {
      this.buf += dec.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (line) this.handleLine(line);
      }
    });
    proc.stderr?.on('data', (chunk: Buffer) => {
      const s = chunk.toString('utf8');
      this.stderrTail = (this.stderrTail + s).slice(-4000);
      if (opts.onStderr) for (const l of s.split(/\r?\n/)) if (l.trim()) opts.onStderr(l);
    });
    let drain: NodeJS.Timeout | undefined;
    const end = (code: number | null) => {
      if (this.closed) return;
      clearTimeout(drain);
      clearTimeout(this.closing);
      this.closed = true;
      if (!isWindows) this.stop();
      for (const p of this.pending.values()) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new Error(`${opts.name} exited${code === null ? '' : ` with code ${code}`} while waiting for ${p.method}${this.stderrTail.trim() ? `: ${this.stderrTail.trim().split('\n').slice(-3).join(' | ')}` : ''}`));
      }
      this.pending.clear();
      opts.onExit(code, this.stderrTail);
    };
    proc.on('error', (e) => {
      this.stderrTail += `\n${e.message}`;
      end(null);
    });
    proc.on('close', (code) => end(code));
    // A child that inherited stdout can keep the pipe open after the agent itself crashed, and then
    // 'close' never comes: let what is already in the pipe arrive, then end anyway (once).
    proc.once('exit', (code) => {
      if (this.closed) return;
      drain = drainTimeout(proc, () => {
        this.stop();
        end(code);
      });
    });
    proc.stdin?.on('error', () => {});
  }

  get alive(): boolean {
    return !this.closed && !this.closing && this.proc.exitCode === null && !this.proc.signalCode;
  }

  private handleLine(line: string): void {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      // Some CLIs print banners on stdout before speaking the protocol.
      this.opts.onStderr?.(line);
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    trace(this.opts.name, '<', msg);
    if (msg.method !== undefined) {
      if (msg.id !== undefined && msg.id !== null) {
        Promise.resolve()
          .then(() => this.opts.onRequest(msg.method, msg.params))
          .then((result) => this.write({ id: msg.id, result: result ?? null }))
          .catch((e) => this.write({ id: msg.id, error: { code: e instanceof RpcError ? e.code : -32603, message: errMessage(e), data: e instanceof RpcError ? e.data : undefined } }));
      } else {
        try {
          this.opts.onNotification(msg.method, msg.params);
        } catch (e) {
          console.error(`[${this.opts.name}] notification handler failed:`, errMessage(e));
        }
      }
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (p.timer) clearTimeout(p.timer);
    if (msg.error) p.reject(new RpcError(msg.error.code ?? -32000, msg.error.message ?? 'Request failed', msg.error.data));
    else p.resolve(msg.result);
  }

  private write(msg: Record<string, unknown>): void {
    if (!this.alive || !this.proc.stdin?.writable) return;
    trace(this.opts.name, '>', msg);
    this.proc.stdin.write(JSON.stringify(this.opts.jsonrpc ? { jsonrpc: '2.0', ...msg } : msg) + '\n');
  }

  request<T = any>(method: string, params?: unknown, timeoutMs = 0): Promise<T> {
    if (!this.alive) return Promise.reject(new Error(`${this.opts.name} is not running`));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: { resolve(v: any): void; reject(e: Error): void; timer?: NodeJS.Timeout; method: string } = { resolve, reject, method };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`${this.opts.name}: ${method} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.write(params === undefined ? { id, method } : { id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    this.write(params === undefined ? { method } : { method, params });
  }

  private stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    stopCli(this.proc);
  }

  /** Stop the child; pending requests are rejected through the exit handler. */
  close(): void {
    if (!this.alive) return;
    this.closing = setTimeout(() => this.stop(), 1500);
    try {
      this.proc.stdin?.end();
    } catch {
      /* already closed */
    }
  }
}

/** Open a visible console window running a command, for login flows the vendor's CLI drives itself. */
export function openTerminal(cli: ResolvedCli, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv; title?: string } = {}): boolean {
  try {
    if (isWindows) {
      // Inside the window's own cmd a batch file is run as it is, not through a second cmd.exe.
      const parts = cli.viaCmd ? [cli.viaCmd, ...args] : [cli.file, ...cli.prefix, ...args];
      const quoted = parts.map((a) => (/[\s&()^|<>"]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
      // `start` only treats its first argument as the window title when it is quoted.
      const title = `"${(opts.title ?? 'Super Codex').replace(/["%]/g, '')}"`;
      // A `/k` line that starts with a quote and holds more than two loses its first and last quote
      // (two quoted paths would break); a leading `@` (echo off for that command) keeps it whole.
      spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'start', title, 'cmd', '/k', `@${quoted}`], { cwd: opts.cwd, env: opts.env, detached: true, stdio: 'ignore', windowsVerbatimArguments: true }).unref();
      return true;
    }
    const line = [cli.file, ...cli.prefix, ...args].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(' ');
    if (process.platform === 'darwin') {
      spawn('osascript', ['-e', `tell application "Terminal" to do script "${line.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`, '-e', 'tell application "Terminal" to activate'], { detached: true, stdio: 'ignore' }).unref();
      return true;
    }
    for (const term of ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm']) {
      if (!which(term)) continue;
      spawn(term, term === 'gnome-terminal' ? ['--', 'sh', '-c', line] : ['-e', `sh -c ${JSON.stringify(line)}`], { cwd: opts.cwd, env: opts.env, detached: true, stdio: 'ignore' }).unref();
      return true;
    }
  } catch {
    /* report failure below */
  }
  return false;
}
