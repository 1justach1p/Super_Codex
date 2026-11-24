import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, ProviderType, ToolItem } from '../shared/types.ts';
import { EMPTY_ANSWER, NativeEngine } from '../server/engines/native/engine.ts';
import { listModels } from '../server/engines/native/protocols/index.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { startMock } from './mock-provider.ts';
import type { Mock } from './mock-provider.ts';

let mock: Mock;
let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-test-'));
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
  EMPTY_ANSWER.baseDelayMs = 5; // nothing to wait for against a scripted provider
});

after(async () => {
  await runtime.shutdown();
  killAllJobs();
  await store.flush();
  await registry.flush();
  await mock.close();
  // On Windows a just-killed child process can hold its working directory for a moment.
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

async function waitIdle(threadId: string, timeoutMs = 30_000): Promise<void> {
  const t0 = Date.now();
  // The turn starts asynchronously; wait for it to begin, then to finish.
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > timeoutMs) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

/** Title generation runs alongside the first turn; keep it out of protocol assertions. */
const isAux = (q: Mock['requests'][number]) => JSON.stringify(q.body).includes('You write titles for conversations');

interface Run {
  items: Item[];
  dir: string;
  requests: Mock['requests'];
  threadId: string;
}

async function run(type: ProviderType, modelId: string, opts: { text?: string; baseSuffix?: string; options?: Record<string, string>; effort?: string } = {}): Promise<Run> {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const provider = registry.create({ name: `mock-${type}`, type, baseUrl: mock.url + (opts.baseSuffix ?? ''), apiKey: 'test-key', proxy: 'direct', models: [{ id: modelId }], options: opts.options });
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId }, permissionMode: 'full', effort: opts.effort });
  const from = mock.requests.length;
  await runtime.sendMessage(thread.id, { text: opts.text ?? 'Please run the demo task for this workspace.' });
  await waitIdle(thread.id);
  return { items: await store.getItems(thread.id), dir, requests: mock.requests.slice(from).filter((q) => !isAux(q)), threadId: thread.id };
}

function expectDemo(r: Run): void {
  const end = r.items.find((i) => i.type === 'turn_end');
  assert.equal(end?.type === 'turn_end' && end.status, 'completed', `turn should complete: ${JSON.stringify(end)}`);
  const tools = r.items.filter((i): i is ToolItem => i.type === 'tool');
  assert.ok(tools.length >= 2, 'expected at least a shell call and a write call');
  assert.ok(tools.every((t) => t.status === 'completed'), `all tools should complete: ${JSON.stringify(tools.map((t) => [t.name, t.status, t.error]))}`);
  const shell = tools.find((t) => t.kind === 'shell');
  assert.match(shell?.output ?? '', /hello-from-mock/);
  assert.equal(fs.readFileSync(path.join(r.dir, 'mock-output.txt'), 'utf8').trim(), 'hello from the mock provider');
  const write = tools.find((t) => t.diffs?.length);
  assert.ok(write && write.diffs![0].added >= 1, 'the write should carry a diff');
  const texts = r.items.filter((i) => i.type === 'assistant').map((i) => (i as { text: string }).text);
  assert.ok(texts.some((t) => t.includes('mock-output.txt')), 'final answer should be in the transcript');
  assert.ok(r.items.some((i) => i.type === 'reasoning' && i.text.length > 0), 'reasoning should be shown');
  const th = store.threads.get(r.threadId)!;
  assert.ok(th.stats.inputTokens > 0 && th.stats.outputTokens > 0, 'usage should be recorded');
  assert.equal(th.status, 'idle');
}

test('OpenAI Responses: codex tool vocabulary, encrypted reasoning replay', async () => {
  const r = await run('openai-responses', 'gpt-6.2-sol', { baseSuffix: '/v1' });
  expectDemo(r);
  const reqs = r.requests.filter((q) => q.path.endsWith('/responses'));
  assert.ok(reqs.length >= 3);
  const first = reqs[0].body;
  assert.equal(first.store, false);
  assert.equal(first.stream, true);
  assert.deepEqual(first.include, ['reasoning.encrypted_content']);
  assert.equal(first.reasoning.summary, 'auto');
  assert.ok(first.prompt_cache_key);
  assert.equal(reqs[0].headers.authorization, 'Bearer test-key');
  const patchTool = first.tools.find((t: any) => t.name === 'apply_patch');
  assert.equal(patchTool.type, 'custom', 'GPT models get the grammar-constrained apply_patch tool');
  assert.equal(patchTool.format.syntax, 'lark');
  assert.ok(first.tools.some((t: any) => t.name === 'shell_command' && t.type === 'function'));
  const second = reqs[1].body.input;
  const rs = second.find((i: any) => i.type === 'reasoning');
  assert.ok(rs?.encrypted_content?.startsWith('enc:'), 'reasoning must be replayed via encrypted_content');
  assert.equal(rs.id, undefined, 'item ids are not replayed when store is false');
  assert.ok(second.some((i: any) => i.type === 'function_call' && i.name === 'shell_command'));
  assert.ok(second.some((i: any) => i.type === 'function_call_output' && /hello-from-mock/.test(i.output)));
  const third = reqs[2].body.input;
  assert.ok(third.some((i: any) => i.type === 'custom_tool_call' && i.name === 'apply_patch'));
  assert.ok(third.some((i: any) => i.type === 'custom_tool_call_output'));
});

