import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { AssistantItem, CompactionItem, Item, NoticeItem, ReasoningItem, TodoItem, ToolItem, TurnEndItem } from '../shared/types.ts';
import { createClaudeRuntime, planLabel } from '../server/engines/claude/engine.ts';
import type { ClaudeController, ClaudeEngine } from '../server/engines/claude/engine.ts';
import { claudeEnv, providerKey } from '../server/engines/claude/env.ts';
import { ClaudeMapper, describeTool, diffsFor } from '../server/engines/claude/mapper.ts';
import type { MapperSink } from '../server/engines/claude/mapper.ts';
import type { ClaudeSdk, QueryLike, SdkMessage, SdkOptions, SdkUserMessage } from '../server/engines/claude/sdk.ts';
import type { ApprovalOutcome } from '../server/engines/types.ts';
import { EngineManager } from '../server/engines/manager.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
let tmp: string;

// ───────────────────────────── helpers ─────────────────────────────

/** In-memory sink standing in for the turn context. */
function recorder(cwd: string) {
  const items = new Map<string, Item>();
  const order: string[] = [];
  const deltas: { id: string; field: string; text: string }[] = [];
  const changes: ({ added: number; removed: number } | null)[] = [];
  let n = 0;
  const sink: MapperSink = {
    cwd,
    async add(item) {
      const full = { ...item, id: item.id ?? `it${++n}`, threadId: 'th', turnId: 'tu', ts: Date.now() } as Item;
      items.set(full.id, full);
      order.push(full.id);
      return full as never;
    },
    async update(item) {
      items.set(item.id, item);
      return item;
    },
    async touch(item) {
      items.set(item.id, item);
    },
    async remove(item) {
      items.delete(item.id);
    },
    delta(id, field, text) {
      deltas.push({ id, field, text });
    },
    filesChanged(lines) {
      changes.push(lines ?? null);
    },
  };
  return { sink, list: () => order.filter((id) => items.has(id)).map((id) => items.get(id)!), deltas, changes };
}

const SID = 'sess-1';
const wrap = (m: Record<string, unknown>): SdkMessage => ({ session_id: SID, uuid: randomUUID(), parent_tool_use_id: null, ...m }) as unknown as SdkMessage;
const ev = (event: Record<string, unknown>, extra: Record<string, unknown> = {}) => wrap({ type: 'stream_event', event, ...extra });
const usage = (input = 2, output = 5, read = 0, write = 0) => ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write });
const assistant = (id: string, content: unknown[], extra: Record<string, unknown> = {}) => wrap({ type: 'assistant', message: { model: 'claude-opus-5-5', id, type: 'message', role: 'assistant', content, stop_reason: null, usage: usage() }, ...extra });
const toolResult = (id: string, content: unknown, toolUseResult?: unknown, extra: { is_error?: boolean; parent?: string } = {}) =>
  wrap({ type: 'user', message: { role: 'user', content: [{ tool_use_id: id, type: 'tool_result', content, ...(extra.is_error ? { is_error: true } : {}) }] }, tool_use_result: toolUseResult, parent_tool_use_id: extra.parent ?? null });

