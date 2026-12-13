import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, Provider, Thread, ToolItem } from '../shared/types.ts';
import { codexVersion } from '../server/engines/codex/binary.ts';
import { createCodexRuntime } from '../server/engines/codex/engine.ts';
import type { CodexController, CodexEngine } from '../server/engines/codex/engine.ts';
import { displayCommand, fileDiffs, rateLimitWindows, windowName } from '../server/engines/codex/mapper.ts';
import { EngineManager } from '../server/engines/manager.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Runs the real Codex engine, Runtime and Store against tests/fake-codex-app-server.mjs.

const FAKE = path.join(import.meta.dirname, 'fake-codex-app-server.mjs');

let tmp: string;
let codexHome: string;
let logFile: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let manager: EngineManager;
let engine: CodexEngine;
let controller: CodexController;

interface LogEntry {
  pid: number;
  kind: 'start' | 'in' | 'reply' | 'protocol-error';
  method?: string;
  id?: string | number;
  params?: any;
  result?: any;
  argv?: string[];
  env?: Record<string, string | null>;
}

function readLog(): LogEntry[] {
  try {
    return fs
      .readFileSync(logFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as LogEntry);
  } catch {
    return [];
  }
}

const calls = (method: string, from = 0) => readLog().slice(from).filter((e) => e.kind === 'in' && e.method === method);

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-codex-test-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  codexHome = path.join(tmp, 'codex-home');
  fs.mkdirSync(codexHome, { recursive: true });
  // What CC Switch leaves in ~/.codex/config.toml: everything here must be neutralised for the official login.
  fs.writeFileSync(
    path.join(codexHome, 'config.toml'),
    [
      'model_provider = "custom"',
      'model = "kimi-k3.1-pro"',
      'model_reasoning_effort = "max"',
      `model_catalog_json = ${JSON.stringify(path.join(codexHome, 'cc-switch-model-catalog.json'))}`,
      'model_context_window = 1000000',
      'model_auto_compact_token_limit = 900000',
      'notify = ["notifier.exe", "--done"]',
      'shell_environment_policy.exclude = ["EXISTING_*"]',
      'profile = "work"',
      '[profiles.work]',
      'model_provider = "custom"',
      'model = "work-default"',
      'model_catalog_json = "work-catalog.json"',
      'notify = ["work-notifier"]',
      'shell_environment_policy.exclude = ["WORK_ONLY"]',
      '',
      '[model_providers.custom]',
      'name = "custom"',
      'base_url = "https://relay.example.test/v1"',
      '',
    ].join('\n'),
  );
  // Codex's own cache of the account's model list (fields it lacks come from the bundled catalog).
  fs.writeFileSync(
    path.join(codexHome, 'models_cache.json'),
    JSON.stringify({
      fetched_at: '2026-11-01T00:00:00Z',
      client_version: '0.170.0',
      models: [
        { slug: 'gpt-fake-1', display_name: 'GPT Fake 1', visibility: 'list', priority: 1 },
        { slug: 'gpt-fake-cached', display_name: 'Cached', visibility: 'list', priority: 2, context_window: 99000 },
      ],
    }),
  );
  logFile = path.join(tmp, 'fake-codex.log');
  process.env.FAKE_CODEX_LOG = logFile;
  process.env.OPENAI_API_KEY = 'sk-should-not-reach-codex';

  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, codex: { home: codexHome, path: '' }, externalRuntimes: ['codex'] });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  manager = new EngineManager(store);
  ({ engine, controller } = createCodexRuntime({ runtime, manager }, { binary: FAKE }));
  runtime.registerEngine(engine);
  manager.register(controller);
});

after(async () => {
  await runtime.shutdown();
  await store.flush();
  await registry.flush();
  delete process.env.FAKE_CODEX_LOG;
  delete process.env.OPENAI_API_KEY;
  // Windows may still hold a handle for a moment after the fake processes exit.
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch (e) {
    console.warn(`could not remove ${tmp}: ${(e as Error).message}`);
  }
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 10_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await sleep(15);
  }
}

async function waitIdle(threadId: string, timeoutMs = 15_000): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await sleep(10);
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > timeoutMs) throw new Error('turn did not finish in time');
    await sleep(15);
  }
}

function official(): Provider {
  const p = registry.list().find((x) => x.type === 'codex' && x.official);
  assert.ok(p, 'the builtin Codex provider should exist');
  return p;
}

function newThread(opts: { providerId?: string; modelId?: string; permissionMode?: Thread['permissionMode']; effort?: string } = {}): Thread {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, {
    model: { providerId: opts.providerId ?? official().id, modelId: opts.modelId ?? 'gpt-fake-1' },
    permissionMode: opts.permissionMode ?? 'auto',
    effort: opts.effort,
  });
  return thread;
}

async function items(threadId: string): Promise<Item[]> {
  return store.getItems(threadId);
}

