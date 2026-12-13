import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PatchError, applyUpdate, parsePatch } from '../server/engines/native/tools/patch.ts';
import type { PatchChunk } from '../server/engines/native/tools/patch.ts';

const wrap = (body: string) => `*** Begin Patch\n${body}\n*** End Patch`;

function update(original: string, body: string): string {
  const ops = parsePatch(wrap(`*** Update File: f.txt\n${body}`));
  assert.equal(ops.length, 1);
  const op = ops[0];
  assert.equal(op.type, 'update');
  return applyUpdate(original, (op as { chunks: PatchChunk[] }).chunks, 'f.txt');
}

test('parsePatch: add, delete, update and move operations', () => {
  const ops = parsePatch(
    wrap(['*** Add File: a/new.txt', '+one', '+two', '*** Delete File: old.txt', '*** Update File: src.txt', '*** Move to: dst.txt', '@@', ' keep', '-gone', '+here'].join('\n')),
  );
  assert.equal(ops.length, 3);
  assert.deepEqual(ops[0], { type: 'add', path: 'a/new.txt', content: 'one\ntwo\n' });
  assert.deepEqual(ops[1], { type: 'delete', path: 'old.txt' });
  const u = ops[2];
  assert.equal(u.type, 'update');
  if (u.type === 'update') {
    assert.equal(u.path, 'src.txt');
    assert.equal(u.moveTo, 'dst.txt');
    assert.equal(u.chunks.length, 1);
    assert.deepEqual(u.chunks[0].oldLines, ['keep', 'gone']);
    assert.deepEqual(u.chunks[0].newLines, ['keep', 'here']);
  }
});

test('parsePatch: empty add produces empty content; blank lines inside add are kept', () => {
  const ops = parsePatch(wrap('*** Add File: e.txt\n*** Add File: b.txt\n+a\n\n+b'));
  assert.deepEqual(ops[0], { type: 'add', path: 'e.txt', content: '' });
  assert.deepEqual(ops[1], { type: 'add', path: 'b.txt', content: 'a\n\nb\n' });
});

test('parsePatch: section separators are not added to the file, explicit blank lines are', () => {
  assert.deepEqual(parsePatch(wrap('*** Add File: a\n+one\n+\n\n  \n*** Add File: b\n+two\n\n')), [
    { type: 'add', path: 'a', content: 'one\n\n' },
    { type: 'add', path: 'b', content: 'two\n' },
  ]);
});

test('parsePatch: @@ anchors, multiple hunks and End of File', () => {
  const ops = parsePatch(wrap(['*** Update File: f.ts', '@@ function foo() {', '-  a', '+  b', '@@ function bar() {', '-  c', '+  d', '*** End of File'].join('\n')));
  const u = ops[0];
  assert.equal(u.type, 'update');
  if (u.type !== 'update') return;
  assert.equal(u.chunks.length, 2);
  assert.equal(u.chunks[0].anchor, 'function foo() {');
  assert.equal(u.chunks[0].atEof, false);
  assert.equal(u.chunks[1].anchor, 'function bar() {');
  assert.equal(u.chunks[1].atEof, true);
});

test('parsePatch: tolerates heredoc and code-fence wrappers and CRLF input', () => {
  const body = '*** Begin Patch\n*** Delete File: x.txt\n*** End Patch';
  for (const text of ['```\n' + body + '\n```', '```diff\n' + body + '\n```', "apply_patch <<'EOF'\n" + body + '\nEOF', '<<EOF\n' + body + '\nEOF', body.replace(/\n/g, '\r\n'), 'Here is the patch:\n' + body]) {
    assert.deepEqual(parsePatch(text), [{ type: 'delete', path: 'x.txt' }], JSON.stringify(text));
  }
});

test('parsePatch: a missing End Patch marker is tolerated', () => {
  assert.deepEqual(parsePatch('*** Begin Patch\n*** Delete File: x.txt\n'), [{ type: 'delete', path: 'x.txt' }]);
});

