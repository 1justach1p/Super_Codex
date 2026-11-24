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
import { ensureDataDirs, setDataHome, threadDir } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Sub-agents in the built-in engine: the model delegates a task, a fresh context does the
// work with the same tools, and only the report comes back.

interface ChatMsg {
  role: string;
  content?: unknown;
  tool_calls?: { function: { name: string; arguments: string } }[];
}
interface Seen {
  sub: boolean;
  tools: { name: string; required: string[] }[];
  messages: ChatMsg[];
}

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let model: http.Server;
let modelUrl: string;
const seen: Seen[] = [];
/** What the scripted model does on the main agent's first request. */
let mainCalls: { description: string; prompt: string }[] = [];

function sse(res: http.ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}
const say = (res: http.ServerResponse, text: string) => sse(res, [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 5, total_tokens: 55 } }]);
const call = (res: http.ServerResponse, calls: { name: string; args: unknown }[]) =>
  sse(res, [
    { choices: [{ delta: { tool_calls: calls.map((c, index) => ({ index, id: `call_${index}_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }] },
    { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
  ]);

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-sub-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  model = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: ChatMsg[]; tools?: { function: { name: string; parameters?: { required?: string[] } } }[] };
      const messages = body.messages ?? [];
      const system = String(messages[0]?.content ?? '');
      if (system.includes('You write titles')) return say(res, 'Title');
      const sub = system.includes('You are a sub-agent');
      const tools = (body.tools ?? []).map((t) => ({ name: t.function.name, required: t.function.parameters?.required ?? [] }));
      seen.push({ sub, tools, messages });
      const last = messages[messages.length - 1];
      if (sub) {
        // First step: read the file the task names; second step: report.
        if (last.role !== 'tool') {
          const read = tools.find((t) => /^read/i.test(t.name))!;
          const file = /read (\S+)/i.exec(String(last.content))?.[1] ?? 'note.txt';
          return call(res, [{ name: read.name, args: { [read.required[0]]: file } }]);
        }
        return say(res, `Report: ${String(last.content).includes('secret-content-42') ? 'the note says secret-content-42' : 'the other file says second-file-77'}`);
      }
      if (last.role === 'tool') return say(res, 'All delegated work is done.');
      const task = tools.find((t) => /^task$/i.test(t.name))!;
      call(res, mainCalls.map((c) => ({ name: task.name, args: c })));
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

async function turn(threadId: string, text: string): Promise<Item[]> {
  const from = (await store.getItems(threadId)).length;
  await runtime.sendMessage(threadId, { text });
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > 30_000) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
  return (await store.getItems(threadId)).slice(from);
}

test('a delegated task runs in its own context and only its report comes back', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  fs.writeFileSync(path.join(dir, 'note.txt'), 'secret-content-42\n');
  fs.writeFileSync(path.join(dir, 'other.txt'), 'second-file-77\n');
  const provider = registry.create({ name: 'scripted', type: 'openai-chat', baseUrl: modelUrl, apiKey: 'k', proxy: 'direct', models: [{ id: 'plain-model-1' }] });
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'plain-model-1' }, permissionMode: 'auto', title: 'delegation' });

  // Two tasks in one message: they run side by side.
  mainCalls = [
    { description: 'Read the note', prompt: 'Please read note.txt and report what it says.' },
    { description: 'Read the other file', prompt: 'Please read other.txt and report what it says.' },
  ];
  const items = await turn(thread.id, 'delegate the reading');
  const end = items.find((i) => i.type === 'turn_end');
  assert.ok(end?.type === 'turn_end' && end.status === 'completed', JSON.stringify(end));

  // The transcript shows the two task rows and the main agent's answer: nothing of the sub-agents' own messages.
  assert.deepEqual(items.map((i) => i.type), ['user', 'tool', 'tool', 'assistant', 'turn_end']);
  const tasks = items.filter((i): i is ToolItem => i.type === 'tool');
  assert.deepEqual(tasks.map((t) => [t.kind, t.status, t.title]), [
    ['task', 'completed', 'Read the note'],
    ['task', 'completed', 'Read the other file'],
  ]);
  assert.match(tasks[0].output ?? '', /› \S*read\S* .*note\.txt[\s\S]*Report: the note says secret-content-42/i, 'the row lists the steps taken, then the report');
  assert.match(tasks[1].output ?? '', /Report: the other file says second-file-77/);

  const subs = seen.filter((r) => r.sub);
  const mains = seen.filter((r) => !r.sub);
  assert.equal(subs.length, 4, 'two steps per sub-agent');
  assert.equal(mains.length, 2);
  // A sub-agent has the working tools, but cannot delegate further or ask the user.
  const subTools = subs[0].tools.map((t) => t.name);
  assert.ok(subTools.some((n) => /^read/i.test(n)) && !subTools.some((n) => /^task$/i.test(n)) && !subTools.some((n) => /ask|question/i.test(n)), subTools.join(','));
  assert.ok(mains[0].tools.some((t) => /^task$/i.test(t.name)));
  // It starts from the task alone, not from the conversation.
  assert.deepEqual(subs[0].messages.map((m) => m.role), ['system', 'user']);
  assert.ok(!JSON.stringify(subs[0].messages).includes('delegate the reading'));
  // The main agent got each report as that call's result, and nothing else.
  const results = mains[1].messages.filter((m) => m.role === 'tool').map((m) => String(m.content));
  assert.deepEqual(results.sort(), ['Report: the note says secret-content-42', 'Report: the other file says second-file-77'].sort());
  assert.ok(!JSON.stringify(mains[1].messages).includes('secret-content-42\\n'), "the file's raw content stayed in the sub-agent's context");

  // The saved history is the main conversation only, and the context meter was not hijacked by a sub-agent.
  // (The history file is written just after the turn ends: give a busy machine a moment.)
  const historyFile = path.join(threadDir(thread.id), 'history.jsonl');
  let history = '';
  for (let i = 0; i < 100 && !history.includes('Report: the note says'); i++) {
    history = fs.existsSync(historyFile) ? fs.readFileSync(historyFile, 'utf8') : '';
    if (!history.includes('Report: the note says')) await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(history.includes('Report: the note says') && !/"name":"read[^"]*"/i.test(history));
  const th = store.threads.get(thread.id)!;
  // The scripted model reports 50 input tokens on each text answer: two reports and the final answer.
  assert.equal(th.stats.inputTokens, 150, 'usage of every request, sub-agents included, is counted');
  assert.equal(Object.keys((th.engineState?.marks ?? {}) as object).length, 1);
});

test('a sub-agent without a task is an error the model can read', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const provider = registry.list().find((p) => p.name === 'scripted')!;
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'plain-model-1' }, permissionMode: 'auto', title: 'empty task' });
  mainCalls = [{ description: 'Nothing', prompt: '   ' }];
  const items = await turn(thread.id, 'delegate nothing');
  const task = items.find((i): i is ToolItem => i.type === 'tool')!;
  assert.equal(task.status, 'failed');
  assert.match(task.output ?? '', /no task/);
  assert.equal(items.at(-1)?.type === 'turn_end' && (items.at(-1) as { status: string }).status, 'completed');
});
