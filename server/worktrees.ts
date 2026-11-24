import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { ID, Workspace, WorktreeInfo } from '../shared/types.ts';
import { git, repoRoot } from './git.ts';
import { dataDir } from './paths.ts';
import type { Store } from './store.ts';
import { errMessage, expandHome, HttpError, isInside, newId, normPath, now } from './util.ts';

// Managed Git worktrees, as the Codex app has them. A conversation can work in a worktree of
// its project instead of the local checkout, so several agents change one repository without
// touching each other's files (or the user's).
//
// - A worktree is made in the app's data folder (Settings can move it), from the HEAD of the
//   branch the local checkout is on, on a detached HEAD: no branch is made as a side effect.
//   "Create branch here" names it.
// - A new conversation in a worktree brings the local checkout's uncommitted changes along (a
//   copy; the local checkout keeps them). Ignored files are not copied, except those listed in
//   `.worktreeinclude` (gitignore patterns) and an ignored `AGENTS.override.md`.
// - Hand off moves a conversation and its code between the local checkout and its worktree:
//   into the worktree, the local changes move along (a `git stash` of them is left behind as a
//   backup); back to local, what the worktree changed since it started is applied to the local
//   checkout and the worktree's folder is removed. Handing off again makes it anew, in the same
//   place.
// - Before a worktree's folder is deleted (its conversation archived, more worktrees than the
//   limit, handed off) its state is kept as a commit under `refs/super-codex/worktrees/<id>`,
//   from which it can be restored.
//
// A worktree is a workspace of its own (files, Git panel, checkpoints, `@` mentions all work
// on it unchanged) that is not listed as a project: its conversation shows under its project.

const BOT = { GIT_AUTHOR_NAME: 'Super Codex', GIT_AUTHOR_EMAIL: 'super-codex@localhost', GIT_COMMITTER_NAME: 'Super Codex', GIT_COMMITTER_EMAIL: 'super-codex@localhost' };
const LONG = 180_000;
/** Patches and file lists can be large; a cut-off patch would be a broken one. */
const BIG = 1 << 30;

export const snapshotRef = (id: ID) => `refs/super-codex/worktrees/${id}`;
/** Where `WorktreeInfo.startCommit` is kept alive (not under `snapshotRef`, which is a ref itself). */
export const startRef = (id: ID) => `refs/super-codex/worktree-start/${id}`;

function lastLines(text: string, n = 4): string {
  return text.trim().split(/\r?\n/).slice(-n).join('\n');
}

async function must(cwd: string, args: string[], opts: { input?: string | Buffer; env?: Record<string, string> } = {}): Promise<{ out: string; buf: Buffer }> {
  const r = await git(cwd, args, { timeoutMs: LONG, maxBytes: BIG, ...opts });
  if (r.code !== 0) throw new Error(`git ${args[0]}: ${lastLines(r.err || r.out) || `exit code ${r.code}`}`);
  return r;
}

/**
 * A worktree whose folder was deleted outside the app is still registered in its repository,
 * and Git refuses to add one at that path ("missing but already registered") until that is
 * cleared. Only this path: `worktree prune` would also drop the user's own worktrees that are
 * merely out of reach (on a drive not plugged in).
 */
async function forgetMissing(top: string, root: string): Promise<void> {
  if (!fs.existsSync(root)) await git(top, ['worktree', 'remove', '--force', '--force', root], { timeoutMs: LONG });
}

/**
 * The tree of everything in the folder now — tracked and untracked files, not ignored ones —
 * built in a scratch index, so the folder's own index and files are left as they are.
 */
