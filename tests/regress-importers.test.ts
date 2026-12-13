// Regression tests for importer fixes: zstd bombs, upload detection, repeated call ids, moved
// files, Claude sidechains and slash commands, multi-frame rollouts, injected-tag heuristics,
// Codex patch / command records, titles, UTF-16 uploads, Windows env var names, and imports
// the client walked away from.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import zlib from 'node:zlib';
import { after, before, test } from 'node:test';
import type { ToolItem } from '../shared/types.ts';
import { Router } from '../server/http.ts';
import { HttpError } from '../server/util.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { ConvBuilder } from '../server/importers/builder.ts';
import { checkHistory, toHistory, toItems } from '../server/importers/convert.ts';
import { parseUpload, parseUploadFile } from '../server/importers/files.ts';
import { registerImportRoutes } from '../server/importers/routes.ts';
import { ImportService, cwdKey } from '../server/importers/service.ts';
import { claudeMeta, parseClaudeLines } from '../server/importers/sources/claude.ts';
import { codexSegments, parseCodexLines } from '../server/importers/sources/codex.ts';
import { genericCall, genericResult } from '../server/importers/sources/common.ts';
import { parseKimiLines } from '../server/importers/sources/kimi.ts';
import type { ImportEnv, ParsedConversation } from '../server/importers/types.ts';
import { MAX_UPLOAD, unpackUpload, withUpload } from '../server/importers/upload.ts';
import { DecompressedTooLargeError, envDir, isWrappedInTag, zstdDecompressAll } from '../server/importers/util.ts';

let tmp: string;
let home: string;
let store: Store;
let runtime: Runtime;
let registry: ProviderRegistry;

const T = (s: number): string => new Date(Date.UTC(2026, 0, 2, 10, 0, 0) + s * 1000).toISOString();
const jsonl = (rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const write = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
async function* lines(rows: unknown[]): AsyncGenerator<string> {
  for (const r of rows) yield JSON.stringify(r);
}
const items = (conv: ParsedConversation) => {
  let k = 0;
  return toItems(conv, { threadId: 't', newId: (p) => `${p}${++k}` });
};
const tools = (conv: ParsedConversation): ToolItem[] => items(conv).filter((i): i is ToolItem => i.type === 'tool');

/** A zstd frame of RLE blocks: a few bytes per 128 KiB of output (a decompression bomb). */
function rleBomb(blocks: number): Buffer {
  const parts: Buffer[] = [Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x38])]; // magic, no FCS, 128 KiB window
  for (let i = 0; i < blocks; i++) {
    const bh = ((128 * 1024) << 3) | (1 << 1) | (i === blocks - 1 ? 1 : 0);
    parts.push(Buffer.from([bh & 0xff, (bh >> 8) & 0xff, (bh >> 16) & 0xff, 0x00]));
  }
  return Buffer.concat(parts);
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-import-regress-'));
  home = path.join(tmp, 'userhome');
  setDataHome(path.join(tmp, 'data'));
  ensureDataDirs();
  store = new Store();
  store.load();
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
});

