import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import type { AcpAgentConfig, Attachment, Item, PermissionMode, Provider, ToolItem } from '../shared/types.ts';
import { createAcpRuntime, keyAuth, launchConfig } from '../server/engines/acp/engine.ts';
import { argumentsFromText, commandOutput, exitCodeOf, inputEdit, rowTitle, usageFromMeta } from '../server/engines/acp/mapping.ts';
import { redactForTrace } from '../server/engines/proc.ts';
import type { AcpController, AcpEngine } from '../server/engines/acp/engine.ts';
import { EngineManager } from '../server/engines/manager.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const fakePath = path.join(here, 'fake-acp-agent.mjs');

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let manager: EngineManager;
let engine: AcpEngine;
let controllers: AcpController[];
const terminalsOpened: { args: string[]; env: NodeJS.ProcessEnv | undefined; title?: string }[] = [];

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-acp-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  store = new Store();
  store.load();
  // Outside clients are off unless the user switches them on; these tests are about them being on.
  store.updateSettings({ proxy: { mode: 'none' }, externalRuntimes: ['gemini', 'kimi', 'opencode', 'qwen', 'acp'] });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  manager = new EngineManager(store);
  ({ engine, controllers } = createAcpRuntime(
    { runtime, manager },
    {
      cancelGraceMs: 600,
      // Terminal sign-in: run the command inline instead of opening a console window.
      openTerminal: (cli, args, opts = {}) => {
        terminalsOpened.push({ args, env: opts.env, title: opts.title });
        const r = spawnSync(cli.file, [...cli.prefix, ...args], { env: opts.env, cwd: opts.cwd, stdio: 'ignore', windowsHide: true });
        return r.status === 0;
      },
    },
  ));
  runtime.registerEngine(engine);
  for (const c of controllers) manager.register(c);
});

after(async () => {
  await runtime.shutdown();
  await store.flush();
  await registry.flush();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (e) {
    // Windows may hold a just-exited child's folder for a moment; a leftover temp dir is harmless.
    console.warn('cleanup:', (e as Error).message);
  }
});

// ───────────── helpers ─────────────

interface Fake {
  provider: Provider;
  state: string;
}

let fakeSeq = 0;
function fake(opts: { agent?: AcpAgentConfig['agent']; env?: Record<string, string>; apiKey?: string } = {}): Fake {
  const state = path.join(tmp, `state-${++fakeSeq}`);
  const provider = registry.create({
    type: 'acp',
    name: `fake-${fakeSeq}`,
    apiKey: opts.apiKey,
    acp: { agent: opts.agent ?? 'custom', command: process.execPath, args: [fakePath], env: { FAKE_ACP_STATE: state, ...(opts.env ?? {}) } },
  });
  return { provider, state };
}

