import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const isWindows = process.platform === 'win32';

export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(9).toString('base64url')}`;
}

export function now(): number {
  return Date.now();
}

export class HttpError extends Error {
  status: number;
  code?: string;
  constructor(status: number, message: string, code?: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function errMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function abortError(message = 'Aborted'): Error {
  const e = new Error(message);
  e.name = 'AbortError';
  return e;
}

export function isAbort(e: unknown): boolean {
  return !!e && typeof e === 'object' && ((e as Error).name === 'AbortError' || (e as { code?: string }).code === 'ABORT_ERR');
}

/** Write a file atomically (temp file + rename), retrying the rename on Windows sharing violations. */
export async function writeFileAtomic(file: string, data: string | Uint8Array, mode?: number): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fh = await fsp.open(tmp, 'wx', mode);
  try {
    await fh.writeFile(data);
    // On disk before it takes the old file's place: after a crash the file is the old one or
    // the new one, never an empty one.
    await fh.sync();
  } catch (e) {
    await fh.close().catch(() => {});
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await fh.close();
  for (let attempt = 0; ; attempt++) {
    try {
      await fsp.rename(tmp, file);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt < 6 && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES')) {
        await sleep(25 * (attempt + 1));
        continue;
      }
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  }
}

export function writeFileAtomicSync(file: string, data: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } catch (e) {
    // (A full disk, say: no half-written temp file is left behind, as in `writeFileAtomic`.)
    try {
      fs.closeSync(fd);
      fs.rmSync(tmp, { force: true });
    } catch {
      /* the error that matters is the write's */
    }
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Never truncate the only good copy when a sharing violation prevents replacement.
    try { fs.unlinkSync(tmp); } catch { /* keep the rename error */ }
    throw e;
  }
}

export async function readJson<T>(file: string, fallback: T): Promise<T> {
  try {
    const txt = await fsp.readFile(file, 'utf8');
    return JSON.parse(txt.replace(/^﻿/, '')) as T;
  } catch (e) {
    if (e instanceof SyntaxError) setAside(file, e);
    else if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return fallback;
  }
}

/**
 * A JSON file that does not parse is moved aside (`<file>.corrupt-<time>`) before the fallback
 * is used: the next save would otherwise overwrite what may still be recovered from it.
 */
function setAside(file: string, e: unknown): void {
  const to = `${file}.corrupt-${Date.now()}`;
  // A failed backup must stop the load, just like a failed read.
  fs.renameSync(file, to);
  console.warn(`[data] ${file} is not valid JSON (${errMessage(e)}); kept as ${to}`);
}

export function readJsonSync<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')) as T;
  } catch (e) {
    if (e instanceof SyntaxError) setAside(file, e);
    else if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    return fallback;
  }
}

/** Timer failures are logged. An explicit flush waits for its write and reports failure to its caller. */
export function debounce(fn: () => void | Promise<void>, ms: number): { (): void; flush(): Promise<void>; pending(): boolean } {
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;
  const run = async () => {
    timer = null;
    // Publish the new tail before awaiting anything: concurrent flushes must queue behind it.
    const task = (running?.catch(() => {}) ?? Promise.resolve()).then(fn);
    running = task;
    try { await task; }
    finally { if (running === task) running = null; }
  };
  const d = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => void run().catch((e) => console.error('[debounce]', errMessage(e))), ms);
    timer.unref?.();
  };
  d.flush = async () => {
    if (timer) {
      clearTimeout(timer);
      await run();
    } else if (running) await running;
  };
  d.pending = () => timer !== null;
  return d;
}

export function expandHome(p: string): string {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * A path the way a POSIX shell on Windows prints it, as the Windows path it stands for. Models
 * copy what `pwd` shows in Git Bash into the file tools: `/c/Users/me` is drive C, and `/tmp`
 * is the user's temp folder (not `C:\tmp`, which the plain resolution would create).
 * Cygwin (`/cygdrive/c`) and WSL (`/mnt/c`) spellings of a drive are understood too.
 * Anything else, and every path on other systems, is returned unchanged.
 */
export function fromShellPath(p: string, platform: NodeJS.Platform = process.platform, tmp: string = os.tmpdir()): string {
  if (platform !== 'win32' || !p.startsWith('/') || p.startsWith('//')) return p;
  const drive = p.match(/^\/(?:(?:cygdrive|mnt)\/)?([a-zA-Z])(?:\/(.*))?$/);
  if (drive) return `${drive[1].toUpperCase()}:\\${(drive[2] ?? '').replace(/\//g, '\\')}`;
  const temp = p.match(/^\/tmp(?:\/(.*))?$/);
  if (temp) return temp[1] ? `${tmp.replace(/[\\/]+$/, '')}\\${temp[1].replace(/\//g, '\\')}` : tmp;
  return p;
}

/** Normalise a path for comparisons (case-insensitive on Windows). */
export function normPath(p: string): string {
  const r = path.resolve(p);
  return isWindows ? r.toLowerCase() : r;
}

function within(base: string, target: string): boolean {
  const rel = path.relative(normPath(base), normPath(target));
  return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

/** Resolve existing ancestors (including junctions) even for files yet to be created. */
function physicalPath(value: string): string {
  const target = path.resolve(value);
  let dir = target;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(dir), path.relative(dir, target));
    } catch (e) {
      // A dangling link exists but has no realpath. It isn't a missing directory.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || dir === path.dirname(dir) || fs.lstatSync(dir, { throwIfNoEntry: false })) throw e;
      dir = path.dirname(dir);
    }
  }
}

