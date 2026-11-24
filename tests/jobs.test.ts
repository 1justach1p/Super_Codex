import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, ToolItem } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Background commands report back by themselves: the model is told when one ends, in the
// running turn or in a turn started for the purpose, instead of having to poll.

interface ChatMsg {
  role: string;
  content?: unknown;
}
interface Seen {
  tools: { name: string; props: string[] }[];
  messages: ChatMsg[];
}

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let model: http.Server;
let modelUrl: string;
const seen: Seen[] = [];
/** One entry per model request of the current test: tool calls to make, or text to answer. */
let script: ((r: Seen) => { calls?: { tool: RegExp; args: (props: string[]) => Record<string, unknown> }[]; text?: string })[] = [];

function sse(res: http.ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-jobs-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  model = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: ChatMsg[]; tools?: { function: { name: string; parameters?: { properties?: Record<string, unknown> } } }[] };
      const messages = body.messages ?? [];
      if (String(messages[0]?.content ?? '').includes('You write titles')) return sse(res, [{ choices: [{ delta: { content: 'Title' }, finish_reason: 'stop' }] }]);
      const r: Seen = { tools: (body.tools ?? []).map((t) => ({ name: t.function.name, props: Object.keys(t.function.parameters?.properties ?? {}) })), messages };
      seen.push(r);
      const step = script.shift();
      const out = step ? step(r) : { text: 'ok' };
      if (out.calls?.length) {
        return sse(res, [
          {
            choices: [
              {
                delta: {
                  tool_calls: out.calls.map((c, index) => {
                    const tool = r.tools.find((t) => c.tool.test(t.name))!;
                    return { index, id: `call_${index}_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(c.args(tool.props)) } };
                  }),
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      }
      sse(res, [{ choices: [{ delta: { content: out.text ?? 'ok' }, finish_reason: 'stop' }] }]);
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
  registry.create({ name: 'scripted', type: 'openai-chat', baseUrl: modelUrl, apiKey: 'k', proxy: 'direct', models: [{ id: 'plain-model-1' }] });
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

function newThread(): string {
  const provider = registry.list().find((p) => p.name === 'scripted')!;
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  return runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'plain-model-1' }, permissionMode: 'full', title: 'jobs' }).thread.id;
}

async function idle(threadId: string, timeoutMs = 30_000): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > timeoutMs) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function until<T>(fn: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Arguments for the shell tool whatever this vocabulary calls its parameters. */
const background = (command: string) => (props: string[]) => ({ command, [props.find((p) => /background/i.test(p))!]: true });
const node = (code: string) => `node -e "${code}"`;
const texts = (msgs: ChatMsg[], role: string) => msgs.filter((m) => m.role === role).map((m) => String(m.content));
const turnEnds = (items: Item[]) => items.filter((i) => i.type === 'turn_end');

test('a background command that ends while the thread is idle wakes the agent with the news', async () => {
  const threadId = newThread();
  script = [
    // Long enough to outlast the turn on a loaded machine: one that ends while the turn wraps up
    // wakes the agent straight after it, and the thread is never seen idle in between.
    () => ({ calls: [{ tool: /^(bash|shell)/i, args: background(node("setTimeout(()=>console.log('build finished fine'),1500)")) }] }),
    () => ({ text: 'Started the build in the background.' }),
    // The wake turn: react to the news.
    () => ({ text: 'The build passed.' }),
  ];
  const before = seen.length;
  await runtime.sendMessage(threadId, { text: 'build it in the background' });
  await idle(threadId);
  assert.equal(turnEnds(await store.getItems(threadId)).length, 1);

  const items = await until(async () => {
    const list = await store.getItems(threadId);
    return turnEnds(list).length === 2 ? list : undefined;
  }, 'the wake turn to finish');
  const second = items.slice(items.findIndex((i) => i.type === 'turn_end') + 1);
  assert.deepEqual(second.map((i) => i.type), ['notice', 'assistant', 'turn_end'], 'no user message: nobody typed anything');
  const notice = second[0] as Extract<Item, { type: 'notice' }>;
  assert.equal(notice.code, 'WAKE');
  assert.match(notice.text, /Background command finished \(exit code 0\)/);
  assert.equal((second[1] as { text: string }).text, 'The build passed.');
  // The row of the command shows it completed, with its output.
  const row = items.find((i): i is ToolItem => i.type === 'tool')!;
  assert.equal(row.status, 'completed');
  assert.match(row.output ?? '', /build finished fine/);

  // What the model was told: one user message carrying the command, the exit code and the output.
  const wake = seen.slice(before)[2];
  const news = texts(wake.messages, 'user').at(-1)!;
  assert.match(news, /^\[Background command finished\] `node -e .*` \(job bg_[\w-]+\) exited with code 0 after \d+s\.\nLast output:\nbuild finished fine$/);
  assert.equal(seen.slice(before).length, 3, 'exactly one wake');
});

test('a command that ends during the turn is reported in that turn, without a second one', async () => {
  const threadId = newThread();
  script = [
    // It outlives the first moments a background start waits for (an end within those is in the call's own result).
    () => ({ calls: [{ tool: /^(bash|shell)/i, args: background(node("setTimeout(()=>console.log('quick job done'),700)")) }] }),
    // While the model "works" on something else, the background command ends.
    () => ({ calls: [{ tool: /^(bash|shell)/i, args: (props) => ({ command: node('setTimeout(()=>{},1500)'), ...(props.includes('description') ? { description: 'wait' } : {}) }) }] }),
    (r) => ({ text: texts(r.messages, 'user').some((t) => t.includes('[Background command finished]') && t.includes('quick job done')) ? 'Saw the news in this turn.' : 'No news.' }),
  ];
  await runtime.sendMessage(threadId, { text: 'start a job and keep working' });
  await idle(threadId);
  const items = await store.getItems(threadId);
  assert.equal((items.filter((i) => i.type === 'assistant').at(-1) as { text: string }).text, 'Saw the news in this turn.');
  // Give a stray wake the chance to show up: there must be none.
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(turnEnds(await store.getItems(threadId)).length, 1);
  assert.equal(runtime.isRunning(threadId), false);
});

test('a command the agent stopped itself does not wake anything', async () => {
  const threadId = newThread();
  script = [
    () => ({ calls: [{ tool: /^(bash|shell)/i, args: background(node('setInterval(()=>{},1000)')) }] }),
    (r) => {
      const started = texts(r.messages, 'tool').at(-1) ?? '';
      const id = /bg_[\w-]+/.exec(started)?.[0] ?? '';
      return { calls: [{ tool: /stop|kill/i, args: (props) => ({ [props[0]]: id }) }] };
    },
    () => ({ text: 'Stopped it.' }),
  ];
  await runtime.sendMessage(threadId, { text: 'start then stop' });
  await idle(threadId);
  const items = await store.getItems(threadId);
  const tools = items.filter((i): i is ToolItem => i.type === 'tool');
  assert.equal(tools.length, 2);
  assert.match(tools[1].output ?? '', /Stopped background job/);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(turnEnds(await store.getItems(threadId)).length, 1, 'no wake for a job that was stopped on purpose');
});
