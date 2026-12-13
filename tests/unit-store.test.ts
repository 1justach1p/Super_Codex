import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, test } from 'node:test';
import type { AssistantItem, Item, ServerEvent, Thread, ToolItem, UserItem } from '../shared/types.ts';
import { dataDir, ensureDataDirs, setDataHome, threadDir } from '../server/paths.ts';
import { DEFAULT_SETTINGS, Store, emptyStats } from '../server/store.ts';
import { debounce, readJson, readJsonSync, writeFileAtomicSync } from '../server/util.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-store-'));
let n = 0;
/** Stores opened by the running test; flushed afterwards so no debounced write leaks into the next test's data home. */
let opened: Store[] = [];
afterEach(async () => {
  const list = opened;
  opened = [];
  await Promise.all(list.map((st) => st.flush()));
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

/** Point the data home at a new empty directory and open a store on it. */
function fresh(): Store {
  setDataHome(path.join(root, `home${++n}`));
  ensureDataDirs();
  const s = new Store();
  s.load();
  opened.push(s);
  return s;
}
/** A second store over the same data home, as after a restart. */
function reopen(): Store {
  const s = new Store();
  s.load();
  opened.push(s);
  return s;
}

const T = 'th_a';
let itemSeq = 0;
const user = (text: string, over: Partial<UserItem> = {}): UserItem => ({ id: over.id ?? `it_${++itemSeq}`, threadId: T, turnId: 'tu_1', ts: 1, type: 'user', text, ...over });
const assistant = (text: string, over: Partial<AssistantItem> = {}): AssistantItem => ({ id: over.id ?? `it_${++itemSeq}`, threadId: T, turnId: 'tu_1', ts: 2, type: 'assistant', text, ...over });
const thread = (over: Partial<Thread> = {}): Thread => ({
  id: T,
  sessionId: 'se_a',
  workspaceId: 'ws_a',
  title: 'T',
  createdAt: 1,
  updatedAt: 1,
  status: 'idle',
  model: null,
  effort: null,
  permissionMode: 'auto',
  fast: false,
  planMode: false,
  stats: emptyStats(),
  queued: [],
  ...over,
});
const itemsFile = (id = T) => path.join(threadDir(id), 'items.jsonl');
const rawLines = (id = T) =>
  fs
    .readFileSync(itemsFile(id), 'utf8')
    .split('\n')
    .filter(Boolean);
const events = (s: Store): ServerEvent[] => {
  const out: ServerEvent[] = [];
  s.bus.on((e) => out.push(e));
  return out;
};

// ───────────── items ─────────────

test('items are appended in order and survive a reload', async () => {
  const s = fresh();
  await s.putItem(user('hello', { id: 'u1' }));
  await s.putItem(assistant('hi there', { id: 'a1' }));
  await s.flush();
  const s2 = reopen();
  const items = await s2.getItems(T);
  assert.deepEqual(
    items.map((i) => i.id),
    ['u1', 'a1'],
  );
  assert.equal((items[1] as AssistantItem).text, 'hi there');
  assert.equal((await s2.getItem(T, 'a1'))?.type, 'assistant');
  assert.equal(await s2.getItem(T, 'missing'), undefined);
});

test('last write per item id wins, keeping the first position', async () => {
  const s = fresh();
  await s.putItem(user('first', { id: 'u1' }));
  await s.putItem(assistant('draft', { id: 'a1' }));
  await s.putItem(user('edited', { id: 'u1' }));
  await s.putItem(assistant('final', { id: 'a1' }));
  await s.flush();
  assert.equal(rawLines().length, 4);
  const items = await reopen().getItems(T);
  assert.deepEqual(
    items.map((i) => [i.id, (i as UserItem).text]),
    [
      ['u1', 'edited'],
      ['a1', 'final'],
    ],
  );
});

test('deleteItem writes a tombstone that removes the item on reload', async () => {
  const s = fresh();
  await s.putItem(user('keep', { id: 'u1' }));
  await s.putItem(user('drop', { id: 'u2' }));
  await s.putItem(user('keep too', { id: 'u3' }));
  const ev = events(s);
  await s.deleteItem(T, 'u2');
  assert.ok(ev.some((e) => e.t === 'item_del' && e.itemId === 'u2'));
  assert.deepEqual(
    (await s.getItems(T)).map((i) => i.id),
    ['u1', 'u3'],
  );
  assert.equal(await s.getItem(T, 'u3').then((i) => i?.id), 'u3');
  await s.flush();
  assert.ok(rawLines().some((l) => l.includes('$del')));
  assert.deepEqual(
    (await reopen().getItems(T)).map((i) => i.id),
    ['u1', 'u3'],
  );
  // Deleting an unknown id is a no-op.
  await s.deleteItem(T, 'nope');
});

test('a torn last line after a crash does not swallow the next append', async () => {
  const s = fresh();
  fs.mkdirSync(threadDir(T), { recursive: true });
  const good = [user('one', { id: 'u1' }), assistant('two', { id: 'a1' })].map((i) => JSON.stringify(i)).join('\n');
  fs.writeFileSync(itemsFile(), good + '\n{"id":"a2","threadId":"th_a","type":"assist');
  const items = await s.getItems(T);
  assert.deepEqual(
    items.map((i) => i.id),
    ['u1', 'a1'],
  );
  await s.putItem(user('after', { id: 'u3' }));
  await s.flush();
  assert.deepEqual((await reopen().getItems(T)).map((i) => i.id), ['u1', 'a1', 'u3']);
});

test('a failed automatic compaction does not discard the next append, even after a torn line', async (t) => {
  const s = fresh();
  fs.mkdirSync(threadDir(T));
  fs.writeFileSync(itemsFile(), (JSON.stringify(user('one', { id: 'u1' })) + '\n').repeat(60) + '{');
  const log = t.mock.method(console, 'error', () => {});
  t.mock.method(fsp, 'rename', async () => { throw new Error('compaction failed'); }, { times: 1 });
  await s.putItem(user('two', { id: 'u2' }));
  await s.flush();
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual((await reopen().getItems(T)).map((i) => i.id), ['u1', 'u2']);
});

test('a failed explicit replacement reports the error and leaves the original log usable', async (t) => {
  const s = fresh();
  await s.putItem(user('old', { id: 'o' }));
  await s.flush();
  t.mock.method(console, 'error', () => {});
  t.mock.method(fsp, 'rename', async () => { throw new Error('no space'); }, { times: 1 });
  await assert.rejects(s.replaceItems(T, [user('replacement')]), /no space/);
  assert.deepEqual((await s.getItems(T)).map((i) => i.id), ['o']);
  await s.putItem(user('after', { id: 'a' }));
  await s.flush();
  assert.deepEqual((await reopen().getItems(T)).map((i) => i.id), ['o', 'a']);
});

test('streaming items are broadcast but not persisted until they settle', async () => {
  const s = fresh();
  const ev = events(s);
  await s.putItem(assistant('', { id: 'a1', streaming: true }));
  await s.appendDelta(T, 'a1', 'text', 'Hel');
  await s.appendDelta(T, 'a1', 'text', 'lo');
  await s.appendDelta(T, 'a1', 'text', ''); // empty deltas are ignored
  await s.appendDelta(T, 'unknown', 'text', 'x'); // unknown ids are ignored
  await s.flush();
  assert.ok(!fs.existsSync(itemsFile()), 'nothing written while streaming');
  assert.equal(((await s.getItem(T, 'a1')) as AssistantItem).text, 'Hello');
  assert.deepEqual(
    ev.filter((e) => e.t === 'delta').map((e) => (e.t === 'delta' ? e.text : '')),
    ['Hel', 'lo'],
  );
  assert.equal(ev.filter((e) => e.t === 'item').length, 1);

  const live = (await s.getItem(T, 'a1')) as AssistantItem;
  await s.putItem({ ...live, streaming: false });
  await s.flush();
  assert.equal(rawLines().length, 1);
  const stored = (await reopen().getItems(T))[0] as AssistantItem;
  assert.equal(stored.text, 'Hello');
  assert.equal(stored.streaming, false);
});

test('reasoning items stream the same way; explicit persist/broadcast options are honoured', async () => {
  const s = fresh();
  const ev = events(s);
  await s.putItem({ id: 'r1', threadId: T, turnId: 'tu_1', ts: 1, type: 'reasoning', text: 'x', streaming: true });
  await s.putItem(user('quiet', { id: 'u1' }), { broadcast: false });
  await s.putItem(user('forced', { id: 'u2' }), { persist: false });
  await s.flush();
  assert.deepEqual(
    rawLines().map((l) => JSON.parse(l).id),
    ['u1'],
  );
  assert.deepEqual(
    ev.filter((e) => e.t === 'item').map((e) => (e.t === 'item' ? e.item.id : '')),
    ['r1', 'u2'],
  );
});

test('appendDelta also works on the output field of tool items', async () => {
  const s = fresh();
  const tool: ToolItem = { id: 't1', threadId: T, turnId: 'tu_1', ts: 1, type: 'tool', kind: 'shell', name: 'shell', title: 'ls', status: 'running' };
  await s.putItem(tool);
  await s.appendDelta(T, 't1', 'output', 'a');
  await s.appendDelta(T, 't1', 'output', 'b');
  assert.equal(((await s.getItem(T, 't1')) as ToolItem).output, 'ab');
});

test('replaceItems rewrites the whole transcript', async () => {
  const s = fresh();
  for (let i = 0; i < 5; i++) await s.putItem(user(`old ${i}`, { id: `o${i}` }));
  await s.flush();
  assert.equal(rawLines().length, 5);
  const replacement: Item[] = [user('new 1', { id: 'n1' }), assistant('new 2', { id: 'n2' })];
  await s.replaceItems(T, replacement);
  assert.deepEqual(
    (await s.getItems(T)).map((i) => i.id),
    ['n1', 'n2'],
  );
  assert.deepEqual(
    rawLines().map((l) => JSON.parse(l).id),
    ['n1', 'n2'],
  );
  assert.deepEqual(
    (await reopen().getItems(T)).map((i) => i.id),
    ['n1', 'n2'],
  );
  // Later appends keep working on the replaced log.
  await s.putItem(user('after', { id: 'n3' }));
  await s.flush();
  assert.deepEqual(
    (await reopen().getItems(T)).map((i) => i.id),
    ['n1', 'n2', 'n3'],
  );
  await s.replaceItems(T, []);
  assert.deepEqual(await reopen().getItems(T), []);
});

test('a log with many superseded lines is compacted on first read', async () => {
  const s = fresh();
  void s;
  fs.mkdirSync(threadDir(T), { recursive: true });
  const lines: string[] = [];
  for (let i = 0; i < 80; i++) lines.push(JSON.stringify(assistant(`rev ${i}`, { id: 'a1' })));
  fs.writeFileSync(itemsFile(), lines.join('\n') + '\n');
  const s2 = reopen();
  const items = await s2.getItems(T);
  assert.equal(items.length, 1);
  assert.equal((items[0] as AssistantItem).text, 'rev 79');
  await s2.flush();
  assert.equal(rawLines().length, 1);
});

// ───────────── threads, sessions and crash recovery ─────────────

test('workspaces, sessions and threads persist across a reload and dangling references are dropped', async () => {
  const s = fresh();
  const ws = s.createWorkspace(path.join(root, 'project'));
  s.putSession({ id: 'se_a', workspaceId: ws.id, title: 'S', kind: 'coding', createdAt: 1, updatedAt: 1, threadIds: [T, 'th_ghost'], activeThreadId: 'th_ghost' });
  s.putSession({ id: 'se_orphan', workspaceId: 'ws_missing', title: 'O', kind: 'coding', createdAt: 1, updatedAt: 1, threadIds: [] });
  s.putThread(thread({ workspaceId: ws.id, title: 'Persisted', stats: { ...emptyStats(), turns: 3 } }));
  await s.flush();
  const s2 = reopen();
  assert.equal(s2.workspaces.get(ws.id)?.path, path.resolve(root, 'project'));
  assert.equal(s2.threads.get(T)?.title, 'Persisted');
  assert.equal(s2.threads.get(T)?.stats.turns, 3);
  assert.equal(s2.threads.get(T)?.stats.costUsd, 0, 'missing stat fields are defaulted');
  const se = s2.sessions.get('se_a')!;
  assert.deepEqual(se.threadIds, [T]);
  assert.equal(se.activeThreadId, T);
  assert.ok(!s2.sessions.has('se_orphan'));
});

test('load() turns a thread left running into idle and closes the dangling turn', async () => {
  const s = fresh();
  s.putThread(thread({ status: 'running', runStartedAt: 123 }));
  const running: ToolItem = { id: 't1', threadId: T, turnId: 'tu_9', ts: 3, type: 'tool', kind: 'shell', name: 'shell', title: 'sleep', status: 'running', approval: { id: 'ap', state: 'pending' } as never };
  const pendingTool: ToolItem = { id: 't2', threadId: T, turnId: 'tu_9', ts: 3, type: 'tool', kind: 'shell', name: 'shell', title: 'x', status: 'pending' };
  const doneTool: ToolItem = { id: 't3', threadId: T, turnId: 'tu_9', ts: 3, type: 'tool', kind: 'shell', name: 'shell', title: 'y', status: 'completed' };
  await s.putItem(user('go', { turnId: 'tu_9', id: 'u1' }));
  await s.putItem(assistant('partial', { turnId: 'tu_9', id: 'a1', streaming: true }), { persist: true });
  await s.putItem(running);
  await s.putItem(pendingTool);
  await s.putItem(doneTool);
  await s.flush();
  // The first repair (the assistant's streaming flag) must be on a fresh line.
  fs.appendFileSync(itemsFile(), '{"id":"torn');

  const s2 = reopen();
  const th = s2.threads.get(T)!;
  assert.equal(th.status, 'idle');
  assert.equal(th.runStartedAt, undefined);
  const items = await s2.getItems(T);
  const byId = new Map(items.map((i) => [i.id, i]));
  assert.equal((byId.get('a1') as AssistantItem).streaming, false);
  assert.equal((byId.get('t1') as ToolItem).status, 'cancelled');
  assert.equal((byId.get('t1') as ToolItem).approval?.state, 'expired');
  assert.equal((byId.get('t2') as ToolItem).status, 'cancelled');
  assert.equal((byId.get('t3') as ToolItem).status, 'completed');
  const last = items[items.length - 1];
  assert.equal(last.type, 'turn_end');
  assert.equal(last.type === 'turn_end' && last.status, 'interrupted');
  assert.equal(last.turnId, 'tu_9');

  // The recovered status is written back and a second restart does not append another turn_end.
  await s2.flush();
  const s3 = reopen();
  assert.equal(s3.threads.get(T)?.status, 'idle');
  assert.equal((await s3.getItems(T)).filter((i) => i.type === 'turn_end').length, 1);
});

test('load() leaves a cleanly finished transcript alone and recovers waiting threads too', async () => {
  const s = fresh();
  s.putThread(thread({ status: 'waiting' }));
  await s.putItem(user('hi', { id: 'u1' }));
  await s.putItem({ id: 'e1', threadId: T, turnId: 'tu_1', ts: 5, type: 'turn_end', status: 'completed', durationMs: 5 });
  await s.flush();
  const s2 = reopen();
  assert.equal(s2.threads.get(T)?.status, 'idle');
  const items = await s2.getItems(T);
  assert.equal(items.length, 2, 'no extra turn_end appended after a completed turn');
});

test('load() with a thread that has no transcript yet does not fail', () => {
  const s = fresh();
  s.putThread(thread({ status: 'running' }));
  s.flushSync();
  const s2 = reopen();
  assert.equal(s2.threads.get(T)?.status, 'idle');
  assert.ok(!fs.existsSync(itemsFile()));
});

test('deleteThread and deleteSession remove files and unlink the session', async () => {
  const s = fresh();
  const ws = s.createWorkspace(path.join(root, 'p2'));
  s.putSession({ id: 'se_a', workspaceId: ws.id, title: 'S', kind: 'coding', createdAt: 1, updatedAt: 1, threadIds: [T, 'th_b'], activeThreadId: T });
  s.putThread(thread({ workspaceId: ws.id }));
  s.putThread(thread({ id: 'th_b', workspaceId: ws.id }));
  await s.putItem(user('x', { id: 'u1' }));
  await s.flush();
  assert.ok(fs.existsSync(threadDir(T)));
  await s.deleteThread(T);
  assert.ok(!fs.existsSync(threadDir(T)));
  assert.deepEqual(s.sessions.get('se_a')?.threadIds, ['th_b']);
  assert.equal(s.sessions.get('se_a')?.activeThreadId, 'th_b');
  await s.deleteWorkspace(ws.id);
  assert.equal(s.sessions.size, 0);
  assert.equal(s.threads.size, 0);
  assert.equal(s.workspaces.size, 0);
});

// ───────────── persistence failures ─────────────

test('an unreadable state.json stops load; even the exit flush cannot overwrite it', async (t) => {
  const initial = fresh();
  const file = dataDir('state.json');
  const original = JSON.stringify({ workspaces: [{ id: 'keep' }] });
  fs.writeFileSync(file, original);
  const locked = Object.assign(new Error('locked'), { code: 'EBUSY' });
  const read = fs.readFileSync;
  const block = t.mock.method(fs, 'readFileSync', (p: string, encoding: BufferEncoding) => {
    if (p === file) throw locked;
    return read(p, encoding);
  });
  const s = new Store();
  assert.throws(() => s.load(), { code: 'EBUSY' });
  block.mock.restore();
  await s.flush();
  s.flushSync();
  assert.equal(read(file, 'utf8'), original);
  t.mock.method(fsp, 'readFile', async () => { throw locked; }, { times: 2 });
  await assert.rejects(readJson(file, {}), { code: 'EBUSY' });
  await assert.rejects(initial.readThreadFile(T, 'snapshots.json', {}), { code: 'EBUSY' });
  assert.equal(await readJson(dataDir('not-there.json'), 7), 7);
});

test('an unreadable thread index does not silently detach a session from all its threads', async (t) => {
  const s = fresh();
  const ws = s.createWorkspace(root);
  s.putThread(thread({ workspaceId: ws.id }));
  s.putSession({ id: 'se_a', workspaceId: ws.id, title: 'S', kind: 'coding', createdAt: 1, updatedAt: 1, threadIds: [T] });
  await s.flush();
  t.mock.method(fs, 'readdirSync', () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); }, { times: 1 });
  const interrupted = new Store();
  assert.throws(() => interrupted.load(), { code: 'EPERM' });
  interrupted.flushSync();
  assert.deepEqual(reopen().sessions.get('se_a')?.threadIds, [T]);
});

