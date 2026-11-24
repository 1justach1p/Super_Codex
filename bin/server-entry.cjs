'use strict';

// Which file starts the server.
//
// The server is written in TypeScript and Node can run it as it is (`node server/main.ts`).
// That is convenient, but turning a couple of hundred files into JavaScript at every start
// costs time and memory the process then keeps. So there is also a built form,
// `server-dist/main.mjs` (scripts/build-server.mjs). The launchers use it when it matches the
// sources, rebuild it when it does not (that takes a fraction of a second), and fall back to
// the sources whenever building is not possible — editing a file and starting the app always
// runs what is in the file.
//
// Shared by bin/super-codex.mjs, the desktop shell and the build script.

const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE_DIRS = ['server', 'shared'];
/**
 * Besides the sources: what decides which packages (and which versions) are built in. The
 * lockfile says what should be installed; npm's own record of what *is* installed
 * (node_modules/.package-lock.json) changes with every install, so a build made before
 * `npm install` caught up with a new lockfile does not count as fresh afterwards.
 */
const SOURCE_FILES = ['package.json', 'package-lock.json', path.join('node_modules', '.package-lock.json'), path.join('scripts', 'build-server.mjs')];

function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile() && /\.(ts|mts|cts|json)$/.test(e.name)) out.push(full);
  }
}

/** A fingerprint of everything the build is made from (contents, not dates: copies and checkouts keep working). */
function sourceHash(root) {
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

function builtPaths(root) {
  const dir = path.join(root, 'server-dist');
  return { dir, main: path.join(dir, 'main.mjs'), stamp: path.join(dir, 'build.json') };
}

function readStamp(root) {
  try {
    return JSON.parse(fs.readFileSync(builtPaths(root).stamp, 'utf8'));
  } catch {
    return undefined;
  }
}

/** Is there a build, and was it made from the sources as they are now? */
function buildState(root) {
  const { main } = builtPaths(root);
  if (!fs.existsSync(main)) return 'missing';
  const stamp = readStamp(root);
  if (!stamp || typeof stamp.sources !== 'string') return 'stale';
  return stamp.sources === sourceHash(root) ? 'fresh' : 'stale';
}

/** Can a build be made here? (The bundler comes with the development packages.) */
function canBuild(root) {
  return fs.existsSync(path.join(root, 'scripts', 'build-server.mjs')) && fs.existsSync(path.join(root, 'node_modules', 'rolldown', 'package.json'));
}

/**
 * The file to start, building first when that is needed and possible.
 *
 *   node     the Node binary to build with (default: this process)
 *   env      extra environment for it (Electron needs ELECTRON_RUN_AS_NODE to act as Node)
 *   rebuild  false = never build here, just say what is there
 *
 * Returns { file, built, note? } — `built` tells whether `file` is plain JavaScript.
 * SUPER_CODEX_SERVER=sources forces the TypeScript sources, =built the build as it is.
 */
function serverEntry(root, opts = {}) {
  const p = entryPlan(root, opts);
  if (p.entry) return p.entry;
  const r = spawnSync(p.build.file, p.build.args, { ...p.build.options, encoding: 'utf8', timeout: BUILD_TIMEOUT_MS, stdio: ['ignore', 'ignore', 'pipe'] });
  return entryAfterBuild(root, (r.error && r.error.message) || r.stderr || `exit code ${r.status}`);
}

/**
 * serverEntry without blocking the calling thread while the build runs (the desktop shell's
 * main process draws the window: it must not freeze for the length of a build).
 */
function serverEntryAsync(root, opts = {}) {
  let p;
  try {
    p = entryPlan(root, opts);
  } catch (e) {
    return Promise.reject(e);
  }
  if (p.entry) return Promise.resolve(p.entry);
  return new Promise((resolve) => {
    let stderr = '';
    let failure;
    let child;
    try {
      child = spawn(p.build.file, p.build.args, { ...p.build.options, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (e) {
      resolve(entryAfterBuild(root, e.message));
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
      resolve(entryAfterBuild(root, failure || stderr || `exit code ${code}`));
    });
  });
}

const BUILD_TIMEOUT_MS = 120_000;

/** What serverEntry settles without building (`entry`), or the build to run first (`build`). */
function entryPlan(root, opts) {
  const sources = path.join(root, 'server', 'main.ts');
  const { main } = builtPaths(root);
  const hasSources = fs.existsSync(sources);
  const force = String(process.env.SUPER_CODEX_SERVER || '').toLowerCase();
  if (force === 'sources' && hasSources) return { entry: { file: sources, built: false, note: 'sources forced by SUPER_CODEX_SERVER' } };
  if (force === 'built' && fs.existsSync(main)) return { entry: { file: main, built: true, note: 'build forced by SUPER_CODEX_SERVER' } };

  // Without the sources there is nothing to compare with: the build is what there is.
  if (!hasSources) {
    if (fs.existsSync(main)) return { entry: { file: main, built: true } };
    throw new Error(`The Super Codex server was not found in ${root}.`);
  }
  if (buildState(root) === 'fresh') return { entry: { file: main, built: true } };
  if (opts.rebuild === false || !canBuild(root)) return { entry: { file: sources, built: false } };
  const env = { ...process.env, ...(opts.env || {}) };
  return { build: { file: opts.node || process.execPath, args: [path.join(root, 'scripts', 'build-server.mjs'), '--quiet'], options: { cwd: root, env, windowsHide: true } } };
}

function entryAfterBuild(root, failure) {
  // Looked at again whatever the outcome: two starts at the same moment both try to build,
  // and the one that loses the race still finds the other's build in place.
  if (buildState(root) === 'fresh') return { file: builtPaths(root).main, built: true };
  const why = String(failure).trim().split('\n').pop();
  return { file: path.join(root, 'server', 'main.ts'), built: false, note: `the server could not be built (${why}); running the sources` };
}

module.exports = { serverEntry, serverEntryAsync, buildState, sourceHash, builtPaths, canBuild };
