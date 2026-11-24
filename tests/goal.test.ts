import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, NoticeItem } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { GOAL_BLOCKED_MARK, GOAL_COMPLETE_MARK, goalReport, normalizeGoal, parseGoalCommand, parseTokenBudget } from '../server/goal.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Standing goals, as Codex has them: `/goal …` sends the agent back to the goal after every
// turn until the agent itself reports it complete (or blocked) with update_goal, the user
// pauses or clears it, a turn is stopped, fails or does nothing, or the token budget runs out.

interface ChatMsg {
  role: string;
  content?: unknown;
}

/** One scripted model reply: words, a goal tool call, or nothing at all. */
type Reply = string | { tool: string; args: Record<string, unknown> };

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let model: http.Server;
let modelUrl: string;
/** Every model request: its last user message and the tools it offered. */
const asked: { user: string; tools: string[]; lastRole: string }[] = [];
/** Replies the scripted model gives, one per request (the last one repeats). */
let replies: Reply[] = [];
let delayMs = 0;
/** Tokens each request reports using (prompt, completion). */
const USAGE = { prompt_tokens: 30, completion_tokens: 10, total_tokens: 40 };

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-goal-'));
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
      asked.push({ user: String(messages.filter((m) => m.role === 'user').at(-1)?.content ?? ''), tools: (body.tools ?? []).map((t) => t.function.name), lastRole: messages.at(-1)?.role ?? '' });
      const reply = replies.length > 1 ? replies.shift()! : (replies[0] ?? 'ok');
      setTimeout(() => {
        if (typeof reply === 'string') sse([{ choices: [{ delta: { content: reply }, finish_reason: 'stop' }], usage: USAGE }]);
        else
          sse([
            { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name: reply.tool, arguments: JSON.stringify(reply.args) } }] } }] },
            { choices: [{ delta: {}, finish_reason: 'tool_calls' }], usage: USAGE },
          ]);
      }, delayMs);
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
  return runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'plain-model-1' }, permissionMode: 'full', title: 'goal' }).thread.id;
}

