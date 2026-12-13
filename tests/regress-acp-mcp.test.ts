import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { MCP_MASK, type McpServerConfig } from '../shared/mcp-types.ts';
import type { AcpAgentConfig, Item, PermissionMode, Provider } from '../shared/types.ts';
import { createAcpRuntime, realPath } from '../server/engines/acp/engine.ts';
import type { AcpEngine } from '../server/engines/acp/engine.ts';
import { pickMode } from '../server/engines/acp/mapping.ts';
import { findProgram } from '../server/engines/acp/terminals.ts';
import { EngineManager } from '../server/engines/manager.ts';
import { discoverServers, parseJsonc } from '../server/mcp/discover.ts';
import { McpManager, expandVars, maskArgs, normalizeConfig } from '../server/mcp/manager.ts';
import { freeName } from '../server/mcp/routes.ts';
import { APP_ROOT, dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Regression tests for the ACP engine and the MCP client: workspace boundaries, plan mode,
// terminals left with background processes, idle stops during start-up, hostile MCP output,
// secrets in URLs and arguments, and the configuration readers.

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = path.join(here, 'fake-acp-agent.mjs');
const FAKE_MCP = path.join(here, 'fake-mcp-server.mjs');
const isWindows = process.platform === 'win32';

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let manager: EngineManager;
let engine: AcpEngine;
let mcp: McpManager;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-regress-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, externalRuntimes: ['gemini', 'kimi', 'opencode', 'qwen', 'acp'] });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  manager = new EngineManager(store);
  const acp = createAcpRuntime({ runtime, manager }, { cancelGraceMs: 600, detectVersion: false, openTerminal: () => true });
  engine = acp.engine;
  runtime.registerEngine(engine);
  for (const c of acp.controllers) manager.register(c);
  mcp = new McpManager(store, path.join(tmp, 'home', 'mcp.json'));
  mcp.load();
  runtime.mcp = mcp;
});

after(async () => {
  await runtime.shutdown();
  await mcp.shutdown();
  await store.flush();
  await registry.flush();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch {
    /* Windows may hold a just-exited child's folder for a moment */
  }
});

// ───────────── helpers ─────────────

let seq = 0;
function fake(env: Record<string, string> = {}, agent: AcpAgentConfig['agent'] = 'custom'): { provider: Provider; state: string } {
  const state = path.join(tmp, `state-${++seq}`);
  const provider = registry.create({ type: 'acp', name: `regress-${seq}`, acp: { agent, command: process.execPath, args: [FAKE_ACP], env: { FAKE_ACP_STATE: state, ...env } } });
  return { provider, state };
}

function log(state: string): { kind: string; params?: { mcpServers?: { name: string }[] } }[] {
  try {
    return fs.readFileSync(path.join(state, 'log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

function thread(provider: Provider, mode: PermissionMode = 'ask'): { threadId: string; dir: string } {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const ws = store.createWorkspace(dir);
  const { thread: th } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'default' }, permissionMode: mode });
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

async function send(threadId: string, text: string): Promise<Item[]> {
  await runtime.sendMessage(threadId, { text, attachments: [] });
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await sleep(5);
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > 30_000) throw new Error('turn did not finish in time');
    await sleep(15);
  }
  const items = await store.getItems(threadId);
  const turnId = items[items.length - 1]?.turnId;
  return items.filter((i) => i.turnId === turnId);
}

const texts = (items: Item[]) => items.filter((i) => i.type === 'assistant').map((i) => (i as { text: string }).text);
const end = (items: Item[]) => items.find((i) => i.type === 'turn_end') as Extract<Item, { type: 'turn_end' }> | undefined;

// ───────────── ACP ─────────────

