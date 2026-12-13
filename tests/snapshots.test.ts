import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Workspace } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { listModels } from '../server/engines/native/protocols/index.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Snapshots } from '../server/snapshots.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { startMock } from './mock-provider.ts';
import type { Mock } from './mock-provider.ts';

// Workspace snapshots around agent turns, and putting files back.

let tmp: string;
let mock: Mock;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-snap-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  mock = await startMock();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' } });
  registry = new ProviderRegistry(store);
  registry.load();
  registry.setLister((p) => listModels(p, store.settings));
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
});

after(async () => {
  await runtime.shutdown();
  killAllJobs();
  await store.flush();
  await registry.flush();
  await mock.close();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

function workspace(name: string): Workspace {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  return store.createWorkspace(dir);
}

const write = (ws: Workspace, rel: string, text: string) => {
  const f = path.join(ws.path, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const read = (ws: Workspace, rel: string) => fs.readFileSync(path.join(ws.path, rel), 'utf8');
const exists = (ws: Workspace, rel: string) => fs.existsSync(path.join(ws.path, rel));

test('snapshots: what changed between two points, and putting it back', async () => {
  const snaps = new Snapshots();
  const ws = workspace('plain');
  write(ws, 'a.txt', 'one\n');
  write(ws, 'src/b.txt', 'keep me\r\nwith windows line ends\r\n');
  write(ws, 'node_modules/big/index.js', 'not snapshotted');
  write(ws, 'untouched.txt', 'same');
  const t1 = await snaps.take(ws);
  assert.match(t1 ?? '', /^[0-9a-f]{40,64}$/, snaps.reason(ws));
  assert.equal(await snaps.take(ws), t1, 'an unchanged workspace gives the same tree');

  write(ws, 'a.txt', 'one\ntwo\nthree\n');
  fs.rmSync(path.join(ws.path, 'src/b.txt'));
  write(ws, 'new/c.txt', 'created later\n');
  write(ws, 'node_modules/big/index.js', 'changed, still ignored');
  const t2 = await snaps.take(ws);
  assert.notEqual(t2, t1);
  assert.deepEqual((await snaps.changed(ws, t1!, t2!)).sort(), ['a.txt', 'new/c.txt', 'src/b.txt']);
  assert.deepEqual(await snaps.stat(ws, t1!, t2!), { added: 3, removed: 2 });

  const files = ['a.txt', 'new/c.txt', 'src/b.txt'];
  assert.deepEqual(await snaps.plan(ws, t1!, files), [
    { path: 'a.txt', action: 'restore' },
    { path: 'new/c.txt', action: 'delete' },
    { path: 'src/b.txt', action: 'restore' },
  ]);
  // A file the user changed on their own is left alone when it is not in the list.
  write(ws, 'untouched.txt', 'edited by the user afterwards');
  const out = await snaps.restore(ws, t1!, files);
  assert.deepEqual([out.restored.sort(), out.removed, out.failed], [['a.txt', 'src/b.txt'], ['new/c.txt'], []]);
  assert.equal(read(ws, 'a.txt'), 'one\n');
  assert.equal(read(ws, 'src/b.txt'), 'keep me\r\nwith windows line ends\r\n', 'bytes come back exactly, line endings included');
  assert.equal(exists(ws, 'new/c.txt'), false);
  assert.equal(read(ws, 'untouched.txt'), 'edited by the user afterwards');
  assert.equal(read(ws, 'node_modules/big/index.js'), 'changed, still ignored');
  assert.deepEqual(await snaps.changed(ws, t1!, t1!), []);
});

test("snapshots never touch the user's own repository", async () => {
  const snaps = new Snapshots();
  const ws = workspace('repo');
  const g = (...args: string[]) => execFileSync('git', args, { cwd: ws.path, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '--quiet');
  g('config', 'user.email', 'test@example.test');
  g('config', 'user.name', 'Test');
  write(ws, '.gitignore', 'ignored/\n');
  write(ws, 'tracked.txt', 'v1\n');
  g('add', '.');
  g('commit', '--quiet', '-m', 'first');
  write(ws, 'tracked.txt', 'v2\n');
  write(ws, 'ignored/cache.bin', 'x');
  const statusBefore = g('status', '--porcelain');
  const headBefore = g('rev-parse', 'HEAD');

  const t1 = await snaps.take(ws);
  write(ws, 'tracked.txt', 'v3\n');
  write(ws, 'ignored/cache.bin', 'y');
  const t2 = await snaps.take(ws);
  assert.deepEqual(await snaps.changed(ws, t1!, t2!), ['tracked.txt'], "the project's own ignore rules apply");
  await snaps.restore(ws, t1!, ['tracked.txt']);
  assert.equal(read(ws, 'tracked.txt'), 'v2\n');
  assert.equal(g('status', '--porcelain'), statusBefore, 'the index and work tree status are as the user left them');
  assert.equal(g('rev-parse', 'HEAD'), headBefore);
  assert.equal(fs.existsSync(path.join(ws.path, '.git', 'index.lock')), false);
});

async function waitIdle(threadId: string): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > 40_000) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('a turn is bracketed by snapshots; rewinding restores what it changed', async () => {
  const ws = workspace('turns');
  write(ws, 'notes.md', 'before the agent\n');
  const provider = registry.create({ name: 'mock', type: 'openai-chat', baseUrl: `${mock.url}/v1`, apiKey: 'k', proxy: 'direct', models: [{ id: 'deepseek-v4-pro' }] });
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'deepseek-v4-pro' }, permissionMode: 'full', title: 'snap' });

  // The mock's demo turn runs a command and writes mock-output.txt.
  await runtime.sendMessage(thread.id, { text: 'Please run the demo task for this workspace.' });
  await waitIdle(thread.id);
  assert.ok(exists(ws, 'mock-output.txt'));
  // The user changes something between turns: not the agent's doing, so not undone.
  write(ws, 'notes.md', 'before the agent\nedited by hand\n');
  await runtime.sendMessage(thread.id, { text: '[plain] thanks' });
  await waitIdle(thread.id);

  const items = await store.getItems(thread.id);
  const users = items.filter((i) => i.type === 'user');
  assert.equal(users.length, 2);
  const second = await runtime.checkpoint(thread.id, users[1].id);
  assert.deepEqual(second, { available: true, files: [] }, 'the second turn changed nothing');
  const first = await runtime.checkpoint(thread.id, users[0].id);
  assert.equal(first.available, true);
  assert.deepEqual(first.files, [{ path: 'mock-output.txt', action: 'delete' }]);

  const out = await runtime.restoreCode(thread.id, users[0].id);
  assert.deepEqual(out, { restored: [], removed: ['mock-output.txt'], failed: [] });
  assert.equal(exists(ws, 'mock-output.txt'), false);
  assert.equal(read(ws, 'notes.md'), 'before the agent\nedited by hand\n');
  await assert.rejects(() => runtime.checkpoint(thread.id, 'it_missing'), /Message not found/);

  // Switched off in the settings: no snapshot is taken, and the UI is told there is none.
  store.updateSettings({ checkpoints: false });
  try {
    await runtime.sendMessage(thread.id, { text: '[plain] no snapshot this time' });
    await waitIdle(thread.id);
    const last = (await store.getItems(thread.id)).filter((i) => i.type === 'user').pop()!;
    assert.equal((await runtime.checkpoint(thread.id, last.id)).available, false);
  } finally {
    store.updateSettings({ checkpoints: true });
  }
});

// What goes into a snapshot repository is limited, since nothing in one is ever pruned.

/** The files a snapshot tree holds. */
const treeFiles = (ws: Workspace, tree: string) =>
  execFileSync('git', [`--git-dir=${dataDir('snapshots', ws.id)}`, 'ls-tree', '-r', '--name-only', '-z', tree], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean)
    .sort();

/** A link to a folder (an NTFS junction on Windows, which needs no privilege; a symlink elsewhere); the function removes it. */
function link(target: string, at: string): () => void {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, 'junction');
  return () => fs.rmSync(at, { force: true });
}

