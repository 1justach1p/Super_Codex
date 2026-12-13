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
    // Git can exit before reading its input (a rejected patch, for example). Its exit
    // status and stderr report that failure; a closed pipe must not bring down the server.
    proc.stdin.on('error', () => {});
    proc.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: (e as NodeJS.ErrnoException).code === 'ENOENT' && fs.existsSync(cwd) ? 127 : 126, out: '', buf: Buffer.alloc(0), err: e.message });
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const buf = Buffer.concat(out);
      resolve({ code: size > max ? 1 : code, out: buf.toString('utf8'), buf, err: size > max ? 'Git output too large' : err });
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
  if (root) rootCache.set(dir, { at: Date.now(), root });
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
  if (st.code !== 0) throw new HttpError(500, st.err.trim() || 'git status failed');
  const [physicalRoot, physicalDir] = await Promise.all([fsp.realpath(root), fsp.realpath(dir)]);
  const out: GitStatus = { isRepo: true, root, workspacePrefix: toPosix(path.relative(physicalRoot, physicalDir)), files: [], added: 0, removed: 0 };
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
  const tracked = await git(root, ['--literal-pathspecs', 'ls-files', '--error-unmatch', '--', rel]);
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
  return (await git(root, ['--literal-pathspecs', ...args, '--', ...paths])).out;
}

