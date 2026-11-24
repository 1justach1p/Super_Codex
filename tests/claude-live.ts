// Developer utility (not part of the test run): drives the real Claude Code binary through the
// engine, the real Runtime and Store, and records what the SDK delivered (scrubbed) so the mapper
// tests can be checked against real message shapes.
//
//   node tests/claude-live.ts refresh            # controller refresh only: no prompt is sent
//   node tests/claude-live.ts turns [modelId]    # two tiny real prompts in one thread (permission mode `ask`)
//   node tests/claude-live.ts signedout          # an empty Claude config dir: no credentials, so nothing reaches the model
//
// Recorded to tests/fixtures/claude/live-<mode>.json.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Item, ToolItem } from '../shared/types.ts';
import { createClaudeRuntime } from '../server/engines/claude/engine.ts';
import { loadRealSdk } from '../server/engines/claude/sdk.ts';
import type { SdkLoader, SdkMessage } from '../server/engines/claude/sdk.ts';
import { EngineManager } from '../server/engines/manager.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const mode = process.argv[2] ?? 'refresh';
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-claude-live-')));
const home = os.homedir();
// No credentials at all: shows how a signed-out Claude Code is reported (status and turn error).
if (mode === 'signedout') fs.mkdirSync((process.env.CLAUDE_CONFIG_DIR = path.join(tmp, 'empty-config')), { recursive: true });

function scrub(v: unknown, key = ''): unknown {
  if (typeof v === 'string') {
    if (/^(uuid|session_id|request_id|user_message_uuid|parentUuid|requestId)$/.test(key)) return `<${key}>`;
    if (key === 'signature' || key === 'data') return v.length > 24 ? `<${key}:${v.length}>` : v;
    let s = v.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>');
    for (const p of [tmp, tmp.split('\\').join('\\\\'), tmp.split('\\').join('/'), home, home.split('\\').join('/')]) s = s.split(p).join(p.startsWith(tmp) || p === tmp ? '<cwd>' : '<home>');
    return s;
  }
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === 'object') {
    return Object.fromEntries(
      Object.entries(v as Record<string, unknown>).map(([k, x]) => {
        if (/^(email|organization|orgName|orgId|account_uuid|organization_uuid|accountUuid)$/i.test(k) && x) return [k, `<${k}>`];
        // The user's own configuration (tool, MCP, plugin and skill lists) is not needed here.
        if (/^(tools|mcp_servers|slash_commands|skills|plugins|agents|commands)$/.test(k) && Array.isArray(x)) return [k, `<${x.length} entries>`];
        if (k === 'user_message_uuids' && Array.isArray(x)) return [k, x.map(() => '<uuid>')];
        return [k, scrub(x, k)];
      }),
    );
  }
  return v;
}

// ── recording wrapper around the real SDK ──
const log: unknown[] = [];
let qn = 0;
const loadSdk: SdkLoader = async () => {
  const real = await loadRealSdk();
  return {
    query(params) {
      const n = ++qn;
      const o = params.options ?? {};
      const { env: _env, canUseTool, abortController: _a, stderr: _s, ...shown } = o;
      log.push({ q: n, kind: 'options', options: shown });
      const options = {
        ...o,
        canUseTool: canUseTool
          ? async (name: string, input: Record<string, unknown>, opts: Parameters<NonNullable<typeof canUseTool>>[2]) => {
              const r = await canUseTool(name, input, opts);
              const { signal: _sig, ...rest } = opts;
              log.push({ q: n, kind: 'canUseTool', name, input, options: rest, result: r });
              return r;
            }
          : undefined,
      };
      const q = real.query({ prompt: params.prompt, options });
      const iterate = async function* () {
        for await (const m of q) {
          log.push({ q: n, kind: 'message', msg: m });
          yield m as SdkMessage;
        }
      };
      const it = iterate();
      return Object.assign(it, {
        interrupt: () => q.interrupt(),
        setPermissionMode: (m: Parameters<typeof q.setPermissionMode>[0]) => q.setPermissionMode(m),
        setModel: (m?: string) => q.setModel(m),
        applyFlagSettings: (x: Parameters<typeof q.applyFlagSettings>[0]) => q.applyFlagSettings(x),
        initializationResult: async () => {
          const init = await q.initializationResult();
          log.push({ q: n, kind: 'init', account: init.account, models: init.models });
          return init;
        },
        close: () => q.close(),
      });
    },
  };
};

