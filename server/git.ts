import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { GitFileStatus, GitStatus } from '../shared/types.ts';
import { HttpError, isInside, isWindows, normPath, toPosix } from './util.ts';

interface GitResult {
  code: number | null;
  out: string;
  /** The output as bytes (patches of files that are not UTF-8 must not go through a string). */
  buf: Buffer;
  err: string;
}

export function git(cwd: string, args: string[], opts: { input?: string | Buffer; timeoutMs?: number; maxBytes?: number; env?: Record<string, string> } = {}): Promise<GitResult> {
  return new Promise((resolve) => {
    // core.fsmonitor names a program git runs on status/diff: a repository's own .git/config
    // (which an agent can write) must not get to run it through our background refreshes.
    const proc = spawn('git', ['-c', 'core.quotepath=false', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false', ...args], {
      cwd,
      windowsHide: true,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', GIT_PAGER: 'cat', ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const max = opts.maxBytes ?? 8_000_000;
    const out: Buffer[] = [];
    let size = 0;
    let err = '';
    proc.stdout.on('data', (d: Buffer) => {
      if (size < max) out.push(d);
      size += d.length;
    });
    proc.stderr.on('data', (d: Buffer) => {
      if (err.length < 20_000) err += d.toString('utf8');
    });
    const timer = setTimeout(() => proc.kill(), opts.timeoutMs ?? 30_000);
    proc.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, out: '', buf: Buffer.alloc(0), err: e.message });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      resolve({ code, out: buf.toString('utf8'), buf, err });
    });
    if (opts.input !== undefined) proc.stdin.end(opts.input);
    else proc.stdin.end();
  });
}

const rootCache = new Map<string, { at: number; root: string | null }>();

/** Top-level directory of the repository containing `dir`, or null when it is not under git. */
export async function repoRoot(dir: string): Promise<string | null> {
  const hit = rootCache.get(dir);
  if (hit && Date.now() - hit.at < 4000) return hit.root;
  let root: string | null = null;
  if (fs.existsSync(dir)) {
    const r = await git(dir, ['rev-parse', '--show-toplevel'], { timeoutMs: 8000 });
    if (r.code === 0 && r.out.trim()) root = path.resolve(r.out.trim());
  }
  rootCache.set(dir, { at: Date.now(), root });
  return root;
}

async function countLines(file: string): Promise<number> {
  try {
    const st = await fsp.stat(file);
    if (!st.isFile() || st.size > 2_000_000) return 0;
    const buf = await fsp.readFile(file);
    for (let i = 0; i < Math.min(buf.length, 4096); i++) if (buf[i] === 0) return 0;
    let n = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
    return buf.length && buf[buf.length - 1] !== 10 ? n + 1 : n;
  } catch {
    return 0;
  }
}

export async function status(dir: string): Promise<GitStatus> {
  const root = await repoRoot(dir);
  if (!root) return { isRepo: false, files: [], added: 0, removed: 0 };
  const [st, numUnstaged, numStaged] = await Promise.all([
    git(root, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']),
    git(root, ['diff', '--numstat', '-z']),
    git(root, ['diff', '--cached', '--numstat', '-z']),
  ]);
  const out: GitStatus = { isRepo: true, root, files: [], added: 0, removed: 0 };
  const counts = new Map<string, { added: number; removed: number; binary: boolean }>();
  const readNumstat = (text: string) => {
    const parts = text.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const m = parts[i].match(/^(-|\d+)\t(-|\d+)\t(.*)$/);
      if (!m) continue;
      let file = m[3];
      // Renames are emitted as "<a>\t<r>\t" followed by the old and the new path.
      if (!file) {
        file = parts[i + 2] ?? '';
        i += 2;
      }
      const prev = counts.get(file) ?? { added: 0, removed: 0, binary: false };
      if (m[1] === '-') prev.binary = true;
      else {
        prev.added += Number(m[1]);
        prev.removed += Number(m[2]);
      }
      counts.set(file, prev);
    }
  };
  readNumstat(numUnstaged.out);
  readNumstat(numStaged.out);

  const recs = st.out.split('\0');
  const untracked: GitFileStatus[] = [];
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (!rec) continue;
    if (rec.startsWith('# branch.head ')) out.branch = rec.slice(14);
    else if (rec.startsWith('# branch.upstream ')) out.upstream = rec.slice(18);
    else if (rec.startsWith('# branch.ab ')) {
      const m = rec.match(/\+(\d+) -(\d+)/);
      if (m) {
        out.ahead = Number(m[1]);
        out.behind = Number(m[2]);
      }
    } else if (rec[0] === '1' || rec[0] === '2' || rec[0] === 'u') {
      const fields = rec.split(' ');
      const xy = fields[1];
      const file = rec[0] === '1' ? fields.slice(8).join(' ') : rec[0] === '2' ? fields.slice(9).join(' ') : fields.slice(10).join(' ');
      let renamedFrom: string | undefined;
      if (rec[0] === '2') {
        renamedFrom = recs[i + 1];
        i++;
      }
      const c = counts.get(file) ?? { added: 0, removed: 0, binary: false };
      out.files.push({ path: file, status: xy.replace(/\./g, ' '), staged: xy[0] !== '.', added: c.added, removed: c.removed, renamedFrom, binary: c.binary || undefined });
    } else if (rec[0] === '?') {
      untracked.push({ path: rec.slice(2), status: '??', staged: false, added: 0, removed: 0 });
    }
  }
  // Untracked files count as additions, as in the reference UI's +N indicator.
  const cap = untracked.slice(0, 400);
  await Promise.all(
    cap.map(async (f) => {
      f.added = await countLines(path.join(root, f.path));
    }),
  );
  out.files.push(...untracked);
  for (const f of out.files) {
    out.added += f.added;
    out.removed += f.removed;
  }
  return out;
}

