import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createTwoFilesPatch } from 'diff';
import type { FileDiff, ID, ModelInfo, Settings, TodoEntry } from '../../../../shared/types.ts';
import { dispatcherFor, httpRequest } from '../../../net.ts';
import { dataDir } from '../../../paths.ts';
import { expandHome, fromShellPath, isWindows, normPath, oneLine, toPosix, truncateMiddle } from '../../../util.ts';
import { USER_AGENT } from '../protocols/common.ts';
import { PatchError, applyUpdate, parsePatch } from './patch.ts';
import { findRipgrep, getJob, jobsForThread, killJob, resolveShell, runCommand, startJob } from './shell.ts';
import type { Job } from './shell.ts';

/** A command left running in the background. */
export interface BackgroundInfo {
  jobId: string;
  /** OS process id of the shell running the command. */
  pid?: number;
  /** File that receives the command's output as it runs (readable with the file tools). */
  logFile?: string;
  /** Output produced in the first moments after start. */
  initial?: string;
}

/** What a tool hands back to the agent loop. */
export interface ToolResult {
  output: string;
  isError?: boolean;
  images?: { mediaType: string; path: string }[];
  diffs?: FileDiff[];
  exitCode?: number | null;
  /** Shown in the UI instead of `output` when the model-facing text is not what a person wants to read. */
  display?: string;
  todos?: TodoEntry[];
  explanation?: string;
  /** The tool keeps running after returning (background shell). */
  background?: BackgroundInfo;
}

export interface ToolEnv {
  cwd: string;
  threadId: ID;
  settings: Settings;
  model: ModelInfo;
  signal: AbortSignal;
  /** Live output for the UI while a command runs. */
  onOutput?: (chunk: string) => void;
  /** Invoked when a background job ends. */
  onJobExit?: (job: Job) => void;
}

const MAX_MODEL_OUTPUT = 30_000;
const MAX_READ_LINES = 2000;
const MAX_LINE_CHARS = 2000;
const MAX_DIFF_CHARS = 120_000;
const IMAGE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };

export function resolvePath(env: Pick<ToolEnv, 'cwd'>, p: unknown): string {
  if (typeof p !== 'string' || !p.trim()) throw new ToolError('A file path is required.');
  // What Git Bash prints (`/c/Users/...`, `/tmp/...`) names the same file here as in the shell.
  const s = fromShellPath(expandHome(p.trim()));
  if (s.includes('\0')) throw new ToolError('Invalid path.');
  return path.resolve(env.cwd, s);
}

export class ToolError extends Error {}

function rel(env: Pick<ToolEnv, 'cwd'>, file: string): string {
  const r = path.relative(env.cwd, file);
  return r && !r.startsWith('..') && !path.isAbsolute(r) ? toPosix(r) : file;
}

export function countDiffLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  // A hunk may itself contain lines starting with +++ or ---, even followed by a space.
  const lines = diff.split('\n');
  const hunk = lines.findIndex((line) => line.startsWith('@@ '));
  const first = hunk >= 0 ? hunk + 1 : /^--- [^\n]*\n\+\+\+ /.test(diff) ? 2 : 0;
  for (let i = first; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

function lineCount(text: string): number {
  let count = text && !text.endsWith('\n') ? 1 : 0;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) count++;
  return count;
}

export function makeDiff(file: string, before: string | null, after: string | null, kind: FileDiff['kind'], movedFrom?: string): FileDiff {
  const a = before ?? '';
  const b = after ?? '';
  let added = 0;
  let removed = 0;
  let diff = '';
  if (a.length + b.length > 4_000_000) {
    added = lineCount(b);
    removed = lineCount(a);
    diff = '(diff omitted: file too large)';
  } else {
    diff = createTwoFilesPatch(movedFrom ?? file, file, a, b, '', '', { context: 3 });
    // Drop the two "Index/====" lines the library prepends.
    diff = diff.replace(/^Index:.*\n=+\n/, '');
    ({ added, removed } = countDiffLines(diff));
    if (diff.length > MAX_DIFF_CHARS) diff = diff.slice(0, MAX_DIFF_CHARS) + '\n…(diff truncated)';
  }
  return { path: file, kind, movedFrom, diff, added, removed };
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * A file's text, or null when it does not exist. `strict`: refuse a file that is not UTF-8 (GBK,
 * UTF-16, binary…), since writing back what was read would replace every character it could
 * not decode; the other operations replace the whole file and take it as it is.
 */
async function readText(file: string, strict = true): Promise<string | null> {
  let buf: Buffer;
  try {
    buf = await fsp.readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
  if (strict && looksBinary(buf)) throw new ToolError(`${file} is not UTF-8 text (binary or UTF-16).`);
  try {
    return UTF8.decode(buf);
  } catch {
    if (!strict) return buf.toString('utf8');
    throw new ToolError(`${file} is not UTF-8 text (it may use another encoding such as GBK or UTF-16, or be binary). Changing it here would corrupt the characters that are not UTF-8: change it with a command or script that keeps its encoding.`);
  }
}

function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8192);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// ───────────────────────────── shell ─────────────────────────────

