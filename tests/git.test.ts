import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { commit, discard, git, stage, status } from '../server/git.ts';

function repo(t: TestContext) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-git-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const root = path.join(tmp, 'repo');
  fs.mkdirSync(root);
  const g = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (file: string, value: string) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), value);
  };
  g('init', '-q');
  g('config', 'user.name', 'Test');
  g('config', 'user.email', 'test@example.test');
  g('config', 'core.autocrlf', 'false');
  write('old.txt', 'original');
  write('dir/one', 'one');
  write('dir/two', 'two');
  g('add', '-A');
  g('commit', '-qm', 'base');
  return { tmp, root, write, g };
}

test('a commit needs an explicit file list, not a directory, even a deleted one', async (t) => {
  const { root, write, g } = repo(t);
  write('dir/extra', 'not selected');
  g('add', 'dir/extra');
  const before = g('rev-parse', 'HEAD');
  for (const files of [undefined, [], [''], ['.'], ['../dir'], ['dir'], ['dir/one\0dir/two']]) {
    await assert.rejects(commit(root, 'bad selection', { files }), { status: 400 });
  }
  g('rm', '-q', '-rf', 'dir');
  await assert.rejects(commit(root, 'missing directory', { files: ['dir'] }), { status: 409 });
  assert.equal(g('rev-parse', 'HEAD'), before);
  assert.deepEqual(g('diff', '--cached', '--name-only').trim().split('\n'), ['dir/one', 'dir/two']);
});

test('select all commits exactly the listed files, including literal names, a rename and a deletion', async (t) => {
  const { root, write, g } = repo(t);
  g('mv', 'old.txt', 'new name.txt');
  write('[ab].txt', 'selected');
  fs.unlinkSync(path.join(root, 'dir/one'));
  const files = (await status(root)).files.flatMap((f) => f.renamedFrom ? [f.path, f.renamedFrom] : [f.path]);
  write('a.txt', 'not selected');
  write('late.txt', 'staged later');
  g('add', 'late.txt');
  write('late.txt', 'not staged');
  await commit(root, 'selected only', { files });
  assert.deepEqual(g('ls-tree', '-r', '--name-only', 'HEAD').trim().split('\n'), ['[ab].txt', 'dir/two', 'new name.txt']);
  assert.equal(g('show', ':[ab].txt'), 'selected');
  assert.equal(g('show', ':late.txt'), 'staged later');
  assert.equal(g('status', '--porcelain'), 'AM late.txt\n?? a.txt\n');
});

test('stage and discard act on literal names and refuse stale or ambiguous deletes', async (t) => {
  const { root, write, g } = repo(t);
  write('[ab].txt', 'selected');
  write('a.txt', 'not selected');
  await stage(root, '[ab].txt', true);
  assert.equal(g('diff', '--cached', '--name-only'), '[ab].txt\n');
  await assert.rejects(discard(root, '[ab].txt', ' M'), { code: 'CONFLICT' });
  assert.equal(g('show', ':[ab].txt'), 'selected');
  await discard(root, '[ab].txt', 'A ');
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'not selected');
  g('mv', 'old.txt', 'new.txt');
  write('old.txt', 'created after the rename');
  await assert.rejects(discard(root, 'new.txt', 'R '), { code: 'CONFLICT' });
  assert.equal(fs.readFileSync(path.join(root, 'old.txt'), 'utf8'), 'created after the rename');
  assert.equal(fs.readFileSync(path.join(root, 'new.txt'), 'utf8'), 'original');
});

test('a staged deletion cannot commit or overwrite a recreated ignored file', async (t) => {
  const { root, write, g } = repo(t);
  g('rm', '-q', 'old.txt');
  write('.gitignore', 'old.txt\n');
  write('old.txt', 'not shown in the dialog');
  await assert.rejects(commit(root, 'deletion', { files: ['old.txt'] }), { code: 'CONFLICT' });
  await assert.rejects(discard(root, 'old.txt', 'D '), { code: 'CONFLICT' });
  assert.equal(fs.readFileSync(path.join(root, 'old.txt'), 'utf8'), 'not shown in the dialog');
  assert.equal(g('show', 'HEAD:old.txt'), 'original');
  assert.equal(g('diff', '--cached', '--name-status'), 'D\told.txt\n');
});

test('Git distinguishes a missing cwd from a missing executable and reports physical workspace prefixes', async (t) => {
  const { root, tmp, g } = repo(t);
  assert.equal((await git(path.join(tmp, 'gone'), ['version'])).code, 126);
  assert.notEqual((await git(root, ['ls-files'], { maxBytes: 1 })).code, 0);
  const alias = path.join(tmp, 'alias');
  fs.symlinkSync(path.join(root, 'dir'), alias, 'junction');
  assert.equal((await status(alias)).workspacePrefix, 'dir');
  assert.equal(g('status', '--porcelain'), '');
});