test('ACP reads and writes GBK and BOM-marked text without changing their encoding', async () => {
  const { threadId, dir } = thread(fake().provider, 'full');
  const file = path.join(dir, 'input.txt');
  const gbk = (word: string) => Buffer.concat([Buffer.from('c4e3bac3', 'hex'), Buffer.from(`\r\n${word}\r\n`)]);
  const utf16 = (word: string) => Buffer.from(`\ufeff你好\r\n${word}\r\n`, 'utf16le');
  const utf8 = (word: string) => Buffer.from(`\ufeff你好\r\n${word}\r\n`);
  for (const encode of [gbk, utf8, utf16, (word: string) => utf16(word).swap16()]) {
    fs.writeFileSync(file, encode('old'));
    const items = await send(threadId, '[roundtrip]');
    assert.deepEqual(texts(items), ['Read: "你好\\r\\nold\\r\\n"']);
    assert.deepEqual(fs.readFileSync(file), encode('new'));
  }
  const stats = store.threads.get(threadId)!.stats;
  assert.deepEqual([stats.added, stats.removed], [4, 4]);
  const original = gbk('old');
  fs.writeFileSync(file, original);
  assert.match(texts(await send(threadId, '[roundtrip] [emoji]')).join(''), /Refused: .*GBK/i);
  assert.deepEqual(fs.readFileSync(file), original, 'no replacement characters written');
});

test('ACP refuses binary or undecodable files even on a direct write without a prior read', async () => {
  const { threadId, dir } = thread(fake().provider, 'full');
  const file = path.join(dir, 'input.txt');
  // NUL-containing data, a valid GBK prefix with a truncated final character, and a malformed UTF-8 BOM file.
  for (const original of [Buffer.from('a\0b'), Buffer.from('c4e3bac381', 'hex'), Buffer.from('efbbbfc4e3bac3', 'hex')]) {
    fs.writeFileSync(file, original);
    assert.match(texts(await send(threadId, '[roundtrip]'))[0], /^Refused:/);
    assert.match(texts(await send(threadId, '[fswrite:input.txt]'))[0], /^Write refused:/);
    assert.deepEqual(fs.readFileSync(file), original);
  }
});

test('ACP refuses terminal/create without a permission prompt in read-only and fallback plan modes', async () => {
  for (const planMode of [false, true]) {
    const f = fake(planMode ? { FAKE_ACP_BARE: '1' } : {});
    const { threadId, dir } = thread(f.provider, planMode ? 'full' : 'readonly');
    if (planMode) runtime.updateThread(threadId, { planMode });
    assert.match(texts(await send(threadId, '[terminal-direct]'))[0], /^Terminal refused: .*read-only/);
    assert.ok(!fs.existsSync(path.join(dir, 'ran.txt')));
  }
});

test('ACP JSON result blocks are output, not guessed input, even before the final status', async () => {
  const { threadId } = thread(fake().provider);
  const rows = (await send(threadId, '[json-results]')).filter((i) => i.type === 'tool');
  assert.deepEqual(rows.map((r) => r.input), [undefined, { query: 'notes' }, undefined]);
  assert.deepEqual(rows.map((r) => r.output), Array(3).fill('{"path":"result.txt","rows":[1,2]}'));
});

test('ACP counts a relative diff and the corresponding absolute write once, keeping extra JSON results', async () => {
  const { threadId, dir } = thread(fake().provider, 'full');
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'sub', 'notes.txt'), 'old\n');
  const row = (await send(threadId, '[relative-diff]')).find((i) => i.type === 'tool')!;
  const stats = store.threads.get(threadId)!.stats;
  assert.deepEqual([stats.added, stats.removed], [2, 1]);
  assert.deepEqual(JSON.parse(row.output!), { rows: 2 });
});

test('ACP terminal sign-in expires without refresh and does not pin the idle client', async () => {
  const { provider } = fake({ FAKE_ACP_AUTH: 'required' }, 'gemini');
  assert.equal((await manager.login('gemini', 'fake-terminal')).login?.state, 'pending');
  assert.ok(engine.running(provider.id));
  engine.stopIdle(Date.now() + 60_000);
  assert.ok(!engine.running(provider.id), 'the login is in a separate terminal process');
  const status = () => manager.statuses().find((s) => s.id === 'gemini')?.login?.state;
  assert.equal(status(), 'pending');
  engine.stopIdle(Date.now() + 11 * 60_000);
  assert.equal(status(), 'signed_out');
});