test('OpenAI Responses through a relay base URL without /v1', async () => {
  const r = await run('openai-responses', 'kimi-k3.1-pro');
  expectDemo(r);
  const first = r.requests.find((q) => q.path.endsWith('/responses'))!;
  assert.equal(first.path, '/v1/responses');
  // A non-GPT model behind the Responses protocol gets its own family's tools as plain functions.
  assert.ok(first.body.tools.some((t: any) => t.name === 'Bash' && t.type === 'function'));
  assert.ok(first.body.tools.some((t: any) => t.name === 'Edit'));
});

test('Chat Completions, DeepSeek dialect: thinking + reasoning_content passback', async () => {
  const r = await run('openai-chat', 'deepseek-flash', { effort: 'max' });
  expectDemo(r);
  const reqs = r.requests.filter((q) => q.path.endsWith('/chat/completions'));
  const first = reqs[0].body;
  assert.deepEqual(first.thinking, { type: 'enabled' });
  assert.equal(first.reasoning_effort, 'max');
  assert.deepEqual(first.stream_options, { include_usage: true });
  assert.equal(first.messages[0].role, 'system');
  assert.ok(first.tools.some((t: any) => t.function.name === 'bash' || t.function.name === 'pwsh'));
  const assistant = reqs[1].body.messages.find((m: any) => m.role === 'assistant');
  assert.ok(assistant.reasoning_content?.length > 0, 'DeepSeek requires reasoning_content to be passed back with tool calls');
  assert.ok(assistant.tool_calls?.length === 1);
  assert.ok(reqs[1].body.messages.some((m: any) => m.role === 'tool' && /hello-from-mock/.test(m.content)));
});

test('Chat Completions, DeepSeek with thinking off', async () => {
  const r = await run('openai-chat', 'deepseek-v4-pro', { effort: 'off', text: '[plain] hi' });
  const first = r.requests.find((q) => q.path.endsWith('/chat/completions'))!.body;
  assert.deepEqual(first.thinking, { type: 'disabled' });
  assert.equal(first.reasoning_effort, undefined);
  assert.ok(r.items.some((i) => i.type === 'assistant' && i.text.startsWith('Echo: hi')));
});

test('Chat Completions, Kimi K3 dialect', async () => {
  const r = await run('openai-chat', 'kimi-k3.1-pro', { baseSuffix: '/v1', effort: 'high' });
  expectDemo(r);
  const reqs = r.requests.filter((q) => q.path.endsWith('/chat/completions'));
  const first = reqs[0].body;
  assert.equal(first.thinking, undefined, 'K3 does not take a thinking parameter');
  assert.equal(first.reasoning_effort, 'high');
  assert.ok(first.prompt_cache_key);
  assert.ok(first.tools.some((t: any) => t.function.name === 'Bash'));
  assert.ok(first.tools.some((t: any) => t.function.name === 'Write'));
  assert.ok(first.tools.some((t: any) => t.function.name === 'TaskList'), 'the Kimi Code 2.x vocabulary');
  assert.ok(reqs[1].body.messages.find((m: any) => m.role === 'assistant').reasoning_content);
});

