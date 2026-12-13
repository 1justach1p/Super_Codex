// Conversation importers: every source parser, the neutral → Item / history converter, the index
// cache, id safety, dedupe and the file-import detectors. Synthetic fixtures only.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { after, before, test } from 'node:test';
import type { Item, ToolItem } from '../shared/types.ts';
import { HttpError } from '../server/util.ts';
import { Router } from '../server/http.ts';
import { dataDir, ensureDataDirs, setDataHome, threadDir } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { checkHistory, toHistory, toItems } from '../server/importers/convert.ts';
import { changeDiffs, editDiff, patchDiffs, unifiedToDiff } from '../server/importers/describe.ts';
import { parseUpload } from '../server/importers/files.ts';
import { registerImportRoutes } from '../server/importers/routes.ts';
import { ImportService, cwdKey } from '../server/importers/service.ts';
import type { ImportEnv, Importer, ParsedConversation } from '../server/importers/types.ts';
import { zstdDecompressAll } from '../server/importers/util.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIX = path.join(here, 'fixtures', 'importers');
let tmp: string;
let home: string;
let proj: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let svc: ImportService;
let env: ImportEnv;

const T = (s: number): string => new Date(Date.UTC(2026, 0, 2, 10, 0, 0) + s * 1000).toISOString();
const jsonl = (rows: unknown[]): string => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';
const write = (file: string, text: string | Buffer): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a9b80000000049454e44ae426082', 'hex').toString('base64');
const PATCH = '*** Begin Patch\n*** Update File: a.txt\n@@\n-old line\n+new line\n context\n*** Add File: b.txt\n+hello\n*** End Patch';

const CODEX_ID = '01a00000-0000-7000-8000-00000000c0de';
const CODEX_ZST_ID = '01a00000-0000-7000-8000-0000000000aa';
const CLAUDE_ID = '11111111-2222-4333-8444-555555555555';

function codexMain(cwd: string): unknown[] {
  return [
    { timestamp: T(0), type: 'session_meta', payload: { id: CODEX_ID, timestamp: T(0), cwd, originator: 'codex_cli_rs', source: 'cli', base_instructions: { text: 'x'.repeat(2000) } } },
    { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<permissions instructions>sandbox</permissions instructions>' }] } },
    { timestamp: T(1), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for x\n\nbe nice' }, { type: 'input_text', text: '<environment_context>\n  <cwd>x</cwd>\n</environment_context>' }] } },
    { timestamp: T(2), type: 'event_msg', payload: { type: 'task_started', turn_id: 't1', model_context_window: 272000 } },
    { timestamp: T(2), type: 'turn_context', payload: { turn_id: 't1', cwd, model: 'gpt-5.5' } },
    { timestamp: T(3), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '修复登录 bug please' }, { type: 'input_image', image_url: `data:image/png;base64,${PNG}` }], internal_chat_message_metadata_passthrough: { turn_id: 't1' } } },
    { timestamp: T(4), type: 'world_state', payload: { full: true, state: { huge: 'y'.repeat(5000) } } },
    { timestamp: T(4), type: 'response_item', payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Looking at the code' }], encrypted_content: 'enc' } },
    { timestamp: T(5), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'I will check the files.' }], phase: 'commentary' } },
    { timestamp: T(6), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'ls -la', workdir: cwd }), call_id: 'call_ls' } },
    { timestamp: T(7), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'call_ls', command: ['bash', '-lc', 'ls -la'], cwd, aggregated_output: 'a.txt\nb.txt\n', exit_code: 0, duration: { secs: 1, nanos: 500000000 }, status: 'completed' } } },
    { timestamp: T(7), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_ls', output: 'Chunk ID: 1\nWall time: 1.5 seconds\nProcess exited with code 0\nOriginal token count: 4\nOutput:\na.txt\nb.txt\n' } },
    { timestamp: T(8), type: 'response_item', payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_patch', input: PATCH } },
    { timestamp: T(9), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_patch', output: 'Success. Updated the following files:\nM a.txt\nA b.txt' } },
    { timestamp: T(9), type: 'response_item', payload: { type: 'function_call', name: 'update_plan', arguments: JSON.stringify({ plan: [{ step: 'Fix', status: 'completed' }, { step: 'Test', status: 'in_progress' }] }), call_id: 'call_plan' } },
    { timestamp: T(9), type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_plan', output: 'Plan updated' } },
    { timestamp: T(10), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Done: fixed.' }], phase: 'final_answer' } },
    { timestamp: T(10), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 150 }, last_token_usage: { input_tokens: 100, cached_input_tokens: 20, output_tokens: 50, reasoning_output_tokens: 5, total_tokens: 150 }, model_context_window: 272000 } } },
    { timestamp: T(10), type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: { total_tokens: 150 }, last_token_usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } } } },
    { timestamp: T(11), type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', duration_ms: 8000 } },
    { timestamp: T(20), type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
    { timestamp: T(21), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'run the tests' }], internal_chat_message_metadata_passthrough: { turn_id: 't2' } } },
    { timestamp: T(22), type: 'response_item', payload: { type: 'custom_tool_call', name: 'exec', call_id: 'call_exec', input: 'await tools.exec_command({cmd: "npm test"});\nawait tools.exec_command({cmd: "npm run lint"});' } },
    { timestamp: T(23), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd_a', command: 'npm test', aggregated_output: 'ok', exit_code: 0, status: 'completed' } } },
    { timestamp: T(24), type: 'event_msg', payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'cmd_b', command: 'npm run lint', aggregated_output: '1 error', exit_code: 1, status: 'completed' } } },
    { timestamp: T(25), type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call_exec', output: [{ type: 'input_text', text: 'Script completed\nOutput:\nok\n1 error' }] } },
    { timestamp: T(25), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'also check types' }], internal_chat_message_metadata_passthrough: { turn_id: 't2' } } },
    { timestamp: T(26), type: 'response_item', payload: { type: 'function_call', name: 'exec_command', arguments: JSON.stringify({ cmd: 'sleep 100' }), call_id: 'call_sleep' } },
    { timestamp: T(30), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't2', reason: 'interrupted' } },
  ];
}

function codexCompacted(cwd: string): unknown[] {
  return [
    { timestamp: T(100), type: 'session_meta', payload: { id: CODEX_ZST_ID, timestamp: T(100), cwd } },
    { timestamp: T(101), type: 'turn_context', payload: { cwd, model: 'gpt-5.4' } },
    { timestamp: T(101), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Compressed hello' }] } },
    { timestamp: T(102), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hi there' }] } },
    { timestamp: T(103), type: 'compacted', payload: { message: 'Summary of earlier work', replacement_history: [] } },
    { timestamp: T(104), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'continue' }] } },
    { timestamp: T(105), type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Continuing.' }] } },
  ];
}

