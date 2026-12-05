#!/usr/bin/env node
// Builds the web UI into web/dist and records what it was built from (web/dist/.build.json),
// so the launchers can tell when the bundle no longer matches the sources and build it again
// (see bin/web-entry.cjs).
//
//   node scripts/build-web.mjs [--quiet]

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const { webSourceHash, webStampPath } = createRequire(import.meta.url)('../bin/web-entry.cjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quiet = process.argv.includes('--quiet');
// Taken before building: a file edited while the build runs must make the bundle count as stale.
const sources = webSourceHash(ROOT);

await build({ configFile: path.join(ROOT, 'web', 'vite.config.ts'), logLevel: quiet ? 'error' : 'info' });
fs.writeFileSync(webStampPath(ROOT), `${JSON.stringify({ sources, builtAt: new Date().toISOString() })}\n`);