test('Anthropic Messages: adaptive thinking, signatures replayed, cached system prompt', async () => {
  const r = await run('anthropic', 'claude-opus-5-5', { effort: 'high' });
  expectDemo(r);
  const reqs = r.requests.filter((q) => q.path.endsWith('/v1/messages'));
  const first = reqs[0].body;
  assert.deepEqual(first.thinking, { type: 'adaptive', display: 'summarized' });
  assert.deepEqual(first.output_config, { effort: 'high' });
  assert.equal(first.stream, true);
  assert.equal(first.temperature, undefined);
  assert.deepEqual(first.system[0].cache_control, { type: 'ephemeral' });
  // Third-party endpoints receive the key both ways; the official API only as a bearer token.
  assert.equal(reqs[0].headers.authorization, 'Bearer test-key');
  assert.equal(reqs[0].headers['x-api-key'], 'test-key');
  assert.equal(reqs[0].headers['anthropic-version'], '2026-10-21');
  for (const name of ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TodoWrite']) assert.ok(first.tools.some((t: any) => t.name === name), `missing ${name}`);
  const assistant = reqs[1].body.messages.find((m: any) => m.role === 'assistant');
  const thinking = assistant.content.find((b: any) => b.type === 'thinking');
  assert.ok(thinking?.signature?.startsWith('sig:'), 'thinking blocks go back unchanged, signature included');
  assert.ok(assistant.content.some((b: any) => b.type === 'tool_use' && b.name === 'Bash'));
  const last = reqs[1].body.messages[reqs[1].body.messages.length - 1];
  assert.equal(last.role, 'user');
  assert.ok(last.content.some((b: any) => b.type === 'tool_result' && /hello-from-mock/.test(JSON.stringify(b.content))));
});

test('Anthropic-compatible endpoint with a non-Claude model', async () => {
  const r = await run('anthropic', 'deepseek-flash', { baseSuffix: '/anthropic', effort: 'off', text: '[plain] bonjour' });
  const first = r.requests.find((q) => q.path.endsWith('/v1/messages'))!;
  assert.equal(first.path, '/anthropic/v1/messages');
  assert.deepEqual(first.body.thinking, { type: 'disabled' });
  assert.equal(first.headers.authorization, 'Bearer test-key', 'gateways receive a bearer token as well');
  assert.ok(r.items.some((i) => i.type === 'assistant' && i.text.includes('bonjour')));
});

test('Gemini Interactions API: stateless steps with thought signatures', async () => {
  const r = await run('gemini', 'gemini-4-hydrogen', { options: { geminiApi: 'interactions' }, effort: 'high' });
  expectDemo(r);
  const reqs = r.requests.filter((q) => q.path.endsWith('/interactions'));
  const first = reqs[0].body;
  assert.equal(reqs[0].path, '/v1beta/interactions');
  assert.equal(reqs[0].headers['x-goog-api-key'], 'test-key');
  assert.equal(first.store, false);
  assert.equal(first.generation_config.thinking_level, 'high');
  assert.equal(first.generation_config.thinking_summaries, 'auto');
  assert.equal(first.input[0].type, 'user_input');
  assert.ok(first.tools.some((t: any) => t.type === 'function' && t.name === 'run_shell_command'));
  const second = reqs[1].body.input;
  const thought = second.find((s: any) => s.type === 'thought');
  assert.ok(thought?.signature?.startsWith('gsig:'), 'thought steps are resent with their signature');
  const call = second.find((s: any) => s.type === 'function_call');
  const result = second.find((s: any) => s.type === 'function_result');
  assert.equal(result.call_id, call.id);
  assert.match(String(result.result), /hello-from-mock/);
});

test('Gemini generateContent: thought signatures on function calls', async () => {
  const r = await run('gemini', 'gemini-3.8-flash', { effort: 'low' });
  expectDemo(r);
  const reqs = r.requests.filter((q) => q.path.includes(':streamGenerateContent'));
  const first = reqs[0].body;
  assert.match(reqs[0].path, /\/v1beta\/models\/gemini-3\.8-flash:streamGenerateContent$/);
  assert.equal(first.generationConfig.thinkingConfig.thinkingLevel, 'low');
  assert.equal(first.generationConfig.thinkingConfig.includeThoughts, true);
  assert.ok(first.systemInstruction.parts[0].text.length > 100);
  assert.ok(first.tools[0].functionDeclarations.some((f: any) => f.name === 'write_file'));
  const model = reqs[1].body.contents.find((c: any) => c.role === 'model');
  const fc = model.parts.find((p: any) => p.functionCall);
  assert.equal(fc.thoughtSignature, 'tsig-abc123');
  const user = reqs[1].body.contents[reqs[1].body.contents.length - 1];
  assert.ok(user.parts.some((p: any) => p.functionResponse?.name === 'run_shell_command'));
});

test('a failing command is reported as failed and the turn still completes', async () => {
  const r = await run('openai-chat', 'mock-generic', { text: '[fail] run it' });
  const tool = r.items.find((i): i is ToolItem => i.type === 'tool')!;
  assert.equal(tool.status, 'failed');
  assert.equal(tool.exitCode, 3);
  const end = r.items.find((i) => i.type === 'turn_end');
  assert.equal(end?.type === 'turn_end' && end.status, 'completed');
});

test('interrupting a running command ends the turn as interrupted and keeps history valid', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const provider = registry.create({ name: 'mock-int', type: 'openai-chat', baseUrl: mock.url, apiKey: 'k', proxy: 'direct', models: [{ id: 'mock-generic' }] });
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'mock-generic' }, permissionMode: 'full' });
  await runtime.sendMessage(thread.id, { text: '[slow] go' });
  // Wait until the slow command is actually running.
  const t0 = Date.now();
  for (;;) {
    const items = await store.getItems(thread.id);
    // `output` is initialised when the command is actually launched, not while its arguments stream in.
    if (items.some((i) => i.type === 'tool' && i.status === 'running' && typeof i.output === 'string')) break;
    if (Date.now() - t0 > 15_000) throw new Error('command never started');
    await new Promise((r) => setTimeout(r, 30));
  }
  await new Promise((r) => setTimeout(r, 400));
  await runtime.interrupt(thread.id);
  await waitIdle(thread.id);
  const items = await store.getItems(thread.id);
  const end = items.find((i) => i.type === 'turn_end');
  assert.equal(end?.type === 'turn_end' && end.status, 'interrupted');
  assert.ok(items.some((i) => i.type === 'tool' && (i.status === 'cancelled' || i.status === 'failed')));
  // The next turn must be accepted: every tool call has a result in the replayed history.
  const from = mock.requests.length;
  await runtime.sendMessage(thread.id, { text: '[plain] still there?' });
  await waitIdle(thread.id);
  const body = mock.requests.slice(from).find((q) => q.path.endsWith('/chat/completions') && !isAux(q))!.body;
  const calls = body.messages.filter((m: any) => m.tool_calls).flatMap((m: any) => m.tool_calls.map((c: any) => c.id));
  const answered = new Set(body.messages.filter((m: any) => m.role === 'tool').map((m: any) => m.tool_call_id));
  assert.ok(calls.length > 0 && calls.every((id: string) => answered.has(id)));
  const after2 = await store.getItems(thread.id);
  assert.ok(after2.some((i) => i.type === 'assistant' && i.text.includes('still there?')));
});

