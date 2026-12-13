'use strict';

// Capture the desktop app from its own WPF visual tree, without a browser or screen grab.
// node scripts/capture.cjs --out=screen.png --width=2400 --height=1560 [--data-dir=...]
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ensureDesktop } = require('../bin/desktop-entry.cjs');
const { serverHome, runningServer } = require('../desktop/server-control.cjs');

async function capture() {
  if (process.platform === 'win32' && !process.env.SC_TEST_DESKTOP) {
    const run = spawnSync(process.execPath, [path.join(__dirname, 'isolated-desktop.mjs'), __filename, ...process.argv.slice(2)], { windowsHide: true, stdio: 'inherit' });
    if (run.error || run.status !== 0) throw run.error || new Error('The isolated capture failed.');
    return;
  }
  const exe = ensureDesktop();
  const arg = (name, fallback) => process.argv.find((a) => a.startsWith('--' + name + '='))?.slice(name.length + 3) ?? fallback;
  const out = path.resolve(arg('out', 'screen.png'));
  const selected = arg('data-dir');
  const url = arg('url');
  const isolated = !selected && !url;
  const home = isolated ? fs.mkdtempSync(path.join(os.tmpdir(), 'sc-window-')) : serverHome(selected ? ['--data-dir', selected] : []);
  if (url) {
    const source = new URL(url);
    const active = await runningServer(home);
    if (!active || !['localhost', '127.0.0.1', '[::1]'].includes(source.hostname) ||
        source.port !== new URL(active.url).port || source.protocol !== new URL(active.url).protocol || source.pathname !== '/') {
      throw new Error('Capture accepts only the running app for --data-dir. Arbitrary URLs are not loaded.');
    }
  }
  const args = ['--data-dir', home, ...(isolated ? ['--no-lan', '--port', '0'] : [])];
  const env = { ...process.env, SC_WINDOW_CAPTURE: out, SC_WINDOW_VIEW: arg('view', ''), SC_WINDOW_SCALE: arg('scale', '1'), SC_WINDOW_WIDTH: arg('width', '1340'), SC_WINDOW_HEIGHT: arg('height', '850'), SC_WINDOW_DELAY: arg('wait', '750') };
  try {
    const started = Date.now();
    await new Promise((resolve, reject) => {
      const child = spawn(exe, args, { env, windowsHide: true, stdio: 'inherit' });
      child.once('error', reject);
      child.once('exit', (code) => code === 0 && fs.existsSync(out) && fs.statSync(out).mtimeMs >= started - 1
        ? resolve() : reject(new Error(`Native capture failed (${code}). Close other app windows for this data directory first.`)));
    });
    console.log(out);
  } finally {
    // Only clean up the freshly-created, isolated capture directory, not a supplied data directory.
    if (isolated && path.dirname(home) === path.resolve(os.tmpdir()) && path.basename(home).startsWith('sc-window-')) {
      await fs.promises.rm(home, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
    }
  }
}

capture().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
