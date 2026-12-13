// node scripts/isolated-desktop.mjs --test tests/desktop-motion.test.ts
// Films the WPF transitions frame by frame and checks their traces. SC_MOTION_OUT keeps the
// contact sheets (one PNG per scene) for a person to look at; SC_MOTION_SCENES picks scenes
// and SC_MOTION_THEME=light films the light theme.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { startMock } from './mock-provider.ts';

const root = path.resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);
const { ensureServer } = require('../desktop/server-control.cjs');
const windowsOnly = process.platform !== 'win32' && 'requires Windows';
const windowTest = {
  skip: windowsOnly || (!process.env.SC_TEST_DESKTOP?.startsWith('SuperCodex-QA-') && 'requires scripts/isolated-desktop.mjs'),
  timeout: 240_000,
};

const cleanup: string[] = [];
function temporaryDir(parent: string, prefix: string) {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  cleanup.push(dir);
  return dir;
}
after(async () => {
  for (const dir of cleanup) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
});

type Trace = { name: string; probes: string[]; frames: (number | null)[][] };
/** One probe of a scene as [ms, value] pairs. */
export function series(trace: Trace, probe: string): [number, number][] {
  const column = trace.probes.indexOf(probe) + 1;
  assert.ok(column > 0, `${trace.name} has no probe ${probe}`);
  return trace.frames.map((f) => [f[0] as number, f[column] as number]);
}

const values = (trace: Trace, probe: string) => series(trace, probe).map(([, v]) => v);
const first = (trace: Trace, probe: string) => values(trace, probe)[0];
const last = (trace: Trace, probe: string) => values(trace, probe).at(-1)!;
const most = (trace: Trace, probe: string) => Math.max(...values(trace, probe));
const least = (trace: Trace, probe: string) => Math.min(...values(trace, probe));
/** Frames caught strictly between two resting values: what makes a change a movement and not a jump. */
function between(trace: Trace, probe: string, a: number, b: number) {
  const slack = Math.abs(a - b) * 0.01;
  return values(trace, probe).filter((v) => v > Math.min(a, b) + slack && v < Math.max(a, b) - slack).length;
}
function moves(trace: Trace, probe: string, a: number, b: number, frames = 3) {
  const seen = between(trace, probe, a, b);
  assert.ok(seen >= frames, `${trace.name}: ${probe} was caught ${seen} time(s) between ${a} and ${b}; it should travel, not jump`);
}