export async function shell(env: ToolEnv, a: { command: string; cwd?: string; timeoutMs?: number; background?: boolean }): Promise<ToolResult> {
  if (typeof a.command !== 'string' || !a.command.trim()) throw new ToolError('`command` must be a non-empty string.');
  const sh = resolveShell(env.settings);
  const cwd = a.cwd ? resolvePath(env, a.cwd) : env.cwd;
  if (!fs.existsSync(cwd)) throw new ToolError(`Working directory does not exist: ${cwd}`);

  if (a.background) {
    // Several harnesses tell the model to read a background command's output file with
    // their file tools, so the output is mirrored to a log file as well as kept in memory.
    const { file: logFile, sink } = openJobLog();
    const job = startJob(env.threadId, {
      command: a.command,
      cwd,
      shell: sh,
      onOutput: (s) => {
        sink?.write(s);
        env.onOutput?.(s);
      },
    });
    if (sink) job.onExit.push(() => sink.end());
    for (const id of jobLogs.keys()) if (!getJob(id)) jobLogs.delete(id);
    if (logFile) jobLogs.set(job.id, logFile);
    // Give fast failures a moment to show up so the model sees them immediately.
    await new Promise((r) => setTimeout(r, 400));
    const early = job.unread;
    job.unread = '';
    if (job.exitCode !== undefined) {
      return { output: `Background command exited immediately with code ${job.exitCode}.\n${early}`.trim(), isError: job.exitCode !== 0, exitCode: job.exitCode };
    }
    // Only a job still running is reported when it ends: an early end is in this result already.
    if (env.onJobExit) job.onExit.push(env.onJobExit);
    const pid = job.proc.pid;
    return {
      output: `Started in the background with id ${job.id}${pid ? ` (PID ${pid})` : ''}.${logFile ? ` Its output is also written to ${logFile}.` : ''} Use the job output tool with this id to read its output, and the job stop tool to stop it.${early ? `\nInitial output:\n${early}` : ''}`,
      background: { jobId: job.id, pid, logFile, initial: early || undefined },
    };
  }

  const timeoutMs = Math.max(1000, Math.min(a.timeoutMs ?? 120_000, 30 * 60_000));
  const res = await runCommand({ command: a.command, cwd, shell: sh, timeoutMs, signal: env.signal, onOutput: env.onOutput });
  const { text } = truncateMiddle(res.output.trimEnd(), MAX_MODEL_OUTPUT, '\n…[output truncated]…\n');
  let output = text || '(no output)';
  if (res.aborted) return { output: `${output}\n[Command interrupted by the user]`, isError: true, exitCode: res.exitCode, display: res.output };
  if (res.timedOut) {
    return { output: `${output}\n[Command timed out after ${Math.round(timeoutMs / 1000)}s and was stopped. Use a longer timeout or run it in the background.]`, isError: true, exitCode: res.exitCode, display: res.output };
  }
  if (res.exitCode !== 0) output += `\n[Exit code: ${res.exitCode ?? `signal ${res.signal}`}]`;
  return { output, isError: res.exitCode !== 0, exitCode: res.exitCode, display: res.output };
}

const JOB_LOG_DIR = path.join(os.tmpdir(), 'super-codex-jobs');
const jobLogs = new Map<string, string>();

let jobLogsPruned = false;

function openJobLog(): { file?: string; sink?: fs.WriteStream } {
  try {
    fs.mkdirSync(JOB_LOG_DIR, { recursive: true });
    if (!jobLogsPruned) {
      // Once per process: drop logs of jobs from earlier days.
      jobLogsPruned = true;
      const cutoff = Date.now() - 24 * 3600_000;
      for (const name of fs.readdirSync(JOB_LOG_DIR)) {
        const f = path.join(JOB_LOG_DIR, name);
        try {
          if (fs.statSync(f).mtimeMs < cutoff) fs.rmSync(f, { force: true });
        } catch {
          /* in use or already gone */
        }
      }
    }
    const file = path.join(JOB_LOG_DIR, `bg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.log`);
    const sink = fs.createWriteStream(file, { flags: 'a' });
    sink.on('error', () => {});
    return { file, sink };
  } catch {
    return {};
  }
}

/** The output file of a background job, when one could be created. */
export function jobLogFile(id: string): string | undefined {
  return jobLogs.get(id);
}

/** A background job of this thread by job id, or by the PID of its shell process. */
function findJob(env: Pick<ToolEnv, 'threadId'>, id: unknown): Job | undefined {
  const s = String(id ?? '').trim();
  const direct = getJob(s);
  if (direct) return direct;
  if (/^\d+$/.test(s)) return jobsForThread(env.threadId).find((j) => String(j.proc.pid) === s);
  return undefined;
}

function waitForExit(job: Job, ms: number, signal: AbortSignal): Promise<void> {
  if (job.exitCode !== undefined) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      const at = job.onExit.indexOf(done);
      if (at >= 0) job.onExit.splice(at, 1);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
    job.onExit.push(done);
  });
}

/**
 * Output of a background job: what it printed since the last check, or (with `tailLines`) the
 * last lines of everything it printed. `waitMs` first waits up to that long for the job to end.
 */
