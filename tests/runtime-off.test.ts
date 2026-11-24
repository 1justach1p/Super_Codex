import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Engine, TurnContext, TurnOutcome } from '../server/engines/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { startMock } from './mock-provider.ts';
import type { Mock } from './mock-provider.ts';

// A conversation that ran through another vendor's client, once that client is switched off:
// it goes on in the built-in engine and says so; it is never handed to a client that is off.

let mock: Mock;
let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
/** Turns that reached the stand-in for the Codex client. */
let outsideTurns = 0;

const outside: Engine = {
  id: 'codex',
  async runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    outsideTurns++;
    await ctx.add({ type: 'assistant', text: 'answered by the outside client' });
    ctx.setEngineState({ codexThreadId: 'thr_outside_1' });
    return { status: 'completed' };
  },
};

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-off-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  mock = await startMock();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
  runtime.registerEngine(outside);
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

async function waitIdle(threadId: string, timeoutMs = 20_000): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 1500) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > timeoutMs) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('switched off mid-conversation: the next message runs in the built-in engine, with a notice after the user’s words', async () => {
  const codex = registry.create({ type: 'codex', name: 'Codex (ChatGPT)' });
  const api = registry.create({ name: 'mock', type: 'openai-chat', baseUrl: `${mock.url}/v1`, apiKey: 'test-key', proxy: 'direct', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] });
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));

  // The user switched the client on and talked through it.
  store.updateSettings({ externalRuntimes: ['codex'] });
  const { thread } = runtime.createSession(ws.id, { model: { providerId: codex.id, modelId: 'default' }, permissionMode: 'full' });
  await runtime.sendMessage(thread.id, { text: 'first question' });
  await waitIdle(thread.id);
  assert.equal(outsideTurns, 1);
  assert.deepEqual(store.threads.get(thread.id)!.engineState, { codexThreadId: 'thr_outside_1' });

  // Then switched it off.
  store.updateSettings({ externalRuntimes: [] });
  assert.equal(registry.dormant(codex), true);
  const from = mock.requests.length;
  await runtime.sendMessage(thread.id, { text: '[plain] second question' });
  await waitIdle(thread.id);

  assert.equal(outsideTurns, 1, 'the client that is off was not used');
  const th = store.threads.get(thread.id)!;
  assert.deepEqual(th.model, { providerId: api.id, modelId: 'deepseek-flash' });
  assert.equal(th.engineState?.codexThreadId, undefined, 'the client’s own session is not carried into the built-in engine');
  assert.equal(th.status, 'idle');

  const items = await store.getItems(thread.id);
  const turn2 = items.filter((i) => i.turnId === items[items.length - 1].turnId && i.type !== 'reasoning');
  assert.deepEqual(
    turn2.map((i) => i.type),
    ['user', 'notice', 'assistant', 'turn_end'],
  );
  const notice = turn2[1];
  assert.ok(notice.type === 'notice');
  assert.equal(notice.code, 'RUNTIME_OFF_SWITCHED');
  assert.equal(notice.level, 'info');
  assert.match(notice.text, /Codex \(ChatGPT\)/);
  assert.match(notice.text, /DeepSeek Flash/);
  assert.ok(turn2[2].type === 'assistant' && turn2[2].text.includes('second question'));

  // The built-in engine starts from the transcript: what was said through the client is there.
  const body = mock.requests.slice(from).find((q) => q.path.endsWith('/chat/completions') && JSON.stringify(q.body).includes('second question'))!.body;
  const sent = JSON.stringify(body.messages);
  assert.ok(sent.includes('first question'));
  assert.ok(sent.includes('answered by the outside client'));

  // Said once: the conversation now simply belongs to the built-in engine.
  await runtime.sendMessage(thread.id, { text: '[plain] third question' });
  await waitIdle(thread.id);
  const all = await store.getItems(thread.id);
  assert.equal(all.filter((i) => i.type === 'notice' && i.code === 'RUNTIME_OFF_SWITCHED').length, 1);
});

test('nothing the built-in engine can use: the turn fails with a reason the UI explains', async () => {
  for (const p of registry.list()) registry.remove(p.id);
  const codex = registry.create({ type: 'codex' });
  store.updateSettings({ externalRuntimes: ['codex'] });
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  const { thread } = runtime.createSession(ws.id, { model: { providerId: codex.id, modelId: 'default' }, permissionMode: 'full' });
  store.updateSettings({ externalRuntimes: [] });
  const before = outsideTurns;
  await runtime.sendMessage(thread.id, { text: 'anyone there?' });
  await waitIdle(thread.id);
  assert.equal(outsideTurns, before);
  const items = await store.getItems(thread.id);
  const end = items[items.length - 1];
  assert.ok(end.type === 'turn_end');
  assert.equal(end.status, 'failed');
  assert.equal(end.error, 'RUNTIME_OFF');
  assert.ok(items.some((i) => i.type === 'user' && i.text === 'anyone there?'), 'the message is kept');

  // A conversation that never had a model is a different story.
  const { thread: fresh } = runtime.createSession(ws.id, { permissionMode: 'full' });
  await runtime.sendMessage(fresh.id, { text: 'hello' });
  await waitIdle(fresh.id);
  const end2 = (await store.getItems(fresh.id)).pop()!;
  assert.ok(end2.type === 'turn_end' && end2.error === 'NO_MODEL');
});

test('an endpoint set to run through a client runs natively while that client is off, without any notice', async () => {
  for (const p of registry.list()) registry.remove(p.id);
  const relay = registry.create({ name: 'relay', type: 'anthropic', baseUrl: `${mock.url}/anthropic`, apiKey: 'test-key', proxy: 'direct', runner: 'cli', models: [{ id: 'deepseek-flash' }] });
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  const { thread } = runtime.createSession(ws.id, { model: { providerId: relay.id, modelId: 'deepseek-flash' }, permissionMode: 'full', effort: 'off' });
  const from = mock.requests.length;
  await runtime.sendMessage(thread.id, { text: '[plain] through the relay' });
  await waitIdle(thread.id);
  const items = await store.getItems(thread.id);
  assert.ok(items.some((i) => i.type === 'assistant' && i.text.includes('through the relay')));
  assert.ok(!items.some((i) => i.type === 'notice'));
  assert.ok(mock.requests.slice(from).some((q) => q.path === '/anthropic/v1/messages'), 'spoken to directly');
});
