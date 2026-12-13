import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Thread } from '../shared/types.ts';
import type { Engine, TurnContext, TurnOutcome } from '../server/engines/types.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Scheduler } from '../server/scheduler.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { HttpError } from '../server/util.ts';

// A message typed while the agent works goes into its turn (steer, Codex's Enter) or waits for the
// turn to end (queue, Codex's Tab); a queued one can still be sent into the turn later.

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let providerId: string;

/** A stand-in for the built-in engine whose turns the tests end by hand. */
interface Call {
  ctx: TurnContext;
  finish(o?: TurnOutcome): void;
}
const calls: Call[] = [];
const engine: Engine & Required<Pick<Engine, 'stopTool'>> = {
  id: 'native',
  compact(ctx) { return this.runTurn(ctx); },
  stopTool() { return false; },
  runTurn(ctx) {
    return new Promise<TurnOutcome>((resolve) => {
      ctx.signal.addEventListener('abort', () => resolve({ status: 'interrupted' }), { once: true });
      calls.push({ ctx, finish: (o = { status: 'completed' }) => resolve(o) });
    });
  },
};

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 10_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-queue-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(engine);
  providerId = registry.create({ name: 'stand-in', type: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', proxy: 'direct', models: [{ id: 'm1' }] }).id;
});

after(async () => {
  for (const c of calls) c.finish();
  await runtime.shutdown();
  await store.flush();
  await registry.flush();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

function newThread(): Thread {
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  return runtime.createSession(ws.id, { model: { providerId, modelId: 'm1' }, title: 'queue' }).thread;
}

const userTexts = async (threadId: string) => (await store.getItems(threadId)).filter((i) => i.type === 'user').map((i) => (i as { text: string }).text);

test('queue: the message waits for the turn to end, then is the next turn', async () => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'first' });
  const first = await until(() => calls[start], 'the first turn');
  assert.deepEqual(await runtime.sendMessage(th.id, { text: 'later', mode: 'queue' }), { queued: true });
  assert.deepEqual(store.threads.get(th.id)!.queued.map((q) => q.text), ['later']);
  assert.equal(first.ctx.hasSteer(), false, 'the running turn does not get it');
  assert.deepEqual(await userTexts(th.id), ['first'], 'not in the transcript yet');
  first.finish();
  const next = await until(() => calls[start + 1], 'the queued turn');
  assert.equal(next.ctx.input.text, 'later');
  assert.equal(store.threads.get(th.id)!.queued.length, 0);
  next.finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  assert.deepEqual(await userTexts(th.id), ['first', 'later']);
});

test('steer (the default): the message goes into the running turn', async () => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'first' });
  const first = await until(() => calls[start], 'the first turn');
  assert.deepEqual(await runtime.sendMessage(th.id, { text: 'also this', mode: 'steer' }), { queued: false });
  assert.equal(first.ctx.takeSteer()?.text, 'also this');
  const rows = (await store.getItems(th.id)).filter((i) => i.type === 'user') as { text: string; steered?: boolean }[];
  assert.deepEqual(rows.map((r) => [r.text, !!r.steered]), [['first', false], ['also this', true]]);
  assert.equal(store.threads.get(th.id)!.queued.length, 0);
  first.finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  assert.equal(calls.length, start + 1, 'no second turn');
});

test('a queued message can be put into the running turn after all', async () => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'first' });
  const first = await until(() => calls[start], 'the first turn');
  await runtime.sendMessage(th.id, { text: 'one', mode: 'queue' });
  await runtime.sendMessage(th.id, { text: 'two', mode: 'queue' });
  const two = store.threads.get(th.id)!.queued.find((q) => q.text === 'two')!;
  assert.deepEqual(await runtime.sendQueuedNow(th.id, two.id), { queued: false });
  assert.deepEqual(store.threads.get(th.id)!.queued.map((q) => q.text), ['one'], 'the other stays queued');
  assert.equal(first.ctx.takeSteer()?.text, 'two');
  await assert.rejects(runtime.sendQueuedNow(th.id, two.id), (e: unknown) => e instanceof HttpError && e.status === 404);
  first.finish();
  const next = await until(() => calls[start + 1], 'the queued turn');
  assert.equal(next.ctx.input.text, 'one');
  next.finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  assert.deepEqual(await userTexts(th.id), ['first', 'two', 'one']);
});

test('a message left queued (the turn failed) can be sent now', async () => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'first' });
  const first = await until(() => calls[start], 'the first turn');
  await runtime.sendMessage(th.id, { text: 'retry this', mode: 'queue' });
  first.finish({ status: 'failed', error: 'boom' });
  await until(() => !runtime.isRunning(th.id), 'idle');
  const left = store.threads.get(th.id)!.queued;
  assert.deepEqual(left.map((q) => q.text), ['retry this'], 'a broken turn does not send the queue');
  assert.deepEqual(await runtime.sendQueuedNow(th.id, left[0].id), { queued: false });
  const next = await until(() => calls[start + 1], 'the turn it starts');
  assert.equal(next.ctx.input.text, 'retry this');
  next.finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  assert.equal(store.threads.get(th.id)!.queued.length, 0);
});