function turnEnd(list: Item[]): Extract<Item, { type: 'turn_end' }> {
  const ends = list.filter((i): i is Extract<Item, { type: 'turn_end' }> => i.type === 'turn_end');
  assert.ok(ends.length, 'turn should have ended');
  return ends[ends.length - 1];
}

async function pendingApproval(threadId: string): Promise<ToolItem> {
  return until(async () => (await items(threadId)).find((i): i is ToolItem => i.type === 'tool' && i.approval?.state === 'pending'), 'an approval request');
}

// ───────────── pure helpers ─────────────

test('mapper: windows, diffs and command display', () => {
  assert.equal(windowName(300), '5h');
  assert.equal(windowName(10_080), 'wk');
  assert.equal(windowName(90), '90m');
  assert.equal(windowName(43_200), '30d');
  const w = rateLimitWindows([{ limitId: 'codex', limitName: null, primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1_800_000_000 }, secondary: null }]);
  assert.deepEqual(w, [{ window: '5h', usedPercent: 12, resetsAt: 1_800_000_000_000, label: '5-hour limit' }]);
  const d = fileDiffs([
    { path: 'a.txt', kind: { type: 'add' }, diff: 'x\ny\n' },
    { path: 'b.txt', kind: { type: 'update', move_path: 'c.txt' }, diff: '@@ -1 +1 @@\n-old\n+new\n' },
    { path: 'd.txt', kind: { type: 'delete' }, diff: 'gone\n' },
  ]);
  assert.deepEqual(
    d.map((x) => [x.path, x.kind, x.added, x.removed, x.movedFrom]),
    [
      ['a.txt', 'add', 2, 0, undefined],
      ['c.txt', 'move', 1, 1, 'b.txt'],
      ['d.txt', 'delete', 0, 1, undefined],
    ],
  );
  assert.equal(displayCommand(`"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -Command 'Get-ChildItem -Force'`), 'Get-ChildItem -Force');
  assert.equal(displayCommand(`/bin/bash -lc 'ls -la'`), 'ls -la');
  assert.equal(displayCommand('git status'), 'git status');
});

test('mapper: file headers do not hide content starting with repeated plus/minus signs', () => {
  const hunk = '@@ -1,2 +1,2 @@\n--- old\n----\n+++ new\n++++\n';
  for (const prefix of ['', '--- a/t\n+++ b/t\n', 'diff --git a/t b/t\n--- a/t\n+++ b/t\n']) {
    const [d] = fileDiffs([{ path: 't', kind: { type: 'update', move_path: null }, diff: prefix + hunk }]);
    assert.deepEqual([d.added, d.removed], [2, 2]);
  }
  assert.equal(fileDiffs([{ path: 't', kind: { type: 'add' }, diff: '--- a heading\nhello\n' }])[0].added, 2);
  assert.equal(fileDiffs([{ path: 't', kind: { type: 'delete' }, diff: '--- heading\n+++ text\n' }])[0].removed, 2);
});

test('version: a nonstandard version is probed once until the executable changes', async () => {
  const file = path.join(tmp, 'version.mjs');
  const log = path.join(tmp, 'version-count');
  const record = `import fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(log)}, 'x');`;
  fs.writeFileSync(file, `${record} console.log('nightly');`);
  const cli = { file: process.execPath, prefix: [file], resolved: file };
  assert.deepEqual(await Promise.all([codexVersion(cli), codexVersion(cli)]), [undefined, undefined]);
  assert.equal(await codexVersion(cli), undefined);
  assert.equal(fs.readFileSync(log, 'utf8'), 'x');
  fs.writeFileSync(file, `${record} console.log('codex-cli 9.8.7');`);
  fs.utimesSync(file, 1, 1);
  assert.equal(await codexVersion(cli), '9.8.7');
  assert.equal(fs.readFileSync(log, 'utf8'), 'xx');
});

// ───────────── controller ─────────────

