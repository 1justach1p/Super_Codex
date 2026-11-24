// Regression tests for importer fixes: zstd bombs, upload detection, repeated call ids, moved
// files, Claude sidechains and slash commands, multi-frame rollouts, injected-tag heuristics,
// Codex patch / command records, titles, UTF-16 uploads, Windows env var names, and imports
// the client walked away from.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { parseUpload } from '../server/importers/files.ts';
import { registerImportRoutes } from '../server/importers/routes.ts';
import { ImportService } from '../server/importers/service.ts';
import { claudeMeta, parseClaudeLines } from '../server/importers/sources/claude.ts';
import { codexSegments, parseCodexLines } from '../server/importers/sources/codex.ts';
import { genericCall, genericResult } from '../server/importers/sources/common.ts';
import { parseKimiLines } from '../server/importers/sources/kimi.ts';
import type { ImportEnv, ParsedConversation } from '../server/importers/types.ts';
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
