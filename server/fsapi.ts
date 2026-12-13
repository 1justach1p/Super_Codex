import { isUtf8 } from 'node:buffer';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { FsEntry } from '../shared/types.ts';
import * as git from './git.ts';
import { HttpError, isInside, isWindows, normPath, toPosix } from './util.ts';

/** Resolve a workspace-relative path and refuse anything that escapes the workspace. */
export function inWorkspace(root: string, rel: string): string {
  const abs = path.resolve(root, rel || '.');
  if (!isInside(root, abs)) throw new HttpError(400, 'Path is outside the workspace');
  return abs;
}

const changedCache = new Map<string, { at: number; paths: Promise<Map<string, string>> }>();

/**
 * Changed files of a repository (path → XY status), for the marks in the file tree. One light
 * `git status` (no line counts, unlike `git.status`), shared by the folders opened within a
 * couple of seconds of each other.
 */
function changedPaths(repo: string): Promise<Map<string, string>> {
  const t = Date.now();
  const hit = changedCache.get(repo);
  if (hit && t - hit.at < 2000) return hit.paths;
  const paths = git.git(repo, ['status', '--porcelain=v1', '-z', '--untracked-files=all']).then((r) => {
    const m = new Map<string, string>();
    const recs = r.out.split('\0');
    for (let i = 0; i < recs.length; i++) {
      const rec = recs[i];
      if (rec.length < 4) continue;
      const xy = rec.slice(0, 2);
      m.set(rec.slice(3), xy.trim() || '?');
      // A rename or copy is followed by the path it came from.
      if (xy[0] === 'R' || xy[0] === 'C') i++;
    }
    return m;
  });
  changedCache.set(repo, { at: t, paths });
  if (changedCache.size > 20) changedCache.delete(changedCache.keys().next().value!);
  return paths;
}

export async function listDir(root: string, rel: string, opts: { hidden?: boolean } = {}): Promise<FsEntry[]> {
  const dir = inWorkspace(root, rel);
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    throw new HttpError(404, `Cannot read directory: ${(e as Error).message}`);
  }
  const out: FsEntry[] = [];
  for (const e of entries) {
    if (!opts.hidden && e.name === '.DS_Store') continue;
    const abs = path.join(dir, e.name);
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isDir = (await fsp.stat(abs)).isDirectory();
      } catch {
        /* dangling link */
      }
    }
    out.push({ name: e.name, path: toPosix(path.relative(root, abs)), dir: isDir });
  }
  out.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));

  // Decorate with git state so the tree can dim ignored files and mark changed ones.
  const repo = await git.repoRoot(root);
  if (repo) {
    const absPaths = out.map((e) => toPosix(path.relative(repo, path.join(root, e.path))));
    const [ign, changed] = await Promise.all([git.ignored(root, absPaths), changedPaths(repo)]);
    out.forEach((e, i) => {
      const rp = absPaths[i];
      if (ign.has(rp)) e.ignored = true;
      if (e.dir) {
        if ([...changed.keys()].some((p) => p.startsWith(rp + '/'))) e.git = '•';
      } else if (changed.has(rp)) e.git = changed.get(rp)!.replace('??', 'U').slice(-1);
    });
  }
  return out;
}

const TEXT_LIMIT = 2_000_000;

export interface FileContent {
  path: string;
  size: number;
  mtime: number;
  kind: 'text' | 'image' | 'binary' | 'too_large';
  content?: string;
  mediaType?: string;
  /** The text is not valid UTF-8 (GBK, Latin-1…): `content` has replacement characters, so it must not be saved back. */
  lossy?: boolean;
}

const IMAGE_EXT: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.bmp': 'image/bmp' };

export async function readFile(root: string, rel: string): Promise<FileContent> {
  const abs = inWorkspace(root, rel);
  let st: fs.Stats;
  try {
    st = await fsp.stat(abs);
  } catch {
    throw new HttpError(404, 'File not found');
  }
  if (!st.isFile()) throw new HttpError(400, st.isDirectory() ? 'Path is a directory' : 'Not a regular file');
  const base = { path: toPosix(path.relative(root, abs)), size: st.size, mtime: st.mtimeMs };
  const ext = path.extname(abs).toLowerCase();
  if (IMAGE_EXT[ext] && ext !== '.svg') return { ...base, kind: 'image', mediaType: IMAGE_EXT[ext] };
  if (st.size > TEXT_LIMIT) return { ...base, kind: 'too_large' };
  const buf = await fsp.readFile(abs);
  for (let i = 0; i < Math.min(buf.length, 8192); i++) if (buf[i] === 0) return { ...base, kind: 'binary' };
  return { ...base, kind: 'text', content: buf.toString('utf8'), ...(isUtf8(buf) ? {} : { lossy: true }) };
}