function elsewhere(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'private.txt'), 'not part of the workspace');
  return dir;
}

test('snapshots do not follow links out of the workspace', { skip: process.platform !== 'win32' && 'Git keeps links as links outside Windows' }, async () => {
  const snaps = new Snapshots();
  const ws = workspace('linked');
  const outside = elsewhere('outside-1');
  write(ws, 'a.txt', 'inside\n');
  const undo = [link(outside, path.join(ws.path, 'portal'))];
  try {
    const t1 = await snaps.take(ws);
    assert.ok(t1, snaps.reason(ws));
    assert.deepEqual(treeFiles(ws, t1), ['a.txt']);
    // One made later and deeper down is left out too, and changes behind a link are no change here.
    undo.push(link(outside, path.join(ws.path, 'deep', 'er', 'portal')));
    fs.writeFileSync(path.join(outside, 'private.txt'), 'changed');
    const t2 = await snaps.take(ws);
    assert.deepEqual(treeFiles(ws, t2!), ['a.txt']);
    assert.deepEqual(await snaps.changed(ws, t1, t2!), []);
  } finally {
    for (const f of undo) f();
  }
});

test('what a snapshot took through a link is let go once it is known to be one', { skip: process.platform !== 'win32' && 'Git keeps links as links outside Windows' }, async () => {
  const snaps = new Snapshots();
  const ws = workspace('linked-later');
  const outside = elsewhere('outside-2');
  write(ws, 'a.txt', 'inside\n');
  write(ws, 'portal/real.txt', 'a real folder at first');
  const t1 = await snaps.take(ws);
  assert.deepEqual(treeFiles(ws, t1!), ['a.txt', 'portal/real.txt']);
  fs.rmSync(path.join(ws.path, 'portal'), { recursive: true });
  const undo = link(outside, path.join(ws.path, 'portal'));
  try {
    const t2 = await snaps.take(ws);
    assert.deepEqual(treeFiles(ws, t2!), ['a.txt']);
  } finally {
    undo();
  }
});