export async function jobOutput(env: ToolEnv, a: { id: string; waitMs?: number; tailLines?: number }): Promise<ToolResult> {
  const job = findJob(env, a.id);
  if (!job) throw new ToolError(`No background job with id ${a.id}.`);
  const wait = Math.max(0, Math.min(Number(a.waitMs) || 0, 30 * 60_000));
  if (wait) await waitForExit(job, wait, env.signal);
  let out: string;
  if (a.tailLines && a.tailLines > 0) {
    out = job.buf.toString().trimEnd().split('\n').slice(-Math.floor(a.tailLines)).join('\n');
  } else out = job.unread;
  job.unread = '';
  const state = job.exitCode === undefined ? 'running' : `exited with code ${job.exitCode}`;
  const { text } = truncateMiddle(out.trimEnd(), MAX_MODEL_OUTPUT);
  return { output: `[${job.id}: ${state}]\n${text || '(no new output)'}`, exitCode: job.exitCode ?? undefined };
}

export function jobStop(env: ToolEnv, a: { id: string }): ToolResult {
  const job = findJob(env, a.id);
  if (!job) throw new ToolError(`No background job with id ${a.id}.`);
  if (!killJob(job.id)) return { output: `Job ${job.id} had already exited with code ${job.exitCode}.` };
  return { output: `Stopped background job ${job.id}.` };
}

/** The background jobs started in this thread. */
export function jobList(env: ToolEnv): ToolResult {
  const jobs = jobsForThread(env.threadId);
  if (!jobs.length) return { output: '(no background jobs)' };
  const rows = jobs.map((j) => `${j.id}${j.proc.pid ? ` (PID ${j.proc.pid})` : ''}: ${j.exitCode === undefined ? 'running' : `exited with code ${j.exitCode}`} — ${oneLine(j.command, 200)}`);
  return { output: rows.join('\n') };
}

// ───────────────────────────── files ─────────────────────────────

/**
 * A copy of an image the model is shown, which the history refers to instead of the file. The
 * history is sent again with every request and must keep showing what the model saw then: a
 * file rewritten at the same path (a render saved again) would otherwise change an earlier
 * message, which also invalidates the signed thinking that came after it ("block is bound to a
 * different conversation"). Copies are named by their content, so an unchanged file read again
 * adds nothing.
 */
