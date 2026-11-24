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

/** Never built in: optional packages that hold other vendors' programs, found at run time. */
const OPTIONAL = ['@anthropic-ai/claude-agent-sdk', '@openai/codex'];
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
  input: { main: path.join(ROOT, 'server', 'main.ts') },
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
fs.rmSync(staging, { recursive: true, force: true });
const { output } = await bundle.write({
  dir: staging,
  format: 'esm',
  entryFileNames: '[name].mjs',
  chunkFileNames: '[name]-[hash].mjs',
  // Readable stack traces matter more here than a few kilobytes.
  minify: false,
  sourcemap: false,
});
await bundle.close();

// What the build was made from, so a launcher can tell a stale build without reading it.
const stamp = { builtAt: new Date().toISOString(), version: pkg.version, deps: withDeps, sources, files: output.map((o) => o.fileName) };
fs.writeFileSync(path.join(staging, 'build.json'), `${JSON.stringify(stamp)}\n`);

// Swap. A running server has its files open (and loads more of them later, when a client is
// switched on), so the old build is moved aside rather than deleted under it.
const old = `${outdir}.old-${process.pid}`;
let hadOld = false;
try {
  fs.renameSync(outdir, old);
  hadOld = true;
} catch (e) {
  if (e.code !== 'ENOENT') {
    // In use and locked (Windows): replace the files in place instead.
    fs.cpSync(staging, outdir, { recursive: true, force: true });
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
if (fs.existsSync(staging)) fs.renameSync(staging, outdir);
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
