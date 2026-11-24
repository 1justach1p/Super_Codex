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
import { HttpError } from '../server/util.ts';

// The stop button on one running tool call: that call ends, the model hears that the user stopped
// it, and the turn goes on. A row nothing runs any more is only marked stopped.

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
const seen: Seen[] = [];
let script: ((r: Seen) => { call?: { tool: RegExp; args: (props: string[]) => Record<string, unknown> }; text?: string })[] = [];

function sse(res: http.ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-stop-'));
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
      const out = script.shift()?.(r) ?? { text: 'ok' };
      if (out.call) {
        const tool = r.tools.find((t) => out.call!.tool.test(t.name))!;
        return sse(res, [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${seen.length}`, type: 'function', function: { name: tool.name, arguments: JSON.stringify(out.call.args(tool.props)) } }] } }] },
          { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      }
      sse(res, [{ choices: [{ delta: { content: out.text ?? 'ok' }, finish_reason: 'stop' }] }]);
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  const modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;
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
  return runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'plain-model-1' }, permissionMode: 'full', title: 'stop' }).thread.id;
}

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const SLOW = `node -e "setTimeout(()=>{},30000)"`;
const toolRow = async (threadId: string, status?: ToolItem['status']) => (await store.getItems(threadId)).find((i): i is ToolItem => i.type === 'tool' && (!status || i.status === status));
const turnEnds = (items: Item[]) => items.filter((i): i is Extract<Item, { type: 'turn_end' }> => i.type === 'turn_end');

test('a running command stopped on its own: the model hears it and the turn goes on', async () => {
  const threadId = newThread();
  const before = seen.length;
  script = [() => ({ call: { tool: /^(bash|shell)/i, args: () => ({ command: SLOW }) } }), () => ({ text: 'Understood, I left it.' })];
  await runtime.sendMessage(threadId, { text: 'run the slow thing' });
  const row = await until(() => toolRow(threadId, 'running'), 'the command to run');
  const t0 = Date.now();
  assert.deepEqual(await runtime.stopItem(threadId, row.id), { stopped: true });
  const items = await until(async () => {
    const list = await store.getItems(threadId);
    return turnEnds(list).length ? list : undefined;
  }, 'the turn to end');
  assert.ok(Date.now() - t0 < 10_000, 'the command did not run its 30 seconds');
  assert.equal(turnEnds(items)[0].status, 'completed', 'the turn itself was not stopped');
  assert.equal((items.find((i) => i.id === row.id) as ToolItem).status, 'cancelled');
  assert.equal((items.filter((i) => i.type === 'assistant').at(-1) as { text: string }).text, 'Understood, I left it.');
  const told = seen[before + 1].messages.filter((m) => m.role === 'tool').map((m) => String(m.content)).join('\n');
  assert.match(told, /interrupted by the user|stopped this tool call/i);
});

test('a background command stopped from the list ends, without waking the agent', async () => {
  const threadId = newThread();
  const before = seen.length;
  script = [() => ({ call: { tool: /^(bash|shell)/i, args: (props) => ({ command: SLOW, [props.find((p) => /background/i.test(p))!]: true }) } }), () => ({ text: 'Started it.' })];
  await runtime.sendMessage(threadId, { text: 'start it in the background' });
  await until(async () => turnEnds(await store.getItems(threadId)).length === 1, 'the turn to end');
  const row = (await toolRow(threadId))!;
  assert.equal(row.status, 'running');
  assert.equal(row.background, true);
  assert.deepEqual(await runtime.stopItem(threadId, row.id), { stopped: true });
  await until(async () => (await toolRow(threadId))?.status === 'cancelled', 'the job to end');
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(seen.length, before + 2, 'no turn was started to report it');
  assert.equal(runtime.isRunning(threadId), false);
});

test('a row nothing runs any more is marked stopped; one that is over is left alone', async () => {
  const threadId = newThread();
  const ghost = await store.putItem({ id: 'it_ghost_row', threadId, turnId: 'tu_long_gone', ts: Date.now() - 60_000, type: 'tool', kind: 'edit', name: 'Edit', title: 'src/a.ts', status: 'running' });
  assert.deepEqual(await runtime.stopItem(threadId, ghost.id), { stopped: true });
  assert.equal(((await store.getItem(threadId, ghost.id)) as ToolItem).status, 'cancelled');
  assert.deepEqual(await runtime.stopItem(threadId, ghost.id), { stopped: false }, 'over already');
  await assert.rejects(runtime.stopItem(threadId, 'it_nothing'), (e: unknown) => e instanceof HttpError && e.status === 404);
});