test('controller: status, account, models, rate limits and launch overrides', async () => {
  const st = await controller.refresh();
  assert.equal(st.installed, true);
  assert.equal(st.version, '0.170.0-fake');
  assert.equal(st.path, FAKE);
  assert.deepEqual(st.login, { state: 'signed_in', account: 'dev@example.com', plan: 'pro', method: 'chatgpt' });
  assert.deepEqual(
    st.rateLimits?.map((w) => [w.window, w.usedPercent, w.label]),
    [
      ['5h', 42.5, '5-hour limit'],
      ['wk', 10, 'Weekly limit'],
    ],
  );
  assert.ok(st.rateLimits![0].resetsAt! > Date.now() && st.rateLimits![0].resetsAt! < Date.now() + 2 * 3600_000, 'resetsAt is in milliseconds');
  const summary = runtime.usage.summary();
  assert.equal(summary.source, 'codex');
  assert.equal(summary.weekPercent, 10);

  const p = official();
  assert.deepEqual(
    p.models.map((m) => m.id),
    ['gpt-fake-1', 'gpt-fake-mini'],
  );
  const m = p.models[0];
  assert.equal(m.name, 'GPT Fake 1');
  assert.deepEqual(m.efforts, ['low', 'medium', 'high']);
  assert.equal(m.defaultEffort, 'medium');
  assert.equal(m.vision, true);
  assert.equal(m.fast, true);
  assert.equal(m.family, 'gpt');
  assert.equal(m.profile, 'codex');
  assert.equal(m.contextWindow, 258400);
  assert.equal(p.models[1].vision, false);
  assert.equal(p.models[1].fast, false);

  const start = readLog().find((e) => e.kind === 'start' && e.argv?.[0] === 'app-server' && e.argv.includes('model_provider="openai"'));
  assert.ok(start, 'the official app-server should have been started');
  const argv = start.argv!;
  const flags = argv.filter((_, i) => argv[i - 1] === '-c');
  assert.ok(flags.includes('model_provider="openai"'));
  assert.ok(flags.includes('notify=[]'), 'the user notify hook is disabled');
  assert.ok(flags.includes('model="gpt-fake-1"'), 'the third-party default model is replaced');
  const catalogFlag = flags.find((f) => f.startsWith('model_catalog_json='));
  assert.ok(catalogFlag, 'the CC Switch model catalog is replaced');
  for (const flag of ['model_provider="openai"', 'model="gpt-fake-1"', 'notify=[]', catalogFlag]) {
    assert.ok(flags.includes(`profiles.work.${flag}`), `missing profile override: ${flag}`);
  }
  const catalogFile = JSON.parse(catalogFlag.slice('model_catalog_json='.length));
  const written = JSON.parse(fs.readFileSync(catalogFile, 'utf8')).models;
  assert.deepEqual(
    written.map((x: any) => [x.slug, x.context_window]),
    [
      ['gpt-fake-1', 258400],
      ['gpt-fake-cached', 99000],
    ],
    'the account’s cached list is used, completed from the bundled catalog',
  );
  assert.equal(start.env?.CODEX_HOME, codexHome);
  assert.equal(start.env?.OPENAI_API_KEY, null, 'API keys in the environment are not passed to the ChatGPT login');
  const init = calls('initialize').find((e) => e.pid === start.pid)!;
  assert.equal(init.params.clientInfo.name, 'super_codex');
  assert.equal(init.params.clientInfo.title, 'Super Codex');
  assert.ok(init.params.clientInfo.version);
  assert.ok(calls('initialized').some((e) => e.pid === start.pid), 'initialized notification sent');
  assert.ok(!readLog().some((e) => e.kind === 'protocol-error'), 'no "jsonrpc" field on the wire');
});

test('controller: logout, device code, cancel, browser login', async () => {
  let st = await controller.logout!();
  assert.equal(st.login?.state, 'signed_out');
  assert.equal(st.rateLimits, undefined);

  st = await controller.login!('device');
  assert.deepEqual(st.login, { state: 'pending', method: 'device', authUrl: 'https://auth.example.test/device', userCode: 'ABCD-1234' });
  st = await controller.cancelLogin!();
  assert.equal(st.login?.state, 'signed_out');
  assert.ok(calls('account/login/cancel').some((e) => e.params.loginId === 'login-device'));
  await sleep(60); // the cancellation's login/completed must not turn into an error
  assert.equal(controller.status().login?.state, 'signed_out');

  const events: string[] = [];
  const off = store.bus.on((ev) => {
    if (ev.t === 'engines') events.push(ev.engines.find((e) => e.id === 'codex')?.login?.state ?? '');
  });
  st = await controller.login!();
  assert.equal(st.login?.state, 'pending');
  assert.equal(st.login?.authUrl, 'https://auth.example.test/oauth/authorize?state=xyz');
  assert.ok(calls('account/login/start').some((e) => e.params.type === 'chatgpt'));
  st = await until(() => (controller.status().login?.state === 'signed_in' ? controller.status() : undefined), 'login completion');
  assert.equal(st.login?.account, 'dev@example.com');
  await until(() => controller.status().rateLimits?.length, 'rate limits after login');
  off();
  assert.ok(events.includes('pending') && events.includes('signed_in'), `status changes are broadcast: ${events}`);
});

// ───────────── turns ─────────────

let demoThread: Thread;