export async function writeFile(root: string, rel: string, content: string, expectedMtime?: number): Promise<{ mtime: number }> {
  const abs = inWorkspace(root, rel);
  const st = await fsp.stat(abs).catch((e) => {
    if (e.code !== 'ENOENT') throw e;
    return null;
  });
  // Check the type before the encoding probe: opening a FIFO can block indefinitely.
  if (st && !st.isFile()) throw new HttpError(400, 'Not a regular file');
  if (expectedMtime !== undefined && (!st || Math.abs(st.mtimeMs - expectedMtime) > 2)) {
    throw new HttpError(409, 'The file changed on disk since it was opened', 'CONFLICT');
  }
  // A file in another encoding was read with replacement characters: writing that text back as
  // UTF-8 would destroy every character that is not ASCII.
  const current = st ? await fsp.readFile(abs) : null;
  if (current && !isUtf8(current)) throw new HttpError(415, 'This file is not UTF-8 text; saving it here would corrupt it.', 'NOT_UTF8');
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  await fsp.writeFile(abs, content, 'utf8');
  return { mtime: (await fsp.stat(abs)).mtimeMs };
}

export async function create(root: string, rel: string, dir: boolean): Promise<void> {
  const abs = inWorkspace(root, rel);
  if (fs.existsSync(abs)) throw new HttpError(409, 'A file or folder with that name already exists');
  if (dir) await fsp.mkdir(abs, { recursive: true });
  else {
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, '', { flag: 'wx' });
  }
}

export async function rename(root: string, from: string, to: string): Promise<void> {
  const a = inWorkspace(root, from);
  const b = inWorkspace(root, to);
  // Only the case changes (`foo.txt` → `Foo.txt`): on a case-insensitive disk the "destination"
  // that exists is the file itself, not a clash.
  const caseOnly = a !== b && a.toLowerCase() === b.toLowerCase() && sameFile(a, b);
  if (fs.existsSync(b) && !caseOnly) throw new HttpError(409, 'The destination already exists');
  await fsp.mkdir(path.dirname(b), { recursive: true });
  await fsp.rename(a, b);
}

function sameFile(a: string, b: string): boolean {
  const x = fs.statSync(a, { bigint: true, throwIfNoEntry: false });
  const y = fs.statSync(b, { bigint: true, throwIfNoEntry: false });
  return !!x && !!y && x.dev === y.dev && x.ino === y.ino;
}

export async function remove(root: string, rel: string): Promise<void> {
  const abs = inWorkspace(root, rel);
  // Compared the way `inWorkspace` does (case-insensitive on Windows): `../PROJ` is the root too.
  if (normPath(abs) === normPath(root)) throw new HttpError(400, 'Refusing to delete the workspace root');
  await fsp.rm(abs, { recursive: true, force: true });
}

// ───────────── folder picker (browses the host, directories only) ─────────────

export interface BrowseResult {
  path: string;
  parent: string | null;
  entries: { name: string; path: string }[];
  roots: { name: string; path: string }[];
  home: string;
  sep: string;
}

function driveRoots(): { name: string; path: string }[] {
  if (!isWindows) return [{ name: '/', path: '/' }];
  const out: { name: string; path: string }[] = [];
  for (let c = 65; c <= 90; c++) {
    const d = `${String.fromCharCode(c)}:\\`;
    try {
      if (fs.existsSync(d)) out.push({ name: d, path: d });
    } catch {
      /* drive not ready */
    }
  }
  return out;
}

