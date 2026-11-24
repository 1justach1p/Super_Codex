import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, ToolItem } from '../shared/types.ts';
import { handoffText, historyFromItems, withHandoff } from '../server/engines/handoff.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { listModels } from '../server/engines/native/protocols/index.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome, threadDir } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { startMock } from './mock-provider.ts';
import type { Mock } from './mock-provider.ts';

// Carrying a conversation across engines: transcript items → model history / text preamble.

let n = 0;
const base = (turnId: string) => ({ id: `it_${++n}`, threadId: 'th_x', turnId, ts: 1_700_000_000_000 + n * 1000 });
const user = (turnId: string, text: string): Item => ({ ...base(turnId), type: 'user', text });
const say = (turnId: string, text: string, phase?: 'commentary' | 'final'): Item => ({ ...base(turnId), type: 'assistant', text, phase });
const tool = (turnId: string, extra: Partial<ToolItem>): Item => ({ ...base(turnId), type: 'tool', kind: 'shell', name: 'Bash', title: 'echo hi', status: 'completed', ...extra });
const end = (turnId: string): Item => ({ ...base(turnId), type: 'turn_end', status: 'completed', durationMs: 1200 });

function transcript(): Item[] {
  return [
    user('t1', 'List the files, then fix the bug in app.ts'),
    { ...base('t1'), type: 'reasoning', text: 'thinking privately' },
    say('t1', 'I will look around first.', 'commentary'),
    tool('t1', { name: 'Bash', title: 'ls', input: { command: 'ls' }, output: 'app.ts\nREADME.md', exitCode: 0 }),
    tool('t1', { kind: 'patch', name: 'apply_patch', title: 'app.ts', input: '*** Begin Patch\n*** Update File: app.ts\n@@\n-old\n+new\n*** End Patch', output: 'Done', diffs: [{ path: 'app.ts', kind: 'update', diff: '-old\n+new', added: 1, removed: 1 }] }),
    say('t1', 'Fixed the bug in app.ts.', 'final'),
    end('t1'),
    user('t2', 'Now run the tests'),
    tool('t2', { name: 'Bash', title: 'npm test', input: { command: 'npm test' }, status: 'failed', output: '1 failing', exitCode: 1 }),
    tool('t2', { name: 'Bash', title: 'rm -rf build', input: { command: 'rm -rf build' }, status: 'declined' }),
    say('t2', 'One test still fails.', 'final'),
    end('t2'),
  ];
}

test('historyFromItems: structure, pairing and what is left out', () => {
  const h = historyFromItems(transcript());
  assert.deepEqual(
    h.map((m) => m.role),
    ['user', 'assistant', 'tool', 'tool', 'assistant', 'user', 'assistant', 'tool', 'tool', 'assistant'],
  );
  // Every tool call has exactly one result, right after its assistant message.
  const calls = h.flatMap((m) => (m.role === 'assistant' ? m.parts.filter((p) => p.t === 'tool_call').map((p) => (p as { id: string }).id) : []));
  const results = h.flatMap((m) => (m.role === 'tool' ? [m.callId] : []));
  assert.deepEqual(calls, results);
  assert.equal(new Set(calls).size, calls.length);
  // Reasoning never enters the model history.
  assert.ok(!JSON.stringify(h).includes('thinking privately'));
  // Free-form tool input is kept as such.
  const a1 = h[1];
  assert.ok(a1.role === 'assistant');
  const patch = a1.parts.find((p) => p.t === 'tool_call' && p.name === 'apply_patch');
  assert.ok(patch && patch.t === 'tool_call' && patch.custom && patch.input?.startsWith('*** Begin Patch'));
  const ls = a1.parts.find((p) => p.t === 'tool_call' && p.name === 'Bash');
  assert.ok(ls && ls.t === 'tool_call' && ls.args.command === 'ls');
  // Failures and refusals are visible to the model.
  const failed = h[7];
  assert.ok(failed.role === 'tool' && failed.isError && /1 failing/.test(failed.output) && /Exit code: 1/.test(failed.output));
  const declined = h[8];
  assert.ok(declined.role === 'tool' && declined.isError && /declined/.test(declined.output));
});

