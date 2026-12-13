import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Item, Thread } from '../shared/types.ts';
import { Auth } from '../server/auth.ts';
import type { Engine, TurnContext, TurnOutcome } from '../server/engines/types.ts';
import { Router, sendFileStream, serveStatic } from '../server/http.ts';
import { dispatcherFor, fetchWith, resetEnvRoute } from '../server/net.ts';
import { dataDir, ensureDataDirs, setDataHome, threadDir } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { DEFAULT_SETTINGS, Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { HttpError } from '../server/util.ts';

// Regressions found in the review of the server core (runtime, store, HTTP, auth, start-up).

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let providerId: string;

/** A stand-in for the built-in engine whose turns the tests drive by hand. */
interface Call {
  ctx: TurnContext;
  finish(o?: TurnOutcome): void;
}
const calls: Call[] = [];
let running = 0;
let maxRunning = 0;
const engine: Engine = {
  id: 'native',
  runTurn(ctx) {
    running++;
    maxRunning = Math.max(maxRunning, running);
    return new Promise<TurnOutcome>((resolve) => {
      const finish = (o: TurnOutcome = { status: 'completed' }) => {
        running--;
        resolve(o);
      };
      ctx.signal.addEventListener('abort', () => finish({ status: 'interrupted' }), { once: true });
      calls.push({ ctx, finish });
    });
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
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-core-'));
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
  for (const c of calls) c.finish();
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
  return runtime.createSession(ws.id, { model: { providerId, modelId: 'm1' }, title: 'core' }).thread;
}

/** Hold the snapshot taken after a turn, so the test can act while the turn is wrapping up. */
function holdClosingSnapshot(): { release(): void; reached: Promise<void> } {
  let release!: () => void;
  let reached!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const reachedP = new Promise<void>((r) => (reached = r));
  const snaps = runtime.snapshots as unknown as Record<string, unknown>;
  const take = snaps.take;
  const changed = snaps.changed;
  let n = 0;
  snaps.take = async () => {
    if (n++ === 0) return 'tree_before';
    reached();
    await gate;
    snaps.take = take;
    snaps.changed = changed;
    return 'tree_after';
  };
  snaps.changed = async () => [];
  return { release, reached: reachedP };
}

test('a message sent while a turn wraps up is not lost: it goes out as the next turn, without a second user row', async () => {
  store.updateSettings({ checkpoints: true });
  const th = newThread();
  const hold = holdClosingSnapshot();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'first' });
  const first = await until(() => calls[start], 'the first turn');
  first.finish();
  await hold.reached;
  // The engine is done; the turn is still on record-keeping.
  assert.equal(runtime.isRunning(th.id), true);
  assert.deepEqual(await runtime.sendMessage(th.id, { text: 'second' }), { queued: false });
  hold.release();
  const next = await until(() => calls[start + 1], 'the follow-up turn');
  assert.equal(next.ctx.input.text, 'second', 'the model hears the message');
  next.finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  const users = (await store.getItems(th.id)).filter((i) => i.type === 'user');
  assert.deepEqual(users.map((u) => (u as { text: string }).text), ['first', 'second'], 'one row per message');
  assert.equal(store.threads.get(th.id)!.queued.length, 0);
  store.updateSettings({ checkpoints: false });
});

test('a wake that arrives while a turn wraps up starts a turn once it is over', async () => {
  store.updateSettings({ checkpoints: true });
  const th = newThread();
  const hold = holdClosingSnapshot();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'go' });
  (await until(() => calls[start], 'the turn')).finish();
  await hold.reached;
  runtime.wake(th.id, 'Background command finished (exit code 0): build');
  hold.release();
  const woke = await until(() => calls[start + 1], 'the wake turn');
  assert.equal(woke.ctx.input.text, '');
  woke.finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  assert.ok((await store.getItems(th.id)).some((i) => i.type === 'notice' && i.code === 'WAKE'));
  store.updateSettings({ checkpoints: false });
});

