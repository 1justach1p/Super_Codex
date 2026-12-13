import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { after, test } from 'node:test';
import type { EngineStatus, Item, Settings, Thread } from '../shared/types.ts';
import { ClaudeEngine } from '../server/engines/claude/engine.ts';
import { claudeEnv } from '../server/engines/claude/env.ts';
import type { ClaudeSdk, QueryLike } from '../server/engines/claude/sdk.ts';
import { handoffText, historyFromItems } from '../server/engines/handoff.ts';
import { EngineManager } from '../server/engines/manager.ts';
import type { EngineController } from '../server/engines/manager.ts';
import { RpcPeer, resolveCli, runCli, spawnCli } from '../server/engines/proc.ts';
import type { TurnContext } from '../server/engines/types.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { Store } from '../server/store.ts';

// Regressions found in review of the outside-client engines (Claude Code, Codex) and their helpers.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-regress-engines-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

let n = 0;
const base = (turnId: string) => ({ id: `it_${++n}`, threadId: 'th_x', turnId, ts: 1_700_000_000_000 + n * 1000 });
const user = (turnId: string, text: string): Item => ({ ...base(turnId), type: 'user', text });
const say = (turnId: string, text: string): Item => ({ ...base(turnId), type: 'assistant', text, phase: 'final' });
const settings = { proxy: { mode: 'env' }, customInstructions: '' } as unknown as Settings;

// ───────────── compaction notes are not summaries ─────────────

test('handoff: a compaction that only reports token figures or a failure keeps the history before it', () => {
  for (const legacy of ['Context compacted: 150,000 → 20,000 tokens', 'Compaction failed: the model returned nothing']) {
    const items: Item[] = [user('a', 'old question'), say('a', 'old answer'), { ...base('b'), type: 'compaction', summary: legacy }, user('c', 'next')];
    const history = historyFromItems(items);
    assert.equal(history.length, 3, legacy);
    assert.ok(JSON.stringify(history).includes('old question'), legacy);
    const text = handoffText(items)!;
    assert.ok(text.includes('old question') && !text.includes('[Summary'), legacy);
  }
  // A display note never stands in for the conversation either.
  const noted: Item[] = [user('a', 'old question'), { ...base('b'), type: 'compaction', note: 'Context compacted: 1 → 2 tokens' }, user('c', 'next')];
  assert.ok(handoffText(noted)!.includes('old question'));
  // A real summary still replaces what came before.
  const real: Item[] = [user('a', 'old question'), { ...base('b'), type: 'compaction', summary: 'They fixed app.ts.' }, user('c', 'next')];
  assert.ok(!handoffText(real)!.includes('old question'));
  assert.ok(handoffText(real)!.includes('They fixed app.ts.'));
});

// ───────────── Claude Code: forks ─────────────

function claudeEngine(sdk?: ClaudeSdk): ClaudeEngine {
  const controller = { executablePath: () => undefined, adaptiveFor: () => undefined };
  const runtime = { store: {}, mcp: undefined };
  return new ClaudeEngine(runtime as never, controller as never, sdk ? { loadSdk: async () => sdk } : {});
}

const thread = (engineState: Record<string, unknown>): Thread => ({ id: 'th_src', engineState }) as unknown as Thread;

test('claude fork: resumes at the last kept turn Claude Code ran, and has seen up to there', async () => {
  const engine = claudeEngine();
  const src = thread({ claudeSessionId: 'sess', claudeProviderKey: 'pk', claudeTurnEnds: { T1: 'u1', T2: 'u2', T3: 'u3' }, claudeSeen: 'T3' });

  const early = { id: 'th_a' } as Thread;
  await engine.fork(src, early, [user('T1', 'one'), user('T2', 'two')]);
  assert.equal(early.engineState?.claudeResumeAt, 'u2');
  assert.equal(early.engineState?.claudeSeen, 'T2', 'the kept turns are not sent again as a text record');
  assert.deepEqual(early.engineState?.claudeTurnEnds, { T1: 'u1', T2: 'u2' });

  // The fork point is a turn without a recorded end (a compaction, another engine): the nearest earlier one.
  const unrecorded = { id: 'th_b' } as Thread;
  await engine.fork(src, unrecorded, [user('T1', 'one'), user('N1', 'native')]);
  assert.equal(unrecorded.engineState?.claudeResumeAt, 'u1', 'never the whole session, which holds T2 and T3');
  assert.equal(unrecorded.engineState?.claudeSeen, 'T1');

  // Everything Claude Code ran comes after the fork point: the copy starts a session of its own.
  const before = { id: 'th_c' } as Thread;
  await engine.fork(src, before, [user('N0', 'native only')]);
  assert.equal(before.engineState, undefined);
});