function log(f: Fake): { kind: string; pid: number; [k: string]: any }[] {
  try {
    return fs
      .readFileSync(path.join(f.state, 'log.jsonl'), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function thread(f: Fake, opts: { mode?: PermissionMode; modelId?: string; effort?: string } = {}): { threadId: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const ws = store.createWorkspace(dir);
  const { thread: th } = runtime.createSession(ws.id, { model: { providerId: f.provider.id, modelId: opts.modelId ?? 'default' }, permissionMode: opts.mode ?? 'ask', effort: opts.effort });
  return { threadId: th.id, dir };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 20_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

async function waitIdle(threadId: string, timeoutMs = 30_000): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await sleep(5);
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > timeoutMs) throw new Error('turn did not finish in time');
    await sleep(15);
  }
}

/** Items of the thread's latest turn. */
async function lastTurn(threadId: string): Promise<Item[]> {
  const items = await store.getItems(threadId);
  const turnId = items[items.length - 1]?.turnId;
  return items.filter((i) => i.turnId === turnId);
}

async function send(threadId: string, text: string, attachments: Attachment[] = []): Promise<Item[]> {
  await runtime.sendMessage(threadId, { text, attachments });
  await waitIdle(threadId);
  return lastTurn(threadId);
}

const end = (items: Item[]) => items.find((i) => i.type === 'turn_end') as Extract<Item, { type: 'turn_end' }> | undefined;
const texts = (items: Item[]) => items.filter((i) => i.type === 'assistant').map((i) => (i as { text: string }).text);
const tools = (items: Item[]) => items.filter((i): i is ToolItem => i.type === 'tool');

/** Wait for the open approval card of a thread and answer it. */
async function answer(threadId: string, decision: 'allow' | 'deny', optionId?: string): Promise<ToolItem> {
  const tool = await waitFor(async () => (await store.getItems(threadId)).find((i): i is ToolItem => i.type === 'tool' && i.approval?.state === 'pending'), 'an approval request');
  await runtime.resolveApproval(threadId, tool.approval!.id, { decision, optionId }, 'test');
  return tool;
}

const ctl = (id: string) => controllers.find((c) => c.id === id)!;

// ───────────── tests ─────────────

test('full turn: reasoning, text, approved edit with diff, plan, usage, models', async () => {
  const f = fake();
  const { threadId, dir } = thread(f);
  await runtime.sendMessage(threadId, { text: 'Create the file please' });
  const asked = await answer(threadId, 'allow', 'once');
  assert.equal(asked.kind, 'edit');
  assert.equal(asked.approval?.kind, 'edit');
  assert.deepEqual(
    asked.approval?.options?.map((o) => [o.id, o.kind]),
    [
      ['always', 'allow_always'],
      ['once', 'allow'],
      ['no', 'deny'],
    ],
  );
  assert.ok(asked.diffs?.length, 'the approval card shows the proposed diff');
  await waitIdle(threadId);
  const items = await lastTurn(threadId);

  assert.equal(end(items)?.status, 'completed', JSON.stringify(end(items)));
  const kinds = items.map((i) => i.type);
  assert.deepEqual(kinds, ['user', 'reasoning', 'assistant', 'tool', 'todo', 'assistant', 'turn_end']);
  const reasoning = items[1] as Extract<Item, { type: 'reasoning' }>;
  assert.equal(reasoning.text, 'I should create the requested file.');
  assert.equal(reasoning.streaming, false);
  assert.deepEqual(texts(items), ['I will write the file now.', 'Done. I created `fake-output.txt`.']);

  const [tool] = tools(items);
  assert.equal(tool.status, 'completed');
  // The row names the file, like the built-in edit tool's; the agent's own wording is not shown.
  assert.equal(tool.title, 'fake-output.txt');
  assert.equal(tool.approval?.state, 'approved');
  assert.equal((tool.input as { file_path: string }).file_path, path.join(dir, 'fake-output.txt'));
  assert.equal(tool.diffs?.length, 1);
  assert.equal(tool.diffs![0].kind, 'add');
  assert.equal(tool.diffs![0].added, 1);

  const todo = items.find((i) => i.type === 'todo') as Extract<Item, { type: 'todo' }>;
  assert.deepEqual(todo.todos, [
    { text: 'Create the file', status: 'completed' },
    { text: 'Report back', status: 'in_progress' },
  ]);

  // The agent wrote through fs/write_text_file; the line counter is not doubled by the diff.
  assert.equal(fs.readFileSync(path.join(dir, 'fake-output.txt'), 'utf8'), 'hello from the fake agent\n');
  const th = store.threads.get(threadId)!;
  assert.equal(th.stats.added, 1);
  assert.equal(th.stats.contextTokens, 4321);
  assert.equal(th.stats.contextWindow, 200000);
  assert.ok(Math.abs(th.stats.costUsd - 0.0125) < 1e-9, `cost ${th.stats.costUsd}`);
  assert.equal(th.stats.inputTokens, 0, 'no invented token counts');
  assert.equal(th.engineState?.acpProviderId, f.provider.id);
  assert.match(String(th.engineState?.acpSessionId), /^sess_/);

  // Protocol details.
  const init = log(f).find((l) => l.kind === 'initialize')!;
  assert.equal(init.params.protocolVersion, 1);
  assert.deepEqual(init.params.clientCapabilities.fs, { readTextFile: true, writeTextFile: true });
  assert.equal(init.params.clientCapabilities.terminal, true);
  assert.equal(init.params.clientInfo.name, 'super-codex');
  const sn = log(f).find((l) => l.kind === 'session/new')!;
  assert.equal(sn.params.cwd, dir);
  assert.deepEqual(sn.params.mcpServers, []);
  assert.ok(!log(f).some((l) => l.kind === 'session/set_mode'), 'ask = the agent default mode, nothing to switch');
  assert.deepEqual(log(f).find((l) => l.kind === 'permission')?.outcome, { outcome: 'selected', optionId: 'once' });

  // The agent's model list (and thinking levels) became the provider's models.
  const p = registry.get(f.provider.id)!;
  assert.deepEqual(
    p.models.map((m) => m.id),
    ['default', 'fake-pro', 'fake-flash'],
  );
  assert.deepEqual(p.models[1].efforts, ['off', 'low', 'high']);
  assert.equal(p.models[1].name, 'Fake Pro');

  // Second turn: same process, same session.
  const again = await send(threadId, '[plain] hi there');
  assert.equal(end(again)?.status, 'completed');
  assert.deepEqual(texts(again), ['Echo: hi there']);
  assert.equal(log(f).filter((l) => l.kind === 'session/new').length, 1);
  assert.equal(new Set(log(f).map((l) => l.pid)).size, 1);
  // Token counts the agent did report are recorded.
  assert.equal(store.threads.get(threadId)!.stats.inputTokens, 100);
  assert.equal(store.threads.get(threadId)!.stats.outputTokens, 20);
});

test('permission denied: tool declined, nothing written', async () => {
  const f = fake();
  const { threadId, dir } = thread(f);
  await runtime.sendMessage(threadId, { text: 'Create the file please' });
  await answer(threadId, 'deny');
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'completed');
  const [tool] = tools(items);
  assert.equal(tool.status, 'declined');
  assert.equal(tool.approval?.state, 'denied');
  assert.equal(tool.output, 'The user rejected this edit.');
  assert.ok(!fs.existsSync(path.join(dir, 'fake-output.txt')));
  assert.deepEqual(texts(items).slice(-1), ['Okay, I will not write the file.']);
  assert.deepEqual(log(f).find((l) => l.kind === 'permission')?.outcome, { outcome: 'selected', optionId: 'no' });
});