async function keepImage(buf: Buffer, ext: string): Promise<string> {
  const dir = dataDir('tmp', 'images');
  const file = path.join(dir, `${createHash('sha256').update(buf).digest('hex').slice(0, 32)}${ext}`);
  if (fs.existsSync(file)) return file;
  await fsp.mkdir(dir, { recursive: true });
  // Written aside and moved into place, so a copy is never seen half-written.
  const part = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 8)}.part`;
  await fsp.writeFile(part, buf);
  try {
    await fsp.rename(part, file);
  } catch (e) {
    // A parallel read of the same image got there first (Windows does not replace a file in use).
    await fsp.rm(part, { force: true });
    if (!fs.existsSync(file)) throw e;
  }
  return file;
}

export async function readFile(env: ToolEnv, a: { path: string; offset?: number; limit?: number; endLine?: number; tail?: number }): Promise<ToolResult> {
  const file = resolvePath(env, a.path);
  let stat: fs.Stats;
  try {
    stat = await fsp.stat(file);
  } catch {
    throw new ToolError(`File not found: ${file}`);
  }
  if (stat.isDirectory()) throw new ToolError(`${file} is a directory. Use the directory listing or glob tool instead.`);
  const ext = path.extname(file).toLowerCase();
  if (IMAGE_TYPES[ext]) {
    if (env.model.vision === false) throw new ToolError('This model cannot view images.');
    if (stat.size > 15 * 1024 * 1024) throw new ToolError('Image is larger than 15 MB.');
    // Without a copy (the data folder full or read-only) the file itself is shown, as before copies.
    const copy = await keepImage(await fsp.readFile(file), ext).catch(() => file);
    return { output: `Image ${rel(env, file)} (${stat.size} bytes) attached.`, images: [{ mediaType: IMAGE_TYPES[ext], path: copy }] };
  }
  if (stat.size > 20 * 1024 * 1024) throw new ToolError(`File is too large to read (${stat.size} bytes). Search it or read a slice with shell tools.`);
  const buf = await fsp.readFile(file);
  if (looksBinary(buf)) throw new ToolError(`${file} appears to be a binary file.`);
  const text = buf.toString('utf8').replace(/^﻿/, '');
  if (!text.length) return { output: '(empty file)' };
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  const total = lines.length;
  // `tail` reads the last N lines (Kimi Code's negative line offset).
  const start = a.tail && a.tail > 0 ? Math.max(1, total - Math.floor(a.tail) + 1) : Math.max(1, Math.floor(Number(a.offset) || 1));
  let limit = Math.max(1, Math.min(Math.floor(Number(a.limit) || MAX_READ_LINES), MAX_READ_LINES));
  if (a.endLine && Number(a.endLine) >= start) limit = Math.min(limit, Number(a.endLine) - start + 1);
  if (start > total) throw new ToolError(`offset ${start} is past the end of the file (${total} lines).`);
  const slice = lines.slice(start - 1, start - 1 + limit);
  const width = String(start + slice.length - 1).length;
  let out = '';
  let chars = 0;
  let shown = 0;
  for (let i = 0; i < slice.length; i++) {
    let l = slice[i];
    if (l.length > MAX_LINE_CHARS) l = l.slice(0, MAX_LINE_CHARS) + '… [line truncated]';
    const row = `${String(start + i).padStart(Math.max(width, 5))}\t${l}\n`;
    if (chars + row.length > 180_000) break;
    out += row;
    chars += row.length;
    shown++;
  }
  const end = start + shown - 1;
  if (start > 1 || end < total) out += `\n[Showing lines ${start}-${end} of ${total}. Pass an offset to read more.]`;
  return { output: out };
}

export async function writeFile(env: ToolEnv, a: { path: string; content: string; append?: boolean }): Promise<ToolResult> {
  const file = resolvePath(env, a.path);
  if (typeof a.content !== 'string') throw new ToolError('`content` must be a string.');
  // Only appending keeps what the file holds; a rewrite may take any file as it is.
  const before = await readText(file, !!a.append);
  const after = a.append && before !== null ? before + a.content : a.content;
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, after, 'utf8');
  const diff = makeDiff(file, before, after, before === null ? 'add' : 'update');
  return { output: before === null ? `Created ${rel(env, file)} (${after.split('\n').length} lines).` : `Updated ${rel(env, file)} (+${diff.added} -${diff.removed}).`, diffs: [diff] };
}

export interface EditSpec {
  old: string;
  new: string;
  all?: boolean;
}

function applyEdit(content: string, e: EditSpec, file: string, lenient = false): { text: string; how?: string } {
  if (typeof e.old !== 'string' || typeof e.new !== 'string') throw new ToolError('Both the old and the new string are required.');
  if (e.old === e.new) throw new ToolError('The old and new strings are identical; nothing to change.');
  if (e.old === '') {
    if (content.length) throw new ToolError('The old string is empty but the file is not. Provide the text to replace.');
    return { text: e.new };
  }
  let oldS = e.old;
  let newS = e.new;
  let count = content.split(oldS).length - 1;
  const crlf = content.includes('\r\n');
  if (count === 0 && crlf && !oldS.includes('\r\n')) {
    // The file uses CRLF; match and write with the file's own line endings.
    oldS = oldS.replace(/\n/g, '\r\n');
    count = content.split(oldS).length - 1;
  }
  // New lines written into a CRLF file get its line endings, however the old text matched.
  if (crlf) newS = newS.replace(/\r?\n/g, '\r\n');
  if (count === 0 && lenient) {
    const near = tolerantMatch(content, e.old, e.new);
    if (near) {
      if (near.spans.length > 1 && !e.all) throw new ToolError(`The text to replace occurs ${near.spans.length} times in ${file} (ignoring ${near.how}). Add surrounding context to make it unique, or replace all occurrences.`);
      let text = content;
      const repl = crlf ? near.replacement.replace(/\r?\n/g, '\r\n') : near.replacement;
      for (const [s, t] of [...near.spans].reverse()) text = text.slice(0, s) + repl + text.slice(t);
      return { text, how: near.how };
    }
  }
  if (count === 0) {
    const first = e.old.split('\n').find((l) => l.trim().length > 6)?.trim();
    const hint = first && content.includes(first) ? ' A line of it exists in the file, so check whitespace and surrounding lines.' : '';
    throw new ToolError(`The text to replace was not found in ${file}.${hint} Read the file again and copy the exact text.`);
  }
  if (count > 1 && !e.all) throw new ToolError(`The text to replace occurs ${count} times in ${file}. Add surrounding context to make it unique, or replace all occurrences.`);
  return { text: e.all ? content.split(oldS).join(newS) : content.replace(oldS, () => newS) };
}

const indentOf = (l: string) => l.match(/^[ \t]*/)![0];

/**
 * Fallback matching for harnesses whose edit tool forgives whitespace slips (opencode and its
 * forks, ZCode): trailing whitespace, a uniformly shifted indentation, surrounding whitespace on
 * every line, and over-escaped text, tried in that order. Only whole lines are matched, and the
 * caller still insists on a unique match. With shifted indentation the replacement is re-indented
 * by the same amount.
 */
function tolerantMatch(content: string, find: string, replacement: string): { spans: [number, number][]; replacement: string; how: string } | undefined {
  const lines = content.split('\n');
  const starts: number[] = [];
  let pos = 0;
  for (const l of lines) {
    starts.push(pos);
    pos += l.length + 1;
  }
  const bare = (l: string) => l.replace(/\r$/, '');
  let want = find.replace(/\r\n/g, '\n').split('\n');
  const endsWithNewline = want.length > 1 && want[want.length - 1] === '';
  if (endsWithNewline) want = want.slice(0, -1);
  if (!want.some((l) => l.trim())) return undefined;
  const n = want.length;
  const spanOf = (i: number): [number, number] => {
    const last = i + n - 1;
    const end = starts[last] + lines[last].length - (lines[last].endsWith('\r') ? 1 : 0);
    return [starts[i], endsWithNewline && last + 1 < lines.length ? starts[last + 1] : end];
  };
  const scan = (same: (window: string[]) => boolean): number[] => {
    const hits: number[] = [];
    for (let i = 0; i + n <= lines.length; i++) if (same(lines.slice(i, i + n).map(bare))) hits.push(i);
    return hits;
  };
  const minIndent = (ls: string[]) => ls.filter((l) => l.trim()).reduce((m, l) => Math.min(m, indentOf(l).length), Infinity);
  const dedent = (ls: string[]) => {
    const k = minIndent(ls);
    return ls.map((l) => (l.trim() ? l.slice(k) : '').replace(/[ \t]+$/, ''));
  };
  const wantDedented = dedent(want);
  const strategies: { how: string; same: (w: string[]) => boolean; reindent?: boolean }[] = [
    { how: 'trailing whitespace', same: (w) => w.every((l, k) => l.replace(/[ \t]+$/, '') === want[k].replace(/[ \t]+$/, '')) },
    { how: 'indentation', same: (w) => dedent(w).every((l, k) => l === wantDedented[k]), reindent: true },
    { how: 'leading and trailing whitespace', same: (w) => w.every((l, k) => l.trim() === want[k].trim()) },
  ];
  for (const s of strategies) {
    const hits = scan(s.same);
    if (!hits.length) continue;
    let repl = replacement;
    if (s.reindent) {
      const window = lines.slice(hits[0], hits[0] + n).map(bare);
      const have = indentOf(window.find((l) => l.trim())!);
      const had = indentOf(want.find((l) => l.trim())!);
      if (have.startsWith(had)) {
        const add = have.slice(had.length);
        repl = replacement.split('\n').map((l) => (l.trim() ? add + l : l)).join('\n');
      } else if (had.startsWith(have)) {
        const cut = had.length - have.length;
        repl = replacement.split('\n').map((l) => (indentOf(l).length >= cut ? l.slice(cut) : l.trimStart())).join('\n');
      }
    }
    return { spans: hits.map(spanOf), replacement: repl, how: s.how };
  }
  // Text sent with escape sequences written out (`\n`, `\t`, `\"`) instead of the characters.
  if (/\\[ntr"'`\\]/.test(find)) {
    const unescape = (s: string) => s.replace(/\\(n|t|r|"|'|`|\\)/g, (_m, c: string) => ({ n: '\n', t: '\t', r: '\r' })[c as 'n'] ?? c);
    const plain = unescape(find);
    if (plain !== find && content.includes(plain)) {
      const spans: [number, number][] = [];
      let i = -1;
      while ((i = content.indexOf(plain, i + 1)) >= 0) {
        spans.push([i, i + plain.length]);
        i += plain.length - 1;
      }
      return { spans, replacement: unescape(replacement), how: 'escaped characters' };
    }
  }
  return undefined;
}

export async function editFile(env: ToolEnv, a: { path: string; edits: EditSpec[]; lenient?: boolean }): Promise<ToolResult> {
  const file = resolvePath(env, a.path);
  const before = await readText(file);
  if (before === null) {
    // Creating a file through "replace empty string" is a common idiom.
    if (a.edits.length === 1 && a.edits[0].old === '') return writeFile(env, { path: file, content: a.edits[0].new });
    throw new ToolError(`File not found: ${file}`);
  }
  if (!a.edits.length) throw new ToolError('No edits were provided.');
  let after = before;
  const notes = new Set<string>();
  for (const e of a.edits) {
    const r = applyEdit(after, e, rel(env, file), a.lenient);
    after = r.text;
    if (r.how) notes.add(r.how);
  }
  await fsp.writeFile(file, after, 'utf8');
  const diff = makeDiff(file, before, after, 'update');
  const note = notes.size ? ` The text was matched after ignoring differences in ${[...notes].join(' and ')}; check the result.` : '';
  return { output: `Edited ${rel(env, file)} (+${diff.added} -${diff.removed}).${note}`, diffs: [diff] };
}

/** Whether two existing paths name the same file. */
function sameInode(a: string, b: string): boolean {
  try {
    const x = fs.statSync(a, { throwIfNoEntry: false });
    const y = fs.statSync(b, { throwIfNoEntry: false });
    return !!x && !!y && x.ino === y.ino && x.dev === y.dev;
  } catch {
    return false;
  }
}

function samePatchPath(file: string, target: string): boolean {
  return normPath(target) === normPath(file) || (target.toLowerCase() === file.toLowerCase() && sameInode(file, target));
}

export async function applyPatch(env: ToolEnv, a: { patch: string }): Promise<ToolResult> {
  if (typeof a.patch !== 'string' || !a.patch.trim()) throw new ToolError('The patch is empty.');
  let ops;
  try {
    ops = parsePatch(a.patch);
  } catch (e) {
    if (e instanceof PatchError) throw new ToolError(e.message);
    throw e;
  }
  // Compute every result first so a failing hunk leaves the tree untouched. Operations apply in
  // order: one sees what the earlier ones did to the same file (two sections for one file).
  const plan: { file: string; target: string; before: string | null; after: string | null; kind: FileDiff['kind'] }[] = [];
  const state = new Map<string, string | null>();
  const current = async (file: string, strict = true): Promise<string | null> => {
    const key = normPath(file);
    return state.has(key) ? (state.get(key) ?? null) : readText(file, strict);
  };
  for (const op of ops) {
    const file = resolvePath(env, op.path);
    if (op.type === 'add') {
      if (await current(file, false) !== null) throw new ToolError(`Cannot add ${op.path}: file already exists. Use Update File instead.`);
      plan.push({ file, target: file, before: null, after: op.content, kind: 'add' });
      state.set(normPath(file), op.content);
    } else if (op.type === 'delete') {
      const before = await current(file, false);
      if (before === null) throw new ToolError(`Cannot delete ${op.path}: file not found.`);
      plan.push({ file, target: file, before, after: null, kind: 'delete' });
      state.set(normPath(file), null);
    } else {
      const before = await current(file);
      if (before === null) throw new ToolError(`Cannot update ${op.path}: file not found.`);
      let after: string;
      try {
        after = applyUpdate(before, op.chunks, op.path);
      } catch (e) {
        if (e instanceof PatchError) throw new ToolError(e.message);
        throw e;
      }
      const target = op.moveTo ? resolvePath(env, op.moveTo) : file;
      if (!samePatchPath(file, target) && await current(target, false) !== null) throw new ToolError(`Cannot move to ${op.moveTo}: file already exists.`);
      plan.push({ file, target, before, after, kind: op.moveTo ? 'move' : 'update' });
      state.set(normPath(file), null);
      state.set(normPath(target), after);
    }
  }
  const diffs: FileDiff[] = [];
  const summary: string[] = [];
  for (const p of plan) {
    if (p.after === null) {
      await fsp.rm(p.file, { force: true });
      summary.push(`D ${rel(env, p.file)}`);
    } else {
      await fsp.mkdir(path.dirname(p.target), { recursive: true });
      // A move that only changes letter case (on a case-insensitive system) renames the file itself.
      // (macOS disks are case-insensitive too, which `normPath` does not know: both names are then one file.)
      const sameFile = samePatchPath(p.file, p.target);
      if (sameFile && p.target !== p.file) await fsp.rename(p.file, p.target);
      // Do not clobber a file created after preflight, or follow a dangling link on create.
      await fsp.writeFile(p.target, p.after, { encoding: 'utf8', flag: p.kind === 'add' || !sameFile ? 'wx' : 'w' });
      if (!sameFile) await fsp.rm(p.file, { force: true });
      summary.push(`${p.kind === 'add' ? 'A' : 'M'} ${rel(env, p.target)}`);
    }
    diffs.push(makeDiff(p.target, p.kind === 'add' ? null : p.before, p.after, p.kind, p.target !== p.file ? p.file : undefined));
  }
  return { output: `Success. Updated the following files:\n${summary.join('\n')}`, diffs };
}

export async function listDir(env: ToolEnv, a: { path?: string }): Promise<ToolResult> {
  const dir = a.path ? resolvePath(env, a.path) : env.cwd;
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    throw new ToolError(`Cannot list ${dir}: ${(e as Error).message}`);
  }
  entries.sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
  const shown = entries.slice(0, 500).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  let out = `${dir}\n${shown.join('\n') || '(empty)'}`;
  if (entries.length > shown.length) out += `\n… ${entries.length - shown.length} more entries`;
  return { output: out };
}

// ───────────────────────────── search ─────────────────────────────

const DEFAULT_IGNORES = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next', '.cache', '.idea', '.gradle', 'vendor', '.tox', '.mypy_cache']);

function runRg(rg: string, args: string[], cwd: string, signal: AbortSignal, maxBytes = 2_000_000): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const proc = spawn(rg, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    let killed = false;
    proc.stdout.setEncoding('utf8').on('data', (d: string) => {
      if (out.length < maxBytes) out += d;
      else if (!killed) {
        killed = true;
        proc.kill();
      }
    });
    proc.stderr.setEncoding('utf8').on('data', (d: string) => {
      if (err.length < 20_000) err += d;
    });
    const onAbort = () => proc.kill();
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => proc.kill(), 60_000);
    proc.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 2, out, err: e.message });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve({ code: killed ? 0 : code, out, err });
    });
  });
}

