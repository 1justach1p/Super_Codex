import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ID, Settings } from '../../../../shared/types.ts';
import { ConsoleDecoder } from '../../../codepage.ts';
import { APP_ROOT } from '../../../paths.ts';
import { firstExisting, isWindows, newId, stripAnsi, which } from '../../../util.ts';

export interface ShellInfo {
  kind: 'bash' | 'powershell' | 'cmd' | 'sh';
  path: string;
  /** Human-readable name used in prompts and tool descriptions. */
  label: string;
  argv(command: string): string[];
}

let cached: { key: string; shell: ShellInfo } | undefined;

function findGitBash(): string | undefined {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const direct = firstExisting([
    path.join(pf, 'Git', 'bin', 'bash.exe'),
    path.join(pf86, 'Git', 'bin', 'bash.exe'),
    local && path.join(local, 'Programs', 'Git', 'bin', 'bash.exe'),
    path.join(pf, 'Git', 'usr', 'bin', 'bash.exe'),
  ]);
  if (direct) return direct;
  // `bash.exe` in System32 is the WSL launcher, which runs commands in a different filesystem view.
  const onPath = which('bash');
  if (onPath && !/\\windows\\system32\\/i.test(onPath)) return onPath;
  const git = which('git');
  if (git) {
    const guess = firstExisting([path.resolve(path.dirname(git), '..', 'bin', 'bash.exe'), path.resolve(path.dirname(git), '..', '..', 'bin', 'bash.exe')]);
    if (guess) return guess;
  }
  return undefined;
}

