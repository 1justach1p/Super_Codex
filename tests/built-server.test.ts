import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { McpServerState } from '../shared/mcp-types.ts';
import type { Bootstrap, EngineStatus, Item, Provider, RemoteInfo, Session, ThreadSnapshot } from '../shared/types.ts';
import { startMock } from './mock-provider.ts';
import type { Mock } from './mock-provider.ts';

// The app does not run the TypeScript sources the other tests import: it runs the server built
// by scripts/build-server.mjs, with the npm packages folded in and several parts split off to
// be loaded on demand. This drives that build over HTTP, the way the window and a phone do,
// through every part that is loaded late.

const ROOT = path.resolve(import.meta.dirname, '..');
const { serverEntry, buildState, sourceHash } = createRequire(import.meta.url)('../bin/server-entry.cjs') as {
  serverEntry(root: string, opts?: { rebuild?: boolean }): { file: string; built: boolean; note?: string };
  buildState(root: string): 'fresh' | 'stale' | 'missing';
  sourceHash(root: string): string;
};

let mock: Mock;
let tmp: string;
let outdir: string;
let server: ChildProcess;
let base: string;
let log = '';

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as net.AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

async function api<T>(method: string, url: string, body?: unknown): Promise<T> {
  const r = await fetch(base + url, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${url} → ${r.status}: ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(fn: () => Promise<T | undefined | false>, what: string, timeoutMs = 30_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}\n--- server log ---\n${log.slice(-2000)}`);
    await sleep(40);
  }
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-built-'));
  // A clean checkout has no web/dist. Exercise the same build path as the launcher
  // instead of requiring a separate manual build before `npm test`.
  const { ensureWeb } = createRequire(import.meta.url)('../bin/web-entry.cjs');
  const web = ensureWeb(ROOT);
  assert.ok(fs.existsSync(path.join(ROOT, 'web/dist/index.html')), web.note ?? 'web build missing');
  // Beside `server/`, as the real build is: the server finds the app's folder from where it runs.
  outdir = path.join(ROOT, `.server-dist-test-${process.pid}`);
  const b = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'build-server.mjs'), '--outdir', outdir, '--quiet'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(b.status, 0, `the build failed: ${b.stderr}`);
  mock = await startMock();
  const port = await freePort();
  // "Network access" is on so that a pairing code is drawn, but the server only listens on this
  // computer's own address: nothing is offered to the network by a test.
  server = spawn(process.execPath, [path.join(outdir, 'main.mjs'), '--port', String(port), '--lan', '--host', '127.0.0.1', '--data-dir', path.join(tmp, 'data')], { cwd: ROOT, env: { ...process.env, SUPER_CODEX_EXIT_ON_STDIN_CLOSE: '1' }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  server.stdout!.on('data', (d: Buffer) => (log += d.toString('utf8')));
  server.stderr!.on('data', (d: Buffer) => (log += d.toString('utf8')));
  base = `http://127.0.0.1:${port}`;
  await until(async () => fetch(`${base}/api/auth/status`).then((r) => r.ok, () => false), 'the built server to answer');
  // Nothing in these tests may leave this machine or use its proxy.
  await api('PATCH', '/api/settings', { proxy: { mode: 'none' }, checkpoints: false });
});

after(async () => {
  if (server && server.exitCode === null) {
    const gone = new Promise((r) => server.once('close', r));
    server.stdin!.end(); // asks for a clean shutdown
    await Promise.race([gone, sleep(6000)]);
    if (server.exitCode === null) server.kill();
  }
  await mock?.close();
  for (const dir of [outdir, tmp]) {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    } catch {
      /* a just-exited process may hold a folder for a moment; leftovers are harmless */
    }
  }
});

async function converse(type: Provider['type'], modelId: string, opts: { baseSuffix?: string; options?: Record<string, string>; text?: string } = {}): Promise<{ items: Item[]; dir: string }> {
  const provider = await api<Provider>('POST', '/api/providers', { name: `mock-${type}`, type, baseUrl: mock.url + (opts.baseSuffix ?? ''), apiKey: 'test-key', proxy: 'direct', models: [{ id: modelId }], options: opts.options });
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const ws = await api<{ id: string }>('POST', '/api/workspaces', { path: dir });
  const { thread } = await api<{ thread: { id: string } }>('POST', '/api/sessions', { workspaceId: ws.id, model: { providerId: provider.id, modelId }, permissionMode: 'full' });
  await api('POST', `/api/threads/${thread.id}/messages`, { text: opts.text ?? 'Please run the demo task for this workspace.' });
  const snap = await until(async () => {
    const s = await api<ThreadSnapshot>('GET', `/api/threads/${thread.id}`);
    return s.items.some((i) => i.type === 'turn_end') && s.thread.status !== 'running' ? s : undefined;
  }, `the ${type} turn to end`);
  return { items: snap.items, dir };
}

