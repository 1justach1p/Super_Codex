import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ID, Workspace } from '../shared/types.ts';
import { git } from './git.ts';
import { dataDir } from './paths.ts';
import { HttpError, errMessage, isInside, isWindows, toPosix, writeFileAtomic } from './util.ts';

// Workspace snapshots, so the files an agent turn changed can be put back.
//
// Each workspace gets a private git repository under the data directory that uses the
// workspace as its work tree (the approach opencode takes). The user's own repository, its
// index and its history are never touched. A snapshot is a tree object: taking one after
// little has changed costs a directory scan, and it captures everything a turn did, whichever
// engine ran it and whether it went through an edit tool or a shell command.
//
// Nothing in a snapshot repository is ever packed or pruned, so what goes into it is limited:
//  - Links (symbolic links, NTFS junctions) are not followed. Git on Windows walks into them like
//    folders: a junction to another drive was copied into the repository whole (tens of GB), and
//    restoring through it would have written outside the workspace.
//  - A file over `maxFileBytes` is left out (archives, disk images, dumps, databases: every change
//    would store another full copy).
//  - A repository that outgrows `maxRepoBytes` starts over, and `prune` removes the repositories
//    of folders that are gone or that nobody has used for a long while.

export interface TurnSnapshot {
  /** Tree before the turn started. */
  before: string;
  /** Tree after it ended. */
  after?: string;
  /** Workspace-relative paths (forward slashes) the turn changed. */
  files?: string[];
  /** The workspace whose snapshot repository holds `before`/`after` (pass it as `repo` to `plan`/`restore`). */
  workspaceId?: ID;
}

export interface RestorePlan {
  path: string;
  /** `restore` = put the earlier content back · `delete` = the file did not exist then. */
  action: 'restore' | 'delete';
}

/** Heavy generated folders that are not worth snapshotting, on top of the project's own ignore rules. */
const DEFAULT_EXCLUDES = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '.gradle/', '.next/', '.nuxt/', '.turbo/', '.cache/', '.parcel-cache/', 'target/', '.DS_Store', 'Thumbs.db'];
const TAKE_BUDGET_MS = 25_000;
/** A workspace whose snapshot takes this long is too big to snapshot on every turn. */
const SLOW_MS = 12_000;
/** Time allowed for reading the workspace's folders for links, for listing what is new or changed, and for sizing those files. */
const LINK_WALK_MS = 8_000;
const LIST_MS = 15_000;
const SIZE_SCAN_MS = 10_000;
/** The size of a snapshot repository is looked at on the first snapshot of a run, then on every this-many-th. */
const SIZE_CHECK_EVERY = 20;
const TOO_LARGE = 'the workspace is too large to snapshot on every turn';
const MB = 1024 * 1024;

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface SnapshotLimits {
  /** A file bigger than this is left out of snapshots. */
  maxFileBytes: number;
  /** A snapshot repository bigger than this starts over (the checkpoints in it can no longer be restored). */
  maxRepoBytes: number;
}

const DEFAULT_LIMITS: SnapshotLimits = {
  maxFileBytes: envNumber('SUPER_CODEX_SNAPSHOT_MAX_FILE_MB', 32) * MB,
  maxRepoBytes: envNumber('SUPER_CODEX_SNAPSHOT_MAX_REPO_MB', 3072) * MB,
};
/** A snapshot repository whose index has not changed for this long is removed by `prune`. */
const IDLE_MS = envNumber('SUPER_CODEX_SNAPSHOT_IDLE_DAYS', 30) * 86_400_000;

/** Folders that are never snapshotted (or are not the workspace's own files), so nothing looks into them. */
const NOT_WALKED = new Set([...DEFAULT_EXCLUDES.filter((e) => e.endsWith('/')).map((e) => e.slice(0, -1).toLowerCase()), '.git', '.hg', '.svn']);

/**
 * The links (symbolic links and NTFS junctions) below `root`, as paths relative to it with forward
 * slashes; undefined when reading the folders took longer than `budgetMs`.
 */