test('failed JSON backup or atomic rename leaves the original file intact', (t) => {
  fresh();
  const file = dataDir('state.json');
  fs.writeFileSync(file, '{torn');
  t.mock.method(fs, 'renameSync', () => { throw Object.assign(new Error('busy'), { code: 'EPERM' }); });
  assert.throws(() => readJsonSync(file, {}), { code: 'EPERM' });
  assert.throws(() => writeFileAtomicSync(file, '{}'), { code: 'EPERM' });
  assert.equal(fs.readFileSync(file, 'utf8'), '{torn');
});

test('debounced flushes queue behind one another while the first write is still running', async () => {
  let release!: () => void;
  const first = new Promise<void>((done) => { release = done; });
  let active = 0, peak = 0, calls = 0;
  const save = debounce(async () => {
    peak = Math.max(peak, ++active);
    if (++calls === 1) await first;
    else await Promise.resolve();
    active--;
  }, 1000);
  save();
  const a = save.flush();
  await Promise.resolve();
  save();
  const b = save.flush();
  save();
  const c = save.flush();
  release();
  await Promise.all([a, b, c]);
  assert.equal(calls, 3);
  assert.equal(peak, 1);
});

test('a failed thread metadata write is retried without another edit', async (t) => {
  const s = fresh();
  const log = t.mock.method(console, 'error', () => {});
  t.mock.method(fsp, 'rename', async () => { throw new Error('temporary failure'); }, { times: 1 });
  s.putThread(thread({ title: 'retry' }));
  await s.flush();
  assert.equal(log.mock.callCount(), 1);
  await s.flush(); // force the scheduled retry now
  assert.equal(reopen().threads.get(T)?.title, 'retry');
});