setDataHome(path.join(tmp, 'home'));
ensureDataDirs();
const store = new Store();
store.load();
// LIVE_CLAUDE_PATH=claude uses the `claude` on PATH instead of the SDK's bundled binary.
if (process.env.LIVE_CLAUDE_PATH) store.updateSettings({ claude: { path: process.env.LIVE_CLAUDE_PATH } });
const registry = new ProviderRegistry(store);
registry.load();
const runtime = new Runtime(store, registry, new UsageLog(store));
const manager = new EngineManager(store);
const { engine, controller } = createClaudeRuntime({ runtime, manager }, { loadSdk });
runtime.registerEngine(engine);
manager.register(controller);

const t0 = Date.now();
const st = await controller.refresh();
console.log(`refresh (${Date.now() - t0} ms):`, JSON.stringify(scrub(st), null, 1));
const provider = registry.list().find((p) => p.type === 'claude-code' && p.official);
console.log('provider:', provider?.id, provider?.name, 'models:', JSON.stringify(provider?.models.map((m) => ({ id: m.id, name: m.name, efforts: m.efforts, fast: m.fast, ctx: m.contextWindow }))));

const summarize = (items: Item[]) =>
  items.map((i) => {
    if (i.type === 'tool') {
      const t = i as ToolItem;
      return { type: 'tool', name: t.name, kind: t.kind, title: t.title, status: t.status, approval: t.approval && { kind: t.approval.kind, state: t.approval.state, reason: t.approval.reason }, output: t.output?.slice(0, 200), diffs: t.diffs?.map((d) => ({ path: scrub(d.path), kind: d.kind, added: d.added, removed: d.removed })), durationMs: t.durationMs };
    }
    if (i.type === 'assistant' || i.type === 'reasoning') return { type: i.type, text: i.text.slice(0, 300), streaming: i.streaming };
    if (i.type === 'turn_end') return { type: 'turn_end', status: i.status, error: i.error, usage: i.usage, durationMs: i.durationMs };
    return scrub(i);
  });

async function waitIdle(threadId: string, timeoutMs = 240_000): Promise<void> {
  const start = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - start < 3000) await new Promise((r) => setTimeout(r, 20));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - start > timeoutMs) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 50));
  }
}

if ((mode === 'turns' || mode === 'signedout') && provider) {
  const modelId = process.argv[3] ?? 'default';
  const dir = path.join(tmp, 'ws');
  fs.mkdirSync(dir);
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId }, permissionMode: 'ask', effort: 'low' });
  // Approve every permission request, as a user clicking "Allow" would.
  store.bus.on((e) => {
    if (e.t !== 'item' || e.item.type !== 'tool' || e.item.approval?.state !== 'pending') return;
    const id = e.item.approval.id;
    setTimeout(() => void runtime.resolveApproval(thread.id, id, { decision: 'allow' }, 'live-test').catch(() => {}), 200);
  });
  const prompts = mode === 'signedout' ? ['Reply with the single word OK.'] : ['Reply with the single word OK.', 'Use the Bash tool to run exactly `node -e "console.log(6*7)"`, then use the Write tool to create note.txt containing the single line: hi. Then reply with the single word DONE.'];
  for (const text of prompts) {
    const from = (await store.getItems(thread.id)).length;
    const t1 = Date.now();
    await runtime.sendMessage(thread.id, { text });
    await waitIdle(thread.id);
    const items = (await store.getItems(thread.id)).slice(from);
    console.log(`\n── turn (${Date.now() - t1} ms): ${text}`);
    console.log(JSON.stringify(summarize(items), null, 1));
  }
  const th = store.threads.get(thread.id)!;
  console.log('\nstats:', JSON.stringify(th.stats), 'engineState keys:', Object.keys(th.engineState ?? {}));
  console.log('note.txt:', fs.existsSync(path.join(dir, 'note.txt')) ? JSON.stringify(fs.readFileSync(path.join(dir, 'note.txt'), 'utf8')) : '(missing)');
  console.log('usage summary:', JSON.stringify(runtime.usage.summary().windows ?? null));
}

await runtime.shutdown();
await store.flush();
const out = path.join(here, 'fixtures', 'claude', `live-${mode}.json`);
fs.writeFileSync(out, JSON.stringify(scrub(log), null, 1));
console.log('\nrecorded', log.length, 'entries to', path.relative(process.cwd(), out));
for (let i = 0; i < 20; i++) {
  try {
    fs.rmSync(tmp, { recursive: true, force: true });
    break;
  } catch {
    await new Promise((r) => setTimeout(r, 250));
  }
}
process.exit(0);