test('turn: full demo with command approval allowed', async () => {
  const th = newThread({ permissionMode: 'auto', effort: 'high' });
  demoThread = th;
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'Please run the demo' });
  const tool = await pendingApproval(th.id);
  assert.equal(tool.kind, 'shell');
  assert.equal(tool.title, 'echo hello-from-fake');
  assert.equal(tool.approval?.kind, 'command');
  assert.equal(tool.approval?.reason, 'Needs to run outside the sandbox');
  assert.equal(store.threads.get(th.id)!.status, 'waiting');
  await runtime.resolveApproval(th.id, tool.approval!.id, { decision: 'allow' });
  await waitIdle(th.id);

  const list = await items(th.id);
  assert.equal(turnEnd(list).status, 'completed', JSON.stringify(turnEnd(list)));
  const reasoning = list.find((i) => i.type === 'reasoning');
  assert.ok(reasoning?.type === 'reasoning');
  assert.equal(reasoning.text, 'Thinking about the task\n\nSecond thought');
  assert.equal(reasoning.streaming, false);
  assert.ok(typeof reasoning.durationMs === 'number');
  const assistants = list.filter((i): i is Extract<Item, { type: 'assistant' }> => i.type === 'assistant');
  assert.deepEqual(
    assistants.map((a) => [a.text, a.phase, a.streaming]),
    [
      ['I will run a command.', 'commentary', false],
      ['Done: created notes.txt', 'final', false],
    ],
  );
  const shell = list.find((i): i is ToolItem => i.type === 'tool' && i.kind === 'shell')!;
  assert.equal(shell.name, 'shell');
  assert.equal(shell.status, 'completed');
  assert.equal(shell.output, 'hello-from-fake\n');
  assert.equal(shell.exitCode, 0);
  assert.equal(shell.durationMs, 12);
  assert.equal(shell.approval?.state, 'approved');
  const patch = list.find((i): i is ToolItem => i.type === 'tool' && i.kind === 'patch')!;
  assert.equal(patch.name, 'apply_patch');
  assert.equal(patch.status, 'completed');
  assert.equal(patch.title, 'notes.txt, src/app.js');
  assert.deepEqual(
    patch.diffs!.map((d) => [path.basename(d.path), d.kind, d.added, d.removed]),
    [
      ['notes.txt', 'add', 2, 0],
      ['app.js', 'update', 1, 1],
    ],
  );
  assert.match(patch.diffs![1].diff, /^--- .*app\.js\n\+\+\+ .*app\.js\n@@ -1,2 \+1,2 @@/);
  const todos = list.filter((i) => i.type === 'todo');
  assert.equal(todos.length, 1, 'plan updates edit one checklist in place');
  assert.ok(todos[0].type === 'todo');
  assert.deepEqual(
    todos[0].todos,
    [
      { text: 'Run the command', status: 'completed' },
      { text: 'Write notes', status: 'completed' },
    ],
  );
  assert.equal(todos[0].explanation, 'Two steps');

  const t = store.threads.get(th.id)!;
  assert.equal(t.status, 'idle');
  assert.equal(t.stats.inputTokens, 1200, 'repeated token events are counted once');
  assert.equal(t.stats.outputTokens, 80);
  assert.equal(t.stats.cachedTokens, 200);
  assert.equal(t.stats.reasoningTokens, 30);
  assert.equal(t.stats.contextTokens, 1280);
  assert.equal(t.stats.contextWindow, 258400);
  assert.equal(t.stats.added, 3);
  assert.equal(t.stats.removed, 1);
  assert.equal(typeof t.engineState?.codexThreadId, 'string');
  assert.equal(t.engineState?.codexProviderKey, 'openai');
  assert.equal(controller.status().rateLimits?.[0].usedPercent, 50, 'account/rateLimits/updated is applied');

  const ts = calls('thread/start', from);
  assert.equal(ts[0].params.modelProvider, 'openai');
  assert.equal(ts.length, 1);
  assert.equal(ts[0].params.cwd, store.workspaces.get(th.workspaceId)!.path);
  assert.equal(ts[0].params.approvalPolicy, 'on-request');
  assert.equal(ts[0].params.sandbox, 'workspace-write');
  assert.equal(ts[0].params.approvalsReviewer, 'user');
  assert.equal(ts[0].params.model, 'gpt-fake-1');
  assert.deepEqual(ts[0].params.config, { model_context_window: 258400, model_auto_compact_token_limit: 232560 }, 'the 1M window from config.toml is overridden per thread');
  const turn = calls('turn/start', from)[0].params;
  assert.deepEqual(turn.input, [{ type: 'text', text: 'Please run the demo', text_elements: [] }]);
  assert.equal(turn.threadId, t.engineState?.codexThreadId);
  assert.equal(turn.model, 'gpt-fake-1');
  assert.equal(turn.effort, 'high');
  assert.equal(turn.summary, 'auto');
  assert.equal(turn.approvalPolicy, 'on-request');
  assert.equal(turn.sandboxPolicy.type, 'workspaceWrite');
  assert.equal(turn.serviceTier, undefined);
  const reply = readLog()
    .slice(from)
    .find((e) => e.kind === 'reply');
  assert.deepEqual(reply?.result, { decision: 'accept' });
});