// ───────────── Claude Code: stop while starting ─────────────

test('claude: a turn stopped while Claude Code is being started sends nothing', async () => {
  const sent: unknown[] = [];
  let closed = false;
  let wake: (() => void) | undefined;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const fake: ClaudeSdk = {
    query: ({ prompt }) => {
      void (async () => {
        for await (const m of prompt) sent.push(m);
      })();
      const q = {
        async *[Symbol.asyncIterator]() {
          while (!closed) await new Promise<void>((r) => (wake = r));
        },
        close() {
          closed = true;
          wake?.();
        },
        interrupt: async () => ({}),
        setPermissionMode: async () => {},
        setModel: async () => {},
        applyFlagSettings: async () => {},
        initializationResult: async () => ({}),
      };
      return q as unknown as QueryLike;
    },
  };
  const engine = new ClaudeEngine({ store: {}, mcp: undefined } as never, { executablePath: () => undefined, adaptiveFor: () => undefined } as never, {
    loadSdk: async () => {
      await gate;
      return fake;
    },
  });
  const ac = new AbortController();
  const th = { id: 'th_abort', permissionMode: 'auto', planMode: false, effort: null, fast: false, engineState: {} } as unknown as Thread;
  const ctx = {
    thread: th,
    cwd: tmp,
    turnId: 'tu_1',
    input: { text: 'do something', attachments: [] },
    resolved: { provider: { id: 'cc', type: 'claude-code' }, model: { id: 'default' } },
    settings,
    signal: ac.signal,
    priorItems: async () => [],
    setEngineState: (patch: Record<string, unknown>) => (th.engineState = { ...(th.engineState ?? {}), ...patch }),
  } as unknown as TurnContext;
  try {
    const running = engine.runTurn(ctx);
    // The user stops the turn while the SDK is still loading; then it finishes loading.
    ac.abort();
    release();
    const outcome = await running;
    assert.equal(outcome.status, 'interrupted');
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 0, 'the message never reached Claude Code');
    assert.notEqual(th.engineState?.claudeSeen, 'tu_1', 'what was not sent is not marked as seen');
  } finally {
    engine.closeAll();
  }
});

test('B27: an exit during prompt preparation settles the unsent turn and preserves the startup error', { timeout: 5000 }, async () => {
  for (const throws of [false, true]) {
    const sent: unknown[] = [];
    let begin!: () => void;
    let close!: () => void;
    const preparing = new Promise<void>((resolve) => (begin = resolve));
    const closed = new Promise<void>((resolve) => (close = resolve));
    const fake: ClaudeSdk = {
      query: ({ prompt, options }) => {
        void (async () => { for await (const m of prompt) sent.push(m); })();
        return {
          async *[Symbol.asyncIterator]() {
            yield { type: 'system', subtype: 'init', session_id: 'not-accepted' };
            await preparing;
            options?.stderr?.('startup diagnostic\n');
            if (throws) throw new Error('SDK stopped');
          },
          close,
        } as unknown as QueryLike;
      },
    };
    const engine = new ClaudeEngine({ store: {} } as never, { executablePath: () => undefined, adaptiveFor: () => undefined } as never, { loadSdk: async () => fake });
    const thread = { id: 'th_early', permissionMode: 'auto', planMode: false, effort: null, fast: false, engineState: {} } as unknown as Thread;
    const ctx = {
      thread, cwd: tmp, turnId: 'tu_early', settings, signal: new AbortController().signal,
      input: { text: 'not delivered', attachments: [] },
      resolved: { provider: { id: 'cc', type: 'claude-code' }, model: { id: 'default' } },
      priorItems: async () => {
        begin();
        await closed; // the pump has already ended by the time the prompt can be enqueued
        return [];
      },
      setEngineState: (patch: Record<string, unknown>) => (thread.engineState = { ...thread.engineState, ...patch }),
    } as unknown as TurnContext;
    try {
      const result = await engine.runTurn(ctx);
      assert.equal(result.status, 'failed');
      assert.match(result.error ?? '', throws ? /SDK stopped.*startup diagnostic/ : /exited.*startup diagnostic/);
      assert.deepEqual(sent, []);
      assert.notEqual(thread.engineState?.claudeSeen, ctx.turnId);
      assert.equal(thread.engineState?.claudeSessionId, undefined);
    } finally {
      engine.closeAll();
    }
  }
});

