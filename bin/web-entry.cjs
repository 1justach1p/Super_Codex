'use strict';

// Is the web UI bundle (web/dist) up to date?
//
// The server only serves web/dist; nothing rebuilt it when the UI's sources changed, so an edit
// to the web app did nothing until someone ran `npm run build:web`. Like the server's build
// (bin/server-entry.cjs), the bundle now records what it was built from
// (web/dist/.build.json, written by scripts/build-web.mjs) and the launchers build it again
// when the sources differ. A failed or impossible build never stops the app: the bundle that is
// there is served.
//
// Shared by bin/super-codex.mjs, the desktop shell and scripts/build-web.mjs.

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Folders the bundle is made from (web/dist and anything installed are left out). */
const SOURCE_DIRS = ['web', 'shared'];
const SKIP = new Set(['dist', 'node_modules']);
const SOURCE_FILES = ['package.json', 'package-lock.json', path.join('node_modules', '.package-lock.json'), path.join('scripts', 'build-web.mjs')];
const BUILD_TIMEOUT_MS = 180_000;

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (SKIP.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile()) out.push(full);
  }
}

/** A fingerprint of everything the bundle is made from (contents, not dates). */
function webSourceHash(root) {
  const files = [];
  for (const d of SOURCE_DIRS) walk(path.join(root, d), files);
  for (const f of SOURCE_FILES) files.push(path.join(root, f));
  files.sort();
  const h = crypto.createHash('sha1');
  for (const f of files) {
    let data;
    try {
      data = fs.readFileSync(f);
    } catch {
      continue;
    }
    h.update(path.relative(root, f).replace(/\\/g, '/'));
    h.update('\0');
    h.update(data);
    h.update('\0');
  }
  return h.digest('hex');
}

function webStampPath(root) {
  return path.join(root, 'web', 'dist', '.build.json');
}

/** 'fresh', 'stale' (built from other sources, or by hand without a record) or 'missing'. */
function webState(root) {
  if (!fs.existsSync(path.join(root, 'web', 'dist', 'index.html'))) return 'missing';
  let stamp;
  try {
    stamp = JSON.parse(fs.readFileSync(webStampPath(root), 'utf8'));
  } catch {
    return 'stale';
  }
  return stamp && stamp.sources === webSourceHash(root) ? 'fresh' : 'stale';
}

/** Can the bundle be built here? (Vite comes with the development packages.) */
function canBuildWeb(root) {
  return fs.existsSync(path.join(root, 'scripts', 'build-web.mjs')) && fs.existsSync(path.join(root, 'web', 'src')) && fs.existsSync(path.join(root, 'node_modules', 'vite', 'package.json'));
}

/** What to do: nothing (`result`), or the build to run. */
function webPlan(root, opts) {
  if (String(process.env.SUPER_CODEX_WEB || '').toLowerCase() === 'as-is') return { result: { built: false, note: 'web bundle used as it is (SUPER_CODEX_WEB)' } };
  const state = webState(root);
  if (state === 'fresh') return { result: { built: false } };
  if (opts.rebuild === false || !canBuildWeb(root)) return { result: { built: false, note: state === 'missing' ? 'the web UI is not built and cannot be built here' : undefined } };
  const env = { ...process.env, ...(opts.env || {}) };
  return { build: { file: opts.node || process.execPath, args: [path.join(root, 'scripts', 'build-web.mjs'), '--quiet'], options: { cwd: root, env, windowsHide: true } } };
}

function afterBuild(root, failure) {
  if (webState(root) === 'fresh') return { built: true };
  const why = String(failure || '').trim().split('\n').pop();
  return { built: false, note: `the web UI could not be rebuilt (${why}); serving the bundle that is there` };
}

/** Rebuild web/dist when it is stale, blocking (the command-line launcher). */
function ensureWeb(root, opts = {}) {
  const p = webPlan(root, opts);
  if (p.result) return p.result;
  const r = spawnSync(p.build.file, p.build.args, { ...p.build.options, encoding: 'utf8', timeout: BUILD_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'pipe'] });
  return afterBuild(root, (r.error && r.error.message) || r.stderr || `exit code ${r.status}`);
}

/** ensureWeb without blocking the calling thread (the desktop shell draws its window meanwhile). */
function ensureWebAsync(root, opts = {}) {
  let p;
  try {
    p = webPlan(root, opts);
  } catch (e) {
    return Promise.resolve({ built: false, note: e.message });
  }
  if (p.result) return Promise.resolve(p.result);
  return new Promise((resolve) => {
    let stderr = '';
    let failure;
    let child;
    try {
      child = spawn(p.build.file, p.build.args, { ...p.build.options, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      resolve(afterBuild(root, e.message));
      return;
    }
    const timer = setTimeout(() => {
      failure = `timed out after ${BUILD_TIMEOUT_MS / 1000} s`;
      child.kill();
    }, BUILD_TIMEOUT_MS);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr = (stderr + d).slice(-8000);
    });
    child.on('error', (e) => {
      failure = failure || e.message;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(afterBuild(root, failure || stderr || `exit code ${code}`));
    });
  });
}

module.exports = { webSourceHash, webStampPath, webState, canBuildWeb, ensureWeb, ensureWebAsync };