test('full access: agent switched to its yolo mode; prompts auto-approved', async () => {
  const f = fake();
  const { threadId, dir } = thread(f, { mode: 'full' });
  const items = await send(threadId, 'Create the file please');
  assert.equal(end(items)?.status, 'completed');
  assert.ok(log(f).some((l) => l.kind === 'session/set_mode' && l.params.modeId === 'yolo'));
  assert.ok(fs.existsSync(path.join(dir, 'fake-output.txt')));

  // An agent without modes still asks: the question is answered here, for this one step.
  const bare = fake({ env: { FAKE_ACP_BARE: '1' } });
  const t2 = thread(bare, { mode: 'full' });
  const items2 = await send(t2.threadId, 'Create the file please');
  assert.equal(end(items2)?.status, 'completed');
  const [tool] = tools(items2);
  assert.equal(tool.status, 'completed');
  assert.equal(tool.approval, undefined, 'no approval card in full-access mode');
  assert.deepEqual(log(bare).find((l) => l.kind === 'permission')?.outcome, { outcome: 'selected', optionId: 'once' });
  assert.ok(fs.existsSync(path.join(t2.dir, 'fake-output.txt')));
  // The bare agent has no model options: the provider keeps its single default entry.
  assert.deepEqual(
    registry.get(bare.provider.id)!.models.map((m) => m.id),
    ['default'],
  );
});

test('auto mode maps to autoEdit; read-only maps to plan and refuses writes', async () => {
  const f = fake();
  const auto = thread(f, { mode: 'auto' });
  const items = await send(auto.threadId, 'Create the file please');
  assert.equal(end(items)?.status, 'completed');
  assert.ok(log(f).some((l) => l.kind === 'session/set_mode' && l.params.modeId === 'autoEdit'));
  assert.ok(!items.some((i) => i.type === 'tool' && i.approval), 'autoEdit does not ask');

  const fsw = await send(auto.threadId, '[fswrite]');
  assert.deepEqual(texts(fsw), ['Wrote unasked.txt.']);
  assert.equal(fs.readFileSync(path.join(auto.dir, 'unasked.txt'), 'utf8'), 'written without asking\n');
  assert.equal(store.threads.get(auto.threadId)!.stats.added, 2);

  const ro = thread(f, { mode: 'readonly' });
  const refused = await send(ro.threadId, '[fswrite]');
  assert.ok(log(f).some((l) => l.kind === 'session/set_mode' && l.params.modeId === 'plan'));
  assert.match(texts(refused)[0], /^Write refused: .*read-only/);
  assert.ok(!fs.existsSync(path.join(ro.dir, 'unasked.txt')));
});

test('fs/read_text_file honours line and limit', async () => {
  const f = fake();
  const { threadId, dir } = thread(f);
  fs.writeFileSync(path.join(dir, 'input.txt'), 'one\ntwo\nthree\nfour\n');
  const items = await send(threadId, '[read]');
  assert.deepEqual(texts(items), ['File says: "two\\nthree"']);
  // A missing file is reported in the words agents look for (Gemini CLI maps them to ENOENT).
  fs.rmSync(path.join(dir, 'input.txt'));
  const missing = await send(threadId, '[read]');
  assert.match(end(missing)?.error ?? '', /^Resource not found: .*input\.txt \(ENOENT/);
});

test('terminal: approved command runs on our side and its output lands in the tool row', async () => {
  const f = fake();
  const { threadId } = thread(f);
  await runtime.sendMessage(threadId, { text: '[terminal]' });
  await answer(threadId, 'allow');
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'completed');
  const [tool] = tools(items);
  assert.equal(tool.kind, 'shell');
  assert.equal(tool.status, 'completed');
  assert.match(tool.output ?? '', /terminal-says-hi/);
  assert.equal(tool.exitCode, 0);
  assert.match(texts(items).at(-1)!, /^Terminal exited with 0; truncated=false; output="terminal-says-hi"$/);
});

test('cancel: session/cancel ends the turn as interrupted', async () => {
  const f = fake();
  const { threadId } = thread(f);
  await runtime.sendMessage(threadId, { text: '[slow]' });
  await waitFor(async () => (await store.getItems(threadId)).some((i) => i.type === 'assistant'), 'streaming text');
  await runtime.interrupt(threadId);
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'interrupted');
  assert.ok(log(f).some((l) => l.kind === 'session/cancel'));
  // The process survived and serves the next turn in the same session.
  const next = await send(threadId, '[plain] still here');
  assert.deepEqual(texts(next), ['Echo: still here']);
  assert.equal(new Set(log(f).map((l) => l.pid)).size, 1);
});

test('cancel of an open approval answers cancelled', async () => {
  const f = fake();
  const { threadId, dir } = thread(f);
  await runtime.sendMessage(threadId, { text: 'Create the file please' });
  await waitFor(async () => (await store.getItems(threadId)).find((i) => i.type === 'tool' && i.approval?.state === 'pending'), 'an approval request');
  await runtime.interrupt(threadId);
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'interrupted');
  assert.deepEqual(log(f).find((l) => l.kind === 'permission')?.outcome, { outcome: 'cancelled' });
  assert.ok(!fs.existsSync(path.join(dir, 'fake-output.txt')));
});

test('a stuck agent is killed after the grace period; the session is reloaded without replaying history', async () => {
  const f = fake();
  const { threadId } = thread(f);
  const first = await send(threadId, '[plain] remember me');
  assert.deepEqual(texts(first), ['Echo: remember me']);
  await runtime.sendMessage(threadId, { text: '[slow] [stubborn]' });
  await waitFor(async () => (await lastTurn(threadId)).some((i) => i.type === 'assistant'), 'streaming text');
  const t0 = Date.now();
  await runtime.interrupt(threadId);
  await waitIdle(threadId);
  assert.ok(Date.now() - t0 < 5000);
  assert.equal(end(await lastTurn(threadId))?.status, 'interrupted');

  const after = await send(threadId, '[state]');
  assert.equal(end(after)?.status, 'completed');
  const pids = new Set(log(f).map((l) => l.pid));
  assert.equal(pids.size, 2, 'a new agent process was started');
  const load = log(f).find((l) => l.kind === 'session/load');
  assert.equal(load?.params.sessionId, store.threads.get(threadId)!.engineState?.acpSessionId);
  // History replayed by session/load is not added to the transcript again.
  const all = await store.getItems(threadId);
  assert.equal(all.filter((i) => i.type === 'assistant' && i.text === 'Echo: remember me').length, 1);
  assert.equal(all.filter((i) => i.type === 'user').length, 3);
  assert.ok(!after.some((i) => i.type === 'notice'), 'no context-reset notice after a successful load');
  assert.deepEqual(after.map((i) => i.type), ['user', 'assistant', 'turn_end']);
});