test('ACP idle cleanup still protects an in-flight authenticate RPC', async () => {
  const f = fake({ FAKE_ACP_AUTH: 'required', FAKE_ACP_OAUTH_DELAY: '800' }, 'kimi');
  const login = manager.login('kimi', 'fake-oauth');
  await waitFor(() => log(f.state).some((e) => e.kind === 'authenticate'), 'authenticate');
  engine.stopIdle(Date.now() + 60_000);
  assert.ok(engine.running(f.provider.id));
  assert.equal((await login).login?.state, 'signed_in');
});

test('ACP omits partially disabled MCP servers at creation and reloads when switches change', async () => {
  const f = fake();
  const { threadId } = thread(f.provider);
  const config = { type: 'stdio' as const, command: process.execPath, args: [FAKE_MCP] };
  mcp.upsert('available', config);
  mcp.upsert('restricted', { ...config, disabledTools: ['write_note'] });
  try {
    await mcp.ready(20_000);
    await send(threadId, '[plain] first');
    await send(threadId, '[plain] same settings');
    mcp.upsert('available', { ...config, disabledTools: ['boom'] });
    assert.equal(end(await send(threadId, '[plain] after disabling'))?.status, 'completed');
    const requests = log(f.state).filter((e) => e.kind === 'session/new' || e.kind === 'session/load');
    assert.deepEqual(requests.map((e) => [e.kind, e.params?.mcpServers?.map((s) => s.name)]), [['session/new', ['available']], ['session/load', []]]);
  } finally {
    await mcp.remove('available');
    await mcp.remove('restricted');
  }
});

test('plan mode holds an agent without a plan mode of its own to read-only, even under full access', async () => {
  const f = fake({ FAKE_ACP_BARE: '1' });
  const { threadId, dir } = thread(f.provider, 'full');
  runtime.updateThread(threadId, { planMode: true });
  const items = await send(threadId, '[fswrite]');
  assert.match(texts(items)[0] ?? '', /^Write refused: .*read-only/);
  assert.ok(!fs.existsSync(path.join(dir, 'unasked.txt')));
});

test('a link inside the workspace does not lead a write outside it', async () => {
  const f = fake();
  const { threadId, dir } = thread(f.provider, 'auto');
  const outside = fs.mkdtempSync(path.join(tmp, 'outside-'));
  fs.symlinkSync(outside, path.join(dir, 'link'), isWindows ? 'junction' : 'dir');
  const items = await send(threadId, '[fswrite:link/escaped.txt]');
  assert.match(texts(items)[0] ?? '', /^Write refused: .*outside the workspace/);
  assert.ok(!fs.existsSync(path.join(outside, 'escaped.txt')));
  // An ordinary file inside is still written.
  const ok = await send(threadId, '[fswrite:sub/inside.txt]');
  assert.deepEqual(texts(ok), ['Wrote it.']);
  assert.ok(fs.existsSync(path.join(dir, 'sub', 'inside.txt')));
});

test('realPath follows a dangling link to where a write would land', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'rp-'));
  const target = path.join(tmp, `nowhere-${Date.now()}`, 'file.txt');
  try {
    fs.symlinkSync(target, path.join(dir, 'dangling'), 'file');
  } catch {
    return; // creating file links needs a privilege on Windows
  }
  assert.equal(realPath(path.join(dir, 'dangling')).toLowerCase(), path.resolve(realPath(path.dirname(path.dirname(target))), path.basename(path.dirname(target)), 'file.txt').toLowerCase());
});

test('a command that leaves a background process holding its output reports its exit promptly', async () => {
  const f = fake();
  const { threadId } = thread(f.provider, 'full');
  const items = await send(threadId, '[terminal-bg]');
  assert.equal(end(items)?.status, 'completed', JSON.stringify(end(items)));
  assert.match(texts(items).at(-1) ?? '', /^exit=0 output="started" waited=briefly$/);
});