// ───────────── Claude Code: environment ─────────────

test('claude env: inherited official credentials never reach a third-party gateway; nested sessions keep Git Bash', () => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { ANTHROPIC_API_KEY: 'sk-user', CLAUDE_CODE_OAUTH_TOKEN: 'own-login', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe', CLAUDECODE: '1', CLAUDE_CODE_SSE_PORT: '1234' });
    const provider = { id: 'gw', type: 'anthropic', runner: 'cli', baseUrl: 'https://gw.example', apiKey: 'gw-key', models: [], options: { inheritEnv: 'on' } } as never;
    const env = claudeEnv(settings, provider, 'glm-5');
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'gw-key');
    assert.equal(env.ANTHROPIC_API_KEY, undefined, 'the user’s own Anthropic key is not sent along');
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    const official = claudeEnv(settings, { id: 'cc', type: 'claude-code' } as never);
    assert.equal(official.CLAUDE_CODE_OAUTH_TOKEN, 'own-login');
    assert.equal(claudeEnv(settings).CLAUDE_CODE_OAUTH_TOKEN, 'own-login', 'controller keeps the official login too');
    assert.equal(official.CLAUDE_CODE_GIT_BASH_PATH, 'C:\\Git\\bin\\bash.exe');
    assert.equal(official.CLAUDE_CODE_SSE_PORT, undefined, 'the host session’s plumbing still goes');
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});

test('Claude provider proxy and custom headers take priority over global settings and provider env', () => {
  const global: Settings = { ...settings, proxy: { mode: 'custom', url: 'http://global.example:8080' } };
  const provider = {
    id: 'gw', type: 'anthropic', runner: 'cli', apiKey: 'gw-key', baseUrl: 'https://gw.example', models: [],
    env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Old: keep\r\nx-org: stale', HTTPS_PROXY: 'http://env.example', all_proxy: 'http://other.example', CLAUDE_CODE_OAUTH_TOKEN: 'ignored' },
    headers: { 'X-Org': 'new', 'X-Other': 'a: b' },
  };
  const env = claudeEnv(global, { ...provider, proxy: 'http://provider.example:1234' } as never);
  assert.equal(env.HTTP_PROXY, 'http://provider.example:1234');
  assert.equal(env.HTTPS_PROXY, env.HTTP_PROXY);
  assert.equal(env.all_proxy, undefined);
  assert.equal(env.ANTHROPIC_CUSTOM_HEADERS, 'X-Old: keep\nX-Org: new\nX-Other: a: b');
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
  const direct = claudeEnv(global, { ...provider, proxy: 'direct' } as never);
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) assert.equal(direct[k], undefined, k);
  assert.equal(claudeEnv(global, { ...provider, env: {}, proxy: 'auto' } as never).HTTPS_PROXY, global.proxy.url);
});

// ───────────── processes ─────────────

