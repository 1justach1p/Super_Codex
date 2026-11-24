import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, Thread } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { exportFileName, threadMarkdown, threadRefs, withoutRefTokens } from '../server/transcript.ts';
import { UsageLog } from '../server/usage.ts';

// Referencing another conversation (Codex's "referenced chats" + read_thread) and exporting a
// conversation as Markdown (Codex's /export).

interface ChatMsg {
  role: string;
  content?: unknown;
}
type Reply = string | { tool: string; args: Record<string, unknown> };

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let model: http.Server;
const asked: { user: string; tools: string[]; last: ChatMsg }[] = [];
let replies: Reply[] = [];

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-refs-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  model = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: ChatMsg[]; tools?: { function: { name: string } }[] };
      const messages = body.messages ?? [];
      const sse = (chunks: unknown[]) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end('data: [DONE]\n\n');
      };
      if (String(messages[0]?.content ?? '').includes('You write titles')) return sse([{ choices: [{ delta: { content: 'Title' }, finish_reason: 'stop' }] }]);
      asked.push({ user: String(messages.filter((m) => m.role === 'user').at(-1)?.content ?? ''), tools: (body.tools ?? []).map((t) => t.function.name), last: messages.at(-1) ?? { role: '' } });
      const reply = replies.length > 1 ? replies.shift()! : (replies[0] ?? 'ok');
      if (typeof reply === 'string') return sse([{ choices: [{ delta: { content: reply }, finish_reason: 'stop' }] }]);
      sse([{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
  registry.create({ name: 'scripted', type: 'openai-chat', baseUrl: `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`, apiKey: 'k', proxy: 'direct', models: [{ id: 'plain-model-1' }] });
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

function newThread(title: string): Thread {
  const provider = registry.list().find((p) => p.name === 'scripted')!;
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'plain-model-1' }, permissionMode: 'full', title });
  thread.title = title;
  store.putThread(thread);
  return thread;
}