function claudeLines(cwd: string): unknown[] {
  const base = { sessionId: CLAUDE_ID, cwd, version: '2.1.0' };
  const u = (uuid: string, parentUuid: string | null, content: unknown, s: number, extra: object = {}) => ({ ...base, type: 'user', uuid, parentUuid, timestamp: T(s), message: { role: 'user', content }, ...extra });
  const a = (uuid: string, parentUuid: string, id: string, content: unknown[], s: number) => ({ ...base, type: 'assistant', uuid, parentUuid, timestamp: T(s), message: { id, role: 'assistant', model: 'claude-opus-4-1', content, usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 0, output_tokens: 5 } } });
  const file = path.join(cwd, 'a.ts');
  return [
    { type: 'queue-operation', operation: 'enqueue', sessionId: CLAUDE_ID },
    u('u1', null, '<system-reminder>The user opened a.ts</system-reminder>\nFix the bug in a.ts', 1),
    { type: 'attachment', uuid: 'at1', parentUuid: 'u1', attachment: { type: 'hook' } },
    a('a1', 'at1', 'msg_1', [{ type: 'thinking', thinking: 'Let me look.' }], 2),
    a('a2', 'a1', 'msg_1', [{ type: 'tool_use', id: 'tu_edit', name: 'Edit', input: { file_path: file, old_string: 'a', new_string: 'b' } }], 3),
    a('a3', 'a2', 'msg_1', [{ type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: 'npm test' } }], 3),
    u('u2', 'a3', [{ type: 'tool_result', tool_use_id: 'tu_edit', content: 'edited' }], 4, { toolUseResult: { filePath: file, oldString: 'a', newString: 'b', structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] } }),
    u('u3', 'a3', [{ type: 'tool_result', tool_use_id: 'tu_bash', content: 'ok' }], 4, { toolUseResult: { stdout: 'ok', stderr: '', interrupted: false } }),
    a('a4', 'u2', 'msg_2', [{ type: 'tool_use', id: 'tu_todo', name: 'TodoWrite', input: { todos: [{ content: 'Fix', status: 'completed', activeForm: 'Fixing' }, { content: 'Test', status: 'in_progress', activeForm: 'Testing' }] } }], 5),
    u('u4', 'a4', [{ type: 'tool_result', tool_use_id: 'tu_todo', content: 'Todos updated' }], 6),
    a('a5', 'u4', 'msg_3', [{ type: 'text', text: 'All fixed.' }], 7),
    u('u5', 'a5', 'an abandoned prompt', 8),
    u('u6', 'a5', 'Now add tests', 9),
    { ...base, type: 'system', subtype: 'compact_boundary', uuid: 's1', parentUuid: null, logicalParentUuid: 'u6', timestamp: T(10), compactMetadata: { trigger: 'auto', pre_tokens: 1000 } },
    u('u7', 's1', 'Summary: tests pending', 11, { isCompactSummary: true }),
    u('u8', 'u7', [{ type: 'text', text: 'thanks' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG } }], 12),
    a('a6', 'u8', 'msg_4', [{ type: 'text', text: 'You are welcome' }], 13),
    { type: 'custom-title', customTitle: 'Login fix', sessionId: CLAUDE_ID },
    { type: 'api-request-blob', sessionId: CLAUDE_ID, hash: 'h', message: { content: 'z'.repeat(1000) } },
  ];
}

function zstdFramesOf(lines: unknown[]): Buffer {
  return Buffer.concat(lines.map((l) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(l) + '\n'))));
}

