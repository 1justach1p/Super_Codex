import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, test } from 'node:test';
import { MCP_MASK } from '../shared/mcp-types.ts';
import type { Item, PermissionMode, Provider } from '../shared/types.ts';
import { createAcpRuntime, realPath } from '../server/engines/acp/engine.ts';
import type { AcpEngine } from '../server/engines/acp/engine.ts';
import { pickMode } from '../server/engines/acp/mapping.ts';
import { findProgram } from '../server/engines/acp/terminals.ts';
import { EngineManager } from '../server/engines/manager.ts';
import { discoverServers, parseJsonc } from '../server/mcp/discover.ts';
import { McpManager, expandVars } from '../server/mcp/manager.ts';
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
  const manager = new EngineManager(store);
  const acp = createAcpRuntime({ runtime, manager }, { cancelGraceMs: 600, detectVersion: false });
  engine = acp.engine;
  runtime.registerEngine(engine);
  for (const c of acp.controllers) manager.register(c);
  mcp = new McpManager(store, path.join(tmp, 'home', 'mcp.json'));
  mcp.load();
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
function fake(env: Record<string, string> = {}): { provider: Provider; state: string } {
  const state = path.join(tmp, `state-${++seq}`);
  const provider = registry.create({ type: 'acp', name: `regress-${seq}`, acp: { agent: 'custom', command: process.execPath, args: [FAKE_ACP], env: { FAKE_ACP_STATE: state, ...env } } });
  return { provider, state };
}

function log(state: string): { kind: string }[] {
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
