// node scripts/isolated-desktop.mjs --test tests/desktop-window.test.ts
// Program.Main also verifies the actual desktop before creating any WPF controls.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startMock } from './mock-provider.ts';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(import.meta.dirname, '..');
const cli = path.join(root, 'bin', 'super-codex.mjs');
const require = createRequire(import.meta.url);
const { ensureDesktop } = require('../bin/desktop-entry.cjs');
const { ensureServer, runningServer } = require('../desktop/server-control.cjs');
const windowsOnly = process.platform !== 'win32' && 'requires Windows';
const windowTest = {
  skip: windowsOnly || (!process.env.SC_TEST_DESKTOP?.startsWith('SuperCodex-QA-') && 'requires scripts/isolated-desktop.mjs'),
  timeout: 90_000,
};

// Program.Root is the parent of the executable directory. Build beside the
// normal install, never over the user's running app. Only remove our own dirs.
const cleanup: string[] = [];
function temporaryDir(parent: string, prefix: string) {
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  assert.equal(path.dirname(dir), path.resolve(parent));
  assert.ok(path.basename(dir).startsWith(prefix));
  cleanup.push(dir);
  return dir;
}

let exe: string;
before(() => {
  if (windowsOnly) return;
  const dir = process.env.SUPER_CODEX_DESKTOP_OUTDIR || temporaryDir(root, '.tmp-wpf-test-');
  exe = ensureDesktop(dir);
});

after(async () => {
  for (const dir of cleanup) await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
});

test('Windows build: GUI executable with embedded WPF theme and a reusable stamp', { skip: windowsOnly }, () => {
  const pe = fs.readFileSync(exe);
  assert.equal(pe.toString('ascii', 0, 2), 'MZ');
  const header = pe.readUInt32LE(0x3c);
  assert.equal(pe.readUInt32LE(header), 0x4550, 'PE signature');
  assert.equal(pe.readUInt16LE(header + 24 + 68), 2, 'Windows GUI subsystem, no console');
  assert.ok(pe.includes(fs.readFileSync(path.join(root, 'desktop', 'Theme.xaml'))), 'embedded Theme.xaml');
  for (const dll of ['PresentationCore', 'PresentationFramework', 'WindowsBase']) assert.ok(pe.includes(Buffer.from(dll)));
  for (const dll of ['Microsoft.Web.WebView2', 'WebView2Loader', 'System.Windows.Forms', 'CefSharp']) assert.ok(!pe.includes(Buffer.from(dll)));
  const dir = path.dirname(exe);
  if (!process.env.SUPER_CODEX_DESKTOP_OUTDIR) assert.deepEqual(fs.readdirSync(dir).sort(), ['.build', 'Super Codex.exe']);
  assert.match(fs.readFileSync(path.join(dir, '.build'), 'utf8'), /^[a-f0-9]{64}$/);
  const modified = fs.statSync(exe).mtimeMs;
  assert.equal(ensureDesktop(dir), exe);
  assert.equal(fs.statSync(exe).mtimeMs, modified, 'unchanged inputs should not rebuild the executable');
});

function launch(home: string, flag?: '--desktop' | '--start', image = '') {
  const args = ['--data-dir', home, '--no-lan', '--port', '0'];
  const proc = spawn(flag ? process.execPath : exe, flag ? [cli, flag, ...args] : args, {
    cwd: root, windowsHide: !!image, stdio: 'pipe', timeout: 75_000,
    env: {
      ...process.env, SUPER_CODEX_NODE: process.execPath, SUPER_CODEX_DESKTOP_OUTDIR: path.dirname(exe),
      SC_WINDOW_CAPTURE: image, SC_WINDOW_VIEW: '', SC_WINDOW_DELAY: '250', SC_WINDOW_WIDTH: '1120', SC_WINDOW_HEIGHT: '720',
    },
  });
  let log = '';
  proc.stdout.on('data', (b) => { log += b; });
  proc.stderr.on('data', (b) => { log += b; });
  const exited = once(proc, 'close').then(([code]) => ({ code, log }));
  return { proc, exited };
}

function powershell(command: string) {
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', `$ErrorActionPreference = 'Stop'; ${command}`], {
    windowsHide: true, encoding: 'utf8', timeout: 12_000,
    env: { ...process.env, PSModulePath: path.join(path.dirname(ps), 'Modules'), SC_TEST_EXE: exe },
  });
}

function checkProcessTree(pid: number, serverPid: number) {
  const rows: { ProcessId: number; ParentProcessId: number; Name: string }[] = JSON.parse(powershell(`
    Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name |
      Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress
  `));
  // A browser already open elsewhere on the machine is unrelated to this test.
  const tree = new Set([pid]);
  for (const parent of tree) {
    for (const row of rows) {
      if (row.ParentProcessId !== parent) continue;
      assert.doesNotMatch(row.Name, /^(?:chrome|chromium|electron|msedge)/i, `unexpected desktop child: ${row.Name}`);
      tree.add(row.ProcessId);
    }
  }
  assert.ok(tree.has(serverPid), 'the API process belongs to the test window');
}