/** Combined diff of everything uncommitted, used to draft commit messages. */
export async function diffAll(dir: string, files?: string[]): Promise<string> {
  const root = await repoRoot(dir);
  if (!root) return '';
  const hasHead = (await git(root, ['rev-parse', '--verify', 'HEAD'])).code === 0;
  const scope = files?.length ? ['--', ...files] : [];
  const tracked = await git(root, ['--literal-pathspecs', 'diff', hasHead ? 'HEAD' : '--cached', '--stat', '--patch', ...scope], { maxBytes: 600_000 });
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
  // Even "select all" means exactly the files the user saw. Literal pathspecs still
  // recurse into directories (including ones deleted since the dialog opened).
  if (!Array.isArray(opts.files) || !opts.files.length) throw new HttpError(400, 'Choose individual files to commit.');
  const files = new Set(opts.files);
  for (const f of files) {
    if (typeof f !== 'string' || !f || f.includes('\0') || path.isAbsolute(f) || toPosix(f).split('/').some((p) => !p || p === '.' || p === '..') || fs.lstatSync(path.join(root, f), { throwIfNoEntry: false })?.isDirectory()) {
      throw new HttpError(400, 'Choose individual files to commit.');
    }
  }
  const remaining = new Set(files);
  const fresh: string[] = [];
  for (const change of await changes(root)) {
    const names = change.xy[0] === 'R' && change.from ? [change.path, change.from] : [change.path];
    for (const f of names) {
      if (files.has(f)) {
        // A recreated rename source or staged deletion may now be an ignored file;
        // it would be committed even though it never appeared in the dialog.
        const deleted = change.xy[0] === 'D' || f === change.from;
        if (!remaining.delete(f) || change.conflict || (deleted && fs.lstatSync(path.join(root, f), { throwIfNoEntry: false }))) throw changedSelection();
      }
      const parts = f.split('/');
      if (parts.some((_, i) => i && files.has(parts.slice(0, i).join('/')))) throw changedSelection();
    }
    if (files.has(change.path) && change.xy === '??') fresh.push(change.path);
  }
  if (remaining.size) throw changedSelection();
  // `commit --only` reads the selected worktree files, leaving other staged changes
  // alone. Only new files need introducing to the index. NUL lists also avoid argv limits.
  const paths = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  if (fresh.length) {
    const add = await git(root, ['--literal-pathspecs', 'add', '-N', ...paths], { input: fresh.join('\0') });
    if (add.code !== 0) throw new HttpError(500, add.err.trim() || 'git add failed');
  }
  const args = ['--literal-pathspecs', 'commit', '--only', '-m', message, ...paths];
  const c = await git(root, args, { input: [...files].join('\0'), timeoutMs: 120_000 });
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

function changedSelection(): HttpError {
  return new HttpError(409, 'The file status changed. Refresh and confirm again.', 'CONFLICT');
}

/** XY, path as Git spells it, and the old path of a rename or copy. */
async function changes(root: string): Promise<{ xy: string; path: string; from?: string; conflict?: boolean }[]> {
  // The whole status, not one pathspec: limited to the new path, a rename shows as an addition.
  const st = await git(root, ['status', '--porcelain=v2', '-z', '--untracked-files=all']);
  if (st.code !== 0) throw new HttpError(500, st.err.trim() || 'git status failed');
  const entries = [];
  const recs = st.out.split('\0');
  for (let i = 0; i < recs.length; i++) {
    const rec = recs[i];
    if (rec[0] === '1' || rec[0] === '2' || rec[0] === 'u') {
      const fields = rec.split(' ');
      const p = fields.slice(rec[0] === '1' ? 8 : rec[0] === '2' ? 9 : 10).join(' ');
      const from = rec[0] === '2' ? recs[++i] : undefined;
      entries.push({ xy: fields[1], path: p, from, conflict: rec[0] === 'u' });
    } else if (rec[0] === '?') entries.push({ xy: '??', path: rec.slice(2) });
  }
  return entries;
}

/**
 * Throw away the uncommitted changes of one file, as `git status` has it: an untracked file is
 * deleted, one the index adds (not in HEAD) is unstaged and deleted, a rename also puts the old
 * path back, and everything else returns to its HEAD version (a staged deletion included).
 */
export async function discard(dir: string, file: string, expectedStatus?: string): Promise<void> {
  const root = await repoRoot(dir);
  if (!root) throw new HttpError(400, 'Not a git repository');
  const rel = repoPath(root, file);
  const matches = (await changes(root)).filter((c) => c.path === rel || (isWindows && c.path.toLowerCase() === rel.toLowerCase()));
  const [change] = matches;
  // Nothing to throw away (already clean, or ignored).
  if (!change) return;
  const abs = path.join(root, change.path);
  if (matches.length !== 1 || change.conflict || fs.lstatSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw changedSelection();
  if (expectedStatus !== undefined && change.xy.replace(/\./g, ' ') !== expectedStatus) throw changedSelection();
  const run = async (args: string[]) => {
    const r = await git(root, ['--literal-pathspecs', ...args]);
    if (r.code !== 0) throw new HttpError(500, r.err.trim() || 'Could not discard changes');
  };
  if (change.xy === '??') {
    await fsp.rm(abs, { force: true });
    return;
  }
  const [x, y] = change.xy;
  // Never overwrite a newly recreated file when bringing a deletion or rename back.
  const back = x === 'R' ? change.from : x === 'D' ? change.path : undefined;
  if (back && fs.lstatSync(path.join(root, back), { throwIfNoEntry: false })) throw changedSelection();
  if (x === 'R' || x === 'A' || x === 'C' || y === 'A') {
    if (x === 'R' && change.from) await run(['checkout', 'HEAD', '--', change.from]);
    await run(['rm', '-q', '--cached', '-f', '--ignore-unmatch', '--', change.path]);
    await fsp.rm(abs, { force: true });
    return;
  }
  await run(['checkout', 'HEAD', '--', change.path]);
}

export async function stage(dir: string, file: string, staged: boolean): Promise<void> {
  const root = await repoRoot(dir);
  if (!root) throw new HttpError(400, 'Not a git repository');
  const rel = repoPath(root, file);
  const r = staged ? await git(root, ['--literal-pathspecs', 'add', '--', rel]) : await git(root, ['--literal-pathspecs', 'reset', '-q', 'HEAD', '--', rel]);
  if (r.code !== 0) throw new HttpError(500, r.err.trim() || 'git failed');
}

/** Paths git ignores among the given ones (used to dim entries in the file tree). */
export async function ignored(dir: string, paths: string[]): Promise<Set<string>> {
  const root = await repoRoot(dir);
  if (!root || !paths.length) return new Set();
  const r = await git(root, ['check-ignore', '-z', '--stdin'], { input: paths.join('\0') });
  return new Set(r.out.split('\0').filter(Boolean));
}