test('crash: the turn fails; the next one restarts the agent (new session + notice when it cannot load)', async () => {
  const f = fake();
  const { threadId } = thread(f);
  const crashed = await send(threadId, '[crash]');
  assert.equal(end(crashed)?.status, 'failed');
  assert.match(end(crashed)?.error ?? '', /exited with code 3/);
  const next = await send(threadId, '[plain] back');
  assert.equal(end(next)?.status, 'completed');
  assert.deepEqual(texts(next), ['Echo: back']);
  assert.ok(log(f).some((l) => l.kind === 'session/load'));

  // An agent that cannot load sessions starts over and says so.
  const bare = fake({ env: { FAKE_ACP_BARE: '1' } });
  const t2 = thread(bare);
  await send(t2.threadId, '[plain] one');
  const c2 = await send(t2.threadId, '[crash]');
  assert.equal(end(c2)?.status, 'failed');
  const after = await send(t2.threadId, '[plain] two');
  assert.equal(end(after)?.status, 'completed');
  const notice = after.find((i) => i.type === 'notice') as Extract<Item, { type: 'notice' }> | undefined;
  assert.equal(notice?.code, 'ACP_CONTEXT_RESET');
  assert.equal(log(bare).filter((l) => l.kind === 'session/new').length, 2);
  // The new session is given the conversation so far as a text record, in front of the message.
  assert.equal(log(bare).filter((l) => l.kind === 'handoff').length, 1);
  assert.notEqual(store.threads.get(t2.threadId)!.engineState?.acpSessionId, undefined);
});

// ───────────── agents nobody is using are stopped ─────────────

const MIN = 60_000;

test('idle: an agent that holds a conversation is stopped after a while and reopens its session on the next message', async () => {
  const f = fake();
  const { threadId } = thread(f);
  assert.deepEqual(texts(await send(threadId, '[plain] remember me')), ['Echo: remember me']);
  assert.ok(engine.running(f.provider.id), 'running after the turn');

  // Not long enough yet.
  engine.stopIdle(Date.now() + 5 * MIN);
  assert.ok(engine.running(f.provider.id), 'still there after five minutes');
  // Long enough.
  engine.stopIdle(Date.now() + 11 * MIN);
  await waitFor(() => !engine.running(f.provider.id), 'the idle agent to stop');
  await waitFor(() => (log(f).some((l) => l.kind === 'exit') || !engine.running(f.provider.id) ? true : undefined), 'the agent to exit');

  const next = await send(threadId, '[state]');
  assert.equal(end(next)?.status, 'completed');
  assert.equal(new Set(log(f).map((l) => l.pid)).size, 2, 'started again for the next message');
  const load = log(f).find((l) => l.kind === 'session/load');
  assert.equal(load?.params.sessionId, store.threads.get(threadId)!.engineState?.acpSessionId, 'the same session was reopened');
  assert.ok(!next.some((i) => i.type === 'notice'), 'nothing to tell the user: the agent remembers the conversation');
  const all = await store.getItems(threadId);
  assert.equal(all.filter((i) => i.type === 'assistant' && i.text === 'Echo: remember me').length, 1, 'the replayed history is not added again');
});

test('idle: an agent that could not reopen its session is left running while it holds a conversation', async () => {
  const bare = fake({ env: { FAKE_ACP_BARE: '1' } });
  const { threadId } = thread(bare);
  assert.equal(end(await send(threadId, '[plain] hello'))?.status, 'completed');
  engine.stopIdle(Date.now() + 24 * 60 * MIN);
  await sleep(150);
  assert.ok(engine.running(bare.provider.id), 'stopping it would cost the agent its memory of the conversation');
  // Once the conversation is gone, nothing holds it any more.
  await runtime.deleteThread(threadId);
  engine.stopIdle(Date.now() + MIN);
  await waitFor(() => !engine.running(bare.provider.id), 'the agent without conversations to stop');
});

test('idle: an agent started only to look at its account is stopped within a minute', async () => {
  const f = fake({ agent: 'opencode' });
  const c = ctl('opencode');
  const st = await c.refresh({ probe: true });
  assert.equal(st.login?.state, 'signed_in');
  assert.ok(engine.running(f.provider.id), 'the look started the agent');
  engine.stopIdle(Date.now() + 10_000);
  assert.ok(engine.running(f.provider.id), 'not within seconds: the user may be about to sign in or send something');
  engine.stopIdle(Date.now() + MIN);
  await waitFor(() => !engine.running(f.provider.id), 'the spare agent to stop');
  assert.equal(c.status().login?.state, 'signed_in', 'what was learned stays known');
  registry.remove(f.provider.id);
});