/** Wait until the thread has been idle for a little while (a continuation starts right after a turn ends). */
async function settled(threadId: string, timeoutMs = 30_000): Promise<Item[]> {
  const t0 = Date.now();
  let quietSince = 0;
  for (;;) {
    if (runtime.isRunning(threadId)) quietSince = 0;
    else if (!quietSince) quietSince = Date.now();
    else if (Date.now() - quietSince > 250) return [...(await store.getItems(threadId))];
    if (Date.now() - t0 > timeoutMs) throw new Error('the thread did not settle in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const noticesOf = (items: Item[]) => items.filter((i): i is NoticeItem => i.type === 'notice');
const codes = (items: Item[]) => noticesOf(items).map((n) => n.code);
const goalOf = (threadId: string) => store.threads.get(threadId)!.goal;

test('the command, token budgets, outside clients’ reports and goals from an earlier version', () => {
  assert.equal(parseGoalCommand('fix the tests'), undefined);
  assert.equal(parseGoalCommand('/goals'), undefined);
  assert.deepEqual(parseGoalCommand('/goal'), { kind: 'status' });
  assert.deepEqual(parseGoalCommand('  /goal   make every test pass  '), { kind: 'set', objective: 'make every test pass' });
  assert.deepEqual(parseGoalCommand('/goal --budget 500k ship it\nwith notes'), { kind: 'set', objective: 'ship it\nwith notes', tokenBudget: 500_000 });
  assert.deepEqual(parseGoalCommand('/goal --tokens=2m ship it'), { kind: 'set', objective: 'ship it', tokenBudget: 2_000_000 });
  for (const w of ['clear', 'OFF', 'stop', '清除', '取消']) assert.deepEqual(parseGoalCommand(`/goal ${w}`), { kind: 'clear' }, w);
  assert.deepEqual(parseGoalCommand('/goal pause'), { kind: 'pause' });
  assert.deepEqual(parseGoalCommand('/goal 继续'), { kind: 'resume' });
  assert.deepEqual(parseGoalCommand('/goal edit'), { kind: 'edit' });
  // A goal that merely starts with one of those words is still a goal.
  assert.deepEqual(parseGoalCommand('/goal stop the flaky test from failing'), { kind: 'set', objective: 'stop the flaky test from failing' });
  assert.deepEqual(parseGoalCommand('/goal edit the README'), { kind: 'set', objective: 'edit the README' });
  assert.equal(parseTokenBudget('0'), undefined);
  assert.equal(parseTokenBudget('lots'), undefined);
  assert.equal(parseTokenBudget('1.5k'), 1500);

  // Outside clients report with a line of their final message, first or last.
  assert.equal(goalReport(`All 12 tests pass.\n\n${GOAL_COMPLETE_MARK}`), 'complete');
  assert.equal(goalReport('**GOAL COMPLETE**\n\nevidence'), 'complete');
  assert.equal(goalReport(`Still failing on CI for the third time.\n\`${GOAL_BLOCKED_MARK}\``), 'blocked');
  assert.equal(goalReport('The goal is not complete yet.'), undefined);
  assert.equal(goalReport('Working on it; GOAL COMPLETE soon.\nMore to do.'), undefined);

  const old = normalizeGoal({ text: 'ship it', setAt: 5, state: 'done', checks: 3, maxChecks: 20 });
  assert.deepEqual([old?.objective, old?.status, old?.createdAt, old?.continuations], ['ship it', 'complete', 5, 3]);
  assert.equal(normalizeGoal({ text: 'x', setAt: 5, state: 'paused', reason: 'budget', checks: 20, maxChecks: 20 })?.reason, 'user');
});

test('the agent is sent back to its goal after every turn until it reports the goal complete', async () => {
  const threadId = newThread();
  replies = ['Did the first half.', 'Did the second half.', { tool: 'update_goal', args: { status: 'complete' } }, 'Both halves are done and verified.', 'should never be asked'];
  const from = asked.length;
  await runtime.sendMessage(threadId, { text: '/goal finish both halves' });
  const items = await settled(threadId);
  const reqs = asked.slice(from);

  assert.equal(reqs.length, 4, 'the goal turn, a continuation, and one whose update_goal call is followed by the answer');
  assert.match(reqs[0].user, /^The user set a standing goal for this conversation\./);
  assert.match(reqs[0].user, /<objective>\nfinish both halves\n<\/objective>/);
  assert.match(reqs[0].user, /call update_goal with status "complete"/);
  assert.match(reqs[1].user, /^Continue working toward the active thread goal\./);
  assert.match(reqs[1].user, /- Tokens used: 40\n- Token budget: none/);
  assert.equal(reqs[3].lastRole, 'tool', 'the answer after the tool result');
  for (const r of reqs) for (const tool of ['get_goal', 'create_goal', 'update_goal']) assert.ok(r.tools.includes(tool), `${tool} is offered`);

  // The transcript shows what was typed, then each continuation as a notice (nobody typed it).
  assert.equal((items[0] as { text: string }).text, '/goal finish both halves');
  assert.deepEqual(codes(items), ['GOAL_CONTINUE', 'GOAL_CONTINUE', 'GOAL_DONE']);
  const done = noticesOf(items).at(-1)!;
  assert.match(done.text, /^Goal achieved \(\d+s · 160 tokens\)\.$/);
  assert.equal(done.data?.tokens, 160);
  const goal = goalOf(threadId)!;
  assert.deepEqual([goal.status, goal.continuations, goal.tokensUsed], ['complete', 2, 160]);
  // The context ring's breakdown: what the requests held, by kind.
  const parts = store.threads.get(threadId)!.stats.contextParts!;
  assert.ok(parts.system > 0 && parts.tools > 0 && parts.messages > 0, JSON.stringify(parts));
  assert.equal(parts.other, 0);

  // An ordinary message afterwards is an ordinary turn: the finished goal stays finished.
  const count = items.length;
  replies = ['sure'];
  await runtime.sendMessage(threadId, { text: 'thanks' });
  assert.equal((await settled(threadId)).length, count + 3);
});

test('a token budget winds the goal down: the agent wraps up and is not sent back', async () => {
  const threadId = newThread();
  replies = ['Working.'];
  const from = asked.length;
  await runtime.sendMessage(threadId, { text: '/goal --budget 100 reach the unreachable' });
  const items = await settled(threadId);
  const reqs = asked.slice(from);
  // 40 tokens a request: the third crosses 100, so the turn is told to wrap up and ends there.
  assert.equal(reqs.length, 4);
  assert.match(reqs[3].user, /^The active thread goal has reached its token budget\./);
  assert.match(reqs[3].user, /- Token budget: 100\n- Tokens remaining: 0/);
  const goal = goalOf(threadId)!;
  assert.deepEqual([goal.status, goal.tokensUsed, goal.tokenBudget], ['budgetLimited', 160, 100]);
  assert.deepEqual(codes(items), ['GOAL_CONTINUE', 'GOAL_CONTINUE', 'GOAL_BUDGET', 'GOAL_UNMET']);

  // Resuming cannot go past the budget.
  await runtime.sendMessage(threadId, { text: '/goal resume' });
  assert.equal(codes(await settled(threadId)).at(-1), 'GOAL_BUDGET_SPENT');
});

test('a blocked goal waits for the user, who can look at it, resume it and clear it', async () => {
  const threadId = newThread();
  replies = ['Need the API key.', { tool: 'update_goal', args: { status: 'blocked' } }, 'Blocked on the API key.'];
  await runtime.sendMessage(threadId, { text: '/goal deploy the site' });
  let items = await settled(threadId);
  assert.equal(goalOf(threadId)?.status, 'blocked');
  assert.equal(codes(items).at(-1), 'GOAL_BLOCKED');

  await runtime.sendMessage(threadId, { text: '/goal' });
  items = await settled(threadId);
  const status = noticesOf(items).at(-1)!;
  assert.equal(status.code, 'GOAL_STATUS');
  assert.match(status.text, /^Goal \(blocked, \d+s · \d+ tokens\): deploy the site$/);

  // Resuming starts a fresh run at once.
  replies = [{ tool: 'update_goal', args: { status: 'complete' } }, 'Deployed.'];
  await runtime.sendMessage(threadId, { text: '/goal resume' });
  items = await settled(threadId);
  assert.deepEqual(codes(items).slice(-3), ['GOAL_RESUMED', 'GOAL_CONTINUE', 'GOAL_DONE']);
  assert.equal(goalOf(threadId)?.status, 'complete');

  await runtime.sendMessage(threadId, { text: '/goal clear' });
  items = await settled(threadId);
  assert.equal(goalOf(threadId), undefined);
  assert.equal(codes(items).at(-1), 'GOAL_CLEARED');
});

test('stopping the agent pauses the goal instead of fighting the user', async () => {
  const threadId = newThread();
  replies = ['Working…'];
  delayMs = 400;
  try {
    await runtime.sendMessage(threadId, { text: '/goal run forever' });
    await new Promise((r) => setTimeout(r, 120));
    await runtime.interrupt(threadId);
    const items = await settled(threadId);
    assert.deepEqual([goalOf(threadId)?.status, goalOf(threadId)?.reason], ['paused', 'interrupted']);
    const last = noticesOf(items).at(-1)!;
    assert.deepEqual([last.code, last.data?.reason], ['GOAL_PAUSED', 'interrupted']);
    assert.equal(items.filter((i) => i.type === 'turn_end').length, 1, 'no continuation was started after the stop');
  } finally {
    delayMs = 0;
  }
});

test('goal turns that do nothing stall the goal rather than loop', async () => {
  const threadId = newThread();
  replies = ['Started.', ''];
  await runtime.sendMessage(threadId, { text: '/goal keep going' });
  const items = await settled(threadId);
  assert.deepEqual([goalOf(threadId)?.status, goalOf(threadId)?.reason], ['paused', 'stalled']);
  assert.equal(codes(items).at(-1), 'GOAL_STALLED');
  assert.equal(items.filter((i) => i.type === 'turn_end').length, 3, 'the first turn and two empty continuations');
});

test('editing the objective turns the agent to the new one', async () => {
  const threadId = newThread();
  replies = ['Halfway.', { tool: 'update_goal', args: { status: 'paused' } }, 'Paused as you asked.'];
  await runtime.sendMessage(threadId, { text: '/goal write the docs' });
  let items = await settled(threadId);
  assert.deepEqual([goalOf(threadId)?.status, codes(items).at(-1)], ['paused', 'GOAL_PAUSED']);

  // Paused: the new objective is kept, nothing runs.
  await runtime.editGoal(threadId, 'write the docs in French');
  items = await settled(threadId);
  assert.deepEqual([goalOf(threadId)?.objective, codes(items).at(-1)], ['write the docs in French', 'GOAL_UPDATED']);

  // Active: the agent is told about the change straight away.
  replies = [{ tool: 'update_goal', args: { status: 'complete' } }, 'Done in French.'];
  await runtime.sendMessage(threadId, { text: '/goal resume' });
  await settled(threadId);
  assert.equal(goalOf(threadId)?.status, 'complete');
  replies = ['Now in German too.', { tool: 'update_goal', args: { status: 'complete' } }, 'Both done.'];
  const from = asked.length;
  await runtime.editGoal(threadId, 'write the docs in French and German');
  items = await settled(threadId);
  assert.match(asked[from].user, /^The active thread goal objective was edited by the user\./);
  assert.match(asked[from].user, /<untrusted_objective>\nwrite the docs in French and German\n<\/untrusted_objective>/);
  assert.equal(goalOf(threadId)?.status, 'complete');
  await assert.rejects(runtime.editGoal(newThread(), 'x'), /No goal is currently set/);
});

test('the agent starts a goal when the user asks for one in so many words', async () => {
  const threadId = newThread();
  replies = [{ tool: 'create_goal', args: { objective: 'migrate every page' } }, 'Goal set; starting.', { tool: 'create_goal', args: { objective: 'something else' } }, { tool: 'update_goal', args: { status: 'complete' } }, 'All pages migrated.'];
  const from = asked.length;
  await runtime.sendMessage(threadId, { text: 'Make it a goal: migrate every page.' });
  const items = await settled(threadId);
  assert.deepEqual(codes(items), ['GOAL_CREATED', 'GOAL_CONTINUE', 'GOAL_DONE']);
  assert.equal(goalOf(threadId)?.objective, 'migrate every page');
  // A second goal cannot be started while the first is unfinished.
  const refused = items.find((i) => i.type === 'tool' && i.name === 'create_goal' && i.status === 'failed');
  assert.ok(refused, 'the second create_goal failed');
  assert.ok(asked.slice(from).some((r) => r.lastRole === 'tool'));
});
