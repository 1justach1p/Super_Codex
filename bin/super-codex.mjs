#!/usr/bin/env node
// Super Codex launcher.
//
//   super-codex [server options]   run the server in this terminal (see --help)
//   super-codex --desktop          open the desktop window (alias for --app)
//   super-codex --app              independent Windows application

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'server', 'main.ts');
const argv = process.argv.slice(2);
const require = createRequire(import.meta.url);
const { serverEntry } = require('./server-entry.cjs');
const { ensureWeb } = require('./web-entry.cjs');
const { ALREADY_RUNNING, runningServer, serverHome } = require('../desktop/server-control.cjs');

const [major, minor] = process.versions.node.split('.').map(Number);
// Node runs the server's TypeScript sources directly from 22.18 / 23.6; 22.6–22.17 need a flag.
const nativeTs = major >= 24 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
const flaggedTs = !nativeTs && ((major === 22 && minor >= 6) || major === 23);
// The built server is plain JavaScript: any Node 22 runs it.
const runsBuild = major >= 22;

if (!nativeTs && !flaggedTs && !runsBuild) {
  console.error(
    [
      `Super Codex needs Node.js 22.18 or newer; this is Node ${process.versions.node}.`,
      `Super Codex 需要 Node.js 22.18 或更高版本，当前为 ${process.versions.node}。`,
      `Super Codex nécessite Node.js 22.18 ou plus récent ; version actuelle : ${process.versions.node}.`,
      'https://nodejs.org/',
    ].join('\n'),
  );
  process.exit(1);
}

const has = (flag) => argv.includes(flag);
const without = (...flags) => argv.filter((a) => !flags.includes(a));

async function openWindow(args) {
  const { ensureDesktop } = require('./desktop-entry.cjs');
  const exe = ensureDesktop();
  const env = { ...process.env, SUPER_CODEX_NODE: process.env.SUPER_CODEX_NODE || process.execPath };
  // The .exe owns its own window, the server's stdin and shutdown. No browser fallback.
  await new Promise((resolve, reject) => {
    const child = spawn(exe, args, { cwd: process.cwd(), env, stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => { process.exitCode = code ?? 1; resolve(); });
  });
}

async function runServer(args) {
  const help = args.includes('--help') || args.includes('-h');
  // One server per data directory: a second one would write the same files as the first (the
  // server refuses as well, with exit code 3; looking first saves building and loading it).
  if (!help) {
    const running = await runningServer(serverHome(args));
    if (running) {
      console.log(`Super Codex is already running at ${running.advertised} (pid ${running.pid})`);
      process.exit(ALREADY_RUNNING);
    }
  }
  // The built server when it matches the sources (it is rebuilt first when it does not), the
  // sources otherwise. `--help` and the like never trigger a build.
  const entry = serverEntry(ROOT, { rebuild: !help });
  if (entry.note) console.error(`[super-codex] ${entry.note}`);
  // A native desktop launch needs only the API. Web builds are for standalone/mobile use.
  const web = help || process.env.SUPER_CODEX_NATIVE === '1' ? { built: false } : ensureWeb(ROOT);
  if (web.note) console.error(`[super-codex] ${web.note}`);
  if (entry.built) {
    process.argv = [process.argv[0], entry.file, ...args];
    await import(pathToFileURL(entry.file).href);
    return;
  }
  if (nativeTs) {
    process.argv = [process.argv[0], SERVER, ...args];
    await import(pathToFileURL(SERVER).href);
    return;
  }
  if (!flaggedTs) {
    console.error(`Super Codex needs Node.js 22.18 or newer to run from its sources; this is Node ${process.versions.node}. Run "npm run build" with a newer Node once, or update Node.`);
    process.exit(1);
  }
  const child = spawn(process.execPath, ['--experimental-strip-types', '--disable-warning=ExperimentalWarning', SERVER, ...args], { stdio: 'inherit' });
  if (process.platform === 'win32') {
    // The console delivers Ctrl+C / closing the window to the server itself, which then shuts
    // down cleanly. Forwarding would be TerminateProcess here (kill() on Windows), and dying
    // first would take the server with us: wait for it instead.
    for (const sig of ['SIGINT', 'SIGHUP', 'SIGBREAK']) process.on(sig, () => {});
  } else {
    for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
  }
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

if (has('--help') || has('-h')) {
  console.log(`Super Codex launcher

  super-codex [options]     Run the server here and print the addresses to open
  super-codex --desktop     Alias for --app (also --open)
  super-codex --app         Open the Windows desktop application (native WPF)
  super-codex --version     Print the version

Environment:
  SUPER_CODEX_HOME          Data directory (default: ~/.super-codex)
  SUPER_CODEX_PORT          Port for a new --app server
  SUPER_CODEX_NODE          Node binary used by --app

Windows: double-click start.cmd, or run "npm run shortcut" once for a desktop shortcut.

Server options:`);
  await runServer(['--help']);
} else if (has('--version') || has('-v')) {
  console.log(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
} else if (has('--desktop') || has('--app') || has('--open') || (has('--start') && process.platform === 'win32')) {
  try {
    await openWindow(without('--desktop', '--app', '--open', '--start'));
  } catch (error) {
    console.error(`[super-codex] ${error.message}`);
    process.exitCode = 1;
  }
} else {
  await runServer(without('--start'));
}
