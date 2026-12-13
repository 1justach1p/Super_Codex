import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, ModelRef, NoticeItem, Session, Thread, Workspace } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { isInside } from '../server/util.ts';
import { snapshotRef, startRef } from '../server/worktrees.ts';

// Managed Git worktrees (Codex's Local / Worktree), against real repositories in a temp folder:
// making one with the local changes, hand off both ways, removing and restoring, "Create
// branch here", the limit, deleting, line endings, and what the model is told.

interface ChatMsg {
  role: string;
  content?: unknown;
}

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let model: http.Server;
/** The last user message of every request the mock model got. */
const asked: string[] = [];

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-worktrees-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  model = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: ChatMsg[] };
      const messages = body.messages ?? [];
      const say = (text: string) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      };
      if (String(messages[0]?.content ?? '').includes('You write titles')) return say('Title');
      const c = messages.filter((m) => m.role === 'user').at(-1)?.content;
      asked.push(typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: { text?: string }) => p.text ?? '').join('') : '');
      say('ok');
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' } });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
  registry.create({ name: 'scripted', type: 'openai-chat', baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: 'k', proxy: 'direct', models: [{ id: 'plain-model-1' }] });
});

after(async () => {
  await runtime.shutdown();
  killAllJobs();
  await store.flush();
  await registry.flush();
  await new Promise((r) => model.close(r));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

// ───────────── helpers ─────────────

/** The machine has no Git identity of its own: every command here brings one. */
const ME = ['-c', 'user.name=t', '-c', 'user.email=t@t'];

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', [...ME, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).replace(/\s+$/, '');
}

function refExists(cwd: string, ref: string): boolean {
  try {
    sh(cwd, 'rev-parse', '--verify', '-q', ref);
    return true;
  } catch {
    return false;
  }
}

function statusOf(dir: string): string[] {
  return sh(dir, 'status', '--porcelain', '--untracked-files=all')
    .split('\n')
    .filter(Boolean)
    .sort();
}

function worktreeCount(dir: string): number {
  return sh(dir, 'worktree', 'list', '--porcelain')
    .split('\n')
    .filter((l) => l.startsWith('worktree ')).length;
}

/** Write files (a `null` deletes one). */
function put(dir: string, files: Record<string, string | Buffer | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const f = path.join(dir, rel);
    if (content === null) fs.rmSync(f, { force: true });
    else {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, content);
    }
  }
}

const read = (dir: string, rel: string) => fs.readFileSync(path.join(dir, rel), 'utf8');
const exists = (dir: string, rel: string) => fs.existsSync(path.join(dir, rel));

/** Every file of a checkout (not `.git`), byte for byte. */
function files(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name === '.git') continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else out[r] = fs.readFileSync(path.join(dir, r)).toString('latin1');
    }
  };
  walk('');
  return out;
}

/** A repository with one commit on `main`. */
function repo(content: Record<string, string | Buffer>, opts: { autocrlf?: boolean; name?: string } = {}): string {
  const dir = path.join(fs.mkdtempSync(path.join(tmp, 'repo-')), opts.name ?? 'app');
  fs.mkdirSync(dir);
  sh(dir, 'init', '-q', '-b', 'main');
  // Git for Windows turns autocrlf on for every repository; these tests say what they want.
  sh(dir, 'config', 'core.autocrlf', opts.autocrlf ? 'true' : 'false');
  put(dir, content);
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'initial');
  return dir;
}

function modelRef(): ModelRef {
  return { providerId: registry.list().find((p) => p.name === 'scripted')!.id, modelId: 'plain-model-1' };
}

function newSession(workspaceId: string): { session: Session; thread: Thread } {
  return runtime.createSession(workspaceId, { model: modelRef(), permissionMode: 'full' });
}

function worktreeOf(se: Session): Workspace & { worktree: NonNullable<Workspace['worktree']> } {
  const ws = store.workspaces.get(se.workspaceId);
  assert.ok(ws?.worktree, 'the conversation is in a worktree');
  return ws as never;
}