/** One streamed API response: text / thinking blocks and tool calls, the way Claude Code 2.1 delivers it. */
function response(id: string, blocks: ({ type: 'text'; text: string } | { type: 'thinking'; thinking: string } | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> })[], u = usage(), extra: Record<string, unknown> = {}): SdkMessage[] {
  const out: SdkMessage[] = [ev({ type: 'message_start', message: { model: 'claude-opus-5-5', id, type: 'message', role: 'assistant', content: [], usage: u } }, { api_message_id: id, ...extra })];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push(ev({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } }, extra));
      for (const part of b.text.match(/.{1,4}/gs) ?? []) out.push(ev({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: part } }, extra));
    } else if (b.type === 'thinking') {
      out.push(ev({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } }, extra));
      for (const part of b.thinking.match(/.{1,6}/gs) ?? []) out.push(ev({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: part } }, extra));
      out.push(ev({ type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: 'c2lnbmF0dXJl' } }, extra));
    } else {
      out.push(ev({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {}, caller: { type: 'direct' } } }, extra));
      const json = JSON.stringify(b.input);
      for (let i = 0; i < json.length; i += 12) out.push(ev({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: json.slice(i, i + 12) } }, extra));
    }
    const block = b.type === 'thinking' ? { ...b, signature: 'c2lnbmF0dXJl' } : b.type === 'tool_use' ? { ...b, caller: { type: 'direct' } } : b;
    out.push(assistant(id, [block], extra));
    out.push(ev({ type: 'content_block_stop', index }, extra));
  });
  out.push(ev({ type: 'message_delta', delta: { stop_reason: blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn' }, usage: { ...u, output_tokens: 40 } }, extra));
  out.push(ev({ type: 'message_stop' }, extra));
  return out;
}

async function replay(mapper: ClaudeMapper, msgs: SdkMessage[]): Promise<void> {
  for (const m of msgs) await mapper.handle(m);
  await mapper.finish();
}

before(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sc-claude-test-')));
});

after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ───────────────────────────── mapper ─────────────────────────────

describe('mapper', () => {
  test('real recording: plain answer, then Bash + Write with a diff', async () => {
    // Recorded from Claude Code 2.1.328 by tests/claude-live.ts (scrubbed); the workspace was <cwd>\ws.
    // Preserve the path dialect of the recording even on POSIX. The mapper does no file I/O.
    const root = 'C:\\recordings\\live';
    const ws = path.win32.join(root, 'ws');
    const raw = fs.readFileSync(path.join(here, 'fixtures', 'claude', 'live-turns.json'), 'utf8');
    const log = JSON.parse(raw.replaceAll('<cwd>', JSON.stringify(root).slice(1, -1))) as { q: number; kind: string; msg?: SdkMessage }[];
    const msgs = log.filter((e) => e.kind === 'message' && e.q === 2).map((e) => e.msg!);
    const cut = msgs.findIndex((m) => m.type === 'result');
    const turns = [msgs.slice(0, cut), msgs.slice(cut + 1, msgs.findIndex((m, i) => i > cut && m.type === 'result'))];

    const a = recorder(ws);
    await replay(new ClaudeMapper(a.sink), turns[0]);
    assert.deepEqual(
      a.list().map((i) => [i.type, (i as AssistantItem).text, (i as AssistantItem).streaming]),
      [['assistant', 'OK', false]],
    );
    assert.equal(a.deltas.map((d) => d.text).join(''), 'OK');

    const b = recorder(ws);
    const mapper = new ClaudeMapper(b.sink);
    await replay(mapper, turns[1]);
    const items = b.list();
    assert.deepEqual(items.map((i) => i.type), ['tool', 'tool', 'assistant']);
    const [bash, write, done] = items as [ToolItem, ToolItem, AssistantItem];
    assert.equal(bash.kind, 'shell');
    assert.equal(bash.name, 'Bash');
    assert.equal(bash.title, 'node -e "console.log(6*7)"');
    assert.equal(bash.status, 'completed');
    assert.equal(bash.output, '42', 'stdout only, without the note Claude Code adds for the model');
    assert.equal(bash.exitCode, 0);
    assert.equal(write.kind, 'write');
    assert.equal(write.title, 'note.txt');
    assert.equal(write.status, 'completed');
    assert.equal(write.diffs?.length, 1);
    assert.equal(write.diffs![0].kind, 'add');
    assert.equal(write.diffs![0].added, 1);
    assert.match(write.diffs![0].diff, /\+hi/);
    assert.equal(done.text, 'DONE');
    assert.deepEqual(b.changes, [null, { added: 1, removed: 0 }]);
    assert.equal(mapper.model, 'claude-haiku-5-5');
    assert.equal(mapper.context.input + mapper.context.output, 20659);
  });

  test('real recording: summarised thinking, Write and Bash', async () => {
    // Recorded with tests/claude-record.mjs (Claude Code 2.1.328, default model, effort low).
    const raw = fs.readFileSync(path.join(here, 'fixtures', 'claude', 'tools.json'), 'utf8');
    const ws = 'C:\\recordings\\rec';
    const rec = JSON.parse(raw.replaceAll('<cwd>', JSON.stringify(ws).slice(1, -1))) as { messages: SdkMessage[] };
    const r = recorder(ws);
    await replay(new ClaudeMapper(r.sink), rec.messages);
    const items = r.list();
    assert.deepEqual(items.map((i) => (i.type === 'tool' ? `tool:${i.name}` : i.type)), ['reasoning', 'tool:Write', 'tool:Bash', 'assistant']);
    const reasoning = items[0] as ReasoningItem;
    assert.ok(reasoning.text.length > 20 && !reasoning.streaming);
    assert.equal(r.deltas.filter((d) => d.id === reasoning.id).map((d) => d.text).join(''), reasoning.text, 'the streamed summary is the final text');
    const [write, bash] = items.slice(1, 3) as ToolItem[];
    assert.equal(write.title, 'hello.txt');
    assert.equal(write.diffs?.[0].kind, 'add');
    assert.equal(bash.title, 'echo done');
    assert.equal(bash.output, 'done');
    assert.ok(items.every((i) => i.type !== 'tool' || i.status === 'completed'));
    assert.equal((items[3] as AssistantItem).text, 'DONE');
  });

  test('thinking and text stream into reasoning and assistant items', async () => {
    const r = recorder(tmp);
    const m = new ClaudeMapper(r.sink);
    await replay(m, [
      wrap({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', cwd: tmp }),
      ...response('msg_1', [
        { type: 'thinking', thinking: 'The user wants a greeting. Keep it short.' },
        { type: 'text', text: 'Hello there, friend!' },
      ], usage(3, 1, 1000, 200), { thinking_display: 'summarized' }),
    ]);
    const [reasoning, answer] = r.list() as [ReasoningItem, AssistantItem];
    assert.equal(reasoning.type, 'reasoning');
    assert.equal(reasoning.text, 'The user wants a greeting. Keep it short.');
    assert.equal(reasoning.streaming, false);
    assert.equal(typeof reasoning.durationMs, 'number');
    assert.equal(answer.type, 'assistant');
    assert.equal(answer.text, 'Hello there, friend!');
    assert.equal(answer.streaming, false);
    // Deltas went to the right items, in order.
    assert.equal(r.deltas.filter((d) => d.id === reasoning.id).map((d) => d.text).join(''), reasoning.text);
    assert.equal(r.deltas.filter((d) => d.id === answer.id).map((d) => d.text).join(''), answer.text);
    assert.deepEqual(m.context, { input: 1203, output: 40 });
  });

  test('Edit: diff from the structured patch, or from old/new strings when there is none', async () => {
    const file = path.join(tmp, 'src', 'a.ts');
    const r = recorder(tmp);
    const m = new ClaudeMapper(r.sink);
    const input = { file_path: file, old_string: 'const a = 1;', new_string: 'const a = 2;\nconst b = 3;' };
    await replay(m, [
      ...response('msg_e', [{ type: 'tool_use', id: 'toolu_e1', name: 'Edit', input }]),
      toolResult('toolu_e1', 'The file has been updated successfully.', {
        filePath: file,
        oldString: input.old_string,
        newString: input.new_string,
        originalFile: 'const a = 1;\nexport {};\n',
        structuredPatch: [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 3, lines: ['-const a = 1;', '+const a = 2;', '+const b = 3;', ' export {};'] }],
        userModified: false,
        replaceAll: false,
      }),
    ]);
    const [edit] = r.list() as ToolItem[];
    assert.equal(edit.kind, 'edit');
    assert.equal(edit.title, 'src/a.ts');
    assert.equal(edit.status, 'completed');
    assert.equal(edit.diffs![0].added, 2);
    assert.equal(edit.diffs![0].removed, 1);
    assert.match(edit.diffs![0].diff, /@@ -1,2 \+1,3 @@\n-const a = 1;\n\+const a = 2;/);
    assert.deepEqual(r.changes, [{ added: 2, removed: 1 }]);

    const fallback = diffsFor('Edit', input, undefined)!;
    assert.equal(fallback[0].added, 2);
    assert.equal(fallback[0].removed, 1);
    assert.equal(diffsFor('Edit', input, { filePath: file, staged: true }), undefined, 'a staged edit changed nothing');
  });

  test('failed and declined tool results', async () => {
    const r = recorder(tmp);
    const m = new ClaudeMapper(r.sink);
    await replay(m, [
      ...response('msg_f', [
        { type: 'tool_use', id: 'toolu_f1', name: 'Bash', input: { command: 'exit 3' } },
        { type: 'tool_use', id: 'toolu_f2', name: 'Write', input: { file_path: path.join(tmp, 'x.txt'), content: 'x' } },
      ]),
      toolResult('toolu_f1', 'Exit code 3', undefined, { is_error: true }),
      wrap({ type: 'system', subtype: 'permission_denied', tool_name: 'Write', tool_use_id: 'toolu_f2', message: 'Permission to use Write has been denied.' }),
      toolResult('toolu_f2', 'Permission to use Write has been denied.', undefined, { is_error: true }),
    ]);
    const [bash, write] = r.list() as ToolItem[];
    assert.equal(bash.status, 'failed');
    assert.equal(bash.exitCode, 3);
    assert.equal(bash.error, 'Exit code 3');
    assert.equal(write.status, 'declined');
    assert.equal(write.diffs, undefined);
    assert.deepEqual(r.changes, [null], 'a failed command may still have changed files; a declined write did not');
  });

  test('TodoWrite produces a todo item', async () => {
    const r = recorder(tmp);
    const todos = [
      { content: 'Read the code', status: 'completed', activeForm: 'Reading the code' },
      { content: 'Fix the bug', status: 'in_progress', activeForm: 'Fixing the bug' },
      { content: 'Run the tests', status: 'pending', activeForm: 'Running the tests' },
    ];
    await replay(new ClaudeMapper(r.sink), [
      ...response('msg_t', [{ type: 'tool_use', id: 'toolu_t1', name: 'TodoWrite', input: { todos } }]),
      toolResult('toolu_t1', 'Todos have been modified successfully.', { oldTodos: [], newTodos: todos }),
    ]);
    const [tool, todo] = r.list() as [ToolItem, TodoItem];
    assert.equal(tool.kind, 'todo');
    assert.equal(tool.title, 'Fixing the bug');
    assert.equal(todo.type, 'todo');
    assert.deepEqual(todo.todos, [
      { text: 'Read the code', status: 'completed' },
      { text: 'Fix the bug', status: 'in_progress' },
      { text: 'Run the tests', status: 'pending' },
    ]);
  });

  test('sub-agent activity stays under its Task row', async () => {
    const r = recorder(tmp);
    const m = new ClaudeMapper(r.sink);
    const child = { parent_tool_use_id: 'toolu_task' };
    await replay(m, [
      ...response('msg_p', [{ type: 'tool_use', id: 'toolu_task', name: 'Task', input: { description: 'Find the config', prompt: 'Look for the config file', subagent_type: 'Explore' } }]),
      ...response('msg_c1', [{ type: 'text', text: 'Searching.' }, { type: 'tool_use', id: 'toolu_c1', name: 'Glob', input: { pattern: '**/*.json' } }], usage(), child),
      toolResult('toolu_c1', 'config.json', { filenames: ['config.json'] }, { parent: 'toolu_task' }),
      ...response('msg_c2', [{ type: 'tool_use', id: 'toolu_c2', name: 'Read', input: { file_path: path.join(tmp, 'config.json') } }], usage(), child),
      toolResult('toolu_c2', '{}', undefined, { parent: 'toolu_task' }),
      toolResult('toolu_task', [{ type: 'text', text: 'The config is config.json.' }], { status: 'completed', content: [{ type: 'text', text: 'The config is config.json.' }] }),
    ]);
    const items = r.list();
    assert.equal(items.length, 1, `only the Task row: ${JSON.stringify(items.map((i) => i.type))}`);
    const task = items[0] as ToolItem;
    assert.equal(task.kind, 'task');
    assert.equal(task.title, 'Find the config');
    assert.equal(task.source, 'Explore');
    assert.equal(task.status, 'completed');
    assert.equal(task.output, 'The config is config.json.');
    assert.equal(r.deltas.filter((d) => d.id === task.id && d.field === 'output').map((d) => d.text).join(''), 'Glob **/*.json\nRead config.json\n');
  });

  test('a sub-agent call that needs permission gets its own row, completed by its result', async () => {
    const r = recorder(tmp);
    const m = new ClaudeMapper(r.sink);
    await replay(m, response('msg_p', [{ type: 'tool_use', id: 'toolu_task', name: 'Agent', input: { description: 'Clean up', prompt: 'Delete tmp files' } }]));
    const t0 = Date.now();
    const row = await m.toolItemFor('toolu_c9', 'Bash', { command: 'rm -rf tmp' }, { child: true });
    assert.ok(Date.now() - t0 < 500, 'no waiting for stream events that never come');
    assert.equal(row.title, 'rm -rf tmp');
    await replay(m, [toolResult('toolu_c9', 'done', { stdout: '', stderr: '', interrupted: false }, { parent: 'toolu_task' })]);
    const items = r.list() as ToolItem[];
    assert.equal(items.length, 2);
    assert.equal(items[1].status, 'completed');
  });

  test('compaction, retries, refusals and API errors', async () => {
    const r = recorder(tmp);
    const m = new ClaudeMapper(r.sink);
    await replay(m, [
      wrap({ type: 'system', subtype: 'status', status: 'compacting' }),
      wrap({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', pre_tokens: 120000, post_tokens: 9000 } }),
      wrap({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 2000, error_status: 529, error: 'overloaded' }),
    ]);
    let items = r.list();
    const comp = items[0] as CompactionItem;
    assert.equal(comp.type, 'compaction');
    assert.equal(comp.streaming, false);
    assert.equal(comp.auto, false);
    // Token figures are a display note: Claude Code's own summary never reaches us, so `summary` stays empty.
    assert.equal(comp.note, 'Context compacted: 120,000 → 9,000 tokens');
    assert.equal(comp.summary, undefined);
    assert.deepEqual(m.context, { input: 9000, output: 0 });
    // finish() clears the retry notice of a request that never recovered.
    assert.equal(items.length, 1);

    await m.handle(wrap({ type: 'system', subtype: 'api_retry', attempt: 2, max_retries: 10, retry_delay_ms: 4000, error_status: 529, error: 'overloaded' }));
    items = r.list();
    assert.equal((items[1] as NoticeItem).code, 'RETRY');
    assert.match((items[1] as NoticeItem).text, /overloaded.*Retrying in 4s \(2\/10\)/);
    await replay(m, response('msg_ok', [{ type: 'text', text: 'Back.' }]));
    assert.deepEqual(r.list().map((i) => i.type), ['compaction', 'assistant'], 'the retry notice goes once a response arrives');

    // An unparsable / refused message that Claude Code later supersedes is removed.
    const first = assistant('msg_x', [{ type: 'text', text: 'partial answer' }]);
    await m.handle(first);
    assert.ok(r.list().some((i) => i.type === 'assistant' && i.text === 'partial answer'));
    await m.handle(assistant('msg_y', [{ type: 'text', text: 'better answer' }], { supersedes: [first.uuid] }));
    await m.handle(wrap({ type: 'system', subtype: 'model_refusal_fallback', content: 'Switched to Opus 5 for this request.', retracted_message_uuids: [] }));
    await m.finish();
    const texts = r.list().map((i) => (i.type === 'assistant' || i.type === 'notice' ? i.text : i.type));
    assert.deepEqual(texts, ['compaction', 'Back.', 'better answer', 'Switched to Opus 5 for this request.']);

    // API failures are reported as a synthetic assistant message, kept for the turn's error.
    await m.handle(assistant('msg_err', [{ type: 'text', text: 'Not logged in · Please run /login' }], { error: 'authentication_failed' }));
    assert.deepEqual(m.lastApiError, { kind: 'authentication_failed', text: 'Not logged in · Please run /login' });
  });

  test('tool descriptions', () => {
    const cwd = tmp;
    assert.deepEqual(describeTool('mcp__github__create_issue', { title: 'Bug' }, cwd), { kind: 'mcp', title: 'create_issue {"title":"Bug"}', source: 'github' });
    assert.deepEqual(describeTool('Glob', { pattern: 'src/**/*.ts' }, cwd), { kind: 'glob', title: 'src/**/*.ts' });
    assert.deepEqual(describeTool('Grep', { pattern: 'TODO', path: 'src' }, cwd), { kind: 'search', title: 'TODO' });
    assert.deepEqual(describeTool('WebFetch', { url: 'https://example.com', prompt: 'x' }, cwd), { kind: 'fetch', title: 'https://example.com' });
    assert.deepEqual(describeTool('WebSearch', { query: 'node 24 release' }, cwd), { kind: 'web_search', title: 'node 24 release' });
    assert.deepEqual(describeTool('Read', { file_path: path.join(cwd, 'a', 'b.md') }, cwd), { kind: 'read', title: 'a/b.md' });
    assert.equal(describeTool('Read', { file_path: 'C:\\repo\\a\\b.md' }, 'c:/repo').title, 'a/b.md');
    assert.equal(describeTool('Read', { file_path: 'D:\\elsewhere\\note.md' }, 'C:\\repo').title, 'D:/elsewhere/note.md');
    assert.equal(describeTool('Read', { file_path: '/home/me/notes/a.md' }, '/home/me').title, 'notes/a.md');
    assert.deepEqual(describeTool('NotebookEdit', { notebook_path: path.join(cwd, 'n.ipynb') }, cwd), { kind: 'edit', title: 'n.ipynb' });
    assert.equal(describeTool('MultiEdit', { file_path: path.join(cwd, 'm.ts') }, cwd).kind, 'edit');
    assert.equal(describeTool('Write', { file_path: path.join(cwd, 'w.ts') }, cwd).kind, 'write');
    assert.equal(describeTool('Task', { description: 'Review', subagent_type: 'code-reviewer' }, cwd).source, 'code-reviewer');
    assert.equal(describeTool('AskUserQuestion', { questions: [{ question: 'Which one?' }] }, cwd).kind, 'question');
    assert.deepEqual(describeTool('SomethingNew', { path: 'x' }, cwd), { kind: 'other', title: 'x' });
  });
});

// ───────────────────────────── environment ─────────────────────────────

describe('environment', () => {
  const settings = { proxy: { mode: 'env' } } as Parameters<typeof claudeEnv>[0];
  test('official provider: gateway overrides removed, own login kept', () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_AUTH_TOKEN: 'gw-token', ANTHROPIC_API_KEY: 'sk-x', ANTHROPIC_MODEL: 'm', ANTHROPIC_DEFAULT_OPUS_MODEL: 'o', ANTHROPIC_SMALL_FAST_MODEL: 'h', CLAUDE_CODE_SUBAGENT_MODEL: 's', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_OAUTH_TOKEN: 'own-login', KEEP_ME: 'yes' });
      delete process.env.CLAUDECODE;
      const env = claudeEnv(settings, { type: 'claude-code' } as never, 'opus');
      for (const k of ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_USE_BEDROCK']) assert.equal(env[k], undefined, k);
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, 'own-login');
      assert.equal(env.KEEP_ME, 'yes');
      assert.match(env.CLAUDE_AGENT_SDK_CLIENT_APP ?? '', /^super-codex\//);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  test('third-party provider: its endpoint, key, env and model, nothing inherited', () => {
    const saved = { ...process.env };
    try {
      Object.assign(process.env, { ANTHROPIC_BASE_URL: 'https://other.example', ANTHROPIC_API_KEY: 'sk-user', CLAUDE_CODE_OAUTH_TOKEN: 'own-login' });
      const provider = { id: 'pv1', type: 'anthropic', runner: 'cli', baseUrl: 'https://api.gw.example/anthropic', apiKey: 'gw-key', env: { API_TIMEOUT_MS: '600000', ANTHROPIC_AUTH_TOKEN: 'ignored' }, models: [{ id: 'glm-5' }] } as never;
      const env = claudeEnv(settings, provider, 'glm-5');
      assert.equal(env.ANTHROPIC_BASE_URL, 'https://api.gw.example/anthropic');
      assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'gw-key');
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined, 'the official login token never goes to a gateway');
      assert.equal(env.ANTHROPIC_MODEL, 'glm-5');
      assert.equal(env.API_TIMEOUT_MS, '600000');
      assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'glm-5', 'background calls use a model the gateway serves');
      assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
      const xkey = claudeEnv(settings, { ...(provider as object), options: { anthropicAuth: 'x-api-key' } } as never, 'glm-5');
      assert.equal(xkey.ANTHROPIC_API_KEY, 'gw-key');
      assert.equal(xkey.ANTHROPIC_AUTH_TOKEN, undefined);
      assert.notEqual(providerKey(provider, undefined), providerKey({ ...(provider as object), apiKey: 'other' } as never, undefined));
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
      Object.assign(process.env, saved);
    }
  });

  test('plan labels', () => {
    assert.equal(planLabel('max_5x'), 'Max 5x');
    assert.equal(planLabel('claude_pro'), 'Pro');
    assert.equal(planLabel(undefined), undefined);
  });
});

