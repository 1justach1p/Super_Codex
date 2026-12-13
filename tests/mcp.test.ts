import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { MCP_MASK } from '../shared/mcp-types.ts';
import type { Item, ToolItem } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { candidateOf, discoverServers, parseJsonc } from '../server/mcp/discover.ts';
import { McpManager, mcpToolName } from '../server/mcp/manager.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// The MCP client against a real MCP server process (tests/fake-mcp-server.mjs, official SDK),
// and the built-in engine calling its tools through a scripted model.

const FAKE = path.join(import.meta.dirname, 'fake-mcp-server.mjs');

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let mcp: McpManager;
let model: http.Server;
let modelUrl: string;
let notes: string;
/** Tool calls the scripted model makes, one list per turn (then it answers "done"). */
let script: { name: string; args: Record<string, unknown> }[] = [];
const requests: { tools: string[]; system: string; messages: { role: string; content?: unknown }[] }[] = [];

function sse(res: http.ServerResponse, chunks: unknown[]): void {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end('data: [DONE]\n\n');
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-mcp-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  notes = path.join(tmp, 'notes.txt');

  // A minimal Chat Completions endpoint: first request of a turn → the scripted tool calls,
  // the follow-up (which carries tool results) → a final answer.
  model = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] };
      const messages = body.messages ?? [];
      if (JSON.stringify(messages[0] ?? '').includes('You write titles')) return sse(res, [{ choices: [{ delta: { content: 'Title' }, finish_reason: 'stop' }] }]);
      requests.push({ tools: (body.tools ?? []).map((t) => t.function.name), system: String(messages[0]?.content ?? ''), messages });
      const last = messages[messages.length - 1];
      if (last?.role === 'tool' || !script.length) return sse(res, [{ choices: [{ delta: { content: 'done' }, finish_reason: 'stop' }] }]);
      const calls = script;
      script = [];
      sse(res, [
        { choices: [{ delta: { tool_calls: calls.map((c, index) => ({ index, id: `call_${index}_${Date.now()}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } })) } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]);
    });
  });
  await new Promise<void>((r) => model.listen(0, '127.0.0.1', r));
  modelUrl = `http://127.0.0.1:${(model.address() as AddressInfo).port}/v1`;

  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' } });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  const engine = new NativeEngine(store);
  runtime.registerEngine(engine);
  mcp = new McpManager(store);
  mcp.load();
  engine.useMcp(mcp);
});

after(async () => {
  await runtime.shutdown();
  await mcp.shutdown();
  await store.flush();
  await registry.flush();
  await new Promise((r) => model.close(r));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

async function until<T>(fn: () => T | undefined | Promise<T | undefined>, what: string, timeoutMs = 15_000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

const serverState = (name: string) => mcp.list().find((s) => s.name === name);

test('tool names stay within the 64 characters a function name may have', () => {
  assert.equal(mcpToolName('notes', 'echo'), 'mcp__notes__echo');
  assert.equal(mcpToolName('my server', 'do.it'), 'mcp__my_server__do_it');
  const long = mcpToolName('a'.repeat(40), 'b'.repeat(40));
  assert.ok(long.length <= 64 && long.startsWith('mcp__aaaa'));
  assert.notEqual(long, mcpToolName('a'.repeat(40), 'b'.repeat(41)));
});

test('manager: connects over stdio, lists tools, calls them, masks secrets', async () => {
  const st = mcp.upsert('notes', { type: 'stdio', command: process.execPath, args: [FAKE], env: { FAKE_MCP_TOKEN: 'tok-123', FAKE_MCP_NOTES: notes, PLAIN: 'visible' } });
  assert.equal(st.env?.FAKE_MCP_TOKEN, MCP_MASK, 'secret-looking values never reach a client');
  assert.equal(st.env?.PLAIN, MCP_MASK, 'all environment values are private');
  await mcp.ready(20_000);
  const ready = serverState('notes')!;
  assert.equal(ready.state, 'ready', ready.error);
  assert.equal(ready.serverName, 'fake-notes');
  assert.equal(ready.serverVersion, '1.2.3');
  assert.deepEqual(ready.tools.map((t) => [t.name, !!t.readOnly, t.enabled]), [['echo', true, true], ['write_note', false, true], ['picture', true, true], ['boom', false, true]]);

  const echo = await mcp.call('notes', 'echo', { text: 'hi' });
  assert.equal(echo.output, 'echo: hi (token tok-123)', 'the real secret is what the server process received');
  const pic = await mcp.call('notes', 'picture', {});
  assert.equal(pic.images?.length, 1);
  assert.ok(fs.statSync(pic.images![0].path).size > 20);
  const boom = await mcp.call('notes', 'boom', {});
  assert.equal(boom.isError, true);
  assert.equal(boom.output, 'it broke');

  // Sending the mask back keeps the stored secret; disabling a tool hides it from the engine.
  const edited = mcp.upsert('notes', { type: 'stdio', command: process.execPath, args: [FAKE], env: { FAKE_MCP_TOKEN: MCP_MASK, FAKE_MCP_NOTES: notes, PLAIN: 'visible' }, disabledTools: ['boom'] });
  assert.equal(edited.state, 'ready', 'changing only the tool switches does not reconnect');
  assert.equal((await mcp.call('notes', 'echo', { text: 'again' })).output, 'echo: again (token tok-123)');
  assert.deepEqual(mcp.bindings().map((b) => b.spec.name), ['mcp__notes__echo', 'mcp__notes__write_note', 'mcp__notes__picture']);
  const schema = mcp.bindings()[0].spec.parameters as Record<string, unknown>;
  assert.equal(schema.$schema, undefined);
  assert.equal(schema.type, 'object');
  assert.deepEqual(mcp.instructions(), [{ server: 'notes', text: 'Use write_note to keep notes; echo is for checks.' }]);

  // Persisted with the real values, for the next start.
  await mcp.flush();
  const saved = JSON.parse(fs.readFileSync(path.join(tmp, 'home', 'mcp.json'), 'utf8')) as { servers: { env: Record<string, string> }[] };
  assert.equal(saved.servers[0].env.FAKE_MCP_TOKEN, 'tok-123');
});

test('manager: a server that cannot start reports why; invalid entries are refused', async () => {
  mcp.upsert('broken', { type: 'stdio', command: process.execPath, args: ['-e', 'process.stderr.write("no such module\\n"); process.exit(3)'] });
  const st = await until(() => (serverState('broken')?.state === 'error' ? serverState('broken') : undefined), 'the broken server to fail', 40_000);
  assert.ok(st.error && st.error.length > 0);
  await mcp.remove('broken');
  assert.equal(serverState('broken'), undefined);
  assert.throws(() => mcp.upsert('bad name!', { type: 'stdio', command: 'x' }), /letters, digits/);
  assert.throws(() => mcp.upsert('nourl', { type: 'http', url: 'ftp://example.test' }), /http/);
  assert.throws(() => mcp.upsert('nothing', {}), /command|URL/);
});

async function turn(threadId: string, text: string, calls: typeof script): Promise<Item[]> {
  const from = (await store.getItems(threadId)).length;
  script = calls;
  await runtime.sendMessage(threadId, { text });
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  return until(async () => (runtime.isRunning(threadId) ? undefined : (await store.getItems(threadId)).slice(from)), 'the turn to finish', 30_000);
}

test('engine: MCP tools are offered, confirmed once per tool, and their results reach the model', async () => {
  const provider = registry.create({ name: 'scripted', type: 'openai-chat', baseUrl: modelUrl, apiKey: 'k', proxy: 'direct', models: [{ id: 'deepseek-v4-pro' }] });
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'deepseek-v4-pro' }, permissionMode: 'auto', title: 'mcp' });

  // Answer approval requests like a user choosing "allow for this session".
  const asked: ToolItem[] = [];
  const off = store.bus.on((e) => {
    if (e.t !== 'item' || e.item.type !== 'tool' || e.item.approval?.state !== 'pending') return;
    const tool = e.item;
    asked.push(structuredClone(tool));
    setTimeout(() => void runtime.resolveApproval(tool.threadId, tool.approval!.id, { decision: 'allow_session' }).catch(() => {}), 5);
  });
  try {
    const first = await turn(thread.id, 'save a note', [
      { name: 'mcp__notes__echo', args: { text: 'ping' } },
      { name: 'mcp__notes__write_note', args: { note: 'first note' } },
    ]);
    const end = first.find((i) => i.type === 'turn_end');
    assert.ok(end?.type === 'turn_end' && end.status === 'completed', JSON.stringify(end));
    const tools = first.filter((i): i is ToolItem => i.type === 'tool');
    assert.deepEqual(tools.map((t) => [t.kind, t.name, t.status, t.source]), [
      ['mcp', 'mcp__notes__echo', 'completed', 'notes'],
      ['mcp', 'mcp__notes__write_note', 'completed', 'notes'],
    ]);
    assert.match(tools[0].title, /^notes · Echo/);
    assert.equal(tools[0].output, 'echo: ping (token tok-123)');
    assert.equal(fs.readFileSync(notes, 'utf8'), 'first note\n');
    // Only the tool that can change things asked, and as a tool approval.
    assert.deepEqual(asked.map((t) => [t.name, t.approval?.kind]), [['mcp__notes__write_note', 'tool']]);

    // The model was offered the MCP tools and the server's guidance, and got the results back.
    const req = requests.find((r) => r.tools.includes('mcp__notes__echo'))!;
    assert.ok(req.tools.includes('mcp__notes__write_note') && !req.tools.includes('mcp__notes__boom'));
    assert.match(req.system, /# MCP servers[\s\S]*Use write_note to keep notes/);
    const followUp = requests[requests.length - 1];
    assert.ok(followUp.messages.some((m) => m.role === 'tool' && String(m.content).includes('echo: ping')));

    // Allowed for the session: the same tool does not ask again.
    await turn(thread.id, 'another', [{ name: 'mcp__notes__write_note', args: { note: 'second note' } }]);
    assert.equal(asked.length, 1);
    assert.equal(fs.readFileSync(notes, 'utf8'), 'first note\nsecond note\n');

    // Plan mode never lets a state-changing MCP tool run.
    runtime.updateThread(thread.id, { planMode: true });
    const planned = await turn(thread.id, 'plan only', [{ name: 'mcp__notes__write_note', args: { note: 'must not be written' } }]);
    const refused = planned.find((i): i is ToolItem => i.type === 'tool')!;
    assert.equal(refused.status, 'declined');
    assert.equal(fs.readFileSync(notes, 'utf8'), 'first note\nsecond note\n');
  } finally {
    off();
  }
});

test('discover: reads the MCP servers other harnesses have configured', () => {
  const home = path.join(tmp, 'fake-home');
  const write = (rel: string, text: string) => {
    const f = path.join(home, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, text);
  };
  write('.claude.json', JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: 'ghp_secret' } }, docs: { type: 'http', url: 'https://mcp.example.test/mcp?api_key=SECRET', headers: { Authorization: 'Bearer abc' } } }, oauthAccount: { emailAddress: 'x@example.test' } }));
  write('.codex/config.toml', '[mcp_servers.search]\ncommand = "uvx"\nargs = ["search-mcp"]\ntool_timeout_sec = 45\n\n[mcp_servers.remote]\nurl = "https://remote.example.test/mcp"\nbearer_token_env_var = "REMOTE_TOKEN"\nenabled = false\n');
  write('.config/opencode/opencode.jsonc', '{\n  // comment\n  "mcp": {\n    "local": { "type": "local", "command": ["bun", "x", "thing"], "environment": { "A": "1" }, },\n    "far": { "type": "remote", "url": "https://far.example.test/sse" },\n  },\n}\n');
  write('.gemini/settings.json', JSON.stringify({ mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'] }, stream: { httpUrl: 'https://g.example.test/mcp' }, old: { url: 'https://g.example.test/sse' } } }));

  const prevCodex = process.env.CODEX_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevApp = process.env.APPDATA;
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.XDG_CONFIG_HOME;
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  try {
    const found = discoverServers({ home });
    const byKey = new Map(found.map((f) => [f.key, f]));
    assert.deepEqual([...byKey.keys()].sort(), ['claude-code:docs', 'claude-code:github', 'codex:remote', 'codex:search', 'gemini-cli:old', 'gemini-cli:stream', 'opencode:far', 'opencode:local'], 'the GitHub server registered twice is listed once');
    assert.equal(byKey.get('claude-code:github')!.config.env?.GITHUB_TOKEN, 'ghp_secret', 'the server side keeps the value for the import');
    assert.deepEqual(byKey.get('codex:search')!.config, { name: 'search', type: 'stdio', command: 'uvx', args: ['search-mcp'], env: undefined, cwd: undefined, enabled: undefined, timeoutSecs: 45 });
    assert.equal(byKey.get('codex:remote')!.config.headers?.Authorization, 'Bearer ${REMOTE_TOKEN}');
    assert.equal(byKey.get('codex:remote')!.config.enabled, false);
    assert.deepEqual([byKey.get('opencode:local')!.config.command, byKey.get('opencode:local')!.config.args, byKey.get('opencode:local')!.config.env], ['bun', ['x', 'thing'], { A: '1' }]);
    assert.equal(byKey.get('gemini-cli:stream')!.config.type, 'http');
    assert.equal(byKey.get('gemini-cli:old')!.config.type, 'sse');

    const cand = found.map((f) => candidateOf(f, (n) => n === 'search'));
    const text = JSON.stringify(cand);
    assert.ok(!text.includes('ghp_secret') && !text.includes('SECRET') && !text.includes('Bearer abc'), 'candidates carry no secrets');
    assert.equal(cand.find((c) => c.key === 'codex:search')!.exists, true);
    assert.equal(cand.find((c) => c.key === 'claude-code:github')!.summary, 'npx -y @modelcontextprotocol/server-github');
  } finally {
    if (prevCodex !== undefined) process.env.CODEX_HOME = prevCodex;
    if (prevClaude !== undefined) process.env.CLAUDE_CONFIG_DIR = prevClaude;
    if (prevXdg !== undefined) process.env.XDG_CONFIG_HOME = prevXdg;
    if (prevApp !== undefined) process.env.APPDATA = prevApp;
    else delete process.env.APPDATA;
  }
  assert.deepEqual(parseJsonc('{ "a": "x // not a comment", /* c */ "b": [1, 2,], }'), { a: 'x // not a comment', b: [1, 2] });
});