after(async () => {
  await store.flush();
  await registry.flush();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('#1 zstd: output is bounded while decompressing, uploads get a clear 413', async () => {
  const bomb = rleBomb(64 * 1024); // 8 GiB of zeros from a 256 KiB file
  assert.ok(bomb.length < 300 * 1024);
  assert.throws(() => zstdDecompressAll(bomb, 1024 * 1024), DecompressedTooLargeError);
  await assert.rejects(parseUpload('x.jsonl.zst', bomb, 1024 * 1024), (e: unknown) => e instanceof HttpError && e.status === 413);
  // Legitimate multi-frame data still decompresses in full.
  const a = Buffer.from('{"a":1}\n');
  assert.equal(zstdDecompressAll(Buffer.concat([zlib.zstdCompressSync(a), zlib.zstdCompressSync(a)])).toString(), '{"a":1}\n{"a":1}\n');
  const over = Buffer.concat([zlib.zstdCompressSync(a), zlib.zstdCompressSync('x')]);
  assert.throws(() => zstdDecompressAll(over, a.length), DecompressedTooLargeError);
  for (const [bytes, limit] of [[bomb, 1024 * 1024], [over, a.length]] as const) {
    let scratch = '';
    await assert.rejects(withUpload(bytes, undefined, async (file) => {
      scratch = path.dirname(file);
      await unpackUpload(file, limit);
    }), (e: unknown) => e instanceof HttpError && e.status === 413);
    assert.ok(scratch && !fs.existsSync(scratch), 'scratch files removed even after a decoder error');
  }
});

test('file route: stream a multi-frame upload, including a large frame and a final record beyond the sample', async () => {
  const r = new Router();
  const svc = registerImportRoutes(r, { runtime, env: { home, env: {} } });
  const { route } = r.match('POST', '/api/import/file')!;
  const call = async (chunks: Buffer[], length?: number) => {
    const headers = length === undefined ? {} : { 'content-length': String(length) };
    const req = Object.assign(Readable.from(chunks), { headers });
    const res = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false });
    return await route.handler({ req, res, query: new URLSearchParams({ name: '../../rollout.jsonl.zst' }) } as never) as Awaited<ReturnType<typeof svc.importFile>>;
  };
  await assert.rejects(call([], MAX_UPLOAD + 1), (e: unknown) => e instanceof HttpError && e.status === 413);
  await assert.rejects(call([]), (e: unknown) => e instanceof HttpError && e.status === 400);
  const records = [
    { type: 'session_meta', payload: { id: 'streamed' } },
    { type: 'world_state', payload: 'x'.repeat(1200 * 1024) },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'last frame' }] } },
  ];
  const body = Buffer.concat(records.map((record) => zlib.zstdCompressSync(jsonl([record]))));
  const result = await call([body.subarray(0, 2), body.subarray(2, 18), body.subarray(18)]);
  assert.equal(result.imported.length, 1, JSON.stringify(result));
  assert.equal(result.imported[0].id, 'file:streamed');
  assert.ok((await store.getItems(result.imported[0].threadId)).some((i) => i.type === 'user' && i.text === 'last frame'));
});

test('file worker: stream an export with escaped delimiters, stop between conversations, and dedupe on retry', async () => {
  const svc = new ImportService(runtime, { env: { home, env: {} } });
  const record = (id: string) => ({ uuid: id, name: `Title ${id}`, chat_messages: [{ sender: 'human', text: `brace } and comma , and \\" and " and [ { ${id} 你好` }], padding: 'x'.repeat(600_000) });
  const data = Buffer.from(JSON.stringify({ conversations: [record('batch-a'), record('batch-b')] }), 'utf16le');
  const ctl = new AbortController();
  const off = store.bus.on((ev) => {
    if (ev.t === 'session' && ev.op === 'put') ctl.abort();
  });
  try {
    const cut = await svc.importFile('export.json', data, { signal: ctl.signal });
    assert.deepEqual(cut.imported.map((r) => r.id), ['file:batch-a']);
  } finally {
    off();
  }
  const retry = await svc.importFile('export.json', data);
  assert.deepEqual(retry.skipped.map((r) => r.id), ['file:batch-a']);
  assert.deepEqual(retry.imported.map((r) => r.id), ['file:batch-b']);
  const rows = await store.getItems(retry.imported[0].threadId);
  assert.ok(rows.some((i) => i.type === 'user' && i.text === record('batch-b').chat_messages[0].text));
  const malformed = path.join(tmp, 'bad-export.json');
  write(malformed, data.subarray(0, data.length - 4));
  await assert.rejects(async () => {
    for await (const item of parseUploadFile('bad-export.json', malformed)) await item.conv();
  }, (e: unknown) => e instanceof HttpError && e.status === 400);
});