function expectDemo(r: { items: Item[]; dir: string }, what: string): void {
  const end = r.items.find((i) => i.type === 'turn_end');
  assert.equal(end?.type === 'turn_end' && end.status, 'completed', `${what}: ${JSON.stringify(end)}`);
  const tools = r.items.filter((i) => i.type === 'tool');
  assert.ok(tools.length >= 2 && tools.every((t) => t.type === 'tool' && t.status === 'completed'), `${what}: tools ran`);
  assert.equal(fs.readFileSync(path.join(r.dir, 'mock-output.txt'), 'utf8').trim(), 'hello from the mock provider', what);
  assert.ok(tools.some((t) => t.type === 'tool' && t.diffs?.length), `${what}: the write carries a diff`);
  assert.ok(r.items.some((i) => i.type === 'assistant' && i.text.includes('mock-output.txt')), `${what}: the answer is there`);
}

test('the build is recognised as made from the current sources, and a changed source makes it stale', () => {
  const stamp = JSON.parse(fs.readFileSync(path.join(outdir, 'build.json'), 'utf8')) as { sources: string };
  assert.equal(stamp.sources, sourceHash(ROOT));
  assert.match(stamp.sources, /^[0-9a-f]{40}$/);
  // The launchers' view of the real build folder: whatever its state, they get a file that exists.
  const entry = serverEntry(ROOT, { rebuild: false });
  assert.ok(fs.existsSync(entry.file));
  assert.equal(entry.built, buildState(ROOT) === 'fresh');
  // A copy of the app with one source edited: its build no longer counts.
  const copy = path.join(tmp, 'copy');
  fs.mkdirSync(path.join(copy, 'server-dist'), { recursive: true });
  fs.mkdirSync(path.join(copy, 'server'), { recursive: true });
  fs.writeFileSync(path.join(copy, 'server', 'main.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(copy, 'server-dist', 'main.mjs'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(copy, 'server-dist', 'build.json'), JSON.stringify({ sources: sourceHash(copy) }));
  assert.equal(buildState(copy), 'fresh');
  assert.equal(serverEntry(copy, { rebuild: false }).built, true);
  fs.writeFileSync(path.join(copy, 'server', 'main.ts'), 'export const a = 2;\n');
  assert.equal(buildState(copy), 'stale');
  const fallback = serverEntry(copy, { rebuild: false });
  assert.equal(fallback.built, false, 'stale build: the sources run');
  assert.equal(fallback.file, path.join(copy, 'server', 'main.ts'));
});

test('starts with nothing outside switched on, the page and the catalogue served', async () => {
  const boot = await api<Bootstrap>('GET', '/api/bootstrap');
  assert.deepEqual(boot.settings.externalRuntimes, []);
  assert.ok(boot.engines.length >= 6 && boot.engines.every((e) => e.enabled === false && e.installed === false));
  assert.match(boot.version, /^\d+\.\d+\.\d+/, 'the version is read from the app folder');
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /<div id="root">/, 'the built page is found from the built server');
  const presets = await api<{ id: string }[]>('GET', '/api/providers/presets');
  assert.ok(presets.length > 100, `the vendor catalogue is in the build (${presets.length} entries)`);
  assert.ok(presets.some((p) => p.id === 'deepseek') && presets.some((p) => p.id === 'codex'));
});

test('conversations through each protocol: tools, files, diffs', async () => {
  expectDemo(await converse('openai-chat', 'deepseek-v4-pro'), 'Chat Completions');
  expectDemo(await converse('openai-responses', 'gpt-6.2-sol', { baseSuffix: '/v1' }), 'Responses');
  // The Anthropic SDK is one of the parts the build loads on first use.
  expectDemo(await converse('anthropic', 'claude-fable-5-2'), 'Anthropic Messages');
  expectDemo(await converse('gemini', 'gemini-4-hydrogen'), 'Gemini');
});

test('the service controller reuses only the server advertised in its selected data directory', async () => {
  const { runningServer, serverHome, ensureServer } = createRequire(import.meta.url)('../desktop/server-control.cjs');
  const home = path.join(tmp, 'data');
  const args = ['--data-dir', tmp, `--data-dir=${home}`];
  assert.equal(serverHome(args), home);
  assert.equal(await runningServer(tmp), null);
  const attached = await ensureServer({ args });
  assert.equal(attached.owned, false);
  assert.equal(attached.pid, server.pid);
  assert.equal(attached.url, base);
  await attached.stop();
  assert.equal((await fetch(`${base}/`)).status, 200, 'detaching leaves the pre-existing server alive');
});

test('the shipped import worker reads a conversation upload', async () => {
  const r = await api<{ imported: { sessionId: string }[]; failed: unknown[] }>('POST', '/api/import/file?name=chat.json', [
    { role: 'user', content: 'worker test' }, { role: 'assistant', content: 'received' },
  ]);
  assert.deepEqual(r.failed, []);
  assert.equal(r.imported.length, 1);
  assert.ok(r.imported[0].sessionId);
});

test('one conversation can change native protocols without losing earlier turns', async () => {
  const ws = await api<{ id: string }>('POST', '/api/workspaces', { path: fs.mkdtempSync(path.join(tmp, 'switch-')) });
  const { thread } = await api<{ thread: { id: string } }>('POST', '/api/sessions', { workspaceId: ws.id });
  const url = `/api/threads/${thread.id}`;
  const choices = [
    ['anthropic', 'claude-fable-5-2'], ['openai-responses', 'gpt-6.2-sol'], ['gemini', 'gemini-4-hydrogen'], ['openai-chat', 'deepseek-v4-pro'],
  ] as const;
  for (const [i, [type, modelId]] of choices.entries()) {
    const provider = await api<Provider>('POST', '/api/providers', { type, name: `switch-${type}`, baseUrl: mock.url + (type === 'openai-responses' ? '/v1' : ''), apiKey: 'demo', proxy: 'direct', models: [{ id: modelId }] });
    await api('PATCH', url, { model: { providerId: provider.id, modelId } });
    const before = mock.requests.length;
    await api('POST', `${url}/messages`, { text: `[plain] protocol-round-${i}` });
    const snapshot = await until(async () => {
      const snap = await api<ThreadSnapshot>('GET', url);
      return snap.items.filter((it) => it.type === 'turn_end').length > i && snap.thread.status !== 'running' && snap;
    }, `the ${type} hand-off`);
    assert.ok(snapshot.items.some((it) => it.type === 'assistant' && it.text.includes(`protocol-round-${i}`)), type);
    const requests = mock.requests.slice(before).map((r) => JSON.stringify(r.body));
    assert.ok(requests.some((body) => body.includes('protocol-round-0') && body.includes(`protocol-round-${i}`)), `${type} received both earlier and current messages`);
  }
});

test('a conversation is one of two kinds, whatever a client sends', async () => {
  // The kind decides what the window shows and which tools a conversation gets; a value that is
  // neither would be stored for good and shown as a bare key in every list.
  const ws = await api<{ id: string }>('POST', '/api/workspaces', { path: fs.mkdtempSync(path.join(tmp, 'ws-')) });
  const made = await api<{ session: Session }>('POST', '/api/sessions', { workspaceId: ws.id, kind: 'code' });
  assert.equal(made.session.kind, 'coding', 'an unknown kind is not stored');
  const chat = await api<Session>('PATCH', `/api/sessions/${made.session.id}`, { kind: 'chat' });
  assert.equal(chat.kind, 'chat');
  const still = await api<Session>('PATCH', `/api/sessions/${made.session.id}`, { kind: 'nonsense', pinned: 1 });
  assert.deepEqual([still.kind, still.pinned], ['chat', true]);
});

test('an MCP server is connected through the protocol library loaded on demand', async () => {
  const notes = path.join(tmp, 'notes.txt');
  await api('PUT', '/api/mcp/notes', { type: 'stdio', command: process.execPath, args: [path.join(ROOT, 'tests', 'fake-mcp-server.mjs')], env: { FAKE_MCP_NOTES: notes }, enabled: true });
  const state = await until(async () => {
    const list = await api<McpServerState[]>('GET', '/api/mcp');
    const s = list.find((x) => x.name === 'notes');
    if (s?.state === 'error') throw new Error(`MCP server failed: ${s.error}`);
    return s?.state === 'ready' && s.tools.length ? s : undefined;
  }, 'the MCP server to list its tools');
  assert.deepEqual(state.tools.map((t) => t.name).sort(), ['boom', 'echo', 'picture', 'write_note']);
});

test('switching a client on loads its bridge from the build; switching it off again leaves nothing behind', async () => {
  await api('PATCH', '/api/settings', { externalRuntimes: ['opencode'] });
  const on = await until(async () => {
    const list = await api<EngineStatus[]>('GET', '/api/engines');
    const e = list.find((x) => x.id === 'opencode');
    return e?.enabled && !e.checking ? list : undefined;
  }, 'the client to be looked at');
  for (const e of on) assert.equal(e.enabled, e.id === 'opencode', e.id);
  assert.ok(!/\[engines\]/.test(log), `no bridge failed to load: ${log.slice(-400)}`);
  await api('PATCH', '/api/settings', { externalRuntimes: [] });
  const off = await until(async () => {
    const list = await api<EngineStatus[]>('GET', '/api/engines');
    return list.every((e) => !e.enabled) ? list : undefined;
  }, 'the client to be off again');
  assert.ok(off.every((e) => e.installed === false));
});

test('the pairing code is drawn (the drawing code is loaded on demand too)', async () => {
  const remote = await api<RemoteInfo>('GET', '/api/remote');
  assert.equal(remote.enabled, true);
  assert.match(remote.pairingCode, /^\d{6}$/);
  if (remote.urls.length) {
    assert.match(remote.qrSvg, /^<svg[\s\S]*<\/svg>\s*$/, 'a QR code as an SVG picture');
    assert.match(remote.qrUrl, /#pair=/);
  } else assert.equal(remote.qrSvg, '', 'a computer without a network address has nothing to show');
});