test('two messages sent at once never run two turns in one thread', async () => {
  const th = newThread();
  const start = calls.length;
  maxRunning = running;
  // A slash command is looked up on disk before the turn starts: the second message arrives meanwhile.
  await Promise.all([runtime.sendMessage(th.id, { text: '/not-a-command one' }), runtime.sendMessage(th.id, { text: 'two' })]);
  (await until(() => calls[start], 'the first turn')).finish();
  (await until(() => calls[start + 1], 'the second turn')).finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  assert.equal(maxRunning, 1, 'one turn at a time');
  assert.equal(calls.length, start + 2);
});

test('deleting a running conversation waits for its turn, and nothing written afterwards brings it back', async () => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'work' });
  const c = await until(() => calls[start], 'the turn');
  // What an engine does while it unwinds after being stopped.
  c.ctx.signal.addEventListener('abort', () => {
    setTimeout(() => {
      c.ctx.setEngineState({ marks: { [c.ctx.turnId]: 1 } });
      void c.ctx.add({ type: 'assistant', text: 'late' });
    }, 30);
  });
  await runtime.deleteThread(th.id);
  await new Promise((r) => setTimeout(r, 600));
  assert.equal(store.threads.has(th.id), false);
  assert.equal(fs.existsSync(threadDir(th.id)), false, 'no folder made again');
  // And straight at the store.
  store.putThread(th);
  await store.putItem({ id: 'it_x', threadId: th.id, turnId: 'tu_x', ts: Date.now(), type: 'notice', level: 'info', text: 'x' } as Item);
  await store.flush();
  assert.equal(store.threads.has(th.id), false);
  assert.equal(fs.existsSync(threadDir(th.id)), false);
});

test('a turn without a snapshot makes the rewind unavailable instead of putting back only part of the files', async () => {
  const th = newThread();
  const start = calls.length;
  await runtime.sendMessage(th.id, { text: 'change things' });
  (await until(() => calls[start], 'the turn')).finish();
  await until(() => !runtime.isRunning(th.id), 'idle');
  const user = (await store.getItems(th.id)).find((i) => i.type === 'user')!;
  const cp = await runtime.checkpoint(th.id, user.id);
  assert.equal(cp.available, false);
  assert.match(cp.reason ?? '', /turned off/);
  await assert.rejects(runtime.restoreCode(th.id, user.id), (e) => e instanceof HttpError && e.status === 409 && /turned off/.test(e.message));
});

test('snapshots of a folder that is gone are not restored into another one', async () => {
  const th = newThread();
  const turnId = 'tu_gone';
  await store.putItem({ id: 'it_user_gone', threadId: th.id, turnId, ts: Date.now(), type: 'user', text: 'x' } as Item);
  await store.writeThreadFile(th.id, 'snapshots.json', { [turnId]: { before: 'a', after: 'b', files: ['f.txt'], workspaceId: 'ws_gone' } });
  const cp = await runtime.checkpoint(th.id, 'it_user_gone');
  assert.equal(cp.available, false);
  assert.match(cp.reason ?? '', /no longer exists/);
});

test('store: a reload keeps a thread whose last turn failed as it was', async () => {
  const th = newThread();
  store.updateThread(th.id, { status: 'error', lastError: 'boom' });
  await store.putItem({ id: 'it_end', threadId: th.id, turnId: 'tu_1', ts: Date.now(), type: 'turn_end', status: 'failed', durationMs: 1 } as Item);
  await store.putItem({ id: 'it_note', threadId: th.id, turnId: 'tu_2', ts: Date.now(), type: 'notice', level: 'warn', text: 'Goal paused because the turn failed.' } as Item);
  await store.flush();
  const again = new Store();
  again.load();
  assert.equal(again.threads.get(th.id)?.status, 'error');
  const items = await again.getItems(th.id);
  assert.equal(items.filter((i) => i.type === 'turn_end').length, 1, 'no "interrupted" end added');
});

// ───────────── HTTP, auth, network ─────────────