test('#2 a Qwen Code record log upload is not taken for a Claude Code transcript', async () => {
  const q = jsonl([
    { uuid: 'q1', parentUuid: null, sessionId: 'qs-1', timestamp: T(1), type: 'user', cwd: '/p', message: { role: 'user', parts: [{ text: 'Explain main.go' }] } },
    { uuid: 'q2', parentUuid: 'q1', sessionId: 'qs-1', timestamp: T(2), type: 'assistant', message: { role: 'model', parts: [{ functionCall: { id: 'f1', name: 'read_file', args: { absolute_path: '/p/main.go' } } }] } },
    { uuid: 'q3', parentUuid: 'q2', sessionId: 'qs-1', timestamp: T(3), type: 'tool_result', message: { role: 'user', parts: [{ functionResponse: { id: 'f1', name: 'read_file', response: { output: 'package main' } } }] }, toolCallResult: { callId: 'f1', status: 'success' } },
  ]);
  const det = await parseUpload('q1.jsonl', Buffer.from(q));
  assert.equal(det?.[0].format, 'qwen-code');
  const conv = await det![0].conv();
  assert.equal(conv.turns.length, 1);
  assert.equal(tools(conv)[0].output, 'package main');
});

test('#4 a repeated call id resolves the call still waiting, not the finished one', async () => {
  const b = new ConvBuilder();
  b.user({ text: 'one' });
  genericCall(b, undefined, { callId: 'call_0', name: 'bash', args: { command: 'ls' } });
  genericResult(b, 'call_0', 'first output', false);
  b.user({ text: 'two' });
  genericCall(b, undefined, { callId: 'call_0', name: 'bash', args: { command: 'pwd' } });
  genericResult(b, 'call_0', 'second output', false);
  const conv: ParsedConversation = { session: { source: 't', id: 'x', title: '', updatedAt: 1 }, protocol: 'openai-chat', turns: b.finish() };
  assert.deepEqual(tools(conv).map((t) => [t.title, t.output, t.status]), [['ls', 'first output', 'completed'], ['pwd', 'second output', 'completed']]);
  assert.deepEqual(checkHistory(toHistory(conv, { protocol: 'openai-chat', providerId: 'p' })), []);
  // Kimi: per-message ids such as `Bash:0`, with loop events matched in order.
  const kuser = (text: string) => ({ type: 'agent.message.appended', message: { message: { role: 'user', content: [{ type: 'text', text }] }, meta: { source: 'input' } } });
  const kcall = (cmd: string) => ({ type: 'agent.message.appended', message: { message: { role: 'assistant', content: [], toolCalls: [{ id: 'Bash:0', name: 'Bash', arguments: JSON.stringify({ command: cmd }) }] } } });
  const kres = (text: string) => ({ type: 'agent.message.appended', message: { message: { role: 'tool', toolCallId: 'Bash:0', content: [{ type: 'text', text }] } } });
  const kev = (ms: number) => ({ type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'Bash:0', result: { durationMs: ms } } });
  const k = await parseKimiLines(lines([kuser('a'), kcall('ls'), kev(11), kres('A'), kuser('b'), kcall('pwd'), kev(22), kres('B')]));
  assert.deepEqual(tools(k).map((t) => [t.title, t.output, t.durationMs]), [['ls', 'A', 11], ['pwd', 'B', 22]]);
});