async function findLinks(root: string, budgetMs: number): Promise<string[] | undefined> {
  const deadline = Date.now() + budgetMs;
  const links: string[] = [];
  let level = [''];
  while (level.length) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 32) {
      if (Date.now() > deadline) return undefined;
      await Promise.all(
        level.slice(i, i + 32).map(async (rel) => {
          const entries = await fsp.readdir(path.join(root, rel), { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
          for (const e of entries) {
            const child = rel ? `${rel}/${e.name}` : e.name;
            if (e.isSymbolicLink()) links.push(child);
            else if (e.isDirectory() && !NOT_WALKED.has(e.name.toLowerCase())) next.push(child);
          }
        }),
      );
    }
    level = next;
  }
  return links.sort();
}

/** `rel` as a line of an ignore file that matches exactly that path, counted from the top of the work tree. */
function ignoreLine(rel: string): string {
  return `/${rel.replace(/[\\*?[\]]/g, '\\$&').replace(/ +$/, (s) => s.replace(/ /g, '\\ '))}`;
}

/** The files among `files` (relative to `root`) bigger than `limit` bytes; undefined when sizing them took longer than `budgetMs`. */
async function oversize(root: string, files: string[], limit: number, budgetMs: number): Promise<string[] | undefined> {
  const deadline = Date.now() + budgetMs;
  const big: string[] = [];
  let next = 0;
  let late = false;
  const worker = async () => {
    while (next < files.length && !late) {
      const f = files[next++];
      if (Date.now() > deadline) {
        late = true;
        return;
      }
      // A file that is gone by now was deleted since it was listed.
      const st = await fsp.lstat(path.join(root, f)).catch(() => undefined);
      if (st && st.size > limit) big.push(f);
    }
  };
  await Promise.all(Array.from({ length: Math.min(64, files.length) }, worker));
  return late ? undefined : big.sort();
}

/** Checkout can replace a directory (or a file in the way of a directory). Neither
 * that nor traversing a link is a safe way of restoring a single regular file. */
async function safeTarget(root: string, rel: string): Promise<boolean> {
  const parts = rel.split('/');
  if (path.isAbsolute(rel) || rel !== toPosix(rel) || parts.some((s) => !s || s === '.' || s === '..' || s.toLowerCase() === '.git')) return false;
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    try {
      const st = await fsp.lstat(cur);
      if (i === parts.length - 1) return st.isFile();
      if (!st.isDirectory()) return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT';
    }
  }
  return false;
}

interface RestoreOptions {
  repo?: ID;
  /** A tree alone does not identify the ignored/oversized files at the start of a turn. */
  turnId?: ID;
}

function exclusionsFile(repo: ID, tree: string, turnId?: ID): string {
  return dataDir('snapshots', repo, 'info', `${tree}${turnId ? '.' + turnId : ''}.excluded`);
}

export class Snapshots {
  private disabled = new Map<ID, string>();
  /** Disabled because a snapshot took too long (not because one failed): a turn already under way still gets its closing one. */
  private slow = new Set<ID>();
  private ready = new Set<ID>();
  private chains = new Map<ID, Promise<unknown>>();
  /** Git before 2.25 has no `--pathspec-from-file`: big files cannot be left out one by one there. */
  private noPathspecFile = false;
  /** What each repository's ignore file holds, and which links it names (the file is only written when they change). */
  private excludes = new Map<ID, string>();
  private links = new Map<ID, Set<string>>();
  private takes = new Map<ID, number>();
  /** What was already logged for a workspace, so a turn does not repeat it. */
  private told = new Set<string>();
  readonly limits: SnapshotLimits;