test('a failed workspace checkpoint rejects and the next save still runs', async (t) => {
  const s = fresh();
  const ws = s.createWorkspace(root);
  t.mock.method(fsp, 'rename', async () => { throw new Error('cannot checkpoint'); }, { times: 1 });
  await assert.rejects(s.checkpointWorkspace(ws), /cannot checkpoint/);
  await s.checkpointWorkspace(ws);
  assert.equal(reopen().workspaces.get(ws.id)?.path, root);
});

// ───────────── settings ─────────────

test('defaults are used when no settings file exists', () => {
  const s = fresh();
  assert.deepEqual(s.settings, DEFAULT_SETTINGS);
  assert.notEqual(s.settings, DEFAULT_SETTINGS, 'settings are a copy, not the shared default object');
});

test('obsolete desktop preferences are ignored when loading or patching settings', () => {
  fresh();
  const legacy = { desktop: { closeToTray: true }, fontSize: 18 };
  fs.writeFileSync(dataDir('settings.json'), JSON.stringify(legacy));
  const s = reopen();
  assert.equal('desktop' in s.settings, false);
  assert.equal(s.settings.fontSize, 18);
  assert.equal('desktop' in s.updateSettings(legacy), false);
});

test('global proxy: broadcasts are masked, an unchanged mask round-trips and an edited one is rejected atomically', async () => {
  const s = fresh();
  const ev = events(s);
  const url = 'http://user:pa%40ss$$@proxy.test:3128';
  const updated = s.updateSettings({ proxy: { mode: 'custom', url } });
  const masked = s.publicSettings().proxy.url!;
  assert.equal(masked, 'http://user:••••••@proxy.test:3128');
  assert.equal(updated.proxy.url, masked);
  assert.equal(ev[0].t === 'settings' && ev[0].settings.proxy.url, masked);
  s.updateSettings({ proxy: { mode: 'none', url: masked } });
  s.updateSettings({ proxy: { mode: 'custom' } });
  assert.equal(s.settings.proxy.url, url);
  for (const edit of [masked.replace('3128', '3129'), masked.replace('user', 'other'), masked.replace('••••••', '••••••new'), new URL(masked).href]) {
    assert.throws(() => s.updateSettings({ theme: 'light', proxy: { mode: 'custom', url: edit } }), { status: 400, code: 'PROXY_PASSWORD_REQUIRED' });
  }
  assert.equal(s.settings.theme, 'dark');
  assert.equal(ev.length, 3);
  assert.ok(!JSON.stringify(ev).includes('pa%40ss'));
  await s.flush();
  assert.equal(reopen().settings.proxy.url, url);
  s.updateSettings({ proxy: { mode: 'custom', url: '' } });
  assert.equal(s.settings.proxy.url, '');
});

