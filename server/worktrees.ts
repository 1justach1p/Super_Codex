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
  // `existsSync` also returns false on access errors and broken junctions.
  if (!fs.lstatSync(root, { throwIfNoEntry: false })) await git(top, ['worktree', 'remove', '--force', root], { timeoutMs: LONG });
}

async function sameFolder(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([fsp.realpath(a), fsp.realpath(b)]);
  return normPath(left) === normPath(right);
}

/** Older versions could die after updating the ref but before saving its id in state.json. */
async function savedSnapshot(top: string, id: ID): Promise<string | undefined> {
  const r = await git(top, ['rev-parse', '--verify', '-q', `${snapshotRef(id)}^{commit}`]);
  if (r.code === 1) return undefined;
  if (r.code !== 0) throw new HttpError(409, 'Could not check the worktree snapshot.', 'SNAPSHOT_MISSING');
  return r.out.trim();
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
    const real = (await must(dir, ['rev-parse', '--path-format=absolute', '--git-path', 'index'])).out.trim();
    // (With its times too: Git trusts an entry's stat data against the index file's own time,
    // and a copy elsewhere than Windows would get a fresh one, hiding a same-second edit.)
    try {
      await fsp.copyFile(real, index);
      const st = await fsp.stat(real);
      await fsp.utimes(index, st.atime, st.mtime);
    } catch (e) {
      // A missing index can be rebuilt. A locked/unreadable one may contain the
      // only record of a force-added ignored file: never assume it is empty.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      await must(dir, ['read-tree', 'HEAD'], { env });
    }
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
  private removing = new Set<ID>();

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

  isRemoving(id: ID): boolean {
    return this.removing.has(id);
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

  /** Re-read after waiting for the repository lock: a hand-off can reuse the same id. */
  private current(ws: Workspace): WorktreeInfo {
    if (!ws.worktree || this.store.workspaces.get(ws.id) !== ws) throw new HttpError(409, 'The worktree changed.', 'WORKTREE_GONE');
    return ws.worktree;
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
    const reuse = opts.reuse && this.current(opts.reuse);
    if (reuse) {
      const saved = await savedSnapshot(top, id);
      const completed = reuse.removedWhy === 'handoff' && reuse.removedAt && saved === reuse.snapshot;
      if (reuse.parentId !== project.id || reuse.deletionPending || fs.lstatSync(reuse.root, { throwIfNoEntry: false }) || (!completed && (saved || reuse.snapshot))) {
        throw new HttpError(409, 'Restore the existing worktree first.', 'WORKTREE_GONE');
      }
    }
    const sub = path.relative(await fsp.realpath(top), await fsp.realpath(project.path));
    if (path.isAbsolute(sub) || sub === '..' || sub.startsWith('..' + path.sep)) throw new HttpError(409, 'The project path changed.', 'WORKTREE_PARENT_GONE');
    let root = reuse?.root;
    if (!root) {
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

    const info: WorktreeInfo = { parentId: project.id, root, baseBranch, baseCommit, startCommit, createdAt: now() };
    const ws: Workspace = {
      id,
      name: project.name,
      path: path.join(root, sub),
      color: project.color,
      createdAt: opts.reuse?.createdAt ?? now(),
      order: project.order,
      worktree: info,
    };
    // Only a completed handoff has already applied (or explicitly discarded) its changes.
    if (reuse?.snapshot && reuse.removedWhy === 'handoff') await git(top, ['update-ref', '-d', snapshotRef(ws.id), reuse.snapshot]);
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

  /** A folder under the configured worktree home is not, by itself, proof of ownership. */
  private async ownsCheckout(root: string, top: string): Promise<boolean> {
    if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory() || !fs.lstatSync(path.join(root, '.git'), { throwIfNoEntry: false })?.isFile()) return false;
    const [own, parent] = await Promise.all([
      git(root, ['rev-parse', '--show-toplevel', '--path-format=absolute', '--git-common-dir']),
      git(top, ['rev-parse', '--path-format=absolute', '--git-common-dir']),
    ]);
    if (own.code !== 0 || parent.code !== 0) return false;
    const [actual, common] = own.out.trimEnd().split(/\r?\n/);
    return !!common && await sameFolder(actual, root) && await sameFolder(common, parent.out.trimEnd());
  }

  private checkFolder(root: string): void {
    const project = [...this.store.workspaces.values()].some((w) => !w.worktree && isInside(root, w.path));
    if (project || normPath(root) === normPath(path.parse(root).root) || !fs.lstatSync(root).isDirectory()) {
      throw new HttpError(409, `Not a managed worktree folder: ${root}`, 'WORKTREE_NOT_OURS');
    }
  }

  /** Check *before* Git can remove anything. On failure keep the remainder for recovery;
   * never fall back to recursively deleting an unverified folder or pruning other records. */
  private async deleteFolder(root: string, top: string | null): Promise<void> {
    if (fs.lstatSync(root, { throwIfNoEntry: false })) {
      this.checkFolder(root);
      if (!top || !(await this.ownsCheckout(root, top))) throw new HttpError(409, `Not a managed worktree: ${root}`, 'WORKTREE_NOT_OURS');
      await must(top, ['worktree', 'remove', '--force', root]);
    } else if (top) {
      await forgetMissing(top, root);
    }
    // The folder above it was made for it alone.
    await fsp.rmdir(path.dirname(root)).catch(() => {});
  }

  /** Remove the folder, keeping a snapshot to restore it from (unless `snapshot: false`). */
  async remove(ws: Workspace, why: NonNullable<WorktreeInfo['removedWhy']>, opts: { snapshot?: string | false } = {}): Promise<Workspace> {
    if (!ws.worktree) throw new HttpError(400, 'Not a worktree', 'WORKTREE_NOT_FOUND');
    if (this.removing.has(ws.id)) throw new HttpError(409, 'Worktree removal in progress.', 'HANDOFF_BUSY');
    this.removing.add(ws.id);
    return this.serial(ws.worktree.parentId, async () => {
      const info = this.current(ws);
      // A failed deletion may have left an incomplete checkout, or someone may have
      // put new files at the old path. A repeated request must not touch either.
      if (info.removedAt || info.deletionPending) return ws;
      if (!fs.lstatSync(info.root, { throwIfNoEntry: false })) {
        this.markMissing(ws);
        return ws;
      }
      const top = await this.topOf(this.parentOf(ws));
      if (!(await this.ownsCheckout(info.root, top))) throw new HttpError(409, 'Worktree path is occupied.', 'WORKTREE_NOT_OURS');
      const snapshot = opts.snapshot === false ? info.snapshot : opts.snapshot ?? await this.snapshot(ws);
      ws.worktree = { ...info, snapshot, removedAt: now(), removedWhy: why, deletionPending: true };
      try {
        await this.store.checkpointWorkspace(ws);
      } catch (e) {
        // Nothing has been removed. The intact checkout remains usable and a later
        // attempt must take a fresh snapshot, not reuse this one after more edits.
        ws.worktree = { ...info, snapshot };
        this.store.putWorkspace(ws);
        throw e;
      }
      await this.deleteFolder(info.root, top);
      delete ws.worktree.deletionPending;
      this.store.putWorkspace(ws);
      return ws;
    }).finally(() => this.removing.delete(ws.id));
  }

  /** For good: the folder, its refs (snapshot, start) and the record (the conversation is being deleted). */
  async discard(ws: Workspace): Promise<void> {
    if (!ws.worktree || !this.store.workspaces.has(ws.id)) return;
    await this.serial(ws.worktree.parentId, async () => {
      const info = this.current(ws);
      const parent = this.store.workspaces.get(info.parentId);
      const top = parent && fs.existsSync(parent.path) ? await repoRoot(parent.path) : null;
      // Never drop the recovery ref after a failed removal, nor erase a replacement
      // folder that appeared at a path previously removed by the app.
      if (!info.removedAt || !fs.lstatSync(info.root, { throwIfNoEntry: false })) await this.deleteFolder(info.root, top);
      else if (info.deletionPending) throw new HttpError(409, 'Worktree deletion incomplete.', 'WORKTREE_GONE');
      if (top) for (const ref of [snapshotRef(ws.id), startRef(ws.id)]) await git(top, ['update-ref', '-d', ref]);
      await this.store.deleteWorkspace(ws.id);
    });
  }

  /** Bring a removed worktree back, from its snapshot when there is one. */
  restore(ws: Workspace): Promise<Workspace> {
    if (!ws.worktree) throw new HttpError(400, 'Not a worktree', 'WORKTREE_NOT_FOUND');
    return this.serial(ws.worktree.parentId, async () => {
      const info = this.current(ws);
      const done = () => {
        const next: WorktreeInfo = { ...ws.worktree! };
        delete next.removedAt;
        delete next.removedWhy;
        delete next.deletionPending;
        ws.worktree = next;
        this.store.putWorkspace(ws);
        return ws;
      };
      const top = await this.topOf(this.parentOf(ws));
      const present = fs.lstatSync(info.root, { throwIfNoEntry: false });
      const own = present && await this.ownsCheckout(info.root, top);
      if (own && !info.deletionPending && (!info.removedAt || info.removedWhy === 'missing')) {
        return done(); // The drive came back, possibly via a symlink or junction.
      }
      const snap = info.snapshot ?? await savedSnapshot(top, ws.id);
      if ((snap && (await git(top, ['cat-file', '-e', `${snap}^{commit}`])).code !== 0) || (!snap && info.deletionPending)) {
        throw new HttpError(409, 'Worktree snapshot unavailable.', 'SNAPSHOT_MISSING');
      }
      let start = snap ? (await must(top, ['rev-parse', `${snap}^`])).out.trim() : info.baseCommit;
      if ((await git(top, ['cat-file', '-e', `${start}^{commit}`])).code !== 0) start = (await must(top, ['rev-parse', 'HEAD'])).out.trim();
      if (present) {
        // Git may have refused the removal without touching anything (e.g. a locked
        // worktree). Keep its index, branch and ignored files in place in that case.
        if (own && info.deletionPending && snap) {
          const head = (await must(info.root, ['rev-parse', 'HEAD'])).out.trim();
          const tree = (await must(top, ['rev-parse', `${snap}^{tree}`])).out.trim();
          if (head === start && await stateTree(info.root) === tree) return done();
        }
        // A legacy interrupted removal can have just the Git ref, without any state
        // record. Save all remnants, including edits made since the failed deletion.
        const legacy = !info.snapshot && !info.removedAt && !fs.existsSync(path.join(info.root, '.git'));
        if (!snap || (!info.deletionPending && !legacy)) throw new HttpError(409, 'Worktree path is occupied.', 'WORKTREE_NOT_OURS');
        this.checkFolder(info.root);
        await fsp.rename(info.root, info.root + '.partial-' + randomBytes(6).toString('hex'));
      }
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
      if (snap) {
        try {
          await materialize(info.root, `${snap}^{tree}`);
        } catch (e) {
          // An added checkout without its changes must not pass as restored on retry.
          ws.worktree = { ...info, snapshot: snap, removedAt: info.removedAt ?? now(), deletionPending: true };
          await this.store.checkpointWorkspace(ws);
          throw e;
        }
      }
      await copyIncluded(top, info.root).catch(() => 0);
      ws.worktree = { ...info, snapshot: snap, ...(branch ? { branch } : {}) };
      if (!branch) delete ws.worktree.branch;
      return done();
    });
  }

  /** Codex's "Create branch here": the worktree leaves its detached HEAD for a new branch. */
  async branch(ws: Workspace, name: string): Promise<Workspace> {
    if (!ws.worktree) throw new HttpError(400, 'Not a worktree', 'WORKTREE_NOT_FOUND');
    return this.serial(ws.worktree.parentId, () => this.branchNow(ws, name));
  }

  private async branchNow(ws: Workspace, name: string): Promise<Workspace> {
    const info = this.current(ws);
    if (info.removedAt || !fs.existsSync(info.root)) throw new HttpError(409, 'The worktree folder is gone.', 'WORKTREE_GONE');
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
    if (!ws.worktree) throw new HttpError(400, 'Not a worktree', 'WORKTREE_NOT_FOUND');
    return this.serial(ws.worktree.parentId, async () => {
      const info = this.current(ws);
      const top = await this.topOf(this.parentOf(ws));
      const present = fs.lstatSync(info.root, { throwIfNoEntry: false });
      // Preserve the escape hatch for a folder deleted by hand with no recovery ref.
      if (!present && !info.snapshot && !info.deletionPending && (!info.removedWhy || info.removedWhy === 'missing') && !(await savedSnapshot(top, ws.id))) return { applied: false };
      if (info.removedAt || info.deletionPending || !present || !(await this.ownsCheckout(info.root, top))) {
        throw new HttpError(409, 'Restore the worktree before handing it back.', 'WORKTREE_GONE');
      }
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
      // The changes are in the local checkout now: a folder that cannot be deleted (a file held
      // open on Windows) must not undo the hand-off, or it would be applied a second time.
      const warnings: string[] = [];
      ws.worktree = { ...info, removedAt: now(), removedWhy: 'handoff', snapshot: snap, deletionPending: true };
      try {
        await this.store.checkpointWorkspace(ws);
        await this.deleteFolder(info.root, top);
        delete ws.worktree.deletionPending;
      } catch (e) {
        warnings.push(`The worktree folder could not be deleted (${info.root}): ${errMessage(e)}`);
      }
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
      // A path can be reused after removal. Even a pending folder may contain new
      // edits or the last copy of an ignored file: leave it for explicit recovery.
      if (!w.worktree || w.worktree.deletionPending || busy(w)) continue;
      const used = [...this.store.sessions.values()].some((s) => s.workspaceId === w.id || s.worktreeId === w.id);
      if (!used) await this.discard(w).catch(() => {});
      else if (!w.worktree.removedAt && !fs.existsSync(w.worktree.root)) this.markMissing(w);
    }
    await this.enforceLimit(busy);
  }
}
