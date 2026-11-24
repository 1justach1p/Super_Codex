import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Closing a tab keeps its conversation (as closing a chat in Codex does): it leaves the tab
// strip, the session shows the tab next to it, and with every tab closed the session stays where
// it was. Only an untouched tab is dropped, and only an empty session goes with its last tab.

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let model: http.Server;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-close-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  model = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
  registry.create({ name: 'scripted', type: 'openai-chat', baseUrl: url, apiKey: 'k', proxy: 'direct', models: [{ id: 'm1' }] });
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

function newSession() {
  const provider = registry.list().find((p) => p.name === 'scripted')!;
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  return runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'm1' }, permissionMode: 'full', title: 'tabs' });
}

async function idle(threadId: string): Promise<void> {
  const t0 = Date.now();
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > 20_000) throw new Error('the turn did not end');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('a closed tab keeps its conversation and the session shows the tab next to it', async () => {
  const { session, thread: a } = newSession();
  await runtime.sendMessage(a.id, { text: 'hello' });
  await idle(a.id);
  const b = runtime.createThread(session.id);
  const c = runtime.createThread(session.id);
  // b is in the middle and in view.
  store.sessions.get(session.id)!.activeThreadId = b.id;

  runtime.updateThread(b.id, { closed: true });
  assert.equal(store.threads.get(b.id)?.closed, true);
  assert.deepEqual(store.sessions.get(session.id)!.threadIds, [a.id, b.id, c.id], 'the tab is kept, only hidden');
  assert.equal(store.sessions.get(session.id)!.activeThreadId, c.id, 'the tab to its right is shown');

  runtime.updateThread(c.id, { closed: true });
  assert.equal(store.sessions.get(session.id)!.activeThreadId, a.id, 'then the one to its left');

  // Every tab closed: the session and the conversations are all still there.
  runtime.updateThread(a.id, { closed: true });
  assert.ok(store.sessions.get(session.id), 'the session stays');
  assert.equal(store.sessions.get(session.id)!.activeThreadId, a.id, 'it remembers the tab it showed last');
  const items = await store.getItems(a.id);
  assert.ok(items.some((i) => i.type === 'user'), 'the history is kept');

  // Opening it again brings the tab back.
  runtime.updateThread(b.id, { closed: false });
  assert.equal(store.threads.get(b.id)?.closed, undefined);
  assert.equal(store.sessions.get(session.id)!.activeThreadId, b.id);
});

test('a message for a closed tab brings it back', async () => {
  const { session, thread } = newSession();
  runtime.updateThread(thread.id, { closed: true });
  await runtime.sendMessage(thread.id, { text: 'from a scheduled task' });
  await idle(thread.id);
  assert.equal(store.threads.get(thread.id)?.closed, undefined);
  assert.equal(store.sessions.get(session.id)!.activeThreadId, thread.id);
});

test('an untouched last tab is dropped with its empty session; a session with closed tabs is not', async () => {
  const empty = newSession();
  await runtime.deleteThread(empty.thread.id);
  assert.equal(store.sessions.get(empty.session.id), undefined, 'nothing was said: nothing is kept');

  const { session, thread } = newSession();
  await runtime.sendMessage(thread.id, { text: 'keep me' });
  await idle(thread.id);
  const fresh = runtime.createThread(session.id);
  runtime.updateThread(thread.id, { closed: true });
  await runtime.deleteThread(fresh.id);
  assert.ok(store.sessions.get(session.id), 'the closed conversation keeps its session');
  assert.deepEqual(store.sessions.get(session.id)!.threadIds, [thread.id]);
});

test('a new session can carry the start page’s choices', () => {
  const provider = registry.list().find((p) => p.name === 'scripted')!;
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'm1' }, permissionMode: 'readonly', effort: null });
  assert.equal(thread.permissionMode, 'readonly');
  assert.deepEqual(thread.model, { providerId: provider.id, modelId: 'm1' });
});