function buildHome(): void {
  // Codex
  const day = path.join(home, '.codex', 'sessions', '2026', '01', '02');
  write(path.join(day, `rollout-2026-01-02T10-00-00-${CODEX_ID}.jsonl`), jsonl(codexMain(proj)));
  write(path.join(day, `rollout-2026-01-02T11-00-00-${CODEX_ZST_ID}.jsonl.zst`), zlib.zstdCompressSync(Buffer.from(jsonl(codexCompacted(path.join(tmp, 'gone-folder'))))));
  write(path.join(day, 'rollout-2026-01-02T12-00-00-01a00000-0000-7000-8000-0000000000bb.jsonl'), jsonl([{ timestamp: T(200), type: 'session_meta', payload: { id: 'sub', cwd: proj, source: { subagent: { thread_spawn: { parent_thread_id: CODEX_ID } } } } }, { timestamp: T(201), type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'sub-agent work' }] } }]));
  write(path.join(home, '.codex', 'archived_sessions', 'rollout-2025-12-01T10-00-00-01a00000-0000-7000-8000-0000000000cc.jsonl'), jsonl([{ timestamp: '2025-12-01T10:00:00Z', type: 'session_meta', payload: { id: 'arch', cwd: proj } }, { timestamp: '2025-12-01T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'archived question' }] } }]));
  write(path.join(home, '.codex', 'session_index.jsonl'), jsonl([{ id: CODEX_ID, thread_name: 'Codex login fix', updated_at: T(30) }]));
  // Claude Code
  const slug = path.join(home, '.claude', 'projects', '-tmp-proj');
  write(path.join(slug, `${CLAUDE_ID}.jsonl`), jsonl(claudeLines(proj)));
  write(path.join(slug, CLAUDE_ID, 'subagents', 'agent-1.jsonl'), jsonl([{ type: 'user', isSidechain: true, sessionId: CLAUDE_ID, uuid: 'x', message: { role: 'user', content: 'sub' } }]));
  // Gemini CLI
  const gdir = path.join(home, '.gemini', 'tmp', 'abc123');
  write(path.join(gdir, '.project_root'), proj);
  write(
    path.join(gdir, 'chats', 'session-2026-01-02T10-00-g1.json'),
    JSON.stringify({
      sessionId: 'gem-1',
      startTime: T(0),
      lastUpdated: T(9),
      messages: [
        { id: 'm0', type: 'user', timestamp: T(0), content: '/about' },
        { id: 'm1', type: 'user', timestamp: T(1), content: [{ text: 'Rename foo to bar' }] },
        { id: 'm2', type: 'gemini', timestamp: T(2), model: 'gemini-2.5-pro', content: 'Renaming.', thoughts: [{ subject: 'Plan', description: 'Use replace' }], tokens: { input: 50, output: 10, cached: 5, thoughts: 3 }, toolCalls: [{ id: 'rc1', name: 'replace', args: { file_path: path.join(proj, 'x.ts'), old_string: 'foo', new_string: 'bar' }, status: 'success', result: [{ functionResponse: { id: 'rc1', name: 'replace', response: { output: 'Replaced 1 occurrence' } } }], resultDisplay: { fileDiff: '--- x.ts\n+++ x.ts\n@@ -1 +1 @@\n-foo\n+bar\n', fileName: 'x.ts', originalContent: 'foo', newContent: 'bar' } }, { id: 'sh1', name: 'run_shell_command', args: { command: 'npm test' }, status: 'error', result: [{ functionResponse: { id: 'sh1', name: 'run_shell_command', response: { error: 'Exit code: 1' } } }] }] },
        { id: 'm3', type: 'gemini', timestamp: T(3), content: 'Done.' },
      ],
    }),
  );
  // Kimi Code (with a branch switch: the second prompt was undone)
  const kdir = path.join(home, '.kimi-code', 'sessions', 'wd_proj_1', 'ks-1');
  write(path.join(kdir, 'state.json'), JSON.stringify({ id: 'ks-1', title: 'Kimi task', cwd: proj, createdAt: Date.parse(T(0)), updatedAt: Date.parse(T(9)), lastPrompt: 'list files' }));
  const kuser = (text: string, s: number) => ({ type: 'agent.message.appended', time: Date.parse(T(s)), message: { message: { role: 'user', content: [{ type: 'text', text }] }, meta: { source: 'input', origin: { kind: 'user' } } } });
  const krows: any[] = [
    { type: 'metadata', protocol_version: '1.5' },
    { type: 'agent.turn.started', turnId: 1, time: Date.parse(T(1)) },
    kuser('list files', 1),
    { type: 'llm.request', kind: 'loop', model: 'kimi-k2', time: Date.parse(T(1)) },
    { type: 'agent.message.appended', time: Date.parse(T(2)), message: { message: { role: 'assistant', content: [{ type: 'think', think: 'easy' }, { type: 'text', text: 'Listing.' }], toolCalls: [{ type: 'function', id: 'Bash:0', name: 'Bash', arguments: '{"command":"ls"}' }] }, meta: { model: { model: 'agent-loop' } } } },
    { type: 'context.append_loop_event', event: { type: 'tool.result', toolCallId: 'Bash:0', result: { output: 'a\nb', durationMs: 12 } } },
    { type: 'agent.message.appended', time: Date.parse(T(3)), message: { message: { role: 'tool', toolCallId: 'Bash:0', content: [{ type: 'text', text: 'a\nb' }] } } },
    { type: 'usage.record', usage: { inputOther: 5, output: 7, inputCacheRead: 3, inputCacheCreation: 0 } },
    { type: 'agent.message.appended', time: Date.parse(T(4)), message: { message: { role: 'assistant', content: [{ type: 'text', text: 'Two files.' }] } } },
    { type: 'agent.turn.ended', turnId: 1, outcome: 'done', time: Date.parse(T(5)) },
    { type: 'agent.message.appended', time: Date.parse(T(6)), message: { message: { role: 'user', content: [{ type: 'text', text: 'background done' }] }, meta: { source: 'notify' } } },
  ];
  const keep = krows.length;
  krows.push(kuser('undone prompt', 7), { type: 'agent.switched', branch: 'b1', base: { branch: 'main', line: keep } }, kuser('replacement prompt', 8));
  write(path.join(kdir, 'agents', 'main', 'wire.jsonl'), jsonl(krows));
  write(path.join(home, '.kimi-code', 'sessions', 'wd_proj_1', 'ks-child', 'state.json'), JSON.stringify({ title: 'child', custom: { session_kind: 'child' } }));
  write(path.join(home, '.kimi-code', 'sessions', 'wd_proj_1', 'ks-child', 'agents', 'main', 'wire.jsonl'), jsonl([kuser('child work', 1)]));
  // opencode (SQLite, V2 schema)
  const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite');
  const dbFile = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const db = new sqlite.DatabaseSync(dbFile);
  db.exec('CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, directory TEXT NOT NULL, time_created INTEGER, time_updated INTEGER, time_archived INTEGER)');
  db.exec('CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, seq INTEGER NOT NULL, time_created INTEGER, time_updated INTEGER, data TEXT NOT NULL)');
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)').run('ses_main', null, 'Opencode refactor', proj, Date.parse(T(0)), Date.parse(T(5)), null);
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?, ?)').run('ses_child', 'ses_main', 'child', proj, Date.parse(T(0)), Date.parse(T(5)), null);
  const ins = db.prepare('INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)');
  ins.run('m1', 'ses_main', 'system', 1, Date.parse(T(0)), Date.parse(T(0)), JSON.stringify({ text: 'system prompt' }));
  ins.run('m2', 'ses_main', 'user', 2, Date.parse(T(1)), Date.parse(T(1)), JSON.stringify({ text: 'Refactor util', time: { created: Date.parse(T(1)) }, files: [] }));
  ins.run('m3', 'ses_main', 'assistant', 3, Date.parse(T(2)), Date.parse(T(3)), JSON.stringify({ model: { id: 'claude-sonnet-4-5' }, tokens: { input: 10, output: 20, cache: { read: 1, write: 0 } }, content: [{ type: 'reasoning', text: 'think' }, { type: 'tool', id: 'oc1', name: 'edit', state: { status: 'completed', input: { path: path.join(proj, 'u.ts'), oldString: 'x', newString: 'y' }, content: [{ type: 'text', text: 'Edit applied' }] } }, { type: 'tool', id: 'oc2', name: 'shell', state: { status: 'error', input: { command: 'make' }, content: [{ type: 'text', text: 'make: fail' }], metadata: { exit: 2 } } }, { type: 'text', text: 'Refactored.' }] }));
  ins.run('m4', 'ses_main', 'idle', 4, Date.parse(T(4)), Date.parse(T(4)), JSON.stringify({ outcome: 'completed' }));
  db.close();
  // dsh (multi-frame zstd)
  write(
    path.join(home, '.dsh', 'sessions', '--tmp-proj--', 'session-d1', 'session.v4.jsonl.zstd'),
    zstdFramesOf([
      { type: 'session', version: 4, id: 'session-d1', createdAt: Date.parse(T(0)), cwd: proj },
      { type: 'turn/start', seq: 1, time: Date.parse(T(1)), data: { turn: 1 } },
      { type: 'user/message', seq: 2, time: Date.parse(T(1)), data: { content: [{ type: 'text', text: 'time ctx' }], source: { kind: 'time-context' }, role: 'user', id: 'x0' } },
      { type: 'user/message', seq: 3, time: Date.parse(T(1)), data: { content: [{ type: 'text', text: 'Write hello.txt' }], source: { kind: 'user' }, role: 'user', id: 'x1' } },
      { type: 'assistant/message', seq: 4, time: Date.parse(T(2)), data: { message: { role: 'assistant', content: [{ type: 'reasoning', text: 'ok' }, { type: 'tool-call', id: 'w1', name: 'write', arguments: JSON.stringify({ file_path: path.join(proj, 'hello.txt'), content: 'hi\n' }) }], source: { model: 'deepseek-v4' }, id: 'x2' }, usage: { inputTokens: 9, outputTokens: 3 } } },
      { type: 'tool/result', seq: 5, time: Date.parse(T(3)), data: { message: { role: 'tool', toolCallId: 'w1', content: [{ type: 'text', text: 'Wrote 1 line' }], isError: false, id: 'x3' } } },
      { type: 'assistant/message', seq: 6, time: Date.parse(T(4)), data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Written.' }], id: 'x4' } } },
      { type: 'turn/end', seq: 7, time: Date.parse(T(5)), data: { turn: 1, reason: { kind: 'completed' } } },
      { type: 'session/title', seq: 8, time: Date.parse(T(5)), data: { title: 'Hello file' } },
    ]),
  );
  write(path.join(home, '.dsh', 'sessions', '--tmp-proj--', 'sub-1', 'session.v1.jsonl'), jsonl([{ type: 'session', id: 'sub-1', origin: 'subagent', delegationDepth: 1, cwd: proj }]));
  // Copilot CLI
  const cdir = path.join(home, '.copilot', 'session-state', 'cp-1');
  write(path.join(cdir, 'workspace.yaml'), `id: cp-1\ncwd: ${proj}\nname: Copilot chore\n`);
  write(
    path.join(cdir, 'events.jsonl'),
    jsonl([
      { type: 'session.start', timestamp: T(0), data: { sessionId: 'cp-1', context: { cwd: proj } } },
      { type: 'user.message', timestamp: T(1), data: { content: 'Bump version' } },
      { type: 'assistant.message', timestamp: T(2), data: { content: 'Bumping.', model: 'gpt-5', toolRequests: [{ toolCallId: 'r1', name: 'report_intent', arguments: {} }, { toolCallId: 'b1', name: 'bash', arguments: { command: 'npm version patch' } }] } },
      { type: 'tool.execution_complete', timestamp: T(3), data: { toolCallId: 'b1', success: true, result: { content: 'v1.0.1' } } },
      { type: 'assistant.message', timestamp: T(4), data: { content: 'Bumped to v1.0.1.' } },
    ]),
  );
  // Pi (tree with an abandoned branch)
  write(
    path.join(home, '.pi', 'agent', 'sessions', '--tmp-proj--', '2026-01-02_pi-1.jsonl'),
    jsonl([
      { type: 'session', version: 3, id: 'pi-1', cwd: proj, timestamp: T(0) },
      { type: 'model_change', id: 'mc', parentId: null, provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
      { type: 'message', id: 'u1', parentId: 'mc', message: { role: 'user', content: [{ type: 'text', text: 'run pwd' }], timestamp: Date.parse(T(1)) } },
      { type: 'message', id: 'dead', parentId: 'u1', message: { role: 'assistant', content: 'abandoned' } },
      { type: 'message', id: 'a1', parentId: 'u1', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'pwd' } }], stopReason: 'toolUse', usage: { input: 5, output: 2 } } },
      { type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: '/work' }], isError: false } },
      { type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', content: [{ type: 'text', text: 'You are in /work.' }], stopReason: 'stop' } },
    ]),
  );
  // Qwen Code (ChatRecord JSONL)
  write(
    path.join(home, '.qwen', 'projects', '-tmp-proj', 'chats', 'q1.jsonl'),
    jsonl([
      { uuid: 'q1', parentUuid: null, sessionId: 'qs-1', timestamp: T(1), type: 'user', cwd: proj, message: { role: 'user', parts: [{ text: 'Explain main.go' }] } },
      { uuid: 'q2', parentUuid: 'q1', sessionId: 'qs-1', timestamp: T(2), type: 'assistant', model: 'qwen3-coder', message: { role: 'model', parts: [{ text: 'thinking', thought: true }, { functionCall: { id: 'f1', name: 'read_file', args: { absolute_path: path.join(proj, 'main.go') } } }] }, usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 4 } },
      { uuid: 'q3', parentUuid: 'q2', sessionId: 'qs-1', timestamp: T(3), type: 'tool_result', message: { role: 'user', parts: [{ functionResponse: { id: 'f1', name: 'read_file', response: { output: 'package main' } } }] }, toolCallResult: { callId: 'f1', status: 'success' } },
      { uuid: 'q4', parentUuid: 'q3', sessionId: 'qs-1', timestamp: T(4), type: 'assistant', message: { role: 'model', parts: [{ text: 'It is a Go entry point.' }] } },
    ]),
  );
  // Grok Build
  const gb = path.join(home, '.grok', 'sessions', 'proj', 'g-1');
  write(path.join(gb, 'summary.json'), JSON.stringify({ info: { id: 'g-1', cwd: proj }, generated_title: 'Grok session', created_at: T(0), last_active_at: T(3) }));
  write(path.join(gb, 'chat_history.jsonl'), jsonl([{ type: 'system', content: 'sys' }, { type: 'user', content: 'Hi grok', timestamp: T(1) }, { type: 'assistant', content: '', tool_calls: [{ id: 'gc1', function: { name: 'grep', arguments: '{"pattern":"TODO"}' } }], timestamp: T(2) }, { type: 'tool', tool_call_id: 'gc1', content: 'a.ts:1: TODO', timestamp: T(2) }, { type: 'assistant', content: 'One TODO.', timestamp: T(3) }]));
}

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-import-'));
  home = path.join(tmp, 'userhome');
  proj = path.join(tmp, 'project');
  fs.mkdirSync(proj, { recursive: true });
  setDataHome(path.join(tmp, 'data'));
  ensureDataDirs();
  store = new Store();
  store.load();
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  buildHome();
  env = { home, env: {} };
  svc = new ImportService(runtime, { env });
});