test('#5 Claude: interleaved sidechain records neither hide nor empty the conversation', async () => {
  const base = { sessionId: 's', cwd: '/p' };
  const rows = [
    { ...base, type: 'user', uuid: 'u1', parentUuid: null, timestamp: T(1), message: { role: 'user', content: 'main prompt' } },
    { ...base, type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: T(2), message: { id: 'm1', role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Task', input: { description: 'sub', prompt: 'do' } }] } },
    { ...base, type: 'user', uuid: 's1', parentUuid: null, isSidechain: true, timestamp: T(3), message: { role: 'user', content: 'do' } },
    { ...base, type: 'assistant', uuid: 's2', parentUuid: 's1', isSidechain: true, timestamp: T(4), message: { id: 'm2', role: 'assistant', content: [{ type: 'text', text: 'sub working' }] } },
  ];
  const conv = await parseClaudeLines(lines(rows));
  assert.equal(conv.turns.length, 1);
  assert.equal(conv.turns[0].user?.text, 'main prompt');
  const file = path.join(tmp, 'side.jsonl');
  write(file, jsonl(rows));
  const st = fs.statSync(file);
  const meta = await claudeMeta(file, st.size, st.mtimeMs);
  assert.equal(meta?.preview, 'main prompt');
  // A file of sub-agent records only is still not listed.
  write(file, jsonl(rows.slice(2)));
  assert.equal(await claudeMeta(file, fs.statSync(file).size, fs.statSync(file).mtimeMs), null);
});

test('#6 Claude: a slash command starts its own turn; the model history holds what the model saw', async () => {
  const base = { sessionId: 's', cwd: '/p' };
  const u = (uuid: string, parentUuid: string | null, content: unknown, s: number, extra: object = {}) => ({ ...base, type: 'user', uuid, parentUuid, timestamp: T(s), message: { role: 'user', content }, ...extra });
  const a = (uuid: string, parentUuid: string, text: string, s: number) => ({ ...base, type: 'assistant', uuid, parentUuid, timestamp: T(s), message: { id: `m_${uuid}`, role: 'assistant', content: [{ type: 'text', text }] } });
  const conv = await parseClaudeLines(
    lines([
      u('u1', null, 'first prompt', 1),
      a('a1', 'u1', 'answer one', 2),
      u('u2', 'a1', '<command-message>review is running…</command-message>\n<command-name>/review</command-name>\n<command-args>src</command-args>', 3),
      u('u3', 'u2', [{ type: 'text', text: 'Review the code in src carefully.' }], 3, { isMeta: true }),
      a('a2', 'u3', 'review result', 4),
      u('u4', 'a2', '<command-name>/model</command-name>', 5),
      u('u5', 'u4', '<local-command-stdout>Set model to opus</local-command-stdout>', 5),
      u('u6', 'u5', 'next prompt', 6),
      a('a3', 'u6', 'ok', 7),
    ]),
  );
  assert.deepEqual(conv.turns.map((t) => t.user?.text), ['first prompt', '/review src', '/model', 'next prompt']);
  const shown = items(conv).filter((i) => i.type === 'assistant').map((i) => i.type === 'assistant' && [i.turnId, i.text]);
  assert.notEqual((shown[0] as unknown[])[0], (shown[1] as unknown[])[0], 'the command answer is not merged into the previous turn');
  const h = toHistory(conv, { protocol: 'anthropic', providerId: 'p' });
  assert.deepEqual(checkHistory(h), []);
  const userTexts = h.filter((m) => m.role === 'user').map((m) => (m.role === 'user' ? m.parts.map((p) => (p.t === 'text' ? p.text : '')).join('|') : ''));
  assert.deepEqual(userTexts, ['first prompt', 'Review the code in src carefully.', 'next prompt'], 'expanded prompt kept, local command left out');
});

test('#7 Codex: a multi-frame .jsonl.zst earlier segment is found by its total size', async () => {
  const dir = path.join(tmp, 'segs');
  const TH = '01a00000-0000-7000-8000-00000000abcd';
  const older = [
    { timestamp: T(0), type: 'session_meta', payload: { id: TH, cwd: '/p' } },
    { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'older part' }] } },
  ].map((r) => `${JSON.stringify(r)}\n`);
  const olderFile = path.join(dir, `rollout-2026-01-01T10-00-00-${TH}.jsonl.zst`);
  write(olderFile, Buffer.concat(older.map((l) => zlib.zstdCompressSync(Buffer.from(l)))));
  const newer = path.join(dir, `rollout-2026-01-02T10-00-00-${TH}.jsonl`);
  write(newer, JSON.stringify({ timestamp: T(10), type: 'session_meta', payload: { id: TH, cwd: '/p', history_base: { thread_id: TH, end_byte_offset: Buffer.byteLength(older.join('')) } } }) + '\n');
  const segs = await codexSegments(newer, [olderFile, newer]);
  assert.deepEqual(segs.map((s) => s.file), [olderFile, newer]);
});

