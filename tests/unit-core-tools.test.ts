import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import {
  ToolError,
  applyPatch,
  editFile,
  globToRegExp,
  listDir,
  makeDiff,
  readFile,
  resolvePath,
  todoWrite,
  writeFile,
} from '../server/engines/native/tools/core.ts';
import type { ToolEnv } from '../server/engines/native/tools/core.ts';
import { dataDir, setDataHome } from '../server/paths.ts';
import { DEFAULT_SETTINGS } from '../server/store.ts';
import { fromShellPath, isWindows } from '../server/util.ts';
import { registerSearchTests } from './fixtures/unit-search-cases.ts';

let tmp: string;
let ctl: AbortController;
let env: ToolEnv;
let seq = 0;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-core-'));
  setDataHome(path.join(tmp, 'home'));
  ctl = new AbortController();
  env = { cwd: tmp, threadId: 'th_test', settings: structuredClone(DEFAULT_SETTINGS), model: { id: 'x', vision: true }, signal: ctl.signal };
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A fresh empty sub-directory (and matching env) per test keeps tests independent. */
function fresh(): { dir: string; env: ToolEnv } {
  const dir = path.join(tmp, `t${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, env: { ...env, cwd: dir } };
}

const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
const rejectsTool = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e) => e instanceof ToolError && re.test(e.message));

// ───────────── resolvePath ─────────────

test('resolvePath: relative paths resolve against cwd, absolute ones are kept', () => {
  const { dir } = fresh();
  assert.equal(resolvePath({ cwd: dir }, 'a/b.txt'), path.join(dir, 'a', 'b.txt'));
  assert.equal(resolvePath({ cwd: dir }, './a/../b.txt'), path.join(dir, 'b.txt'));
  const abs = path.join(tmp, 'x.txt');
  assert.equal(resolvePath({ cwd: dir }, abs), abs);
});

test('resolvePath: ~ expands to the home directory', () => {
  assert.equal(resolvePath({ cwd: tmp }, '~'), os.homedir());
  assert.equal(resolvePath({ cwd: tmp }, '~/notes.txt'), path.join(os.homedir(), 'notes.txt'));
});

test('resolvePath: Git Bash style /c/Users/... paths map to drive letters on Windows', { skip: !isWindows }, () => {
  assert.equal(resolvePath({ cwd: tmp }, '/c/Users/someone/file.txt'), 'C:\\Users\\someone\\file.txt');
  assert.equal(resolvePath({ cwd: tmp }, '/d/'), 'D:\\');
});

test('resolvePath: /tmp is the temp folder Git Bash shows it as, not a new folder at the drive root', { skip: !isWindows }, () => {
  // `pwd` in Git Bash prints a workspace under %TEMP% as /tmp/…; a model hands that to the file tools.
  assert.equal(resolvePath({ cwd: tmp }, '/tmp/work/a.txt'), path.join(os.tmpdir(), 'work', 'a.txt'));
  assert.equal(resolvePath({ cwd: tmp }, '/tmp'), os.tmpdir());
  assert.equal(resolvePath({ cwd: tmp }, '/c'), 'C:\\');
});

test('fromShellPath: drive and temp spellings of POSIX shells on Windows; everything else untouched', () => {
  const win = (p: string) => fromShellPath(p, 'win32', 'C:\\Users\\me\\AppData\\Local\\Temp');
  assert.equal(win('/c/Users/me/x.txt'), 'C:\\Users\\me\\x.txt');
  assert.equal(win('/i/Super_Codex'), 'I:\\Super_Codex');
  assert.equal(win('/d'), 'D:\\');
  assert.equal(win('/cygdrive/e/data/a b.txt'), 'E:\\data\\a b.txt');
  assert.equal(win('/mnt/c/Users/me'), 'C:\\Users\\me');
  assert.equal(win('/tmp/sc/ws/hello.txt'), 'C:\\Users\\me\\AppData\\Local\\Temp\\sc\\ws\\hello.txt');
  assert.equal(win('/tmp'), 'C:\\Users\\me\\AppData\\Local\\Temp');
  // Not a shell spelling of anything: left for the normal resolution.
  assert.equal(win('/tmpfiles/x'), '/tmpfiles/x');
  assert.equal(win('/home/me/x'), '/home/me/x');
  assert.equal(win('/usr/bin/env'), '/usr/bin/env');
  assert.equal(win('//server/share/x'), '//server/share/x');
  assert.equal(win('C:\\Users\\me'), 'C:\\Users\\me');
  assert.equal(win('relative/tmp/x'), 'relative/tmp/x');
  // On other systems these are ordinary paths.
  assert.equal(fromShellPath('/tmp/x', 'linux'), '/tmp/x');
  assert.equal(fromShellPath('/c/x', 'darwin'), '/c/x');
});

test('resolvePath: rejects empty, non-string and NUL-containing input', () => {
  assert.throws(() => resolvePath({ cwd: tmp }, ''), ToolError);
  assert.throws(() => resolvePath({ cwd: tmp }, '   '), ToolError);
  assert.throws(() => resolvePath({ cwd: tmp }, undefined), ToolError);
  assert.throws(() => resolvePath({ cwd: tmp }, 'a\0b'), ToolError);
});

// ───────────── readFile ─────────────

test('readFile: numbers lines and honours offset / limit / endLine', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'f.txt'), lines(10));
  const all = (await readFile(e, { path: 'f.txt' })).output;
  assert.match(all, /^ {4}1\tline 1\n/);
  assert.match(all, /\n {3}10\tline 10\n$/);
  assert.ok(!all.includes('[Showing'));

  const part = (await readFile(e, { path: 'f.txt', offset: 3, limit: 2 })).output;
  assert.match(part, /^ {4}3\tline 3\n {4}4\tline 4\n/);
  assert.match(part, /\[Showing lines 3-4 of 10\./);
  assert.ok(!part.includes('line 5'));

  const ranged = (await readFile(e, { path: 'f.txt', offset: 2, endLine: 4 })).output;
  assert.ok(ranged.includes('line 2') && ranged.includes('line 4') && !ranged.includes('line 5'));
  assert.match(ranged, /Showing lines 2-4 of 10/);
});

test('readFile: CRLF content is split into clean lines; a BOM is dropped', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'crlf.txt'), '\uFEFFa\r\nb\r\n');
  const out = (await readFile(e, { path: 'crlf.txt' })).output;
  assert.equal(out, '    1\ta\n    2\tb\n');
});

test('readFile: empty file, offset past the end, missing file, directory and binary errors', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  assert.equal((await readFile(e, { path: 'empty.txt' })).output, '(empty file)');
  fs.writeFileSync(path.join(dir, 'f.txt'), lines(3));
  await rejectsTool(readFile(e, { path: 'f.txt', offset: 4 }), /past the end of the file \(3 lines\)/);
  assert.match((await readFile(e, { path: 'f.txt', offset: 3 })).output, /line 3/);
  await rejectsTool(readFile(e, { path: 'missing.txt' }), /File not found/);
  fs.mkdirSync(path.join(dir, 'sub'));
  await rejectsTool(readFile(e, { path: 'sub' }), /is a directory/);
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
  await rejectsTool(readFile(e, { path: 'bin.dat' }), /binary/);
});

test('readFile: images are attached when the model has vision and refused otherwise', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'p.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
  const res = await readFile(e, { path: 'p.png' });
  assert.equal(res.images?.[0].mediaType, 'image/png');
  assert.match(res.output, /p\.png/);
  await rejectsTool(readFile({ ...e, model: { id: 'blind', vision: false } }, { path: 'p.png' }), /cannot view images/);
});

test('readFile: the history keeps the image the model saw, not what the file holds later', async () => {
  const { dir, env: e } = fresh();
  const src = path.join(dir, 'render.png');
  const first = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 1]);
  fs.writeFileSync(src, first);
  const seen = (await readFile(e, { path: 'render.png' })).images![0].path;
  assert.notEqual(seen, src, 'a copy, not the file itself');
  assert.ok(seen.startsWith(dataDir('tmp', 'images')));
  // The render is saved again at the same path: what the model was shown does not change.
  fs.writeFileSync(src, Buffer.from([0x89, 0x50, 0x4e, 0x47, 2, 2, 2]));
  assert.deepEqual(fs.readFileSync(seen), first);
  const again = (await readFile(e, { path: 'render.png' })).images![0].path;
  assert.notEqual(again, seen, 'the new version is a new image');
  // The same content read again (or in parallel) is the same copy.
  const twice = await Promise.all([readFile(e, { path: 'render.png' }), readFile(e, { path: 'render.png' })]);
  assert.deepEqual(twice.map((r) => r.images![0].path), [again, again]);
  assert.deepEqual(fs.readdirSync(dataDir('tmp', 'images')).filter((n) => n.endsWith('.part')), [], 'no half-written copies left');
});

test('readFile: an image is still shown when no copy of it can be kept', async () => {
  const { dir, env: e } = fresh();
  // A data folder where the copies cannot go (`tmp` is a file).
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  fs.writeFileSync(path.join(home, 'tmp'), 'not a folder');
  fs.writeFileSync(path.join(dir, 'shot.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 3]));
  setDataHome(home);
  try {
    const res = await readFile(e, { path: 'shot.png' });
    assert.equal(res.images?.[0].path, path.join(dir, 'shot.png'));
  } finally {
    setDataHome(path.join(tmp, 'home'));
  }
});

test('readFile: very long lines are truncated', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'long.txt'), 'x'.repeat(5000) + '\n');
  const out = (await readFile(e, { path: 'long.txt' })).output;
  assert.ok(out.includes('[line truncated]'));
  assert.ok(out.length < 2200);
});

// ───────────── writeFile ─────────────

test('writeFile: creates parent directories and reports diff counts', async () => {
  const { dir, env: e } = fresh();
  const res = await writeFile(e, { path: 'a/b/c.txt', content: 'one\ntwo\n' });
  assert.equal(fs.readFileSync(path.join(dir, 'a', 'b', 'c.txt'), 'utf8'), 'one\ntwo\n');
  assert.match(res.output, /^Created a\/b\/c\.txt/);
  assert.equal(res.diffs?.[0].kind, 'add');
  assert.equal(res.diffs?.[0].added, 2);
  assert.equal(res.diffs?.[0].removed, 0);
});

test('writeFile: overwrite reports +/- counts, append concatenates', async () => {
  const { dir, env: e } = fresh();
  await writeFile(e, { path: 'f.txt', content: 'a\nb\nc\n' });
  const res = await writeFile(e, { path: 'f.txt', content: 'a\nB\nc\nd\n' });
  assert.equal(res.diffs?.[0].kind, 'update');
  assert.equal(res.diffs?.[0].added, 2);
  assert.equal(res.diffs?.[0].removed, 1);
  assert.match(res.output, /Updated f\.txt \(\+2 -1\)/);
  await writeFile(e, { path: 'f.txt', content: 'e\n', append: true });
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'a\nB\nc\nd\ne\n');
  // Appending to a file that does not exist just creates it.
  await writeFile(e, { path: 'new.txt', content: 'x', append: true });
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'x');
});

test('writeFile: non-string content is rejected', async () => {
  const { env: e } = fresh();
  await rejectsTool(writeFile(e, { path: 'f.txt', content: 5 as unknown as string }), /must be a string/);
});

// ───────────── editFile ─────────────

test('editFile: a unique match is replaced; replacement text is literal ($ patterns are not special)', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'f.txt'), 'hello world\nbye\n');
  const res = await editFile(e, { path: 'f.txt', edits: [{ old: 'world', new: "$& $1 $'" }] });
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), "hello $& $1 $'\nbye\n");
  assert.match(res.output, /^Edited f\.txt \(\+1 -1\)/);
});

test('editFile: multiple matches are an error unless `all` is set', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'f.txt'), 'x\nx\nx\n');
  await rejectsTool(editFile(e, { path: 'f.txt', edits: [{ old: 'x', new: 'y' }] }), /occurs 3 times/);
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'x\nx\nx\n');
  await editFile(e, { path: 'f.txt', edits: [{ old: 'x', new: 'y', all: true }] });
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'y\ny\ny\n');
});

test('editFile: text not found, identical strings, missing file and empty edit list', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'f.txt'), 'some content line\n');
  await rejectsTool(editFile(e, { path: 'f.txt', edits: [{ old: 'absent', new: 'y' }] }), /not found/);
  await rejectsTool(editFile(e, { path: 'f.txt', edits: [{ old: 'some content line\nand more', new: 'y' }] }), /A line of it exists/);
  await rejectsTool(editFile(e, { path: 'f.txt', edits: [{ old: 'a', new: 'a' }] }), /identical/);
  await rejectsTool(editFile(e, { path: 'nope.txt', edits: [{ old: 'a', new: 'b' }] }), /File not found/);
  await rejectsTool(editFile(e, { path: 'f.txt', edits: [] }), /No edits/);
});

test('editFile: empty old string creates a missing file or fills an empty one, but not a non-empty one', async () => {
  const { dir, env: e } = fresh();
  const res = await editFile(e, { path: 'made/new.txt', edits: [{ old: '', new: 'fresh\n' }] });
  assert.match(res.output, /Created/);
  assert.equal(fs.readFileSync(path.join(dir, 'made', 'new.txt'), 'utf8'), 'fresh\n');
  fs.writeFileSync(path.join(dir, 'empty.txt'), '');
  await editFile(e, { path: 'empty.txt', edits: [{ old: '', new: 'filled' }] });
  assert.equal(fs.readFileSync(path.join(dir, 'empty.txt'), 'utf8'), 'filled');
  await rejectsTool(editFile(e, { path: 'made/new.txt', edits: [{ old: '', new: 'z' }] }), /old string is empty/);
});

test('editFile: a CRLF file edited with LF input keeps CRLF line endings', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'crlf.txt'), 'a\r\nb\r\nc\r\n');
  await editFile(e, { path: 'crlf.txt', edits: [{ old: 'a\nb', new: 'A\nB\nB2' }] });
  assert.equal(fs.readFileSync(path.join(dir, 'crlf.txt'), 'utf8'), 'A\r\nB\r\nB2\r\nc\r\n');
});

test('editFile: edits apply sequentially and a failing one leaves the file untouched', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'f.txt'), 'one two\n');
  await editFile(e, { path: 'f.txt', edits: [{ old: 'one', new: 'uno' }, { old: 'uno two', new: 'done' }] });
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'done\n');
  await rejectsTool(editFile(e, { path: 'f.txt', edits: [{ old: 'done', new: 'x' }, { old: 'missing', new: 'y' }] }), /not found/);
  assert.equal(fs.readFileSync(path.join(dir, 'f.txt'), 'utf8'), 'done\n');
});

// ───────────── applyPatch ─────────────

test('applyPatch: add, update, move and delete end to end', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'upd.txt'), 'a\nb\nc\n');
  fs.writeFileSync(path.join(dir, 'mv.txt'), 'm1\nm2\n');
  fs.writeFileSync(path.join(dir, 'del.txt'), 'bye\n');
  const patch = [
    '*** Begin Patch',
    '*** Add File: sub/added.txt',
    '+hello',
    '*** Update File: upd.txt',
    '@@',
    ' a',
    '-b',
    '+B',
    '*** Update File: mv.txt',
    '*** Move to: moved/mv2.txt',
    '@@',
    '-m2',
    '+M2',
    '*** Delete File: del.txt',
    '*** End Patch',
  ].join('\n');
  const res = await applyPatch(e, { patch });
  assert.match(res.output, /^Success/);
  assert.equal(fs.readFileSync(path.join(dir, 'sub', 'added.txt'), 'utf8'), 'hello\n');
  assert.equal(fs.readFileSync(path.join(dir, 'upd.txt'), 'utf8'), 'a\nB\nc\n');
  assert.ok(!fs.existsSync(path.join(dir, 'mv.txt')));
  assert.equal(fs.readFileSync(path.join(dir, 'moved', 'mv2.txt'), 'utf8'), 'm1\nM2\n');
  assert.ok(!fs.existsSync(path.join(dir, 'del.txt')));
  assert.deepEqual(
    res.diffs?.map((d) => d.kind),
    ['add', 'update', 'move', 'delete'],
  );
  assert.equal(res.diffs?.[2].movedFrom, path.join(dir, 'mv.txt'));
});

test('applyPatch: is atomic - a failing hunk leaves every file untouched', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'one.txt'), 'a\nb\n');
  fs.writeFileSync(path.join(dir, 'two.txt'), 'x\ny\n');
  // The failing hunk comes before the deletion: operations apply in order, so after it the file would be gone.
  const patch = ['*** Begin Patch', '*** Add File: new.txt', '+n', '*** Update File: one.txt', '@@', '-a', '+A', '*** Update File: two.txt', '@@', '-nonexistent', '+z', '*** Delete File: two.txt', '*** End Patch'].join('\n');
  await rejectsTool(applyPatch(e, { patch }), /Could not find the following lines/);
  assert.equal(fs.readFileSync(path.join(dir, 'one.txt'), 'utf8'), 'a\nb\n');
  assert.equal(fs.readFileSync(path.join(dir, 'two.txt'), 'utf8'), 'x\ny\n');
  assert.ok(!fs.existsSync(path.join(dir, 'new.txt')));
});

test('applyPatch: a move that only changes letter case keeps the file, under its new name', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'readme.md'), 'one\ntwo\n');
  const patch = ['*** Begin Patch', '*** Update File: readme.md', '*** Move to: README.md', '@@', '-one', '+ONE', '*** End Patch'].join('\n');
  await applyPatch(e, { patch });
  // On a case-insensitive disk (Windows, macOS) both names are one file: it must not be deleted after the write.
  assert.deepEqual(fs.readdirSync(dir), ['README.md']);
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8'), 'ONE\ntwo\n');
});

test('applyPatch: errors for missing targets, malformed and empty patches', async () => {
  const { env: e } = fresh();
  await rejectsTool(applyPatch(e, { patch: '' }), /empty/);
  await rejectsTool(applyPatch(e, { patch: 'nonsense' }), /Begin Patch/);
  await rejectsTool(applyPatch(e, { patch: '*** Begin Patch\n*** Delete File: gone.txt\n*** End Patch' }), /Cannot delete gone\.txt/);
  await rejectsTool(applyPatch(e, { patch: '*** Begin Patch\n*** Update File: gone.txt\n@@\n-a\n+b\n*** End Patch' }), /Cannot update gone\.txt/);
});

test('applyPatch: preserves CRLF in updated files', async () => {
  const { dir, env: e } = fresh();
  fs.writeFileSync(path.join(dir, 'w.txt'), 'a\r\nb\r\n');
  await applyPatch(e, { patch: '*** Begin Patch\n*** Update File: w.txt\n@@\n-b\n+B\n*** End Patch' });
  assert.equal(fs.readFileSync(path.join(dir, 'w.txt'), 'utf8'), 'a\r\nB\r\n');
});

// ───────────── listDir ─────────────

test('listDir: directories first, then files, alphabetical; empty directory', async () => {
  const { dir, env: e } = fresh();
  fs.mkdirSync(path.join(dir, 'zdir'));
  fs.mkdirSync(path.join(dir, 'adir'));
  fs.writeFileSync(path.join(dir, 'b.txt'), '');
  fs.writeFileSync(path.join(dir, 'a.txt'), '');
  const out = (await listDir(e, {})).output.split('\n');
  assert.equal(out[0], dir);
  assert.deepEqual(out.slice(1), ['adir/', 'zdir/', 'a.txt', 'b.txt']);
  fs.mkdirSync(path.join(dir, 'empty'));
  assert.equal((await listDir(e, { path: 'empty' })).output.split('\n')[1], '(empty)');
  await rejectsTool(listDir(e, { path: 'nope' }), /Cannot list/);
});

test('listDir: very large directories are capped at 500 entries', async () => {
  const { dir, env: e } = fresh();
  for (let i = 0; i < 510; i++) fs.writeFileSync(path.join(dir, `f${String(i).padStart(4, '0')}`), '');
  const out = (await listDir(e, {})).output;
  assert.match(out, /… 10 more entries$/);
});

// ───────────── globToRegExp / glob ─────────────

test('globToRegExp: *, **, ?, braces and character classes', () => {
  const m = (g: string, s: string) => globToRegExp(g).test(s);
  assert.ok(m('*.ts', 'a.ts'));
  assert.ok(!m('*.ts', 'dir/a.ts'));
  assert.ok(m('**/*.ts', 'a.ts'));
  assert.ok(m('**/*.ts', 'x/y/a.ts'));
  assert.ok(!m('**/*.ts', 'x/y/a.tsx'));
  assert.ok(m('src/**', 'src/a/b.c'));
  assert.ok(m('src/**/x.js', 'src/x.js'));
  assert.ok(m('src/**/x.js', 'src/a/b/x.js'));
  assert.ok(m('a?c', 'abc'));
  assert.ok(!m('a?c', 'a/c'));
  assert.ok(m('*.{ts,tsx}', 'a.tsx'));
  assert.ok(m('*.{ts,tsx}', 'a.ts'));
  assert.ok(!m('*.{ts,tsx}', 'a.js'));
  assert.ok(m('file[0-9].txt', 'file7.txt'));
  assert.ok(!m('file[0-9].txt', 'filex.txt'));
  // Regex metacharacters in the glob are literal.
  assert.ok(m('a.b+(c).txt', 'a.b+(c).txt'));
  assert.ok(!m('a.b', 'aXb'));
  // Unbalanced bracket / brace do not throw.
  assert.ok(m('a{b', 'a{b'));
  assert.ok(m('a[b', 'a[b'));
});

registerSearchTests('[rg] ');

// ───────────── todoWrite ─────────────

test('todoWrite: counts completed items, normalises status and drops blanks', () => {
  const res = todoWrite(env, {
    todos: [
      { text: ' first ', status: 'completed' },
      { text: 'second', status: 'in_progress' },
      { text: 'third', status: 'bogus' as never },
      { text: '   ', status: 'pending' },
    ],
    explanation: 'why',
  });
  assert.equal(res.output, 'Task list updated (1/3 completed).');
  assert.deepEqual(res.todos, [
    { text: 'first', status: 'completed' },
    { text: 'second', status: 'in_progress' },
    { text: 'third', status: 'pending' },
  ]);
  assert.equal(res.explanation, 'why');
  assert.throws(() => todoWrite(env, { todos: 'x' as never }), ToolError);
});

test('diff counts include content that looks like a patch header and ignore a trailing newline', () => {
  const patch = makeDiff('example.md', '--- title\n-- text\n', '+++ title\n++ text\n', 'update');
  assert.equal(patch.added, 2);
  assert.equal(patch.removed, 2);
  assert.equal(makeDiff('large.txt', null, 'x'.repeat(4_000_001) + '\n', 'add').added, 1);
});