async function walk(root: string, onFile: (file: string) => boolean | void, signal: AbortSignal, limit = 50_000): Promise<void> {
  const stack = [root];
  let seen = 0;
  while (stack.length) {
    if (signal.aborted) return;
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory()) {
        if (!DEFAULT_IGNORES.has(e.name)) stack.push(path.join(dir, e.name));
      } else if (e.isFile()) {
        if (++seen > limit) return;
        if (onFile(path.join(dir, e.name)) === false) return;
      }
    }
  }
}

/** Translate a glob into a RegExp (supports **, *, ?, {a,b}, character classes). */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  let i = 0;
  const g = toPosix(glob);
  while (i < g.length) {
    const c = g[i];
    if (c === '*') {
      if (g[i + 1] === '*') {
        if (g[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
        } else {
          re += '.*';
          i += 2;
        }
      } else {
        re += '[^/]*';
        i++;
      }
    } else if (c === '?') {
      re += '[^/]';
      i++;
    } else if (c === '{') {
      const end = g.indexOf('}', i);
      if (end > i) {
        re += `(?:${g.slice(i + 1, end).split(',').map((s) => s.replace(/[.+^$()|\\]/g, '\\$&').replace(/\*/g, '[^/]*')).join('|')})`;
        i = end + 1;
      } else {
        re += '\\{';
        i++;
      }
    } else if (c === '[') {
      const end = g.indexOf(']', i);
      if (end > i) {
        re += g.slice(i, end + 1);
        i = end + 1;
      } else {
        re += '\\[';
        i++;
      }
    } else {
      re += c.replace(/[.+^$()|\\]/g, '\\$&');
      i++;
    }
  }
  return new RegExp(`^${re}$`, isWindows ? 'i' : '');
}