test('B29: resumed Codex rollouts retain earlier turns but list, preview and import into the new cwd', async () => {
  const root = path.join(tmp, 'resume-home');
  const dir = path.join(root, '.codex', 'sessions');
  const id = '01a00000-0000-7000-8000-00000000ab29';
  const oldCwd = path.join(root, 'before');
  const newCwd = path.join(root, 'after');
  for (const cwd of [oldCwd, newCwd]) fs.mkdirSync(cwd, { recursive: true });
  const older = jsonl([
    { timestamp: T(1), type: 'session_meta', payload: { id, cwd: oldCwd } },
    { timestamp: T(2), type: 'turn_context', payload: { cwd: oldCwd } },
    { timestamp: T(3), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'first folder' }] } },
  ]);
  const file = path.join(dir, `rollout-old-${id}.jsonl.zst`);
  write(file, zlib.zstdCompressSync(older));
  fs.utimesSync(file, 1, 1);
  write(path.join(dir, `rollout-new-${id}.jsonl`), jsonl([
    { timestamp: T(4), type: 'session_meta', payload: { id, cwd: newCwd, history_base: { thread_id: id, end_byte_offset: Buffer.byteLength(older) } } },
    { timestamp: T(5), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'second folder' }] } },
  ]));
  const svc = new ImportService(runtime, { env: { home: root, env: {} } });
  const page = await svc.listSessions({ source: 'codex' });
  assert.equal(page.total, 1);
  const [entry] = page.sessions;
  assert.equal(entry.cwd, newCwd);
  const preview = await svc.preview('codex', entry.id);
  assert.equal(preview.session.cwd, newCwd);
  assert.equal(preview.session.createdAt, Date.parse(T(1)));
  assert.ok(preview.items.some((i) => i.type === 'user' && i.text === 'first folder'));
  assert.ok(preview.items.some((i) => i.type === 'assistant' && i.text === 'second folder'));
  const r = await svc.importSessions({ sessions: [entry] });
  assert.equal(store.workspaces.get(r.imported[0].workspaceId)?.path, newCwd);
  assert.equal((store.threads.get(r.imported[0].threadId)?.engineState?.imported as { cwd: string }).cwd, newCwd);
  await svc.flush();
});