async function checkApi(url: string, home: string) {
  const response = await fetch(`${url}/api/bootstrap`, { signal: AbortSignal.timeout(5_000) });
  assert.equal(response.status, 200);
  const state = await response.json() as { dataDir: string; local: boolean };
  assert.equal(state.dataDir, home);
  assert.equal(state.local, true);
}

test('Windows app: one real WPF window starts the API and stops it on close', windowTest, async () => {
  const home = temporaryDir(os.tmpdir(), 'sc-window-测试 ');
  const first = launch(home);
  try {
    const deadline = Date.now() + 55_000;
    let running = await runningServer(home);
    while (!running && first.proc.exitCode === null && Date.now() < deadline) {
      await delay(100);
      running = await runningServer(home);
    }
    assert.ok(running, 'window started the API in the selected data directory');
    await checkApi(running.url, home);
    const secondFile = path.join(home, 'second.png');
    const second = await launch(home, '--desktop', secondFile).exited;
    assert.equal(second.code, 0, second.log);
    assert.equal(fs.existsSync(secondFile), false, 'second invocation did not create another window');
    assert.equal((await runningServer(home))?.pid, running.pid);
    assert.ok(first.proc.pid);
    checkProcessTree(first.proc.pid, running.pid);
  } finally {
    if (first.proc.pid && first.proc.exitCode === null) {
      // Send WM_CLOSE only to the window we launched, not another app with the same title.
      const helper = path.join(root, 'scripts', 'close-test-window.ps1').replaceAll("'", "''");
      powershell(`& '${helper}' -WindowPid ${first.proc.pid} -ExpectedExe $env:SC_TEST_EXE`);
    }
  }
  const result = await first.exited;
  assert.equal(result.code, 0, result.log);
  assert.equal(await runningServer(home), null);
  assert.equal(fs.existsSync(path.join(home, 'server.lock')), false);
  assert.equal(fs.existsSync(path.join(home, 'server.json')), false);
});

test('Windows app: --start captures WPF and leaves an existing API server running', windowTest, async () => {
  const home = temporaryDir(os.tmpdir(), 'sc-window-测试 ');
  const server = await ensureServer({ args: ['--data-dir', home, '--port', '0', '--no-lan'] });
  assert.ok(server.owned, 'test owns the separate server');
  try {
    const file = path.join(home, 'existing.png');
    const result = await launch(home, '--start', file).exited;
    assert.equal(result.code, 0, result.log);
    const png = fs.readFileSync(file);
    assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    assert.ok(png.length > 8192 && png.readUInt32BE(16) >= 800 && png.readUInt32BE(20) >= 500, 'rendered WPF content');
    assert.equal((await runningServer(home))?.pid, server.pid);
    await checkApi(server.url, home);
  } finally {
    await server.stop();
  }
});

test('Windows app: native composer, two local model protocols and live transcript', windowTest, async () => {
  const out = temporaryDir(root, '.tmp-wpf-flow-');
  const home = temporaryDir(os.tmpdir(), 'sc-window-测试 ');
  const project = path.join(home, '工作区');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'readme.txt'), 'Hello native editor');
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  execFileSync(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'build-desktop.ps1'), '-OutDir', out, '-FlowTest'], { cwd: root, windowsHide: true });
  const server = await ensureServer({ args: ['--data-dir', home, '--port', '0', '--no-lan'] });
  const mock = await startMock();
  try {
    const request = async (method: string, resource: string, body: object) => {
      const res = await fetch(`${server.url}/api/${resource}`, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
      assert.equal(res.ok, true, `${resource}: ${res.status}`);
      return (await res.json()) as { id: string };
    };
    await request('POST', 'workspaces', { path: project });
    for (const [name, type, id] of [['First', 'openai-chat', 'mock-a'], ['Second', 'anthropic', 'mock-b']]) {
      const p = await request('POST', 'providers', { name, type, baseUrl: mock.url, apiKey: 'local-mock', proxy: 'direct', models: [{ id, name }] });
      if (name === 'First') await request('PATCH', 'settings', { locale: 'zh-CN', defaultModel: { providerId: p.id, modelId: id }, checkpoints: false, defaultPermissionMode: 'ask', proxy: { mode: 'none' } });
    }
    const child = spawn(path.join(out, 'DesktopFlowTest.exe'), [home], { cwd: root, windowsHide: true, timeout: 55_000, stdio: 'pipe', env: { ...process.env, SC_WINDOW_CAPTURE: '', SUPER_CODEX_NODE: process.execPath } });
    let log = '';
    child.stdout.on('data', b => { log += b; });
    child.stderr.on('data', b => { log += b; });
    const [code] = await once(child, 'close');
    assert.equal(code, 0, log);
    assert.match(log, /PASS:/);
    assert.equal(fs.readFileSync(path.join(project, 'readme.txt'), 'utf8'), 'Hello native editor!');
    assert.ok(mock.requests.some(r => r.path.includes('chat/completions')));
    assert.ok(mock.requests.some(r => r.path.includes('messages')));
    const drafts = JSON.parse(fs.readFileSync(path.join(home, 'runtime', 'wpf-drafts.json'), 'utf8'));
    assert.deepEqual(Object.values(drafts).map((d: any) => d.text).sort(), ['another draft', 'unsent text']);
  } finally {
    await server.stop();
    await mock.close();
  }
});