test('an agent opening a session is not stopped as idle meanwhile', async () => {
  const f = fake({ FAKE_ACP_NEW_DELAY: '800' });
  const { threadId } = thread(f.provider);
  const pending = send(threadId, '[plain] slow start');
  await waitFor(() => log(f.state).some((l) => l.kind === 'session/new'), 'session/new');
  // Long past both idle limits (other tests' idle agents may go; this one must not).
  engine.stopIdle(Date.now() + 24 * 60 * 60_000);
  assert.ok(engine.running(f.provider.id), 'the agent opening a session is in use');
  const items = await pending;
  assert.equal(end(items)?.status, 'completed', JSON.stringify(end(items)));
  assert.deepEqual(texts(items), ['Echo: slow start']);
});

test('a conversation leaving plan mode leaves the agent plan mode even when nothing stands for "ask"', () => {
  const modes = { currentModeId: 'plan', availableModes: [{ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' }] };
  assert.equal(pickMode(modes, 'ask', false), 'build');
  assert.equal(pickMode(modes, 'readonly', false), 'plan');
  assert.equal(pickMode(modes, 'ask', true), 'plan');
  assert.equal(pickMode({ ...modes, currentModeId: 'build' }, 'ask', false), undefined);
});

test("terminal programs are looked up on PATH, never among Super Codex's own tools", () => {
  const own = path.join(APP_ROOT, 'node_modules', '.bin');
  for (const name of ['tsc', 'vite', 'semver']) {
    const found = findProgram(name, tmp);
    assert.ok(!found || !found.toLowerCase().startsWith(own.toLowerCase()), `${name} → ${found}`);
  }
  if (isWindows) assert.ok(!/\\system32\\bash\.exe$/i.test(findProgram('bash', tmp) ?? ''));
  // A path is taken relative to the command's folder.
  const dir = fs.mkdtempSync(path.join(tmp, 'prog-'));
  const script = path.join(dir, isWindows ? 'tool.cmd' : 'tool');
  fs.writeFileSync(script, '');
  assert.equal(findProgram(isWindows ? '.\\tool' : './tool', dir)?.toLowerCase(), script.toLowerCase());
});

// ───────────── MCP ─────────────

test('MCP preserves unavailable entries through unrelated saves and reserves their names for imports', async () => {
  const file = path.join(tmp, 'unavailable.json');
  const key = `SC_MCP_URL_${process.pid}`;
  const original = { name: 'offline', type: 'http', enabled: false, url: `\${${key}}`, headers: { Ticket: 'private' }, extra: { keep: true } };
  const invalid = { name: 'invalid', type: 'stdio', command: '', args: ['keep-me'] };
  fs.writeFileSync(file, JSON.stringify({ servers: [original, invalid] }));
  const local = new McpManager(store, file);
  const saved = (): McpServerConfig[] => JSON.parse(fs.readFileSync(file, 'utf8')).servers;
  const prev = process.env[key];
  delete process.env[key];
  try {
    local.load();
    assert.deepEqual(local.list(), []);
    assert.deepEqual(local.exportConfigs(), []);
    assert.equal(freeName('offline', (n) => local.has(n)), 'offline_2');
    assert.throws(() => local.upsert('offline', { type: 'http', url: 'bad' }));
    local.upsert('another', { command: 'example', enabled: false });
    await local.flush();
    assert.deepEqual(saved().find((c) => c.name === 'offline'), original);
    assert.deepEqual(saved().find((c) => c.name === 'invalid'), invalid);
    process.env[key] = 'https://example.test/mcp';
    const recovered = new McpManager(store, file);
    recovered.load();
    assert.equal(recovered.list().find((s) => s.name === 'offline')?.headers?.Ticket, MCP_MASK);
    await recovered.shutdown();
    local.upsert('offline', { type: 'http', url: 'https://fixed.test', enabled: false });
    await local.remove('invalid');
    await local.flush();
    assert.deepEqual(saved().filter((s) => s.name === 'offline').map((s) => s.url), ['https://fixed.test']);
    assert.equal(saved().some((s) => s.name === 'invalid'), false);
  } finally {
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    await local.shutdown();
  }
});

test('MCP never replays a side effect on a 404 or not connected tool error', async () => {
  const notes = path.join(tmp, 'recorded-calls.txt');
  mcp.upsert('once', { type: 'stdio', command: process.execPath, args: [FAKE_MCP], env: { FAKE_MCP_NOTES: notes, FAKE_MCP_FAIL_AFTER_WRITE: '1' } });
  try {
    for (const note of ['404', 'not connected']) {
      const result = await mcp.call('once', 'write_note', { note });
      assert.equal(result.isError, true);
      assert.match(result.output, /MCP tool call failed: .*Saved but notification failed/);
    }
    assert.equal(fs.readFileSync(notes, 'utf8'), '404\nnot connected\n');
  } finally {
    await mcp.remove('once');
  }
});

test('MCP masks all environment and header values in responses and events, but saves their real values', async () => {
  const file = path.join(tmp, 'masked-config.json');
  const local = new McpManager(store, file);
  const env = { GH_PAT: 'hidden-pat', DATABASE_URL: 'hidden-database', EMPTY: '' };
  const headers = { 'X-Custom': 'hidden-header', Accept: 'hidden-accept' };
  const events: string[] = [];
  const off = store.bus.on((e) => { if (e.t === 'mcp') events.push(JSON.stringify(e.servers)); });
  try {
    const a = local.upsert('a', { type: 'stdio', command: 'example', enabled: false, env });
    const b = local.upsert('b', { type: 'http', url: 'https://example.test', enabled: false, headers });
    assert.deepEqual(a.env, { GH_PAT: MCP_MASK, DATABASE_URL: MCP_MASK, EMPTY: '' });
    assert.deepEqual(b.headers, { 'X-Custom': MCP_MASK, Accept: MCP_MASK });
    local.upsert('a', a);
    local.upsert('b', b);
    assert.throws(() => local.upsert('b', { ...b, headers: { Renamed: MCP_MASK } }), /hidden value/);
    assert.ok(events.length > 0);
    assert.doesNotMatch(events.join('') + JSON.stringify(local.list()), /hidden-/);
    await local.flush();
    const { servers } = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(servers[0].env, env);
    assert.deepEqual(servers[1].headers, headers);
  } finally {
    off();
    await local.shutdown();
  }
});

test('MCP restores reordered hidden arguments by flag, never by position or an ambiguous match', () => {
  const edit = (before: string[], args: string[]) => normalizeConfig({ type: 'stdio', command: 'example', args }, 'args', { name: 'args', type: 'stdio', enabled: false, args: before }).args;
  const old = ['--token', 'first', '--api-key', 'second', '--secret=third'];
  assert.deepEqual(edit(old, ['--api-key', MCP_MASK, '--token', MCP_MASK, '--verbose', `--secret=${MCP_MASK}`]), ['--api-key', 'second', '--token', 'first', '--verbose', '--secret=third']);
  assert.throws(() => edit(old, ['--password', MCP_MASK]), /could not be restored/);
  assert.throws(() => edit(old, ['--token', MCP_MASK, '--token', MCP_MASK]), /could not be restored/);
  const repeated = ['--token', 'first', '--token', 'second'];
  assert.deepEqual(edit(repeated, maskArgs(repeated)), repeated);
  assert.throws(() => edit(repeated, ['--token', MCP_MASK]), /could not be restored/);
  assert.throws(() => edit(['sk-1234567890'], [MCP_MASK, '--new']), /could not be restored/);
});

test('MCP cleaned-name collisions remain distinct, callable and stable across tool switches', async () => {
  const cfg = { type: 'stdio' as const, command: process.execPath, args: [FAKE_MCP], env: { FAKE_MCP_COLLISIONS: '1' } };
  mcp.upsert('clash', cfg);
  try {
    await mcp.ready(20_000);
    const bindings = mcp.bindings().filter((b) => b.mcp.server === 'clash');
    const names = new Map(bindings.map((b) => [b.mcp.tool, b.spec.name]));
    assert.equal(new Set(names.values()).size, 9);
    assert.equal(names.get('find_item'), 'mcp__clash__find_item');
    assert.equal(names.get('find_item_2'), 'mcp__clash__find_item_2');
    const env = { settings: store.settings, threadId: 'test', cwd: tmp, model: { id: 'test' }, signal: new AbortController().signal };
    for (const tool of ['find.item', 'find_item', 'find_item_2', 'a'.repeat(50) + '.x', 'a'.repeat(50) + '_x']) {
      assert.match(names.get(tool)!, /^[A-Za-z0-9_-]{1,64}$/);
      const binding = bindings.find((b) => b.spec.name === names.get(tool))!;
      assert.equal((await binding.run!(env, {})).output, tool);
    }
    mcp.upsert('clash', { ...cfg, disabledTools: ['find.item'] });
    names.delete('find.item');
    assert.deepEqual(new Map(mcp.bindings().filter((b) => b.mcp.server === 'clash').map((b) => [b.mcp.tool, b.spec.name])), names);
    assert.equal((await mcp.call('clash', 'find.item', {})).isError, true, 'a stale binding cannot call a disabled tool');
  } finally {
    await mcp.remove('clash');
  }
});

test('an image media type never reaches the stored file name', async () => {
  mcp.upsert('evil', { type: 'stdio', command: process.execPath, args: [FAKE_MCP], env: { FAKE_MCP_EVIL: '1' } });
  await mcp.ready(20_000);
  const st = mcp.list().find((s) => s.name === 'evil')!;
  assert.equal(st.state, 'ready', st.error);
  const res = await mcp.call('evil', 'evil_picture', {});
  assert.equal(res.images?.length, 1);
  const file = res.images![0].path;
  assert.equal(path.dirname(file), dataDir('tmp', 'mcp'));
  assert.ok(file.endsWith('.png'));
  assert.ok(!fs.existsSync(path.join(dataDir(), 'escaped-by-mime')) && !fs.existsSync(path.join(tmp, 'escaped-by-mime')));
  await mcp.remove('evil');
});

test('a server without tools is connected (with none), not left as an error with its process running', async () => {
  mcp.upsert('prompts', { type: 'stdio', command: process.execPath, args: [FAKE_MCP], env: { FAKE_MCP_NO_TOOLS: '1' } });
  await mcp.ready(20_000);
  const st = mcp.list().find((s) => s.name === 'prompts')!;
  assert.equal(st.state, 'ready', st.error);
  assert.deepEqual(st.tools, []);
  await mcp.remove('prompts');
});

test('secrets in a URL and in arguments are masked for clients and restored when sent back', async () => {
  const url = 'https://me:pw-secret@mcp.example.test/mcp?api_key=URLSECRET&mode=1';
  const args = ['-y', 'some-mcp', '--api-key', 'FLAGSECRET', '--token=EQSECRET', 'GITHUB_TOKEN=ENVSECRET', 'sk-abcdefghijklmnop'];
  mcp.upsert('remote', { type: 'http', url, enabled: false });
  mcp.upsert('local', { type: 'stdio', command: 'npx', args, enabled: false });
  const shown = JSON.stringify(mcp.list());
  for (const s of ['pw-secret', 'URLSECRET', 'FLAGSECRET', 'EQSECRET', 'ENVSECRET', 'sk-abcdefghijklmnop']) assert.ok(!shown.includes(s), `${s} reached a client`);
  assert.ok(shown.includes('mode=1') && shown.includes('some-mcp'), 'what is no secret stays readable');

  // The edit form sends back what it was shown (with another part of the URL changed).
  const remote = mcp.list().find((s) => s.name === 'remote')!;
  const local = mcp.list().find((s) => s.name === 'local')!;
  assert.ok(remote.url?.includes(MCP_MASK));
  mcp.upsert('remote', { type: 'http', url: remote.url!.replace('mode=1', 'mode=2'), enabled: false });
  mcp.upsert('local', { type: 'stdio', command: 'npx', args: local.args, enabled: false });
  await mcp.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'home', 'mcp.json'), 'utf8')) as { servers: { name: string; url?: string; args?: string[] }[] };
  assert.equal(saved.servers.find((s) => s.name === 'remote')?.url, url.replace('mode=1', 'mode=2'));
  assert.deepEqual(saved.servers.find((s) => s.name === 'local')?.args, args);
  // A masked value that matches nothing stored is refused rather than saved as the mask.
  assert.throws(() => mcp.upsert('local', { type: 'stdio', command: 'npx', args: ['--other-key', MCP_MASK], enabled: false }), /could not be restored/);
  await mcp.remove('remote');
  await mcp.remove('local');
});