  constructor(limits: Partial<SnapshotLimits> = {}) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
  }

  private dir(ws: Workspace): string {
    return dataDir('snapshots', ws.id);
  }

  /** `repo`: the workspace whose snapshot repository to use (default: `ws`'s own), on `ws`'s folder. */
  private run(ws: Workspace, args: string[], opts: { timeoutMs?: number; maxBytes?: number; input?: string; repo?: ID } = {}) {
    const { repo, ...rest } = opts;
    return git(ws.path, [`--git-dir=${dataDir('snapshots', repo ?? ws.id)}`, `--work-tree=${ws.path}`, ...args], rest);
  }

  /** One git operation at a time per snapshot repository (they share an index). */
  private serial<T>(key: ID, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  /** Why snapshots are off for this workspace, if they are. */
  reason(ws: Workspace): string | undefined {
    return this.disabled.get(ws.id);
  }

  private async init(ws: Workspace, after = false): Promise<boolean> {
    if (this.disabled.has(ws.id) && !(after && this.slow.has(ws.id) && this.ready.has(ws.id))) return false;
    if (this.ready.has(ws.id)) return true;
    const dir = this.dir(ws);
    try {
      if (!fs.existsSync(path.join(dir, 'HEAD'))) {
        await fsp.mkdir(dir, { recursive: true });
        const r = await git(ws.path, ['init', '--quiet', '--bare', dir], { timeoutMs: 15_000 });
        if (r.code === 127 || r.code === 126) return false;
        if (r.code !== 0) throw new Error(r.err.trim() || 'git init failed');
        // Settings go straight into the config file: one write instead of a process per key.
        // Bytes are stored exactly as they are on disk (no line-ending conversion).
        const cfg = path.join(dir, 'config');
        const base = (await fsp.readFile(cfg, 'utf8').catch(() => '')).replace(/^\s*bare\s*=.*$/m, '\tbare = false');
        await fsp.writeFile(cfg, `${base.trimEnd()}\n[core]\n\tautocrlf = false\n\tsafecrlf = false\n\tlongpaths = true\n\tfilemode = false\n\tfsmonitor = false\n\tuntrackedCache = true\n[gc]\n\tauto = 0\n[advice]\n\taddEmbeddedRepo = false\n`);
        await fsp.mkdir(path.join(dir, 'info'), { recursive: true });
        await fsp.writeFile(path.join(dir, 'info', 'exclude'), `${DEFAULT_EXCLUDES.join('\n')}\n`);
      }
      // A killed git process can leave its lock behind.
      await fsp.rm(path.join(dir, 'index.lock'), { force: true });
      this.ready.add(ws.id);
      return true;
    } catch (e) {
      this.disabled.set(ws.id, `snapshots could not be set up: ${errMessage(e)}`);
      return false;
    }
  }

  private tell(ws: Workspace, key: string, message: string): void {
    if (this.told.has(`${ws.id}:${key}`)) return;
    this.told.add(`${ws.id}:${key}`);
    console.log(`[snapshots] ${ws.name}: ${message}`);
  }

  /**
   * Start the repository over when it has outgrown its limit (looked at on the first snapshot of a
   * run, then now and then). Whether it did.
   */
  private async startOverIfOutgrown(ws: Workspace): Promise<boolean> {
    const n = (this.takes.get(ws.id) ?? 0) + 1;
    this.takes.set(ws.id, n);
    if (n % SIZE_CHECK_EVERY !== 1) return false;
    const r = await git(ws.path, [`--git-dir=${this.dir(ws)}`, 'count-objects', '-v'], { timeoutMs: 30_000 });
    if (r.code !== 0) return false;
    const kib = (key: string) => Number(new RegExp(`^${key}: (\\d+)`, 'm').exec(r.out)?.[1] ?? 0);
    if ((kib('size') + kib('size-pack') + kib('size-garbage')) * 1024 <= this.limits.maxRepoBytes) return false;
    console.warn(`[snapshots] ${ws.name}: the snapshot repository outgrew ${Math.round(this.limits.maxRepoBytes / MB)} MB and starts over; checkpoints taken before cannot be restored any more`);
    this.ready.delete(ws.id);
    this.excludes.delete(ws.id);
    this.links.delete(ws.id);
    await fsp.rm(this.dir(ws), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
    return true;
  }

  /**
   * What the next snapshot must leave out: links (on Windows, where Git follows them) go into the
   * repository's ignore file, and the files over the size limit among those that are new or
   * changed are returned. Undefined when finding out took too long (the workspace is too big).
   */
  private async leaveOut(ws: Workspace): Promise<string[] | undefined | null> {
    if (isWindows) {
      const links = await findLinks(ws.path, LINK_WALK_MS);
      if (!links) return undefined;
      await this.writeExcludes(ws, links);
    }
    const listed = await this.run(ws, ['ls-files', '-z', '--others', '--modified', '--exclude-standard'], { timeoutMs: LIST_MS, maxBytes: 64_000_000 });
    if (listed.code === null) return undefined;
    if (listed.code !== 0) return null; // A transient Git failure is not a workspace size limit.
    const big = await oversize(ws.path, listed.out.split('\0').filter(Boolean), this.limits.maxFileBytes, SIZE_SCAN_MS);
    if (big?.length) this.tell(ws, 'big', `${big.length} file(s) over ${Math.round(this.limits.maxFileBytes / MB)} MB are left out of snapshots (first: ${big[0]})`);
    return big;
  }

  private async writeExcludes(ws: Workspace, links: string[]): Promise<void> {
    const text = `${DEFAULT_EXCLUDES.join('\n')}\n${links.length ? `# Links lead anywhere: they are not followed.\n${links.map(ignoreLine).join('\n')}\n` : ''}`;
    if (this.excludes.get(ws.id) === text) return;
    const info = path.join(this.dir(ws), 'info');
    await fsp.mkdir(info, { recursive: true });
    await fsp.writeFile(path.join(info, 'exclude'), text);
    const known = this.links.get(ws.id);
    const fresh = links.filter((l) => !known?.has(l));
    // What an earlier snapshot took through a link is let go too (ignore rules do not touch tracked files).
    for (let i = 0; i < fresh.length; i += 100) {
      const rm = await this.run(ws, ['rm', '-r', '-q', '--cached', '--ignore-unmatch', '--', ...fresh.slice(i, i + 100).map((l) => `:(literal)${l}`)], { timeoutMs: 20_000 });
      if (rm.code !== 0) throw new Error(rm.err || 'Could not exclude a link from the snapshot');
    }
    this.links.set(ws.id, new Set(links));
    this.excludes.set(ws.id, text);
    if (fresh.length) this.tell(ws, `links:${fresh.join('|')}`, `${fresh.length} link(s) are not followed by snapshots (${fresh.slice(0, 3).join(', ')}${fresh.length > 3 ? ', …' : ''})`);
  }

  /**
   * Record the current state of the workspace; undefined when snapshots are unavailable for it.
   * `after`: the closing snapshot of a turn whose opening one was taken, still taken when that
   * opening one turned out too slow (which switches snapshots off from the next turn on).
   */
  take(ws: Workspace, opts: { after?: boolean; turnId?: ID } = {}): Promise<string | undefined> {
    return this.serial(ws.id, async () => {
      if (!(await this.init(ws, opts.after))) return undefined;
      // Never while closing a turn: the snapshot that opened it has to stay good.
      if (!opts.after && (await this.startOverIfOutgrown(ws)) && !(await this.init(ws))) return undefined;
      const t0 = Date.now();
      const skip = await this.leaveOut(ws);
      if (skip === null) return undefined;
      if (!skip) {
        this.slow.delete(ws.id);
        this.disabled.set(ws.id, TOO_LARGE);
        return undefined;
      }
      // Only an opening snapshot is a rewind target. Never infer absence from a partial list.
      const ignored = opts.after ? undefined : await this.run(ws, ['ls-files', '-z', '--others', '--ignored', '--directory', '--exclude-standard'], { timeoutMs: LIST_MS, maxBytes: 64_000_000 });
      if (ignored && ignored.code !== 0) return undefined;
      const base = ['add', '-A', '--ignore-errors'];
      // Big files are left out with excluding pathspecs, which also keeps the ones already tracked from being added again.
      let add = skip.length && !this.noPathspecFile ? await this.run(ws, [...base, '--pathspec-from-file=-', '--pathspec-file-nul'], { timeoutMs: TAKE_BUDGET_MS, input: ['.', ...skip.map((f) => `:(exclude,literal)${f}`)].join('\0') }) : undefined;
      if (add && add.code !== null && add.code !== 0 && /pathspec-from-file|unknown option/i.test(add.err)) {
        this.noPathspecFile = true;
        add = undefined;
      }
      if (!add && skip.length) return undefined; // Old Git: never fall back to storing oversized files.
      add ??= await this.run(ws, [...base, '.'], { timeoutMs: TAKE_BUDGET_MS });
      if (add.code === null) {
        await fsp.rm(path.join(this.dir(ws), 'index.lock'), { force: true }).catch(() => {});
        this.slow.delete(ws.id);
        this.disabled.set(ws.id, TOO_LARGE);
        return undefined;
      }
      if (add.code !== 0) return undefined;
      const tree = await this.run(ws, ['write-tree'], { timeoutMs: 15_000 });
      if (tree.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tree.out.trim())) return undefined;
      if (Date.now() - t0 > SLOW_MS && !this.disabled.has(ws.id)) {
        this.slow.add(ws.id);
        this.disabled.set(ws.id, TOO_LARGE);
      }
      const id = tree.out.trim();
      if (!ignored) return id;
      const file = exclusionsFile(ws.id, id, opts.turnId);
      // Callers without a turn id can only address the tree. Keep the union in that case.
      const previous = await fsp.readFile(file, 'utf8').catch((err) => {
        if (err.code !== 'ENOENT') throw err;
        return '[]';
      });
      const protectedPaths = new Set<string>([...JSON.parse(previous), ...skip, ...(this.links.get(ws.id) ?? [])]);
      for (const f of ignored.out.split('\0')) if (f) protectedPaths.add(toPosix(f).replace(/\/$/, ''));
      await writeFileAtomic(file, JSON.stringify([...protectedPaths]));
      return id;
    });
  }

  /** Paths that differ between two snapshots. */
  async changed(ws: Workspace, a: string, b: string): Promise<string[]> {
    if (a === b) return [];
    const r = await this.serial(ws.id, () => this.run(ws, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', a, b], { timeoutMs: 20_000, maxBytes: 16_000_000 }));
    if (r.code !== 0) throw new Error(r.err || 'Could not list snapshot changes');
    return r.out.split('\0').filter(Boolean).map(toPosix);
  }

  /** Lines added and removed between two snapshots (binary files count as nothing). */
  async stat(ws: Workspace, a: string, b: string): Promise<{ added: number; removed: number }> {
    if (a === b) return { added: 0, removed: 0 };
    const r = await this.serial(ws.id, () => this.run(ws, ['diff-tree', '-r', '--no-renames', '--numstat', a, b], { timeoutMs: 20_000, maxBytes: 16_000_000 }));
    let added = 0;
    let removed = 0;
    for (const line of r.out.split('\n')) {
      const m = line.match(/^(\d+)\t(\d+)\t/);
      if (m) {
        added += Number(m[1]);
        removed += Number(m[2]);
      }
    }
    return { added, removed };
  }

  /**
   * What restoring `files` to their state in `tree` would do. `repo`: the workspace whose
   * snapshots hold `tree`, when it is not `ws` (a conversation handed off to another folder).
   * Throws when that repository does not have the tree.
   */
  plan(ws: Workspace, tree: string, files: string[], opts: RestoreOptions = {}): Promise<RestorePlan[]> {
    return this.serial(opts.repo ?? ws.id, () => this.planNow(ws, tree, files, opts));
  }

  private async planNow(ws: Workspace, tree: string, files: string[], opts: RestoreOptions): Promise<RestorePlan[]> {
    if (!files.length) return [];
    const repo = opts.repo ?? ws.id;
    const r = await this.run(ws, ['ls-tree', '-r', '--name-only', '-z', tree], { timeoutMs: 20_000, maxBytes: 64_000_000, repo });
    // Not an empty tree: read as one, every file the turns changed would be deleted.
    if (r.code !== 0) throw new HttpError(409, 'This checkpoint is not among the snapshots of this folder.', 'SNAPSHOT_MISSING');
    const key = (s: string) => isWindows || process.platform === 'darwin' ? s.toLowerCase() : s;
    const inTree = new Map(r.out.split('\0').filter(Boolean).map((s) => [key(s), s]));
    const manifest = await fsp.readFile(exclusionsFile(repo, tree, opts.turnId), 'utf8').catch(() => null);
    // Legacy checkpoints cannot prove a missing path was created during this turn.
    const excluded = manifest === null ? null : new Set<string>(JSON.parse(manifest).map(key));
    const out: RestorePlan[] = [];
    for (const f of [...new Set(files)].sort()) {
      if (excluded) {
        const parts = toPosix(f).split('/');
        if (parts.some((_, i) => excluded.has(key(parts.slice(0, i + 1).join('/'))))) continue;
      }
      if (!(await safeTarget(ws.path, f))) continue;
      if (inTree.has(key(f))) {
        if (inTree.get(key(f)) === f) out.push({ path: f, action: 'restore' });
      } else if (excluded && fs.existsSync(path.join(ws.path, f))) out.push({ path: f, action: 'delete' });
    }
    return out;
  }

  /** Put `files` back to their state in `tree`: earlier content is restored, files created later are removed. */
  async restore(ws: Workspace, tree: string, files: string[], opts: RestoreOptions = {}): Promise<{ restored: string[]; removed: string[]; failed: string[] }> {
    const repo = opts.repo ?? ws.id;
    const restored: string[] = [];
    const removed: string[] = [];
    const failed: string[] = [];
    const root = path.resolve(ws.path);
    await this.serial(repo, async () => {
      const plan = await this.planNow(ws, tree, files, opts);
      const back = plan.filter((p) => p.action === 'restore').map((p) => p.path);
      // In batches: a command line has a length limit.
      for (let i = 0; i < back.length; i += 200) {
        const batch = back.slice(i, i + 200);
        const r = await this.run(ws, ['--literal-pathspecs', 'checkout', tree, '--', ...batch], { timeoutMs: 60_000, repo });
        if (r.code === 0) restored.push(...batch);
        else {
          // One unwritable file must not block the others.
          for (const f of batch) {
            const one = await this.run(ws, ['--literal-pathspecs', 'checkout', tree, '--', f], { timeoutMs: 20_000, repo });
            (one.code === 0 ? restored : failed).push(f);
          }
        }
      }
      for (const p of plan.filter((x) => x.action === 'delete')) {
        const abs = path.resolve(root, p.path);
        // Paths come from our own snapshot, but never step outside the workspace regardless.
        if (abs === root || !isInside(root, abs) || !(await safeTarget(root, p.path))) {
          failed.push(p.path);
          continue;
        }
        try {
          await fsp.rm(abs, { force: true });
          removed.push(p.path);
        } catch {
          failed.push(p.path);
        }
      }
    });
    return { restored, removed, failed };
  }

  /** Forget a workspace's snapshots (when it is removed from the app). */
  async drop(workspaceId: ID): Promise<void> {
    this.ready.delete(workspaceId);
    this.disabled.delete(workspaceId);
    this.slow.delete(workspaceId);
    this.excludes.delete(workspaceId);
    this.links.delete(workspaceId);
    this.takes.delete(workspaceId);
    await fsp.rm(dataDir('snapshots', workspaceId), { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Remove the snapshot repositories of workspaces that are gone (`known`: the ones that exist) and
   * of those whose repository nobody has changed for `idleMs`; the ids removed. With no workspaces
   * at all they were not loaded, so nothing counts as gone then.
   */
  async prune(known: ReadonlySet<ID>, idleMs = IDLE_MS): Promise<ID[]> {
    const root = dataDir('snapshots');
    const names = await fsp.readdir(root).catch(() => [] as string[]);
    const removed: ID[] = [];
    for (const name of names) {
      // In use in this run.
      if (this.ready.has(name) || this.chains.has(name)) continue;
      const dir = path.join(root, name);
      let stale = known.size > 0 && !known.has(name);
      if (!stale) {
        const st = await fsp.stat(path.join(dir, 'index')).catch(() => fsp.stat(dir).catch(() => undefined));
        stale = !!st && Date.now() - st.mtimeMs > idleMs;
      }
      if (!stale) continue;
      await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {});
      removed.push(name);
    }
    return removed;
  }
}