test('idle: an agent that is working, or waiting for the user, is never stopped', async () => {
  const f = fake();
  const { threadId } = thread(f);
  await runtime.sendMessage(threadId, { text: 'Create the file please' });
  await waitFor(async () => (await store.getItems(threadId)).find((i) => i.type === 'tool' && i.approval?.state === 'pending'), 'an approval request');
  engine.stopIdle(Date.now() + 24 * 60 * MIN);
  await sleep(150);
  assert.ok(engine.running(f.provider.id), 'waiting for the user is being in use');
  await runtime.interrupt(threadId);
  await waitIdle(threadId);
  // The idle clock starts when the work ends, not when it began.
  engine.stopIdle(Date.now() + 5 * MIN);
  assert.ok(engine.running(f.provider.id));
  engine.stopIdle(Date.now() + 11 * MIN);
  await waitFor(() => !engine.running(f.provider.id), 'the idle agent to stop');
});

test('model, thinking level and attachments are applied before prompting', async () => {
  const f = fake();
  const { threadId, dir } = thread(f);
  await send(threadId, '[plain] warm up'); // publishes the model list
  runtime.updateThread(threadId, { model: { providerId: f.provider.id, modelId: 'fake-flash' }, effort: 'high' });
  const png = path.join(dir, 'pic.png');
  fs.writeFileSync(png, Buffer.from('89504e470d0a1a0a', 'hex'));
  const doc = path.join(dir, 'notes.md');
  fs.writeFileSync(doc, '# notes\n');
  const items = await send(threadId, '[state]', [
    { id: 'a1', kind: 'image', name: 'pic.png', mediaType: 'image/png', size: 8, path: png },
    { id: 'a2', kind: 'file', name: 'notes.md', mediaType: 'text/markdown', size: 8, path: doc },
  ]);
  assert.deepEqual(texts(items), ['mode=default model=fake-flash thinking=high key=none blocks=text,image,resource_link']);
  const sets = log(f).filter((l) => l.kind === 'session/set_config_option').map((l) => [l.params.configId, l.params.value]);
  assert.deepEqual(sets, [
    ['model', 'fake-flash'],
    ['thinking', 'high'],
  ]);
  // Back to "default": the agent's own initial model and level are restored.
  runtime.updateThread(threadId, { model: { providerId: f.provider.id, modelId: 'default' }, effort: 'low' });
  const back = await send(threadId, '[state]');
  assert.match(texts(back)[0], /model=fake-pro thinking=low/);
});

test('legacy model lists (session/set_model) are published and applied', async () => {
  const f = fake({ env: { FAKE_ACP_LEGACY: '1' } });
  const { threadId } = thread(f);
  await send(threadId, '[plain] warm up');
  assert.deepEqual(
    registry.get(f.provider.id)!.models.map((m) => m.id),
    ['default', 'fake-pro', 'fake-flash'],
  );
  runtime.updateThread(threadId, { model: { providerId: f.provider.id, modelId: 'fake-flash' } });
  const items = await send(threadId, '[state]');
  assert.match(texts(items)[0], /model=fake-flash/);
  assert.ok(log(f).some((l) => l.kind === 'session/set_model' && l.params.modelId === 'fake-flash'));
});

test('refusal completes with a warning notice', async () => {
  const f = fake();
  const { threadId } = thread(f);
  const items = await send(threadId, '[refuse]');
  assert.equal(end(items)?.status, 'completed');
  const n = items.find((i) => i.type === 'notice') as Extract<Item, { type: 'notice' }>;
  assert.equal(n.level, 'warn');
  assert.equal(n.code, 'ACP_REFUSAL');
});

test('auth required: controller signed out, turn fails naming the agent; authenticate signs in', async () => {
  const f = fake({ agent: 'kimi', env: { FAKE_ACP_AUTH: 'required' } });
  const c = ctl('kimi');
  await manager.refresh();
  assert.equal(c.status().installed, true);
  assert.match(c.status().version ?? '', /^\d+\.\d+\.\d+/);
  assert.equal(c.status().path, process.execPath);

  const { threadId } = thread(f);
  const items = await send(threadId, '[plain] hello');
  const e = end(items)!;
  assert.equal(e.status, 'failed');
  assert.match(e.error ?? '', /^Kimi Code CLI is not signed in\./);
  const st = c.status();
  assert.equal(st.login?.state, 'signed_out');
  assert.equal(st.login?.method, 'Sign in with Fake · API key · Terminal login');

  const s2 = await manager.login('kimi', 'fake-oauth');
  assert.equal(s2.login?.state, 'signed_in');
  assert.equal(s2.login?.method, 'Sign in with Fake');
  assert.ok(log(f).some((l) => l.kind === 'authenticate' && l.methodId === 'fake-oauth'));
  const ok = await send(threadId, '[plain] hello again');
  assert.equal(end(ok)?.status, 'completed');

  const out = await manager.logout('kimi');
  assert.equal(out.login?.state, 'signed_out');
  assert.ok(log(f).some((l) => l.kind === 'logout'));
});

test('terminal sign-in runs the agent with the method arguments; refresh confirms it', async () => {
  const f = fake({ agent: 'gemini', env: { FAKE_ACP_AUTH: 'required' } });
  const c = ctl('gemini');
  const s = await manager.login('gemini', 'Terminal login');
  assert.equal(s.login?.state, 'pending');
  const opened = terminalsOpened.at(-1)!;
  assert.deepEqual(opened.args, [fakePath, '--login']);
  assert.equal(opened.env?.FAKE_ACP_LOGIN_ENV, 'from-method');
  assert.equal(opened.title, 'Gemini CLI sign-in');
  assert.ok(log(f).some((l) => l.kind === 'login'));
  await c.refresh();
  assert.equal(c.status().login?.state, 'signed_in');
  const { threadId } = thread(f);
  const items = await send(threadId, '[plain] signed in');
  assert.equal(end(items)?.status, 'completed');
});