test('approval flow: a command waits for the user in "ask" mode and runs once allowed', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const provider = registry.create({ name: 'mock-ask', type: 'anthropic', baseUrl: mock.url, apiKey: 'k', proxy: 'direct', models: [{ id: 'claude-sonnet-5-5' }] });
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'claude-sonnet-5-5' }, permissionMode: 'ask' });
  await runtime.sendMessage(thread.id, { text: 'Please run the demo task.' });
  const waitPending = async (): Promise<ToolItem> => {
    const t0 = Date.now();
    for (;;) {
      const items = await store.getItems(thread.id);
      const p = items.find((i): i is ToolItem => i.type === 'tool' && i.approval?.state === 'pending');
      if (p) return p;
      if (Date.now() - t0 > 15_000) throw new Error(`no approval requested; items: ${JSON.stringify(items.map((i) => [i.type, (i as ToolItem).status]))}`);
      await new Promise((r) => setTimeout(r, 30));
    }
  };
  // `echo` is read-only, so the first thing that needs approval is the file write.
  const pending = await waitPending();
  assert.equal(pending.kind, 'write');
  assert.equal(store.threads.get(thread.id)!.status, 'waiting');
  assert.ok(!fs.existsSync(path.join(dir, 'mock-output.txt')), 'nothing is written before approval');
  await runtime.resolveApproval(thread.id, pending.approval!.id, { decision: 'allow' });
  await waitIdle(thread.id);
  assert.ok(fs.existsSync(path.join(dir, 'mock-output.txt')));
  const items = await store.getItems(thread.id);
  const end = items.find((i) => i.type === 'turn_end');
  assert.equal(end?.type === 'turn_end' && end.status, 'completed');
});