for (const [decision, wire] of [
  ['deny', 'decline'],
  ['allow_session', 'acceptForSession'],
] as const) {
  test(`turn: approval answered "${decision}" → ${wire}`, async () => {
    const th = newThread({ permissionMode: 'ask' });
    if (decision === 'allow_session') runtime.updateThread(th.id, { fast: true });
    const img = path.join(tmp, 'shot.png');
    fs.writeFileSync(img, 'png');
    const from = readLog().length;
    await runtime.sendMessage(th.id, {
      text: 'Demo with attachments',
      attachments: [
        { id: 'a1', kind: 'image', name: 'shot.png', mediaType: 'image/png', size: 3, path: img },
        { id: 'a2', kind: 'file', name: 'spec.md', mediaType: 'text/markdown', size: 10, path: path.join(tmp, 'spec.md') },
      ],
    });
    const tool = await pendingApproval(th.id);
    await runtime.resolveApproval(th.id, tool.approval!.id, { decision });
    await waitIdle(th.id);
    const list = await items(th.id);
    assert.equal(turnEnd(list).status, 'completed');
    const shell = list.find((i): i is ToolItem => i.type === 'tool' && i.kind === 'shell')!;
    assert.equal(shell.status, decision === 'deny' ? 'declined' : 'completed');
    assert.equal(shell.approval?.state, decision === 'deny' ? 'denied' : 'approved');
    const reply = readLog()
      .slice(from)
      .find((e) => e.kind === 'reply');
    assert.deepEqual(reply?.result, { decision: wire });
    assert.equal(calls('thread/start', from)[0].params.approvalPolicy, 'untrusted');
    const turn = calls('turn/start', from)[0].params;
    assert.equal(turn.approvalPolicy, 'untrusted');
    assert.equal(turn.input.length, 2);
    assert.equal(turn.input[0].type, 'text');
    assert.match(turn.input[0].text, /^Demo with attachments\n\nAttached files:\n- spec\.md: .*spec\.md$/);
    assert.deepEqual(turn.input[1], { type: 'localImage', path: img });
    if (decision === 'allow_session') assert.equal(turn.serviceTier, 'priority', 'the fast toggle selects the fast service tier');
  });
}

test('turn: read-only and full-access permission modes', async () => {
  for (const [mode, policy, sandbox, wire] of [
    ['readonly', 'on-request', 'read-only', 'readOnly'],
    ['full', 'never', 'danger-full-access', 'dangerFullAccess'],
  ] as const) {
    const th = newThread({ permissionMode: mode });
    const from = readLog().length;
    await runtime.sendMessage(th.id, { text: 'ok' });
    await waitIdle(th.id);
    assert.equal(turnEnd(await items(th.id)).status, 'completed');
    const ts = calls('thread/start', from)[0].params;
    assert.equal(ts.approvalPolicy, policy);
    assert.equal(ts.sandbox, sandbox);
    assert.equal(calls('turn/start', from)[0].params.sandboxPolicy.type, wire);
  }
});

test('turn: resume on later turns (after unload and after a restart)', async () => {
  const th = demoThread;
  const codexId = store.threads.get(th.id)!.engineState!.codexThreadId;
  let from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'completed');
  assert.equal(calls('thread/start', from).length, 0, 'the loaded thread is reused');
  assert.equal(calls('turn/start', from)[0].params.threadId, codexId);

  await engine.dispose(th.id);
  assert.ok(calls('thread/unsubscribe', from).some((e) => e.params.threadId === codexId));
  from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'completed');
  assert.deepEqual(
    calls('thread/resume', from).map((e) => e.params.threadId),
    [codexId],
  );
  assert.equal(calls('thread/start', from).length, 0);
  assert.equal(calls('thread/resume', from)[0].params.modelProvider, 'openai');

  const before = store.threads.get(th.id)!.stats.inputTokens;
  await engine.shutdown();
  from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'completed');
  assert.ok(readLog().slice(from).some((e) => e.kind === 'start'), 'a new app-server process was started');
  assert.deepEqual(
    calls('thread/resume', from).map((e) => e.params.threadId),
    [codexId],
  );
  assert.equal(store.threads.get(th.id)!.stats.inputTokens, before + 45);
});

test('idle: an app-server with nothing to do is closed; the next turn starts one that resumes the thread', async () => {
  const th = newThread();
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'completed');
  const codexId = store.threads.get(th.id)!.engineState!.codexThreadId;

  const MIN = 60_000;
  let from = readLog().length;
  assert.equal(engine.stopIdle(Date.now() + 5 * MIN), 0, 'five minutes is not long enough');
  assert.equal(engine.stopIdle(Date.now() + 11 * MIN), 1);
  // What was learned about the account stays known while the process is away.
  assert.equal(controller.status().installed, true);
  assert.equal(controller.status().login?.state, 'signed_in');

  from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'completed');
  assert.ok(readLog().slice(from).some((e) => e.kind === 'start'), 'a new app-server process was started');
  assert.deepEqual(
    calls('thread/resume', from).map((e) => e.params.threadId),
    [codexId],
  );
  assert.ok(!(await items(th.id)).some((i) => i.type === 'notice'), 'nothing to tell the user');

  // In use is never idle: a turn that is waiting for an approval keeps its process.
  const ask = newThread({ permissionMode: 'ask' });
  await runtime.sendMessage(ask.id, { text: 'run the demo' });
  await pendingApproval(ask.id);
  assert.equal(engine.stopIdle(Date.now() + 24 * 60 * MIN), 0);
  await runtime.interrupt(ask.id);
  await waitIdle(ask.id);
});