export async function browse(target?: string): Promise<BrowseResult> {
  const home = os.homedir();
  const dir = path.resolve(target?.trim() || home);
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    throw new HttpError(404, `Cannot open folder: ${(e as Error).message}`);
  }
  const dirs: { name: string; path: string }[] = [];
  for (const e of entries) {
    if (e.name.startsWith('$') || e.name === 'System Volume Information') continue;
    let isDir = e.isDirectory();
    if (e.isSymbolicLink()) {
      try {
        isDir = fs.statSync(path.join(dir, e.name)).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (isDir) dirs.push({ name: e.name, path: path.join(dir, e.name) });
  }
  dirs.sort((a, b) => Number(a.name.startsWith('.')) - Number(b.name.startsWith('.')) || a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  const parent = path.dirname(dir);
  return { path: dir, parent: parent === dir ? null : parent, entries: dirs, roots: driveRoots(), home, sep: path.sep };
}

export async function makeDir(parent: string, name: string): Promise<string> {
  if (!name.trim() || /[\\/:*?"<>|]/.test(name)) throw new HttpError(400, 'Invalid folder name');
  const abs = path.join(path.resolve(parent), name.trim());
  await fsp.mkdir(abs, { recursive: true });
  return abs;
}

// ───────────── fuzzy file search for @-mentions ─────────────

const SKIP = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'target', '.next', '.cache', '.idea', '.gradle', '.tox', '.mypy_cache', '.pytest_cache', 'coverage', '.turbo']);
const fileLists = new Map<string, { at: number; files: string[] }>();

async function allFiles(root: string): Promise<string[]> {
  const hit = fileLists.get(root);
  if (hit && Date.now() - hit.at < 15_000) return hit.files;
  let files: string[] = [];
  const repo = await git.repoRoot(root);
  if (repo) {
    // Tracked + untracked-but-not-ignored, exactly what the user considers "project files".
    const r = await git.git(root, ['ls-files', '-co', '--exclude-standard', '-z'], { maxBytes: 16_000_000 });
    if (r.code === 0) files = r.out.split('\0').filter(Boolean);
  }
  if (!files.length) {
    const stack = [root];
    while (stack.length && files.length < 40_000) {
      const dir = stack.pop()!;
      let entries: fs.Dirent[];
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of entries) {
        if (e.isDirectory()) {
          if (!SKIP.has(e.name)) stack.push(path.join(dir, e.name));
        } else files.push(toPosix(path.relative(root, path.join(dir, e.name))));
      }
    }
  }
  fileLists.set(root, { at: Date.now(), files });
  return files;
}

export function invalidateFileList(root: string): void {
  fileLists.delete(root);
}

function score(file: string, q: string): number {
  const f = file.toLowerCase();
  const base = f.slice(f.lastIndexOf('/') + 1);
  if (!q) return 1;
  if (base === q) return 1000;
  if (base.startsWith(q)) return 800 - base.length;
  const bi = base.indexOf(q);
  if (bi >= 0) return 600 - bi - base.length * 0.1;
  const fi = f.indexOf(q);
  if (fi >= 0) return 400 - fi * 0.5 - f.length * 0.05;
  // Subsequence match, rewarding consecutive characters.
  let i = 0;
  let run = 0;
  let s = 0;
  for (let k = 0; k < f.length && i < q.length; k++) {
    if (f[k] === q[i]) {
      i++;
      run++;
      s += run * 2;
    } else run = 0;
  }
  return i === q.length ? 100 + s - f.length * 0.05 : -1;
}

export async function searchFiles(root: string, query: string, limit = 40): Promise<{ path: string; dir: boolean }[]> {
  const files = await allFiles(root);
  const q = toPosix(query.trim().toLowerCase());
  if (!q) {
    // No query yet: offer top-level entries.
    const top = await fsp.readdir(root, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
    return top
      .filter((e) => !SKIP.has(e.name))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, limit)
      .map((e) => ({ path: e.name, dir: e.isDirectory() }));
  }
  const dirs = new Set<string>();
  for (const f of files) {
    const i = f.lastIndexOf('/');
    if (i > 0) dirs.add(f.slice(0, i));
  }
  const scored: { path: string; dir: boolean; s: number }[] = [];
  for (const f of files) {
    const s = score(f, q);
    if (s > 0) scored.push({ path: f, dir: false, s });
  }
  for (const d of dirs) {
    const s = score(d, q);
    if (s > 0) scored.push({ path: d, dir: true, s: s - 5 });
  }
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, limit).map(({ path: p, dir }) => ({ path: p, dir }));
}