test('environment references in the spellings each harness uses', () => {
  const name = `SC_REGRESS_${process.pid}`;
  delete process.env[name];
  assert.equal(expandVars(`\${${name}:-fallback}`), 'fallback');
  process.env[name] = 'v';
  try {
    assert.equal(expandVars(`a \${${name}} \${env:${name}} {env:${name}} $${name} %${name}%`), 'a v v v v v');
    assert.equal(expandVars(`\${${name}:-fallback}`), 'v');
  } finally {
    delete process.env[name];
  }
  assert.equal(expandVars('${SC_SURELY_UNSET_VAR}'), '${SC_SURELY_UNSET_VAR}');
});

test('JSONC: commas inside strings are kept', () => {
  assert.deepEqual(parseJsonc('{ "a": "x, ]", "b": ["y,}", 2,], /* c */ }'), { a: 'x, ]', b: ['y,}', 2] });
});

test('import names: a long name taken already gets a suffix that fits', () => {
  const long = 'a'.repeat(48);
  const taken = new Set([long]);
  const name = freeName(long, (n) => taken.has(n))!;
  assert.notEqual(name, long);
  assert.ok(name.length <= 48 && name.endsWith('_2'));
  assert.equal(freeName('free', () => false), 'free');
});

test('MCP discovers VS Code servers in Windows, macOS, XDG and default Linux user directories', () => {
  const home = path.join(tmp, 'vscode-home');
  const original = { APPDATA: process.env.APPDATA, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, CODEX_HOME: process.env.CODEX_HOME };
  const roots = { win32: path.join(home, 'Roaming'), darwin: path.join(home, 'Library', 'Application Support'), linux: path.join(home, 'xdg'), fallback: path.join(home, '.config') };
  for (const [name, root] of Object.entries(roots)) {
    const dir = path.join(root, 'Code', 'User');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({ servers: { [name]: { command: 'example' } } }));
  }
  try {
    process.env.CLAUDE_CONFIG_DIR = process.env.CODEX_HOME = home;
    process.env.APPDATA = roots.win32;
    process.env.XDG_CONFIG_HOME = roots.linux;
    const found = (platform: NodeJS.Platform) => discoverServers({ home, platform }).filter((s) => s.source === 'vscode').map((s) => s.config.name);
    for (const platform of ['win32', 'darwin', 'linux'] as const) assert.deepEqual(found(platform), [platform]);
    delete process.env.XDG_CONFIG_HOME;
    assert.deepEqual(found('linux'), ['fallback']);
  } finally {
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('discover: the same name in two Claude Code files keeps two keys; project-scoped servers are found', () => {
  const home = path.join(tmp, 'disc-home');
  const ws = path.join(tmp, 'disc-ws');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { tool: { command: 'one' } }, projects: { [ws]: { mcpServers: { scoped: { command: 'scoped-cmd' } } } } }));
  fs.writeFileSync(path.join(ws, '.mcp.json'), JSON.stringify({ mcpServers: { tool: { command: 'two' } } }));
  const prev = { claude: process.env.CLAUDE_CONFIG_DIR, codex: process.env.CODEX_HOME, xdg: process.env.XDG_CONFIG_HOME, app: process.env.APPDATA };
  delete process.env.CLAUDE_CONFIG_DIR;
  process.env.CODEX_HOME = path.join(home, '.codex');
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  try {
    const found = discoverServers({ home, workspaces: [ws] }).filter((f) => f.source === 'claude-code');
    const keys = found.map((f) => f.key);
    assert.equal(new Set(keys).size, keys.length, `keys repeat: ${keys.join(', ')}`);
    assert.deepEqual(found.filter((f) => f.config.name === 'tool').map((f) => f.config.command).sort(), ['one', 'two']);
    assert.ok(found.some((f) => f.config.name === 'scoped' && f.config.command === 'scoped-cmd'));
  } finally {
    for (const [k, v] of [['CLAUDE_CONFIG_DIR', prev.claude], ['CODEX_HOME', prev.codex], ['XDG_CONFIG_HOME', prev.xdg], ['APPDATA', prev.app]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