test('restoring never goes through a link', async () => {
  const snaps = new Snapshots();
  const ws = workspace('via-link');
  const outside = elsewhere('outside-3');
  write(ws, 'dir/inside.txt', 'v1');
  const t1 = await snaps.take(ws);
  // The folder is a link to somewhere else by the time it is put back.
  fs.rmSync(path.join(ws.path, 'dir'), { recursive: true });
  const undo = link(outside, path.join(ws.path, 'dir'));
  try {
    assert.deepEqual(await snaps.plan(ws, t1!, ['dir/inside.txt']), []);
    assert.deepEqual(await snaps.restore(ws, t1!, ['dir/inside.txt']), { restored: [], removed: [], failed: [] });
    assert.deepEqual(fs.readdirSync(outside), ['private.txt']);
  } finally {
    undo();
  }
});

test('files over the size limit are left out, new ones and grown ones', async () => {
  const snaps = new Snapshots({ maxFileBytes: 1000 });
  const ws = workspace('big-files');
  write(ws, 'small.txt', 'small\n');
  write(ws, 'huge.bin', 'x'.repeat(5000));
  write(ws, 'grows.log', 'a');
  const t1 = await snaps.take(ws);
  assert.deepEqual(treeFiles(ws, t1!), ['grows.log', 'small.txt']);
  write(ws, 'grows.log', 'b'.repeat(5000));
  write(ws, 'small.txt', 'small, edited\n');
  const t2 = await snaps.take(ws);
  assert.deepEqual(await snaps.changed(ws, t1!, t2!), ['small.txt'], 'the file that grew keeps its last small version');
  write(ws, 'grows.log', 'c');
  const t3 = await snaps.take(ws);
  assert.deepEqual(await snaps.changed(ws, t2!, t3!), ['grows.log'], 'and is snapshotted again once it is small');
});

test('rewind never deletes files hidden by earlier ignore rules or the size limit', async () => {
  const snaps = new Snapshots({ maxFileBytes: 100 });
  const ws = workspace('rewind-omitted');
  write(ws, '.gitignore', '.env*\nprivate/\n');
  write(ws, '.env.example', 'already here');
  write(ws, 'private/nested/data', 'also here');
  write(ws, 'log', 'x'.repeat(200));
  const before = await snaps.take(ws);
  assert.ok(before);
  write(ws, '.gitignore', '.env*\n!.env.example\n');
  write(ws, 'log', 'shorter');
  write(ws, 'new', 'really created during the turn');
  const after = await snaps.take(ws, { after: true });
  const changed = await snaps.changed(ws, before, after!);
  assert.deepEqual(changed.sort(), ['.env.example', '.gitignore', 'log', 'new', 'private/nested/data']);
  const later = new Snapshots(); // protection survives a restart
  assert.deepEqual(await later.plan(ws, before, changed), [{ path: '.gitignore', action: 'restore' }, { path: 'new', action: 'delete' }]);
  assert.deepEqual(await later.restore(ws, before, changed), { restored: ['.gitignore'], removed: ['new'], failed: [] });
  assert.equal(read(ws, 'log'), 'shorter');
  assert.equal(read(ws, '.env.example'), 'already here');
  assert.equal(read(ws, 'private/nested/data'), 'also here');
});