test('historyFromItems: caps tool output, drops a leading non-user message, honours compaction', () => {
  const big = historyFromItems([user('a', 'go'), tool('a', { output: 'x'.repeat(50_000) }), end('a')], { toolOutputCap: 1000 });
  const res = big.find((m) => m.role === 'tool');
  assert.ok(res && res.role === 'tool' && res.output.length < 1400);

  const headless = historyFromItems([say('a', 'orphan answer'), end('a'), user('b', 'hello'), say('b', 'hi'), end('b')]);
  assert.equal(headless[0].role, 'user');

  const compacted = historyFromItems([user('a', 'old question'), say('a', 'old answer'), end('a'), { ...base('b'), type: 'compaction', summary: 'They fixed app.ts.' }, user('c', 'next'), say('c', 'ok'), end('c')]);
  const text = JSON.stringify(compacted);
  assert.ok(text.includes('They fixed app.ts.') && !text.includes('old question'));
  assert.deepEqual(compacted.map((m) => m.role), ['user', 'user', 'assistant']);
  assert.deepEqual(historyFromItems([]), []);
});

test('handoffText: readable record, newest kept when the budget is tight', () => {
  const full = handoffText(transcript());
  assert.ok(full);
  assert.match(full, /^<earlier_conversation>/);
  assert.match(full, /<\/earlier_conversation>$/);
  for (const needle of ['[User]\nList the files', '[Assistant]\nFixed the bug in app.ts.', '[Tool: Bash] ls', 'changed: update app.ts (+1 -1)', 'The user declined this action.', '1 failing']) assert.ok(full.includes(needle), needle);
  assert.ok(!full.includes('thinking privately'));

  const tight = handoffText(transcript(), { maxChars: 120 });
  assert.ok(tight && tight.includes('One test still fails.') && !tight.includes('List the files'));
  assert.match(tight, /older entries were left out/);

  assert.equal(handoffText([]), undefined);
  assert.equal(handoffText([{ ...base('z'), type: 'notice', level: 'info', text: 'nothing to carry' }]), undefined);
  assert.equal(withHandoff(undefined, 'hi'), 'hi');
  assert.equal(withHandoff('<x/>', 'hi'), '<x/>\n\nhi');
});

// ───────────── the built-in engine catches up from the transcript ─────────────

let mock: Mock;
let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-handoff-'));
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

async function waitIdle(threadId: string): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > 30_000) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function newThread(): string {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const provider = registry.create({ name: 'mock-chat', type: 'openai-chat', baseUrl: `${mock.url}/v1`, apiKey: 'test-key', proxy: 'direct', models: [{ id: 'deepseek-v4-pro' }] });
  const ws = store.createWorkspace(dir);
  const { session, thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'deepseek-v4-pro' }, permissionMode: 'full', title: 'carried over' });
  assert.ok(session.titleLocked);
  return thread.id;
}

/** Items as another engine (or an import) would have left them. */
function foreign(threadId: string, turnId: string, marker: string): Item[] {
  return [
    { id: `f_${turnId}_1`, threadId, turnId, ts: Date.now(), type: 'user', text: `question ${marker}` },
    { id: `f_${turnId}_2`, threadId, turnId, ts: Date.now(), type: 'tool', kind: 'shell', name: 'Bash', title: 'echo', status: 'completed', input: { command: `echo ${marker}` }, output: `output ${marker}` },
    { id: `f_${turnId}_3`, threadId, turnId, ts: Date.now(), type: 'assistant', text: `answer ${marker}`, phase: 'final' },
    { id: `f_${turnId}_4`, threadId, turnId, ts: Date.now(), type: 'turn_end', status: 'completed', durationMs: 5 },
  ];
}

async function send(threadId: string, text: string): Promise<string> {
  const from = mock.requests.length;
  await runtime.sendMessage(threadId, { text });
  await waitIdle(threadId);
  const items = await store.getItems(threadId);
  const last = [...items].reverse().find((i) => i.type === 'turn_end');
  assert.ok(last?.type === 'turn_end' && last.status === 'completed', JSON.stringify(last));
  const reqs = mock.requests.slice(from).filter((q) => q.path.endsWith('/chat/completions'));
  assert.ok(reqs.length >= 1);
  return JSON.stringify(reqs[reqs.length - 1].body);
}

