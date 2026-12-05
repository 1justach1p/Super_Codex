import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodePath, fromFileUrl, isFileHref, locate, stripLine } from '../web/src/filepath.ts';

// Paths an answer or a message refers to a file by, and where a click on one leads.

test('a line or range after the path is not part of it', () => {
  assert.equal(stripLine('src/a.ts:12'), 'src/a.ts');
  assert.equal(stripLine('src/a.ts:12:3'), 'src/a.ts');
  assert.equal(stripLine('src/a.ts:12-20'), 'src/a.ts');
  assert.equal(stripLine('src/a.ts#L12'), 'src/a.ts');
  assert.equal(stripLine('src/a.ts#L12-L20'), 'src/a.ts');
  // A drive letter is not a line.
  assert.equal(stripLine('C:\\x\\a.ts'), 'C:\\x\\a.ts');
  assert.equal(stripLine('C:/x/a.ts:7'), 'C:/x/a.ts');
});

test('percent-escapes in a link are undone, broken ones left alone', () => {
  assert.equal(decodePath('docs/%E7%83%AD%E5%8A%9B%E5%9B%BE.md'), 'docs/热力图.md');
  assert.equal(decodePath('I:%5Cx%5Ca.md'), 'I:\\x\\a.md');
  assert.equal(decodePath('100%.md'), '100%.md');
});

test('file URLs become paths', () => {
  assert.equal(fromFileUrl('file:///C:/x/a.md'), 'C:/x/a.md');
  assert.equal(fromFileUrl('file:///home/me/a.md'), '/home/me/a.md');
  assert.equal(fromFileUrl('src/a.md'), 'src/a.md');
});

test('a file and its line is a file; another app\'s scheme is not', () => {
  assert.equal(isFileHref('src/a.ts'), true);
  assert.equal(isFileHref('a.ts:12'), true);
  assert.equal(isFileHref('C:\\x\\a.ts'), true);
  assert.equal(isFileHref('I:/x/a.ts:3'), true);
  assert.equal(isFileHref('file:///home/a.md'), true);
  assert.equal(isFileHref('vscode://file/x'), false);
  assert.equal(isFileHref('thread:th_1'), false);
});

test('a relative path is in the workspace; an absolute one is when it lies under it', () => {
  const win = 'I:\\Super_Codex';
  assert.deepEqual(locate('web/src/a.ts', win), { abs: 'I:\\Super_Codex\\web\\src\\a.ts', rel: 'web/src/a.ts' });
  assert.deepEqual(locate('./a.ts', win), { abs: 'I:\\Super_Codex\\a.ts', rel: 'a.ts' });
  assert.deepEqual(locate('i:/super_codex/web/a.ts', win), { abs: 'i:/super_codex/web/a.ts', rel: 'web/a.ts' });
  assert.deepEqual(locate('I:\\Super_Codex\\web\\a.ts', win), { abs: 'I:\\Super_Codex\\web\\a.ts', rel: 'web/a.ts' });
  // Beside the workspace, not in it.
  assert.equal(locate('I:\\Super_Codex2\\a.ts', win).rel, null);
  assert.equal(locate('../other/a.ts', win).rel, null);
  assert.equal(locate('C:\\Users\\me\\a.md', win).rel, null);
  // POSIX hosts are case-sensitive.
  assert.deepEqual(locate('/home/me/p/a.ts', '/home/me/p'), { abs: '/home/me/p/a.ts', rel: 'a.ts' });
  assert.equal(locate('/home/me/P/a.ts', '/home/me/p').rel, null);
  assert.deepEqual(locate('a.ts', '/home/me/p/'), { abs: '/home/me/p/a.ts', rel: 'a.ts' });
  // Nothing to go by.
  assert.deepEqual(locate('~/notes.md', win), { abs: '~/notes.md', rel: null });
  assert.deepEqual(locate('a.ts', undefined), { abs: 'a.ts', rel: null });
});