test('turn: a lost Codex thread starts a new session with a notice', async () => {
  const th = newThread();
  const t = store.threads.get(th.id)!;
  t.engineState = { codexThreadId: 'thr-missing', codexProviderKey: 'openai' };
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  const list = await items(th.id);
  assert.equal(turnEnd(list).status, 'completed');
  assert.ok(list.some((i) => i.type === 'notice' && i.code === 'CODEX_RESUME'));
  assert.notEqual(store.threads.get(th.id)!.engineState?.codexThreadId, 'thr-missing');
});

test('turn: interruption sends turn/interrupt', async () => {
  const th = newThread();
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'a slow task' });
  await until(async () => (await items(th.id)).some((i) => i.type === 'assistant'), 'streaming to begin');
  await until(() => calls('turn/start', from).length, 'turn/start');
  await sleep(50);
  await runtime.interrupt(th.id);
  await waitIdle(th.id);
  const list = await items(th.id);
  assert.equal(turnEnd(list).status, 'interrupted');
  const intr = calls('turn/interrupt', from);
  assert.equal(intr.length, 1);
  assert.equal(intr[0].params.threadId, store.threads.get(th.id)!.engineState?.codexThreadId);
  assert.ok(String(intr[0].params.turnId).startsWith('turn-'));
  assert.ok(!list.some((i) => i.type === 'assistant' && i.streaming), 'nothing is left streaming');
});

test('turn: interruption while an approval is pending answers cancel', async () => {
  const th = newThread();
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'run the demo' });
  await pendingApproval(th.id);
  await runtime.interrupt(th.id);
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'interrupted');
  const reply = await until(() => readLog().slice(from).find((e) => e.kind === 'reply'), 'the approval reply');
  assert.deepEqual(reply.result, { decision: 'cancel' });
});

test('turn: steering goes straight into the running turn', async () => {
  const th = newThread();
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'steer me' });
  await until(async () => (await items(th.id)).some((i) => i.type === 'assistant'), 'the turn to start');
  await until(() => calls('turn/start', from).length, 'turn/start');
  await sleep(30);
  const r = await runtime.sendMessage(th.id, { text: 'extra info' });
  assert.deepEqual(r, { queued: false });
  await waitIdle(th.id);
  const list = await items(th.id);
  assert.equal(turnEnd(list).status, 'completed');
  assert.ok(list.some((i) => i.type === 'user' && i.steered && i.text === 'extra info'));
  assert.ok(list.some((i) => i.type === 'assistant' && i.text === 'Steered: extra info'));
  const steer = calls('turn/steer', from)[0].params;
  assert.match(String(steer.expectedTurnId), /^turn-/);
  assert.deepEqual(steer.input, [{ type: 'text', text: 'extra info', text_elements: [] }]);
});

test('turn: retries show one notice, final failure fails the turn', async () => {
  const th = newThread();
  await runtime.sendMessage(th.id, { text: 'please fail' });
  await waitIdle(th.id);
  const list = await items(th.id);
  const end = turnEnd(list);
  assert.equal(end.status, 'failed');
  assert.match(end.error ?? '', /Upstream exploded/);
  const notices = list.filter((i) => i.type === 'notice' && i.code === 'RETRY');
  assert.equal(notices.length, 1, 'the retry notice is updated in place');
  assert.ok(notices[0].type === 'notice' && /hiccup again/.test(notices[0].text));
  assert.equal(store.threads.get(th.id)!.status, 'error');
});

test('compact and fork', async () => {
  const th = demoThread;
  const from = readLog().length;
  await runtime.compact(th.id);
  const list = await items(th.id);
  assert.equal(turnEnd(list).status, 'completed');
  const c = list.filter((i) => i.type === 'compaction');
  assert.equal(c.length, 1);
  assert.ok(c[0].type === 'compaction' && c[0].auto === false && !c[0].streaming);
  assert.equal(calls('thread/compact/start', from)[0].params.threadId, store.threads.get(th.id)!.engineState?.codexThreadId);

  const firstTurnItem = list.find((i) => i.type === 'assistant')!;
  const fork = await runtime.forkThread(th.id, firstTurnItem.id);
  const src = store.threads.get(th.id)!.engineState!;
  const f = calls('thread/fork', from)[0].params;
  assert.equal(f.modelProvider, 'openai');
  assert.equal(f.threadId, src.codexThreadId);
  const turns = src.codexTurns as [string, string][];
  assert.equal(f.lastTurnId, turns[0][1], 'forking at the first turn keeps only that turn');
  assert.equal(fork.engineState?.codexProviderKey, 'openai');
  assert.ok(fork.engineState?.codexThreadId && fork.engineState.codexThreadId !== src.codexThreadId);
  const from2 = readLog().length;
  await runtime.sendMessage(fork.id, { text: 'ok' });
  await waitIdle(fork.id);
  assert.equal(calls('turn/start', from2)[0].params.threadId, fork.engineState!.codexThreadId);
  assert.equal(calls('thread/start', from2).length, 0);
});

// ───────────── third-party endpoints through Codex ─────────────