/** What each filmed scene has to show. The numbers are positions and opacities read from the window itself. */
const checks: Record<string, (t: Trace) => void> = {
  'sidebar-close': (t) => {
    const width = first(t, 'side');
    assert.ok(width > 200 && last(t, 'side') === 0, 'the sidebar ends closed');
    moves(t, 'side', 0, width, 4);
    // The conversation is laid out against the sidebar on every frame; it is not slid there afterwards.
    for (const f of t.frames) assert.ok(Math.abs((f[1] as number) - (f[2] as number)) <= 1.5, `sidebar ${f[1]} and conversation ${f[2]} apart at ${f[0]} ms`);
  },
  'sidebar-open': (t) => {
    const width = last(t, 'side');
    assert.ok(width > 200 && first(t, 'side') === 0, 'the sidebar ends open');
    moves(t, 'side', 0, width, 4);
    for (const f of t.frames) assert.ok(Math.abs((f[1] as number) - (f[2] as number)) <= 1.5, `sidebar ${f[1]} and conversation ${f[2]} apart at ${f[0]} ms`);
  },
  splash: (t) => {
    assert.equal(first(t, 'visible'), 1, 'the window opens on its mark');
    if (most(t, 'ready') === 1) {
      moves(t, 'opacity', 0, 1, 2);
      assert.equal(last(t, 'visible'), 0, 'and the mark gives way to the app');
    }
  },
  menu: (t) => {
    moves(t, 'opacity', 0, 1);
    assert.equal(most(t, 'ghosts'), 1, 'a menu leaves: its picture fades where it was');
    assert.deepEqual([last(t, 'visible'), last(t, 'ghosts')], [0, 0]);
  },
  dialog: (t) => {
    moves(t, 'scrim', 0, 1, 4);
    assert.ok(least(t, 'scale') < 0.99, 'the card grows into place');
    assert.equal(most(t, 'ghosts'), 1, 'a dialog leaves');
    assert.deepEqual([last(t, 'layer'), last(t, 'scrim'), last(t, 'ghosts')], [0, 0, 0]);
  },
  toast: (t) => {
    moves(t, 'opacity', 0, 1, 4);
    assert.ok(least(t, 'dy') <= -6, 'the notice comes down from above');
    assert.equal(last(t, 'visible'), 0);
  },
  settings: (t) => {
    moves(t, 'opacity', 0, 1);
    moves(t, 'side', least(t, 'side'), most(t, 'side'));
    assert.equal(last(t, 'visible'), 0);
  },
  project: (t) => {
    const room = first(t, 'chatWidth');
    moves(t, 'panelWidth', 0, most(t, 'panelWidth'), 5);
    assert.ok(most(t, 'panelWidth') > 300 && last(t, 'panelWidth') === 0);
    // The conversation gives up exactly the room the panel takes, frame by frame.
    for (const f of t.frames) assert.ok(Math.abs((f[2] as number) + (f[3] as number) - room) <= 2, `panel ${f[2]} + conversation ${f[3]} at ${f[0]} ms`);
  },
  pages: (t) => {
    assert.ok(most(t, 'dy') >= 3 && least(t, 'dy') <= -3, 'a section comes from the side of the list it is on');
    assert.ok(most(t, 'dx') >= 6 && least(t, 'dx') <= -6, 'a page under a section comes from the right and goes back to the left');
    moves(t, 'markY', least(t, 'markY'), most(t, 'markY'), 6);
    assert.deepEqual([last(t, 'opacity'), last(t, 'dx'), last(t, 'dy')], [1, 0, 0]);
  },
  files: (t) => {
    moves(t, 'dx', 0, first(t, 'width'), 4);
    assert.deepEqual([most(t, 'under'), most(t, 'over')], [1, 1], 'a file is pushed in over the list and popped back off it');
    assert.deepEqual([last(t, 'dx'), last(t, 'under'), last(t, 'over')], [0, 0, 0]);
  },
  welcome: (t) => {
    assert.ok(most(t, 'composerDy') > 50 && least(t, 'composerDy') < -50, 'the message box travels between its two places');
    assert.equal(last(t, 'composerDy'), 0);
  },
  composer: (t) => {
    assert.deepEqual([first(t, 'enabled'), most(t, 'enabled'), last(t, 'enabled')], [0, 1, 0]);
    assert.equal(most(t, 'square'), 0, 'nothing to stop: the arrow stays');
  },
  mode: (t) => {
    assert.ok(most(t, 'dx') > 20 && least(t, 'dx') < -20, 'the thumb slides to the other side');
    assert.equal(last(t, 'dx'), 0);
  },
  fold: (t) => {
    moves(t, 'open', 0, 1, 5);
    assert.deepEqual([least(t, 'open'), last(t, 'open')], [0, 1]);
  },
  tool: (t) => {
    assert.ok(most(t, 'rowY') - least(t, 'rowY') <= 1, 'the heading that was clicked stays under the pointer');
    moves(t, 'range', first(t, 'range'), most(t, 'range'), 5);
    assert.ok(most(t, 'range') - first(t, 'range') > 40 && last(t, 'range') === first(t, 'range'));
  },
  ring: (t) => moves(t, 'share', least(t, 'share'), most(t, 'share'), 5),
  scroll: (t) => {
    moves(t, 'offset', least(t, 'offset'), most(t, 'offset'), 8);
    assert.equal(last(t, 'offset'), first(t, 'offset'));
  },
  send: (t) => {
    assert.ok(most(t, 'tint') <= 8, 'the stop face is a plain square, never a coloured one');
    assert.equal(least(t, 'beforeMic'), 1, 'send and stop sit before the microphone');
    assert.ok(most(t, 'square') > 0.95 && last(t, 'square') === 0, 'the square shows while a reply is on its way');
    moves(t, 'strip', 0, 1, 4);
  },
  stop: (t) => {
    moves(t, 'square', 0, 1);
    assert.ok(least(t, 'squareScale') < 0.7, 'the square grows out of the arrow');
    assert.deepEqual([last(t, 'arrow'), last(t, 'square')], [1, 0]);
  },
  agent: (t) => assert.equal(most(t, 'waiting'), 1, 'the request for permission arrives'),
  pin: (t) => {
    moves(t, 'rowY', least(t, 'rowY'), most(t, 'rowY'), 5);
    assert.ok(most(t, 'rowY') - least(t, 'rowY') > 30 && last(t, 'rowY') === first(t, 'rowY'));
  },
};

