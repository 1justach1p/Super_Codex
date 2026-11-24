import fs from 'node:fs';
import { after, before } from 'node:test';
import { findRipgrep } from '../server/engines/native/tools/shell.ts';
import { registerSearchTests } from './fixtures/unit-search-cases.ts';

// Force the portable (non-ripgrep) code paths of glob/grep: make ripgrep undiscoverable *before* the
// first lookup (the result is cached for the process), then restore the environment.
const realReaddir = fs.readdirSync;
const realPath = process.env.PATH;
const realPathCase = process.env.Path;
before(() => {
  process.env.PATH = '';
  if (realPathCase !== undefined) process.env.Path = '';
  (fs as { readdirSync: unknown }).readdirSync = ((p: fs.PathLike, ...rest: unknown[]) => {
    if (/@openai|\.codex/.test(String(p))) throw new Error('hidden for test');
    return (realReaddir as (...a: unknown[]) => unknown)(p, ...rest);
  }) as typeof fs.readdirSync;
  const rg = findRipgrep();
  fs.readdirSync = realReaddir;
  process.env.PATH = realPath;
  if (realPathCase !== undefined) process.env.Path = realPathCase;
  if (rg !== null) throw new Error(`expected the ripgrep lookup to fail, got ${rg}`);
});
after(() => {
  fs.readdirSync = realReaddir;
});

registerSearchTests('[fallback] ');