// ───────────────────────────── engine, against a fake query() ─────────────────────────────

type Scenario = (u: SdkUserMessage & { uuid: string }, q: FakeQuery) => Promise<void>;

class Channel<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((v: IteratorResult<T>) => void)[] = [];
  private ended = false;
  push(v: T): void {
    const w = this.waiters.shift();
    if (w) w({ value: v, done: false });
    else this.items.push(v);
  }
  end(): void {
    this.ended = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  next(): Promise<IteratorResult<T>> {
    if (this.items.length) return Promise.resolve({ value: this.items.shift()!, done: false });
    if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
    return new Promise((r) => this.waiters.push(r));
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return { next: () => this.next() };
  }
}

/** Stands in for the SDK's Query: reads the prompt stream, plays a scenario per user message. */
class FakeQuery implements QueryLike {
  readonly options: SdkOptions;
  readonly sessionId: string;
  private out = new Channel<SdkMessage>();
  private inbox = new Channel<SdkUserMessage & { uuid: string }>();
  readonly calls: [string, unknown][] = [];
  interrupted = false;
  closed = false;
  totals: Record<string, number> = { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, contextWindow: 1_000_000 };
  onInterrupt?: () => void;

  constructor(prompt: AsyncIterable<SdkUserMessage>, options: SdkOptions, scenario: Scenario) {
    this.options = options;
    this.sessionId = options.forkSession ? `fork-of-${options.resume}` : (options.resume ?? `sess-${randomUUID().slice(0, 8)}`);
    void (async () => {
      for await (const m of prompt) this.inbox.push(m as SdkUserMessage & { uuid: string });
      this.inbox.end();
    })();
    void (async () => {
      for (;;) {
        const r = await this.inbox.next();
        if (r.done || this.closed) break;
        await scenario(r.value, this);
      }
    })();
  }