export async function glob(env: ToolEnv, a: { pattern: string; path?: string }): Promise<ToolResult> {
  if (typeof a.pattern !== 'string' || !a.pattern.trim()) throw new ToolError('`pattern` is required.');
  let root = a.path ? resolvePath(env, a.path) : env.cwd;
  const given = a.pattern.trim();
  let pattern = toPosix(given);
  // An absolute pattern carries its own root (a Git Bash spelling such as /c/Users names a drive).
  if (path.isAbsolute(given) || /^[a-zA-Z]:[\\/]/.test(given)) {
    pattern = toPosix(fromShellPath(given));
    const idx = pattern.search(/[*?{[]/);
    if (idx < 0) {
      // Without a wildcard it names one file.
      const file = path.resolve(pattern);
      return { output: fs.statSync(file, { throwIfNoEntry: false })?.isFile() ? file : 'No files found.' };
    }
    const base = pattern.slice(0, pattern.lastIndexOf('/', idx));
    // `C:` alone is the current folder of drive C, not its root.
    root = path.resolve(/^[a-zA-Z]:$/.test(base) ? `${base}/` : base || '/');
    pattern = pattern.slice(base.length + 1);
  }
  if (!fs.existsSync(root)) throw new ToolError(`Directory not found: ${root}`);
  const max = 200;
  let files: string[] = [];
  const rg = findRipgrep();
  if (rg) {
    const res = await runRg(rg, ['--files', '--hidden', '--glob', pattern, '--glob', '!.git/', '--sortr', 'modified', '--no-messages'], root, env.signal);
    files = res.out.split(/\r?\n/).filter(Boolean).map((f) => path.resolve(root, f));
  } else {
    const re = globToRegExp(pattern.includes('/') ? pattern : `**/${pattern}`);
    const hits: { f: string; m: number }[] = [];
    await walk(
      root,
      (f) => {
        if (re.test(toPosix(path.relative(root, f)))) {
          let m = 0;
          try {
            m = fs.statSync(f).mtimeMs;
          } catch {
            /* ignore */
          }
          hits.push({ f, m });
        }
      },
      env.signal,
    );
    files = hits.sort((x, y) => y.m - x.m).map((h) => h.f);
  }
  if (!files.length) return { output: 'No files found.' };
  const shown = files.slice(0, max);
  let out = shown.join('\n');
  if (files.length > max) out += `\n… ${files.length - max} more files (narrow the pattern to see them)`;
  return { output: out };
}

export interface GrepArgs {
  pattern: string;
  path?: string;
  glob?: string;
  mode?: 'content' | 'files' | 'count';
  ignoreCase?: boolean;
  lineNumbers?: boolean;
  before?: number;
  after?: number;
  context?: number;
  headLimit?: number;
  type?: string;
  multiline?: boolean;
  fixed?: boolean;
}

export async function grep(env: ToolEnv, a: GrepArgs): Promise<ToolResult> {
  if (typeof a.pattern !== 'string' || !a.pattern) throw new ToolError('`pattern` is required.');
  const target = a.path ? resolvePath(env, a.path) : env.cwd;
  if (!fs.existsSync(target)) throw new ToolError(`Path not found: ${target}`);
  const mode = a.mode ?? 'files';
  const limit = Math.max(1, Math.min(a.headLimit ?? (mode === 'content' ? 200 : 300), 2000));
  const rg = findRipgrep();
  if (rg) {
    const args = ['--hidden', '--glob', '!.git/', '--no-messages', '--max-columns', '500', '--max-columns-preview'];
    if (a.ignoreCase) args.push('-i');
    if (a.fixed) args.push('-F');
    if (a.multiline) args.push('-U', '--multiline-dotall');
    if (a.glob) args.push('--glob', a.glob);
    if (a.type) args.push('--type', a.type);
    if (mode === 'files') args.push('-l');
    else if (mode === 'count') args.push('-c');
    else {
      args.push('--line-number', '--no-heading', '--with-filename');
      if (a.context) args.push('-C', String(a.context));
      if (a.before) args.push('-B', String(a.before));
      if (a.after) args.push('-A', String(a.after));
    }
    args.push('-e', a.pattern, '--', target);
    const res = await runRg(rg, args, env.cwd, env.signal);
    if (res.code !== 0 && res.code !== 1 && !res.out) throw new ToolError(`Search failed: ${res.err.trim() || `ripgrep exited with ${res.code}`}`);
    const lines = res.out.split(/\r?\n/).filter((l) => l.length);
    if (!lines.length) return { output: 'No matches found.' };
    const shown = lines.slice(0, limit);
    let out = shown.join('\n');
    if (lines.length > limit) out += `\n… ${lines.length - limit} more lines (refine the pattern or raise the limit)`;
    return { output: truncateMiddle(out, 60_000).text };
  }

  // Portable fallback when ripgrep is not installed.
  let re: RegExp;
  try {
    re = new RegExp(a.fixed ? a.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : a.pattern, `${a.ignoreCase ? 'i' : ''}${a.multiline ? 's' : ''}m`);
  } catch (e) {
    throw new ToolError(`Invalid regular expression: ${(e as Error).message}`);
  }
  const fileRe = a.glob ? globToRegExp(a.glob.includes('/') ? a.glob : `**/${a.glob}`) : undefined;
  const out: string[] = [];
  const stat = fs.statSync(target);
  const scan = (file: string): boolean => {
    if (fileRe && !fileRe.test(toPosix(path.relative(stat.isDirectory() ? target : path.dirname(target), file)))) return true;
    let text: string;
    try {
      const st = fs.statSync(file);
      if (st.size > 4 * 1024 * 1024) return true;
      const buf = fs.readFileSync(file);
      if (looksBinary(buf)) return true;
      text = buf.toString('utf8');
    } catch {
      return true;
    }
    if (mode === 'files') {
      if (re.test(text)) out.push(file);
    } else {
      const lines = text.split(/\r?\n/);
      let n = 0;
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          n++;
          if (mode === 'content') out.push(`${file}:${i + 1}:${lines[i].slice(0, 500)}`);
        }
      }
      if (mode === 'count' && n) out.push(`${file}:${n}`);
    }
    return out.length < limit + 1;
  };
  if (stat.isDirectory()) await walk(target, scan, env.signal);
  else scan(target);
  if (!out.length) return { output: 'No matches found.' };
  const shown = out.slice(0, limit);
  return { output: shown.join('\n') + (out.length > limit ? '\n… more matches (refine the pattern)' : '') };
}

