#!/usr/bin/env node
// What the app costs while it sits idle: every process it runs, with memory and CPU.
//
//   npm run footprint -- [--home <test data dir>] [--port n] [--settle 25] [--sample 10]
//       starts the Windows app (with its own data folder when --home is given), waits for it
//       to settle, measures, and closes it again.
//   node scripts/footprint.mjs --pid <pid> [--sample 10]
//       measures a process that is already running, and everything it started
//
// Memory is reported twice per process: the working set (what Task Manager shows by default,
// shared pages included) and private memory (what only that process holds). CPU is the share
// of one core used over the sampling window.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import desktopEntry from '../bin/desktop-entry.cjs';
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

/** A short label for each process. */
function role(p) {
  const c = p.cmd;
  const type = /--type=([\w-]+)/.exec(c)?.[1];
  if (type === 'renderer') return 'window (renderer)';
  if (type === 'gpu-process') return 'graphics';
  if (type === 'utility') return `helper (${/--utility-sub-type=([\w.]+)/.exec(c)?.[1]?.split('.').slice(-2, -1)[0] || 'utility'})`;
  if (type === 'crashpad-handler') return 'crash reporter';
  if (type) return type;
  if (/server(-dist)?[\\/]main\.(ts|mjs)/.test(c)) return 'server';
  if (/^Super Codex\.exe$/i.test(p.name)) return 'desktop window';
  if (/^(msedge|chrome|chromium|electron)/i.test(p.name)) return 'unexpected browser process';
  if (/bin[\\/]super-codex\.mjs/.test(c)) return 'server';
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
} else if (has('app') || has('desktop')) {
  const env = { ...process.env };
  if (flag('home')) env.SUPER_CODEX_HOME = path.resolve(flag('home'));
  if (flag('port')) env.SUPER_CODEX_PORT = flag('port');
  // Measure an existing instance without activating it; launch a fresh test instance otherwise.
  if (!flag('home')) {
    const exe = desktopEntry.ensureDesktop().toLowerCase();
    const running = snapshot().find((p) => /^Super Codex\.exe$/i.test(p.name) && p.cmd.toLowerCase().includes(exe));
    if (running) {
      console.log(`Super Codex is already open (pid ${running.pid}); measuring it as it is, for ${sample}s…`);
      const rows = await measure(running.pid, sample);
      if (has('json')) console.log(JSON.stringify(rows));
      else print(rows);
      process.exit(0);
    }
  }
  if (!process.env.SC_TEST_DESKTOP) throw new Error('Use npm run footprint to launch in isolation.');
  if (!flag('home')) env.SUPER_CODEX_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-memory-'));
  const child = spawn(desktopEntry.ensureDesktop(), ['--no-lan', '--port', flag('port', '0')], { cwd: ROOT, env, stdio: 'ignore' });
  const settle = Number(flag('settle', 25));
  console.log(`started the Windows app (pid ${child.pid}); settling for ${settle}s, then sampling for ${sample}s…`);
  await sleep(settle * 1000);
  if (child.exitCode !== null) throw new Error('The window exited; use --pid to measure an already open app.');
  const rows = await measure(child.pid, sample);
  if (has('json')) console.log(JSON.stringify(rows));
  else print(rows);
  {
    // Let the host close stdin and the server flush conversations, rather than killing the process tree.
    if (child.exitCode === null) {
      const result = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(ROOT, 'scripts', 'close-test-window.ps1'), '-WindowPid', String(child.pid), '-ExpectedExe', desktopEntry.ensureDesktop()], { windowsHide: true, stdio: 'inherit' });
      if (result.status !== 0) throw new Error('Could not close the isolated measurement window.');
      if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
    }
    const home = env.SUPER_CODEX_HOME;
    if (!flag('home') && path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith('sc-memory-')) {
      await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 });
    }
  }
  child.unref();
} else {
  console.log('usage: npm run footprint -- [--home <dir>] [--port n] [--settle 25] [--sample 10] | --pid <pid>');
  console.log(`(${os.platform()} ${os.release()}, ${os.cpus().length} logical CPUs, ${Math.round(os.totalmem() / 2 ** 30)} GB)`);
}