test('a provider API key signs the agent in through its API-key method', async () => {
  const f = fake({ env: { FAKE_ACP_AUTH: 'required' }, apiKey: 'sk-test-123' });
  const { threadId } = thread(f);
  const items = await send(threadId, '[state]');
  assert.equal(end(items)?.status, 'completed');
  assert.match(texts(items)[0], /key=set/);
  assert.ok(log(f).some((l) => l.kind === 'authenticate' && l.methodId === 'fake-key' && l.hasKey));

  // Without a key or a runtime controller the error tells the user to sign in on the command line.
  const g = fake({ env: { FAKE_ACP_AUTH: 'required' } });
  const t2 = thread(g);
  const failed = await send(t2.threadId, '[plain] x');
  assert.match(end(failed)?.error ?? '', /is not signed in\. Sign in with fake-\d+'s own command line/);
});

test('missing command: clear install hint; unknown agents report not installed', async () => {
  const p = registry.create({ type: 'acp', name: 'ghost', acp: { agent: 'qwen', command: 'definitely-not-a-real-agent-cli', args: ['--acp'] } });
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  const { thread: th } = runtime.createSession(ws.id, { model: { providerId: p.id, modelId: 'default' } });
  const items = await send(th.id, 'hello');
  assert.equal(end(items)?.status, 'failed');
  assert.match(end(items)?.error ?? '', /Qwen Code is not installed: `definitely-not-a-real-agent-cli` was not found\. Install it with `npm i -g @qwen-code\/qwen-code`/);
  const st = await ctl('qwen').refresh();
  assert.equal(st.installed, false);
  assert.equal(st.installHint, 'npm i -g @qwen-code/qwen-code');
});

test('dispose closes the agent session', async () => {
  const f = fake();
  const { threadId } = thread(f);
  await send(threadId, '[plain] bye');
  const sid = store.threads.get(threadId)!.engineState?.acpSessionId;
  await runtime.deleteThread(threadId);
  await waitFor(() => log(f).some((l) => l.kind === 'session/close' && l.params.sessionId === sid), 'session/close');
});

// ───────────── message shapes recorded from real agents ─────────────

test('opencode shapes: bare tool names become file / command titles, a diff is worked out, exit codes are read', async () => {
  const f = fake();
  const { threadId, dir } = thread(f, { mode: 'full' });
  await runtime.sendMessage(threadId, { text: '[oc-tools] write and run' });
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'completed', JSON.stringify(end(items)));
  const [write, shell, grep] = tools(items);

  assert.equal(write.kind, 'edit');
  assert.equal(write.title, 'notes.txt');
  assert.deepEqual(write.input, { path: 'notes.txt', content: 'one\ntwo\n' });
  assert.equal(write.diffs?.length, 1, 'opencode sends no diff for write; one is worked out from the file');
  assert.equal(write.diffs![0].kind, 'add');
  assert.equal(write.diffs![0].added, 2);
  assert.equal(write.diffs![0].path, path.join(dir, 'notes.txt'));

  assert.equal(shell.kind, 'shell');
  assert.equal(shell.title, 'type notes.txt');
  assert.equal(shell.exitCode, 1);
  assert.equal(shell.status, 'failed', 'a command that returned non-zero reads as failed');

  assert.equal(grep.kind, 'search');
  assert.equal(grep.title, 'two');

  const th = store.threads.get(threadId)!;
  assert.equal(th.stats.added, 2);
  assert.equal(th.stats.removed, 0);
  assert.equal(th.stats.contextTokens, 12393);
  assert.equal(th.stats.contextWindow, 1048576);
  // The conversation left the model to the agent: the footer names the one that answered.
  assert.equal(end(items)?.model, 'Fake Pro');
});

test('Kimi Code shapes: the write that went through us shows its diff once; usage sent after the answer still counts', async () => {
  const f = fake();
  const { threadId, dir } = thread(f, { mode: 'full' });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'alpha\n');
  await runtime.sendMessage(threadId, { text: '[kimi-write] write it' });
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'completed', JSON.stringify(end(items)));
  const [write, shell] = tools(items);

  assert.equal(write.title, 'notes.txt');
  assert.equal(write.status, 'completed');
  assert.equal(write.diffs?.length, 1);
  assert.equal(write.diffs![0].kind, 'update');
  assert.equal(write.diffs![0].added, 1);
  assert.equal(write.diffs![0].removed, 0);
  assert.equal(write.output, 'Wrote 11 bytes to notes.txt');

  assert.equal(shell.title, 'cat notes.txt');
  assert.equal(shell.status, 'completed');

  const th = store.threads.get(threadId)!;
  assert.equal(th.stats.added, 1, 'counted once, not again for the row');
  assert.equal(th.stats.contextTokens, 13422, 'the usage update that followed the answer was not dropped');
  assert.equal(th.stats.contextWindow, 600000);
});

