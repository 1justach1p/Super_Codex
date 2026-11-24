import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { ApprovalRequest, Thread, ToolItem } from '../shared/types.ts';
import type { ApprovalOutcome, Engine, TurnContext } from '../server/engines/types.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// An approval nobody answers is skipped after the timeout (a minute; shortened here), so an
// unattended turn carries on. A question is not: it waits for its answer.

process.env.SUPER_CODEX_APPROVAL_TIMEOUT_MS = '300';

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let providerId: string;

/** What the stand-in engine asks for in its next turn, and what it got back. */
let ask: Omit<ApprovalRequest, 'id' | 'state'> = { kind: 'command' };
const outcomes: (ApprovalOutcome | Error)[] = [];
let lastTool: ToolItem | undefined;
let lastCtx: TurnContext | undefined;

const engine: Engine = {
  id: 'native',
  async runTurn(ctx) {
    lastCtx = ctx;
    const tool = (await ctx.add({ type: 'tool', kind: 'shell', name: 'shell', title: 'rm -rf build', status: 'pending', input: { command: 'rm -rf build' } })) as ToolItem;
    lastTool = tool;
    try {
      outcomes.push(await ctx.requestApproval(tool, ask));
    } catch (e) {
      outcomes.push(e as Error);
      return { status: 'interrupted' };
    }
    return { status: 'completed' };
  },
};

async function until<T>(fn: () => T | undefined | false | Promise<T | undefined | false>, what: string, timeoutMs = 10_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-approval-timeout-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(engine);
  providerId = registry.create({ name: 'stand-in', type: 'openai-chat', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'k', proxy: 'direct', models: [{ id: 'm1' }] }).id;
});

after(async () => {
  delete process.env.SUPER_CODEX_APPROVAL_TIMEOUT_MS;
  await runtime.shutdown();
  await store.flush();
  await registry.flush();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

function newThread(): Thread {
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  return runtime.createSession(ws.id, { model: { providerId, modelId: 'm1' }, title: 'approval' }).thread;
}

test('an approval nobody answers is skipped after the timeout and the turn goes on', async () => {
  ask = { kind: 'command', reason: 'deletes files' };
  outcomes.length = 0;
  const th = newThread();
  await runtime.sendMessage(th.id, { text: 'clean up' });
  const pending = await until(() => lastTool?.approval?.state === 'pending' && lastTool, 'the approval request');
  const expiresAt = pending.approval!.expiresAt;
  assert.ok(expiresAt && expiresAt > Date.now() - 1000 && expiresAt <= Date.now() + 300, 'the request says when it is skipped');
  await until(() => store.threads.get(th.id)?.status === 'waiting', 'the thread waiting');

  const out = await until(() => outcomes[0], 'the timeout', 5000);
  assert.deepEqual(out, { decision: 'deny', timedOut: true });
  assert.equal(lastTool!.approval!.state, 'expired');
  assert.equal(lastTool!.approval!.decidedBy, 'timeout');
  await until(() => store.threads.get(th.id)?.status === 'idle', 'the turn to end');
  // Answering after it was skipped is refused as stale.
  await assert.rejects(runtime.resolveApproval(th.id, pending.approval!.id, { decision: 'allow' }), /no longer waiting/);
});

test('an answer in time cancels the timeout', async () => {
  ask = { kind: 'edit' };
  outcomes.length = 0;
  lastTool = undefined;
  const th = newThread();
  await runtime.sendMessage(th.id, { text: 'edit it' });
  const pending = await until(() => lastTool?.approval?.state === 'pending' && lastTool, 'the approval request');
  await runtime.resolveApproval(th.id, pending.approval!.id, { decision: 'allow' });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(outcomes.length, 1, 'answered once, not again by the timer');
  assert.deepEqual(outcomes[0], { decision: 'allow' });
  assert.equal(lastTool!.approval!.state, 'approved');
});

test('a question waits for its answer: no timeout', async () => {
  ask = { kind: 'question', questions: [{ id: 'q1', question: 'Which one?', options: [{ label: 'A' }, { label: 'B' }] }] };
  outcomes.length = 0;
  lastTool = undefined;
  const th = newThread();
  await runtime.sendMessage(th.id, { text: 'ask me' });
  const pending = await until(() => lastTool?.approval?.state === 'pending' && lastTool, 'the question');
  assert.equal(pending.approval!.expiresAt, undefined);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(outcomes.length, 0, 'still waiting after twice the timeout');
  await runtime.resolveApproval(th.id, pending.approval!.id, { decision: 'allow', answers: { q1: ['B'] } });
  await until(() => outcomes.length === 1, 'the answer');
  assert.equal(lastCtx !== undefined, true);
});