// ───────────────────────────── web ─────────────────────────────

function htmlToText(html: string): string {
  let s = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|template)[\s\S]*?<\/\1>/gi, '')
    .replace(/<(nav|footer|header|aside)[\s\S]*?<\/\1>/gi, '');
  const title = s.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();
  s = s
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n, t) => `\n\n${'#'.repeat(Number(n))} ${t}\n\n`)
    .replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_m, t) => `\n\n\`\`\`\n${t.replace(/<[^>]+>/g, '')}\n\`\`\`\n\n`)
    .replace(/<a\s[^>]*href=["']([^"'#][^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, t) => `[${t.replace(/<[^>]+>/g, '').trim()}](${href})`)
    .replace(/<li[^>]*>/gi, '\n- ')
    .replace(/<(br|\/p|\/div|\/tr|\/section|\/article|\/li|\/ul|\/ol|\/table)[^>]*>/gi, '\n')
    .replace(/<\/t[dh]>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_m, d) => String.fromCodePoint(Number(d)))
    .replace(/[ \t]+\n/g, '\n')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return title ? `# ${title.replace(/<[^>]+>/g, '')}\n\n${s}` : s;
}

function decodePage(bytes: Buffer, type: string): string {
  // A byte order mark takes precedence over a stale HTTP or HTML declaration.
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 'utf-8'
    : bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  const header = /;\s*charset\s*=\s*["']?([\w.-]+)/i.exec(type)?.[1];
  const meta = /html/i.test(type) ? /<meta\b[^>]*\bcharset\s*=\s*["']?([\w.-]+)/i.exec(bytes.subarray(0, 2048).toString('latin1'))?.[1] : undefined;
  for (const encoding of [bom, header, meta]) {
    if (!encoding) continue;
    try {
      return new TextDecoder(encoding).decode(bytes);
    } catch {
      // Unknown charset: try the next hint before falling back to UTF-8.
    }
  }
  return bytes.toString('utf8');
}

export async function webFetch(env: ToolEnv, a: { url: string }): Promise<ToolResult> {
  let url: URL;
  try {
    url = new URL(String(a.url ?? '').trim());
  } catch {
    throw new ToolError('A valid http(s) URL is required.');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ToolError('Only http and https URLs can be fetched.');
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 45_000);
  const onAbort = () => ctl.abort();
  env.signal.addEventListener('abort', onAbort, { once: true });
  try {
    const res = await httpRequest({
      url: url.toString(),
      method: 'GET',
      headers: { 'user-agent': `Mozilla/5.0 (compatible; ${USER_AGENT})`, accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5' },
      signal: ctl.signal,
      dispatcher: dispatcherFor(env.settings),
    });
    if (!res.ok) throw new ToolError(`The server answered HTTP ${res.status} ${res.statusText}.`);
    const type = res.headers.get('content-type') || '';
    if (!/text|json|xml|javascript|yaml|csv|markdown/i.test(type)) throw new ToolError(`Unsupported content type: ${type || 'unknown'}.`);
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (size < 3_000_000) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    reader.cancel().catch(() => {});
    const raw = decodePage(Buffer.concat(chunks), type);
    const text = /html/i.test(type) ? htmlToText(raw) : raw;
    const { text: clipped, truncated } = truncateMiddle(text, 60_000);
    return { output: `URL: ${res.url || url}\n\n${clipped}${truncated ? '\n\n[content truncated]' : ''}` };
  } catch (e) {
    // Our own time limit is a failed fetch, not the user interrupting the turn.
    if (ctl.signal.aborted && !env.signal.aborted) throw new ToolError(`The page did not load within 45 seconds: ${url}`);
    throw e;
  } finally {
    clearTimeout(timer);
    env.signal.removeEventListener('abort', onAbort);
  }
}

// ───────────────────────────── todos ─────────────────────────────

export function todoWrite(_env: ToolEnv, a: { todos: TodoEntry[]; explanation?: string }): ToolResult {
  if (!Array.isArray(a.todos)) throw new ToolError('`todos` must be an array.');
  const todos = a.todos
    .map((t) => ({ text: String(t.text ?? '').trim(), status: (['pending', 'in_progress', 'completed'].includes(t.status) ? t.status : 'pending') as TodoEntry['status'] }))
    .filter((t) => t.text);
  const done = todos.filter((t) => t.status === 'completed').length;
  return { output: `Task list updated (${done}/${todos.length} completed).`, todos, explanation: a.explanation };
}
