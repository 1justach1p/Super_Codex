import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ToolError, glob, grep } from '../../server/engines/native/tools/core.ts';
import type { ToolEnv } from '../../server/engines/native/tools/core.ts';
import { DEFAULT_SETTINGS } from '../../server/store.ts';
import { toPosix } from '../../server/util.ts';

/** glob / grep behaviour that must hold with ripgrep and with the portable fallback alike. */
export function registerSearchTests(label: string): void {
  let tmp: string;
  let env: ToolEnv;
  let seq = 0;
  const name = (n: string) => `${label}${n}`;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-search-'));
    env = { cwd: tmp, threadId: 'th_test', settings: structuredClone(DEFAULT_SETTINGS), model: { id: 'x', vision: true }, signal: new AbortController().signal };
  });
  after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  function fresh(): { dir: string; env: ToolEnv } {
    const dir = path.join(tmp, `t${++seq}`);
    fs.mkdirSync(dir, { recursive: true });
    return { dir, env: { ...env, cwd: dir } };
  }
  const rejectsTool = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e) => e instanceof ToolError && re.test(e.message));
  /** Result paths relative to a root, posix style, sorted, without node_modules (ignored by the fallback only). */
  const relSet = (root: string, out: string) =>
    out
      .split(/\r?\n/)
      .filter((l) => l && !l.startsWith('…'))
      .map((l) => toPosix(path.relative(root, l)))
      .filter((p) => !p.startsWith('node_modules/'))
      .sort();

function makeTree(dir: string): void {
  const w = (p: string, c = 'x\n') => {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true });
    fs.writeFileSync(path.join(dir, p), c);
  };
  w('src/a.ts', 'export const alpha = 1;\nconst Beta = 2;\n');
  w('src/deep/b.ts', 'export const beta = 2;\n');
  w('src/c.js', 'alpha();\n');
  w('README.md', 'Alpha readme\n');
  w('node_modules/pkg/index.ts', 'export const alpha = 0;\n');
  w('.git/config', 'alpha\n');
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 97, 108, 112, 104, 97]));
}

test(name('glob: finds files by pattern, ignoring .git (and node_modules on the fallback)'), async () => {
  const { dir, env: e } = fresh();
  makeTree(dir);
  const ts = relSet(dir, (await glob(e, { pattern: '**/*.ts' })).output).filter((p) => !p.startsWith('node_modules/'));
  assert.deepEqual(ts, ['src/a.ts', 'src/deep/b.ts']);
  const bare = relSet(dir, (await glob(e, { pattern: '*.js' })).output);
  assert.deepEqual(bare, ['src/c.js']);
  const braces = relSet(dir, (await glob(e, { pattern: 'src/**/*.{ts,js}' })).output);
  assert.deepEqual(braces, ['src/a.ts', 'src/c.js', 'src/deep/b.ts']);
  assert.equal((await glob(e, { pattern: '**/*.nothing' })).output, 'No files found.');
  const sub = relSet(path.join(dir, 'src'), (await glob(e, { pattern: '*.ts', path: 'src' })).output);
  assert.ok(sub.includes('a.ts') && sub.includes('deep/b.ts'));
});

test(name('glob: absolute patterns carry their own root; bad input is rejected'), async () => {
  const { dir, env: e } = fresh();
  makeTree(dir);
  const abs = path.join(dir, 'src', '*.ts');
  const out = relSet(dir, (await glob({ ...e, cwd: tmp }, { pattern: abs })).output);
  // A slash-free pattern matches at any depth below the extracted root (same as the relative form).
  assert.deepEqual(out, ['src/a.ts', 'src/deep/b.ts']);
  await rejectsTool(glob(e, { pattern: '' }), /`pattern` is required/);
  await rejectsTool(glob(e, { pattern: '*.ts', path: 'missing-dir' }), /Directory not found/);
});

// ───────────── grep ─────────────

test(name('grep: files / content / count modes'), async () => {
  const { dir, env: e } = fresh();
  makeTree(dir);
  const files = relSet(dir, (await grep(e, { pattern: 'alpha', mode: 'files' })).output).filter((p) => !p.startsWith('node_modules/'));
  assert.deepEqual(files, ['src/a.ts', 'src/c.js']);

  const content = (await grep(e, { pattern: 'beta', mode: 'content', path: 'src' })).output;
  assert.ok(content.includes('export const beta = 2;'));
  assert.match(content, /:1:export const beta/);

  const count = (await grep(e, { pattern: 'const', mode: 'count', path: 'src' })).output.split('\n').filter(Boolean);
  const byFile = Object.fromEntries(count.map((l) => [path.basename(l.slice(0, l.lastIndexOf(':'))), Number(l.slice(l.lastIndexOf(':') + 1))]));
  assert.deepEqual(byFile, { 'a.ts': 2, 'b.ts': 1 });
});

test(name('grep: ignoreCase, fixed strings, glob filter and no-match message'), async () => {
  const { dir, env: e } = fresh();
  makeTree(dir);
  assert.deepEqual(relSet(dir, (await grep(e, { pattern: 'beta', mode: 'files', path: 'src' })).output), ['src/deep/b.ts']);
  assert.deepEqual(relSet(dir, (await grep(e, { pattern: 'beta', mode: 'files', path: 'src', ignoreCase: true })).output), ['src/a.ts', 'src/deep/b.ts']);
  assert.deepEqual(relSet(dir, (await grep(e, { pattern: 'alpha();', fixed: true, mode: 'files' })).output), ['src/c.js']);
  assert.deepEqual(relSet(dir, (await grep(e, { pattern: 'alpha', mode: 'files', glob: '*.js' })).output), ['src/c.js']);
  assert.equal((await grep(e, { pattern: 'zzz-not-there' })).output, 'No matches found.');
});

test(name('grep: binary files are not reported; a single file path can be searched'), async () => {
  const { dir, env: e } = fresh();
  makeTree(dir);
  assert.ok(!relSet(dir, (await grep(e, { pattern: 'alpha', mode: 'files' })).output).includes('bin.dat'));
  const one = (await grep(e, { pattern: 'alpha', mode: 'content', path: 'src/c.js' })).output;
  assert.ok(one.includes('alpha();'));
});

test(name('grep: head limit truncates and says so; invalid input is rejected'), async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'many.txt'), Array.from({ length: 20 }, (_, i) => `hit ${i}`).join('\n') + '\n');
  const out = (await grep(e, { pattern: 'hit', mode: 'content', headLimit: 5 })).output.split('\n');
  assert.equal(out.length, 6);
  assert.match(out[5], /… 15 more lines|more matches/);
  await rejectsTool(grep(e, { pattern: '' }), /`pattern` is required/);
  await rejectsTool(grep(e, { pattern: 'a', path: 'nonexistent' }), /Path not found/);
  await rejects(grep(e, { pattern: '(unclosed', mode: 'files' }));
});

async function rejects(p: Promise<unknown>) {
  await assert.rejects(p, ToolError);
}

}