test('third-party provider: own process, key in the environment only', async () => {
  const p = registry.create({
    name: 'My Gateway',
    type: 'openai-responses',
    runner: 'cli',
    baseUrl: 'http://127.0.0.1:9',
    apiKey: 'sk-test-secret-123',
    headers: { 'X-Org': 'org-secret-456' },
    proxy: 'direct',
    models: [{ id: 'gw-model', contextWindow: 64000, custom: true }],
  });
  const th = newThread({ providerId: p.id, modelId: 'gw-model' });
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  const list = await items(th.id);
  assert.equal(turnEnd(list).status, 'completed', JSON.stringify(turnEnd(list)));
  assert.ok(list.some((i) => i.type === 'assistant' && i.text === 'OK'));

  const start = readLog()
    .slice(from)
    .find((e) => e.kind === 'start')!;
  assert.ok(start, 'a separate app-server process is started for the provider');
  const argv = start.argv!;
  const flags = argv.filter((_, i) => argv[i - 1] === '-c');
  for (const f of ['model_provider="sc"', 'model_providers.sc.name="My Gateway"', 'model_providers.sc.base_url="http://127.0.0.1:9/v1"', 'model_providers.sc.wire_api="responses"', 'model_providers.sc.env_key="SC_CODEX_KEY"', 'model="gw-model"', 'notify=[]']) {
    assert.ok(flags.includes(f), `missing -c ${f} in ${JSON.stringify(flags)}`);
  }
  assert.ok(flags.includes('model_providers.sc.env_http_headers={ "X-Org" = "SC_CODEX_HEADER_0" }'));
  const exclusion = 'shell_environment_policy.exclude=["EXISTING_*", "WORK_ONLY", "SC_CODEX_KEY", "SC_CODEX_HEADER_*"]';
  assert.ok(flags.includes(exclusion));
  for (const flag of [exclusion, 'model_provider="sc"', 'model="gw-model"', 'notify=[]']) assert.ok(flags.includes(`profiles.work.${flag}`));
  assert.equal(calls('thread/start', from)[0].params.modelProvider, 'sc');
  const joined = argv.join(' ');
  assert.ok(!joined.includes('sk-test-secret-123'), 'the key never appears on the command line');
  assert.ok(!joined.includes('org-secret-456'), 'header values never appear on the command line');
  assert.equal(start.env?.SC_CODEX_KEY, 'sk-test-secret-123');
  assert.equal(start.env?.SC_CODEX_HEADER_0, 'org-secret-456');
  const catalogFlag = flags.find((f) => f.startsWith('model_catalog_json='))!;
  const catalog = JSON.parse(fs.readFileSync(JSON.parse(catalogFlag.slice('model_catalog_json='.length)), 'utf8'));
  assert.equal(catalog.models[0].slug, 'gw-model');
  assert.equal(catalog.models[0].context_window, 64000);
  const t = store.threads.get(th.id)!;
  assert.equal(t.engineState?.codexProviderKey, `sc:${p.id}`);
  assert.deepEqual(calls('thread/start', from)[0].params.config, { model_context_window: 64000, model_auto_compact_token_limit: 57600 });
  const officialPid = readLog().find((e) => e.kind === 'start' && e.argv?.includes('model_provider="openai"'))!.pid;
  assert.notEqual(start.pid, officialPid);
});

test('an unexpected provider reported by the app-server stops the turn before sending user input', async () => {
  const p = registry.create({ name: 'Mismatch', type: 'openai-responses', runner: 'cli', baseUrl: 'https://gateway.example', apiKey: 'fake', env: { FAKE_CODEX_PROVIDER: 'other' }, models: [{ id: 'test', custom: true }] });
  const th = newThread({ providerId: p.id, modelId: 'test' });
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  const outcome = turnEnd(await items(th.id));
  assert.equal(outcome.status, 'failed');
  assert.match(outcome.error ?? '', /different model provider/);
  assert.equal(calls('turn/start', from).length, 0);
});

test('windows sandbox not set up: degrade with a notice', async () => {
  const p = registry.create({
    name: 'No Sandbox',
    type: 'openai-responses',
    runner: 'cli',
    baseUrl: 'http://127.0.0.1:9/v1',
    models: [{ id: 'gw-model' }],
    env: { FAKE_SANDBOX: 'notConfigured', FAKE_PLATFORM: 'windows' },
  });
  const th = newThread({ providerId: p.id, modelId: 'gw-model', permissionMode: 'auto' });
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok' });
  await waitIdle(th.id);
  const list = await items(th.id);
  assert.equal(turnEnd(list).status, 'completed');
  assert.ok(list.some((i) => i.type === 'notice' && i.code === 'CODEX_SANDBOX' && i.level === 'warn'));
  const ts = calls('thread/start', from)[0].params;
  assert.equal(ts.sandbox, 'danger-full-access');
  assert.equal(ts.approvalPolicy, 'untrusted');
  assert.equal(calls('turn/start', from)[0].params.sandboxPolicy.type, 'dangerFullAccess');
  const start = readLog()
    .slice(from)
    .find((e) => e.kind === 'start')!;
  assert.ok(!start.argv!.some((a) => a.includes('env_key')), 'no key, no env_key');
});

