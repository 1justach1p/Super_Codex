import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { NativeEngine, pruneToolOutputs } from '../server/engines/native/engine.ts';
import type { HistoryMsg } from '../server/engines/native/protocols/types.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome, threadDir } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Looking after the context window: old tool output is cleared before anything is summarised,
// and a model stuck repeating one call is told so.

const origin = { protocol: 'openai-chat' as const, providerId: 'p', model: 'm' };

/** `n` exchanges: user, assistant calling a tool, the tool's (large) result, assistant text. */
function longHistory(n: number, outputChars: number): HistoryMsg[] {
  const h: HistoryMsg[] = [];
  for (let i = 0; i < n; i++) {
    h.push({ role: 'user', parts: [{ t: 'text', text: `question ${i}` }] });
    h.push({ role: 'assistant', parts: [{ t: 'tool_call', id: `c${i}`, name: 'read', args: { path: `file${i}.txt` } }], origin });
    h.push({ role: 'tool', callId: `c${i}`, name: 'read', output: `START-${i} ${'x'.repeat(outputChars)} END-${i}` });
    h.push({ role: 'assistant', parts: [{ t: 'text', text: `answer ${i}` }], origin });
  }
  return h;
}

test('pruneToolOutputs: clears old large results, keeps recent ones and the calls themselves', () => {
  const h = longHistory(10, 4000);
  const pruned = pruneToolOutputs(h)!;
  assert.ok(pruned);
  assert.equal(pruned.history.length, h.length, 'no message is removed, so per-turn history marks stay valid');
  const tools = pruned.history.filter((m) => m.role === 'tool') as Extract<HistoryMsg, { role: 'tool' }>[];
  // The last 12 messages (three exchanges) are untouched.
  assert.deepEqual(tools.map((t) => t.output.startsWith('[Old tool result cleared')), [true, true, true, true, true, true, true, false, false, false]);
  assert.match(tools[0].output, /^\[Old tool result cleared \(\d+ characters\) to save context\. It began:\nSTART-0 x+\n…\]$/);
  assert.ok(tools[0].output.length < 420);
  assert.ok(tools[9].output.endsWith('END-9'));
  assert.equal(pruned.cleared, 7);
  assert.ok(pruned.savedChars > 7 * 3500);
  // Calls and their pairing are intact.
  assert.deepEqual(pruned.history.filter((m) => m.role === 'assistant').length, 20);
  assert.equal(h[2].role === 'tool' && h[2].output.length > 4000, true, 'the input is not modified');

  // Nothing left to gain the second time, and small histories are left alone (the provider's cache is worth more).
  assert.equal(pruneToolOutputs(pruned.history), undefined);
  assert.equal(pruneToolOutputs(longHistory(10, 300)), undefined);
  assert.equal(pruneToolOutputs(longHistory(3, 50_000)), undefined, 'everything is recent');
});

// ───────────── through the engine ─────────────

interface ChatMsg {
  role: string;
  content?: unknown;
}

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let model: http.Server;
let modelUrl: string;
const requests: { messages: ChatMsg[]; tools: { name: string; required: string[] }[] }[] = [];
let respond: (r: (typeof requests)[number]) => { call?: { tool: RegExp; args: (required: string[]) => Record<string, unknown> }; text?: string } = () => ({ text: 'ok' });

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-ctx-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  model = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: ChatMsg[]; tools?: { function: { name: string; parameters?: { required?: string[] } } }[] };
      const messages = body.messages ?? [];
      const sse = (chunks: unknown[]) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end('data: [DONE]\n\n');
      };
      if (String(messages[0]?.content ?? '').includes('You write titles')) return sse([{ choices: [{ delta: { content: 'Title' }, finish_reason: 'stop' }] }]);
      const r = { messages, tools: (body.tools ?? []).map((t) => ({ name: t.function.name, required: t.function.parameters?.required ?? [] })) };
      requests.push(r);
      const out = respond(r);
      if (out.call) {
        const tool = r.tools.find((t) => out.call!.tool.test(t.name))!;
        return sse([
          { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(out.call.args(tool.required)) } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      }
      sse([{ choices: [{ delta: { content: out.text ?? 'ok' }, finish_reason: 'stop' }] }]);
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;

  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
  // A model with a small window, so the thresholds are easy to reach.
  registry.create({ name: 'scripted', type: 'openai-chat', baseUrl: modelUrl, apiKey: 'k', proxy: 'direct', models: [{ id: 'plain-model-1', contextWindow: 20_000 }] });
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

function newThread(): { threadId: string; dir: string } {
  const provider = registry.list().find((p) => p.name === 'scripted')!;
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const ws = store.createWorkspace(dir);
  return { threadId: runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'plain-model-1' }, permissionMode: 'full', title: 'ctx' }).thread.id, dir };
}

async function turn(threadId: string, text: string): Promise<void> {
  await runtime.sendMessage(threadId, { text });
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > 30_000) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('a full context first loses its old tool output, without a summary', async () => {
  const { threadId } = newThread();
  // About 43,000 characters ≈ 13,500 tokens: two thirds of the 20,000-token window.
  fs.mkdirSync(threadDir(threadId), { recursive: true });
  fs.writeFileSync(path.join(threadDir(threadId), 'history.jsonl'), JSON.stringify({ reset: longHistory(10, 4200) }) + '\n');
  respond = () => ({ text: 'carrying on' });
  const from = requests.length;
  await turn(threadId, 'continue');
  assert.equal(requests.length - from, 1, 'one request: no summarising call was needed');
  const tools = requests[from].messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.equal(tools.length, 10);
  assert.equal(tools.filter((t) => t.startsWith('[Old tool result cleared')).length, 7);
  assert.ok(tools[9].includes('END-9'));
  const items = await store.getItems(threadId);
  assert.ok(!items.some((i) => i.type === 'compaction'));
  // The cleared history is what is kept from now on (so the provider's cache settles again).
  await turn(threadId, 'again');
  const again = requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.equal(again.filter((t) => t.startsWith('[Old tool result cleared')).length, 7);
});

test('the same call made three times in a row earns a reminder', async () => {
  const { threadId, dir } = newThread();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'same content\n');
  // Three identical reads, then a different one, then the answer.
  const steps = ['a.txt', 'a.txt', 'a.txt', './a.txt'];
  respond = () => {
    const file = steps.shift();
    return file ? { call: { tool: /^read/i, args: (required) => ({ [required[0]]: file }) } } : { text: 'giving up' };
  };
  const from = requests.length;
  await turn(threadId, 'read it over and over');
  const final = requests.at(-1)!.messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.equal(final.length, 4);
  assert.ok(!final[0].includes('times in a row') && !final[1].includes('times in a row'));
  assert.match(final[2], /same content[\s\S]*\[The same `read\w*` call with the same arguments has now been made 3 times in a row/);
  assert.ok(!final[3].includes('times in a row'), 'a different call starts the count again');
  assert.ok(requests.length - from >= 5);
});