test('Kimi Code shapes: the approval card already names the file and shows what will change', async () => {
  const f = fake();
  const { threadId, dir } = thread(f, { mode: 'ask' });
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'alpha\n');
  await runtime.sendMessage(threadId, { text: '[kimi-write] write it' });
  // Before approval Kimi has only shown the arguments as text; they are read from there.
  const asked = await answer(threadId, 'allow', 'approve_once');
  assert.equal(asked.title, 'notes.txt');
  assert.equal(asked.approval?.kind, 'edit');
  assert.deepEqual(asked.input, { content: 'alpha\nbeta\n', path: 'notes.txt' });
  assert.equal(asked.diffs?.length, 1, 'the card shows the proposed change');
  assert.equal(asked.diffs![0].kind, 'update');
  assert.equal(asked.diffs![0].added, 1);
  assert.equal(asked.diffs![0].removed, 0);
  assert.equal(asked.output, 'Requesting approval to Writing notes.txt');
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'completed', JSON.stringify(end(items)));
  const [write] = tools(items);
  assert.equal(write.approval?.state, 'approved');
  assert.equal(write.diffs?.length, 1);
  assert.equal(write.diffs![0].added, 1);
  assert.equal(fs.readFileSync(path.join(dir, 'notes.txt'), 'utf8'), 'alpha\nbeta\n');
  assert.equal(store.threads.get(threadId)!.stats.added, 1);
});

test('row titles, exit codes and argument-derived edits', () => {
  assert.equal(rowTitle('shell', { agentTitle: 'Running: ls -la', rawInput: { command: 'ls -la' }, paths: [] }), 'ls -la');
  assert.equal(rowTitle('shell', { agentTitle: 'Running: ls -la', rawInput: undefined, paths: [] }), 'Running: ls -la');
  assert.equal(rowTitle('edit', { agentTitle: 'Editing src/a.ts', rawInput: {}, paths: ['src/a.ts'] }), 'src/a.ts');
  assert.equal(rowTitle('read', { agentTitle: 'read', name: 'read', rawInput: { filePath: 'b.md' }, paths: [] }), 'b.md');
  assert.equal(rowTitle('search', { agentTitle: 'grep', name: 'grep', rawInput: { pattern: 'TODO', path: 'src' }, paths: ['src'] }), 'TODO');
  assert.equal(rowTitle('fetch', { agentTitle: 'Fetching the changelog', rawInput: { url: 'https://example.com' }, paths: [] }), 'Fetching the changelog');
  assert.equal(rowTitle('other', { agentTitle: '', name: 'todo', rawInput: {}, paths: [] }), 'todo');
  // Nothing to go by yet: the agent's own word stays, rather than our name for the kind.
  assert.equal(rowTitle('edit', { agentTitle: 'Write', name: 'edit', rawInput: undefined, paths: [] }), 'Write');

  assert.deepEqual(argumentsFromText('{"content": "x", "path": "a.txt"}'), { content: 'x', path: 'a.txt' });
  assert.equal(argumentsFromText('Wrote 12 bytes to a.txt'), undefined);
  assert.equal(argumentsFromText('{}'), undefined);
  assert.equal(argumentsFromText('{not json}'), undefined);

  assert.equal(exitCodeOf({ exitCode: 3 }), 3);
  assert.equal(exitCodeOf({ metadata: { exit: 0 } }), 0);
  assert.equal(exitCodeOf({ metadata: { truncated: false } }), undefined);
  assert.equal(exitCodeOf('Wrote 11 bytes'), undefined);

  assert.deepEqual(inputEdit({ path: 'a', old_string: 'x', new_string: 'y' }), { oldText: 'x', newText: 'y' });
  assert.deepEqual(inputEdit({ filePath: 'a', oldString: 'x', newString: 'y' }), { oldText: 'x', newText: 'y' });
  assert.deepEqual(inputEdit({ path: 'a', content: 'z' }), { oldText: null, newText: 'z' });
  assert.equal(inputEdit({ command: 'ls' }), undefined);
});

test('a provider key reaches each agent the way that agent takes it', () => {
  // Qwen Code and Gemini CLI read their key, endpoint and model from the environment.
  const qwen = launchConfig({ acp: { agent: 'qwen', command: 'qwen', args: ['--acp'] }, apiKey: 'k-1', baseUrl: 'https://api.example.com/v1', defaultModel: 'qwen3-coder' });
  assert.deepEqual(qwen.env, { OPENAI_API_KEY: 'k-1', OPENAI_BASE_URL: 'https://api.example.com/v1', OPENAI_MODEL: 'qwen3-coder' });
  const gemini = launchConfig({ acp: { agent: 'gemini', command: 'gemini', args: ['--acp'], env: { GEMINI_MODEL: 'by-hand' } }, apiKey: 'k-2', defaultModel: 'gemini-3-pro' });
  assert.deepEqual(gemini.env, { GEMINI_API_KEY: 'k-2', GEMINI_MODEL: 'by-hand' }, 'variables written by hand win');
  // Without a key, and for agents with their own account configuration, nothing is added.
  assert.equal(launchConfig({ acp: { agent: 'qwen', command: 'qwen', args: ['--acp'] } }).env, undefined);
  assert.equal(launchConfig({ acp: { agent: 'kimi', command: 'kimi', args: ['acp'] }, apiKey: 'k-3' }).env, undefined);
  assert.equal(launchConfig({ acp: { agent: 'qwen', command: 'qwen', args: ['--acp'] }, apiKey: 'k', defaultModel: 'default' }).env?.OPENAI_MODEL, undefined);

  // Gemini CLI 0.70: a key goes in `_meta`; a custom endpoint goes through its gateway method.
  const geminiMethods = [
    { id: 'oauth-personal', name: 'Log in with Google' },
    { id: 'gemini-api-key', name: 'Gemini API key', _meta: { 'api-key': { provider: 'google' } } },
    { id: 'gateway', name: 'AI API Gateway', _meta: { gateway: { protocol: 'google', restartRequired: 'false' } } },
  ];
  assert.deepEqual(keyAuth(geminiMethods, { apiKey: 'k' }, 'gemini')?.params, { methodId: 'gemini-api-key', _meta: { 'api-key': 'k' } });
  assert.deepEqual(keyAuth(geminiMethods, { apiKey: 'k', baseUrl: 'https://gw.example.com' }, 'gemini')?.params, { methodId: 'gateway', _meta: { 'api-key': 'k', gateway: { baseUrl: 'https://gw.example.com' } } });
  assert.equal(keyAuth(geminiMethods, {}, 'gemini'), undefined);
  // Qwen Code 0.28: the only method reads OPENAI_API_KEY from the environment; it just gets selected.
  const qwenMethods = [{ id: 'openai', name: 'Use OpenAI API key', description: 'Requires setting the `OPENAI_API_KEY` environment variable', _meta: { type: 'terminal', args: ['--auth-type=openai'] } }];
  assert.deepEqual(keyAuth(qwenMethods, { apiKey: 'k', baseUrl: 'https://api.example.com/v1' }, 'qwen')?.params, { methodId: 'openai' });
  // An agent with only an account login is not handed a key.
  assert.equal(keyAuth([{ id: 'login', type: 'terminal', name: 'Login with Kimi account' }], { apiKey: 'k' }, 'kimi'), undefined);
});