test('parsePatch: error cases', () => {
  assert.throws(() => parsePatch('*** Delete File: x\n*** End Patch'), (e) => e instanceof PatchError && /Begin Patch/.test(e.message));
  assert.throws(() => parsePatch(''), PatchError);
  assert.throws(() => parsePatch(wrap('')), (e) => e instanceof PatchError && /no file operations/.test(e.message));
  assert.throws(() => parsePatch(wrap('garbage')), (e) => e instanceof PatchError && /Unexpected line/.test(e.message));
  assert.throws(() => parsePatch(wrap('*** Add File: a\nnot-plus')), (e) => e instanceof PatchError && /must start with '\+'/.test(e.message));
  assert.throws(() => parsePatch(wrap('*** Update File: a')), (e) => e instanceof PatchError && /no changes/.test(e.message));
  assert.throws(() => parsePatch(wrap('*** Update File: a\n@@\n?bad')), (e) => e instanceof PatchError && /unexpected line/.test(e.message));
});

test('parsePatch: a pure move without hunks is allowed', () => {
  const ops = parsePatch(wrap('*** Update File: a\n*** Move to: b'));
  assert.equal(ops[0].type, 'update');
  if (ops[0].type === 'update') {
    assert.equal(ops[0].moveTo, 'b');
    assert.equal(ops[0].chunks.length, 0);
  }
});

test('applyUpdate: simple replacement keeps the surrounding text and final newline', () => {
  assert.equal(update('a\nb\nc\n', '@@\n a\n-b\n+B\n c'), 'a\nB\nc\n');
});

test('applyUpdate: original without a final newline stays without one', () => {
  assert.equal(update('a\nb\nc', ' a\n-b\n+B'), 'a\nB\nc');
});

test('applyUpdate: multiple hunks in file order', () => {
  const orig = ['one', 'two', 'three', 'four', 'five', 'six', ''].join('\n');
  const out = update(orig, '@@\n-one\n+ONE\n@@\n-five\n+FIVE');
  assert.equal(out, ['ONE', 'two', 'three', 'four', 'FIVE', 'six', ''].join('\n'));
});

test('applyUpdate: @@ anchor positions the hunk after the anchor line', () => {
  const orig = ['function a() {', '  return 1;', '}', 'function b() {', '  return 1;', '}', ''].join('\n');
  const out = update(orig, '@@ function b() {\n-  return 1;\n+  return 2;');
  assert.equal(out, ['function a() {', '  return 1;', '}', 'function b() {', '  return 2;', '}', ''].join('\n'));
});

test('applyUpdate: missing anchor is an error', () => {
  assert.throws(() => update('a\nb\n', '@@ nowhere\n-a\n+z'), (e) => e instanceof PatchError && /anchor 'nowhere'/.test(e.message));
});

test('applyUpdate: every consecutive anchor must match in order, without wrapping before a scope', () => {
  const orig = 'class A:\n  def save():\n    old\nclass B:\n  def save():\n    old\n';
  assert.equal(update(orig, '@@ class B:\n@@ def save():\n@@\n-    old\n+    new'), orig.slice(0, -4) + 'new\n');
  assert.equal(update(orig, '@@ class B:\n@@ def save():\n+    inserted'), orig.slice(0, -8) + '    inserted\n    old\n');
  assert.throws(() => update(orig, '@@ class C:\n@@ def save():\n-    old\n+    new'), /anchor 'class C:'/);
  assert.throws(() => update(orig, '@@ class B:\n@@ class A:\n-    old\n+    new'), /anchor 'class A:'/);
  assert.throws(() => update('old\nfn g()\nother\n', '@@ fn g()\n-old\n+new'), /Could not find/);
  assert.throws(() => update('old\nfn g()\nother\n', '@@ fn g()\n-other\n+new\n@@\n-old\n+wrong'), /Could not find/);
  assert.throws(() => update('old\nfn g()\n', '@@ fn g()\n-old\n+new\n*** End of File'), /Could not find/);
  assert.throws(() => update(orig, '@@ class B:\n+ok\n@@ missing'), /anchor/);
  assert.equal(update('head\nbody\n\ntail\n', '@@ head\n+here\n\n'), 'head\nhere\nbody\n\ntail\n');
});

