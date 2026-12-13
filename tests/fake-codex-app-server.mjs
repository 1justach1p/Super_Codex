#!/usr/bin/env node
// A scripted stand-in for `codex app-server` (newline-delimited JSON-RPC without "jsonrpc"),
// used by tests/codex.test.ts. Every message it receives is appended to $FAKE_CODEX_LOG.
//
// Turn scripts are picked from the user's text: "slow" (waits for turn/interrupt),
// "steer" (waits for turn/steer), "fail" (retrying error, then failure), "ok" (one short
// answer); anything else runs the demo (reasoning, commentary, plan, a command that asks
// for approval, a file change with diffs, token usage, final answer).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const LOG = process.env.FAKE_CODEX_LOG;
const log = (o) => {
  if (LOG) fs.appendFileSync(LOG, JSON.stringify({ pid: process.pid, ...o }) + '\n');
};

const CATALOG = {
  models: [
    { slug: 'gpt-fake-1', display_name: 'GPT Fake 1', visibility: 'list', priority: 1, context_window: 258400, max_context_window: 258400 },
    { slug: 'gpt-fake-mini', display_name: 'GPT Fake Mini', visibility: 'list', priority: 2, context_window: 128000, max_context_window: 128000 },
  ],
};

if (argv[0] === '--version') {
  process.stdout.write('codex-cli 0.170.0-fake\n');
  process.exit(0);
}
if (argv[0] === 'debug' && argv[1] === 'models') {
  process.stdout.write(JSON.stringify(CATALOG) + '\n');
  process.exit(0);
}
if (argv[0] !== 'app-server') {
  process.stderr.write(`fake codex: unsupported command ${argv.join(' ')}\n`);
  process.exit(2);
}

const home = process.env.CODEX_HOME || path.join(process.cwd(), '.fake-codex');
fs.mkdirSync(home, { recursive: true });
const stateFile = path.join(home, 'fake-state.json');
const loadState = () => {
  try {
    return JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    return { signedIn: true, threads: [] };
  }
};
const saveState = (s) => fs.writeFileSync(stateFile, JSON.stringify(s));
/** Several fake processes share one CODEX_HOME: always read-modify-write the state file. */
const update = (fn) => {
  const s = loadState();
  fn(s);
  saveState(s);
};
const known = (id) => loadState().threads.includes(id);

log({
  kind: 'start',
  argv,
  env: {
    SC_CODEX_KEY: process.env.SC_CODEX_KEY ?? null,
    SC_CODEX_HEADER_0: process.env.SC_CODEX_HEADER_0 ?? null,
    CODEX_HOME: process.env.CODEX_HOME ?? null,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? null,
  },
});

const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const notify = (method, params) => send({ method, params });
let nextId = 1;
const waiting = new Map();
const request = (method, params) =>
  new Promise((resolve) => {
    const id = `srv-${nextId++}`;
    waiting.set(id, resolve);
    send({ id, method, params });
  });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uid = (p) => `${p}-${crypto.randomBytes(4).toString('hex')}`;
const platformFamily = process.env.FAKE_PLATFORM || (process.platform === 'win32' ? 'windows' : 'unix');

/** The active turn per thread. */
const turns = new Map();

function account() {
  return loadState().signedIn ? { account: { type: 'chatgpt', email: 'dev@example.com', planType: 'pro', workspaceName: null }, requiresOpenaiAuth: true } : { account: null, requiresOpenaiAuth: true };
}

const modelProvider = process.env.FAKE_CODEX_PROVIDER ?? (argv.includes('model_provider="sc"') ? 'sc' : 'openai');
const thread = (id) => ({ id, sessionId: id, preview: '', ephemeral: false, modelProvider, model: 'gpt-fake-1', cwd: process.cwd(), turns: [] });
const usage = (n) => ({ totalTokens: n.input + n.output, inputTokens: n.input, cachedInputTokens: n.cached, cacheWriteInputTokens: 0, outputTokens: n.output, reasoningOutputTokens: n.reasoning });

function textOf(input) {
  return (input ?? [])
    .filter((i) => i.type === 'text')
    .map((i) => i.text)
    .join('\n');
}