test('Codex: a late in-place turn_context changes the folder used for listing and preview', async () => {
  const root = path.join(tmp, 'long-rollout');
  const id = 'long-rollout';
  write(path.join(root, '.codex', 'sessions', `rollout-${id}.jsonl`), jsonl([
    { type: 'session_meta', payload: { id, cwd: '/first' } },
    { type: 'turn_context', payload: { cwd: '/first', model: 'example' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hello' }] } },
    ...Array(100).fill({ type: 'event_msg', payload: {} }),
    { type: 'turn_context', payload: { cwd: '/second' } },
  ]));
  const svc = new ImportService(runtime, { env: { home: root, env: {} } });
  const [entry] = (await svc.listSessions({ source: 'codex', cwd: '/second' })).sessions;
  assert.equal(entry.cwd, '/second');
  assert.equal((await svc.preview('codex', entry.id)).session.cwd, entry.cwd);
  await svc.flush();
});

test('B30: Codex titles and opencode scans/loads never create SQLite sidecars, including a WAL-only update', async () => {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const root = path.join(tmp, 'sqlite # 只读');
  const base = path.join(root, '.codex');
  const file = path.join(base, 'state_7.sqlite');
  const id = 'db-thread';
  write(path.join(base, 'sessions', 'rollout-test.jsonl'), jsonl([{ type: 'session_meta', payload: { id, cwd: root } }]));
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE threads (id TEXT, title TEXT, first_user_message TEXT);
    INSERT INTO threads VALUES ('db-thread', 'Codex original', NULL);
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, parent_id TEXT, time_created INTEGER, time_updated INTEGER, time_archived INTEGER);
    CREATE TABLE session_message (session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT);
    INSERT INTO session_v2 VALUES ('oc', 'opencode original', '/project', NULL, 100, 101, NULL);
    INSERT INTO session_message VALUES ('oc', 'user', 1, 100, 101, '{"text":"old text"}');`);
  db.close();
  const svc = new ImportService(runtime, { env: { home: root, env: { OPENCODE_DB: file } } });
  const check = async (version: string, text: string) => {
    const before = fs.readdirSync(base).sort();
    const wal = fs.existsSync(`${file}-wal`) ? fs.readFileSync(`${file}-wal`) : undefined;
    const main = fs.readFileSync(file);
    if (process.platform !== 'win32') fs.chmodSync(base, 0o555);
    try {
      for (const source of ['opencode', 'codex']) {
        await svc.scan(svc.importer(source), true);
        const [entry] = (await svc.listSessions({ source })).sessions;
        assert.equal(entry.title, `${source === 'codex' ? 'Codex' : 'opencode'} ${version}`);
        if (source === 'opencode') {
          assert.equal(entry.messages, 1);
          const preview = await svc.preview(source, entry.id);
          assert.equal(preview.session.title, entry.title);
          assert.ok(preview.items.some((i) => i.type === 'user' && i.text === text));
        }
      }
      assert.deepEqual(fs.readdirSync(base).sort(), before);
      assert.deepEqual(fs.readFileSync(file), main);
      if (wal) assert.deepEqual(fs.readFileSync(`${file}-wal`), wal);
    } finally {
      if (process.platform !== 'win32') fs.chmodSync(base, 0o755);
    }
  };
  assert.deepEqual(fs.readdirSync(base).sort(), ['sessions', 'state_7.sqlite']);
  await check('original', 'old text');

  // Simulate an uncheckpointed database without a shared-memory index. Creating -shm
  // in this directory is forbidden; ignoring -wal would silently show the wrong titles.
  const live = path.join(root, 'writer.db');
  fs.copyFileSync(file, live);
  const writer = new DatabaseSync(live);
  try {
    writer.exec(`PRAGMA wal_autocheckpoint=0;
      UPDATE threads SET title='Codex changed';
      UPDATE session_v2 SET title='opencode changed';
      UPDATE session_message SET data='{"text":"new text"}';`);
    fs.copyFileSync(`${live}-wal`, `${file}-wal`);
    await check('changed', 'new text');
  } finally {
    writer.close();
    await svc.flush();
  }
});

test('folder filtering matches workspace case rules and keeps roots distinct from no filter', () => {
  assert.equal(cwdKey('/Users/Case/Repo/', 'darwin'), cwdKey('/users/case/repo', 'darwin'));
  assert.notEqual(cwdKey('/Case', 'linux'), cwdKey('/case', 'linux'));
  assert.equal(cwdKey('C:/Users/Me/', 'linux'), cwdKey('c:\\users\\me', 'win32'));
  assert.equal(cwdKey('D:/', 'linux'), cwdKey('d:\\', 'win32'));
  assert.equal(cwdKey('/', 'darwin'), '/');
  assert.notEqual(cwdKey('/', 'linux'), cwdKey('', 'linux'));
});

test('Copilot listing notices workspace.yaml creation, renaming and removal without events changes', async () => {
  const root = path.join(tmp, 'copilot-home');
  const dir = path.join(root, '.copilot', 'session-state', 'test');
  const file = path.join(dir, 'workspace.yaml');
  write(path.join(dir, 'events.jsonl'), jsonl([{ type: 'user.message', data: { content: 'first prompt' } }]));
  const svc = new ImportService(runtime, { env: { home: root, env: {} } });
  const title = async () => (await svc.scan(svc.importer('copilot-cli'), true)).entries[0].meta.title;
  assert.equal(await title(), 'first prompt');
  write(file, 'name: original\n');
  assert.equal(await title(), 'original');
  write(file, 'name: modified\n');
  fs.utimesSync(file, 1, 1);
  assert.equal(await title(), 'modified');
  fs.unlinkSync(file);
  assert.equal(await title(), 'first prompt');
  await svc.flush();
});

test('#8 only compound tag names count as injected context', () => {
  assert.equal(isWrappedInTag('<environment_context>\n<cwd>x</cwd>\n</environment_context>'), true);
  assert.equal(isWrappedInTag('<system-reminder>x</system-reminder>'), true);
  assert.equal(isWrappedInTag('<task>fix the login bug</task>'), false);
});

test('#9 #10 Codex: patch_apply_end failures stick, one command reported twice is one row', async () => {
  const conv = await parseCodexLines(
    lines([
      { timestamp: T(0), type: 'session_meta', payload: { id: 'x', cwd: '/p' } },
      { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'patch it' }] } },
      { timestamp: T(2), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'p1', input: '*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** End Patch' } },
      { timestamp: T(3), type: 'event_msg', payload: { type: 'patch_apply_end', call_id: 'p1', success: false } },
      { timestamp: T(3), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'p1', output: 'error: could not write a.txt: permission denied' } },
      { timestamp: T(4), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'ls' }), call_id: 'c1' } },
      { timestamp: T(5), type: 'event_msg', payload: { type: 'exec_command_end', call_id: 'c1', command: ['bash', '-lc', 'ls'], aggregated_output: 'a', exit_code: 0 } },
      { timestamp: T(5), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'c1', command: 'ls', aggregated_output: 'a', exit_code: 0, status: 'completed', duration: { secs: 2, nanos: 0 } } } },
      { timestamp: T(6), type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'a' } },
    ]),
  );
  const t = tools(conv);
  assert.deepEqual(t.map((x) => [x.name, x.status]), [['apply_patch', 'failed'], ['exec_command', 'completed']]);
  assert.equal(t[1].output, 'a');
  assert.equal(t[1].durationMs, 2000);
  const h = toHistory(conv, { protocol: 'openai-responses', providerId: 'p' });
  assert.ok(h.some((m) => m.role === 'tool' && m.callId === 'p1' && m.isError));
});

test('#12 UTF-16 uploads are decoded', async () => {
  const text = JSON.stringify([{ role: 'user', content: 'hé' }, { role: 'assistant', content: 'ok' }]);
  for (const buf of [Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]), Buffer.from(text, 'utf16le'), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()])]) {
    const det = await parseUpload('chat.json', buf);
    assert.equal(det?.[0].format, 'messages');
    assert.equal((await det![0].conv()).turns[0].user?.text, 'hé');
  }
});

test('#13 env var names are case-insensitive on Windows only', () => {
  assert.equal(envDir({ claude_config_dir: 'D:\\cc' }, 'CLAUDE_CONFIG_DIR', true), 'D:\\cc');
  assert.equal(envDir({ claude_config_dir: '/cc' }, 'CLAUDE_CONFIG_DIR', false), undefined);
});

test('#3 #11 moved files stay recognised as imported; a stated title wins', async () => {
  const env: ImportEnv = { home, env: {} };
  const svc = new ImportService(runtime, { env });
  const ID = '01a00000-0000-7000-8000-0000000000dd';
  const name = `rollout-2026-01-02T10-00-00-${ID}.jsonl`;
  const live = path.join(home, '.codex', 'sessions', '2026', '01', '02', name);
  write(live, jsonl([
    { timestamp: T(0), type: 'session_meta', payload: { id: ID, cwd: tmp } },
    { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'archive me' }] } },
    { timestamp: T(2), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] } },
  ]));
  const codex = svc.importer('codex');
  const first = (await svc.listSessions({ source: 'codex' })).sessions[0];
  const r = await svc.importSessions({ sessions: [{ source: 'codex', id: first.id }] });
  const sessionId = r.imported[0].sessionId;
  assert.equal(store.sessions.get(sessionId)!.origin?.nativeId, ID);
  // Codex archives a thread by moving its rollout: the id changes, the thread is the same.
  const archived = path.join(home, '.codex', 'archived_sessions', name);
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.renameSync(live, archived);
  await svc.scan(codex, true);
  const moved = (await svc.listSessions({ source: 'codex' })).sessions[0];
  assert.notEqual(moved.id, first.id);
  assert.equal(moved.importedAs, sessionId);
  assert.deepEqual((await svc.importSessions({ sessions: [{ source: 'codex', id: moved.id }] })).skipped, [{ source: 'codex', id: moved.id, reason: 'already_imported', sessionId }]);
  // Sessions imported before origins recorded the native id are matched through the thread.
  delete store.sessions.get(sessionId)!.origin!.nativeId;
  assert.equal((await svc.listSessions({ source: 'codex' })).sessions[0].importedAs, sessionId);

  // Claude: a rename far from the end of a long transcript is still the imported title.
  const base = { sessionId: 'cs-1', cwd: tmp };
  const rows: unknown[] = [{ ...base, type: 'user', uuid: 'u0', parentUuid: null, timestamp: T(0), message: { role: 'user', content: 'first prompt' } }, { type: 'custom-title', customTitle: 'Renamed chat', sessionId: 'cs-1' }];
  for (let i = 1; i <= 320; i++) rows.push({ ...base, type: i % 2 ? 'assistant' : 'user', uuid: `u${i}`, parentUuid: `u${i - 1}`, timestamp: T(i), message: i % 2 ? { id: `m${i}`, role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(400) }] } : { role: 'user', content: `prompt ${i}` } });
  write(path.join(home, '.claude', 'projects', '-p', 'cs-1.jsonl'), jsonl(rows));
  const c = (await svc.listSessions({ source: 'claude-code' })).sessions[0];
  const ri = await svc.importSessions({ sessions: [{ source: 'claude-code', id: c.id }] });
  assert.equal(ri.imported[0]?.title, 'Renamed chat', JSON.stringify(ri));
});

test('a client that goes away stops the import between conversations; what is done stays', async () => {
  const abortHome = path.join(tmp, 'abort-home');
  const env: ImportEnv = { home: abortHome, env: {} };
  const files: string[] = [];
  for (let n = 1; n <= 3; n++) {
    const ID = `01a00000-0000-7000-8000-00000000ab0${n}`;
    const file = path.join(abortHome, '.codex', 'sessions', '2026', '01', '02', `rollout-2026-01-02T10-0${n}-00-${ID}.jsonl`);
    write(file, jsonl([
      { timestamp: T(0), type: 'session_meta', payload: { id: ID, cwd: tmp } },
      { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `question ${n}` }] } },
      { timestamp: T(2), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'answer' }] } },
    ]));
    files.push(file);
  }
  const r = new Router();
  const svc = registerImportRoutes(r, { runtime, env });
  const ids = (await svc.listSessions({ source: 'codex' })).sessions.map((x) => x.id);
  assert.equal(ids.length, 3);
  const m = r.match('POST', '/api/import/sessions')!;
  const call = (res: EventEmitter) => m.route.handler({ body: { sessions: ids.map((id) => ({ source: 'codex', id })) }, res, params: m.params, query: new URLSearchParams() } as never) as Promise<{ imported: unknown[]; skipped: unknown[] }>;

  // The connection drops while the first conversation is being created.
  const gone = Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false });
  const off = store.bus.on((ev) => {
    if (ev.t !== 'session' || ev.op !== 'put' || gone.destroyed) return;
    gone.destroyed = true;
    gone.emit('close');
  });
  const cut = await call(gone);
  off();
  assert.equal(cut.imported.length, 1, 'the conversation under way is finished, the others are not started');

  // A client that stays gets the rest.
  const rest = await call(Object.assign(new EventEmitter(), { destroyed: false, writableEnded: false }));
  assert.equal(rest.imported.length, 2);
  assert.equal(rest.skipped.length, 1);

  // An upload whose client is already gone imports nothing.
  const none = await svc.importFile('rollout.jsonl', fs.readFileSync(files[0]), { duplicate: true, signal: AbortSignal.abort() });
  assert.deepEqual(none, { imported: [], skipped: [], failed: [] });
});