test('updateSettings merges nested objects, replaces scalars and arrays, ignores unknown keys and undefined', async () => {
  const s = fresh();
  const ev = events(s);
  s.updateSettings({ proxy: { mode: 'none' } });
  assert.equal(s.settings.proxy.mode, 'none');
  s.updateSettings({ lan: { port: 9999 } as never });
  assert.deepEqual(s.settings.lan, { enabled: true, port: 9999 });
  s.updateSettings({ usage: { weeklyBudgetUsd: 5 } as never, theme: 'light' });
  assert.deepEqual(s.settings.usage, { weeklyBudgetUsd: 5, weeklyBudgetTokens: 0 });
  assert.equal(s.settings.theme, 'light');
  s.updateSettings({ bogus: 1, fontSize: undefined } as never);
  assert.ok(!('bogus' in s.settings));
  assert.equal(s.settings.fontSize, DEFAULT_SETTINGS.fontSize);
  assert.ok(ev.filter((e) => e.t === 'settings').length >= 4);
  // The default object itself is never mutated.
  assert.equal(DEFAULT_SETTINGS.lan.port, 4680);
  assert.equal(DEFAULT_SETTINGS.proxy.mode, 'env');
  assert.equal(DEFAULT_SETTINGS.theme, 'dark');
});

test('model references in settings are replaced, not merged', () => {
  const s = fresh();
  s.updateSettings({ defaultModel: { providerId: 'p1', modelId: 'm1' } });
  s.updateSettings({ defaultModel: { providerId: 'p2', modelId: 'm2' } });
  assert.deepEqual(s.settings.defaultModel, { providerId: 'p2', modelId: 'm2' });
  s.updateSettings({ defaultModel: null });
  assert.equal(s.settings.defaultModel, null);
  s.updateSettings({ utilityModel: { providerId: 'p', modelId: 'm' } });
  assert.deepEqual(s.settings.utilityModel, { providerId: 'p', modelId: 'm' });
});