test('the protocol trace never contains credentials', () => {
  const sent = redactForTrace({ method: 'authenticate', params: { methodId: 'gemini-api-key', _meta: { 'api-key': 'sk-secret', gateway: { baseUrl: 'https://gw' } } } }, true) as any;
  assert.equal(sent.params._meta, '[redacted]');
  const got = redactForTrace({ result: { usage: { inputTokens: 12, outputTokens: 3 }, authMethods: [{ id: 'k', _meta: { 'api-key': { provider: 'x' } } }], accessToken: 'abc', env: { A: 'b' }, text: 'x'.repeat(700) } }) as any;
  assert.equal(got.result.usage.inputTokens, 12, 'token counts stay readable');
  assert.equal(got.result.authMethods[0]._meta['api-key'], '[redacted]');
  assert.equal(got.result.accessToken, '[redacted]');
  assert.equal(got.result.env, '[redacted]');
  assert.ok(got.result.text.length < 700 && got.result.text.includes('700 chars'));
  assert.ok(!JSON.stringify([sent, got]).includes('sk-secret'));
});

test('Qwen Code shapes: plain command output, no result dump beside a diff, tokens from _meta', async () => {
  const f = fake();
  const { threadId } = thread(f, { mode: 'full' });
  await runtime.sendMessage(threadId, { text: '[qwen-tools] go' });
  await waitIdle(threadId);
  const items = await lastTurn(threadId);
  assert.equal(end(items)?.status, 'completed', JSON.stringify(end(items)));
  const [write, shell] = tools(items);
  assert.equal(write.title, 'notes.txt');
  assert.equal(write.diffs?.length, 1);
  assert.equal(write.diffs![0].added, 2);
  assert.equal(write.output, undefined, 'the result object only repeats the diff');
  assert.equal(shell.title, 'echo hi');
  assert.equal(shell.output, 'hi', "the command's own output, not the agent's report about the run");
  assert.equal(shell.exitCode, 0);
  assert.equal(shell.status, 'completed');
  const usage = end(items)?.usage;
  assert.equal(usage?.inputTokens, 1200);
  assert.equal(usage?.outputTokens, 12);
  assert.equal(usage?.cachedTokens, 400);
  assert.equal(store.threads.get(threadId)!.stats.added, 2);

  assert.equal(commandOutput({ type: 'shell_result', output: 'a', error: 'boom' }), 'a\nboom');
  assert.equal(commandOutput({ output: 'a' }), undefined, 'not a command result');
  assert.equal(commandOutput('text'), undefined);
  assert.deepEqual(usageFromMeta({ usage: { inputTokens: 5, outputTokens: 2, thoughtTokens: 1 } }), { inputTokens: 5, outputTokens: 2, cachedTokens: undefined, reasoningTokens: 1 });
  assert.equal(usageFromMeta({ toolName: 'x' }), undefined);
  assert.equal(usageFromMeta(undefined), undefined);
});

test('an agent that will not switch to its permissive modes (untrusted folder) still works under Full access and Auto', async () => {
  const f = fake({ env: { FAKE_ACP_UNTRUSTED: '1' } });

  // Full access: the agent keeps asking; each question is answered "this once" here. Answering
  // "always" would make this agent fail the step.
  const full = thread(f, { mode: 'full' });
  const first = await send(full.threadId, 'Create the file please');
  assert.equal(end(first)?.status, 'completed');
  assert.equal(tools(first)[0].status, 'completed', tools(first)[0].output);
  assert.equal(tools(first)[0].approval, undefined);
  assert.ok(fs.existsSync(path.join(full.dir, 'fake-output.txt')));
  assert.ok(!first.some((i) => i.type === 'notice'), 'nothing to warn of: the conversation behaves the same');
  await send(full.threadId, '[plain] again');
  const asked = log(f).filter((l) => l.kind === 'session/set_mode' && l.params.modeId === 'yolo');
  assert.equal(asked.length, 1, 'a refused mode is not asked for again on every message');

  // Auto: edits inside the workspace are approved here without a card.
  const auto = thread(f, { mode: 'auto' });
  const edited = await send(auto.threadId, 'Create the file please');
  assert.equal(end(edited)?.status, 'completed');
  assert.equal(tools(edited)[0].status, 'completed', tools(edited)[0].output);
  assert.equal(tools(edited)[0].approval, undefined);
  assert.ok(!edited.some((i) => i.type === 'notice'));
});