export function resolveShell(settings: Pick<Settings, 'shell'>): ShellInfo {
  if (cached && cached.key === settings.shell) return cached.shell;
  let shell: ShellInfo | undefined;
  const powershell = (): ShellInfo => {
    const exe = which('pwsh') ?? which('powershell') ?? 'powershell.exe';
    return {
      kind: 'powershell',
      path: exe,
      label: /pwsh/i.test(exe) ? 'PowerShell 7 (pwsh)' : 'Windows PowerShell',
      argv: (c) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $ProgressPreference='SilentlyContinue'; ${c}`],
    };
  };
  const bash = (exe: string): ShellInfo => ({ kind: 'bash', path: exe, label: isWindows ? 'Git Bash (bash)' : 'bash', argv: (c) => ['-c', c] });
  if (isWindows) {
    const gitBash = settings.shell === 'auto' || settings.shell === 'bash' ? findGitBash() : undefined;
    // With `/s`, cmd.exe strips the first and the last quote of the line: the outer pair keeps a
    // command that itself starts with a quote (`"C:\Program Files\…\node.exe" -v`) intact.
    if (settings.shell === 'cmd') shell = { kind: 'cmd', path: process.env.ComSpec || 'cmd.exe', label: 'cmd.exe', argv: (c) => ['/d', '/s', '/c', `"${c}"`] };
    else if (settings.shell === 'powershell') shell = powershell();
    else shell = gitBash ? bash(gitBash) : powershell();
  } else {
    const exe = settings.shell === 'bash' ? (which('bash') ?? '/bin/bash') : (process.env.SHELL && fs.existsSync(process.env.SHELL) ? process.env.SHELL : (which('bash') ?? '/bin/sh'));
    shell = /bash|zsh/.test(exe) ? { kind: 'bash', path: exe, label: path.basename(exe), argv: (c) => ['-c', c] } : { kind: 'sh', path: exe, label: path.basename(exe), argv: (c) => ['-c', c] };
  }
  cached = { key: settings.shell, shell };
  return shell;
}

/** Let go of a process's pipes, so nothing waits for programs that still hold them open. */
function destroyStdio(proc: ChildProcess): void {
  proc.stdin?.destroy();
  proc.stdout?.destroy();
  proc.stderr?.destroy();
}

// A thread may already have unregistered the job while its process group is still
// in the grace period. Shutdown must wait for that group too, without double-signalling it.
const pendingKills = new Map<ChildProcess, Promise<void>>();

/**
 * Stop a process and everything it started, also when the shell itself has already exited and
 * only programs it left running (which may hold its output pipes open) remain.
 */
export function killTree(proc: ChildProcess): void {
  if (!proc.pid || pendingKills.has(proc)) return;
  const alive = proc.exitCode === null && proc.signalCode === null;
  if (isWindows) {
    if (alive) {
      try {
        spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      } catch {
        proc.kill();
      }
    } else {
      // The children of a process that is gone cannot be found from it (and its id may already
      // belong to another program): release the pipes they hold instead.
      destroyStdio(proc);
    }
    return;
  }
  // The shell leads its own process group (`detached`), which lives on while any member does.
  const pgid = proc.pid;
  try {
    process.kill(-pgid, 'SIGTERM');
  } catch {
    if (!alive) return;
    proc.kill('SIGTERM');
  }
  const pending = new Promise<void>((resolve) => {
    setTimeout(() => {
      try {
        process.kill(-pgid, 'SIGKILL');
      } catch {
        if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      } finally {
        pendingKills.delete(proc);
        resolve();
      }
    }, 2000);
  });
  pendingKills.set(proc, pending);
}

/**
 * How long the output of a command may keep coming after its shell exited. Programs it started
 * in the background inherit the output pipes, and waiting for those to close could take forever.
 */
const DRAIN_MS = 2000;

export function shellEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    TERM: 'dumb',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GIT_EDITOR: 'true',
    EDITOR: 'true',
    CI: process.env.CI ?? '',
    PYTHONIOENCODING: 'utf-8',
    PYTHONUTF8: '1',
    SUPER_CODEX: '1',
    ...extra,
  };
}

/** Bounded text buffer that keeps the head and the tail of very long output. */
export class OutputBuffer {
  private head = '';
  private tail = '';
  private dropped = 0;
  total = 0;
  private readonly headMax: number;
  private readonly tailMax: number;
  constructor(max = 400_000) {
    this.headMax = Math.floor(max * 0.4);
    this.tailMax = max - this.headMax;
  }
  push(s: string): void {
    this.total += s.length;
    if (this.head.length < this.headMax) {
      const room = this.headMax - this.head.length;
      this.head += s.slice(0, room);
      s = s.slice(room);
    }
    if (!s) return;
    this.tail += s;
    if (this.tail.length > this.tailMax) {
      this.dropped += this.tail.length - this.tailMax;
      this.tail = this.tail.slice(this.tail.length - this.tailMax);
    }
  }
  toString(): string {
    return this.dropped ? `${this.head}\n…[${this.dropped} characters omitted]…\n${this.tail}` : this.head + this.tail;
  }
  get length(): number {
    return this.total;
  }
}

export interface RunOptions {
  command: string;
  cwd: string;
  shell: ShellInfo;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (chunk: string) => void;
  env?: Record<string, string | undefined>;
}

export interface RunResult {
  exitCode: number | null;
  output: string;
  timedOut: boolean;
  aborted: boolean;
  signal?: string | null;
  durationMs: number;
}

function start(opts: RunOptions): ChildProcess {
  return spawn(opts.shell.path, opts.shell.argv(opts.command), {
    cwd: opts.cwd,
    // cmd.exe looks for `git` in the current folder before the PATH: a `git.bat` in a project would
    // run in place of a command let through as read-only (`.\gradlew` still works).
    env: opts.shell.kind === 'cmd' ? shellEnv({ NoDefaultCurrentDirectoryInExePath: '1', ...opts.env }) : shellEnv(opts.env),
    windowsHide: true,
    // A closed stdin makes prompts fail fast instead of hanging the turn.
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: !isWindows,
    windowsVerbatimArguments: opts.shell.kind === 'cmd',
  });
}

/** Run a command to completion, streaming output as it arrives. */
export function runCommand(opts: RunOptions): Promise<RunResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const buf = new OutputBuffer();
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let proc: ChildProcess;
    try {
      proc = start(opts);
    } catch (e) {
      resolve({ exitCode: null, output: `Failed to start shell: ${(e as Error).message}`, timedOut: false, aborted: false, durationMs: 0 });
      return;
    }
    // UTF-8, or the console code page where Windows programs write in it (ping, dir…).
    const decOut = new ConsoleDecoder();
    const decErr = new ConsoleDecoder();
    const emit = (text: string) => {
      const s = stripAnsi(text).replace(/\r\n/g, '\n');
      if (!s) return;
      buf.push(s);
      opts.onOutput?.(s);
    };
    proc.stdout?.on('data', (chunk: Buffer) => emit(decOut.decode(chunk)));
    proc.stderr?.on('data', (chunk: Buffer) => emit(decErr.decode(chunk)));

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          killTree(proc);
        }, opts.timeoutMs)
      : undefined;
    const onAbort = () => {
      aborted = true;
      killTree(proc);
    };
    if (opts.signal?.aborted) onAbort();
    else opts.signal?.addEventListener('abort', onAbort, { once: true });

    let drain: NodeJS.Timeout | undefined;
    const finish = (code: number | null, sig: string | null, extra = '') => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (drain) clearTimeout(drain);
      opts.signal?.removeEventListener('abort', onAbort);
      emit(decOut.end());
      emit(decErr.end());
      if (extra) buf.push(extra);
      resolve({ exitCode: code, output: buf.toString(), timedOut, aborted, signal: sig, durationMs: Date.now() - t0 });
    };
    proc.on('error', (e) => finish(null, null, `\nFailed to run command: ${e.message}`));
    // `close` waits for the output pipes, which programs left running in the background may hold.
    proc.on('exit', (code, sig) => {
      drain = setTimeout(() => {
        destroyStdio(proc);
        finish(code, sig);
      }, DRAIN_MS);
    });
    proc.on('close', (code, sig) => finish(code, sig));
  });
}

// ───────────── Background jobs ─────────────

export interface Job {
  id: string;
  threadId: ID;
  command: string;
  cwd: string;
  proc: ChildProcess;
  buf: OutputBuffer;
  /** Text not yet returned to the model by `job output`. */
  unread: string;
  exitCode: number | null | undefined;
  startedAt: number;
  endedAt?: number;
  onExit: ((job: Job) => void)[];
  onOutput?: (chunk: string) => void;
  /** Stopped on purpose (by the agent, the user or at shutdown) rather than ending by itself. */
  killed?: boolean;
}

const jobs = new Map<string, Job>();

/** Ended jobs kept per thread (with their output) for the model to read back. */
const KEEP_ENDED_JOBS = 20;

/** Forget the oldest ended jobs of a thread beyond the ones kept. */
function pruneEndedJobs(threadId: ID): void {
  const ended = jobsForThread(threadId).filter((j) => j.exitCode !== undefined);
  for (const j of ended.slice(0, Math.max(0, ended.length - KEEP_ENDED_JOBS))) jobs.delete(j.id);
}

export function startJob(threadId: ID, opts: RunOptions): Job {
  const proc = start(opts);
  const job: Job = { id: newId('job').replace('job_', 'bg_'), threadId, command: opts.command, cwd: opts.cwd, proc, buf: new OutputBuffer(), unread: '', exitCode: undefined, startedAt: Date.now(), onExit: [], onOutput: opts.onOutput };
  const decOut = new ConsoleDecoder();
  const decErr = new ConsoleDecoder();
  const emit = (text: string) => {
    const s = stripAnsi(text).replace(/\r\n/g, '\n');
    if (!s) return;
    job.buf.push(s);
    job.unread = (job.unread + s).slice(-200_000);
    job.onOutput?.(s);
  };
  proc.stdout?.on('data', (chunk: Buffer) => emit(decOut.decode(chunk)));
  proc.stderr?.on('data', (chunk: Buffer) => emit(decErr.decode(chunk)));
  let drain: NodeJS.Timeout | undefined;
  const done = (code: number | null) => {
    if (job.exitCode !== undefined) return;
    if (drain) clearTimeout(drain);
    emit(decOut.end());
    emit(decErr.end());
    job.exitCode = code;
    job.endedAt = Date.now();
    // A copy: listeners may remove themselves while they are called.
    for (const fn of [...job.onExit]) fn(job);
  };
  proc.on('error', (e) => {
    job.buf.push(`\nFailed to run command: ${e.message}`);
    done(null);
  });
  // As in `runCommand`: what the job left running must not keep it "running" forever.
  proc.on('exit', (code) => {
    drain = setTimeout(() => {
      destroyStdio(proc);
      done(code);
    }, DRAIN_MS);
  });
  proc.on('close', (code) => done(code));
  pruneEndedJobs(threadId);
  jobs.set(job.id, job);
  return job;
}

export function getJob(id: string): Job | undefined {
  return jobs.get(id);
}

export function jobsForThread(threadId: ID): Job[] {
  return [...jobs.values()].filter((j) => j.threadId === threadId);
}

export function killJob(id: string): boolean {
  const j = jobs.get(id);
  if (!j || j.exitCode !== undefined) return false;
  j.killed = true;
  killTree(j.proc);
  return true;
}

export function killThreadJobs(threadId: ID): void {
  for (const j of jobsForThread(threadId)) {
    j.killed = true;
    if (j.exitCode === undefined) killTree(j.proc);
    jobs.delete(j.id);
  }
}

export async function killAllJobs(): Promise<void> {
  for (const j of jobs.values()) {
    j.killed = true;
    if (j.exitCode === undefined) killTree(j.proc);
  }
  jobs.clear();
  while (pendingKills.size) await Promise.all(pendingKills.values());
}

// ───────────── ripgrep discovery ─────────────

let rgPath: string | null | undefined;

/** ripgrep from PATH, or the copy vendored inside the Codex CLI package. */
export function findRipgrep(): string | null {
  if (rgPath !== undefined) return rgPath;
  const onPath = which('rg');
  // Shell functions/aliases are not executables; make sure we really have a binary.
  if (onPath && fs.existsSync(onPath)) return (rgPath = onPath);
  const exe = isWindows ? 'rg.exe' : 'rg';
  const roots = [path.join(APP_ROOT, 'node_modules', '@openai'), path.join(os.homedir(), '.codex')];
  for (const root of roots) {
    const hit = findFile(root, exe, 6);
    if (hit) return (rgPath = hit);
  }
  return (rgPath = null);
}

function findFile(dir: string, name: string, depth: number): string | undefined {
  if (depth < 0) return undefined;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const e of entries) if (e.isFile() && e.name === name) return path.join(dir, e.name);
  for (const e of entries) {
    if (!e.isDirectory() || e.name === 'node_modules') continue;
    const hit = findFile(path.join(dir, e.name), name, depth - 1);
    if (hit) return hit;
  }
  return undefined;
}