  take(): Promise<(SdkUserMessage & { uuid: string }) | undefined> {
    return this.inbox.next().then((r) => (r.done ? undefined : r.value));
  }
  emit(...msgs: Record<string, unknown>[]): void {
    for (const m of msgs) this.out.push({ session_id: this.sessionId, uuid: randomUUID(), parent_tool_use_id: null, ...m } as unknown as SdkMessage);
  }
  init(u: { uuid: string }): void {
    this.emit({ type: 'system', subtype: 'init', model: 'claude-opus-5-5', cwd: this.options.cwd, permissionMode: this.options.permissionMode, user_message_uuids: [u.uuid] });
  }
  /** A result carrying running totals, like the real CLI (optionally with the per-turn figures too). */
  result(uuids: string[], add: { input: number; output: number; cost: number }, extra: Record<string, unknown> = {}, since = false): void {
    this.totals.inputTokens += add.input;
    this.totals.outputTokens += add.output;
    this.totals.costUSD += add.cost;
    const per = { inputTokens: add.input, outputTokens: add.output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: add.cost, contextWindow: 1_000_000 };
    this.emit({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'ok',
      total_cost_usd: this.totals.costUSD,
      usage: { input_tokens: add.input, output_tokens: add.output, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      modelUsage: { 'claude-opus-5-5': { ...this.totals } },
      ...(since ? { model_usage_since_last_result: { 'claude-opus-5-5': per } } : {}),
      queued_turn_count: 0,
      user_message_uuids: uuids,
      terminal_reason: 'completed',
      ...extra,
    });
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<SdkMessage> {
    for await (const m of this.out) yield m;
  }
  async interrupt() {
    this.calls.push(['interrupt', null]);
    this.interrupted = true;
    this.onInterrupt?.();
    return { still_queued: [] };
  }
  async setPermissionMode(mode: Parameters<QueryLike['setPermissionMode']>[0]) {
    this.calls.push(['setPermissionMode', mode]);
  }
  async setModel(model?: string) {
    this.calls.push(['setModel', model]);
  }
  async applyFlagSettings(s: Parameters<QueryLike['applyFlagSettings']>[0]) {
    this.calls.push(['applyFlagSettings', s]);
  }
  async initializationResult() {
    return {
      commands: [],
      agents: [],
      output_style: 'default',
      available_output_styles: [],
      account: { email: 'someone@example.com', subscriptionType: 'max', apiProvider: 'firstParty' as const },
      models: [
        { value: 'default', displayName: 'Default (recommended)', description: 'Opus 5.5 · Most capable for complex work', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as ('low' | 'medium' | 'high' | 'xhigh' | 'max')[], supportsFastMode: true, supportsAdaptiveThinking: true },
        { value: 'opus', displayName: 'Opus', description: 'Opus 5.5 · Most capable', resolvedModel: 'claude-opus-5-5', supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max'] as ('low' | 'medium' | 'high' | 'xhigh' | 'max')[], supportsFastMode: true, supportsAdaptiveThinking: true },
        { value: 'haiku', displayName: 'Haiku', description: 'Haiku 4.5 · Fastest', resolvedModel: 'claude-haiku-4-5', supportedEffortLevels: [] as ('low' | 'medium' | 'high' | 'xhigh' | 'max')[], supportsFastMode: false, supportsAdaptiveThinking: false },
      ],
    };
  }
  close(): void {
    this.closed = true;
    this.calls.push(['close', null]);
    this.out.end();
  }
}

describe('engine', () => {
  let store: Store;
  let registry: ProviderRegistry;
  let runtime: Runtime;
  let manager: EngineManager;
  let engine: ClaudeEngine;
  let controller: ClaudeController;
  let scenario: Scenario;
  const queries: FakeQuery[] = [];
  const fake: ClaudeSdk = { query: ({ prompt, options }) => {
    const q = new FakeQuery(prompt, options ?? {}, (u, qq) => scenario(u, qq));
    queries.push(q);
    return q;
  } };
  let answer: (tool: ToolItem) => ApprovalOutcome | undefined = () => ({ decision: 'allow' });

  before(async () => {
    setDataHome(path.join(tmp, 'home'));
    ensureDataDirs();
    store = new Store();
    store.load();
    store.updateSettings({ proxy: { mode: 'none' }, customInstructions: 'Answer in English.', externalRuntimes: ['claude-code'] });
    registry = new ProviderRegistry(store);
    registry.load();
    runtime = new Runtime(store, registry, new UsageLog(store));
    manager = new EngineManager(store);
    ({ engine, controller } = createClaudeRuntime({ runtime, manager }, { loadSdk: async () => fake, detect: false, idleMs: 60_000 }));
    runtime.registerEngine(engine);
    manager.register(controller);
    // Answer permission requests the way a user clicking in the UI would.
    store.bus.on((e) => {
      if (e.t !== 'item' || e.item.type !== 'tool' || e.item.approval?.state !== 'pending') return;
      const tool = e.item;
      const id = tool.approval!.id;
      const out = answer(tool);
      if (out) setTimeout(() => void runtime.resolveApproval(tool.threadId, id, out).catch(() => {}), 5);
    });
  });

  after(async () => {
    await runtime.shutdown();
    await store.flush();
    await registry.flush();
  });

  async function waitIdle(threadId: string, timeoutMs = 10_000): Promise<void> {
    const t0 = Date.now();
    while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 5));
    while (runtime.isRunning(threadId)) {
      if (Date.now() - t0 > timeoutMs) throw new Error('turn did not finish in time');
      await new Promise((r) => setTimeout(r, 5));
    }
  }

  function official() {
    return registry.list().find((p) => p.type === 'claude-code' && p.official)!;
  }

  function newThread(opts: { modelId?: string; providerId?: string; permissionMode?: 'readonly' | 'ask' | 'auto' | 'full'; effort?: string } = {}) {
    const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
    const ws = store.createWorkspace(dir);
    const { thread } = runtime.createSession(ws.id, { model: { providerId: opts.providerId ?? official().id, modelId: opts.modelId ?? 'default' }, permissionMode: opts.permissionMode ?? 'ask', effort: opts.effort ?? 'high' });
    return { thread, dir };
  }

  async function turn(threadId: string, text: string): Promise<Item[]> {
    const from = (await store.getItems(threadId)).length;
    await runtime.sendMessage(threadId, { text });
    await waitIdle(threadId);
    return (await store.getItems(threadId)).slice(from);
  }

  const end = (items: Item[]) => items.find((i): i is TurnEndItem => i.type === 'turn_end')!;

  test('controller refresh registers the model list and the account', async () => {
    const st = await controller.refresh();
    assert.equal(st.installed, true);
    assert.equal(st.login?.state, 'signed_in');
    assert.equal(st.login?.account, 'someone@example.com');
    assert.equal(st.login?.plan, 'Max');
    const p = official();
    assert.deepEqual(p.models.map((m) => m.id), ['default', 'opus', 'haiku']);
    const def = p.models[0];
    assert.equal(def.name, 'Default (Opus 5.5)');
    assert.deepEqual(def.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(def.fast, true);
    assert.equal(def.family, 'claude');
    assert.equal(def.profile, 'claude');
    assert.equal(controller.adaptiveFor('default'), true);
    assert.equal(controller.adaptiveFor('haiku'), false);
  });

  test('a turn: streaming text, a Bash call approved by the user, usage once', async () => {
    const { thread } = newThread();
    scenario = async (u, q) => {
      q.init(u);
      for (const m of response('msg_1', [{ type: 'thinking', thinking: 'Run it.' }, { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'npm test', description: 'Run the tests' } }])) q.emit(m);
      const decision = await q.options.canUseTool!('Bash', { command: 'npm test', description: 'Run the tests' }, { signal: new AbortController().signal, toolUseID: 'toolu_1', requestId: 'r1', decisionReason: 'This command requires approval', decisionReasonType: 'other', displayName: 'Bash', description: 'Run the tests', suggestions: [{ type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'localSettings' }] } as never);
      q.calls.push(['decision', decision]);
      q.emit(toolResult('toolu_1', 'all good', { stdout: 'all good', stderr: '', interrupted: false }));
      for (const m of response('msg_2', [{ type: 'text', text: 'Tests pass.' }])) q.emit(m);
      q.emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: 1795122000, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: 0.27, resetsAt: 1795122000, status: 'allowed' }, seven_day: { utilization: 0.04, resetsAt: 1795140000, status: 'allowed' }, seven_day_opus: { utilization: 0.5, resetsAt: 1795140000 } } } });
      q.result([u.uuid], { input: 1000, output: 50, cost: 0.02 });
    };
    const engines = new Promise<void>((resolve) => {
      const off = store.bus.on((e) => {
        if (e.t === 'engines' && e.engines.find((x) => x.id === 'claude-code')?.rateLimits?.length) {
          off();
          resolve();
        }
      });
    });
    const items = await turn(thread.id, 'run the tests');
    const q = queries.at(-1)!;
    // Options handed to the SDK.
    const o = q.options;
    assert.equal(o.cwd, store.workspaces.get(thread.workspaceId)!.path);
    assert.equal(o.model, undefined, 'the default model is left to Claude Code');
    assert.equal(o.effort, 'high');
    assert.deepEqual(o.thinking, { type: 'adaptive', display: 'summarized' });
    assert.equal(o.includePartialMessages, true);
    assert.deepEqual(o.settingSources, ['user', 'project', 'local']);
    assert.deepEqual(o.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'Answer in English.' });
    assert.equal(o.permissionMode, 'default');
    assert.equal(o.allowDangerouslySkipPermissions, undefined);
    assert.equal(typeof o.canUseTool, 'function');
    assert.ok(o.abortController instanceof AbortController);
    assert.equal(o.env?.ANTHROPIC_BASE_URL, undefined, 'the official login is used, not a gateway from the environment');

    const tool = items.find((i): i is ToolItem => i.type === 'tool')!;
    assert.equal(tool.kind, 'shell');
    assert.equal(tool.status, 'completed');
    assert.equal(tool.output, 'all good');
    assert.equal(tool.approval?.kind, 'command');
    assert.equal(tool.approval?.state, 'approved');
    assert.equal(tool.approval?.reason, 'Run the tests');
    assert.deepEqual(q.calls.find((c) => c[0] === 'decision')![1], { behavior: 'allow', updatedInput: { command: 'npm test', description: 'Run the tests' } });
    assert.ok(items.some((i) => i.type === 'reasoning' && i.text === 'Run it.'));
    assert.ok(items.some((i) => i.type === 'assistant' && i.text === 'Tests pass.'));
    const e = end(items);
    assert.equal(e.status, 'completed');
    assert.equal(e.usage?.inputTokens, 1000);
    assert.equal(e.usage?.outputTokens, 50);
    assert.equal(e.usage?.costUsd, 0.02);
    const th = store.threads.get(thread.id)!;
    assert.equal(th.engineState?.claudeSessionId, q.sessionId);
    assert.equal(typeof th.engineState?.claudeProviderKey, 'string');
    assert.equal(th.stats.contextWindow, 1_000_000);

    // Account limits from the rate-limit event (utilization is a fraction, resets in epoch seconds).
    await engines;
    assert.deepEqual(controller.status().rateLimits, [
      { window: '5h', label: undefined, usedPercent: 27, resetsAt: 1795122000000 },
      { window: 'wk', label: undefined, usedPercent: 4, resetsAt: 1795140000000 },
      { window: 'wk', label: 'Opus', usedPercent: 50, resetsAt: 1795140000000 },
    ]);
    const sum = runtime.usage.summary();
    assert.equal(sum.source, 'claude');
    assert.equal(sum.weekPercent, 4);

    // Second turn: same process, settings changes applied in place, per-turn usage from running totals.
    runtime.updateThread(thread.id, { permissionMode: 'auto', effort: 'low', model: { providerId: official().id, modelId: 'opus' } });
    scenario = async (u, q2) => {
      q2.init(u);
      for (const m of response('msg_3', [{ type: 'text', text: 'Done.' }])) q2.emit(m);
      q2.result([u.uuid], { input: 300, output: 10, cost: 0.005 });
    };
    const items2 = await turn(thread.id, 'again');
    assert.equal(queries.at(-1), q, 'the process is reused');
    assert.deepEqual(q.calls.filter((c) => c[0] !== 'decision').map((c) => c[0]), ['setPermissionMode', 'setModel', 'applyFlagSettings']);
    assert.deepEqual(q.calls.find((c) => c[0] === 'setPermissionMode')![1], 'acceptEdits');
    assert.deepEqual(q.calls.find((c) => c[0] === 'setModel')![1], 'opus');
    assert.deepEqual(q.calls.find((c) => c[0] === 'applyFlagSettings')![1], { effortLevel: 'low', fastMode: false });
    const e2 = end(items2);
    assert.equal(e2.usage?.inputTokens, 300);
    assert.equal(e2.usage?.outputTokens, 10);
    assert.ok(Math.abs((e2.usage?.costUsd ?? 0) - 0.005) < 1e-9);
    assert.equal(store.threads.get(thread.id)!.stats.inputTokens, 1300);
  });

  test('approvals: deny, allow for the session, questions', async () => {
    const { thread } = newThread();
    const decisions: unknown[] = [];
    answer = (tool): ApprovalOutcome => (tool.name === 'Write' ? { decision: 'deny', answers: { feedback: ['not that file'] } } : tool.name === 'Edit' ? { decision: 'allow_session' } : { decision: 'allow', answers: { q1: ['Vitest'], q2: ['Lint', 'Types'] } });
    scenario = async (u, q) => {
      q.init(u);
      const ask = async (id: string, name: string, input: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
        for (const m of response(`msg_${id}`, [{ type: 'tool_use', id, name, input }])) q.emit(m);
        const d = (await q.options.canUseTool!(name, input, { signal: new AbortController().signal, toolUseID: id, requestId: id, ...extra } as never)) as { behavior: string; message?: string };
        decisions.push(d);
        q.emit(toolResult(id, d.behavior === 'deny' ? d.message : 'ok', undefined, { is_error: d.behavior === 'deny' }) as unknown as Record<string, unknown>);
      };
      await ask('t_w', 'Write', { file_path: path.join(q.options.cwd!, 'x.txt'), content: 'x' });
      await ask('t_e', 'Edit', { file_path: path.join(q.options.cwd!, 'y.txt'), old_string: 'a', new_string: 'b' }, { suggestions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }, { type: 'addDirectories', directories: ['/tmp'], destination: 'localSettings' }] });
      await ask('t_q', 'AskUserQuestion', { questions: [
        { question: 'Which test runner?', header: 'Runner', options: [{ label: 'Vitest', description: 'fast' }, { label: 'Jest', description: 'classic' }], multiSelect: false },
        { question: 'Which checks?', header: 'Checks', options: [{ label: 'Lint', description: '' }, { label: 'Types', description: '' }], multiSelect: true },
      ] });
      q.result([u.uuid], { input: 10, output: 1, cost: 0 });
    };
    const items = await turn(thread.id, 'go');
    answer = () => ({ decision: 'allow' });
    const [deny, session, question] = decisions as any[];
    assert.equal(deny.behavior, 'deny');
    assert.match(deny.message, /declined.*not that file/);
    assert.equal(session.behavior, 'allow');
    assert.deepEqual(session.updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }, { type: 'addDirectories', directories: ['/tmp'], destination: 'session' }]);
    assert.deepEqual(question.updatedInput.answers, { 'Which test runner?': 'Vitest', 'Which checks?': 'Lint, Types' });
    const tools = items.filter((i): i is ToolItem => i.type === 'tool');
    assert.deepEqual(tools.map((t) => [t.name, t.status, t.approval?.kind, t.approval?.state]), [
      ['Write', 'declined', 'edit', 'denied'],
      ['Edit', 'completed', 'edit', 'approved'],
      ['AskUserQuestion', 'completed', 'question', 'approved'],
    ]);
    assert.deepEqual(tools[2].approval?.questions?.map((x) => [x.id, x.question, x.multiSelect]), [['q1', 'Which test runner?', false], ['q2', 'Which checks?', true]]);
  });

  test('errors are readable: authentication failure', async () => {
    const { thread } = newThread();
    scenario = async (u, q) => {
      q.init(u);
      q.emit({ type: 'assistant', message: { id: 'msg_err', role: 'assistant', model: '<synthetic>', content: [{ type: 'text', text: 'Not logged in · Please run /login' }] }, error: 'authentication_failed' });
      q.emit({ type: 'result', subtype: 'success', is_error: true, result: 'Not logged in · Please run /login', total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 }, modelUsage: {}, user_message_uuids: [u.uuid], terminal_reason: 'api_error' });
    };
    const e = end(await turn(thread.id, 'hello'));
    assert.equal(e.status, 'failed');
    assert.equal(e.error, 'Claude Code could not authenticate. Sign in again (Settings → Outside clients), or check the provider’s token. Not logged in · Please run /login');
    assert.equal(store.threads.get(thread.id)!.status, 'error');
  });

  test('errors are readable: error results and a process that dies', async () => {
    const { thread } = newThread();
    scenario = async (u, q) => {
      q.init(u);
      q.emit({ type: 'result', subtype: 'error_max_turns', is_error: true, total_cost_usd: 0, usage: {}, modelUsage: {}, errors: [], user_message_uuids: [u.uuid] });
    };
    assert.equal(end(await turn(thread.id, 'loop')).error, 'Claude Code stopped after reaching its maximum number of turns.');
    scenario = async (u, q) => {
      q.options.stderr?.('Error: something broke badly\n');
      q.close();
    };
    const e = end(await turn(thread.id, 'crash'));
    assert.equal(e.status, 'failed');
    assert.match(e.error ?? '', /exited before the turn finished.*something broke badly/);
  });

  test('interrupt stops the turn through query.interrupt()', async () => {
    const { thread } = newThread();
    scenario = async (u, q) => {
      q.init(u);
      // The response starts streaming and is cut off: message_start, the text block and its deltas.
      q.emit(...response('msg_i', [{ type: 'text', text: 'Working on it' }]).slice(0, 6));
      q.onInterrupt = () => q.emit({ type: 'result', subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.001, usage: {}, modelUsage: {}, errors: ['Request was aborted.'], user_message_uuids: [u.uuid], terminal_reason: 'aborted_streaming' });
    };
    await runtime.sendMessage(thread.id, { text: 'long task' });
    while (!(await store.getItems(thread.id)).some((i) => i.type === 'assistant')) await new Promise((r) => setTimeout(r, 5));
    await runtime.interrupt(thread.id);
    await waitIdle(thread.id);
    const items = await store.getItems(thread.id);
    assert.equal(end(items).status, 'interrupted');
    assert.ok(queries.at(-1)!.interrupted);
    assert.ok(items.some((i) => i.type === 'assistant' && i.text === 'Working on it' && !i.streaming));
  });

  test('steer: a message sent mid-turn is delivered and answered in the same turn', async () => {
    const { thread } = newThread();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    scenario = async (u, q) => {
      q.init(u);
      for (const m of response('msg_s1', [{ type: 'text', text: 'First answer.' }])) q.emit(m);
      await hold;
      // Claude Code finished this turn before reading the steer; it runs it as a follow-up turn.
      q.result([u.uuid], { input: 100, output: 10, cost: 0.001 }, {}, true);
      const steer = await q.take();
      assert.equal(steer?.priority, 'next');
      assert.deepEqual((steer as { origin?: unknown }).origin, { kind: 'human' });
      q.emit({ type: 'command_lifecycle', command_uuid: steer!.uuid, state: 'started' });
      for (const m of response('msg_s2', [{ type: 'text', text: 'Second answer.' }])) q.emit(m);
      q.result([steer!.uuid], { input: 200, output: 20, cost: 0.002 }, {}, true);
    };
    await runtime.sendMessage(thread.id, { text: 'first' });
    while (!(await store.getItems(thread.id)).some((i) => i.type === 'assistant')) await new Promise((r) => setTimeout(r, 5));
    const r = await runtime.sendMessage(thread.id, { text: 'also this' });
    assert.equal(r.queued, false, 'delivered immediately');
    release();
    await waitIdle(thread.id);
    const items = await store.getItems(thread.id);
    assert.deepEqual(items.map((i) => (i.type === 'user' ? `user:${i.text}${i.steered ? ' (steered)' : ''}` : i.type === 'assistant' ? i.text : i.type)), ['user:first', 'First answer.', 'user:also this (steered)', 'Second answer.', 'turn_end']);
    const e = end(items);
    assert.equal(e.status, 'completed');
    assert.equal(e.usage?.inputTokens, 300, 'usage of both results, recorded once');
    assert.equal(store.threads.get(thread.id)!.queued.length, 0);
  });

  test('restart resumes the saved session; usage is not double-counted; provider change starts fresh', async () => {
    const { thread } = newThread();
    scenario = async (u, q) => {
      q.init(u);
      q.result([u.uuid], { input: 100, output: 10, cost: 0.01 });
    };
    await turn(thread.id, 'one');
    const first = queries.at(-1)!;
    await engine.dispose(thread.id);
    assert.ok(first.closed, 'dispose kills the process');

    scenario = async (u, q) => {
      // A resumed session continues from the totals its transcript saved.
      Object.assign(q.totals, { inputTokens: 100, outputTokens: 10, costUSD: 0.01 });
      q.init(u);
      q.result([u.uuid], { input: 40, output: 4, cost: 0.004 });
    };
    const e = end(await turn(thread.id, 'two'));
    const second = queries.at(-1)!;
    assert.notEqual(second, first);
    assert.equal(second.options.resume, first.sessionId);
    assert.equal(e.usage?.inputTokens, 40);
    assert.ok(Math.abs((e.usage?.costUsd ?? 0) - 0.004) < 1e-9);

    // A third-party endpoint served through Claude Code: a new process with that provider's environment.
    const gw = registry.create({ name: 'Gateway', type: 'anthropic', runner: 'cli', baseUrl: 'https://gw.example/anthropic', apiKey: 'gw-key', models: [{ id: 'glm-5' }] });
    runtime.updateThread(thread.id, { model: { providerId: gw.id, modelId: 'glm-5' } });
    scenario = async (u, q) => {
      q.init(u);
      q.result([u.uuid], { input: 1, output: 1, cost: 0 });
    };
    await turn(thread.id, 'three');
    const third = queries.at(-1)!;
    assert.notEqual(third, second);
    assert.ok(second.closed);
    assert.equal(third.options.resume, undefined, 'a session is only resumed on the endpoint that created it');
    assert.equal(third.options.model, 'glm-5');
    assert.equal(third.options.env?.ANTHROPIC_BASE_URL, 'https://gw.example/anthropic');
    assert.equal(third.options.env?.ANTHROPIC_AUTH_TOKEN, 'gw-key');
    assert.equal(third.options.thinking, undefined, 'unknown third-party models keep Claude Code’s default thinking');
  });

  test('permission modes map to Claude Code modes', async () => {
    scenario = async (u, q) => {
      q.init(u);
      q.result([u.uuid], { input: 1, output: 1, cost: 0 });
    };
    const modes: [string, string, boolean | undefined][] = [];
    for (const pm of ['readonly', 'ask', 'auto', 'full'] as const) {
      const { thread } = newThread({ permissionMode: pm, modelId: 'haiku' });
      await turn(thread.id, 'hi');
      const o = queries.at(-1)!.options;
      modes.push([pm, o.permissionMode!, o.allowDangerouslySkipPermissions]);
      if (pm === 'ask') {
        assert.equal(o.model, 'haiku');
        assert.equal(o.thinking, undefined, 'Claude Code says this model has no adaptive thinking');
        assert.equal(o.effort, undefined, 'the model has no effort levels');
      }
    }
    assert.deepEqual(modes, [
      ['readonly', 'plan', undefined],
      ['ask', 'default', undefined],
      ['auto', 'acceptEdits', undefined],
      ['full', 'bypassPermissions', true],
    ]);
  });

  test('plan mode: approving the plan continues in the thread’s own mode', async () => {
    const { thread } = newThread({ permissionMode: 'full' });
    runtime.updateThread(thread.id, { planMode: true });
    let decision: any;
    scenario = async (u, q) => {
      q.init(u);
      const input = { plan: '1. Edit a.ts\n2. Run the tests' };
      for (const m of response('msg_p', [{ type: 'tool_use', id: 'toolu_plan', name: 'ExitPlanMode', input }])) q.emit(m);
      decision = await q.options.canUseTool!('ExitPlanMode', input, { signal: new AbortController().signal, toolUseID: 'toolu_plan', requestId: 'rp' } as never);
      q.emit(toolResult('toolu_plan', 'User has approved your plan.', { plan: input.plan }));
      q.result([u.uuid], { input: 1, output: 1, cost: 0 });
    };
    const items = await turn(thread.id, 'plan it');
    const o = queries.at(-1)!.options;
    assert.equal(o.permissionMode, 'plan');
    assert.equal(o.allowDangerouslySkipPermissions, true, 'a `full` thread may leave plan mode for bypass');
    assert.deepEqual(decision.updatedPermissions, [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }]);
    assert.equal(store.threads.get(thread.id)!.planMode, false);
    const plan = items.find((i): i is ToolItem => i.type === 'tool')!;
    assert.equal(plan.output, '1. Edit a.ts\n2. Run the tests', 'the plan stays visible on its row');
    assert.equal(plan.approval?.state, 'approved');

    // A read-only thread never leaves plan mode.
    for (const planMode of [false, true]) {
      const ro = newThread({ permissionMode: 'readonly' }).thread;
      runtime.updateThread(ro.id, { planMode });
      decision = undefined;
      const items = await turn(ro.id, 'plan it');
      assert.equal(decision.behavior, 'deny');
      assert.match(decision.message, /read-only/);
      assert.equal(decision.updatedPermissions, undefined);
      assert.equal(store.threads.get(ro.id)!.planMode, planMode);
      assert.ok(!items.some((i) => i.type === 'tool' && i.approval));
    }
  });

  test('a missing SDK fails the turn with a clear message', async () => {
    const { engine: broken } = createClaudeRuntime({ runtime, manager }, { loadSdk: async () => Promise.reject(new Error("Cannot find package '@anthropic-ai/claude-agent-sdk'")), detect: false });
    runtime.registerEngine(broken);
    try {
      const { thread } = newThread();
      const e = end(await turn(thread.id, 'hi'));
      assert.equal(e.status, 'failed');
      assert.match(e.error ?? '', /Claude Code could not be started: Cannot find package/);
    } finally {
      runtime.registerEngine(engine);
    }
  });

  // ───────────── conversations that change hands ─────────────

  const foreignTurn = (threadId: string, turnId: string, marker: string): Item[] => [
    { id: `f_${turnId}_1`, threadId, turnId, ts: Date.now() - 5000, type: 'user', text: `earlier question ${marker}` },
    { id: `f_${turnId}_2`, threadId, turnId, ts: Date.now() - 4000, type: 'assistant', text: `earlier answer ${marker}`, phase: 'final' },
    { id: `f_${turnId}_3`, threadId, turnId, ts: Date.now() - 3000, type: 'turn_end', status: 'completed', durationMs: 5 },
  ];
  const prompts: string[] = [];
  const echo: Scenario = async (u, q) => {
    const c = (u as unknown as { message: { content: unknown } }).message.content;
    prompts.push(typeof c === 'string' ? c : JSON.stringify(c));
    q.init(u);
    for (const m of response(`msg_${prompts.length}`, [{ type: 'text', text: 'noted' }])) q.emit(m);
    q.result([u.uuid], { input: 3, output: 1, cost: 0 });
  };

  test('handoff: turns Claude Code did not run reach a new session as a text record, once', async () => {
    const { thread } = newThread({ permissionMode: 'full' });
    await store.replaceItems(thread.id, foreignTurn(thread.id, 'tu_other', 'ALPHA'));
    scenario = echo;
    prompts.length = 0;
    assert.equal(end(await turn(thread.id, 'carry on')).status, 'completed');
    assert.match(prompts[0], /^<earlier_conversation>/);
    assert.ok(prompts[0].includes('earlier question ALPHA') && prompts[0].includes('earlier answer ALPHA'));
    assert.ok(prompts[0].trimEnd().endsWith('carry on'));
    assert.equal(end(await turn(thread.id, 'and again')).status, 'completed');
    assert.equal(prompts[1], 'and again');
    // A slash command must stay first in its message: the record waits for the next ordinary one.
    const slash = newThread({ permissionMode: 'full' }).thread;
    await store.replaceItems(slash.id, foreignTurn(slash.id, 'tu_other', 'BETA'));
    prompts.length = 0;
    await turn(slash.id, '/context');
    assert.equal(prompts[0], '/context');
    await turn(slash.id, 'thanks');
    assert.ok(prompts[1].startsWith('<earlier_conversation>') && prompts[1].includes('earlier question BETA'));
  });

  test('handoff: an imported Claude Code conversation uses the local snapshot, not the live source', async () => {
    const { thread, dir } = newThread({ permissionMode: 'full' });
    await store.replaceItems(thread.id, foreignTurn(thread.id, 'tu_imported', 'GAMMA'));
    store.updateThread(thread.id, { engineState: { imported: { source: 'claude-code', id: 'opaque', nativeId: '11111111-2222-3333-4444-555555555555', cwd: dir } } });
    scenario = echo;
    prompts.length = 0;
    assert.equal(end(await turn(thread.id, 'continue the import')).status, 'completed');
    const o = queries.at(-1)!.options;
    assert.equal(o.resume, undefined);
    assert.equal(o.forkSession, undefined);
    assert.match(prompts[0], /^<earlier_conversation>/);
    assert.ok(prompts[0].includes('earlier question GAMMA') && prompts[0].endsWith('continue the import'));
    await turn(thread.id, 'next question');
    assert.equal(prompts[1], 'next question', 'only the fresh session needs the snapshot');

    // The same rule applies in a different workspace.
    const other = newThread({ permissionMode: 'full' });
    await store.replaceItems(other.thread.id, foreignTurn(other.thread.id, 'tu_imported', 'DELTA'));
    store.updateThread(other.thread.id, { engineState: { imported: { source: 'claude-code', id: 'opaque', nativeId: '99999999-2222-3333-4444-555555555555', cwd: path.join(tmp, 'somewhere-else') } } });
    prompts.length = 0;
    assert.equal(end(await turn(other.thread.id, 'continue here')).status, 'completed');
    assert.equal(queries.at(-1)!.options.resume, undefined);
    assert.ok(prompts[0].includes('earlier question DELTA'));
  });
});