const count = (hay: string, needle: string) => hay.split(needle).length - 1;

interface ChatMsg {
  role: string;
  content?: unknown;
  tool_calls?: unknown[];
  tool_call_id?: string;
}
const messages = (body: string): ChatMsg[] => (JSON.parse(body) as { messages: ChatMsg[] }).messages;
/** Messages of one role mentioning `needle` (the mock echoes user text in its replies, so roles matter). */
const said = (body: string, role: string, needle: string) => messages(body).filter((m) => m.role === role && JSON.stringify(m.content ?? '').includes(needle)).length;
const indexOf = (body: string, role: string, needle: string) => messages(body).findIndex((m) => m.role === role && JSON.stringify(m.content ?? '').includes(needle));

test('a transcript without model history is rebuilt before the first built-in turn, once', async () => {
  const threadId = newThread();
  await store.replaceItems(threadId, foreign(threadId, 'tu_old', 'ALPHA'));
  store.updateThread(threadId, { stats: { ...store.threads.get(threadId)!.stats, turns: 1 } });

  const first = await send(threadId, '[plain] continue please');
  assert.equal(said(first, 'user', 'question ALPHA'), 1);
  assert.equal(said(first, 'tool', 'output ALPHA'), 1);
  assert.equal(said(first, 'assistant', 'answer ALPHA'), 1);
  // Real structure, not a text dump: the tool call and its result are separate messages.
  const msgs = messages(first);
  assert.ok(msgs.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length === 1));
  assert.ok(msgs.some((m) => m.role === 'tool' && typeof m.tool_call_id === 'string'));
  assert.deepEqual(msgs.map((m) => m.role), ['system', 'user', 'assistant', 'tool', 'assistant', 'user']);

  const second = await send(threadId, '[plain] and again');
  assert.equal(said(second, 'user', 'question ALPHA'), 1, 'seeded turns must not be added twice');
  assert.equal(said(second, 'user', 'continue please'), 1);
  assert.equal(count(second, 'output ALPHA'), 1);
});

test('a history that arrived complete (import) is trusted as is', async () => {
  const threadId = newThread();
  await store.replaceItems(threadId, foreign(threadId, 'tu_old', 'BETA'));
  fs.mkdirSync(threadDir(threadId), { recursive: true });
  const reset = [
    { role: 'user', parts: [{ t: 'text', text: 'imported question GAMMA' }] },
    { role: 'assistant', parts: [{ t: 'text', text: 'imported answer GAMMA' }], origin: { protocol: 'anthropic', providerId: 'import:claude-code', model: 'claude-x' } },
  ];
  fs.writeFileSync(path.join(threadDir(threadId), 'history.jsonl'), JSON.stringify({ reset }) + '\n');

  const body = await send(threadId, '[plain] go on');
  assert.equal(said(body, 'user', 'imported question GAMMA'), 1);
  assert.equal(count(body, 'question BETA'), 0, 'items must not be folded in on top of a complete history');
});

test('turns run by another engine in between are folded in exactly once', async () => {
  const threadId = newThread();
  await send(threadId, '[plain] first native turn');
  // Another engine runs a turn: it leaves items but no built-in history.
  for (const it of foreign(threadId, 'tu_cli', 'DELTA')) await store.putItem(it);

  const body = await send(threadId, '[plain] back on the API model');
  assert.equal(said(body, 'user', 'first native turn'), 1);
  assert.equal(said(body, 'user', 'question DELTA'), 1);
  assert.equal(said(body, 'assistant', 'answer DELTA'), 1);
  const again = await send(threadId, '[plain] once more');
  assert.equal(said(again, 'user', 'question DELTA'), 1);
  // Order: native turn, foreign turn, then the new messages.
  assert.ok(indexOf(again, 'user', 'first native turn') < indexOf(again, 'user', 'question DELTA'));
  assert.ok(indexOf(again, 'user', 'question DELTA') < indexOf(again, 'user', 'back on the API model'));
});
