import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Runtime } from '../server/runtime.ts';
import type { ServerEvent, Workspace } from '../shared/types.ts';
import { ConsoleDecoder } from '../server/codepage.ts';
import { parseFontFamilies } from '../server/fonts.ts';
import * as fsapi from '../server/fsapi.ts';
import * as git from '../server/git.ts';
import { goalReport } from '../server/goal.ts';
import { resolveMediaPath } from '../server/media.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { Scheduler, nextRun } from '../server/scheduler.ts';
import { expandCommand } from '../server/skills.ts';
import { Snapshots } from '../server/snapshots.ts';
import { readJsonSync, writeFileAtomic } from '../server/util.ts';

// Regressions: checkpoints, Git discard/diff, workspace files, decoding, schedules, goals, media.

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-regress-b-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
});
after(() => {
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

const dir = (name: string) => {
  const d = path.join(tmp, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const write = (root: string, rel: string, text: string | Buffer) => {
  const f = path.join(root, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
};
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');
const exists = (root: string, rel: string) => fs.existsSync(path.join(root, rel));

function repo(name: string): { root: string; g: (...args: string[]) => string } {
  const root = dir(name);
  const g = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  g('init', '--quiet');
  g('config', 'user.email', 'test@example.test');
  g('config', 'user.name', 'Test');
  g('config', 'core.autocrlf', 'false');
  write(root, 'a.txt', 'a\n');
  write(root, 'b.txt', 'b1\nb2\nb3\nb4\nb5\n');
  write(root, 'c.txt', 'c1\nc2\nc3\nc4\nc5\nc6\n');
  g('add', '.');
  g('commit', '--quiet', '-m', 'first');
  return { root, g };
}

test('a checkpoint is never read from a snapshot repository that lacks it (no file is deleted)', async () => {
  const snaps = new Snapshots();
  const ws = (id: string): Workspace => ({ id, name: id, path: dir(id), color: '', createdAt: 0, order: 0 });
  const a = ws('ws_snap_a');
  write(a.path, 'f.txt', 'one\n');
  const t1 = await snaps.take(a);
  assert.ok(t1, snaps.reason(a));
  // The conversation moved to another folder (handed off): its earlier tree is in `a`'s snapshots.
  const b = ws('ws_snap_b');
  write(b.path, 'f.txt', 'two\n');
  assert.ok(await snaps.take(b));
  await assert.rejects(snaps.plan(b, t1!, ['f.txt']), { code: 'SNAPSHOT_MISSING' });
  await assert.rejects(snaps.restore(b, t1!, ['f.txt']), { code: 'SNAPSHOT_MISSING' });
  assert.equal(read(b.path, 'f.txt'), 'two\n');
  // From the repository that has it, onto the folder the conversation is in now.
  assert.deepEqual(await snaps.plan(b, t1!, ['f.txt'], { repo: a.id }), [{ path: 'f.txt', action: 'restore' }]);
  const out = await snaps.restore(b, t1!, ['f.txt'], { repo: a.id });
  assert.deepEqual(out, { restored: ['f.txt'], removed: [], failed: [] });
  assert.equal(read(b.path, 'f.txt'), 'one\n');
});

test('discard refuses paths that are not one file inside the repository', async () => {
  const { root } = repo('discard-guard');
  write(root, 'new.txt', 'untracked\n');
  for (const p of ['', '   ', '.', 'x/../..', '../outside', root]) await assert.rejects(git.discard(root, p), { status: 400 }, JSON.stringify(p));
  assert.ok(fs.existsSync(path.join(root, '.git')));
  assert.ok(exists(root, 'new.txt'));
  // An untracked file still goes.
  await git.discard(root, 'new.txt');
  assert.equal(exists(root, 'new.txt'), false);
});

test('discard goes by what git status says: staged deletion, staged addition, staged rename', async () => {
  const { root, g } = repo('discard-status');
  g('rm', '-q', 'a.txt');
  await git.discard(root, 'a.txt');
  assert.equal(read(root, 'a.txt'), 'a\n', 'a staged deletion is undone');

  write(root, 'n.txt', 'new\n');
  g('add', 'n.txt');
  await git.discard(root, 'n.txt');
  assert.equal(exists(root, 'n.txt'), false, 'a staged new file is unstaged and deleted');

  g('mv', 'b.txt', 'b2.txt');
  await git.discard(root, 'b2.txt');
  assert.equal(read(root, 'b.txt'), 'b1\nb2\nb3\nb4\nb5\n', 'the old path of a rename comes back');
  assert.equal(exists(root, 'b2.txt'), false);

  write(root, 'c.txt', 'edited\n');
  await git.discard(root, 'c.txt');
  assert.equal(read(root, 'c.txt'), 'c1\nc2\nc3\nc4\nc5\nc6\n');
  assert.equal(g('status', '--porcelain'), '');
});

test('diffFile stays in the repository, and shows a rename as one', async () => {
  const { root, g } = repo('diff');
  write(path.dirname(root), 'secret.txt', 'not yours\n');
  await assert.rejects(git.diffFile(root, '../secret.txt'), { status: 400 });
  await assert.rejects(git.diffFile(root, ''), { status: 400 });
  g('mv', 'c.txt', 'c2.txt');
  fs.appendFileSync(path.join(root, 'c2.txt'), 'c7\n');
  const d = await git.diffFile(root, 'c2.txt', { from: 'c.txt' });
  assert.match(d, /rename from c\.txt/);
  assert.match(d, /rename to c2\.txt/);
  assert.match(d, /\+c7/);
  await assert.rejects(git.diffFile(root, 'c2.txt', { from: '../secret.txt' }), { status: 400 });
});

test('the workspace root cannot be deleted under another spelling', async () => {
  const root = dir('proj');
  write(root, 'keep.txt', 'x');
  const variant = process.platform === 'win32' ? '../PROJ' : '../proj';
  await assert.rejects(fsapi.remove(root, variant), { status: 400 });
  await assert.rejects(fsapi.remove(root, ''), { status: 400 });
  assert.ok(exists(root, 'keep.txt'));
});

test('workspace checks allow ..names and internal links, but follow external links even for new files', async () => {
  const root = dir('links');
  const inside = dir('links/sub');
  const outside = dir('links-other');
  const link = (target: string, alias: string) => fs.symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  link(inside, path.join(root, 'in'));
  link(outside, path.join(root, 'out'));
  link(root, path.join(tmp, 'root-link'));
  write(outside, 'file.txt', 'untouched');
  await fsapi.writeFile(root, '..data', 'allowed');
  await fsapi.writeFile(path.join(tmp, 'root-link'), 'in/new/a.txt', 'inside');
  assert.equal(read(root, '..data'), 'allowed');
  assert.equal(read(inside, 'new/a.txt'), 'inside');
  await assert.rejects(fsapi.readFile(root, 'out/file.txt'), { status: 400 });
  await assert.rejects(fsapi.writeFile(root, 'out/new/a.txt', 'outside'), { status: 400 });
  assert.equal(exists(outside, 'new'), false);
  assert.throws(() => fsapi.inWorkspace(root, '../links-other'), { status: 400 });
  link(path.join(outside, 'absent'), path.join(root, 'dangling'));
  assert.throws(() => fsapi.inWorkspace(root, 'dangling/new.txt'), { status: 400 });
});

test('file preview and the save encoding probe reject a FIFO before opening it', async (t) => {
  const root = dir('pipe');
  if (process.platform === 'win32') {
    write(root, 'fifo', '');
    t.mock.method(fsp, 'stat', async () => ({ isFile: () => false, isDirectory: () => false }));
  } else execFileSync('mkfifo', [path.join(root, 'fifo')]);
  const open = t.mock.method(fsp, 'readFile', async () => { throw new Error('unexpected open'); });
  await assert.rejects(fsapi.readFile(root, 'fifo'), { status: 400 });
  await assert.rejects(fsapi.writeFile(root, 'fifo', 'new'), { status: 400 });
  assert.equal(open.mock.callCount(), 0);
});

test('fontconfig aliases: escaped punctuation is part of a name, not a separator', () => {
  const out = String.raw`A\-B,C\,D,字\:体
Back\\,Next,Last\\\,Name`;
  assert.deepEqual(parseFontFamilies(out), ['A-B', 'C,D', '字:体', 'Back\\', 'Next', 'Last\\,Name']);
});

test('a file that is not UTF-8 is read as lossy and is not overwritten', async () => {
  const root = dir('enc');
  const gbk = Buffer.from('c4e3bac30a', 'hex');
  write(root, 'gbk.txt', gbk);
  const f = await fsapi.readFile(root, 'gbk.txt');
  assert.equal(f.lossy, true);
  await assert.rejects(fsapi.writeFile(root, 'gbk.txt', f.content!), { code: 'NOT_UTF8' });
  assert.deepEqual(fs.readFileSync(path.join(root, 'gbk.txt')), gbk);
  write(root, 'u.txt', '你好\n');
  const u = await fsapi.readFile(root, 'u.txt');
  assert.equal(u.lossy, undefined);
  await fsapi.writeFile(root, 'u.txt', '再见\n');
  assert.equal(read(root, 'u.txt'), '再见\n');
  await fsapi.writeFile(root, 'brand-new.txt', 'ok');
  assert.equal(read(root, 'brand-new.txt'), 'ok');
});

test('a rename that only changes the case goes through; a real clash does not', async () => {
  const root = dir('case');
  write(root, 'foo.txt', 'x');
  await fsapi.rename(root, 'foo.txt', 'Foo.txt');
  assert.deepEqual(
    fs.readdirSync(root).filter((n) => n.toLowerCase() === 'foo.txt'),
    ['Foo.txt'],
  );
  write(root, 'bar.txt', '1');
  write(root, 'baz.txt', '2');
  await assert.rejects(fsapi.rename(root, 'bar.txt', 'baz.txt'), { status: 409 });
  assert.equal(read(root, 'baz.txt'), '2');
});

test('GBK cut between chunks is not read as UTF-8 when the halves happen to form one', () => {
  const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
  const run = (...chunks: Buffer[]) => {
    const d = new ConsoleDecoder(936);
    return chunks.map((c) => d.decode(c)).join('') + d.end();
  };
  assert.equal(run(hex('c4e3 cb'), Buffer.concat([hex('b5'), Buffer.from('\r\nok\r\n')])), '你说\r\nok\r\n');
  assert.equal(run(hex('c4e3 ca'), Buffer.concat([hex('b1'), Buffer.from(' done\n')])), '你时 done\n');
  assert.equal(run(Buffer.concat([Buffer.from('x'), hex('c4e3 b0')]), Buffer.concat([hex('a1'), Buffer.from('\n')])), 'x你啊\n');
  // UTF-8 split mid-character still waits for the rest of it.
  const utf8 = Buffer.from('é✓', 'utf8');
  assert.equal(run(...[...utf8].map((b) => Buffer.from([b]))), 'é✓');
});

test('what the user types after a command is inserted as typed', async () => {
  const out = await expandCommand(dir('cmd'), '/recap what does $$ and $& mean, see $1');
  assert.ok(out?.endsWith('what does $$ and $& mean, see $1'), out);
});

test('weekly: a 23-hour day (summer time) does not skip the next day', () => {
  const prev = process.env.TZ;
  process.env.TZ = 'Europe/Paris';
  try {
    const from = new Date(2027, 2, 27, 23, 30).getTime(); // Saturday night before the clocks go forward
    assert.equal(nextRun({ trigger: { type: 'weekly', days: [0], time: '09:00' } }, from), new Date(2027, 2, 28, 9, 0).getTime());
  } finally {
    if (prev === undefined) delete process.env.TZ;
    else process.env.TZ = prev;
  }
});

test('a scheduled run whose conversation is deleted while it runs does not stay "running"', async () => {
  let listener: ((ev: ServerEvent) => void) | undefined;
  const store = {
    workspaces: new Map([['ws_1', { id: 'ws_1' }]]),
    bus: {
      emit: () => {},
      on: (fn: (ev: ServerEvent) => void) => {
        listener = fn;
        return () => {};
      },
    },
  };
  const runtime = { store, createSession: () => ({ session: { id: 'se_1' }, thread: { id: 'th_1' } }), sendMessage: async () => ({ queued: false }) } as unknown as Runtime;
  const sch = new Scheduler(runtime);
  sch.start();
  try {
    const s = sch.create({ workspaceId: 'ws_1', prompt: 'x', trigger: { type: 'interval', minutes: 60 } });
    await sch.runNow(s.id);
    assert.equal(s.lastStatus, 'running');
    listener!({ t: 'thread', op: 'del', thread: { id: 'th_1', sessionId: 'se_1' } } as unknown as ServerEvent);
    assert.equal(s.lastStatus, 'failed');
  } finally {
    await sch.stop();
  }
});

test('a goal report is the mark alone, not a sentence that starts like it', () => {
  for (const s of [
    'Goal complete once the CI job passes; it still fails.\nNext I will fix the test.',
    'Done for now.\nGoal complete: not yet, 2 tests still failing',
    'Goal blocked by missing credentials — retrying with the sandbox key.\nStill going.',
    'Status update\nGoal paused — no, continuing as requested',
  ])
    assert.equal(goalReport(s), undefined, s);
  assert.equal(goalReport('All done.\n\n**GOAL COMPLETE.**'), 'complete');
});

test('media paths on network shares are refused', () => {
  const root = path.resolve(tmp, 'ws');
  const home = path.resolve(tmp, 'home');
  for (const p of ['\\\\server\\share\\a.mp3', '//server/share/a.mp3', '\\\\?\\C:\\a.mp3', '\\\\.\\pipe\\x.mp3', 'file://server/share/a.mp3', 'file:////server/share/a.mp3']) {
    assert.throws(() => resolveMediaPath(p, root, home), { status: 400 }, p);
  }
});

test('JSON that does not parse is kept aside, not silently replaced', async () => {
  const d = dir('json');
  const bad = path.join(d, 'bad.json');
  fs.writeFileSync(bad, '{oops');
  assert.deepEqual(readJsonSync(bad, { ok: 1 }), { ok: 1 });
  assert.equal(fs.existsSync(bad), false);
  assert.equal(fs.readdirSync(d).filter((n) => n.startsWith('bad.json.corrupt-')).length, 1);
  assert.equal(readJsonSync(path.join(d, 'missing.json'), 7), 7);
  await writeFileAtomic(path.join(d, 'good.json'), '{"a":1}');
  assert.deepEqual(readJsonSync(path.join(d, 'good.json'), {}), { a: 1 });
  assert.deepEqual(fs.readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
});
