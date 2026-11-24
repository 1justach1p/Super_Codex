// Builds a data directory that looks like a busy day of work, for screenshots and for comparing
// the interface with reference pictures. Nothing here touches the real data directory.
//
//   node scripts/demo-scene.ts seed  --data-dir <dir> --provider-port 4970 [--scene mac|win]
//   node scripts/demo-scene.ts serve --port 4970
//
// Two scenes, each the content of one reference picture: `mac` (the default) is the desktop
// window with its sidebar; `win` is the long transcript with folded steps that was captured
// on Windows, the one to compare rendering with pixel for pixel on a Windows machine.
//
// `seed` writes workspaces, sessions, tabs and a transcript, and registers a provider that
// points at `serve`: a scripted model which, on the next user message, writes a short
// reply, runs four commands and then keeps "thinking", so the conversation stays in the
// running state for as long as the picture needs it.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { Item, Thread } from '../shared/types.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

const args = process.argv.slice(2);
const flag = (name: string, fallback?: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};

const MIN = 60_000;
const HOUR = 60 * MIN;

async function seed(): Promise<void> {
  const dir = path.resolve(flag('data-dir') ?? '');
  if (!flag('data-dir')) throw new Error('--data-dir is required');
  const port = Number(flag('provider-port', '4970'));
  setDataHome(dir);
  ensureDataDirs();
  const store = new Store();
  store.load();
  store.updateSettings({ locale: 'zh-CN', shell: 'bash', proxy: { mode: 'none' }, checkpoints: false, usage: { weeklyBudgetUsd: 0, weeklyBudgetTokens: 1_000_000 } });
  const registry = new ProviderRegistry(store);
  registry.load();
  const usage = new UsageLog(store);
  usage.load();
  const runtime = new Runtime(store, registry, usage);

  const win = flag('scene', 'mac') === 'win';
  const provider = registry.create({
    name: win ? 'Claudeflare' : 'Codex',
    type: 'openai-chat',
    baseUrl: `http://127.0.0.1:${port}/v1`,
    apiKey: 'demo',
    proxy: 'direct',
    icon: 'openai',
    models: [win ? { id: 'gpt-6-astra', name: 'GPT-6 Astra', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' } : { id: 'gpt-6.2-sol', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' }],
  });
  const model = { providerId: provider.id, modelId: win ? 'gpt-6-astra' : 'gpt-6.2-sol' };
  store.updateSettings({ defaultModel: model });
  // Roughly half of the weekly budget, for the meter in the sidebar.
  usage.add({ provider: 'Codex', model: 'gpt-6.2-sol', input: 500_000, output: 40_000, cached: 0, cost: 0 });

  const now = Date.now();
  const scene: { name: string; color: string; sessions: { title: string; age: number; tabs?: string[]; active?: boolean }[] }[] = [
    { name: 'wardog', color: '#c4508a', sessions: [{ title: '不使用任何外部工具回答以下问题：', age: 5 * HOUR }, { title: 'Restore Wardogs workstation dev environment', age: 2 * MIN }] },
    { name: 'Codicil', color: '#3d9a6b', sessions: [{ title: 'Plan Codex reverse proxy with anthropic passthrough', age: 11 * HOUR }] },
    {
      name: '战地1',
      color: '#b3564d',
      sessions: [
        {
          title: '@[有事请@]暖服机新购/续费请私聊 没回就是睡 Gateway 搜索结果 · 1 台',
          age: 10 * MIN,
          active: true,
          tabs: ['@[有事请@]暖服机新购', '看看线上的任务', '你看一下这个报错', '看看日志里的告警', '本地跑一遍测试', '现在的部署状态', '现在重启一下', 'http://10.0.0.8:3000 打不开', '你看这个截图', '看看磁盘占用', '现在回滚', '给战地1的插件加命令', '把本地改动提交'],
        },
        { title: '看看线上 为什么进行中的任务还是没有结束', age: 3 * HOUR },
        { title: 'Review two Forgejo bf1-platform issues', age: 11 * HOUR },
        { title: 'Investigate collector intermittent failures', age: 11 * HOUR },
      ],
    },
    { name: '战地5', color: '#8a62cf', sessions: [{ title: 'Investigate self-rescue duplicate dispatch', age: 2 * HOUR }] },
  ];

  let activeThread: Thread | undefined;
  // The sidebar of the mac picture lists sessions in the order they were created, which is the
  // order written above (not the order of their last activity): created days ago, one by one.
  let created = now - 3 * 24 * HOUR;
  for (const w of scene) {
    const wsDir = path.join(dir, 'ws', w.name);
    fs.mkdirSync(wsDir, { recursive: true });
    const ws = store.createWorkspace(wsDir, w.name);
    ws.color = w.color;
    store.putWorkspace(ws);
    for (const s of w.sessions) {
      const { session, thread } = runtime.createSession(ws.id, { title: s.title, model, effort: 'high', permissionMode: 'full' });
      const at = now - s.age;
      const threads = [thread];
      for (let i = 1; i < (s.tabs?.length ?? 1); i++) threads.push(runtime.createThread(session.id, { model }));
      threads.forEach((th, i) => {
        th.title = s.tabs?.[i] ?? s.title;
        th.titleLocked = true;
        th.createdAt = at - HOUR;
        th.updatedAt = at;
        th.stats.turns = 1;
        store.putThread(th);
      });
      session.createdAt = created;
      created += MIN;
      session.updatedAt = at;
      if (s.active) {
        activeThread = threads[11] ?? threads[0];
        session.activeThreadId = activeThread.id;
      }
      store.putSession(session);
    }
  }

  // The conversation shown in the picture: one finished exchange; the next one is played live.
  const th = activeThread!;
  const turn = 'tu_demo_1';
  let seq = 0;
  const base = () => ({ id: `it_demo_${++seq}`, threadId: th.id, turnId: turn, ts: now - 12 * MIN + seq * 4000 });
  const shell = (command: string): Item => ({ ...base(), type: 'tool', kind: 'shell', name: 'shell_command', title: command, status: 'completed', input: { command }, output: '', exitCode: 0, durationMs: 900 });
  const say = (text: string): Item => ({ ...base(), type: 'assistant', phase: 'commentary', text });
  const think = (): Item => ({ ...base(), type: 'reasoning', text: '继续观察连接是否保持。', durationMs: 3000 });
  const commands = (n: number): Item[] => Array.from({ length: n }, (_, i) => shell(`ssh -i /root/.ssh/coding -o BatchMode=yes vm101 'journalctl -u probe --since "-${i + 1} min" | tail -20'`));
  // The transcript of the Windows picture, word for word: where each line wraps is part of the comparison.
  const windowsScene: Item[] = [
    { ...base(), type: 'user', text: '按照这个会话里的方式，拿个账号，测一下不发 skid，建立 blaze 连接后只保活能挂多久\n\ncodex resume 01a1f15b-c202-71d0-af45-d6e0d7b8ebc9' },
    say('我会先用 `read-agent-sessions` 找到这段会话里的测试方法，再按 `bfv-cluster-diagnostics` 核对账号占用和线上状态，复现单账号不发 SKID、建立 Blaze 连接后只保活的测试。'),
    ...commands(10),
    say('历史记录里，纯 Blaze 认证加保活曾持续 300.619 秒，之后主动停止，尚未测到断线时间。我会复用这个最小流程，把本轮观察上限延长到 30 分钟；若提前撤销或断线就记录时长，若到时仍在线则报告已验证下限。'),
    ...commands(9),
    say('已核对 VM101，Worker 和 debug Worker 都保持 0 副本。探针已编译好，将独占借用一个无占用、无冷却的账号，按前次方式本地直连，只做 Blaze 认证、默认传输保活和每 15 秒一次的 `Util.ping`，不调用 Skyfall/SKID、不入服。'),
    ...commands(3),
    { ...base(), type: 'tool', kind: 'other', name: 'lease_account', title: 'lease_account', status: 'completed', input: {}, output: 'leased', durationMs: 400 },
    say('Blaze 已在 UTC 17:17:41 认证成功，前两次 ping 正常。账号独占绑定和调度隔离已复核，租约也足以覆盖本轮 30 分钟观察。'),
    think(),
    say('已连续保持 90 秒，6 次 ping 全部成功，尚未收到会话撤销或断线。'),
    say('已到 2 分 45 秒，11 次 ping 成功。探针仍在同一条连接上运行，没有自动重连。'),
    think(),
    say('已到 5 分钟，20 次 ping 成功，连接保持稳定。'),
    think(),
    say('已到 10 分钟，40 次 ping 成功。'),
    think(),
    say('已到 15 分钟，60 次 ping 成功，没有收到撤销。'),
    { ...base(), type: 'turn_end', status: 'completed', durationMs: 900_000, model: 'GPT-6 Astra', providerName: 'Claudeflare' },
  ];
  const items: Item[] = win ? windowsScene : [
    { ...base(), type: 'user', text: '把 BF1 插件这次的改动提交并推送，然后核验远端。' },
    { ...base(), type: 'assistant', phase: 'commentary', text: '先看一下工作区里有哪些改动，再对照发布记录确认要提交的文件。' },
    shell('git status --short --branch; git diff --stat'),
    shell("git log --oneline -5; git remote -v; cat records/releases/2026-11-04.md | head -40"),
    { ...base(), type: 'assistant', phase: 'commentary', text: '插件 `main` 与远端一致。我会提交这九个文件，并核验远端提交。' },
    shell('set -e git add -- COMMANDS.csv COMMANDS.json README.md src/help.ts src/locales/en-US.ts src/locales/zh-CN.ts src/index.ts src/commands/warm.ts package.json'),
    shell("sed -n '15,29p' records/releases/2026-11-04.md; rg -n '\"(build|artifact|rev|repository|source|plugin|method|deploy)\"' records/releases/2026-11-04.md"),
    { ...base(), type: 'reasoning', text: '提交已经推送，接下来确认远端的提交哈希与本地一致，并检查构建结果。', durationMs: 4200 },
    {
      ...base(),
      type: 'assistant',
      phase: 'final',
      text: '已提交并推送到 Forgejo 的 `main`，远端核验通过。提交是 `b6d5c86cf973dd6dcfd46ecc4e41d7bfe5027ea3`。构建和类型检查通过，119 项测试通过，7 项跳过。\n\n线上仍待更新。项目约定 QQ 机器人由你手动更新。若这次由我执行，我会先备份旧插件，再更新 VM999 上的 BF1 插件并重启 Koishi。重启会短暂中断同实例的 BFV 和 Farm 机器人，更新异常时可恢复旧插件并重启。\n\n请确认这次授权我在 VM999 更新 BF1 插件并重启 Koishi 吗？',
    },
    { ...base(), type: 'turn_end', status: 'completed', durationMs: 55_000, model: 'GPT-6.2-Sol', providerName: 'Codex' },
  ];
  await store.replaceItems(th.id, items);
  th.stats.added = win ? 473 : 226;
  th.stats.removed = win ? 3 : 37;
  th.stats.contextTokens = 96_000;
  th.stats.contextWindow = 272_000;
  store.putThread(th);

  await store.flush();
  await registry.flush();
  // The usage record is appended in the background: give it time to reach the disk.
  await new Promise((resolve) => setTimeout(resolve, 300));
  console.log(JSON.stringify({ dataDir: dir, threadId: th.id, sessionId: th.sessionId }));
  process.exit(0);
}