async function runTurn(t) {
  const { threadId, turnId } = t;
  const ev = (method, params = {}) => notify(method, { threadId, turnId, ...params });
  const started = (item) => ev('item/started', { item, startedAtMs: Date.now() });
  const completed = (item) => ev('item/completed', { item, completedAtMs: Date.now() });
  const finish = (status, error = null) => {
    turns.delete(threadId);
    notify('turn/completed', { threadId, turn: { id: turnId, items: [], status, error, startedAt: null, completedAt: null, durationMs: 5 } });
  };
  const message = async (id, text, phase) => {
    started({ type: 'agentMessage', id, text: '', phase, moderation: null, memoryCitation: null, delivery: null, questions: null });
    const parts = text.match(/.{1,6}/gs) ?? [text];
    for (const delta of parts) ev('item/agentMessage/delta', { itemId: id, delta });
    await sleep(5);
    completed({ type: 'agentMessage', id, text, phase, moderation: null, memoryCitation: null, delivery: null, questions: null });
  };

  notify('turn/started', { threadId, turn: { id: turnId, items: [], status: 'inProgress', error: null } });
  const text = t.text;

  if (/\bslow\b/.test(text)) {
    started({ type: 'agentMessage', id: 'm-slow', text: '', phase: 'commentary' });
    ev('item/agentMessage/delta', { itemId: 'm-slow', delta: 'Working' });
    await t.interrupted;
    return finish('interrupted');
  }
  if (/\bsteer\b/.test(text)) {
    started({ type: 'agentMessage', id: 'm-wait', text: '', phase: 'commentary' });
    ev('item/agentMessage/delta', { itemId: 'm-wait', delta: 'Waiting for more input' });
    const extra = await Promise.race([t.steered, t.interrupted.then(() => null)]);
    if (extra === null) return finish('interrupted');
    completed({ type: 'agentMessage', id: 'm-wait', text: 'Waiting for more input', phase: 'commentary' });
    await message('m-steered', `Steered: ${extra}`, 'final_answer');
    return finish('completed');
  }
  if (/\bfail\b/.test(text)) {
    ev('error', { error: { message: 'Upstream hiccup', codexErrorInfo: 'serverOverloaded', additionalDetails: null }, willRetry: true });
    await sleep(5);
    ev('error', { error: { message: 'Upstream hiccup again', codexErrorInfo: 'serverOverloaded', additionalDetails: null }, willRetry: true });
    await sleep(5);
    const error = { message: 'Upstream exploded', codexErrorInfo: 'internalServerError', additionalDetails: null };
    ev('error', { error, willRetry: false });
    return finish('failed', error);
  }
  if (/\bok\b/i.test(text)) {
    await message(uid('m'), 'OK', 'final_answer');
    t.total += 50;
    notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage: { total: usage({ input: t.total - 5, output: 5, cached: 0, reasoning: 0 }), last: usage({ input: 45, output: 5, cached: 0, reasoning: 0 }), modelContextWindow: 258400 } });
    return finish('completed');
  }

  // ───── demo ─────
  started({ type: 'reasoning', id: 'r1', summary: [], content: [] });
  ev('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'Thinking about ', summaryIndex: 0 });
  ev('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'the task', summaryIndex: 0 });
  ev('item/reasoning/summaryPartAdded', { itemId: 'r1', summaryIndex: 1 });
  ev('item/reasoning/summaryTextDelta', { itemId: 'r1', delta: 'Second thought', summaryIndex: 1 });
  await sleep(10);
  completed({ type: 'reasoning', id: 'r1', summary: ['Thinking about the task', 'Second thought'], content: [] });

  await message('m1', 'I will run a command.', 'commentary');
  ev('turn/plan/updated', { explanation: 'Two steps', plan: [{ step: 'Run the command', status: 'inProgress' }, { step: 'Write notes', status: 'pending' }] });

  const command = 'echo hello-from-fake';
  const cmdItem = { type: 'commandExecution', id: 'c1', command, cwd: t.cwd, processId: null, source: 'agent', status: 'inProgress', commandActions: [], aggregatedOutput: null, exitCode: null, durationMs: null };
  started(cmdItem);
  const answer = await Promise.race([
    request('item/commandExecution/requestApproval', { kind: 'command', threadId, turnId, itemId: 'c1', startedAtMs: Date.now(), environmentId: null, reason: 'Needs to run outside the sandbox', command, cwd: t.cwd }),
    t.interrupted.then(() => null),
  ]);
  if (answer === null) return finish('interrupted');
  const decision = answer?.decision;
  if (decision === 'accept' || decision === 'acceptForSession') {
    ev('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'hello-' });
    ev('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'from-fake\n' });
    await sleep(5);
    completed({ ...cmdItem, status: 'completed', aggregatedOutput: 'hello-from-fake\n', exitCode: 0, durationMs: 12 });
  } else {
    completed({ ...cmdItem, status: 'declined' });
  }
  if (decision === 'cancel') return finish('interrupted');

  const changes = [
    { path: path.join(t.cwd, 'notes.txt'), kind: { type: 'add' }, diff: 'line one\nline two\n' },
    { path: path.join(t.cwd, 'src', 'app.js'), kind: { type: 'update', move_path: null }, diff: '@@ -1,2 +1,2 @@\n-const a = 1;\n+const a = 2;\n const b = 3;\n' },
  ];
  started({ type: 'fileChange', id: 'f1', changes, status: 'inProgress' });
  await sleep(5);
  completed({ type: 'fileChange', id: 'f1', changes, status: 'completed' });
  ev('turn/plan/updated', { explanation: 'Two steps', plan: [{ step: 'Run the command', status: 'completed' }, { step: 'Write notes', status: 'completed' }] });

  t.total += 1280;
  const tokenUsage = { total: usage({ input: t.total - 80, output: 80, cached: 200, reasoning: 30 }), last: usage({ input: 1200, output: 80, cached: 200, reasoning: 30 }), modelContextWindow: 258400 };
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage });
  // Codex repeats the same numbers alongside rate-limit updates; they must not be counted twice.
  notify('thread/tokenUsage/updated', { threadId, turnId, tokenUsage });
  update((st) => (st.limitUsed = 50));
  notify('account/rateLimits/updated', { rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: 50, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: { usedPercent: 11, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 }, credits: null, planType: 'pro' } });

  await message('m2', 'Done: created notes.txt', 'final_answer');
  finish('completed');
}

