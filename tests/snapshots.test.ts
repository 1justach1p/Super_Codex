import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Workspace } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { listModels } from '../server/engines/native/protocols/index.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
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