test('applyUpdate: BOM, mixed endings, fuzzy context and no final newline survive line count changes', () => {
  const orig = '\uFEFFa\r\n\tb  \nc\r\nd\ne\r\nf';
  assert.equal(update(orig, '@@\n-a\n+A\n+more\n b\n-c\n d\n@@\n-e\n+E'), '\uFEFFA\r\nmore\r\n\tb  \nd\nE\r\nf');
  assert.equal(update('a\nb\r\nc\n', ' a\n+inserted\n b\n c'), 'a\ninserted\nb\r\nc\n');
  assert.equal(update('only\r\n', '-only'), '');
  assert.equal(update('\uFEFFonly\n', '-only'), '\uFEFF');
  assert.equal(applyUpdate('', [], 'empty'), '');
  assert.equal(applyUpdate('\uFEFF', [], 'bom'), '\uFEFF');
  assert.throws(() => update('nonempty\n', '-\n+not an insertion'), PatchError);
});

test('applyUpdate: pure insertion after an anchor and at end of file', () => {
  assert.equal(update('head\ntail\n', '@@ head\n+inserted'), 'head\ninserted\ntail\n');
  assert.equal(update('a\nb\n', '+appended'), 'a\nb\nappended\n');
});

test('applyUpdate: *** End of File matches the last occurrence', () => {
  const orig = 'x\ny\nx\ny\n';
  assert.equal(update(orig, '@@\n x\n-y\n+Z\n*** End of File'), 'x\ny\nx\nZ\n');
  // Without the marker the first occurrence wins.
  assert.equal(update(orig, '@@\n x\n-y\n+Z'), 'x\nZ\nx\ny\n');
});

test('applyUpdate: context tolerates and preserves trailing whitespace differences', () => {
  const out = update('alpha   \nbeta\n', '@@\n alpha\n-beta\n+BETA').split('\n');
  assert.equal(out[0], 'alpha   ');
  assert.equal(out[1], 'BETA');
});

test('applyUpdate: context tolerates indentation differences', () => {
  const out = update('\tif (x) {\n\t\ty();\n\t}\n', '@@\n if (x) {\n-y();\n+z();\n }');
  assert.deepEqual(out.split('\n').map((l) => l.trim()), ['if (x) {', 'z();', '}', '']);
});

test('applyUpdate: typographic quotes and dashes in context still match', () => {
  assert.equal(update('say “hi” – ok\nnext\n', '@@\n-say "hi" - ok\n+said\n next'), 'said\nnext\n');
});

test('applyUpdate: CRLF files keep CRLF', () => {
  const out = update('a\r\nb\r\nc\r\n', '@@\n a\n-b\n+B1\n+B2\n c');
  assert.equal(out, 'a\r\nB1\r\nB2\r\nc\r\n');
  assert.ok(!/(^|[^\r])\n/.test(out));
});

test('applyUpdate: hunk not found reports the missing lines', () => {
  assert.throws(() => update('a\nb\n', '@@\n-nope\n+yes'), (e) => e instanceof PatchError && /Could not find the following lines in f\.txt:\nnope/.test(e.message));
});

test('applyUpdate: overlapping hunks are rejected', () => {
  assert.throws(() => update('a\nb\nc\nd\n', '@@\n-a\n-b\n+X\n@@\n-b\n-c\n+Y'), (e) => e instanceof PatchError && /Overlapping/.test(e.message));
});

test('applyUpdate: a hunk that refers back to earlier text is tolerated when it does not overlap', () => {
  assert.equal(update('a\nb\nc\nd\n', '@@\n-c\n+C\n@@\n-a\n+A'), 'A\nb\nC\nd\n');
});

test('applyUpdate: a trailing blank context line may stand for the end of the file', () => {
  assert.equal(update('a\nb\n', '@@\n-b\n+B\n '), 'a\nB\n');
});

test('applyUpdate: empty original gets content appended with a trailing newline', () => {
  assert.equal(applyUpdate('', [{ oldLines: [], newLines: ['x'], atEof: false }], 'f'), 'x\n');
});
