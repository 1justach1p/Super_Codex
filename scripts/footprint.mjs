#!/usr/bin/env node
// What the app costs while it sits idle: every process it runs, with memory and CPU.
//
//   node scripts/footprint.mjs --desktop [--home <data dir>] [--port n] [--settle 25] [--sample 10] [--keep] [--tray]
//       starts the desktop app (with its own data folder when --home is given), waits for it
//       to settle, measures, and closes it again. With --tray (and "close to tray" switched on
//       in that data folder) the window is then closed and the app is measured a second time,
//       sitting in the notification area.
//   node scripts/footprint.mjs --pid <pid> [--sample 10]
//       measures a process that is already running, and everything it started
//
// Memory is reported twice per process: the working set (what Task Manager shows by default,
// shared pages included) and private memory (what only that process holds). CPU is the share
// of one core used over the sampling window.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  // (The value of --switches is itself a list of switches.)
  return i >= 0 && argv[i + 1] && (name === 'switches' || !argv[i + 1].startsWith('--')) ? argv[i + 1] : fallback;
};
const has = (name) => argv.includes(`--${name}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const MB = (bytes) => bytes / 1024 / 1024;

/** Every process on the machine: pid, parent, name, memory, CPU seconds, command line. */
function snapshot() {
  if (process.platform === 'win32') {
    const ps = [
      '$p = Get-CimInstance Win32_Process | Select-Object ProcessId, ParentProcessId, Name, WorkingSetSize, PrivatePageCount, KernelModeTime, UserModeTime, CommandLine;',
      '$p | ConvertTo-Json -Compress',
    ].join(' ');
    const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
    const rows = JSON.parse(r.stdout || '[]');
    return (Array.isArray(rows) ? rows : [rows]).map((x) => ({
      pid: x.ProcessId,
      ppid: x.ParentProcessId,
      name: x.Name,
      rss: Number(x.WorkingSetSize || 0),
      priv: Number(x.PrivatePageCount || 0),
      // 100 ns units
      cpu: (Number(x.KernelModeTime || 0) + Number(x.UserModeTime || 0)) / 1e7,
      cmd: String(x.CommandLine || ''),
    }));
  }
  const r = spawnSync('ps', ['-eo', 'pid=,ppid=,rss=,time=,comm=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return r.stdout
    .split('\n')
    .map((line) => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)\s+(\S+)\s*(.*)$/.exec(line))
    .filter(Boolean)
    .map((m) => {
      const parts = m[4].split(/[-:]/).map(Number).reverse();
      const cpu = (parts[0] || 0) + (parts[1] || 0) * 60 + (parts[2] || 0) * 3600 + (parts[3] || 0) * 86400;
      return { pid: Number(m[1]), ppid: Number(m[2]), name: path.basename(m[5]), rss: Number(m[3]) * 1024, priv: Number(m[3]) * 1024, cpu, cmd: m[6] };
    });
}

/** The root process and everything descended from it. */
function family(all, rootPid) {
  const kids = new Map();
  for (const p of all) kids.set(p.ppid, [...(kids.get(p.ppid) || []), p]);
  const out = [];
  const walk = (pid, depth) => {
    const self = all.find((p) => p.pid === pid);
    if (!self) return;
    out.push({ ...self, depth });
    for (const k of kids.get(pid) || []) if (k.pid !== pid) walk(k.pid, depth + 1);
  };
  walk(rootPid, 0);
  return out;
}

/** What a process is, in a few words (the names alone are all "electron.exe" and "node.exe"). */
function role(p) {
  const c = p.cmd;
  const type = /--type=([\w-]+)/.exec(c)?.[1];
  if (type === 'renderer') return 'window (renderer)';
  if (type === 'gpu-process') return 'graphics';
  if (type === 'utility') return `helper (${/--utility-sub-type=([\w.]+)/.exec(c)?.[1]?.split('.').slice(-2, -1)[0] || 'utility'})`;
  if (type === 'crashpad-handler') return 'crash reporter';
  if (type) return type;
  if (/server(-dist)?[\\/]main\.(ts|mjs)/.test(c)) return 'server';
  if (/electron/i.test(p.name)) return 'desktop shell';
  if (/codex/i.test(c) && /app-server/.test(c)) return 'Codex CLI (app-server)';
  if (/claude/i.test(c)) return 'Claude Code CLI';
  if (/gemini-cli|[\\/]gemini(\.js)?\b/i.test(c)) return 'Gemini CLI';
  if (/kimi-code|[\\/]kimi\b/i.test(c)) return 'Kimi Code CLI';
  if (/qwen-code|[\\/]qwen\b/i.test(c)) return 'Qwen Code';
  if (/opencode/i.test(c)) return 'opencode';
  if (/conhost/i.test(p.name)) return 'console host';
  return p.name;
}

async function measure(rootPid, sampleSeconds) {
  const a = family(snapshot(), rootPid);
  const t0 = Date.now();
  await sleep(sampleSeconds * 1000);
  const all = snapshot();
  const b = family(all, rootPid);
  const dt = (Date.now() - t0) / 1000;
  const rows = b.map((p) => {
    const before = a.find((x) => x.pid === p.pid);
    return { pid: p.pid, role: `${'  '.repeat(p.depth)}${role(p)}`, name: p.name, workingSetMB: MB(p.rss), privateMB: MB(p.priv), cpuPercent: before ? (100 * (p.cpu - before.cpu)) / dt : 0 };
  });
  return rows;
}

function print(rows) {
  const pad = (s, n) => String(s).padEnd(n);
  const num = (v, n = 8) => v.toFixed(1).padStart(n);
  console.log(`${pad('process', 34)} ${pad('pid', 7)} ${'working set'.padStart(12)} ${'private'.padStart(9)} ${'CPU'.padStart(7)}`);
  for (const r of rows) console.log(`${pad(r.role, 34)} ${pad(r.pid, 7)} ${num(r.workingSetMB, 9)} MB ${num(r.privateMB, 6)} MB ${num(r.cpuPercent, 6)}%`);
  const sum = (k) => rows.reduce((s, r) => s + r[k], 0);
  console.log(`${pad(`total (${rows.length} processes)`, 42)} ${num(sum('workingSetMB'), 9)} MB ${num(sum('privateMB'), 6)} MB ${num(sum('cpuPercent'), 6)}%`);
}

const sample = Number(flag('sample', 10));
if (flag('pid')) {
  const rows = await measure(Number(flag('pid')), sample);
  if (has('json')) console.log(JSON.stringify(rows));
  else print(rows);
} else if (has('desktop')) {
  const electron = path.join(ROOT, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
  if (!fs.existsSync(electron)) {
    console.error('Electron is not installed (npm run desktop:install).');
    process.exit(1);
  }
  const env = { ...process.env };
  if (flag('home')) env.SUPER_CODEX_HOME = path.resolve(flag('home'));
  if (flag('port')) env.SUPER_CODEX_PORT = flag('port');
  delete env.ELECTRON_RUN_AS_NODE;
  // Without --home this is the user's own app. Only one copy of it runs at a time, so when it is
  // already open, that is the one to measure (and to leave alone afterwards) — a second copy
  // would only hand over to it and quit.
  if (!flag('home')) {
    const desktopDir = path.join(ROOT, 'desktop').toLowerCase();
    const running = snapshot().find((p) => /electron/i.test(p.name) && !/--type=/.test(p.cmd) && p.cmd.toLowerCase().includes(desktopDir));
    if (running) {
      console.log(`Super Codex is already open (pid ${running.pid}); measuring it as it is, for ${sample}s…`);
      const rows = await measure(running.pid, sample);
      if (has('json')) console.log(JSON.stringify(rows));
      else print(rows);
      process.exit(0);
    }
  }
  // --switches "--a --b=c": extra Chromium switches for this run, to see what one costs or saves.
  const extra = String(flag('switches', '')).split(/\s+/).filter(Boolean);
  const child = spawn(electron, [...extra, path.join(ROOT, 'desktop')], { cwd: ROOT, env, stdio: 'ignore', windowsHide: false });
  const settle = Number(flag('settle', 25));
  console.log(`started the desktop app (pid ${child.pid}); settling for ${settle}s, then sampling for ${sample}s…`);
  await sleep(settle * 1000);
  const rows = await measure(child.pid, sample);
  if (has('json')) console.log(JSON.stringify(rows));
  else print(rows);
  if (has('tray')) {
    // Close the window the way its close button does, wait for the app to let the window go
    // (see RELEASE_AFTER_MS in desktop/main.cjs), and look again.
    const release = Number(env.SUPER_CODEX_TRAY_RELEASE_MS ?? 60_000);
    if (process.platform === 'win32') spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', `$null = (Get-Process -Id ${child.pid}).CloseMainWindow()`], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGHUP');
    console.log(`\nwindow closed; waiting ${Math.round(release / 1000) + 8}s for the app to settle in the tray…`);
    await sleep(release + 8000);
    const parked = await measure(child.pid, sample);
    if (!parked.length) console.log('the app has quit: "close to tray" is not switched on in this data folder');
    else if (has('json')) console.log(JSON.stringify(parked));
    else print(parked);
  }
  if (!has('keep')) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else child.kill('SIGTERM');
  }
} else {
  console.log('usage: node scripts/footprint.mjs --desktop [--home <dir>] [--port n] [--settle 25] [--sample 10] [--keep] [--tray] | --pid <pid>');
  console.log(`(${os.platform()} ${os.release()}, ${os.cpus().length} logical CPUs, ${Math.round(os.totalmem() / 2 ** 30)} GB)`);
}
