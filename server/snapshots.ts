import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { ID, Workspace } from '../shared/types.ts';
import { git } from './git.ts';
import { dataDir } from './paths.ts';
import { HttpError, errMessage, isInside, toPosix } from './util.ts';

// Workspace snapshots, so the files an agent turn changed can be put back.
//
// Each workspace gets a private git repository under the data directory that uses the
// workspace as its work tree (the approach opencode takes). The user's own repository, its
// index and its history are never touched. A snapshot is a tree object: taking one after
// little has changed costs a directory scan, and it captures everything a turn did, whichever
// engine ran it and whether it went through an edit tool or a shell command.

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

export class Snapshots {
  private disabled = new Map<ID, string>();
  /** Disabled because a snapshot took too long (not because one failed): a turn already under way still gets its closing one. */
  private slow = new Set<ID>();
  private ready = new Set<ID>();
  private chains = new Map<ID, Promise<unknown>>();
  private gitMissing = false;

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
    return this.gitMissing ? 'git is not installed' : this.disabled.get(ws.id);
  }

  private async init(ws: Workspace, after = false): Promise<boolean> {
    if (this.gitMissing) return false;
    if (this.disabled.has(ws.id) && !(after && this.slow.has(ws.id) && this.ready.has(ws.id))) return false;
    if (this.ready.has(ws.id)) return true;
    const dir = this.dir(ws);
    try {
      if (!fs.existsSync(path.join(dir, 'HEAD'))) {
        await fsp.mkdir(dir, { recursive: true });
        const r = await git(ws.path, ['init', '--quiet', '--bare', dir], { timeoutMs: 15_000 });
        if (r.code === 127) {
          this.gitMissing = true;
          return false;
        }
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

  /**
   * Record the current state of the workspace; undefined when snapshots are unavailable for it.
   * `after`: the closing snapshot of a turn whose opening one was taken, still taken when that
   * opening one turned out too slow (which switches snapshots off from the next turn on).
   */
  take(ws: Workspace, opts: { after?: boolean } = {}): Promise<string | undefined> {
    return this.serial(ws.id, async () => {
      if (!(await this.init(ws, opts.after))) return undefined;
      const t0 = Date.now();
      const add = await this.run(ws, ['add', '-A', '--ignore-errors', '.'], { timeoutMs: TAKE_BUDGET_MS });
      if (add.code === null) {
        await fsp.rm(path.join(this.dir(ws), 'index.lock'), { force: true }).catch(() => {});
        this.slow.delete(ws.id);
        this.disabled.set(ws.id, 'the workspace is too large to snapshot on every turn');
        return undefined;
      }
      const tree = await this.run(ws, ['write-tree'], { timeoutMs: 15_000 });
      if (tree.code !== 0 || !/^[0-9a-f]{40,64}$/.test(tree.out.trim())) return undefined;
      if (Date.now() - t0 > SLOW_MS && !this.disabled.has(ws.id)) {
        this.slow.add(ws.id);
        this.disabled.set(ws.id, 'the workspace is too large to snapshot on every turn');
      }
      return tree.out.trim();
    });
  }

  /** Paths that differ between two snapshots. */
  async changed(ws: Workspace, a: string, b: string): Promise<string[]> {
    if (a === b) return [];
    const r = await this.serial(ws.id, () => this.run(ws, ['diff-tree', '-r', '--no-renames', '--name-only', '-z', a, b], { timeoutMs: 20_000, maxBytes: 16_000_000 }));
    if (r.code !== 0) return [];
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
  async plan(ws: Workspace, tree: string, files: string[], opts: { repo?: ID } = {}): Promise<RestorePlan[]> {
    if (!files.length) return [];
    const repo = opts.repo ?? ws.id;
    const inTree = await this.serial(repo, async () => {
      const r = await this.run(ws, ['ls-tree', '-r', '--name-only', '-z', tree], { timeoutMs: 20_000, maxBytes: 64_000_000, repo });
      // Not an empty tree: read as one, every file the turns changed would be deleted.
      if (r.code !== 0) throw new HttpError(409, 'This checkpoint is not among the snapshots of this folder.', 'SNAPSHOT_MISSING');
      return new Set(r.out.split('\0').filter(Boolean).map(toPosix));
    });
    const out: RestorePlan[] = [];
    for (const f of [...new Set(files)].sort()) {
      if (inTree.has(f)) out.push({ path: f, action: 'restore' });
      else if (fs.existsSync(path.join(ws.path, f))) out.push({ path: f, action: 'delete' });
    }
    return out;
  }

  /** Put `files` back to their state in `tree`: earlier content is restored, files created later are removed. */
  async restore(ws: Workspace, tree: string, files: string[], opts: { repo?: ID } = {}): Promise<{ restored: string[]; removed: string[]; failed: string[] }> {
    const repo = opts.repo ?? ws.id;
    const plan = await this.plan(ws, tree, files, { repo });
    const restored: string[] = [];
    const removed: string[] = [];
    const failed: string[] = [];
    const root = path.resolve(ws.path);
    await this.serial(repo, async () => {
      const back = plan.filter((p) => p.action === 'restore').map((p) => p.path);
      // In batches: a command line has a length limit.
      for (let i = 0; i < back.length; i += 200) {
        const batch = back.slice(i, i + 200);
        const r = await this.run(ws, ['checkout', tree, '--', ...batch], { timeoutMs: 60_000, repo });
        if (r.code === 0) restored.push(...batch);
        else {
          // One unwritable file must not block the others.
          for (const f of batch) {
            const one = await this.run(ws, ['checkout', tree, '--', f], { timeoutMs: 20_000, repo });
            (one.code === 0 ? restored : failed).push(f);
          }
        }
      }
      for (const p of plan.filter((x) => x.action === 'delete')) {
        const abs = path.resolve(root, p.path);
        // Paths come from our own snapshot, but never step outside the workspace regardless.
        if (abs === root || !isInside(root, abs)) {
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
    await fsp.rm(dataDir('snapshots', workspaceId), { recursive: true, force: true }).catch(() => {});
  }
}
