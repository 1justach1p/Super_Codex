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

const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE_DIRS = ['server', 'shared'];
/** Besides the sources: what decides which packages (and which versions) are built in. */
const SOURCE_FILES = ['package.json', 'package-lock.json', path.join('scripts', 'build-server.mjs')];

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
  const sources = path.join(root, 'server', 'main.ts');
  const { main } = builtPaths(root);
  const hasSources = fs.existsSync(sources);
  const force = String(process.env.SUPER_CODEX_SERVER || '').toLowerCase();
  if (force === 'sources' && hasSources) return { file: sources, built: false, note: 'sources forced by SUPER_CODEX_SERVER' };
  if (force === 'built' && fs.existsSync(main)) return { file: main, built: true, note: 'build forced by SUPER_CODEX_SERVER' };

  // Without the sources there is nothing to compare with: the build is what there is.
  if (!hasSources) {
    if (fs.existsSync(main)) return { file: main, built: true };
    throw new Error(`The Super Codex server was not found in ${root}.`);
  }
  let state = buildState(root);
  let note;
  if (state !== 'fresh' && opts.rebuild !== false && canBuild(root)) {
    const env = { ...process.env, ...(opts.env || {}) };
    const r = spawnSync(opts.node || process.execPath, [path.join(root, 'scripts', 'build-server.mjs'), '--quiet'], { cwd: root, env, windowsHide: true, encoding: 'utf8', timeout: 120_000, stdio: ['ignore', 'ignore', 'pipe'] });
    // Looked at again whatever the outcome: two starts at the same moment both try to build,
    // and the one that loses the race still finds the other's build in place.
    state = buildState(root);
    if (state !== 'fresh') note = `the server could not be built (${String((r.error && r.error.message) || r.stderr || `exit code ${r.status}`).trim().split('\n').pop()}); running the sources`;
  }
  if (state === 'fresh') return { file: main, built: true, note };
  return { file: sources, built: false, note };
}

module.exports = { serverEntry, buildState, sourceHash, builtPaths, canBuild };