test('settings persist and merge over new defaults on reload', async () => {
  const s = fresh();
  s.updateSettings({ proxy: { mode: 'none' }, theme: 'light', lan: { port: 1234 } as never });
  await s.flush();
  const onDisk = JSON.parse(fs.readFileSync(dataDir('settings.json'), 'utf8'));
  assert.equal(onDisk.theme, 'light');
  const s2 = reopen();
  assert.equal(s2.settings.theme, 'light');
  assert.equal(s2.settings.proxy.mode, 'none');
  assert.deepEqual(s2.settings.lan, { enabled: true, port: 1234 });
  assert.equal(s2.settings.fontSize, DEFAULT_SETTINGS.fontSize);
  // A hand-edited file with a BOM and a partial nested object is accepted.
  fs.writeFileSync(dataDir('settings.json'), '﻿' + JSON.stringify({ lan: { enabled: false }, unknownKey: 1 }));
  const s3 = reopen();
  assert.deepEqual(s3.settings.lan, { enabled: false, port: 4680 });
  assert.ok(!('unknownKey' in s3.settings));
});

test('a corrupt settings file falls back to defaults', () => {
  fresh();
  fs.writeFileSync(dataDir('settings.json'), '{not json');
  assert.deepEqual(reopen().settings, DEFAULT_SETTINGS);
});