export function isInside(parent: string, child: string): boolean {
  if (!within(parent, child)) return false;
  try { return within(physicalPath(parent), physicalPath(child)); } catch { return false; }
}

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

export function truncateMiddle(s: string, max: number, marker = '\n…[truncated]…\n'): { text: string; truncated: boolean } {
  if (s.length <= max) return { text: s, truncated: false };
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return { text: s.slice(0, head) + marker + s.slice(s.length - tail), truncated: true };
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function safeJsonParse<T = unknown>(s: string): T | undefined {
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
}

/** Pick the first existing path. */
export function firstExisting(candidates: (string | undefined | null)[]): string | undefined {
  for (const c of candidates) {
    if (!c) continue;
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/**
 * Locate an executable on PATH (handles PATHEXT on Windows). `skipDirs`: folders on PATH not to
 * look in (e.g. Super Codex's own node_modules/.bin, which `npm start` puts there).
 */
export function which(cmd: string, extraDirs: string[] = [], skipDirs: string[] = []): string | undefined {
  if (path.isAbsolute(cmd) && fs.existsSync(cmd)) return cmd;
  const exts = isWindows ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const key = (d: string) => {
    const p = path.resolve(d).replace(/[\\/]+$/, '');
    return isWindows ? p.toLowerCase() : p;
  };
  const skip = new Set(skipDirs.map(key));
  const dirs = [...extraDirs, ...(process.env.PATH || '').split(path.delimiter)].filter((d) => d && !(skip.size && skip.has(key(d))));
  for (const dir of dirs) {
    for (const ext of isWindows ? ['', ...exts] : exts) {
      const full = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

let ipCache: { at: number; list: string[] } | null = null;

/** This machine's LAN addresses. Asked on every request (Host check, local trust), so cached briefly. */
export function localIPs(): string[] {
  const t = Date.now();
  if (ipCache && t - ipCache.at < 5000) return ipCache.list;
  ipCache = { at: t, list: readLocalIPs() };
  return ipCache.list;
}

function readLocalIPs(): string[] {
  const out: string[] = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.internal || ni.family !== 'IPv4') continue;
      // 198.18.0.0/15 is the benchmark range used by TUN-mode proxies; never a real LAN address.
      if (ni.address.startsWith('198.18.') || ni.address.startsWith('198.19.') || ni.address.startsWith('169.254.')) continue;
      out.push(ni.address);
    }
  }
  // Prefer the usual private ranges first.
  const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
  return out.sort((a, b) => rank(a) - rank(b));
}

export function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.');
}

/** Tiny semaphore for bounding concurrent work. */
export class Semaphore {
  private queue: (() => void)[] = [];
  private active = 0;
  private readonly max: number;
  constructor(max: number) {
    this.max = max;
  }
  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.queue.push(r));
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.queue.shift()?.();
    }
  }
}

export function startOfWeek(ts = Date.now()): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  const day = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - day);
  return d.getTime();
}

export function startOfDay(ts = Date.now()): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g, '');
}

export function firstLine(s: string, max = 200): string {
  const line = s.split(/\r?\n/).find((l) => l.trim().length > 0) ?? '';
  const t = line.trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

export function oneLine(s: string, max = 400): string {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

/**
 * How a command is named in its row: its first line, with an ellipsis when more lines follow
 * (`python3 - <<'PY'…` rather than the whole script run together).
 */
export function commandTitle(s: string, max = 400): string {
  const lines = s
    .split(/\r?\n/)
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const head = lines[0].length > max ? lines[0].slice(0, max - 1) + '…' : lines[0];
  return lines.length > 1 && !head.endsWith('…') ? head + '…' : head;
}