function serve(): void {
  const port = Number(flag('port', '4970'));
  const commands = [
    "pwd; git status --short --branch; ls -a /data/Project/BF1; ls -a ..; rg -n --hidden -g '*.go' -g '!**/vendor/**' -g '!**/.git/**' 'koishi|zt|nfb' . 2>/dev/null; true",
    'ls -a /data/Project/QQBot /data/Project/qq-bot /data/Project/warmbot-stats /data/Project/WARBOT 2>/dev/null; rg -n --hidden "zt|nfb" /data/Project 2>/dev/null; true',
    "rg --files --hidden -g go.mod -g '!**/vendor/**' -g '!**/.git/**' /data/Project 2>/dev/null | rg -i 'bot|battle|bf1' | head -95; true",
    'for path in /data/AGENTS.md /data/Project/AGENTS.md /data/Project/QQBot/AGENTS.md AGENTS.md; do if test -f "$path"; then echo "$path"; fi; done; true',
  ];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}') as { messages?: { role: string; content?: unknown }[]; tools?: { function: { name: string } }[] };
      const messages = body.messages ?? [];
      const sse = (chunks: unknown[]) => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
        res.end('data: [DONE]\n\n');
      };
      if (String(messages[0]?.content ?? '').includes('You write titles')) return sse([{ choices: [{ delta: { content: 'Demo' }, finish_reason: 'stop' }] }]);
      const lastUser = messages.map((m) => m.role).lastIndexOf('user');
      const done = messages.slice(lastUser + 1).filter((m) => m.role === 'tool').length;
      // After the fourth command the model "thinks" for as long as the connection is kept open.
      if (done >= commands.length) return;
      const tool = (body.tools ?? []).map((t) => t.function.name).find((n) => /shell|bash|command/i.test(n)) ?? 'shell_command';
      const chunks: unknown[] = [];
      if (done === 0) chunks.push({ choices: [{ delta: { content: '我改错了仓库，也误把历史部署记录当成了当前环境。我先定位 Go 版的 `zt` 和 `nfb`。' } }] });
      chunks.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: `call_demo_${done}`, type: 'function', function: { name: tool, arguments: JSON.stringify({ command: commands[done] }) } }] } }] });
      chunks.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      sse(chunks);
    });
  });
  server.listen(port, '127.0.0.1', () => console.log(`demo model listening on ${port}`));
}

if (args[0] === 'seed') await seed();
else if (args[0] === 'serve') serve();
else {
  console.error('usage: node scripts/demo-scene.ts seed --data-dir <dir> [--provider-port 4970] | serve [--port 4970]');
  process.exit(2);
}