export async function stateTree(dir: string): Promise<string> {
  const index = path.join(os.tmpdir(), `sc-worktree-${process.pid}-${randomBytes(6).toString('hex')}.index`);
  const env = { GIT_INDEX_FILE: index };
  try {
    // Starting from a copy of the real index spares hashing every unchanged file again.
    const real = (await git(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).out.trim();
    // (With its times too: Git trusts an entry's stat data against the index file's own time,
    // and a copy elsewhere than Windows would get a fresh one, hiding a same-second edit.)
    const copied =
      real &&
      (await fsp.copyFile(real, index).then(
        async () => {
          const st = await fsp.stat(real);
          await fsp.utimes(index, st.atime, st.mtime);
          return true;
        },
        () => false,
      ));
    if (!copied) await must(dir, ['read-tree', 'HEAD'], { env });
    await must(dir, ['add', '-A', '--', ':/'], { env });
    return (await must(dir, ['write-tree'], { env })).out.trim();
  } finally {
    await fsp.rm(index, { force: true }).catch(() => {});
  }
}

/**
 * Make a clean checkout's files hold `tree`, its index staying at HEAD: what differs shows as
 * uncommitted changes (and files the tree adds as untracked ones), as in the folder it came from.
 */
async function materialize(dir: string, tree: string): Promise<void> {
  await must(dir, ['read-tree', '-u', '--reset', tree]);
  await must(dir, ['reset', '-q']);
}

/**
 * Copy the ignored files `.worktreeinclude` lists (gitignore patterns, at the repository's top)
 * and an ignored `AGENTS.override.md` into a new worktree. Symlinks are skipped and existing
 * files are not overwritten.
 */
export async function copyIncluded(src: string, dst: string): Promise<number> {
  const files: string[] = [];
  const list = path.join(src, '.worktreeinclude');
  if (fs.existsSync(list)) {
    const r = await git(src, ['ls-files', '-z', '--others', '--ignored', `--exclude-from=${list}`], { timeoutMs: LONG, maxBytes: BIG });
    if (r.code === 0) files.push(...r.out.split('\0').filter(Boolean));
  }
  if (fs.existsSync(path.join(src, 'AGENTS.override.md'))) files.push('AGENTS.override.md');
  if (!files.length) return 0;
  // Only what Git ignores: everything else came over with the worktree's own files.
  const ig = await git(src, ['check-ignore', '-z', '--stdin'], { input: files.join('\0') + '\0', timeoutMs: LONG, maxBytes: BIG });
  const ignored = [...new Set(ig.out.split('\0').filter(Boolean))];
  let n = 0;
  const copy = async (rel: string) => {
    const from = path.join(src, rel);
    const to = path.join(dst, rel);
    if (!isInside(src, from) || !isInside(dst, to)) return;
    const st = await fsp.lstat(from).catch(() => null);
    if (!st?.isFile()) return;
    if (fs.existsSync(to)) return;
    await fsp.mkdir(path.dirname(to), { recursive: true });
    await fsp.copyFile(from, to, fs.constants.COPYFILE_EXCL).then(
      () => void n++,
      () => {},
    );
  };
  for (let i = 0; i < ignored.length; i += 32) await Promise.all(ignored.slice(i, i + 32).map(copy));
  return n;
}

export interface CreateOptions {
  /** A branch to start from; the local checkout's current one when unset. */
  base?: string;
  /** The local checkout's uncommitted changes: copied, moved (a stash is left behind), or left. */
  carry: 'copy' | 'move' | 'none';
  /** Make it again for a conversation that had one (same id and place). */
  reuse?: Workspace;
}

export class Worktrees {
  /** One Git operation at a time per repository (worktree commands lock its admin folder). */
  private chains = new Map<string, Promise<unknown>>();

  private store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  /** Where new worktrees are made. */
  home(): string {
    const r = this.store.settings.worktrees?.root?.trim();
    return r ? path.resolve(expandHome(r)) : dataDir('worktrees');
  }

  /** The project a workspace belongs to: itself, or the one a worktree was made from. */
  projectOf(ws: Workspace): Workspace {
    return (ws.worktree && this.store.workspaces.get(ws.worktree.parentId)) || ws;
  }

  children(projectId: ID): Workspace[] {
    return [...this.store.workspaces.values()].filter((w) => w.worktree?.parentId === projectId);
  }

  private serial<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.chains.set(
      key,
      next.catch(() => {}),
    );
    return next;
  }

  private parentOf(ws: Workspace): Workspace {
    const parent = ws.worktree ? this.store.workspaces.get(ws.worktree.parentId) : undefined;
    if (!parent || !fs.existsSync(parent.path)) throw new HttpError(409, 'The project this worktree was made from is gone.', 'WORKTREE_PARENT_GONE');
    return parent;
  }

  private async topOf(project: Workspace): Promise<string> {
    const top = await repoRoot(project.path);
    if (!top) throw new HttpError(400, 'This project is not a Git repository.', 'WORKTREE_NO_REPO');
    return top;
  }

  /** The branches a worktree can start from, most recently used first. */
  async branches(project: Workspace): Promise<{ isRepo: boolean; current: string; branches: string[]; hasCommits: boolean }> {
    const top = await repoRoot(project.path);
    if (!top) return { isRepo: false, current: '', branches: [], hasCommits: false };
    const [cur, list, head] = await Promise.all([
      git(top, ['symbolic-ref', '--short', '-q', 'HEAD']),
      git(top, ['for-each-ref', '--sort=-committerdate', '--count=60', '--format=%(refname:short)', 'refs/heads']),
      git(top, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']),
    ]);
    return { isRepo: true, current: cur.out.trim(), branches: list.out.split('\n').map((s) => s.trim()).filter(Boolean), hasCommits: head.code === 0 };
  }

  /** Make a worktree of `project` (a workspace that is not a worktree itself). */
  create(project: Workspace, opts: CreateOptions): Promise<{ workspace: Workspace; warnings: string[] }> {
    if (project.worktree) throw new HttpError(400, 'A worktree is made from its project, not from another worktree.', 'WORKTREE_NESTED');
    return this.serial(project.id, () => this.createNow(project, opts));
  }

  private async createNow(project: Workspace, opts: CreateOptions): Promise<{ workspace: Workspace; warnings: string[] }> {
    const top = await this.topOf(project);
    const head = await git(top, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
    if (head.code !== 0) throw new HttpError(400, 'The repository has no commit yet.', 'WORKTREE_NO_COMMITS');
    const current = (await git(top, ['symbolic-ref', '--short', '-q', 'HEAD'])).out.trim();
    let baseCommit = head.out.trim();
    let baseBranch = current;
    let carry = opts.carry;
    if (opts.base && opts.base !== current) {
      const r = await git(top, ['rev-parse', '--verify', '-q', `refs/heads/${opts.base}^{commit}`]);
      if (r.code !== 0) throw new HttpError(400, `There is no branch named ${opts.base}.`, 'WORKTREE_NO_BRANCH');
      baseCommit = r.out.trim();
      baseBranch = opts.base;
      // Uncommitted changes belong to the branch that is checked out, not to this one.
      carry = 'none';
    }

    const id = opts.reuse?.id ?? newId('ws');
    const reuse = opts.reuse?.worktree;
    let root = reuse?.root;
    // A folder still there (deleted by hand only in part, say) is not written into: a new place.
    if (!root || fs.existsSync(root)) {
      do root = path.join(this.home(), randomBytes(4).toString('hex'), path.basename(top));
      while (fs.existsSync(path.dirname(root)));
    }
    await fsp.mkdir(path.dirname(root), { recursive: true });
    if (root === reuse?.root) await forgetMissing(top, root);
    const add = await git(top, ['worktree', 'add', '--detach', root, baseCommit], { timeoutMs: LONG });
    if (add.code !== 0) {
      await fsp.rmdir(path.dirname(root)).catch(() => {});
      throw new HttpError(500, `Could not make the worktree: ${lastLines(add.err || add.out)}`, 'WORKTREE_ADD_FAILED');
    }

    const warnings: string[] = [];
    let startCommit = baseCommit;
    try {
      if (carry !== 'none') {
        const tree = await stateTree(top);
        const headTree = (await must(top, ['rev-parse', 'HEAD^{tree}'])).out.trim();
        if (tree !== headTree) {
          await materialize(root, tree);
          // Changes the local checkout keeps are not the worktree's to hand back: they would be
          // applied a second time. Its own work is measured from a commit of what it was given.
          let kept = carry === 'copy';
          if (carry === 'move') {
            // The changes are in the worktree now; the local checkout keeps a stash of them.
            const st = await git(top, ['stash', 'push', '--include-untracked', '-m', `Super Codex: moved to a worktree (${path.basename(path.dirname(root))})`], { timeoutMs: LONG, env: BOT });
            if (st.code !== 0) {
              warnings.push(`The local changes were copied but could not be cleared from the local checkout: ${lastLines(st.err || st.out)}`);
              kept = true;
            }
          }
          if (kept) startCommit = (await must(top, ['commit-tree', tree, '-p', baseCommit, '-m', `Super Codex: start of a worktree (${id})`], { env: BOT })).out.trim();
        }
      }
      // A commit of the local changes is on no branch: the ref keeps it from Git's garbage collection.
      await must(top, ['update-ref', startRef(id), startCommit]);
      const copied = await copyIncluded(top, root).catch((e) => {
        warnings.push(`Files listed in .worktreeinclude were not all copied: ${errMessage(e)}`);
        return 0;
      });
      void copied;
    } catch (e) {
      await this.deleteFolder(root, top).catch(() => {});
      throw new HttpError(500, `Could not bring the local changes into the worktree: ${errMessage(e)}`, 'WORKTREE_ADD_FAILED');
    }

    const sub = path.relative(top, project.path);
    const info: WorktreeInfo = { parentId: project.id, root, baseBranch, baseCommit, startCommit, createdAt: now() };
    const ws: Workspace = {
      id,
      name: project.name,
      path: sub && !sub.startsWith('..') ? path.join(root, sub) : root,
      color: project.color,
      createdAt: opts.reuse?.createdAt ?? now(),
      order: project.order,
      worktree: info,
    };
    // A snapshot from before is of the worktree that was; this one starts afresh.
    if (reuse?.snapshot) await git(top, ['update-ref', '-d', snapshotRef(ws.id)]).catch(() => {});
    this.store.putWorkspace(ws);
    return { workspace: ws, warnings };
  }

  /** Keep the worktree's state as a commit (under `refs/super-codex/worktrees/<id>`). */
  async snapshot(ws: Workspace): Promise<string> {
    const { root } = ws.worktree!;
    const tree = await stateTree(root);
    const head = (await must(root, ['rev-parse', 'HEAD'])).out.trim();
    const sha = (await must(root, ['commit-tree', tree, '-p', head, '-m', `Super Codex: snapshot of a worktree (${ws.id})`], { env: BOT })).out.trim();
    await must(root, ['update-ref', snapshotRef(ws.id), sha]);
    return sha;
  }

  /**
   * Delete a worktree's folder, which the app made. Git's own removal first; when that fails
   * (a file held open on Windows, say) the folder is deleted, but only one that is a worktree
   * (its `.git` is a file pointing into a repository's `worktrees/`) or lies in the app's place.
   */
  private async deleteFolder(root: string, top: string | null): Promise<void> {
    // Also when the folder is gone already: Git still has it registered.
    if (top) await git(top, ['worktree', 'remove', '--force', '--force', root], { timeoutMs: LONG });
    if (fs.existsSync(root)) {
      const marker = await fsp.readFile(path.join(root, '.git'), 'utf8').catch(() => '');
      const isWorktree = /^gitdir:.*[\\/]worktrees[\\/]/m.test(marker);
      const project = [...this.store.workspaces.values()].some((w) => !w.worktree && isInside(root, w.path));
      if ((!isWorktree && !isInside(this.home(), root)) || project || normPath(root) === normPath(path.parse(root).root)) {
        throw new HttpError(500, `Refusing to delete a folder that is not a worktree: ${root}`, 'WORKTREE_NOT_OURS');
      }
      await fsp.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 300 });
      if (top) await git(top, ['worktree', 'prune']);
    }
    // The folder above it was made for it alone.
    await fsp.rmdir(path.dirname(root)).catch(() => {});
  }

  /** Remove the folder, keeping a snapshot to restore it from (unless `snapshot: false`). */
  remove(ws: Workspace, why: NonNullable<WorktreeInfo['removedWhy']>, opts: { snapshot?: string | false } = {}): Promise<Workspace> {
    const key = ws.worktree?.parentId ?? ws.id;
    return this.serial(key, async () => {
      const info = ws.worktree!;
      let snapshot = opts.snapshot === false ? info.snapshot : opts.snapshot;
      if (fs.existsSync(info.root)) {
        if (opts.snapshot === undefined) snapshot = await this.snapshot(ws);
        const parent = this.store.workspaces.get(info.parentId);
        const top = parent && fs.existsSync(parent.path) ? await repoRoot(parent.path) : null;
        await this.deleteFolder(info.root, top);
      }
      const next: WorktreeInfo = { ...info, removedAt: now(), removedWhy: why };
      if (snapshot) next.snapshot = snapshot;
      ws.worktree = next;
      this.store.putWorkspace(ws);
      return ws;
    });
  }

  /** For good: the folder, its refs (snapshot, start) and the record (the conversation is being deleted). */
  async discard(ws: Workspace): Promise<void> {
    const info = ws.worktree;
    if (!info || !this.store.workspaces.has(ws.id)) return;
    await this.serial(info.parentId, async () => {
      const parent = this.store.workspaces.get(info.parentId);
      const top = parent && fs.existsSync(parent.path) ? await repoRoot(parent.path) : null;
      await this.deleteFolder(info.root, top).catch((e) => console.error('[worktree] could not delete', info.root, errMessage(e)));
      if (top) for (const ref of [snapshotRef(ws.id), startRef(ws.id)]) await git(top, ['update-ref', '-d', ref]);
    });
    await this.store.deleteWorkspace(ws.id);
  }

  /** Bring a removed worktree back, from its snapshot when there is one. */
  restore(ws: Workspace): Promise<Workspace> {
    const info = ws.worktree;
    if (!info) throw new HttpError(400, 'Not a worktree', 'WORKTREE_NOT_FOUND');
    return this.serial(info.parentId, async () => {
      const done = () => {
        const next: WorktreeInfo = { ...ws.worktree! };
        delete next.removedAt;
        delete next.removedWhy;
        ws.worktree = next;
        this.store.putWorkspace(ws);
        return ws;
      };
      if (fs.existsSync(info.root)) {
        // Still a checkout of its own (a drive that was away is back): nothing to make.
        const own = await git(info.root, ['rev-parse', '--show-toplevel']);
        if (own.code === 0 && normPath(own.out.trim()) === normPath(info.root)) return done();
      }
      const top = await this.topOf(this.parentOf(ws));
      // What a deletion that failed half-way left behind (see `bringBack`) is cleared first.
      if (fs.existsSync(info.root)) await this.deleteFolder(info.root, top);
      const snap = info.snapshot && (await git(top, ['cat-file', '-e', `${info.snapshot}^{commit}`])).code === 0 ? info.snapshot : undefined;
      let start = snap ? (await must(top, ['rev-parse', `${snap}^`])).out.trim() : info.baseCommit;
      if ((await git(top, ['cat-file', '-e', `${start}^{commit}`])).code !== 0) start = (await must(top, ['rev-parse', 'HEAD'])).out.trim();
      await fsp.mkdir(path.dirname(info.root), { recursive: true });
      // Before looking at the branches: a folder deleted by hand still has its own checked out.
      await forgetMissing(top, info.root);
      // Back on its branch when that is where it was and nothing else has it checked out.
      let branch = info.branch;
      if (branch) {
        const tip = await git(top, ['rev-parse', '--verify', '-q', `refs/heads/${branch}^{commit}`]);
        const list = (await git(top, ['worktree', 'list', '--porcelain'])).out;
        if (tip.code !== 0 || tip.out.trim() !== start || list.includes(`branch refs/heads/${branch}\n`)) branch = undefined;
      }
      const add = await git(top, branch ? ['worktree', 'add', info.root, branch] : ['worktree', 'add', '--detach', info.root, start], { timeoutMs: LONG });
      if (add.code !== 0) throw new HttpError(500, `Could not make the worktree: ${lastLines(add.err || add.out)}`, 'WORKTREE_ADD_FAILED');
      if (snap) await materialize(info.root, `${snap}^{tree}`);
      await copyIncluded(top, info.root).catch(() => 0);
      ws.worktree = { ...info, ...(branch ? { branch } : {}) };
      if (!branch) delete ws.worktree.branch;
      return done();
    });
  }

  /** Codex's "Create branch here": the worktree leaves its detached HEAD for a new branch. */
  async branch(ws: Workspace, name: string): Promise<Workspace> {
    const info = ws.worktree;
    if (!info || !fs.existsSync(info.root)) throw new HttpError(409, 'The worktree folder is gone.', 'WORKTREE_GONE');
    const ok = await git(info.root, ['check-ref-format', '--branch', name.trim()]);
    if (ok.code !== 0 || !name.trim()) throw new HttpError(400, `Not a valid branch name: ${name}`, 'WORKTREE_BAD_BRANCH');
    const branch = ok.out.trim();
    if ((await git(info.root, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code === 0) throw new HttpError(409, `A branch named ${branch} already exists.`, 'WORKTREE_BRANCH_EXISTS');
    await must(info.root, ['checkout', '-q', '-b', branch]);
    ws.worktree = { ...info, branch };
    this.store.putWorkspace(ws);
    return ws;
  }

  /**
   * Hand off to local: apply what the worktree changed since it started (its commits and what
   * is not committed) to the local checkout, then remove the worktree (after a snapshot).
   * `discard` drops the changes instead (an untouched conversation going back). Nothing changes
   * on either side when the changes do not apply cleanly.
   */
  bringBack(ws: Workspace, opts: { discard?: boolean } = {}): Promise<{ applied: boolean; warnings?: string[] }> {
    const info = ws.worktree;
    if (!info) throw new HttpError(400, 'Not a worktree', 'WORKTREE_NOT_FOUND');
    return this.serial(info.parentId, async () => {
      if (!fs.existsSync(info.root)) return { applied: false };
      const top = await this.topOf(this.parentOf(ws));
      const snap = await this.snapshot(ws);
      let applied = false;
      if (!opts.discard) {
        // From where its own work starts (see `startCommit`). The prefixes and colour are spelled
        // out: `diff.noprefix` or `color.diff=always` in the user's settings make a patch that
        // `git apply` cannot read.
        const from = info.startCommit ?? info.baseCommit;
        const patch = await must(info.root, ['diff', '--binary', '--full-index', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', from, `${snap}^{tree}`]);
        if (patch.buf.length) {
          const r = await git(top, ['apply', '--binary', '--whitespace=nowarn'], { input: patch.buf, timeoutMs: LONG });
          if (r.code !== 0) throw new HttpError(409, `The worktree's changes do not apply to the local checkout: ${lastLines(r.err || r.out, 6)}`, 'WORKTREE_APPLY_FAILED');
          applied = true;
        }
      }
      const parent = this.store.workspaces.get(info.parentId);
      // The changes are in the local checkout now: a folder that cannot be deleted (a file held
      // open on Windows) must not undo the hand-off, or it would be applied a second time. It is
      // tried again at start-up (see `tidy`).
      const warnings: string[] = [];
      await this.deleteFolder(info.root, parent ? top : null).catch((e) => {
        warnings.push(`The worktree folder could not be deleted (${info.root}): ${errMessage(e)}`);
      });
      ws.worktree = { ...info, removedAt: now(), removedWhy: 'handoff', snapshot: snap };
      this.store.putWorkspace(ws);
      return warnings.length ? { applied, warnings } : { applied };
    });
  }

  /** The folder was deleted outside the app. */
  markMissing(ws: Workspace): void {
    if (!ws.worktree || ws.worktree.removedAt) return;
    ws.worktree = { ...ws.worktree, removedAt: now(), removedWhy: 'missing' };
    this.store.putWorkspace(ws);
  }

  /** Worktrees whose folder is there, the most recently used first. */
  live(): Workspace[] {
    const last = (w: Workspace) => Math.max(w.worktree!.createdAt, ...[...this.store.sessions.values()].filter((s) => s.workspaceId === w.id).map((s) => s.updatedAt));
    return [...this.store.workspaces.values()].filter((w) => w.worktree && !w.worktree.removedAt).sort((a, b) => last(b) - last(a));
  }

  /**
   * Keep the most recent ones (15 unless set otherwise); the older are removed after a snapshot.
   * Never one whose conversation is pinned or running, or one in `spare`.
   */
  async enforceLimit(busy: (ws: Workspace) => boolean, spare: ID[] = []): Promise<void> {
    const cfg = this.store.settings.worktrees;
    if (cfg && cfg.autoDelete === false) return;
    const keep = Math.max(1, Math.round(cfg?.keep || 15));
    for (const w of this.live().slice(keep)) {
      const pinned = [...this.store.sessions.values()].some((s) => s.workspaceId === w.id && s.pinned);
      if (pinned || spare.includes(w.id) || busy(w)) continue;
      await this.remove(w, 'limit').catch((e) => console.error('[worktree] could not remove', w.worktree?.root, errMessage(e)));
    }
  }

  /**
   * At start-up: worktrees deleted outside the app are marked so, and records no conversation
   * points at any more (left by a crash between two steps) are dropped.
   */
  async tidy(busy: (ws: Workspace) => boolean): Promise<void> {
    for (const w of [...this.store.workspaces.values()]) {
      if (!w.worktree) continue;
      const used = [...this.store.sessions.values()].some((s) => s.workspaceId === w.id || s.worktreeId === w.id);
      if (!used) await this.discard(w).catch(() => {});
      else if (!w.worktree.removedAt && !fs.existsSync(w.worktree.root)) this.markMissing(w);
      else if (w.worktree.removedAt && w.worktree.removedWhy !== 'missing' && fs.existsSync(w.worktree.root)) {
        // Removed, but its folder could not be deleted then (see `bringBack`): another try.
        const info = w.worktree;
        await this.serial(info.parentId, async () => {
          const parent = this.store.workspaces.get(info.parentId);
          const top = parent && fs.existsSync(parent.path) ? await repoRoot(parent.path) : null;
          await this.deleteFolder(info.root, top);
        }).catch((e) => console.error('[worktree] could not delete', info.root, errMessage(e)));
      }
    }
    await this.enforceLimit(busy);
  }
}