async function settled(threadId: string): Promise<Item[]> {
  const t0 = Date.now();
  let quiet = 0;
  for (;;) {
    if (runtime.isRunning(threadId)) quiet = 0;
    else if (!quiet) quiet = Date.now();
    else if (Date.now() - quiet > 250) return [...(await store.getItems(threadId))];
    if (Date.now() - t0 > 20_000) throw new Error('did not settle');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ───────────── tests ─────────────

test('a new worktree starts detached at the local HEAD, with the uncommitted changes and the listed ignored files', async () => {
  const dir = repo({ 'a.txt': 'one\ntwo\n', 'gone.txt': 'bye\n', 'same.txt': 'same\n', '.gitignore': '.env\nnode_modules/\nAGENTS.override.md\n', '.worktreeinclude': '.env\n' });
  const p = store.createWorkspace(dir);
  try {
    const head = sh(dir, 'rev-parse', 'HEAD');
    put(dir, { 'a.txt': 'one\nTWO\n', 'gone.txt': null, 'new.txt': 'fresh\n', 'sub/deep.txt': 'deep\n', '.env': 'SECRET=1\n', 'node_modules/x.js': 'x\n', 'AGENTS.override.md': '# mine\n' });
    const local = files(dir);
    const before = statusOf(dir);
    assert.deepEqual(before, [' D gone.txt', ' M a.txt', '?? new.txt', '?? sub/deep.txt']);

    const { workspace: wt, warnings } = await runtime.worktrees.create(p, { carry: 'copy' });
    const info = wt.worktree!;
    const root = info.root;
    assert.deepEqual(warnings, []);
    assert.equal(store.workspaces.get(wt.id), wt);
    assert.equal(wt.path, root);
    assert.ok(isInside(dataDir('worktrees'), root), 'made in the data folder');
    assert.equal(path.basename(root), 'app', 'named after the repository');
    assert.match(path.basename(path.dirname(root)), /^[0-9a-f]{8}$/);
    assert.deepEqual([info.parentId, info.baseCommit, info.baseBranch], [p.id, head, 'main']);
    // Where its own work starts: the base plus the copy of the local changes, kept by a ref.
    assert.ok(info.startCommit && info.startCommit !== head);
    assert.equal(sh(dir, 'rev-parse', `${info.startCommit}^`), head);
    assert.equal(sh(dir, 'rev-parse', startRef(wt.id)), info.startCommit);
    assert.equal(sh(dir, 'show', `${info.startCommit}:a.txt`), 'one\nTWO');
    assert.ok(!refExists(dir, `${info.startCommit}:.env`), 'ignored files are not part of it');
    assert.equal(wt.name, p.name);
    assert.deepEqual(runtime.worktrees.children(p.id).map((w) => w.id), [wt.id]);
    assert.equal(runtime.worktrees.projectOf(wt).id, p.id);

    // Detached at the local HEAD: no branch made as a side effect.
    assert.equal(sh(root, 'rev-parse', 'HEAD'), head);
    assert.equal(sh(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    assert.deepEqual(sh(dir, 'branch', '--format=%(refname:short)').split('\n'), ['main']);
    // The same uncommitted changes, as uncommitted changes.
    assert.deepEqual(statusOf(root), before);
    assert.equal(read(root, 'a.txt'), 'one\nTWO\n');
    assert.equal(read(root, 'new.txt'), 'fresh\n');
    assert.equal(read(root, 'sub/deep.txt'), 'deep\n');
    assert.equal(read(root, 'same.txt'), 'same\n');
    assert.ok(!exists(root, 'gone.txt'));
    // Ignored files: those .worktreeinclude lists and AGENTS.override.md, nothing else.
    assert.equal(read(root, '.env'), 'SECRET=1\n');
    assert.equal(read(root, 'AGENTS.override.md'), '# mine\n');
    assert.ok(!exists(root, 'node_modules'));

    // The local checkout is as it was.
    assert.deepEqual(files(dir), local);
    assert.deepEqual(statusOf(dir), before);
    assert.equal(sh(dir, 'stash', 'list'), '');
    assert.equal(worktreeCount(dir), 2);

    // From another branch: nothing is carried (the changes belong to the branch checked out).
    sh(dir, 'branch', 'other');
    const { workspace: wt2 } = await runtime.worktrees.create(p, { carry: 'copy', base: 'other' });
    assert.equal(wt2.worktree!.baseBranch, 'other');
    assert.equal(wt2.worktree!.startCommit, wt2.worktree!.baseCommit);
    assert.notEqual(wt2.worktree!.root, root);
    assert.deepEqual(statusOf(wt2.worktree!.root), []);
    assert.equal(read(wt2.worktree!.root, 'a.txt'), 'one\ntwo\n');
    assert.equal(read(wt2.worktree!.root, '.env'), 'SECRET=1\n');
    await assert.rejects(runtime.worktrees.create(p, { carry: 'copy', base: 'nope' }), { status: 400, code: 'WORKTREE_NO_BRANCH' });
    // Not from a worktree.
    assert.throws(() => runtime.worktrees.create(wt, { carry: 'copy' }), { code: 'WORKTREE_NESTED' });
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('a project in a subfolder of its repository: the worktree workspace is that subfolder', async () => {
  const dir = repo({ 'README.md': 'top\n', 'packages/app/index.js': 'one\n', '.gitignore': '.env\n', '.worktreeinclude': '.env\n' }, { name: 'mono' });
  const p = store.createWorkspace(path.join(dir, 'packages', 'app'));
  try {
    put(dir, { 'README.md': 'top\nchanged\n', 'packages/app/index.js': 'two\n', 'packages/app/new.js': 'new\n', '.env': 'K=1\n' });
    const { workspace: wt } = await runtime.worktrees.create(p, { carry: 'copy' });
    const root = wt.worktree!.root;
    assert.equal(path.basename(root), 'mono');
    assert.equal(wt.path, path.join(root, 'packages', 'app'));
    assert.ok(fs.existsSync(wt.path));
    // The whole repository's state came along, not only the subfolder's.
    assert.deepEqual(statusOf(root), [' M README.md', ' M packages/app/index.js', '?? packages/app/new.js']);
    assert.equal(read(wt.path, 'index.js'), 'two\n');
    assert.equal(read(root, '.env'), 'K=1\n');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('hand off to a worktree moves the local changes (a stash is left behind); back to local applies what the worktree did', async () => {
  const dir = repo({ 'a.txt': 'one\ntwo\n', 'gone.txt': 'bye\n', '.gitignore': '.env\nnode_modules/\n', '.worktreeinclude': '.env\n' });
  const p = store.createWorkspace(dir);
  try {
    const head = sh(dir, 'rev-parse', 'HEAD');
    put(dir, { 'a.txt': 'one\nTWO\n', 'gone.txt': null, 'new.txt': 'fresh\n', '.env': 'SECRET=1\n', 'node_modules/x.js': 'x\n' });
    const { session, thread } = newSession(p.id);
    const tab2 = runtime.createThread(session.id);

    await runtime.handOff(session.id, 'worktree');
    const wt = worktreeOf(session);
    const root = wt.worktree.root;
    assert.equal(wt.worktree.parentId, p.id);
    assert.equal(wt.worktree.startCommit, head, 'moved changes are the worktree’s to hand back');
    assert.equal(session.worktreeId, wt.id);
    assert.equal(thread.workspaceId, wt.id);
    assert.equal(tab2.workspaceId, wt.id);
    // Nothing happened in these conversations yet: no note for the model, no notice.
    assert.equal(thread.cwdNote, undefined);
    assert.ok(!(await store.getItems(thread.id)).some((i) => i.type === 'notice'));

    // The local checkout is clean, its changes kept in a stash; ignored files stay.
    assert.deepEqual(statusOf(dir), []);
    const stashes = sh(dir, 'stash', 'list').split('\n');
    assert.equal(stashes.length, 1);
    assert.match(stashes[0], /Super Codex: moved to a worktree/);
    assert.equal(read(dir, 'a.txt'), 'one\ntwo\n');
    assert.ok(exists(dir, 'gone.txt') && !exists(dir, 'new.txt'));
    assert.equal(read(dir, '.env'), 'SECRET=1\n');
    assert.ok(exists(dir, 'node_modules/x.js'));
    // The worktree has them.
    assert.deepEqual(statusOf(root), [' D gone.txt', ' M a.txt', '?? new.txt']);
    assert.equal(read(root, 'a.txt'), 'one\nTWO\n');
    assert.equal(read(root, '.env'), 'SECRET=1\n');
    assert.ok(!exists(root, 'node_modules'));

    // The agent works there: a commit, and more that is not committed.
    put(root, { 'c.txt': 'committed\n' });
    sh(root, 'add', 'c.txt');
    sh(root, 'commit', '-q', '-m', 'in the worktree');
    put(root, { 'a.txt': 'one\nTWO\nthree\n' });

    await runtime.handOff(session.id, 'local');
    assert.equal(session.workspaceId, p.id);
    assert.equal(thread.workspaceId, p.id);
    assert.equal(tab2.workspaceId, p.id);
    assert.equal(session.worktreeId, wt.id, 'kept, to hand off to the same worktree again');
    assert.ok(!fs.existsSync(root) && !fs.existsSync(path.dirname(root)), 'the folder is removed');
    assert.equal(worktreeCount(dir), 1);
    const rec = store.workspaces.get(wt.id)!.worktree!;
    assert.equal(rec.removedWhy, 'handoff');
    assert.ok(rec.snapshot && sh(dir, 'rev-parse', snapshotRef(wt.id)) === rec.snapshot);
    // Everything the worktree changed, its commit included, as uncommitted changes on the same HEAD.
    assert.equal(sh(dir, 'rev-parse', 'HEAD'), head);
    assert.equal(read(dir, 'a.txt'), 'one\nTWO\nthree\n');
    assert.equal(read(dir, 'c.txt'), 'committed\n');
    assert.equal(read(dir, 'new.txt'), 'fresh\n');
    assert.ok(!exists(dir, 'gone.txt'));
    assert.deepEqual(statusOf(dir), [' D gone.txt', ' M a.txt', '?? c.txt', '?? new.txt']);

    // Again: the same worktree, in the same place, made anew.
    await runtime.handOff(session.id, 'worktree');
    const again = worktreeOf(session);
    assert.equal(again.id, wt.id);
    assert.equal(again.worktree.root, root);
    assert.equal(again.worktree.removedAt, undefined);
    assert.equal(again.worktree.removedWhy, undefined);
    assert.equal(again.worktree.baseCommit, head);
    assert.equal(again.worktree.startCommit, head);
    assert.ok(!refExists(dir, snapshotRef(wt.id)), 'the snapshot of the worktree that was is dropped');
    assert.deepEqual(statusOf(root), [' D gone.txt', ' M a.txt', '?? c.txt', '?? new.txt']);
    assert.deepEqual(statusOf(dir), []);
    assert.equal(sh(dir, 'stash', 'list').split('\n').length, 2);
    assert.equal(thread.workspaceId, wt.id);
    assert.equal(store.workspaces.size, new Set([...store.workspaces.keys()]).size);
    assert.equal(runtime.worktrees.children(p.id).length, 1);
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('back to local when the changes do not apply: nothing changes on either side', async () => {
  const dir = repo({ 'a.txt': 'one\ntwo\nthree\n', 'b.txt': 'bee\n' });
  const p = store.createWorkspace(dir);
  try {
    const { session } = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    const wt = worktreeOf(session);
    const root = wt.worktree.root;
    assert.equal(session.worktreeId, wt.id);
    put(root, { 'a.txt': 'one\nWORKTREE\nthree\n', 'b.txt': 'bee\nmore\n', 'w.txt': 'new\n' });
    put(dir, { 'a.txt': 'one\nLOCAL\nthree\n' });
    const local = files(dir);
    const there = files(root);
    const wtStatus = statusOf(root);

    await assert.rejects(runtime.handOff(session.id, 'local'), { status: 409, code: 'WORKTREE_APPLY_FAILED' });
    // All or nothing: b.txt and w.txt, which would apply, are not applied either.
    assert.deepEqual(files(dir), local);
    assert.deepEqual(statusOf(dir), [' M a.txt']);
    assert.ok(fs.existsSync(root));
    assert.deepEqual(files(root), there);
    assert.deepEqual(statusOf(root), wtStatus);
    // The conversation stays where it was.
    assert.equal(session.workspaceId, wt.id);
    assert.equal(store.workspaces.get(wt.id)!.worktree!.removedAt, undefined);

    // Going back dropping the changes works (they stay in the snapshot).
    await runtime.handOff(session.id, 'local', { discard: true });
    assert.equal(session.workspaceId, p.id);
    assert.ok(!fs.existsSync(root));
    assert.deepEqual(files(dir), local);
    const rec = store.workspaces.get(wt.id)!.worktree!;
    assert.equal(rec.removedWhy, 'handoff');
    assert.equal(sh(dir, 'rev-parse', snapshotRef(wt.id)), rec.snapshot);
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('a new worktree conversation hands back only its own work: the local changes it was given a copy of are not applied twice', async () => {
  const dir = repo({ 'README.md': 'readme\n', 'src/a.txt': 'one\n' });
  const p = store.createWorkspace(dir);
  try {
    const head = sh(dir, 'rev-parse', 'HEAD');
    put(dir, { 'README.md': 'readme\nlocal edit\n', 'notes.txt': 'local notes\n' });
    const { session } = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    const wt = worktreeOf(session);
    const root = wt.worktree.root;
    const start = wt.worktree.startCommit;
    assert.ok(start && start !== head);
    assert.equal(sh(dir, 'rev-parse', startRef(wt.id)), start);
    assert.deepEqual(statusOf(dir), [' M README.md', '?? notes.txt'], 'a copy: the local checkout keeps its changes');
    assert.deepEqual(statusOf(root), [' M README.md', '?? notes.txt']);

    // The agent's work: a commit, an edit on top of a copied change, a new file.
    put(root, { 'src/new.txt': 'by the agent\n' });
    sh(root, 'add', 'src/new.txt');
    sh(root, 'commit', '-q', '-m', 'agent');
    put(root, { 'src/a.txt': 'one\nagent\n', 'README.md': 'readme\nlocal edit\nagent line\n' });
    // Removed and restored on the way, it keeps where it started.
    await runtime.removeWorktree(wt.id);
    await runtime.restoreWorktree(wt.id);
    assert.equal(store.workspaces.get(wt.id)!.worktree!.startCommit, start);

    await runtime.handOff(session.id, 'local');
    assert.equal(session.workspaceId, p.id);
    assert.ok(!fs.existsSync(root));
    assert.equal(sh(dir, 'rev-parse', 'HEAD'), head);
    // Both: its own changes once, and the worktree's new ones.
    assert.equal(read(dir, 'README.md'), 'readme\nlocal edit\nagent line\n');
    assert.equal(read(dir, 'notes.txt'), 'local notes\n');
    assert.equal(read(dir, 'src/a.txt'), 'one\nagent\n');
    assert.equal(read(dir, 'src/new.txt'), 'by the agent\n');
    assert.deepEqual(statusOf(dir), [' M README.md', ' M src/a.txt', '?? notes.txt', '?? src/new.txt']);

    // Handed off again it moves (the local checkout no longer has them), so it all comes back.
    await runtime.handOff(session.id, 'worktree');
    const again = worktreeOf(session);
    assert.equal(again.worktree.startCommit, head);
    assert.equal(sh(dir, 'rev-parse', startRef(wt.id)), head);
    assert.deepEqual(statusOf(dir), []);
    put(again.worktree.root, { 'src/a.txt': 'one\nagent\nmore\n' });
    await runtime.handOff(session.id, 'local');
    assert.equal(read(dir, 'README.md'), 'readme\nlocal edit\nagent line\n');
    assert.equal(read(dir, 'notes.txt'), 'local notes\n');
    assert.equal(read(dir, 'src/a.txt'), 'one\nagent\nmore\n');
    assert.equal(read(dir, 'src/new.txt'), 'by the agent\n');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('removing a worktree keeps a snapshot; restoring brings back its commit, changes, new and deleted files', async () => {
  const dir = repo({ 'a.txt': 'one\n', 'gone.txt': 'bye\n', '.gitignore': '*.log\n' });
  const p = store.createWorkspace(dir);
  try {
    const { session } = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    const wt = worktreeOf(session);
    const root = wt.worktree.root;
    put(root, { 'c.txt': 'committed\n' });
    sh(root, 'add', 'c.txt');
    sh(root, 'commit', '-q', '-m', 'in the worktree');
    const tip = sh(root, 'rev-parse', 'HEAD');
    put(root, { 'a.txt': 'one\nchanged\n', 'gone.txt': null, 'new.txt': 'untracked\n', 'dir/nested.txt': 'nested\n' });
    const before = statusOf(root);
    assert.deepEqual(before, [' D gone.txt', ' M a.txt', '?? dir/nested.txt', '?? new.txt']);
    const content = files(root);
    put(root, { 'debug.log': 'ignored\n' });

    const removed = await runtime.removeWorktree(wt.id);
    assert.ok(!fs.existsSync(root) && !fs.existsSync(path.dirname(root)));
    assert.equal(worktreeCount(dir), 1);
    const rec = removed.worktree!;
    assert.equal(rec.removedWhy, 'user');
    assert.ok(rec.removedAt);
    assert.ok(rec.snapshot);
    assert.equal(sh(dir, 'rev-parse', snapshotRef(wt.id)), rec.snapshot);
    assert.equal(sh(dir, 'rev-parse', `${rec.snapshot}^`), tip, 'the snapshot sits on the worktree HEAD');
    assert.match(sh(dir, 'log', '-1', '--format=%an <%ae>', rec.snapshot!), /^Super Codex </);
    assert.equal(session.workspaceId, wt.id, 'the conversation stays');
    assert.deepEqual(statusOf(dir), [], 'the local checkout is not touched');

    const back = await runtime.restoreWorktree(wt.id);
    assert.equal(back.worktree!.removedAt, undefined);
    assert.equal(back.worktree!.removedWhy, undefined);
    assert.ok(fs.existsSync(root));
    assert.equal(sh(root, 'rev-parse', 'HEAD'), tip);
    assert.equal(sh(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    assert.deepEqual(statusOf(root), before);
    assert.deepEqual(files(root), content, 'every file as it was (ignored ones are not kept)');
    // Restoring one that is there changes nothing.
    await runtime.restoreWorktree(wt.id);
    assert.deepEqual(statusOf(root), before);
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('an interrupted removal is recoverable from disk; retry and startup never erase the remainder', async (t) => {
  const dir = repo({ 'a.txt': 'base' });
  const p = store.createWorkspace(dir);
  try {
    const { session, thread } = await runtime.createWorktreeSession(p.id, { model: modelRef() });
    const wt = worktreeOf(session);
    const root = wt.worktree.root;
    put(root, { 'a.txt': 'edited', 'new.txt': 'unsaved' });
    // Simulate a Windows sharing violation after some files (including .git) are gone.
    const deletion = t.mock.method(runtime.worktrees as unknown as { deleteFolder(root: string): Promise<void> }, 'deleteFolder', async (target: string) => {
      assert.equal(target, root);
      const state = JSON.parse(read(dataDir(), 'state.json')) as { workspaces: Workspace[] };
      const saved = state.workspaces.find((w) => w.id === wt.id)!.worktree!;
      assert.equal(saved.deletionPending, true);
      assert.equal(saved.removedWhy, 'archived');
      assert.equal(saved.snapshot, sh(dir, 'rev-parse', snapshotRef(wt.id)));
      put(root, { '.git': null, 'a.txt': null, 'new.txt': null, 'held.txt': 'locked' });
      throw new Error('simulated sharing violation');
    });
    await assert.rejects(runtime.removeWorktree(wt.id, 'archived'), /sharing violation/);
    deletion.mock.restore();
    const snap = wt.worktree.snapshot;
    assert.ok(snap);
    put(root, { 'held.txt': 'later edits' });
    await runtime.removeWorktree(wt.id);
    await runtime.tidyWorktrees();
    assert.equal(read(root, 'held.txt'), 'later edits');
    assert.equal(sh(dir, 'rev-parse', snapshotRef(wt.id)), snap);
    await runtime.sendMessage(thread.id, { text: 'not in a partial checkout' });
    assert.equal((await settled(thread.id)).some((i) => i.type === 'turn_end' && i.error === 'WORKTREE_REMOVED'), true);
    await runtime.restoreWorktree(wt.id);
    assert.equal(wt.worktree.deletionPending, undefined);
    assert.equal(wt.worktree.removedAt, undefined);
    assert.deepEqual(files(root), { 'a.txt': 'edited', 'new.txt': 'unsaved' });
    const partial = fs.readdirSync(path.dirname(root)).find((f) => f.startsWith(path.basename(root) + '.partial-'))!;
    assert.equal(read(path.join(path.dirname(root), partial), 'held.txt'), 'later edits');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('Git refusing removal of a locked worktree leaves its checkout and index intact on recovery', async () => {
  const dir = repo({ 'a.txt': 'base', '.gitignore': '*.log\n' });
  const p = store.createWorkspace(dir);
  const { session } = await runtime.createWorktreeSession(p.id, {});
  const wt = worktreeOf(session);
  try {
    put(wt.path, { 'a.txt': 'staged', 'private.log': 'ignored' });
    sh(wt.path, 'add', 'a.txt');
    put(wt.path, { 'a.txt': 'different on disk' });
    sh(dir, 'worktree', 'lock', wt.path);
    await assert.rejects(runtime.removeWorktree(wt.id), /lock/i);
    assert.equal(wt.worktree.deletionPending, true);
    await runtime.restoreWorktree(wt.id);
    assert.equal(sh(wt.path, 'show', ':a.txt'), 'staged');
    assert.equal(read(wt.path, 'a.txt'), 'different on disk');
    assert.equal(read(wt.path, 'private.log'), 'ignored');
    assert.equal(wt.worktree.deletionPending, undefined);
  } finally {
    sh(dir, 'worktree', 'unlock', wt.path);
    await runtime.deleteWorkspace(p.id);
  }
});

test('failed checkpoint persistence leaves the entire worktree usable and the next removal re-snapshots', async (t) => {
  const p = store.createWorkspace(repo({ 'a.txt': 'base' }));
  try {
    const { session } = await runtime.createWorktreeSession(p.id, {});
    const wt = worktreeOf(session);
    put(wt.path, { 'a.txt': 'before' });
    const checkpoint = t.mock.method(store, 'checkpointWorkspace', async () => { throw new Error('disk full'); });
    await assert.rejects(runtime.removeWorktree(wt.id), /disk full/);
    checkpoint.mock.restore();
    assert.equal(wt.worktree.removedAt, undefined);
    assert.equal(read(wt.path, 'a.txt'), 'before');
    put(wt.path, { 'a.txt': 'after' });
    await runtime.removeWorktree(wt.id);
    await runtime.restoreWorktree(wt.id);
    assert.equal(read(wt.path, 'a.txt'), 'after');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('restoring through a linked worktree home keeps the live checkout and resolves a linked project subdirectory', async (t) => {
  const dir = repo({ 'src/a.txt': 'base' });
  const real = fs.mkdtempSync(path.join(tmp, 'real-home-'));
  const alias = real + '-link';
  const src = real + '-src';
  fs.symlinkSync(real, alias, 'junction');
  fs.symlinkSync(path.join(dir, 'src'), src, 'junction');
  t.mock.method(runtime.worktrees, 'home', () => alias);
  const p = store.createWorkspace(src);
  try {
    const { session } = await runtime.createWorktreeSession(p.id, {});
    const wt = worktreeOf(session);
    assert.equal(wt.path, path.join(wt.worktree.root, 'src'));
    put(wt.path, { 'work.txt': 'never committed' });
    runtime.worktrees.markMissing(wt);
    await runtime.restoreWorktree(wt.id);
    assert.equal(read(wt.path, 'work.txt'), 'never committed');
    assert.equal(wt.worktree.removedAt, undefined);
    assert.equal(worktreeCount(dir), 2);
    await runtime.removeWorktree(wt.id);
    await runtime.restoreWorktree(wt.id);
    assert.equal(read(wt.path, 'work.txt'), 'never committed');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('a cleaned worktree cannot be handed back or reused; another offline checkout remains registered', async () => {
  const dir = repo({ 'a.txt': 'base' });
  const p = store.createWorkspace(dir);
  const offline = path.join(path.dirname(dir), 'offline');
  sh(dir, 'worktree', 'add', '--detach', offline, 'HEAD');
  fs.renameSync(offline, offline + '-unmounted');
  try {
    const { session } = await runtime.createWorktreeSession(p.id, {});
    const wt = worktreeOf(session);
    put(wt.path, { 'new.txt': 'only copy' });
    await runtime.worktrees.remove(wt, 'limit');
    const snap = wt.worktree.snapshot;
    assert.equal(worktreeCount(dir), 2);
    await assert.rejects(runtime.handOff(session.id, 'local'), { code: 'WORKTREE_GONE' });
    await assert.rejects(runtime.worktrees.create(p, { carry: 'move', reuse: wt }), { code: 'WORKTREE_GONE' });
    assert.equal(session.workspaceId, wt.id);
    assert.equal(sh(dir, 'rev-parse', snapshotRef(wt.id)), snap);
    assert.equal(exists(dir, 'new.txt'), false);
    await runtime.restoreWorktree(wt.id);
    await runtime.handOff(session.id, 'local');
    assert.equal(read(dir, 'new.txt'), 'only copy');
    assert.equal(worktreeCount(dir), 2);
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('a replacement folder is not disposable, even when restoring or tidying a removed worktree', async () => {
  const p = store.createWorkspace(repo({ 'a.txt': 'base' }));
  const { session } = await runtime.createWorktreeSession(p.id, {});
  const wt = worktreeOf(session);
  await runtime.removeWorktree(wt.id);
  put(wt.path, { 'keep': 'unrelated' });
  try {
    await runtime.tidyWorktrees();
    await assert.rejects(runtime.restoreWorktree(wt.id), { code: 'WORKTREE_NOT_OURS' });
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
  assert.equal(read(wt.path, 'keep'), 'unrelated');
});

test('the snapshot ref left by an older interrupted removal is recovered instead of starting from base', async () => {
  const p = store.createWorkspace(repo({ 'a.txt': 'base' }));
  try {
    const { session } = await runtime.createWorktreeSession(p.id, {});
    const wt = worktreeOf(session);
    put(wt.path, { 'a.txt': 'unsaved' });
    await runtime.worktrees.snapshot(wt);
    assert.equal(wt.worktree.snapshot, undefined);
    fs.renameSync(wt.path, wt.path + '-gone');
    await assert.rejects(runtime.handOff(session.id, 'local'), { code: 'WORKTREE_GONE' });
    await runtime.restoreWorktree(wt.id);
    assert.equal(read(wt.path, 'a.txt'), 'unsaved');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('Create branch here: the worktree leaves its detached HEAD and keeps its changes', async () => {
  const dir = repo({ 'a.txt': 'one\n' });
  const p = store.createWorkspace(dir);
  try {
    const { session } = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    const wt = worktreeOf(session);
    const root = wt.worktree.root;
    put(root, { 'a.txt': 'one\ntwo\n', 'n.txt': 'n\n' });

    await assert.rejects(runtime.branchWorktree(wt.id, 'bad..name'), { status: 400, code: 'WORKTREE_BAD_BRANCH' });
    await assert.rejects(runtime.branchWorktree(wt.id, '   '), { status: 400, code: 'WORKTREE_BAD_BRANCH' });
    await assert.rejects(runtime.branchWorktree(wt.id, 'main'), { status: 409, code: 'WORKTREE_BRANCH_EXISTS' });
    assert.equal(sh(root, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD', 'still detached');
    assert.equal(store.workspaces.get(wt.id)!.worktree!.branch, undefined);

    const out = await runtime.branchWorktree(wt.id, ' feature/x ');
    assert.equal(out.worktree!.branch, 'feature/x');
    assert.equal(sh(root, 'symbolic-ref', '--short', 'HEAD'), 'feature/x');
    assert.deepEqual(statusOf(root), [' M a.txt', '?? n.txt']);
    assert.equal(sh(dir, 'symbolic-ref', '--short', 'HEAD'), 'main', 'the local checkout stays on its branch');
    await assert.rejects(runtime.branchWorktree(wt.id, 'feature/x'), { status: 409, code: 'WORKTREE_BRANCH_EXISTS' });

    // Removed and restored, it is back on its branch.
    await runtime.removeWorktree(wt.id);
    await assert.rejects(runtime.branchWorktree(wt.id, 'other'), { status: 409, code: 'WORKTREE_GONE' });
    await runtime.restoreWorktree(wt.id);
    assert.equal(sh(root, 'symbolic-ref', '--short', 'HEAD'), 'feature/x');
    assert.equal(store.workspaces.get(wt.id)!.worktree!.branch, 'feature/x');
    assert.deepEqual(statusOf(root), [' M a.txt', '?? n.txt']);

    // Deleted by hand (Git still has the branch checked out there): restored on it all the same.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    runtime.worktrees.markMissing(store.workspaces.get(wt.id)!);
    await runtime.restoreWorktree(wt.id);
    assert.equal(sh(root, 'symbolic-ref', '--short', 'HEAD'), 'feature/x');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('beyond the limit the least recently used worktrees are removed (after a snapshot), never a pinned one', async () => {
  const dir = repo({ 'a.txt': 'one\n' });
  const p = store.createWorkspace(dir);
  const saved = structuredClone(store.settings.worktrees);
  try {
    assert.deepEqual(runtime.worktrees.live().filter((w) => w.worktree!.parentId !== p.id), [], 'no worktree of another test is left');
    const make = async (at?: number) => {
      const { session } = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
      const ws = worktreeOf(session);
      if (at !== undefined) {
        ws.worktree.createdAt = at;
        session.updatedAt = at;
      }
      return { session, ws };
    };
    const a = await make(1_000);
    const b = await make(3_000);
    const c = await make(2_000);
    put(a.ws.worktree.root, { 'a.txt': 'one\nwork in a\n' });
    await sleep(50); // the limit each creation checks in the background (15) removes nothing
    assert.equal(runtime.worktrees.live().length, 3);

    store.updateSettings({ worktrees: { ...saved, keep: 2, autoDelete: true } });
    await runtime.enforceWorktreeLimit();
    const ra = store.workspaces.get(a.ws.id)!.worktree!;
    assert.equal(ra.removedWhy, 'limit');
    assert.ok(!fs.existsSync(ra.root));
    assert.ok(ra.snapshot && sh(dir, 'rev-parse', snapshotRef(a.ws.id)) === ra.snapshot);
    assert.match(sh(dir, 'show', `${ra.snapshot}:a.txt`), /work in a/);
    assert.deepEqual(runtime.worktrees.live().map((w) => w.id).sort(), [b.ws.id, c.ws.id].sort());

    // Two more (made with the default limit, which their creation checks in the background): the
    // least recently used (c) is pinned, so the next one (b) goes.
    store.updateSettings({ worktrees: saved });
    const d = await make();
    const e = await make();
    c.session.pinned = true;
    store.updateSettings({ worktrees: { ...saved, keep: 2, autoDelete: true } });
    await runtime.enforceWorktreeLimit();
    assert.equal(store.workspaces.get(b.ws.id)!.worktree!.removedWhy, 'limit');
    assert.ok(!fs.existsSync(b.ws.worktree.root));
    assert.equal(store.workspaces.get(c.ws.id)!.worktree!.removedAt, undefined);
    assert.ok(fs.existsSync(c.ws.worktree.root));
    assert.deepEqual(runtime.worktrees.live().map((w) => w.id).sort(), [c.ws.id, d.ws.id, e.ws.id].sort());

    // Switched off: nothing is removed.
    store.updateSettings({ worktrees: { ...saved, keep: 1, autoDelete: false } });
    await runtime.enforceWorktreeLimit();
    assert.equal(runtime.worktrees.live().length, 3);
    for (const x of [c, d, e]) assert.ok(fs.existsSync(x.ws.worktree.root));
  } finally {
    store.updateSettings({ worktrees: saved });
    await runtime.deleteWorkspace(p.id);
  }
});

test('deleting a conversation deletes its worktree; deleting a project deletes all of its worktrees', async () => {
  const dir = repo({ 'a.txt': 'one\n' });
  const p = store.createWorkspace(dir);
  try {
    const one = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    const wt = worktreeOf(one.session);
    await runtime.worktrees.snapshot(wt);
    assert.ok(refExists(dir, snapshotRef(wt.id)));
    await runtime.deleteSession(one.session.id);
    assert.ok(!store.sessions.has(one.session.id));
    assert.ok(!store.workspaces.has(wt.id));
    assert.ok(!fs.existsSync(wt.worktree.root) && !fs.existsSync(path.dirname(wt.worktree.root)));
    assert.ok(!refExists(dir, snapshotRef(wt.id)));
    assert.ok(!refExists(dir, startRef(wt.id)));
    assert.equal(worktreeCount(dir), 1);
    assert.ok(store.workspaces.has(p.id), 'the project stays');

    // A project with a live worktree, a removed one, and one handed back to local.
    const live = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    const removed = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    await runtime.removeWorktree(removed.session.workspaceId);
    const local = newSession(p.id);
    await runtime.handOff(local.session.id, 'worktree');
    const handed = worktreeOf(local.session);
    await runtime.handOff(local.session.id, 'local');
    const ids = [live.session.workspaceId, removed.session.workspaceId, handed.id];
    const roots = ids.map((id) => store.workspaces.get(id)!.worktree!.root);
    assert.equal(sh(dir, 'for-each-ref', '--format=%(refname)', 'refs/super-codex/worktrees').split('\n').length, 2, 'two snapshots');
    assert.equal(sh(dir, 'for-each-ref', '--format=%(refname)', 'refs/super-codex/worktree-start').split('\n').length, 3, 'three starts');

    await runtime.deleteWorkspace(p.id);
    assert.ok(!store.workspaces.has(p.id));
    for (const id of ids) assert.ok(!store.workspaces.has(id));
    for (const se of [live.session, removed.session, local.session]) assert.ok(!store.sessions.has(se.id));
    for (const r of roots) assert.ok(!fs.existsSync(r) && !fs.existsSync(path.dirname(r)));
    assert.equal(sh(dir, 'for-each-ref', 'refs/super-codex'), '');
    assert.equal(worktreeCount(dir), 1);
    assert.ok(fs.existsSync(path.join(dir, 'a.txt')), 'the repository itself is left alone');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('line endings and bytes that are not UTF-8 survive both ways (core.autocrlf=true)', async () => {
  const gbk = (...parts: (number[] | string)[]) => Buffer.concat(parts.map((x) => (typeof x === 'string' ? Buffer.from(x, 'latin1') : Buffer.from(x))));
  const NIHAO = [0xc4, 0xe3, 0xba, 0xc3];
  const dir = repo({ 'crlf.txt': 'a\r\nb\r\n', 'gbk.txt': gbk(NIHAO, '\r\nx\r\n'), 'same.txt': 'keep\r\n' }, { autocrlf: true });
  // A file whose committed content has CRLF (committed without the conversion).
  put(dir, { 'raw.txt': 'r1\r\nr2\r\n' });
  sh(dir, '-c', 'core.autocrlf=false', 'add', 'raw.txt');
  sh(dir, 'commit', '-q', '-m', 'raw');
  assert.equal(sh(dir, 'cat-file', '-p', 'HEAD:crlf.txt'), 'a\nb', 'normalized in the repository');
  const p = store.createWorkspace(dir);
  try {
    put(dir, {
      'crlf.txt': 'a\r\nB\r\n',
      'gbk.txt': gbk(NIHAO, '\r\n', NIHAO, NIHAO, '\r\n'),
      'raw.txt': 'r1\r\nR2\r\n',
      'new-crlf.txt': 'n1\r\nn2\r\n',
      'new-gbk.txt': gbk(NIHAO, '\r\n'),
    });
    const local = files(dir);
    const localStatus = statusOf(dir);
    assert.deepEqual(localStatus, [' M crlf.txt', ' M gbk.txt', ' M raw.txt', '?? new-crlf.txt', '?? new-gbk.txt']);

    const { workspace: wt } = await runtime.worktrees.create(p, { carry: 'copy' });
    const root = wt.worktree!.root;
    assert.deepEqual(files(root), local, 'byte for byte');
    assert.deepEqual(statusOf(root), localStatus, 'no file shows a change it does not have');
    assert.deepEqual(files(dir), local);

    // The worktree's own work, on top of the copy, comes back onto the local changes.
    put(root, {
      'crlf.txt': 'a\r\nB\r\nc\r\n',
      'gbk.txt': gbk(NIHAO, '\r\n', NIHAO, NIHAO, '\r\n', NIHAO, '\r\n'),
      'wt-gbk.txt': gbk('w ', NIHAO, '\r\n'),
    });
    const there = files(root);
    const { applied } = await runtime.worktrees.bringBack(wt);
    assert.equal(applied, true);
    assert.ok(!fs.existsSync(root));
    assert.deepEqual(files(dir), there, 'byte for byte');
    assert.deepEqual(statusOf(dir), [' M crlf.txt', ' M gbk.txt', ' M raw.txt', '?? new-crlf.txt', '?? new-gbk.txt', '?? wt-gbk.txt']);
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('back to local does not depend on how the user has Git show diffs', async () => {
  const dir = repo({ 'a.txt': 'one\n', 'src/b.txt': 'bee\n' });
  // Settings some people have globally; here only in this repository.
  sh(dir, 'config', 'diff.noprefix', 'true');
  sh(dir, 'config', 'color.diff', 'always');
  const p = store.createWorkspace(dir);
  try {
    const { workspace: wt } = await runtime.worktrees.create(p, { carry: 'copy' });
    const root = wt.worktree!.root;
    put(root, { 'a.txt': 'one\ntwo\n', 'src/b.txt': 'bee\nsting\n', 'src/c.txt': 'new\n' });
    const there = files(root);
    assert.deepEqual(await runtime.worktrees.bringBack(wt), { applied: true });
    assert.deepEqual(files(dir), there);
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('the model hears about a hand-off with its next message; a worktree deleted by hand fails the turn', async () => {
  const dir = repo({ 'a.txt': 'one\n' });
  const p = store.createWorkspace(dir);
  try {
    const { session, thread } = newSession(p.id);
    await runtime.sendMessage(thread.id, { text: 'hello' });
    await settled(thread.id);
    assert.equal(thread.stats.turns, 1);
    const fresh = runtime.createThread(session.id);
    thread.engineState = { ...(thread.engineState ?? {}), claudeSessionId: 'cs_1', acpSessionId: 'acp_1', keepMe: 1 };
    store.putThread(thread);
    put(dir, { 'a.txt': 'one\nlocal\n' });

    await runtime.handOff(session.id, 'worktree');
    const wt = worktreeOf(session);
    assert.equal(thread.workspaceId, wt.id);
    // Sessions that belong to a folder (Claude Code, ACP) start anew; the rest is kept.
    assert.equal(thread.engineState?.claudeSessionId, undefined);
    assert.equal(thread.engineState?.acpSessionId, undefined);
    assert.equal(thread.engineState?.keepMe, 1);
    assert.ok(thread.cwdNote?.includes(wt.path));
    assert.equal(fresh.cwdNote, undefined, 'a tab with no turn has nothing to be told');
    const notices = (await store.getItems(thread.id)).filter((i): i is NoticeItem => i.type === 'notice' && i.code === 'WORKTREE_HANDOFF');
    assert.equal(notices.length, 1);
    assert.deepEqual(notices[0].data, { to: 'worktree', path: wt.path });
    assert.ok(!(await store.getItems(fresh.id)).some((i) => i.type === 'notice'));

    let from = asked.length;
    await runtime.sendMessage(thread.id, { text: 'go on' });
    let items = await settled(thread.id);
    assert.equal(asked.length, from + 1);
    const said = asked[from];
    assert.ok(said.startsWith('<environment_note>\n'), said);
    assert.ok(said.includes(wt.path), said);
    assert.ok(said.endsWith('</environment_note>\n\ngo on'), said);
    assert.equal(thread.cwdNote, undefined, 'told once');
    assert.equal((items.filter((i) => i.type === 'user').at(-1) as { text: string }).text, 'go on', 'the transcript keeps what was typed');
    assert.deepEqual([items.at(-1)?.type, (items.at(-1) as { status?: string }).status], ['turn_end', 'completed']);
    from = asked.length;
    await runtime.sendMessage(thread.id, { text: 'and then' });
    await settled(thread.id);
    assert.equal(asked[from], 'and then');

    // The folder is deleted outside the app.
    await sleep(700); // the Git refresh after a turn runs in that folder
    fs.rmSync(wt.worktree.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    from = asked.length;
    await runtime.sendMessage(thread.id, { text: 'still there?' });
    items = await settled(thread.id);
    const end = items.at(-1) as { type: string; status?: string; error?: string };
    assert.deepEqual([end.type, end.status, end.error], ['turn_end', 'failed', 'WORKTREE_REMOVED']);
    assert.equal(asked.length, from, 'the model is not asked');
    assert.equal(thread.status, 'error');
    assert.equal(store.workspaces.get(wt.id)!.worktree!.removedWhy, 'missing');
    assert.ok(store.workspaces.get(wt.id)!.worktree!.removedAt);

    // Deleting it all leaves Git no registration of the folder that is gone.
    await runtime.deleteWorkspace(p.id);
    assert.equal(worktreeCount(dir), 1);
    assert.equal(sh(dir, 'for-each-ref', 'refs/super-codex'), '');
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});

test('a worktree deleted by hand can be restored, and handed off to again', async () => {
  const dir = repo({ 'a.txt': 'one\n' });
  const p = store.createWorkspace(dir);
  try {
    const { session, thread } = await runtime.createWorktreeSession(p.id, { model: modelRef(), permissionMode: 'full' });
    const wt = worktreeOf(session);
    const root = wt.worktree.root;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await runtime.sendMessage(thread.id, { text: 'hi' });
    await settled(thread.id);
    assert.equal(store.workspaces.get(wt.id)!.worktree!.removedWhy, 'missing');

    // Restore: made again (from where it started: there is no snapshot of what it held).
    await runtime.restoreWorktree(wt.id);
    assert.ok(fs.existsSync(root));
    assert.equal(store.workspaces.get(wt.id)!.worktree!.removedAt, undefined);
    assert.equal(sh(root, 'rev-parse', 'HEAD'), wt.worktree.baseCommit);
    assert.equal(worktreeCount(dir), 2);
    await runtime.sendMessage(thread.id, { text: 'hi again' });
    const items = await settled(thread.id);
    assert.equal((items.at(-1) as { status?: string }).status, 'completed');

    // Deleted by hand again, handed off to local, then to a worktree once more.
    await sleep(700);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    await runtime.handOff(session.id, 'local');
    assert.equal(session.workspaceId, p.id);
    put(dir, { 'a.txt': 'one\nlocal\n' });
    await runtime.handOff(session.id, 'worktree');
    const again = worktreeOf(session);
    assert.equal(again.id, wt.id);
    assert.ok(fs.existsSync(again.worktree.root));
    assert.equal(read(again.worktree.root, 'a.txt'), 'one\nlocal\n');
    assert.equal(worktreeCount(dir), 2);
  } finally {
    await runtime.deleteWorkspace(p.id);
  }
});