/** A project with history: sessions in the sidebar, and one conversation with every kind of row. */
async function seed(home: string, mockUrl: string) {
  const project = path.join(home, 'Super_Codex');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.writeFileSync(path.join(project, 'README.md'), '# Super Codex\n\nA light Windows desktop app.\n');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('init', '-b', 'main');
  git('add', 'README.md');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'demo');
  fs.writeFileSync(path.join(project, 'src', 'app.ts'), 'const theme = "charcoal";\n');

  let server = await ensureServer({ args: ['--data-dir', home, '--port', '0', '--no-lan'] });
  const request = async (method: string, resource: string, body: object) => {
    const res = await fetch(`${server.url}/api/${resource}`, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
    assert.equal(res.ok, true, `${resource}: ${res.status} ${await res.clone().text()}`);
    return (await res.json()) as any;
  };
  let target: { id: string };
  try {
    const refs: { providerId: string; modelId: string }[] = [];
    for (const [name, type, id, display] of [['Anthropic', 'anthropic', 'claude-sonnet-4-5', 'Claude Sonnet 4.5'], ['OpenAI', 'openai-chat', 'gpt-5.2', 'GPT-5.2']]) {
      const p = await request('POST', 'providers', { name, type, baseUrl: mockUrl, apiKey: 'local-mock', proxy: 'direct', models: [{ id, name: display, efforts: ['low', 'medium', 'high'], contextWindow: 200000, defaultEffort: 'high' }] });
      refs.push({ providerId: p.id, modelId: id });
    }
    await request('PATCH', 'settings', { locale: 'zh-CN', theme: process.env.SC_MOTION_THEME === 'light' ? 'light' : 'dark', checkpoints: false, defaultModel: refs[0], defaultEffort: 'high', defaultPermissionMode: 'ask', proxy: { mode: 'none' } });
    const ws = await request('POST', 'workspaces', { path: project });
    for (const title of ['添加模型切换快捷键', '梳理多模型接入流程', '优化对话列表滚动', '打磨桌面端输入框']) {
      const made = await request('POST', 'sessions', { workspaceId: ws.id, model: refs[0], permissionMode: 'ask' });
      await request('PATCH', `sessions/${made.session.id}`, { title });
      target = made.thread;
    }
  } finally {
    await server.stop();
  }
  // Written while the server is down, so it reads them as the thread's history.
  const answer = '把输入区收成了单行，输入长文本时再向上展开。模型和权限放在下方独立一行，切换时不会挤压正文。\n\n**键盘操作**\n\n- 输入 `/` 可以浏览命令与技能。\n- 按 `Alt + M` 切换模型，保留当前上下文。\n- 按 `Shift + Tab` 进入计划模式。\n\n```csharp\nvar menu = new StackPanel();\nmenu.Children.Add(command);\n```\n';
  const earlier = Array.from({ length: 5 }, (_, n) => [
    { type: 'user', text: `第 ${n + 1} 个问题：侧栏收起以后，对话区会不会跟着重新换行？` },
    { type: 'assistant', text: `不会整段重排。\n\n1. 对话列有最大宽度，窗口够宽时两边只是留白。\n2. 窗口较窄时，正文只在较窄的那个宽度上换行一次。\n3. 移动过程中正文整体居中平移。\n\n这样每一帧只需要重新摆放位置，不需要重新排版文字。（第 ${n + 1} 轮）` },
    { type: 'turn_end', status: 'completed', durationMs: 2100 + n * 300 },
  ]).flat();
  const items = [
    ...earlier,
    { type: 'user', text: '帮我看看输入框的交互，能不能再紧凑一些？' },
    { type: 'reasoning', text: '先看输入区现在的布局，再决定哪些控件可以收进一行。\n\n需要确认工具栏在窄窗口下不会挤压正文。', durationMs: 2400 },
    { type: 'tool', kind: 'read', name: 'Read', title: 'desktop/Composer.cs', status: 'completed', output: 'void BuildComposer() {\n    welcome.MaxWidth = 916;\n    composer.MaxWidth = 1000;\n}\n', durationMs: 120 },
    { type: 'tool', kind: 'shell', name: 'Bash', title: 'git status --short', status: 'completed', output: ' M desktop/Composer.cs\n?? src/app.ts\n', exitCode: 0, durationMs: 310 },
    { type: 'assistant', text: answer },
    { type: 'turn_end', status: 'completed', durationMs: 5200 },
    { type: 'user', text: '菜单里的命令说明放在哪里？' },
    { type: 'assistant', text: '说明会跟着选中项显示在右侧，列表只保留命令名。输入 `/compact` 试试看。' },
    { type: 'turn_end', status: 'completed', durationMs: 1800 },
  ];
  const dir = path.join(home, 'threads', target!.id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'items.jsonl'), items.map((it, i) => JSON.stringify({ ...it, id: `it_${i}`, threadId: target!.id, turnId: `turn_${Math.floor(i / 3)}`, ts: Date.now() - 120_000 + i * 1000 })).join('\n') + '\n');
  server = await ensureServer({ args: ['--data-dir', home, '--port', '0', '--no-lan'] });
  return server;
}