/**
 * A path in the repository as Git names it (relative to `root`, forward slashes). Anything
 * that is not strictly inside it (empty, the top itself, `a/../..`, another drive) is refused:
 * these paths reach `git diff --no-index` and `rm`.
 */
export function repoPath(root: string, file: string): string {
  if (!file.trim()) throw new HttpError(400, 'A path is required');
  const abs = path.resolve(root, file);
  if (!isInside(root, abs) || normPath(abs) === normPath(root)) throw new HttpError(400, 'Path is outside the repository');
  return toPosix(path.relative(root, abs));
}

/** Unified diff for one path (working tree against HEAD, or the staged part only); `from`: the old path of a rename. */
export async function diffFile(dir: string, file: string, opts: { staged?: boolean; from?: string } = {}): Promise<string> {
  const root = await repoRoot(dir);
  if (!root) throw new HttpError(400, 'Not a git repository');
  const rel = repoPath(root, file);
  const from = opts.from ? repoPath(root, opts.from) : undefined;
  const tracked = await git(root, ['ls-files', '--error-unmatch', '--', rel]);
  if (tracked.code !== 0) {
    // Untracked: show the whole file as added.
    const r = await git(root, ['diff', '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', rel]);
    return r.out;
  }
  const hasHead = (await git(root, ['rev-parse', '--verify', 'HEAD'])).code === 0;
  const args = opts.staged || !hasHead ? ['diff', '--cached'] : ['diff', 'HEAD'];
  // A rename is one change: both paths, with rename detection (alone, the new one is all added).
  const paths = from && from !== rel ? [from, rel] : [rel];
  if (paths.length > 1) args.push('-M');
  return (await git(root, [...args, '--', ...paths])).out;
}

/** Combined diff of everything uncommitted, used to draft commit messages. */
export async function diffAll(dir: string, files?: string[]): Promise<string> {
  const root = await repoRoot(dir);
  if (!root) return '';
  const hasHead = (await git(root, ['rev-parse', '--verify', 'HEAD'])).code === 0;
  const scope = files?.length ? ['--', ...files] : [];
  const tracked = await git(root, hasHead ? ['diff', 'HEAD', '--stat', '--patch', ...scope] : ['diff', '--cached', '--stat', '--patch', ...scope], { maxBytes: 600_000 });
  const st = await status(root);
  const untracked = st.files.filter((f) => f.status === '??' && (!files?.length || files.includes(f.path))).slice(0, 30);
  let extra = '';
  for (const f of untracked) {
    const r = await git(root, ['diff', '--no-index', '--', process.platform === 'win32' ? 'NUL' : '/dev/null', f.path], { maxBytes: 60_000 });
    extra += r.out;
  }
  return tracked.out + extra;
}

export async function recentSubjects(dir: string, n = 8): Promise<string[]> {
  const root = await repoRoot(dir);
  if (!root) return [];
  const r = await git(root, ['log', `-${n}`, '--pretty=%s']);
  return r.code === 0 ? r.out.split('\n').filter(Boolean) : [];
}