test('declining an approval tells the model and does not touch the file system', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const provider = registry.create({ name: 'mock-deny', type: 'openai-chat', baseUrl: mock.url, apiKey: 'k', proxy: 'direct', models: [{ id: 'mock-generic' }] });
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'mock-generic' }, permissionMode: 'ask' });
  const from = mock.requests.length;
  await runtime.sendMessage(thread.id, { text: 'Please run the demo task.' });
  const t0 = Date.now();
  let pending: ToolItem | undefined;
  while (!pending) {
    pending = (await store.getItems(thread.id)).find((i): i is ToolItem => i.type === 'tool' && i.approval?.state === 'pending');
    if (Date.now() - t0 > 15_000) throw new Error('no approval requested');
    await new Promise((r) => setTimeout(r, 30));
  }
  await runtime.resolveApproval(thread.id, pending.approval!.id, { decision: 'deny' });
  await waitIdle(thread.id);
  assert.ok(!fs.existsSync(path.join(dir, 'mock-output.txt')));
  const items = await store.getItems(thread.id);
  assert.ok(items.some((i) => i.type === 'tool' && i.status === 'declined'));
  const reqs = mock.requests.slice(from).filter((q) => q.path.endsWith('/chat/completions') && !isAux(q));
  const toolMsgs = reqs[reqs.length - 1].body.messages.filter((m: any) => m.role === 'tool');
  assert.ok(toolMsgs.some((m: any) => /declined/i.test(m.content)));
});

test('an empty answer is asked for again, with a note saying why; if it stays empty that is said plainly instead of ending as if answered', async () => {
  for (const type of ['openai-chat', 'openai-responses', 'anthropic', 'gemini'] as ProviderType[]) {
    const r = await run(type, type === 'gemini' ? 'gemini-4-hydrogen' : 'deepseek-flash', { text: `[empty] nothing comes back (${type})`, effort: 'off' });
    // Gemini is known for this and is given the three more tries its own CLI gives it; others get one.
    assert.equal(r.requests.length, type === 'gemini' ? 4 : 2, `${type}: how often the model is asked`);
    assert.doesNotMatch(JSON.stringify(r.requests[0].body), /System note/, `${type}: the first request is the conversation as it is`);
    for (const again of r.requests.slice(1)) assert.match(JSON.stringify(again.body), /System note: your previous response was empty/, `${type}: asked again with the reason`);
    const notice = r.items.find((i) => i.type === 'notice');
    assert.equal(notice?.type === 'notice' && notice.code, 'EMPTY_ANSWER', type);
    assert.equal(notice?.type === 'notice' && notice.level, 'warn', type);
    assert.ok(!r.items.some((i) => i.type === 'assistant'), `${type}: no empty bubble in the transcript`);
    const end = r.items.find((i) => i.type === 'turn_end');
    assert.equal(end?.type === 'turn_end' && end.status, 'completed', type);
  }
});

test('one empty answer followed by a real one: the user only sees the real one', async () => {
  const r = await run('openai-chat', 'deepseek-flash', { text: '[empty-once] try me', effort: 'off' });
  assert.equal(r.requests.length, 2);
  assert.ok(!r.items.some((i) => i.type === 'notice'), 'nothing to report');
  const said = r.items.filter((i) => i.type === 'assistant');
  assert.equal(said.length, 1);
  assert.match((said[0] as { text: string }).text, /second attempt/);
  // The empty answer is not kept in the history that goes back to the model.
  const second = r.requests[1].body.messages as { role: string; content?: unknown }[];
  assert.equal(second.filter((m) => m.role === 'assistant').length, 0);
});

test('model listing filters out non-chat models', async () => {
  const provider = registry.create({ name: 'mock-list', type: 'openai-responses', baseUrl: mock.url, apiKey: 'k', proxy: 'direct', models: [] });
  const p = await registry.refreshModels(provider.id);
  const ids = p.models.map((m) => m.id);
  assert.ok(ids.includes('gpt-6.2-sol'));
  assert.ok(!ids.includes('text-embedding-3-small'));
  const sol = p.models.find((m) => m.id === 'gpt-6.2-sol')!;
  assert.equal(sol.family, 'gpt');
  assert.equal(sol.profile, 'codex');
  assert.deepEqual(sol.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
});

test('conversation continues across turns with the full history', async () => {
  const r = await run('openai-chat', 'mock-generic', { text: '[plain] first' });
  const from = mock.requests.length;
  await runtime.sendMessage(r.threadId, { text: '[plain] second' });
  await waitIdle(r.threadId);
  const body = mock.requests.slice(from).find((q) => q.path.endsWith('/chat/completions'))!.body;
  const users = body.messages.filter((m: any) => m.role === 'user').map((m: any) => m.content);
  assert.deepEqual(users, ['[plain] first', '[plain] second']);
  assert.ok(body.messages.some((m: any) => m.role === 'assistant' && m.content === 'Echo: first'));
  assert.equal(store.threads.get(r.threadId)!.stats.turns, 2);
});