// ───────────── workspaces ─────────────

test('createWorkspace de-duplicates by resolved path (platform case rules, ignoring trailing separators)', () => {
  const s = fresh();
  const dir = path.join(root, 'Proj');
  const a = s.createWorkspace(dir);
  const b = s.createWorkspace(dir + path.sep);
  const c = s.createWorkspace(path.join(root, 'proj', '..', 'PROJ'));
  assert.equal(a.id, b.id);
  const folded = process.platform === 'win32' || process.platform === 'darwin';
  assert.equal(a.id === c.id, folded);
  assert.equal(s.workspaces.size, folded ? 1 : 2);
  assert.equal(a.name, 'Proj');
});

test('createWorkspace assigns names, increasing order and cycling colours', () => {
  const s = fresh();
  const a = s.createWorkspace(path.join(root, 'one'));
  const b = s.createWorkspace(path.join(root, 'two'), '  Custom Name ');
  assert.equal(a.order, 0);
  assert.equal(b.order, 1);
  assert.equal(b.name, 'Custom Name');
  assert.notEqual(a.color, b.color);
  assert.equal(a.path, path.resolve(root, 'one'));
  const ev = events(s);
  s.createWorkspace(path.join(root, 'one'));
  assert.equal(ev.length, 0, 'an existing workspace is returned without an event');
  s.createWorkspace(path.join(root, 'three'));
  assert.equal(ev.filter((e) => e.t === 'workspace').length, 1);
});