test('RpcPeer: a child that exits without closing its pipes still rejects what is pending, once', async () => {
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitCode: null as number | null });
  let exits = 0;
  const peer = new RpcPeer(proc as never, { name: 'agent', onNotification: () => {}, onRequest: () => null, onExit: () => void exits++ });
  const pending = peer.request('session/prompt');
  proc.exitCode = 1;
  proc.emit('exit', 1, null);
  assert.equal(peer.alive, false);
  await assert.rejects(pending, /agent exited with code 1 while waiting for session\/prompt/);
  assert.ok(proc.stdout.destroyed && proc.stderr.destroyed && proc.stdin.destroyed);
  proc.emit('close', 1);
  assert.equal(exits, 1);
});

test('RpcPeer: a final response in the pipe after exit wins before close, even on repeated shutdown', async () => {
  const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(), exitCode: null as number | null });
  let exits = 0;
  const peer = new RpcPeer(proc as never, { name: 'agent', onNotification: () => {}, onRequest: () => null, onExit: () => void exits++ });
  const pending = peer.request('session/prompt');
  peer.close();
  peer.close();
  await assert.rejects(peer.request('after-close'), /not running/);
  proc.exitCode = 0;
  proc.emit('exit', 0, null);
  proc.stdout.write('{"id":1,"result":"done"}\n');
  proc.emit('close', 0);
  assert.equal(await pending, 'done');
  assert.equal(exits, 1);
});

test('POSIX: timed-out probes and closed RPC launchers stop their grandchildren', { skip: process.platform === 'win32', timeout: 15_000 }, async () => {
  const cli = { file: process.execPath, prefix: [], resolved: process.execPath };
  for (const mode of ['probe', 'rpc']) {
    const marker = path.join(tmp, `stopped-${mode}`);
    const child = `process.on('SIGTERM', () => { require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'stopped'); process.exit(); });
      console.log(JSON.stringify({ method: 'ready' })); setTimeout(() => process.exit(), 8000);`;
    const launcher = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(child)}], { stdio: ['ignore', 'inherit', 'inherit'] });`;
    if (mode === 'probe') {
      const r = await runCli(cli, ['-e', launcher], { timeoutMs: 1500 });
      assert.match(r.out, /ready/);
    } else {
      const proc = spawnCli(cli, ['-e', launcher]);
      await new Promise<void>((resolve) => {
        const peer = new RpcPeer(proc, { name: 'wrapper', onNotification: () => peer.close(), onExit: () => resolve(), onRequest: () => null });
      });
    }
    assert.equal(fs.readFileSync(marker, 'utf8'), 'stopped');
  }
});

test('cmd.exe fallback: a batch file in a folder with spaces gets its arguments intact', { skip: process.platform !== 'win32' }, async () => {
  const dir = path.join(tmp, 'with space');
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'echo args.js');
  fs.writeFileSync(script, 'process.stdout.write(JSON.stringify(process.argv.slice(2)))');
  // Not an npm shim (no %~dp0 script reference), so it can only run through cmd.exe.
  const shim = path.join(dir, 'tool.cmd');
  fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`);
  const cli = resolveCli(shim)!;
  assert.equal(cli.viaCmd, shim);
  const args = ['plain', 'with space', 'a&b|c', 'q"uote', 'model_provider="openai"', 'trail\\', '(x86)'];
  const r = await runCli(cli, args, { timeoutMs: 20_000 });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(JSON.parse(r.out), args);
});

// ───────────── manager ─────────────

test('manager: a refresh never overlaps stopping a client that was switched off', async () => {
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  const store = new Store();
  store.load();
  const manager = new EngineManager(store);
  let refreshing = 0;
  let overlapped = false;
  const codex: EngineController = {
    id: 'codex',
    status: (): EngineStatus => ({ id: 'codex', label: 'Codex', installed: true, login: { state: 'signed_in' } }),
    refresh: async () => {
      refreshing++;
      await new Promise((r) => setTimeout(r, 50));
      refreshing--;
      return codex.status();
    },
    stop: async () => {
      if (refreshing) overlapped = true;
    },
  };
  manager.setLoader(async () => manager.register(codex));
  store.updateSettings({ externalRuntimes: ['codex'] });
  await manager.sync();
  const looking = manager.refresh({ probe: true });
  store.updateSettings({ externalRuntimes: [] });
  await Promise.all([looking, manager.sync()]);
  assert.equal(overlapped, false);
});