test('missing binary: installed false with an install hint', async () => {
  const m = new EngineManager(store);
  const { controller: c } = createCodexRuntime({ runtime, manager: m }, { binary: path.join(tmp, 'does-not-exist', 'codex.exe') });
  const st = await c.refresh();
  assert.equal(st.installed, false);
  assert.equal(st.installHint, 'npm i -g @openai/codex');
  assert.match(st.error ?? '', /missing file/);
});

// ───────────── conversations that change hands ─────────────

/** Transcript items as another engine (or an import) would have left them. */
function foreignTurn(threadId: string, turnId: string, marker: string): Item[] {
  const at = Date.now() - 60_000;
  return [
    { id: `f_${turnId}_1`, threadId, turnId, ts: at, type: 'user', text: `earlier question ${marker}` },
    { id: `f_${turnId}_2`, threadId, turnId, ts: at + 1, type: 'tool', kind: 'shell', name: 'Bash', title: `echo ${marker}`, status: 'completed', input: { command: `echo ${marker}` }, output: `earlier output ${marker}` },
    { id: `f_${turnId}_3`, threadId, turnId, ts: at + 2, type: 'assistant', text: `earlier answer ${marker}`, phase: 'final' },
    { id: `f_${turnId}_4`, threadId, turnId, ts: at + 3, type: 'turn_end', status: 'completed', durationMs: 5 },
  ];
}

const turnText = (e: LogEntry): string => (e.params?.input ?? []).filter((i: { type: string }) => i.type === 'text').map((i: { text: string }) => i.text).join('\n');

test('handoff: turns Codex did not run reach a new session as a text record, once', async () => {
  const th = newThread();
  await store.replaceItems(th.id, foreignTurn(th.id, 'tu_other', 'ALPHA'));
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok carry on' });
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'completed');
  const first = turnText(calls('turn/start', from)[0]);
  assert.match(first, /^<earlier_conversation>/);
  assert.ok(first.includes('earlier question ALPHA') && first.includes('earlier answer ALPHA') && first.includes('[Tool: Bash] echo ALPHA'));
  assert.ok(first.trimEnd().endsWith('ok carry on'), 'the user message comes after the record');
  // The transcript shows what the user typed, not the record.
  assert.deepEqual((await items(th.id)).filter((i) => i.type === 'user').map((i) => (i as { text: string }).text), ['earlier question ALPHA', 'ok carry on']);

  const mid = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok and again' });
  await waitIdle(th.id);
  assert.equal(turnText(calls('turn/start', mid)[0]), 'ok and again');
});

test('handoff: an imported Codex conversation continues from the local snapshot even when the source still exists', async () => {
  // A session Codex already knows (stands in for a rollout in ~/.codex/sessions).
  const original = newThread();
  await runtime.sendMessage(original.id, { text: 'ok hello' });
  await waitIdle(original.id);
  const nativeId = String(store.threads.get(original.id)!.engineState?.codexThreadId);

  const th = newThread();
  await store.replaceItems(th.id, foreignTurn(th.id, 'tu_imported', 'BETA'));
  store.updateThread(th.id, { engineState: { imported: { source: 'codex', id: 'opaque', nativeId, path: 'rollout.jsonl' } } });
  const from = readLog().length;
  await runtime.sendMessage(th.id, { text: 'ok continue the import' });
  await waitIdle(th.id);
  assert.equal(turnEnd(await items(th.id)).status, 'completed');
  assert.equal(calls('thread/fork', from).length, 0);
  assert.equal(calls('thread/resume', from).length, 0);
  assert.equal(calls('thread/start', from)[0].params.cwd, store.workspaces.get(th.workspaceId)!.path);
  const prompt = turnText(calls('turn/start', from)[0]);
  assert.ok(prompt.includes('earlier question BETA') && prompt.endsWith('ok continue the import'));
  assert.ok(!prompt.includes('ok hello'));
  const st = store.threads.get(th.id)!.engineState!;
  assert.ok(st.codexThreadId && st.codexThreadId !== nativeId, 'the original session is left alone');

  // A deleted source is immaterial too.
  const lost = newThread();
  await store.replaceItems(lost.id, foreignTurn(lost.id, 'tu_imported', 'GAMMA'));
  store.updateThread(lost.id, { engineState: { imported: { source: 'codex', id: 'opaque', nativeId: 'thr_does_not_exist' } } });
  const from2 = readLog().length;
  await runtime.sendMessage(lost.id, { text: 'ok continue anyway' });
  await waitIdle(lost.id);
  assert.equal(turnEnd(await items(lost.id)).status, 'completed');
  assert.equal(calls('thread/start', from2).length, 1);
  assert.ok(turnText(calls('turn/start', from2)[0]).includes('earlier question GAMMA'));
});