test('router: a malformed escape is a 400, not a server error', () => {
  const r = new Router();
  r.get('/api/x/:id', () => 1);
  assert.throws(() => r.match('GET', '/api/x/%E0%A4%A'), (e) => e instanceof HttpError && e.status === 400);
  assert.equal(r.match('GET', '/api/x/a%2Fb')?.params.id, 'a/b');
});

test('static files: a sibling folder sharing the prefix is not served', async () => {
  const base = fs.mkdtempSync(path.join(tmp, 'static-'));
  const root = path.join(base, 'dist');
  fs.mkdirSync(path.join(base, 'dist-old'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(base, 'dist-old', 'secret.txt'), 'secret');
  const req = { headers: {}, method: 'GET' } as IncomingMessage;
  const res = {} as ServerResponse;
  assert.equal(await serveStatic(req, res, root, '/..%2Fdist-old%2Fsecret.txt'), false);
  await assert.rejects(serveStatic(req, res, root, '/%E0'), (e) => e instanceof HttpError && e.status === 400);
});

test('file streams are closed when the client goes away', async () => {
  let src: fs.ReadStream | undefined;
  const server = http.createServer((_req, res) => {
    res.writeHead(200);
    src = fs.createReadStream(process.execPath);
    sendFileStream(src, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  await new Promise<void>((resolve) => {
    const req = http.get({ port: (server.address() as AddressInfo).port, host: '127.0.0.1' }, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', () => {});
  });
  await until(() => src?.destroyed, 'the file stream to close', 3000);
  await new Promise<void>((r) => server.close(() => r()));
});

test('auth: a malformed device cookie is ignored, and relayed requests are not "this computer"', () => {
  const auth = new Auth();
  auth.load();
  const mk = (headers: Record<string, string>) => ({ headers: { host: 'localhost', ...headers }, socket: { remoteAddress: '127.0.0.1' }, method: 'GET' }) as unknown as IncomingMessage;
  assert.doesNotThrow(() => auth.check(mk({ cookie: 'sc_device=%E0%A4%A' })));
  assert.equal(auth.check(mk({})).local, true);
  assert.equal(auth.check(mk({ 'x-forwarded-for': '203.0.113.9' })).authorized, false);
  assert.equal(auth.check(mk({ forwarded: 'for=203.0.113.9' })).local, false);
});

test('net: an existing client follows ALL_PROXY changes and respects NO_PROXY', async () => {
  const server = http.createServer((_req, res) => res.end('ok'));
  const proxy = http.createServer((req, res) => res.end(req.url));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const saved = { ...process.env };
  for (const k of Object.keys(saved)) if (/^(https?|all|no)_proxy$/i.test(k)) delete process.env[k];
  try {
    const f = fetchWith(dispatcherFor({ ...DEFAULT_SETTINGS, proxy: { mode: 'env' } }));
    assert.equal(await (await f(url)).text(), 'ok');
    process.env.ALL_PROXY = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    resetEnvRoute();
    assert.equal(await (await f(url)).text(), url, 'the proxy received the absolute URL');
    process.env.NO_PROXY = '127.0.0.1';
    assert.equal(await (await f(url)).text(), 'ok', 'the old handle still dispatches directly for exceptions');
  } finally {
    delete process.env.ALL_PROXY;
    delete process.env.NO_PROXY;
    Object.assign(process.env, saved);
    resetEnvRoute();
    await new Promise<void>((r) => proxy.close(() => r()));
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('net: explicit proxy routes are capped', () => {
  const first = dispatcherFor({ ...DEFAULT_SETTINGS, proxy: { mode: 'custom', url: 'http://127.0.0.1:1' } });
  for (let i = 2; i < 40; i++) dispatcherFor({ ...DEFAULT_SETTINGS, proxy: { mode: 'custom', url: `http://127.0.0.1:${i}` } });
  assert.notEqual(dispatcherFor({ ...DEFAULT_SETTINGS, proxy: { mode: 'custom', url: 'http://127.0.0.1:1' } }), first, 'the oldest was let go');
});

// ───────────── start-up ─────────────

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

function startServer(home: string, args: string[] = []): { child: ChildProcess; out: () => string; exited: Promise<number | null> } {
  let out = '';
  const child = spawn(process.execPath, [path.join(ROOT, 'server', 'main.ts'), '--data-dir', home, ...args], { cwd: ROOT, env: { ...process.env, SUPER_CODEX_EXIT_ON_STDIN_CLOSE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  child.stdout!.on('data', (d) => (out += d));
  child.stderr!.on('data', (d) => (out += d));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return { child, out: () => out, exited };
}

function get(port: number, agent?: http.Agent): Promise<number> {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/auth/status', agent }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode ?? 0));
    });
    req.setTimeout(2000, () => req.destroy());
    req.on('error', () => resolve(0));
  });
}

test('start-up: bad options stop it; server.json is written; a second server for the same data exits with 3; a port change applies at once', { timeout: 60_000 }, async () => {
  const bad = startServer(path.join(tmp, 'bad'), ['--requre-auth']);
  assert.equal(await bad.exited, 2);
  assert.match(bad.out(), /Unknown option: --requre-auth/);
  const certOnly = startServer(path.join(tmp, 'bad'), ['--cert', 'x.pem']);
  assert.equal(await certOnly.exited, 2);

  const home = path.join(tmp, 'srv');
  const [p1, p2] = [await freePort(), await freePort()];
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ lan: { enabled: false, port: p1 } }));
  const a = startServer(home);
  try {
    const file = path.join(home, 'server.json');
    const info = await until(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')), 'server.json', 30_000);
    assert.equal(info.pid, a.child.pid);
    assert.equal(info.port, p1);
    assert.equal(info.host, '127.0.0.1');
    assert.equal(info.url, `http://localhost:${p1}`);
    assert.equal(typeof info.startedAt, 'number');

    const b = startServer(home);
    assert.equal(await b.exited, 3);
    assert.match(b.out(), new RegExp(`already running at http://localhost:${p1} \\(pid ${a.child.pid}\\)`));

    // A browser keeps its connection alive and keeps asking: the move must not wait for it.
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    let polling = true;
    const poll = (async () => {
      while (polling) {
        await get(p1, agent);
        await new Promise((r) => setTimeout(r, 100));
      }
    })();
    const body = JSON.stringify({ lan: { enabled: false, port: p2 } });
    let advertisedPort: string | undefined;
    const status = await new Promise<number>((resolve) => {
      const req = http.request({ host: '127.0.0.1', port: p1, path: '/api/settings', method: 'PATCH', agent, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        advertisedPort = String(res.headers['x-super-codex-port']);
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', () => resolve(0));
      req.end(body);
    });
    assert.equal(status, 200);
    assert.equal(advertisedPort, String(p2));
    const t0 = Date.now();
    await until(async () => (await get(p2)) === 200, 'the new port', 8000);
    assert.ok(Date.now() - t0 < 6000, 'moved in seconds, not after the keep-alive timeout');
    await until(() => JSON.parse(fs.readFileSync(file, 'utf8')).port === p2, 'server.json to follow', 5000);
    polling = false;
    await poll;
    agent.destroy();

    // A clean stop removes the file.
    a.child.stdin!.end();
    await a.exited;
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(path.join(home, 'server.lock')), false);
  } finally {
    if (a.child.exitCode === null) a.child.kill();
  }
});

test('start-up: exclusion starts before server.json, and two starters recovering a stale lock cannot both win', { timeout: 45_000 }, async () => {
  const home = path.join(tmp, 'race');
  const lock = path.join(home, 'server.lock');
  const file = path.join(home, 'server.json');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, String(process.pid)), '');
  const args = ['--no-lan', '--port', '0', '--require-auth'];
  const blocked = startServer(home, args);
  assert.equal(await blocked.exited, 3, blocked.out());
  assert.equal(fs.existsSync(file), false);
  // The child we just waited for is now a dead owner.
  fs.renameSync(path.join(lock, String(process.pid)), path.join(lock, String(blocked.child.pid)));
  const contenders = [startServer(home, args), startServer(home, args)];
  try {
    const info = await until(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')), 'a single owner', 20_000);
    const winner = contenders.find((s) => s.child.pid === info.pid)!;
    const loser = contenders.find((s) => s !== winner)!;
    assert.ok(winner);
    await until(() => loser.child.exitCode !== null, 'the other starter to exit', 10_000);
    assert.equal(await loser.exited, 3, loser.out());
    assert.deepEqual(fs.readdirSync(lock), [String(info.pid)]);
    assert.equal(await get(info.port), 200);
    assert.match(winner.out(), /Pairing code:\s+\d{6}/, 'the first local device can still pair under --require-auth');
    assert.ok(!fs.readdirSync(home).some((name) => name.startsWith('starting-')));
    winner.child.stdin!.end();
    assert.equal(await winner.exited, 0);
    assert.equal(fs.existsSync(lock), false);
  } finally {
    for (const s of contenders) if (s.child.exitCode === null) s.child.kill();
    await Promise.all(contenders.map((s) => s.exited));
  }
});

test('API: only one client can reclaim a queued draft, workspace HTML is inert, and settings never echo proxy passwords', { timeout: 30_000 }, async () => {
  const home = path.join(tmp, 'api');
  const dir = path.join(home, 'threads', 'th_api');
  const root = path.join(tmp, 'api-project');
  fs.mkdirSync(root);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(root, 'page.html'), '<h1>Hello</h1>');
  fs.writeFileSync(path.join(home, 'state.json'), JSON.stringify({ workspaces: [{ id: 'ws_api', path: root }] }));
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ proxy: { mode: 'none' } }));
  fs.writeFileSync(path.join(dir, 'thread.json'), JSON.stringify({ id: 'th_api', workspaceId: 'ws_api', status: 'idle', queued: [{ id: 'q1', text: 'edit me', ts: 1 }] }));
  const s = startServer(home, ['--host', '127.0.0.1', '--port', '0']);
  try {
    const file = path.join(home, 'server.json');
    const info = await until(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')), 'API server', 15_000);
    const base = `http://127.0.0.1:${info.port}/api`;
    assert.doesNotMatch(s.out(), /Pairing code:\s+\d{6}/);
    const remove = () => fetch(`${base}/threads/th_api/queued/q1`, { method: 'DELETE' });
    const replies = await Promise.all([remove(), remove()]);
    assert.deepEqual(replies.map((r) => r.status).sort(), [200, 409]);
    assert.equal((await replies.find((r) => r.status === 409)!.json()).code, 'NOT_QUEUED');
    const raw = await fetch(`${base}/ws/ws_api/raw?path=page.html`);
    assert.equal(raw.status, 200);
    assert.match(raw.headers.get('content-security-policy') ?? '', /(?:^|;\s*)sandbox\s*(?:;|$)/);
    assert.equal(await raw.text(), '<h1>Hello</h1>');

    const patch = (url: string) => fetch(`${base}/settings`, { method: 'PATCH', body: JSON.stringify({ proxy: { mode: 'custom', url } }) });
    const url = 'http://user:private-value@proxy.test:8888';
    const masked = 'http://user:••••••@proxy.test:8888';
    assert.equal((await (await patch(url)).json()).proxy.url, masked);
    assert.equal((await (await patch(masked)).json()).proxy.url, masked);
    const changed = await patch(masked.replace('8888', '8889'));
    assert.equal(changed.status, 400);
    assert.equal((await changed.json()).code, 'PROXY_PASSWORD_REQUIRED');
    const boot = await (await fetch(`${base}/bootstrap`)).json();
    assert.equal(boot.settings.proxy.url, masked);
    assert.ok(!JSON.stringify(boot).includes('private-value'));
    assert.deepEqual(boot.threads[0].queued, []);
    assert.deepEqual(await (await fetch(`${base}/proxy`)).json(), { source: 'custom', url: masked });
    s.child.stdin!.end();
    assert.equal(await s.exited, 0);
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).proxy.url, url);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'thread.json'), 'utf8')).queued, []);
  } finally {
    if (s.child.exitCode === null) s.child.kill();
    await s.exited;
  }
});
