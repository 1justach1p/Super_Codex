#!/usr/bin/env node
// Super Codex launcher.
//
//   super-codex [server options]   run the server in this terminal (see --help)
//   super-codex --desktop          open the desktop window (Electron shell)
//   super-codex --app              server + an Edge/Chrome app window (no Electron needed)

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

function electronBinary() {
  const dir = path.join(ROOT, 'node_modules', 'electron');
  try {
    const rel = fs.readFileSync(path.join(dir, 'path.txt'), 'utf8').trim();
    const file = path.join(dir, 'dist', rel);
    if (fs.existsSync(file)) return file;
  } catch {
    /* not downloaded yet */
  }
  const guess = path.join(dir, 'dist', process.platform === 'win32' ? 'electron.exe' : process.platform === 'darwin' ? 'Electron.app/Contents/MacOS/Electron' : 'electron');
  return fs.existsSync(guess) ? guess : undefined;
}

function openInBrowser(url) {
  try {
    const p = process.platform === 'win32' ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }) : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  } catch {
    /* the address is printed */
  }
}

async function runServer(args) {
  const help = args.includes('--help') || args.includes('-h');
  // One server per data directory: a second one would write the same files as the first (the
  // server refuses as well, with exit code 3; looking first saves building and loading it).
  if (!help) {
    const running = await runningServer(serverHome(args));
    if (running) {
      console.log(`Super Codex is already running at ${running.advertised} (pid ${running.pid})`);
      if (args.includes('--open')) openInBrowser(running.url);
      process.exit(ALREADY_RUNNING);
    }
  }
  // The built server when it matches the sources (it is rebuilt first when it does not), the
  // sources otherwise. `--help` and the like never trigger a build.
  const entry = serverEntry(ROOT, { rebuild: !help });
  if (entry.note) console.error(`[super-codex] ${entry.note}`);
  // The web UI too: an edit to it shows up after a restart, as one to the server does.
  const web = help ? { built: false } : ensureWeb(ROOT);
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
  super-codex --desktop     Open the desktop window (Electron); falls back to --app
  super-codex --app         Run the server and show it in an Edge/Chrome app window
  super-codex --version     Print the version

Environment:
  SUPER_CODEX_HOME          Data directory (default: ~/.super-codex)
  SUPER_CODEX_PORT          Port the desktop window looks for / starts the server on
  SUPER_CODEX_NODE          Node binary the desktop window uses to run the server
  SUPER_CODEX_NO_MACTYPE=1  Do not pass the MacType-related Chromium switch (see docs/desktop.md)

Windows: double-click start.cmd, or run "npm run shortcut" once for a desktop shortcut.

Server options:`);
  await runServer(['--help']);
} else if (has('--version') || has('-v')) {
  console.log(JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version);
} else if (has('--desktop')) {
  const electron = electronBinary();
  if (electron) {
    const env = { ...process.env };
    // A Node-mode flag inherited from a parent Electron would stop the shell from starting as an app.
    delete env.ELECTRON_RUN_AS_NODE;
    const shell = spawn(electron, [path.join(ROOT, 'desktop'), ...without('--desktop')], { cwd: ROOT, env, detached: true, stdio: 'ignore' });
    // Reported as an event, not thrown: fall back to the browser window as when it is missing.
    shell.on('error', async (e) => {
      console.error(`Could not start the Electron shell (${e.message}); opening a browser app window instead.`);
      const { runBrowserApp } = await import(pathToFileURL(path.join(ROOT, 'desktop', 'browser-app.mjs')).href);
      await runBrowserApp();
    });
    shell.unref();
  } else {
    // The electron package used here has no postinstall step: `npm install` does not fetch the binary.
    console.error('The Electron binary is not installed (run "npm run desktop:install" once); opening a browser app window instead.');
    const { runBrowserApp } = await import(pathToFileURL(path.join(ROOT, 'desktop', 'browser-app.mjs')).href);
    await runBrowserApp();
  }
} else if (has('--app')) {
  const { runBrowserApp } = await import(pathToFileURL(path.join(ROOT, 'desktop', 'browser-app.mjs')).href);
  await runBrowserApp();
} else {
  await runServer(argv);
}
