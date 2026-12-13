#!/usr/bin/env node
// Builds the server into plain JavaScript: server-dist/main.mjs plus one file per part that is
// only loaded when it is needed (the bridges to other vendors' clients, for instance).
//
//   node scripts/build-server.mjs [--outdir <dir>] [--no-deps] [--quiet]
//
// Why: `node server/main.ts` works without any build, but turning ~200 TypeScript files into
// JavaScript every time the app starts costs start-up time and memory that the process then
// keeps. The launchers (bin/super-codex.mjs, the desktop app) use this build when it was made
// from the sources as they are now, make it again when it was not, and fall back to the sources
// when building is not possible — so editing a file and starting the app still just works.
//
// The npm packages the server uses are built in as well (only the parts that are used), except
// the two optional ones that carry other vendors' clients. `--no-deps` leaves every package
// outside the build.

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rolldown } from 'rolldown';

const { sourceHash } = createRequire(import.meta.url)('../bin/server-entry.cjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const outdir = path.resolve(ROOT, flag('outdir', 'server-dist'));
const withDeps = !argv.includes('--no-deps');
const quiet = argv.includes('--quiet');
// Taken before building: a file edited while the build runs must make the build count as stale.
const sources = sourceHash(ROOT);

/**
 * Never built in, found at run time: optional packages that hold other vendors' programs, and
 * sharp, which loads a native image library of its own.
 */
const OPTIONAL = ['@anthropic-ai/claude-agent-sdk', '@openai/codex', 'sharp'];
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const deps = Object.keys(pkg.dependencies ?? {});
const isExternal = (id) => {
  if (id.startsWith('node:')) return true;
  if (OPTIONAL.some((p) => id === p || id.startsWith(`${p}/`))) return true;
  if (!withDeps) return deps.some((p) => id === p || id.startsWith(`${p}/`));
  return false;
};

const t0 = Date.now();
const bundle = await rolldown({
  input: {
    main: path.join(ROOT, 'server', 'main.ts'),
    'import-worker': path.join(ROOT, 'server', 'importers', 'import-worker.ts'),
  },
  cwd: ROOT,
  platform: 'node',
  external: (id) => isExternal(id),
  // Packages written for both module systems: take the ES module build, then the Node one.
  resolve: { conditionNames: ['node', 'import', 'default'], mainFields: ['module', 'main'] },
  // A failed build must not leave half a server behind: warnings about our own code stop it.
  onwarn(warning, warn) {
    if (warning.code === 'UNRESOLVED_IMPORT') throw new Error(warning.message);
    warn(warning);
  },
});
// Written beside the old build and swapped in at the end, so a server that is starting from
// the old one right now never finds half a build.
const staging = `${outdir}.tmp-${process.pid}`;
removeLeftovers();
fs.rmSync(staging, { recursive: true, force: true });
let output;
try {
  ({ output } = await bundle.write({
    dir: staging,
    format: 'esm',
    entryFileNames: '[name].mjs',
    chunkFileNames: '[name]-[hash].mjs',
    // Readable stack traces matter more here than a few kilobytes.
    minify: false,
    sourcemap: false,
  }));
} catch (e) {
  fs.rmSync(staging, { recursive: true, force: true });
  throw e;
}
await bundle.close();

// What the build was made from, so a launcher can tell a stale build without reading it.
const stamp = { builtAt: new Date().toISOString(), version: pkg.version, deps: withDeps, sources, files: output.map((o) => o.fileName) };
fs.writeFileSync(path.join(staging, 'build.json'), `${JSON.stringify(stamp)}\n`);

// Swap. A running server has its files open (and loads more of them later, when a client is
// switched on), so the old build is moved aside rather than deleted under it.
const old = `${outdir}.old-${process.pid}`;
let hadOld = false;
try {
  renameRetrying(outdir, old);
  hadOld = true;
} catch (e) {
  // In use and locked (Windows): replace the files in place instead.
  if (e.code !== 'ENOENT') copyInPlace();
}
if (fs.existsSync(staging)) {
  try {
    renameRetrying(staging, outdir);
  } catch (e) {
    // Never leave no build at all behind: a server running from the previous one still loads
    // parts of it later. Put it back, then replace its files in place.
    if (hadOld && !fs.existsSync(outdir)) {
      try {
        renameRetrying(old, outdir);
        hadOld = false;
      } catch {
        /* it stays aside; the error below is reported */
      }
    }
    if (!fs.existsSync(outdir)) throw e;
    copyInPlace();
  }
}
if (hadOld) {
  // A server that is still running the previous build loads some of its parts later (when a
  // client is switched on, for instance): those files stay, for one generation.
  let previous = [];
  try {
    previous = JSON.parse(fs.readFileSync(path.join(old, 'build.json'), 'utf8')).files ?? [];
  } catch {
    /* an older build without a file list: nothing is carried over */
  }
  for (const f of previous) {
    const from = path.join(old, f);
    const to = path.join(outdir, f);
    if (f !== 'main.mjs' && fs.existsSync(from) && !fs.existsSync(to)) fs.copyFileSync(from, to);
  }
  fs.rmSync(old, { recursive: true, force: true });
}

/**
 * Windows refuses a rename for a moment while something (a virus scanner, the indexer) looks
 * at files that were just written: try again for a little while, as npm does.
 */
function renameRetrying(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (e) {
      if (attempt >= 30 || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

/**
 * The staged build copied over the current one. The stamp goes first and comes back last: a
 * launcher looking in the meantime (or after a copy that failed half-way) finds a stale build,
 * never new stamp beside old files.
 */
function copyInPlace() {
  fs.rmSync(path.join(outdir, 'build.json'), { force: true });
  fs.cpSync(staging, outdir, { recursive: true, force: true, filter: (src) => path.resolve(src) !== path.resolve(staging, 'build.json') });
  fs.copyFileSync(path.join(staging, 'build.json'), path.join(outdir, 'build.json'));
  fs.rmSync(staging, { recursive: true, force: true });
}

/** Staging and set-aside folders of earlier builds that were stopped or failed half-way. */
function removeLeftovers() {
  const parent = path.dirname(outdir);
  const base = path.basename(outdir).replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
  const re = new RegExp(`^${base}\\.(?:tmp|old)-(\\d+)$`);
  let names = [];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const name of names) {
    const pid = Number(re.exec(name)?.[1]);
    if (!pid || pid === process.pid || alive(pid)) continue;
    try {
      fs.rmSync(path.join(parent, name), { recursive: true, force: true });
    } catch {
      /* still locked: the next build tries again */
    }
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

if (!quiet) {
  const kb = (n) => `${(n / 1024).toFixed(0).padStart(6)} kB`;
  let total = 0;
  for (const o of output) {
    const size = Buffer.byteLength(o.type === 'chunk' ? o.code : o.source);
    total += size;
    console.log(`  ${kb(size)}  ${path.relative(ROOT, path.join(outdir, o.fileName)).replace(/\\/g, '/')}`);
  }
  console.log(`server built in ${Date.now() - t0} ms (${output.length} files, ${kb(total).trim()})`);
}