test('a stop requested while the tool arguments stream is delivered when the tool starts', async (t) => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'run' });
  const turn = await until(() => calls[start], 'turn');
  let ready = false;
  const stopped: string[] = [];
  t.mock.method(engine, 'stopTool', (_threadId: string, itemId: string) => {
    if (ready) stopped.push(itemId);
    return ready;
  });
  const row = await turn.ctx.add({ type: 'tool', kind: 'shell', name: 'shell', title: '', status: 'running' });
  try {
    await runtime.stopItem(th.id, row.id);
    await turn.ctx.update({ ...row, title: 'streaming' });
    ready = true;
    await turn.ctx.update({ ...row, title: 'started' });
    await turn.ctx.update({ ...row, title: 'more output' });
    assert.deepEqual(stopped, [row.id]);
  } finally {
    turn.finish();
    await until(() => !runtime.isRunning(th.id), 'idle');
  }
});

test('a scheduled /goal stays running across queued /compact and continues exactly once', async () => {
  const sch = new Scheduler(runtime);
  sch.start();
  try {
    const start = calls.length;
    const s = sch.create({ workspaceId: newThread().workspaceId, model: { providerId, modelId: 'm1' }, prompt: '/goal finish it', trigger: { type: 'interval', minutes: 1 } });
    await sch.runNow(s.id);
    const first = await until(() => calls[start], 'goal turn');
    const th = first.ctx.thread;
    assert.equal(s.lastStatus, 'running');
    await assert.rejects(sch.runNow(s.id), { status: 409 });
    assert.deepEqual(await runtime.sendMessage(th.id, { text: '/compact' }), { queued: true });
    first.finish();
    const compact = await until(() => calls[start + 1], 'compaction');
    assert.equal(compact.ctx.input.text, '/compact');
    assert.equal(compact.ctx.goal, undefined);
    assert.equal(s.lastStatus, 'running');
    compact.finish();
    const next = await until(() => calls[start + 2], 'goal continuation');
    assert.match(next.ctx.input.text, /Continue working toward the active thread goal/);
    assert.equal(th.goal?.continuations, 1);
    assert.equal(th.goal?.emptyTurns, 1, 'compaction is not an empty goal attempt');
    next.ctx.goal!.update('complete');
    assert.equal(s.lastStatus, 'running', 'the engine has not finished yet');
    next.finish();
    await until(() => !runtime.isRunning(th.id), 'goal completion');
    assert.equal(s.lastStatus, 'completed');
    assert.equal(calls.length, start + 3);
  } finally {
    await sch.stop();
  }
});

for (const status of ['failed', 'interrupted'] as const) {
  test(`${status} compaction pauses the goal; a wake during final bookkeeping cannot restart it`, async () => {
    const th = newThread();
    const start = calls.length;
    await runtime.sendMessage(th.id, { text: '/goal finish it' });
    const first = await until(() => calls[start], 'first turn');
    await runtime.sendMessage(th.id, { text: '/compact' });
    first.finish();
    const compact = await until(() => calls[start + 1], 'compaction');
    let woke = false;
    const off = store.bus.on((ev) => {
      if (ev.t === 'item' && ev.item.type === 'turn_end' && ev.item.turnId === compact.ctx.turnId) {
        woke = true;
        runtime.wake(th.id, 'background job finished');
      }
    });
    try {
      compact.finish({ status, error: status === 'failed' ? 'failed to compact' : undefined });
      await until(() => woke && (!runtime.isRunning(th.id) || calls.length > start + 2), 'the closing turn');
      assert.equal(calls.length, start + 2);
      assert.equal(th.goal?.status, 'paused');
      assert.equal(th.goal?.reason, status === 'failed' ? 'error' : 'interrupted');
      assert.equal(th.status, status === 'failed' ? 'error' : 'idle');
      assert.equal((await store.getItems(th.id)).some((i) => i.type === 'notice' && i.code === 'WAKE'), false);
    } finally {
      off();
    }
  });
}

test('handoff excludes goal edits, /compact, wakes and sending a queued message without losing it', async (t) => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: '/goal original' });
  const first = await until(() => calls[start], 'goal turn');
  await runtime.sendMessage(th.id, { text: 'keep queued', mode: 'queue' });
  first.ctx.goal!.update('complete');
  first.finish({ status: 'interrupted' });
  await until(() => !runtime.isRunning(th.id), 'idle');
  const queued = th.queued[0];
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  t.mock.method(runtime.worktrees, 'create', async () => { await gate; throw new Error('end simulated handoff'); });
  const move = runtime.handOff(th.sessionId, 'worktree');
  try {
    await assert.rejects(runtime.editGoal(th.id, 'modified'), { code: 'HANDOFF_BUSY' });
    await assert.rejects(runtime.compact(th.id), { code: 'HANDOFF_BUSY' });
    await assert.rejects(runtime.sendQueuedNow(th.id, queued.id), { code: 'HANDOFF_BUSY' });
    runtime.wake(th.id, 'background job');
    assert.equal(th.goal?.objective, 'original');
    assert.equal(th.queued[0], queued);
    assert.equal(runtime.isRunning(th.id), false);
    assert.equal(calls.length, start + 1);
  } finally {
    release();
    await assert.rejects(move, /simulated handoff/);
  }
  runtime.removeQueued(th.id, queued.id);
  assert.throws(() => runtime.removeQueued(th.id, queued.id), { status: 409 });
});
