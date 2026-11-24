import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Settings } from '../../../shared/types.ts';
import { ConsoleDecoder } from '../../codepage.ts';
import { killTree, resolveShell, shellEnv } from '../native/tools/shell.ts';
import type { ShellInfo } from '../native/tools/shell.ts';
import { resolveCli, spawnCli } from '../proc.ts';
import { isWindows, newId, stripAnsi } from '../../util.ts';

// The client side of ACP `terminal/*`: commands an agent asks us to run on its behalf.

export interface TerminalExit {
  exitCode: number | null;
  signal: string | null;
}

interface Terminal {
  id: string;
  sessionId: string;
  proc: ChildProcess;
  text: string;
  bytes: number;
  limit: number;
  truncated: boolean;
  exit?: TerminalExit;
  waiters: ((e: TerminalExit) => void)[];
  listeners: Set<(chunk: string) => void>;
  exitListeners: Set<(e: TerminalExit) => void>;
}

export interface CreateTerminalParams {
  sessionId: string;
  command: string;
  args?: string[];
  env?: { name: string; value: string }[];
  cwd?: string | null;
  outputByteLimit?: number | null;
}

const DEFAULT_LIMIT = 1024 * 1024;

function quote(shell: ShellInfo, parts: string[]): string {
  if (shell.kind === 'powershell') return `& ${parts.map((p) => `'${p.replace(/'/g, "''")}'`).join(' ')}`;
  if (shell.kind === 'cmd') return parts.map((p) => (/[\s&()^|<>"]/.test(p) ? `"${p.replace(/"/g, '""')}"` : p)).join(' ');
  return parts.map((p) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, `'\\''`)}'`)).join(' ');
}

/** Drop bytes from the front until `text` fits `limit`, without splitting a character. */
function tail(text: string, limit: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= limit) return text;
  let start = buf.length - limit;
  // Skip UTF-8 continuation bytes so the cut lands on a character boundary.
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start++;
  return buf.subarray(start).toString('utf8');
}

export class TerminalManager {
  private terminals = new Map<string, Terminal>();

  create(p: CreateTerminalParams, opts: { settings: Settings; cwd: string }): string {
    const env: Record<string, string> = {};
    for (const e of p.env ?? []) if (e && typeof e.name === 'string') env[e.name] = String(e.value ?? '');
    const cwd = p.cwd || opts.cwd;
    const base = { cwd, env: shellEnv(env), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe'], detached: !isWindows };
    const args = (p.args ?? []).map(String);
    const shell = resolveShell(opts.settings);
    let proc: ChildProcess;
    // An explicit argument list names a program; a bare string is a command line for the shell.
    const cli = args.length ? resolveCli(p.command) : undefined;
    if (cli) proc = spawnCli(cli, args, base);
    else proc = spawn(shell.path, shell.argv(args.length ? quote(shell, [p.command, ...args]) : p.command), { ...base, windowsVerbatimArguments: shell.kind === 'cmd' });

    const limit = typeof p.outputByteLimit === 'number' && p.outputByteLimit > 0 ? Math.floor(p.outputByteLimit) : DEFAULT_LIMIT;
    const t: Terminal = { id: newId('term'), sessionId: p.sessionId, proc, text: '', bytes: 0, limit, truncated: false, waiters: [], listeners: new Set(), exitListeners: new Set() };
    // UTF-8, or the console code page where Windows programs write in it (ping, dir…).
    const decoders = [new ConsoleDecoder(), new ConsoleDecoder()];
    const emit = (text: string) => {
      const s = stripAnsi(text).replace(/\r\n/g, '\n');
      if (!s) return;
      t.text += s;
      t.bytes += Buffer.byteLength(s);
      // Trim lazily; `output()` enforces the exact limit.
      if (t.bytes > t.limit * 2 + 8192) this.trim(t);
      for (const fn of t.listeners) fn(s);
    };
    proc.stdout?.on('data', (chunk: Buffer) => emit(decoders[0].decode(chunk)));
    proc.stderr?.on('data', (chunk: Buffer) => emit(decoders[1].decode(chunk)));
    const finish = (exit: TerminalExit) => {
      if (t.exit) return;
      for (const d of decoders) emit(d.end());
      t.exit = exit;
      for (const w of t.waiters.splice(0)) w(exit);
      for (const fn of t.exitListeners) fn(exit);
    };
    proc.on('error', (e) => {
      const msg = `Failed to start: ${e.message}\n`;
      t.text += msg;
      t.bytes += Buffer.byteLength(msg);
      for (const fn of t.listeners) fn(msg);
      finish({ exitCode: null, signal: null });
    });
    proc.on('close', (code, signal) => finish({ exitCode: code, signal: signal ?? null }));
    this.terminals.set(t.id, t);
    return t.id;
  }

  private trim(t: Terminal): void {
    if (t.bytes <= t.limit) return;
    t.text = tail(t.text, t.limit);
    t.bytes = Buffer.byteLength(t.text);
    t.truncated = true;
  }

  has(id: string): boolean {
    return this.terminals.has(id);
  }

  output(id: string): { output: string; truncated: boolean; exitStatus?: TerminalExit | null } | undefined {
    const t = this.terminals.get(id);
    if (!t) return undefined;
    this.trim(t);
    return { output: t.text, truncated: t.truncated, exitStatus: t.exit ?? null };
  }

  waitForExit(id: string): Promise<TerminalExit> | undefined {
    const t = this.terminals.get(id);
    if (!t) return undefined;
    if (t.exit) return Promise.resolve(t.exit);
    return new Promise((resolve) => t.waiters.push(resolve));
  }

  kill(id: string): boolean {
    const t = this.terminals.get(id);
    if (!t) return false;
    if (!t.exit) killTree(t.proc);
    return true;
  }

  /** Stop the command if needed and forget the terminal. */
  release(id: string): boolean {
    const t = this.terminals.get(id);
    if (!t) return false;
    if (!t.exit) killTree(t.proc);
    this.terminals.delete(id);
    return true;
  }

  /** Is a command of one of these sessions still running? */
  running(sessionIds: Iterable<string>): boolean {
    const ids = new Set(sessionIds);
    for (const t of this.terminals.values()) if (!t.exit && ids.has(t.sessionId)) return true;
    return false;
  }

  releaseSession(sessionId: string): void {
    for (const t of [...this.terminals.values()]) if (t.sessionId === sessionId) this.release(t.id);
  }

  releaseAll(): void {
    for (const id of [...this.terminals.keys()]) this.release(id);
  }

  /**
   * Follow a terminal's output (for showing it inside a tool row).
   * Returns the text so far and a function that stops following.
   */
  follow(id: string, onChunk: (chunk: string) => void, onExit: (e: TerminalExit) => void): { text: string; exit?: TerminalExit; stop(): void } | undefined {
    const t = this.terminals.get(id);
    if (!t) return undefined;
    t.listeners.add(onChunk);
    t.exitListeners.add(onExit);
    return {
      text: t.text,
      exit: t.exit,
      stop: () => {
        t.listeners.delete(onChunk);
        t.exitListeners.delete(onExit);
      },
    };
  }
}