async function settled(threadId: string): Promise<Item[]> {
  const t0 = Date.now();
  let quiet = 0;
  for (;;) {
    if (runtime.isRunning(threadId)) quiet = 0;
    else if (!quiet) quiet = Date.now();
    else if (Date.now() - quiet > 250) return [...(await store.getItems(threadId))];
    if (Date.now() - t0 > 20_000) throw new Error('did not settle');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('a conversation as Markdown: what was asked and answered, tool calls when exporting, the end of a long one', () => {
  const th = { id: 'th_x', sessionId: 'se', workspaceId: 'ws', title: 'Fix the tests', createdAt: Date.UTC(2026, 10, 1), model: { providerId: 'p', modelId: 'gpt-x' } } as unknown as Thread;
  const base = { threadId: 'th_x', ts: 1 };
  const items = [
    { ...base, id: 'a', turnId: 't1', type: 'user', text: 'Make the tests pass', attachments: [{ id: 'f', kind: 'file', name: 'log.txt' }] },
    { ...base, id: 'b', turnId: 't1', type: 'assistant', phase: 'commentary', text: 'Running them first.' },
    { ...base, id: 'c', turnId: 't1', type: 'tool', kind: 'shell', name: 'shell', title: 'npm test', status: 'failed' },
    { ...base, id: 'd', turnId: 't1', type: 'tool', kind: 'edit', name: 'apply_patch', title: 'src/a.ts', status: 'completed', diffs: [{ path: 'src/a.ts', kind: 'update', added: 3, removed: 1, diff: '' }] },
    { ...base, id: 'e', turnId: 't1', type: 'assistant', phase: 'final', text: 'Fixed: the date parser was off by one.' },
    { ...base, id: 'g', turnId: 't2', type: 'user', text: 'Thanks' },
    { ...base, id: 'h', turnId: 't2', type: 'turn_end', status: 'interrupted', durationMs: 1 },
  ] as unknown as Item[];
  const exp = threadMarkdown(th, items, { workspace: { name: 'app', path: '/w/app' } as never }, { tools: true, lang: 'en' });
  assert.match(exp, /^# Fix the tests\n\n- Workspace: app \(`\/w\/app`\)\n- Model: gpt-x\n/);
  assert.match(exp, /## User\n\nMake the tests pass\n\n_Attachments: log\.txt_/);
  assert.match(exp, /## Assistant\n\nRunning them first\.\n\n- shell `npm test` — failed\n- apply_patch `src\/a\.ts` — Changed: src\/a\.ts \(\+3 −1\)\n\nFixed: the date parser was off by one\./);
  assert.match(exp, /## User\n\nThanks\n\n_Interrupted_\n$/);
  assert.equal(exp.match(/## Assistant/g)?.length, 1, 'one heading per answer');

  // As another conversation reads it: what was said, without the running commentary or tools.
  const ref = threadMarkdown(th, items, {}, {});
  assert.ok(!ref.includes('npm test') && !ref.includes('Running them first'));
  assert.match(ref, /## Assistant\n\nFixed: the date parser/);
  // In the reader's language.
  assert.match(threadMarkdown(th, items, {}, { lang: 'zh-CN' }), /## 用户\n\n/);

  // A long conversation keeps its end, from the start of a message.
  const many = Array.from({ length: 60 }, (_, i) => ({ ...base, id: `u${i}`, turnId: `t${i}`, type: 'user', text: `question ${i} ${'x'.repeat(200)}` })) as unknown as Item[];
  const cut = threadMarkdown(th, many, {}, { maxChars: 2000 });
  assert.match(cut, /_\(Earlier messages are left out\)_\n\n## User\n\nquestion \d+/);
  assert.ok(cut.includes('question 59') && !cut.includes('question 0 '));
  assert.ok(cut.length < 2400);
});

test('references in a message, and the export file name', () => {
  const text = 'Compare @[Fix the tests](thread:th_a1) with @[Ship it](thread:th_b-2) and @[Fix the tests](thread:th_a1).';
  assert.deepEqual(threadRefs(text), [
    { title: 'Fix the tests', id: 'th_a1' },
    { title: 'Ship it', id: 'th_b-2' },
  ]);
  assert.equal(withoutRefTokens(text), 'Compare chat “Fix the tests” with chat “Ship it” and chat “Fix the tests”.');
  assert.deepEqual(threadRefs('no references, just @file.ts and [a](b)'), []);
  assert.equal(exportFileName('a/b: c?'), 'a b c.md');
  assert.equal(exportFileName('  '), 'conversation.md');
});

test('the agent is told which chats are referenced and reads them with read_thread', async () => {
  const a = newThread('Tune the reverb');
  replies = ['The reverb tail is now 2.4 seconds on the piano bus.'];
  await runtime.sendMessage(a.id, { text: 'Lengthen the reverb on the piano' });
  await settled(a.id);

  const b = newThread('Mix notes');
  const from = asked.length;
  replies = [{ tool: 'read_thread', args: { thread_id: a.id } }, 'It is 2.4 seconds.'];
  await runtime.sendMessage(b.id, { text: `How long is the tail in @[Tune the reverb](thread:${a.id})?` });
  const items = await settled(b.id);
  const first = asked[from];
  // Codex's shape: the references by id, not their contents, then the request.
  assert.match(first.user, /^## Referenced chats\n- “Tune the reverb” — id th_[\w-]+, workspace [^\n]+, last active [\d-]+ [\d:]+\n\nThese are references to other conversations, not their contents\. Call `read_thread`/);
  assert.match(first.user, /## My request\nHow long is the tail in chat “Tune the reverb”\?$/);
  assert.ok(!first.user.includes('2.4 seconds'), 'the contents are read, not pasted');
  assert.ok(first.tools.includes('read_thread'));
  // The tool hands over that conversation's prompts and answers.
  const toolResult = String(asked[from + 1].last.content ?? '');
  assert.equal(asked[from + 1].last.role, 'tool');
  assert.match(toolResult, /# Tune the reverb[\s\S]*## User\n\nLengthen the reverb on the piano[\s\S]*## Assistant\n\nThe reverb tail is now 2\.4 seconds/);
  const row = items.find((i) => i.type === 'tool' && i.name === 'read_thread');
  assert.equal(row && row.type === 'tool' ? row.title : undefined, 'Tune the reverb');
  // The transcript keeps the reference as typed, so the app can show it as a link.
  assert.match((items.find((i) => i.type === 'user') as { text: string }).text, /@\[Tune the reverb\]\(thread:/);

  // A conversation that references nothing is not offered the tool.
  const c = newThread('Plain');
  const from2 = asked.length;
  replies = ['ok'];
  await runtime.sendMessage(c.id, { text: 'hello' });
  await settled(c.id);
  assert.ok(!asked[from2].tools.includes('read_thread'));

  // An id that does not exist is an error the model can read.
  const from3 = asked.length;
  replies = [{ tool: 'read_thread', args: { thread_id: 'th_nope' } }, 'Sorry.'];
  await runtime.sendMessage(b.id, { text: 'And the other one?' });
  await settled(b.id);
  assert.match(String(asked[from3 + 1].last.content), /There is no conversation with the id "th_nope"/);
});