test('same Git tree, different turns: neither a stale small blob nor a missing manifest authorizes data loss', async () => {
  const snaps = new Snapshots({ maxFileBytes: 100 });
  const ws = workspace('rewind-same-tree');
  write(ws, 'log', 'small');
  const tree = await snaps.take(ws, { turnId: 'first' });
  assert.ok(tree);
  write(ws, 'log', 'x'.repeat(200));
  write(ws, 'other', 'y'.repeat(200));
  assert.equal(await snaps.take(ws, { turnId: 'second' }), tree);
  write(ws, 'log', 'new log');
  write(ws, 'other', 'new other');
  const paths = ['log', 'other'];
  assert.deepEqual(await snaps.plan(ws, tree, paths, { turnId: 'first' }), [{ path: 'log', action: 'restore' }, { path: 'other', action: 'delete' }]);
  assert.deepEqual(await snaps.restore(ws, tree, paths, { turnId: 'second' }), { restored: [], removed: [], failed: [] });
  assert.deepEqual(await snaps.plan(ws, tree, ['other'], { turnId: 'legacy' }), []);
  assert.equal(read(ws, 'log'), 'new log');
  assert.equal(read(ws, 'other'), 'new other');
});

test('rewind cannot replace a directory or another file matched by a pathspec', async () => {
  const snaps = new Snapshots();
  const ws = workspace('rewind-type-change');
  write(ws, 'old', 'was a file');
  write(ws, '[ab]', 'one');
  write(ws, 'a', 'two');
  const tree = await snaps.take(ws);
  fs.unlinkSync(path.join(ws.path, 'old'));
  write(ws, 'old/keep', 'not part of the rewind');
  write(ws, '[ab]', 'changed');
  write(ws, 'a', 'must survive');
  const out = await snaps.restore(ws, tree!, ['old', '[ab]']);
  assert.deepEqual(out, { restored: ['[ab]'], removed: [], failed: [] });
  assert.equal(read(ws, 'old/keep'), 'not part of the rewind');
  assert.equal(read(ws, 'a'), 'must survive');
  assert.equal(read(ws, '[ab]'), 'one');
});

test('a transient missing cwd does not disable snapshots here or in other workspaces', async () => {
  const snaps = new Snapshots();
  const ws = workspace('temporarily-gone');
  fs.rmdirSync(ws.path);
  assert.equal(await snaps.take(ws), undefined);
  assert.ok(await snaps.take(workspace('other-available')));
  write(ws, 'file', 'back');
  assert.ok(await snaps.take(ws));
  fs.unlinkSync(path.join(ws.path, 'file'));
  fs.rmdirSync(ws.path);
  assert.equal(await snaps.take(ws), undefined);
  assert.equal(snaps.reason(ws), undefined);
  write(ws, 'file', 'back again');
  assert.ok(await snaps.take(ws));
});

test('a snapshot repository that outgrew its limit starts over', async () => {
  const ws = workspace('outgrown');
  // Incompressible, so that the repository is a few dozen KB (Git reports its size in whole KiB).
  write(ws, 'a.txt', randomBytes(30_000).toString('hex'));
  const t1 = await new Snapshots().take(ws);
  write(ws, 'a.txt', randomBytes(30_000).toString('hex'));
  const t2 = await new Snapshots().take(ws);
  assert.notEqual(t1, t2);
  // A later run finds the repository over a (tiny) limit: only what is on disk now is in the new one.
  const later = new Snapshots({ maxRepoBytes: 1024 });
  assert.equal(await later.take(ws), t2, 'the same content makes the same tree');
  await assert.rejects(() => later.plan(ws, t1!, ['a.txt']), /not among the snapshots/);
  assert.deepEqual(await later.plan(ws, t2!, ['a.txt']), [{ path: 'a.txt', action: 'restore' }]);
});

test('prune removes the repositories of folders that are gone or unused for long', async () => {
  const snaps = new Snapshots();
  const kept = workspace('prune-kept');
  const gone = workspace('prune-gone');
  const idle = workspace('prune-idle');
  for (const ws of [kept, gone, idle]) {
    write(ws, 'a.txt', 'x');
    assert.ok(await snaps.take(ws), snaps.reason(ws));
  }
  const old = new Date(Date.now() - 40 * 86_400_000);
  fs.utimesSync(path.join(dataDir('snapshots', idle.id), 'index'), old, old);
  // A new run: nothing is in use yet.
  const run = new Snapshots();
  const known = new Set([...store.workspaces.keys()].filter((id) => id !== gone.id));
  assert.deepEqual((await run.prune(known)).sort(), [gone.id, idle.id].sort());
  assert.equal(fs.existsSync(dataDir('snapshots', kept.id)), true);
  assert.equal(fs.existsSync(dataDir('snapshots', gone.id)), false);
  // No workspaces at all means they were not loaded, not that every folder is gone.
  assert.deepEqual(await run.prune(new Set()), []);
  assert.equal(fs.existsSync(dataDir('snapshots', kept.id)), true);
});
