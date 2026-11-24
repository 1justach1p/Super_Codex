#!/usr/bin/env node
// Fallback "desktop window" for machines without Electron: the app in an Edge / Chrome
// app-mode window. The browser gets its own profile directory so that the MacType-related
// switches apply even when the user's normal browser is already running.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { ensureServer, dataHome, readJson, IS_WIN, which } = require('./server-control.cjs');
const flags = require('./chromium-flags.cjs');

export function findBrowser(state) {
  const override = process.env.SUPER_CODEX_BROWSER;
  if (override && fs.existsSync(override)) return override;
  const candidates = [];
  if (IS_WIN) {
    const roots = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    const at = (...rel) => roots.map((r) => path.join(r, ...rel));
    const edge = at('Microsoft', 'Edge', 'Application', 'msedge.exe');
    const chrome = [...at('Google', 'Chrome', 'Application', 'chrome.exe'), ...at('Chromium', 'Application', 'chrome.exe')];
    // Measured with MacType in tray mode: its DLL is loaded in Chrome 157's renderers but not in
    // Edge 157's, so with MacType support on, Chrome is preferred. See docs/desktop.md.
    candidates.push(...(flags.mactypeEnabled(state) ? [...chrome, ...edge] : [...edge, ...chrome]));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'microsoft-edge', 'microsoft-edge-stable']) {
      const hit = which(name);
      if (hit) candidates.push(hit);
    }
  }
  return candidates.find((c) => {
    try {
      return fs.statSync(c).isFile();
    } catch {
      return false;
    }
  });
}

function openDefaultBrowser(url) {
  try {
    const p = IS_WIN ? spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }) : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
    // A missing opener (no xdg-open) is reported as an event, not thrown: it must not end the process.
    p.on('error', (e) => console.error(`Could not open a browser (${e.message}); open ${url} yourself.`));
    p.unref();
  } catch {
    /* the URL is printed below */
  }
}

export async function runBrowserApp() {
  let server;
  try {
    server = await ensureServer();
  } catch (e) {
    console.error(String(e?.message ?? e));
    if (e?.logTail) console.error(e.logTail);
    process.exitCode = 1;
    return;
  }
  const url = `http://localhost:${server.port}/`;
  const state = readJson(path.join(dataHome(), 'desktop.json'), {});
  const browser = findBrowser(state);
  const stop = async (code = 0) => {
    await server.stop();
    process.exit(code);
  };
  process.on('SIGINT', () => void stop(0));
  process.on('SIGTERM', () => void stop(0));
  // The console window closed (Windows) or the terminal went away: without a handler this
  // process ends at once and takes the server with it before it has saved its state.
  process.on('SIGHUP', () => void stop(0));

  if (!browser) {
    console.log(`No Chromium-based browser found; opening ${url} in the default browser.`);
    openDefaultBrowser(url);
    if (!server.owned) return;
    console.log('The server keeps running in this window. Press Ctrl+C to stop it.');
    server.onExit((code) => process.exit(code ?? 0));
    return;
  }

  const profile = path.join(dataHome(), 'runtime', 'browser-profile');
  fs.mkdirSync(profile, { recursive: true });
  const b = state?.bounds;
  const size = b && Number.isFinite(b.width) && Number.isFinite(b.height) ? `${Math.round(b.width)},${Math.round(b.height)}` : '1200,780';
  const args = [`--app=${url}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', `--window-size=${size}`, ...flags.browserArgs(state)];
  const child = spawn(browser, args, { stdio: 'ignore', windowsHide: false });
  child.on('error', (e) => {
    console.error(`Could not start ${browser}: ${e.message}`);
    openDefaultBrowser(url);
  });
  // The dedicated profile makes this its own browser instance, which ends when the window closes.
  child.on('exit', () => {
    if (server.owned) void stop(0);
    else process.exit(0);
  });
  server.onExit((code) => {
    try {
      child.kill();
    } catch {
      /* already closed */
    }
    process.exit(code ?? 0);
  });
}

// Run directly (`node desktop/browser-app.mjs`). fileURLToPath decodes the URL (spaces, non-ASCII
// folder names); Windows paths compare without regard to case (the drive letter, for one).
const same = (a, b) => (IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
if (process.argv[1] && same(path.resolve(process.argv[1]), path.resolve(fileURLToPath(import.meta.url)))) {
  await runBrowserApp();
}