export async function commit(dir: string, message: string, opts: { files?: string[]; push?: boolean } = {}): Promise<{ hash: string; pushed: boolean; output: string }> {
  const root = await repoRoot(dir);
  if (!root) throw new HttpError(400, 'Not a git repository');
  if (!message.trim()) throw new HttpError(400, 'Commit message is required');
  // The old path of a staged rename is neither on disk nor in the index: `git add` rejects it,
  // but `git commit -- <paths>` needs it to record the rename, so only skip it for the add.
  let addable = opts.files;
  if (addable?.length) {
    const known = new Set((await git(root, ['ls-files', '-z', '--', ...addable])).out.split('\0'));
    addable = addable.filter((f) => known.has(f) || fs.existsSync(path.join(root, f)));
  }
  const add = opts.files?.length ? (addable?.length ? await git(root, ['add', '--', ...addable]) : { code: 0, err: '' }) : await git(root, ['add', '-A']);
  if (add.code !== 0) throw new HttpError(500, add.err.trim() || 'git add failed');
  const args = ['commit', '-F', '-'];
  if (opts.files?.length) args.push('--', ...opts.files);
  const c = await git(root, args, { input: message, timeoutMs: 120_000 });
  if (c.code !== 0) throw new HttpError(400, (c.err || c.out).trim() || 'git commit failed');
  const hash = (await git(root, ['rev-parse', '--short', 'HEAD'])).out.trim();
  let pushed = false;
  let output = c.out.trim();
  if (opts.push) {
    const p = await git(root, ['push'], { timeoutMs: 120_000 });
    if (p.code !== 0) {
      // A branch without an upstream needs it set on the first push.
      const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).out.trim();
      const p2 = /no upstream|set-upstream/.test(p.err) ? await git(root, ['push', '-u', 'origin', branch], { timeoutMs: 120_000 }) : p;
      if (p2.code !== 0) throw new HttpError(400, `Committed ${hash}, but push failed: ${(p2.err || p2.out).trim()}`);
      output += `\n${p2.err.trim()}`;
    } else output += `\n${p.err.trim()}`;
    pushed = true;
  }
  rootCache.clear();
  return { hash, pushed, output };
}

export async function init(dir: string): Promise<void> {
  const r = await git(dir, ['init']);
  if (r.code !== 0) throw new HttpError(500, r.err.trim() || 'git init failed');
  rootCache.clear();
}

/** How `git status` lists one path: its XY, its path as Git spells it, and the old path of a rename or copy. */
async function changeOf(root: string, rel: string): Promise<{ xy: string; path: string; from?: string } | undefined> {
  // The whole status, not one pathspec: limited to the new path, a rename shows as an addition.
  const st = await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  if (st.code !== 0) throw new HttpError(500, st.err.trim() || 'git status failed');
  const same = (p: string) => p === rel || (isWindows && p.toLowerCase() === rel.toLowerCase());
  const recs = st.out.split('\0');
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (rec[0] === '1' || rec[0] === '2' || rec[0] === 'u') {
      const fields = rec.split(' ');
      const p = fields.slice(rec[0] === '1' ? 8 : rec[0] === '2' ? 9 : 10).join(' ');
      const from = rec[0] === '2' ? recs[++i] : undefined;
      if (same(p)) return { xy: fields[1], path: p, from };
    } else if (rec[0] === '?' && same(rec.slice(2))) return { xy: '??', path: rec.slice(2) };
  }
  return undefined;
}

/**
 * Throw away the uncommitted changes of one file, as `git status` has it: an untracked file is
 * deleted, one the index adds (not in HEAD) is unstaged and deleted, a rename also puts the old
 * path back, and everything else returns to its HEAD version (a staged deletion included).
 */
export async function discard(dir: string, file: string): Promise<void> {
  const root = await repoRoot(dir);
  if (!root) throw new HttpError(400, 'Not a git repository');
  const change = await changeOf(root, repoPath(root, file));
  // Nothing to throw away (already clean, or ignored).
  if (!change) return;
  const abs = path.join(root, change.path);
  const run = async (args: string[]) => {
    const r = await git(root, args);
    if (r.code !== 0) throw new HttpError(500, r.err.trim() || 'Could not discard changes');
  };
  if (change.xy === '??') {
    await fsp.rm(abs, { force: true, recursive: true });
    return;
  }
  const [x, y] = change.xy;
  if (x === 'R' || x === 'A' || x === 'C' || y === 'A') {
    await run(['rm', '-q', '--cached', '-f', '--ignore-unmatch', '--', change.path]);
    await fsp.rm(abs, { force: true });
    if (x === 'R' && change.from) await run(['checkout', 'HEAD', '--', change.from]);
    return;
  }
  await run(['checkout', 'HEAD', '--', change.path]);
}

export async function stage(dir: string, file: string, staged: boolean): Promise<void> {
  const root = await repoRoot(dir);
  if (!root) throw new HttpError(400, 'Not a git repository');
  const rel = toPosix(path.isAbsolute(file) ? path.relative(root, file) : file);
  const r = staged ? await git(root, ['add', '--', rel]) : await git(root, ['reset', '-q', 'HEAD', '--', rel]);
  if (r.code !== 0) throw new HttpError(500, r.err.trim() || 'git failed');
}

/** Paths git ignores among the given ones (used to dim entries in the file tree). */
export async function ignored(dir: string, paths: string[]): Promise<Set<string>> {
  const root = await repoRoot(dir);
  if (!root || !paths.length) return new Set();
  const r = await git(root, ['check-ignore', '-z', '--stdin'], { input: paths.join('\0') });
  return new Set(r.out.split('\0').filter(Boolean));
}