function startTurn(params) {
  const threadId = params.threadId;
  const turnId = uid('turn');
  let interrupt;
  let steer;
  const t = {
    threadId,
    turnId,
    text: textOf(params.input),
    cwd: params.cwd || process.cwd(),
    total: Number(loadState().totals?.[threadId] ?? 0),
    interrupted: new Promise((r) => (interrupt = r)),
    steered: new Promise((r) => (steer = r)),
  };
  t.interrupt = interrupt;
  t.steer = steer;
  turns.set(threadId, t);
  setTimeout(() => {
    runTurn(t)
      .catch((e) => process.stderr.write(`fake codex turn failed: ${e.stack}\n`))
      .finally(() => {
        update((s) => (s.totals = { ...(s.totals ?? {}), [threadId]: t.total }));
      });
  }, 5);
  return { turn: { id: turnId, items: [], status: 'inProgress', error: null, startedAt: null, completedAt: null, durationMs: null } };
}

function compact(params) {
  const threadId = params.threadId;
  const turnId = uid('turn');
  setTimeout(async () => {
    notify('turn/started', { threadId, turn: { id: turnId, items: [], status: 'inProgress', error: null } });
    notify('item/started', { threadId, turnId, item: { type: 'contextCompaction', id: 'cc1' }, startedAtMs: Date.now() });
    await sleep(10);
    notify('item/completed', { threadId, turnId, item: { type: 'contextCompaction', id: 'cc1' }, completedAtMs: Date.now() });
    notify('thread/compacted', { threadId, turnId });
    notify('turn/completed', { threadId, turn: { id: turnId, items: [], status: 'completed', error: null } });
  }, 5);
  return {};
}

class RpcFail extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