after(async () => {
  await svc.flush();
  await store.flush();
  await registry.flush();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const list = (source: string, extra: { q?: string; cwd?: string; offset?: number; limit?: number } = {}) => svc.listSessions({ source, ...extra });
const firstId = async (source: string): Promise<string> => (await list(source)).sessions[0].id;
const tools = (items: Item[]): ToolItem[] => items.filter((i): i is ToolItem => i.type === 'tool');

async function loadConv(source: string, id: string): Promise<ParsedConversation> {
  const e = await svc.resolve(source, id);
  return e.importer.load(env, e.cand);
}

function assertConv(conv: ParsedConversation): Item[] {
  let k = 0;
  const items = toItems(conv, { threadId: 'th_t', newId: (p) => `${p}_${++k}` });
  const hist = toHistory(conv, { protocol: conv.protocol, providerId: 'import:test' });
  assert.deepEqual(checkHistory(hist), []);
  for (const it of tools(items)) {
    assert.ok(it.title, `tool ${it.name} has a title`);
    assert.ok(it.input !== undefined, `tool ${it.name} has an input`);
  }
  // Every turn ends with exactly one turn_end, and every item of a turn shares its id.
  const ends = items.filter((i) => i.type === 'turn_end');
  assert.equal(new Set(items.map((i) => i.turnId)).size, ends.length);
  return items;
}

test('sources report availability and counts', async () => {
  const sources = await svc.sources();
  const ids = sources.map((s) => s.id);
  for (const id of ['codex', 'claude-code', 'gemini-cli', 'kimi-code', 'opencode', 'qwen-code', 'dsh', 'copilot-cli', 'pi', 'grok-build']) assert.ok(ids.includes(id), id);
  assert.ok(sources.every((s) => s.available));
  await list('codex');
  const again = await svc.sources();
  assert.equal(again.find((s) => s.id === 'codex')!.count, 3);
});

test('codex: listing skips sub-agents, marks archived, uses thread names, filters', async () => {
  const page = await list('codex');
  assert.equal(page.total, 3);
  const main = page.sessions.find((s) => s.title === 'Codex login fix')!;
  assert.ok(main, 'thread name from session_index.jsonl');
  assert.equal(main.cwd, proj);
  assert.equal(main.model, 'gpt-5.5');
  assert.equal(main.preview, '修复登录 bug please');
  assert.ok(page.sessions.some((s) => s.archived && s.title === 'archived question'));
  assert.ok(page.sessions.every((s) => !s.title.includes('sub-agent')));
  assert.equal((await list('codex', { q: '登录' })).total, 1);
  assert.equal((await list('codex', { q: 'GPT-5.4' })).total, 1);
  assert.equal((await list('codex', { cwd: proj.toUpperCase() })).total, process.platform === 'win32' ? 2 : 0);
  assert.equal((await list('codex', { cwd: proj })).total, 2);
  assert.equal((await list('codex', { limit: 1, offset: 1 })).sessions.length, 1);
  assert.ok(page.folders.some((f) => cwdKey(f.cwd) === cwdKey(proj) && f.count === 2));
});

test('codex: transcript items mirror live Codex rows', async () => {
  const id = (await list('codex', { q: 'login' })).sessions[0].id;
  const items = assertConv(await loadConv('codex', id));
  const users = items.filter((i) => i.type === 'user');
  assert.equal(users.length, 3, 'injected AGENTS.md / environment context dropped');
  assert.equal(users[0].type === 'user' && users[0].text, '修复登录 bug please');
  assert.ok(users[2].type === 'user' && users[2].steered, 'message typed during the turn');
  const ts = tools(items);
  const ls = ts.find((t) => t.name === 'shell' || t.name === 'exec_command')!;
  assert.equal(ls.kind, 'shell');
  assert.equal(ls.title, 'ls -la');
  assert.equal(ls.exitCode, 0);
  assert.equal(ls.durationMs, 1500);
  assert.equal(ls.output, 'a.txt\nb.txt\n');
  const patch = ts.find((t) => t.kind === 'patch')!;
  assert.equal(patch.title, 'a.txt, b.txt');
  assert.equal(typeof patch.input, 'string', 'free-form input kept raw');
  assert.equal(patch.diffs?.length, 2);
  assert.equal(patch.diffs![0].added, 1);
  assert.equal(patch.diffs![0].removed, 1);
  assert.equal(patch.diffs![1].kind, 'add');
  assert.ok(!ts.some((t) => t.name === 'update_plan'), 'plan updates are todo items, not rows');
  const todo = items.find((i) => i.type === 'todo');
  assert.ok(todo && todo.type === 'todo' && todo.todos[1].status === 'in_progress');
  const npm = ts.filter((t) => /^npm /.test(t.title));
  assert.deepEqual(npm.map((t) => [t.title, t.status, t.exitCode]), [['npm test', 'completed', 0], ['npm run lint', 'failed', 1]]);
  const sleep = ts.find((t) => t.title === 'sleep 100')!;
  assert.equal(sleep.status, 'cancelled');
  const assistants = items.filter((i) => i.type === 'assistant');
  assert.deepEqual(assistants.map((a) => a.type === 'assistant' && a.phase), ['commentary', 'final']);
  const ends = items.filter((i) => i.type === 'turn_end');
  assert.deepEqual(ends.map((e) => e.type === 'turn_end' && e.status), ['completed', 'interrupted']);
  const e1 = ends[0];
  assert.ok(e1.type === 'turn_end' && e1.durationMs === 8000 && e1.model === 'gpt-5.5');
  assert.ok(e1.type === 'turn_end' && e1.usage?.inputTokens === 100 && e1.usage.cachedTokens === 20, 'repeated token counts are not double-counted');
  assert.equal(items.find((i) => i.type === 'reasoning')?.type === 'reasoning' && (items.find((i) => i.type === 'reasoning') as { text: string }).text, 'Looking at the code');
  assert.equal(users[0].ts, Date.parse(T(3)), 'original timestamps kept');
});

test('codex: model history pairs every call with one result', async () => {
  const id = (await list('codex', { q: 'login' })).sessions[0].id;
  const conv = await loadConv('codex', id);
  const h = toHistory(conv, { protocol: 'openai-responses', providerId: 'import:codex' });
  assert.deepEqual(checkHistory(h), []);
  assert.equal(h[0].role, 'user');
  const calls = h.flatMap((m) => (m.role === 'assistant' ? m.parts.filter((p) => p.t === 'tool_call') : []));
  assert.deepEqual(calls.map((c) => c.t === 'tool_call' && c.name), ['exec_command', 'apply_patch', 'update_plan', 'exec', 'exec_command']);
  const patch = calls[1];
  assert.ok(patch.t === 'tool_call' && patch.custom && patch.input === PATCH);
  const sleep = h.find((m) => m.role === 'tool' && m.callId === 'call_sleep');
  assert.ok(sleep && sleep.role === 'tool' && sleep.isError, 'interrupted call gets a synthetic result');
  assert.ok(h.every((m) => m.role !== 'assistant' || (m.origin.providerId === 'import:codex' && m.origin.protocol === 'openai-responses')));
  assert.ok(!JSON.stringify(h).includes('Looking at the code'), 'no reasoning in history');
});

test('codex: .jsonl.zst rollouts and compaction', async () => {
  const s = (await list('codex', { q: 'compressed' })).sessions[0];
  assert.ok(s, 'zstd rollout listed');
  const conv = await loadConv('codex', s.id);
  const items = assertConv(conv);
  const comp = items.find((i) => i.type === 'compaction');
  assert.ok(comp && comp.type === 'compaction' && comp.summary === 'Summary of earlier work');
  const h = toHistory(conv, { protocol: 'openai-responses', providerId: 'x' });
  assert.equal(h.length, 2, 'history restarts from the summary');
  assert.ok(h[0].role === 'user' && JSON.stringify(h[0]).includes('Summary of earlier work') && JSON.stringify(h[0]).includes('continue'));
});

test('claude code: active branch, sidechains, diffs, todos, compaction', async () => {
  const page = await list('claude-code');
  assert.equal(page.total, 1, 'sub-agent logs are not listed');
  const s = page.sessions[0];
  assert.equal(s.title, 'Login fix');
  assert.equal(s.cwd, proj);
  assert.equal(s.model, 'claude-opus-4-1');
  const conv = await loadConv('claude-code', s.id);
  assert.equal(conv.nativeId, CLAUDE_ID);
  const items = assertConv(conv);
  const users = items.filter((i) => i.type === 'user').map((i) => i.type === 'user' && i.text);
  assert.deepEqual(users, ['Fix the bug in a.ts', 'Now add tests', 'thanks'], 'reminders stripped, abandoned prompt and summary left out');
  const ts = tools(items);
  const edit = ts.find((t) => t.name === 'Edit')!;
  assert.equal(edit.kind, 'edit');
  assert.equal(edit.title, 'a.ts');
  assert.equal(edit.diffs?.[0].added, 1);
  const bash = ts.find((t) => t.name === 'Bash')!;
  assert.equal(bash.status, 'completed', 'parallel result written off the main path is folded back');
  assert.equal(bash.exitCode, 0);
  assert.equal(bash.output, 'ok');
  assert.ok(items.some((i) => i.type === 'todo'));
  const comp = items.find((i) => i.type === 'compaction');
  assert.ok(comp && comp.type === 'compaction' && comp.summary === 'Summary: tests pending');
  const end = items.find((i) => i.type === 'turn_end');
  assert.ok(end && end.type === 'turn_end' && end.usage?.inputTokens === 330 && end.usage.outputTokens === 15, 'usage counted once per API message');
  const h = toHistory(conv, { protocol: 'anthropic', providerId: 'import:claude-code' });
  assert.ok(h[0].role === 'user' && JSON.stringify(h[0]).includes('Summary: tests pending'));
});

test('gemini cli, kimi code, opencode, dsh, copilot, pi, qwen, grok parse into rows', async () => {
  const check = async (source: string, fn: (items: Item[], conv: ParsedConversation) => void) => {
    const page = await list(source);
    assert.equal(page.total, 1, `${source}: one conversation listed`);
    const conv = await loadConv(source, page.sessions[0].id);
    fn(assertConv(conv), conv);
    return page.sessions[0];
  };
  const g = await check('gemini-cli', (items, conv) => {
    assert.equal(conv.cwd, proj);
    assert.equal(conv.protocol, 'gemini');
    assert.deepEqual(items.filter((i) => i.type === 'user').map((i) => i.type === 'user' && i.text), ['Rename foo to bar'], 'slash commands dropped');
    const r = tools(items).find((t) => t.name === 'replace')!;
    assert.equal(r.kind, 'edit');
    assert.equal(r.diffs?.[0].added, 1);
    assert.equal(tools(items).find((t) => t.name === 'run_shell_command')!.status, 'failed');
    assert.ok(items.some((i) => i.type === 'reasoning' && i.text.includes('Use replace')));
  });
  assert.equal(g.title, 'Rename foo to bar');
  const k = await check('kimi-code', (items) => {
    assert.deepEqual(items.filter((i) => i.type === 'user').map((i) => i.type === 'user' && i.text), ['list files', 'replacement prompt'], 'notifications and undone branches dropped');
    const b = tools(items)[0];
    assert.equal(b.kind, 'shell');
    assert.equal(b.title, 'ls');
    assert.equal(b.durationMs, 12);
  });
  assert.equal(k.title, 'Kimi task');
  await check('opencode', (items) => {
    const t = tools(items);
    assert.equal(t[0].kind, 'edit');
    assert.equal(t[0].diffs?.length, 1);
    assert.equal(t[1].status, 'failed');
    assert.equal(t[1].exitCode, 2);
    assert.ok(!items.some((i) => i.type === 'user' && i.text.includes('system prompt')));
  });
  await check('dsh', (items) => {
    assert.deepEqual(items.filter((i) => i.type === 'user').map((i) => i.type === 'user' && i.text), ['Write hello.txt']);
    assert.equal(tools(items)[0].kind, 'write');
  });
  assert.equal((await list('dsh')).sessions[0].title, 'Hello file');
  await check('copilot-cli', (items) => {
    assert.deepEqual(tools(items).map((t) => t.title), ['npm version patch'], 'report_intent hidden');
  });
  await check('pi', (items) => {
    assert.ok(!items.some((i) => i.type === 'assistant' && i.text === 'abandoned'));
    assert.equal(tools(items)[0].output, '/work');
  });
  await check('qwen-code', (items) => {
    assert.equal(tools(items)[0].kind, 'read');
    assert.equal(tools(items)[0].output, 'package main');
  });
  await check('grok-build', (items) => {
    assert.equal(tools(items)[0].kind, 'search');
  });
});

test('index cache: metadata is reused until the file changes, and persisted', async () => {
  // Earlier scans may or may not have hit the index's 1-second debounce on this machine.
  // Start deterministically cold for this parser version, then exercise both cache layers.
  await svc.flush();
  let reads = 0;
  const counting = (imp: Importer): Importer => ({ ...imp, version: imp.version + 1, meta: (e, c) => (reads++, imp.meta(e, c)) });
  const imps = svc.importers.map(counting);
  const a = new ImportService(runtime, { env, importers: imps });
  await a.scan(imps[0], true);
  const first = reads;
  assert.ok(first >= 4);
  await a.scan(imps[0], true);
  assert.equal(reads, first, 'unchanged files are not read again');
  const file = path.join(home, '.codex', 'archived_sessions', 'rollout-2025-12-01T10-00-00-01a00000-0000-7000-8000-0000000000cc.jsonl');
  fs.appendFileSync(file, JSON.stringify({ timestamp: '2025-12-01T10:01:00Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'late' }] } }) + '\n');
  await a.scan(imps[0], true);
  assert.equal(reads, first + 1, 'only the changed file is read again');
  await a.flush();
  const saved = JSON.parse(fs.readFileSync(dataDir('import-index.json'), 'utf8'));
  assert.ok(Object.keys(saved.sources.codex).length >= 4);
  const b = new ImportService(runtime, { env, importers: imps });
  await b.scan(imps[0], true);
  assert.equal(reads, first + 1, 'a new process starts from the persisted index');
});

test('ids are opaque and never resolved as paths', async () => {
  const id = await firstId('codex');
  assert.match(id, /^[\w-]{20,}$/);
  assert.ok(!id.includes(path.sep));
  for (const bad of ['../../etc/passwd', '..%2F..%2Fsecret', path.join(home, '.codex', 'auth.json'), 'AAAAAAAAAAAAAAAAAAAAAAAA']) {
    await assert.rejects(svc.preview('codex', bad), (e: unknown) => e instanceof HttpError && e.status === 404);
  }
  await assert.rejects(svc.preview('nope', id), (e: unknown) => e instanceof HttpError && e.status === 404);
  const r = await svc.importSessions({ sessions: [{ source: 'codex', id: '../../x' }] });
  assert.equal(r.failed.length, 1);
});

test('preview caps long transcripts', async () => {
  const id = (await list('codex', { q: 'login' })).sessions[0].id;
  const pv = await svc.preview('codex', id);
  assert.equal(pv.truncated, false);
  assert.equal(pv.items.length, pv.totalItems);
  assert.ok(pv.items.every((i) => i.threadId === 'th_preview'));
});

test('importing creates a continuable session and dedupes by origin', async () => {
  const s = (await list('codex', { q: 'login' })).sessions[0];
  const r = await svc.importSessions({ sessions: [{ source: 'codex', id: s.id }] });
  assert.equal(r.imported.length, 1, JSON.stringify(r.failed));
  const { sessionId, threadId, workspaceId } = r.imported[0];
  const se = store.sessions.get(sessionId)!;
  assert.equal(se.origin?.source, 'codex');
  assert.equal(se.origin?.id, s.id);
  assert.equal(se.title, 'Codex login fix');
  assert.ok(se.titleLocked);
  assert.equal(se.createdAt, Date.parse(T(0)));
  assert.equal(store.workspaces.get(workspaceId)!.path, path.resolve(proj), 'workspace of the working folder');
  const th = store.threads.get(threadId)!;
  assert.deepEqual(th.engineState, { imported: { source: 'codex', id: s.id, nativeId: CODEX_ID, path: path.join(home, '.codex', 'sessions', '2026', '01', '02', `rollout-2026-01-02T10-00-00-${CODEX_ID}.jsonl`), cwd: proj } });
  assert.equal(th.stats.turns, 2);
  assert.equal(th.stats.added, 2);
  assert.equal(th.stats.inputTokens, 100);
  assert.equal(th.permissionMode, store.settings.defaultPermissionMode);
  const lines = fs.readFileSync(path.join(threadDir(threadId), 'history.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.ok(Array.isArray(rec.reset) && rec.reset.length > 3);
  assert.deepEqual(checkHistory(rec.reset), []);
  const items = await store.getItems(threadId);
  const user = items.find((i) => i.type === 'user');
  assert.ok(user?.type === 'user' && user.attachments?.length === 1, 'inline image stored as an attachment');
  const att = user.type === 'user' ? user.attachments![0] : undefined;
  assert.ok(att?.path && fs.existsSync(att.path) && att.url?.startsWith('/api/attachments/at_'));
  assert.ok(JSON.stringify(rec.reset[0]).includes('"t":"image"'), 'the image is part of the model history');
  // Listing shows it as imported; a second import is skipped unless duplicated.
  assert.equal((await list('codex', { q: 'login' })).sessions[0].importedAs, sessionId);
  const again = await svc.importSessions({ sessions: [{ source: 'codex', id: s.id }] });
  assert.deepEqual(again.skipped, [{ source: 'codex', id: s.id, reason: 'already_imported', sessionId }]);
  const dup = await svc.importSessions({ sessions: [{ source: 'codex', id: s.id }], duplicate: true });
  assert.equal(dup.imported.length, 1);
  assert.notEqual(dup.imported[0].sessionId, sessionId);
});

test('conversations whose folder is gone go to a workspace named after the source', async () => {
  const s = (await list('codex', { q: 'compressed' })).sessions[0];
  const r = await svc.importSessions({ sessions: [{ source: 'codex', id: s.id }] });
  const ws = store.workspaces.get(r.imported[0].workspaceId)!;
  assert.equal(ws.path, path.resolve(dataDir('imported', 'codex')));
  assert.equal(ws.name, 'Codex (imported)');
  const ws2 = store.createWorkspace(path.join(tmp, 'project'), 'P');
  const one = (await list('claude-code')).sessions[0];
  const r2 = await svc.importSessions({ sessions: [{ source: 'claude-code', id: one.id }], target: 'workspace', workspaceId: ws2.id });
  assert.equal(r2.imported[0].workspaceId, ws2.id);
  await assert.rejects(async () => svc.importSessions({ sessions: [], target: 'workspace' }), (e: unknown) => e instanceof HttpError && e.status === 400);
});

test('every listed conversation of every source imports with valid history', async () => {
  for (const imp of svc.importers) {
    const page = await list(imp.id, { limit: 200 });
    const r = await svc.importSessions({ sessions: page.sessions.map((s) => ({ source: imp.id, id: s.id })), duplicate: true });
    assert.deepEqual(r.failed, [], imp.id);
    for (const x of r.imported) {
      const rec = JSON.parse(fs.readFileSync(path.join(threadDir(x.threadId), 'history.jsonl'), 'utf8'));
      assert.deepEqual(checkHistory(rec.reset), [], imp.id);
      const th = store.threads.get(x.threadId)!;
      assert.equal((th.engineState as any).imported.source, imp.id);
    }
  }
});

test('diff helpers build unified diffs from patches and edits', () => {
  const hunk = '@@ -1 +1 @@\n--- heading\n+++ replacement\n';
  const imported = changeDiffs({ 't.md': { type: 'update', unified_diff: hunk }, 'new.txt': { type: 'add', content: '+++ first\n--- second' } });
  assert.deepEqual(imported.map((d) => [d.added, d.removed]), [[1, 1], [2, 0]]);
  assert.equal(unifiedToDiff('t.md', hunk).removed, 1);
  const d = patchDiffs(PATCH);
  assert.equal(d.length, 2);
  assert.match(d[0].diff, /^--- a\.txt\n\+\+\+ a\.txt\n@@ -1,2 \+1,2 @@/);
  assert.match(d[0].diff, /\n-old line\n\+new line\n context\n/);
  assert.equal(d[1].kind, 'add');
  assert.deepEqual(patchDiffs('not a patch'), []);
  const moved = patchDiffs('*** Begin Patch\n*** Update File: x.ts\n*** Move to: y.ts\n@@\n-a\n+b\n*** End Patch');
  assert.equal(moved[0].kind, 'move');
  assert.equal(moved[0].movedFrom, 'x.ts');
  const e = editDiff('f.ts', [{ old: 'one\ntwo', new: 'one\nTWO' }, { old: 'x', new: 'y' }])!;
  assert.equal(e.added, 2);
  assert.equal(e.removed, 2);
});

test('converter: output caps, synthetic results, first message is the user', () => {
  const big = 'x'.repeat(50_000);
  const conv: ParsedConversation = {
    session: { source: 't', id: 'x', title: 't', updatedAt: 1 },
    protocol: 'openai-chat',
    turns: [
      { events: [{ t: 'assistant', text: 'orphan before any user' }] },
      { user: { text: 'go' }, events: [{ t: 'tool', tool: { callId: 'c:1', name: 'collab::send message', args: {}, kind: 'shell', title: 'big', output: big } }, { t: 'tool', tool: { callId: 'c:1', name: 'x', args: {}, unresolved: true } }, { t: 'tool', tool: { callId: 'v', name: 'web', visibleOnly: true, kind: 'web_search', title: 'q' } }] },
    ],
  };
  let k = 0;
  const items = toItems(conv, { threadId: 't', newId: (p) => `${p}${++k}` });
  const t = tools(items);
  assert.equal(t[0].output!.length <= 20_100, true);
  assert.equal(t[0].outputTruncated, true);
  assert.equal(t[1].status, 'cancelled');
  assert.equal(t.length, 3);
  const h = toHistory(conv, { protocol: 'anthropic', providerId: 'p' });
  assert.deepEqual(checkHistory(h), []);
  assert.equal(h[0].role, 'user');
  const calls = h[1].role === 'assistant' ? h[1].parts.filter((p) => p.t === 'tool_call') : [];
  assert.equal(calls.length, 2, 'visible-only rows stay out of the history');
  assert.ok(calls.every((c) => c.t === 'tool_call' && /^[\w-]+$/.test(c.id) && /^[\w-]+$/.test(c.name)));
  assert.notEqual((calls[0] as { id: string }).id, (calls[1] as { id: string }).id);
  const out = h.filter((m) => m.role === 'tool');
  assert.ok(out[0].role === 'tool' && out[0].output.length <= 6_100);
});

test('file import: rollouts, transcripts, exports and message arrays', async () => {
  const codexBuf = Buffer.from(jsonl(codexMain(proj)));
  const det = await parseUpload('rollout.jsonl', codexBuf);
  assert.equal(det?.[0].format, 'codex');
  assert.equal(det?.[0].id, `file:${CODEX_ID}`);
  const zst = await parseUpload('rollout.jsonl.zst', zlib.zstdCompressSync(codexBuf));
  assert.equal(zst?.[0].format, 'codex');
  assert.equal(zstdDecompressAll(zlib.zstdCompressSync(codexBuf)).length, codexBuf.length);
  assert.equal((await parseUpload('s.jsonl', Buffer.from(jsonl(claudeLines(proj)))))?.[0].format, 'claude-code');
  const cg = await parseUpload('conversations.json', fs.readFileSync(path.join(FIX, 'chatgpt-conversations.json')));
  assert.equal(cg?.length, 2);
  const cgConv = await cg![0].conv();
  assert.equal(cgConv.kind, 'chat');
  let k = 0;
  const cgItems = toItems(cgConv, { threadId: 't', newId: (p) => `${p}${++k}` });
  assert.deepEqual(cgItems.filter((i) => i.type === 'assistant').map((i) => i.type === 'assistant' && i.text), ['It is 4.'], 'only the active branch');
  assert.equal(tools(cgItems)[0].output, '4');
  const ca = await parseUpload('conversations.json', fs.readFileSync(path.join(FIX, 'claude-ai-conversations.json')));
  assert.equal(ca?.[0].format, 'claude-ai');
  const caConv = await ca![0].conv();
  assert.ok(caConv.turns[0].user?.text.includes('line two'), 'attachment text kept');
  const msgs = await parseUpload('chat.json', Buffer.from(JSON.stringify([{ role: 'system', content: 's' }, { role: 'user', content: 'hey' }, { role: 'assistant', content: null, tool_calls: [{ id: 'a1', type: 'function', function: { name: 'read_file', arguments: '{"path":"x"}' } }] }, { role: 'tool', tool_call_id: 'a1', content: 'file' }, { role: 'assistant', content: 'done' }])));
  assert.equal(msgs?.[0].format, 'messages');
  assert.equal(await parseUpload('x.txt', Buffer.from('hello world')), null);
  assert.equal(await parseUpload('x.json', Buffer.from('{"a":1}')), null);

  const r = await svc.importFile('conversations.json', fs.readFileSync(path.join(FIX, 'chatgpt-conversations.json')));
  assert.equal(r.imported.length, 2, JSON.stringify(r.failed));
  const ws = store.workspaces.get(r.imported[0].workspaceId)!;
  assert.equal(ws.name, 'Imported');
  assert.equal(ws.path, path.resolve(dataDir('imported')));
  const se = store.sessions.get(r.imported[0].sessionId)!;
  assert.equal(se.kind, 'chat');
  assert.equal(se.title, 'Synthetic ChatGPT chat');
  assert.deepEqual(se.origin && { s: se.origin.source, id: se.origin.id }, { s: 'chatgpt', id: 'file:cg-conv-1' });
  const again = await svc.importFile('conversations.json', fs.readFileSync(path.join(FIX, 'chatgpt-conversations.json')));
  assert.equal(again.skipped.length, 2);
  // The same Codex thread was imported from the local listing above: recognised by its native id.
  const seen = await svc.importFile('rollout.jsonl.zst', zlib.zstdCompressSync(codexBuf));
  assert.equal(seen.skipped[0]?.reason, 'already_imported');
  const zr = await svc.importFile('rollout.jsonl.zst', zlib.zstdCompressSync(codexBuf), { duplicate: true });
  assert.equal(zr.imported.length, 1);
  assert.equal((store.threads.get(zr.imported[0].threadId)!.engineState as any).imported.nativeId, CODEX_ID);
  await assert.rejects(svc.importFile('x.txt', Buffer.from('nope')), (e: unknown) => e instanceof HttpError && e.status === 400);
});

test('routes are registered with the documented shapes', async () => {
  const r = new Router();
  registerImportRoutes(r, { runtime, env });
  for (const [m, p] of [['GET', '/api/import/sources'], ['GET', '/api/import/sessions'], ['GET', '/api/import/sessions/codex/abc'], ['POST', '/api/import/sessions'], ['POST', '/api/import/file']] as const) assert.ok(r.match(m, p), `${m} ${p}`);
  const m = r.match('GET', '/api/import/sessions')!;
  const page = (await m.route.handler({ query: new URLSearchParams('source=codex&limit=1'), params: m.params } as never)) as { sessions: unknown[]; total: number };
  assert.equal(page.sessions.length, 1);
  assert.equal(page.total, 3);
  await assert.rejects(async () => m.route.handler({ query: new URLSearchParams(''), params: {} } as never), (e: unknown) => e instanceof HttpError && e.status === 400);
  const f = r.match('POST', '/api/import/file')!;
  assert.equal(f.route.raw, true);
});