test('Windows app: transitions filmed frame by frame', windowTest, async () => {
  const out = temporaryDir(root, '.tmp-wpf-motion-');
  const home = temporaryDir(os.tmpdir(), 'sc-motion-');
  const film = process.env.SC_MOTION_OUT ? path.resolve(process.env.SC_MOTION_OUT) : path.join(home, 'film');
  const scenes = (process.env.SC_MOTION_SCENES || '').split(',').map((s) => s.trim()).filter(Boolean);
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'build-desktop.ps1'), '-OutDir', out, '-MotionTest'], { cwd: root, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'] });
  const mock = await startMock({ delay: 30 });
  const server = await seed(home, mock.url);
  try {
    const child = spawn(path.join(out, 'DesktopMotionTest.exe'), [home, film, ...scenes], { cwd: root, windowsHide: true, timeout: 200_000, stdio: 'pipe', env: { ...process.env, SC_WINDOW_CAPTURE: '', SUPER_CODEX_NODE: process.execPath } });
    let log = '';
    child.stdout.on('data', (b) => { log += b; });
    child.stderr.on('data', (b) => { log += b; });
    const [code] = await once(child, 'close');
    if (process.env.SC_MOTION_OUT) console.log(log);
    assert.equal(code, 0, log);
    const traces = new Map<string, Trace>();
    for (const file of fs.readdirSync(film)) if (file.endsWith('.json')) traces.set(file.slice(0, -5), JSON.parse(fs.readFileSync(path.join(film, file), 'utf8')));
    const wanted = scenes.length ? scenes.filter((name) => name !== 'timing' && name !== 'stalls') : Object.keys(checks).map((name) => name.replace(/-(close|open)$/, ''));
    for (const [name, check] of Object.entries(checks)) {
      if (!wanted.includes(name.replace(/-(close|open)$/, ''))) continue;
      const trace = traces.get(name);
      assert.ok(trace, `scene ${name} was filmed`);
      check(trace);
    }
  } finally {
    await server.stop();
    await mock.close();
  }
});