async function handle(method, params) {
  switch (method) {
    case 'initialize':
      return { userAgent: 'fake-codex/0.170.0', codexHome: home, platformFamily, platformOs: platformFamily === 'windows' ? 'windows' : process.platform };
    case 'config/read':
      return { config: {}, origins: {}, layers: null };
    case 'windowsSandbox/readiness':
      return { status: process.env.FAKE_SANDBOX || 'ready' };
    case 'account/read':
      return account();
    case 'model/list':
      return {
        data: [
          {
            id: 'gpt-fake-1',
            model: 'gpt-fake-1',
            displayName: 'GPT Fake 1',
            description: 'The default fake model.',
            hidden: false,
            supportedReasoningEfforts: ['low', 'medium', 'high'].map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort })),
            defaultReasoningEffort: 'medium',
            inputModalities: ['text', 'image'],
            additionalSpeedTiers: ['fast'],
            serviceTiers: [{ id: 'priority', name: 'Fast', description: '2x speed' }],
            defaultServiceTier: null,
            isDefault: true,
          },
          { id: 'gpt-fake-mini', model: 'gpt-fake-mini', displayName: 'GPT Fake Mini', description: 'Small.', hidden: false, supportedReasoningEfforts: [], defaultReasoningEffort: 'none', inputModalities: ['text'], additionalSpeedTiers: [], serviceTiers: [], defaultServiceTier: null, isDefault: false },
        ],
        nextCursor: null,
      };
    case 'account/rateLimits/read': {
      if (!loadState().signedIn) throw new RpcFail(-32600, 'not signed in');
      const now = Math.floor(Date.now() / 1000);
      return {
        rateLimits: { limitId: 'codex', limitName: null, primary: { usedPercent: loadState().limitUsed ?? 42.5, windowDurationMins: 300, resetsAt: now + 3600 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: now + 3 * 86400 }, credits: null, planType: 'pro' },
        rateLimitsByLimitId: null,
      };
    }
    case 'account/login/start': {
      if (params?.type === 'chatgptDeviceCode') return { type: 'chatgptDeviceCode', loginId: 'login-device', verificationUrl: 'https://auth.example.test/device', userCode: 'ABCD-1234' };
      setTimeout(() => {
        update((s) => (s.signedIn = true));
        notify('account/login/completed', { loginId: 'login-browser', success: true, error: null, onboardingEntrypoint: null });
        notify('account/updated', { authMode: 'chatgpt', planType: 'pro' });
      }, 150);
      return { type: 'chatgpt', loginId: 'login-browser', authUrl: 'https://auth.example.test/oauth/authorize?state=xyz' };
    }
    case 'account/login/cancel':
      setTimeout(() => notify('account/login/completed', { loginId: params?.loginId ?? null, success: false, error: 'Login was cancelled', onboardingEntrypoint: null }), 10);
      return { status: 'canceled' };
    case 'account/logout':
      update((s) => (s.signedIn = false));
      setTimeout(() => notify('account/updated', { authMode: null, planType: null }), 10);
      return {};
    case 'thread/start': {
      const id = uid('thr');
      update((s) => s.threads.push(id));
      setTimeout(() => notify('thread/started', { thread: thread(id) }), 1);
      return { thread: thread(id), model: params?.model ?? 'gpt-fake-1', modelProvider, serviceTier: null, cwd: params?.cwd ?? process.cwd(), approvalPolicy: params?.approvalPolicy ?? 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: null };
    }
    case 'thread/resume':
      if (!known(params?.threadId)) throw new RpcFail(-32600, `thread not found: ${params?.threadId}`);
      return { thread: thread(params.threadId), model: params?.model ?? 'gpt-fake-1', modelProvider, serviceTier: null, cwd: params?.cwd ?? process.cwd(), approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: null };
    case 'thread/fork': {
      if (!known(params?.threadId)) throw new RpcFail(-32600, `thread not found: ${params?.threadId}`);
      const id = uid('thr');
      update((s) => s.threads.push(id));
      return { thread: { ...thread(id), forkedFromId: params.threadId }, model: 'gpt-fake-1', modelProvider, serviceTier: null, cwd: process.cwd(), approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false }, reasoningEffort: null };
    }
    case 'thread/unsubscribe':
      return { status: 'unsubscribed' };
    case 'turn/start':
      if (!known(params?.threadId)) throw new RpcFail(-32600, `thread not found: ${params?.threadId}`);
      return startTurn(params);
    case 'turn/steer': {
      const t = turns.get(params?.threadId);
      if (!t || t.turnId !== params?.expectedTurnId) throw new RpcFail(-32600, 'no active turn to steer');
      t.steer(textOf(params.input));
      return { turnId: t.turnId };
    }
    case 'turn/interrupt': {
      const t = turns.get(params?.threadId);
      if (t && t.turnId === params?.turnId) t.interrupt();
      return {};
    }
    case 'thread/compact/start':
      return compact(params);
    default:
      throw new RpcFail(-32601, `fake codex: unknown method ${method}`);
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.jsonrpc) log({ kind: 'protocol-error', error: 'unexpected jsonrpc field' });
    if (msg.method === undefined) {
      // A reply to one of our requests (approvals).
      log({ kind: 'reply', id: msg.id, result: msg.result, error: msg.error });
      waiting.get(msg.id)?.(msg.result ?? { error: msg.error });
      waiting.delete(msg.id);
      continue;
    }
    log({ kind: 'in', method: msg.method, id: msg.id, params: msg.params });
    if (msg.id === undefined) continue; // notifications (initialized)
    Promise.resolve()
      .then(() => handle(msg.method, msg.params))
      .then((result) => send({ id: msg.id, result: result ?? null }))
      .catch((e) => send({ id: msg.id, error: { code: e.code ?? -32603, message: e.message } }));
  }
});
process.stdin.on('end', () => process.exit(0));
