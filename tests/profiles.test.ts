import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Settings, ToolProfile } from '../shared/types.ts';
import { buildSystemPrompt } from '../server/engines/native/prompt.ts';
import { editFile } from '../server/engines/native/tools/core.ts';
import type { BackgroundInfo, ToolEnv, ToolResult } from '../server/engines/native/tools/core.ts';
import { TOOL_PROFILES, toolsFor, validateArgs } from '../server/engines/native/tools/profiles.ts';
import { goalTools } from '../server/engines/native/tools/goal.ts';
import { threadTools } from '../server/engines/native/tools/threads.ts';
import { sanitizeSchema } from '../server/engines/native/protocols/dialects.ts';
import type { ToolBinding } from '../server/engines/native/tools/profiles.ts';
import { killAllJobs, resolveShell } from '../server/engines/native/tools/shell.ts';
import type { ShellInfo } from '../server/engines/native/tools/shell.ts';
import { profileFor } from '../server/providers/models.ts';
import { DEFAULT_SETTINGS } from '../server/store.ts';

const isWin = process.platform === 'win32';
let tmp: string;
let server: http.Server;
let pageUrl: string;
let seq = 0;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-profiles-'));
  server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><title>Fixture page</title></head><body><p>profile-fetch-marker</p></body></html>');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  pageUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/doc`;
});

after(async () => {
  killAllJobs();
  await new Promise((r) => server.close(r));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* a just-killed process may still hold the directory on Windows */
  }
});

function settingsFor(shell: Settings['shell'] = 'auto'): Settings {
  return { ...structuredClone(DEFAULT_SETTINGS), shell, proxy: { mode: 'none' } } as Settings;
}

function workspace(shell: Settings['shell'] = 'auto'): { dir: string; env: ToolEnv; sh: ShellInfo } {
  const dir = path.join(tmp, `ws${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  const settings = settingsFor(shell);
  const env: ToolEnv = { cwd: dir, threadId: `th_profiles_${seq}`, settings, model: { id: 'test-model', vision: true }, signal: new AbortController().signal };
  return { dir, env, sh: resolveShell(settings) };
}

/** A long-running command in the syntax of the given shell, printing a marker first. */
function longCommand(sh: ShellInfo): string {
  if (sh.kind === 'powershell') return 'Write-Output bg-marker; Start-Sleep -Seconds 30';
  if (sh.kind === 'cmd') return 'echo bg-marker & ping -n 30 127.0.0.1 >nul';
  return 'echo bg-marker; sleep 30';
}

function readCommand(sh: ShellInfo, file: string): string {
  if (sh.kind === 'powershell') return `Get-Content ${file}`;
  if (sh.kind === 'cmd') return `type ${file}`;
  return `cat ${file}`;
}

type Q = { question: string; header?: string; options?: { label: string; description?: string }[] };

/** How each vocabulary spells the common calls (exercising the vendor's argument names). */
interface Vocab {
  write?: [string, (file: string, content: string) => object];
  read?: [string, (file: string) => object];
  edit?: [string, (file: string, oldText: string, newText: string) => object];
  grep?: [string, (pattern: string) => object];
  glob?: [string, (pattern: string) => object];
  list?: [string, () => object];
  shell: [string | ((sh: ShellInfo) => string), (command: string) => object];
  background?: (command: string) => object;
  output?: [string, (bg: BackgroundInfo) => object];
  stop?: [string, (bg: BackgroundInfo) => object];
  todo: [string, (items: string[]) => object];
  fetch: [string, (url: string) => object];
  ask: [string, (q: Q) => object];
}

const opts2 = [
  { label: 'Keep', description: 'Leave it as is.' },
  { label: 'Change', description: 'Rewrite it.' },
];
const claudeVocab: Vocab = {
  write: ['Write', (f, c) => ({ file_path: f, content: c })],
  read: ['Read', (f) => ({ file_path: f, offset: 1, limit: 50 })],
  edit: ['Edit', (f, o, n) => ({ file_path: f, old_string: o, new_string: n })],
  grep: ['Grep', (p) => ({ pattern: p, output_mode: 'content', '-n': true })],
  glob: ['Glob', (p) => ({ pattern: p })],
  shell: ['Bash', (c) => ({ command: c, description: 'Run it' })],
  background: (c) => ({ command: c, run_in_background: true }),
  output: ['TaskOutput', (bg) => ({ task_id: bg.jobId, block: false })],
  stop: ['TaskStop', (bg) => ({ task_id: bg.jobId })],
  todo: ['TodoWrite', (items) => ({ todos: items.map((t) => ({ content: t, status: 'pending', activeForm: t })) })],
  fetch: ['WebFetch', (u) => ({ url: u, prompt: 'What does it say?' })],
  ask: ['AskUserQuestion', (q) => ({ questions: [{ ...q, multiSelect: false }] })],
};

const VOCABS: Record<ToolProfile, Vocab> = {
  codex: {
    shell: ['shell_command', (c) => ({ command: c, timeout_ms: 60_000 })],
    background: (c) => ({ command: c, background: true }),
    output: ['job_output', (bg) => ({ id: bg.jobId })],
    stop: ['job_stop', (bg) => ({ id: bg.jobId })],
    todo: ['update_plan', (items) => ({ plan: items.map((t) => ({ step: t, status: 'pending' })) })],
    fetch: ['web_fetch', (u) => ({ url: u })],
    ask: ['request_user_input', (q) => ({ questions: [{ id: 'choice', header: q.header, question: q.question, options: q.options }] })],
  },
  claude: claudeVocab,
  glm: { ...claudeVocab, todo: ['TodoWrite', (items) => ({ todos: items.map((t) => ({ content: t, status: 'in_progress', priority: 'high' })) })] },
  hunyuan: { ...claudeVocab, list: ['LS', () => ({ path: '.', ignore: ['*.tmp'] })] },
  gemini: {
    write: ['write_file', (f, c) => ({ file_path: f, content: c })],
    read: ['read_file', (f) => ({ file_path: f, start_line: 1, end_line: 40 })],
    edit: ['replace', (f, o, n) => ({ file_path: f, instruction: 'Update the greeting.', old_string: o, new_string: n })],
    grep: ['grep_search', (p) => ({ pattern: p })],
    glob: ['glob', (p) => ({ pattern: p })],
    list: ['list_directory', () => ({ dir_path: '.' })],
    shell: ['run_shell_command', (c) => ({ command: c, description: 'Run it' })],
    background: (c) => ({ command: c, is_background: true }),
    output: ['read_background_output', (bg) => ({ pid: bg.pid, lines: 20 })],
    todo: ['write_todos', (items) => ({ todos: items.map((t) => ({ description: t, status: 'blocked' })) })],
    fetch: ['web_fetch', (u) => ({ prompt: `Summarise ${u} please` })],
    ask: ['ask_user', (q) => ({ questions: [{ ...q, type: 'choice' }] })],
  },
  qwen: {
    write: ['write_file', (f, c) => ({ file_path: f, content: c })],
    read: ['read_file', (f) => ({ file_path: f, offset: 1, limit: 40 })],
    edit: ['edit', (f, o, n) => ({ file_path: f, old_string: o, new_string: n })],
    grep: ['grep_search', (p) => ({ pattern: p, limit: 20 })],
    glob: ['glob', (p) => ({ pattern: p })],
    list: ['list_directory', () => ({ path: '.' })],
    shell: ['run_shell_command', (c) => ({ command: c, timeout: 60_000 })],
    background: (c) => ({ command: c, is_background: true }),
    // Qwen Code reads background output from the log file with read_file.
    output: ['read_file', (bg) => ({ file_path: bg.logFile })],
    stop: ['task_stop', (bg) => ({ task_id: bg.jobId })],
    todo: ['todo_write', (items) => ({ todos: items.map((t, i) => ({ id: String(i + 1), content: t, status: 'pending' })) })],
    fetch: ['web_fetch', (u) => ({ url: u, prompt: 'What does it say?' })],
    ask: ['ask_user_question', (q) => ({ questions: [{ ...q, multiSelect: true }] })],
  },
  kimi: {
    write: ['WriteFile', (f, c) => ({ path: f, content: c })],
    read: ['ReadFile', (f) => ({ path: f, line_offset: 1, n_lines: 40 })],
    edit: ['StrReplaceFile', (f, o, n) => ({ path: f, edit: { old: o, new: n } })],
    grep: ['Grep', (p) => ({ pattern: p, output_mode: 'content' })],
    glob: ['Glob', (p) => ({ pattern: p })],
    shell: ['Shell', (c) => ({ command: c, timeout: 60 })],
    background: (c) => ({ command: c, run_in_background: true }),
    output: ['ShellOutput', (bg) => ({ id: bg.jobId })],
    stop: ['ShellStop', (bg) => ({ id: bg.jobId })],
    todo: ['SetTodoList', (items) => ({ todos: items.map((t) => ({ title: t, status: 'pending' })) })],
    fetch: ['FetchURL', (u) => ({ url: u })],
    ask: ['AskUser', (q) => ({ questions: [q] })],
  },
  'kimi-code': {
    write: ['Write', (f, c) => ({ path: f, content: c })],
    read: ['Read', (f) => ({ path: f, line_offset: 1, n_lines: 40 })],
    edit: ['Edit', (f, o, n) => ({ path: f, old_string: o, new_string: n })],
    grep: ['Grep', (p) => ({ pattern: p, output_mode: 'content', head_limit: 10 })],
    glob: ['Glob', (p) => ({ pattern: p, head_limit: 10 })],
    shell: ['Bash', (c) => ({ command: c, timeout: 60 })],
    background: (c) => ({ command: c, run_in_background: true }),
    output: ['TaskOutput', (bg) => ({ task_id: bg.jobId })],
    stop: ['TaskStop', (bg) => ({ task_id: bg.jobId, reason: 'test over' })],
    todo: ['TodoList', (items) => ({ todos: items.map((t) => ({ title: t, status: 'done' })) })],
    fetch: ['FetchURL', (u) => ({ url: u })],
    ask: ['AskUserQuestion', (q) => ({ questions: [{ ...q, multi_select: false }] })],
  },
  deepseek: {
    write: ['write', (f, c) => ({ file_path: f, content: c })],
    read: ['read', (f) => ({ file_path: f, offset: 1, limit: 40 })],
    edit: ['edit', (f, o, n) => ({ file_path: f, old_string: o, new_string: n })],
    grep: ['grep', (p) => ({ pattern: p, include: '*.txt' })],
    glob: ['glob', (p) => ({ pattern: p })],
    shell: [(sh) => (sh.kind === 'powershell' ? 'pwsh' : 'bash'), (c) => ({ command: c, description: 'Run the command', timeoutMs: 60_000 })],
    background: (c) => ({ command: c, description: 'Start it', run_in_background: true }),
    output: ['job_output', (bg) => ({ job_id: bg.jobId })],
    stop: ['job_kill', (bg) => ({ job_id: bg.jobId, reason: 'test over' })],
    todo: ['todo_write', (items) => ({ todos: items.map((t) => ({ content: t, status: 'in_progress' })) })],
    fetch: ['web_fetch', (u) => ({ url: u })],
    ask: ['ask_user_question', (q) => ({ questions: [{ id: 'q1', ...q, multi_select: false }] })],
  },
  grok: {
    write: ['write', (f, c) => ({ file_path: f, content: c })],
    read: ['read_file', (f) => ({ file_path: f, offset: 1, limit: 40 })],
    edit: ['search_replace', (f, o, n) => ({ file_path: f, old_string: o, new_string: n })],
    grep: ['grep', (p) => ({ pattern: p, output_mode: 'content' })],
    list: ['list_dir', () => ({ target_directory: '.' })],
    shell: ['run_terminal_command', (c) => ({ command: c, description: 'Run it' })],
    background: (c) => ({ command: c, block_until_ms: 0 }),
    output: ['get_command_or_subagent_output', (bg) => ({ task_ids: [bg.jobId] })],
    stop: ['kill_command_or_subagent', (bg) => ({ task_id: bg.jobId })],
    todo: ['todo_write', (items) => ({ todos: items.map((t, i) => ({ id: `t${i}`, content: t, status: 'pending' })) })],
    fetch: ['web_fetch', (u) => ({ url: u })],
    ask: ['ask_user_question', (q) => ({ questions: [q] })],
  },
  mimo: {
    write: ['write', (f, c) => ({ file_path: f, content: c })],
    read: ['read', (f) => ({ file_path: f })],
    edit: ['edit', (f, o, n) => ({ file_path: f, old_string: o, new_string: n })],
    grep: ['grep', (p) => ({ pattern: p, include: '*.txt' })],
    glob: ['glob', (p) => ({ pattern: p })],
    shell: ['bash', (c) => ({ command: c, description: 'Run it', timeout: 60_000 })],
    todo: ['todowrite', (items) => ({ todos: items.map((t) => ({ content: t, status: 'pending' })) })],
    fetch: ['webfetch', (u) => ({ url: u, format: 'markdown' })],
    ask: ['question', (q) => ({ questions: [{ ...q, multiple: true }] })],
  },
  minimax: {
    write: ['write', (f, c) => ({ path: f, content: c })],
    read: ['read', (f) => ({ path: f, offset: 1, limit: 40 })],
    edit: ['edit', (f, o, n) => ({ file_path: f, old_string: o, new_string: n })],
    grep: ['grep', (p) => ({ pattern: p, ignoreCase: true, limit: 20 })],
    glob: ['glob', (p) => ({ pattern: p, limit: 20 })],
    list: ['ls', () => ({ limit: 50 })],
    shell: ['bash', (c) => ({ command: c, timeout: 60 })],
    background: (c) => ({ command: c, run_in_background: true }),
    output: ['task_output', (bg) => ({ task_id: bg.jobId })],
    stop: ['task_stop', (bg) => ({ task_id: bg.jobId })],
    todo: ['todowrite', (items) => ({ todos: items.map((t) => ({ content: t, status: 'pending', priority: 'medium' })) })],
    fetch: ['web_fetch', (u) => ({ url: u })],
    ask: ['ask_user', (q) => ({ title: 'Choose', steps: [{ question: q.question, header: q.header, options: q.options, selectionMode: 'single' }] })],
  },
  generic: {
    write: ['write', (f, c) => ({ file_path: f, content: c })],
    read: ['read', (f) => ({ file_path: f })],
    edit: ['edit', (f, o, n) => ({ file_path: f, old_string: o, new_string: n })],
    grep: ['grep', (p) => ({ pattern: p })],
    glob: ['glob', (p) => ({ pattern: p })],
    list: ['list', () => ({ path: '.' })],
    shell: [(sh) => (sh.kind === 'powershell' ? 'pwsh' : 'bash'), (c) => ({ command: c })],
    background: (c) => ({ command: c, run_in_background: true }),
    output: ['job_output', (bg) => ({ id: bg.jobId })],
    stop: ['job_stop', (bg) => ({ id: bg.jobId })],
    todo: ['todo_write', (items) => ({ todos: items.map((t) => ({ content: t, status: 'pending' })) })],
    fetch: ['web_fetch', (u) => ({ url: u })],
    ask: ['ask_user', (q) => ({ questions: [q] })],
  },
};

function find(tools: ToolBinding[], name: string): ToolBinding {
  const b = tools.find((t) => t.spec.name === name);
  assert.ok(b, `tool ${name} missing; have ${tools.map((t) => t.spec.name).join(', ')}`);
  return b;
}

/** Validate and run one call the way the engine does. */
async function call(tools: ToolBinding[], env: ToolEnv, name: string, args: object): Promise<ToolResult> {
  const b = find(tools, name);
  const a = structuredClone(args) as Record<string, unknown>;
  const invalid = validateArgs(b.spec, a);
  assert.equal(invalid, undefined, `${name}: ${invalid}`);
  assert.equal(typeof b.title(a, env), 'string');
  assert.ok(b.run, `${name} has no implementation`);
  return b.run(env, a);
}

// ───────────── structure ─────────────

const SCHEMA_TYPES = new Set(['object', 'string', 'number', 'integer', 'boolean', 'array']);

function checkSchema(where: string, s: any): void {
  assert.ok(s && typeof s === 'object', `${where}: schema must be an object`);
  if (s.anyOf || s.oneOf) {
    for (const [i, sub] of (s.anyOf ?? s.oneOf).entries()) checkSchema(`${where}|${i}`, sub);
    return;
  }
  assert.ok(SCHEMA_TYPES.has(s.type), `${where}: bad type ${JSON.stringify(s.type)}`);
  if (s.enum) assert.ok(Array.isArray(s.enum) && s.enum.length > 0, `${where}: empty enum`);
  if (s.type === 'array') checkSchema(`${where}[]`, s.items);
  if (s.type === 'object' && s.properties) {
    for (const [k, v] of Object.entries(s.properties)) checkSchema(`${where}.${k}`, v);
    for (const r of s.required ?? []) assert.ok(r in s.properties, `${where}: required "${r}" is not a property`);
  }
}

const shells: ShellInfo[] = [
  { kind: 'bash', path: 'bash', label: 'bash', argv: (c) => ['-c', c] },
  { kind: 'powershell', path: 'pwsh', label: 'PowerShell', argv: (c) => ['-Command', c] },
];

test('every profile yields unique tool names and valid JSON-Schema parameters', () => {
  assert.deepEqual([...TOOL_PROFILES].sort(), Object.keys(VOCABS).sort(), 'the test covers every profile');
  for (const profile of TOOL_PROFILES) {
    for (const sh of shells) {
      for (const freeform of [false, true]) {
        const tools = toolsFor(profile, { shell: sh, freeform });
        const names = tools.map((t) => t.spec.name);
        assert.equal(new Set(names).size, names.length, `${profile}: duplicate names in ${names.join(', ')}`);
        for (const t of tools) {
          const where = `${profile}/${t.spec.name}`;
          assert.match(t.spec.name, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/, `${where}: tool name`);
          assert.ok(t.spec.description.length > 20, `${where}: description`);
          const p = t.spec.parameters as any;
          assert.equal(p.type, 'object', `${where}: parameters must be an object schema`);
          assert.equal(typeof p.properties, 'object', `${where}: properties`);
          checkSchema(where, p);
          assert.doesNotThrow(() => JSON.parse(JSON.stringify(t.spec)), `${where}: serialisable`);
          if (t.access === 'shell') assert.ok(t.command, `${where}: shell tools expose the command for permission checks`);
          if (t.access === 'write') assert.ok(t.writes, `${where}: write tools expose the files they change`);
          if (t.kind === 'question') assert.ok(t.questions, `${where}: question tools extract questions`);
          else assert.ok(t.run, `${where}: runnable`);
        }
      }
    }
    assert.deepEqual(toolsFor(profile, { shell: shells[0], freeform: false, chatOnly: true }), []);
  }
});

test('the conversation’s own tools (goal, read_thread) fit every vocabulary and every vendor’s schema rules', () => {
  const extra = [
    ...goalTools({ get: () => undefined, create: () => ({}) as never, update: () => ({}) as never }),
    ...threadTools({ title: () => undefined, read: async () => undefined }),
  ];
  for (const profile of TOOL_PROFILES) {
    // The engine skips a tool whose name the vocabulary already uses: it would silently be missing.
    const taken = new Set(toolsFor(profile, { shell: shells[0], freeform: false }).map((t) => t.spec.name));
    for (const t of extra) {
      const where = `${profile}/${t.spec.name}`;
      assert.ok(!taken.has(t.spec.name), `${where}: clashes with the vocabulary`);
      assert.match(t.spec.name, /^[A-Za-z][A-Za-z0-9_-]{0,63}$/, `${where}: tool name`);
      assert.ok(t.spec.description.length > 20, `${where}: description`);
      checkSchema(where, t.spec.parameters);
      assert.ok(t.run, `${where}: runnable`);
    }
  }
  // Every vendor's schema rules keep what the model must send.
  for (const rules of [undefined, { drop: ['$schema', '$id', '$comment'] }, { drop: ['$schema', '$id', '$comment'], rootObject: true }]) {
    for (const t of extra) {
      const s = sanitizeSchema(t.spec.parameters, rules) as { type: string; properties: Record<string, unknown>; required?: string[] };
      assert.equal(s.type, 'object', t.spec.name);
      for (const r of s.required ?? []) assert.ok(s.properties[r], `${t.spec.name}: required ${r} survives`);
    }
  }
  const read = extra.find((t) => t.spec.name === 'read_thread')!;
  assert.deepEqual((read.spec.parameters as { required: string[] }).required, ['thread_id']);
});

test('every profile covers the core capabilities under its own names', () => {
  for (const profile of TOOL_PROFILES) {
    const tools = toolsFor(profile, { shell: shells[0], freeform: false });
    const kinds = new Set(tools.map((t) => t.kind));
    for (const k of ['shell', 'todo', 'question', 'fetch'] as const) assert.ok(kinds.has(k), `${profile}: no ${k} tool`);
    assert.ok(kinds.has('edit') || kinds.has('patch'), `${profile}: no edit or patch tool`);
    // Codex deliberately leaves reading and searching to the shell (`rg`, `cat`).
    if (profile !== 'codex') {
      for (const k of ['read', 'write', 'search'] as const) assert.ok(kinds.has(k), `${profile}: no ${k} tool`);
      assert.ok(kinds.has('glob') || kinds.has('list'), `${profile}: no glob or list tool`);
    }
    const v = VOCABS[profile];
    // MiMo Code has no background shell; every other vocabulary controls background jobs.
    if (profile !== 'mimo') assert.ok(v.background && (v.output || v.stop), `${profile}: background jobs`);
    for (const key of ['write', 'read', 'edit', 'grep', 'glob', 'list', 'output', 'stop', 'todo', 'fetch', 'ask'] as const) {
      const entry = v[key];
      if (entry) find(tools, entry[0]);
    }
  }
});

test('validateArgs enforces required parameters and repairs harmless type slips', () => {
  for (const profile of TOOL_PROFILES) {
    for (const t of toolsFor(profile, { shell: shells[0], freeform: false })) {
      const required: string[] = (t.spec.parameters as any).required ?? [];
      const msg = validateArgs(t.spec, {});
      if (required.length) assert.match(msg ?? '', new RegExp(`Missing required parameter \`${required[0].replace(/[-[\]]/g, '\\$&')}\``), `${profile}/${t.spec.name}`);
      else assert.equal(msg, undefined, `${profile}/${t.spec.name}`);
    }
  }
  const claude = toolsFor('claude', { shell: shells[0], freeform: false });
  const read = find(claude, 'Read').spec;
  const a: Record<string, unknown> = { file_path: 'x', offset: '3', limit: 10 };
  assert.equal(validateArgs(read, a), undefined);
  assert.equal(a.offset, 3, 'numeric strings become numbers');
  assert.match(validateArgs(read, { file_path: { nope: 1 } }) ?? '', /must be of type string/);
  const kimi = toolsFor('kimi-code', { shell: shells[0], freeform: false });
  const g: Record<string, unknown> = { pattern: 'x', head_limit: '5' };
  assert.equal(validateArgs(find(kimi, 'Grep').spec, g), undefined);
  assert.equal(g.head_limit, 5, 'integer parameters accept numeric strings');
  const grok = toolsFor('grok', { shell: shells[0], freeform: false });
  const o: Record<string, unknown> = { task_ids: 'bg_1' };
  assert.equal(validateArgs(find(grok, 'get_command_or_subagent_output').spec, o), undefined);
  assert.deepEqual(o.task_ids, ['bg_1'], 'a single id becomes a one-element list');
  const todo: Record<string, unknown> = { todos: '[{"content":"a","status":"pending"}]' };
  assert.equal(validateArgs(find(claude, 'TodoWrite').spec, todo), undefined);
  assert.ok(Array.isArray(todo.todos), 'arrays sent as JSON text are parsed');
});

test('profileFor maps vendor families to their own harness vocabularies', () => {
  const want: Record<string, ToolProfile> = { gpt: 'codex', claude: 'claude', gemini: 'gemini', qwen: 'qwen', kimi: 'kimi-code', deepseek: 'deepseek', glm: 'glm', grok: 'grok', mimo: 'mimo', minimax: 'minimax', hunyuan: 'hunyuan', doubao: 'claude', mistral: 'generic', other: 'generic', 'some-future-family': 'generic' };
  for (const [family, profile] of Object.entries(want)) assert.equal(profileFor(family as any), profile, family);
});

// ───────────── end to end through each binding ─────────────

async function waitFor(check: () => Promise<boolean>, ms = 8000): Promise<boolean> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await check()) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

async function exercise(profile: ToolProfile, shellSetting: Settings['shell'] = 'auto'): Promise<void> {
  const { dir, env, sh } = workspace(shellSetting);
  const tools = toolsFor(profile, { shell: sh, freeform: false });
  const v = VOCABS[profile];
  const file = 'notes/hello.txt';
  const abs = path.join(dir, 'notes', 'hello.txt');
  const shellName = typeof v.shell[0] === 'function' ? v.shell[0](sh) : v.shell[0];

  // write → read → edit → read → grep
  if (v.write) {
    const w = await call(tools, env, v.write[0], v.write[1](file, 'alpha line\n    indented beta\ngamma line\n'));
    assert.ok(!w.isError && w.diffs?.length, `${profile}: write`);
  } else {
    const patch = `*** Begin Patch\n*** Add File: ${file}\n+alpha line\n+    indented beta\n+gamma line\n*** End Patch\n`;
    const w = await call(tools, env, 'apply_patch', { input: patch });
    assert.match(w.output, /A notes\/hello\.txt/, `${profile}: patch add`);
  }
  assert.equal(fs.readFileSync(abs, 'utf8'), 'alpha line\n    indented beta\ngamma line\n');

  if (v.read) {
    const r = await call(tools, env, v.read[0], v.read[1](file));
    assert.match(r.output, /1\talpha line/, `${profile}: read`);
    // Absolute Windows paths and Git Bash style paths reach the same file.
    const viaAbs = await call(tools, env, v.read[0], v.read[1](abs));
    assert.match(viaAbs.output, /gamma line/, `${profile}: absolute path`);
    if (isWin) {
      const gitBash = `/${abs[0].toLowerCase()}/${abs.slice(3).replace(/\\/g, '/')}`;
      const viaGitBash = await call(tools, env, v.read[0], v.read[1](gitBash));
      assert.match(viaGitBash.output, /gamma line/, `${profile}: /c/ style path`);
    }
  }

  if (v.edit) {
    const e = await call(tools, env, v.edit[0], v.edit[1](file, 'alpha line', 'ALPHA line'));
    assert.ok(e.diffs?.[0]?.added === 1, `${profile}: edit diff`);
  } else {
    const patch = `*** Begin Patch\n*** Update File: ${file}\n@@\n-alpha line\n+ALPHA line\n     indented beta\n*** End Patch\n`;
    await call(tools, env, 'apply_patch', { input: patch });
  }
  assert.match(fs.readFileSync(abs, 'utf8'), /^ALPHA line\n/, `${profile}: edited content`);

  if (v.grep) {
    const g = await call(tools, env, v.grep[0], v.grep[1]('ALPHA'));
    assert.match(g.output, /hello\.txt/, `${profile}: grep finds the file`);
    const none = await call(tools, env, v.grep[0], v.grep[1]('no-such-text-anywhere'));
    assert.match(none.output, /No matches/, `${profile}: grep without matches`);
  }
  if (v.glob) {
    const g = await call(tools, env, v.glob[0], v.glob[1]('*.txt'));
    assert.match(g.output, /hello\.txt/, `${profile}: glob`);
  }
  if (v.list) {
    const l = await call(tools, env, v.list[0], v.list[1]());
    assert.match(l.output, /notes\//, `${profile}: list`);
  }

  // shell
  const s = await call(tools, env, shellName, v.shell[1]('echo profile-shell-ok'));
  assert.ok(!s.isError, `${profile}: shell failed: ${s.output}`);
  assert.match(s.output, /profile-shell-ok/, `${profile}: shell output`);
  if (!v.read) {
    const viaShell = await call(tools, env, shellName, v.shell[1](readCommand(sh, 'notes/hello.txt')));
    assert.match(viaShell.output, /indented beta/, `${profile}: read through the shell`);
  }
  const failing = await call(tools, env, shellName, v.shell[1]('exit 3'));
  assert.ok(failing.isError && failing.exitCode === 3, `${profile}: a failing command is an error`);

  // todo
  const td = await call(tools, env, v.todo[0], v.todo[1](['first step', 'second step']));
  assert.equal(td.todos?.length, 2, `${profile}: todo list`);
  assert.equal(td.todos?.[0].text, 'first step');

  // question
  const askB = find(tools, v.ask[0]);
  const askArgs = v.ask[1]({ question: 'Keep the file?', header: 'File', options: opts2 }) as Record<string, unknown>;
  assert.equal(validateArgs(askB.spec, askArgs), undefined, `${profile}: ask args`);
  const qs = askB.questions!(askArgs);
  assert.equal(qs.length, 1, `${profile}: one question`);
  assert.equal(qs[0].question, 'Keep the file?');
  assert.deepEqual(qs[0].options?.map((o) => o.label), ['Keep', 'Change'], `${profile}: options`);
  assert.equal(askB.title(askArgs, env), 'Keep the file?');

  // web fetch (local fixture server)
  const f = await call(tools, env, v.fetch[0], v.fetch[1](pageUrl));
  assert.match(f.output, /profile-fetch-marker/, `${profile}: fetch`);

  // background job: start → output → stop
  if (v.background) {
    const bg = await call(tools, env, shellName, v.background(longCommand(sh)));
    assert.ok(bg.background, `${profile}: started in the background: ${bg.output}`);
    const info = bg.background!;
    assert.ok(info.jobId && info.pid, `${profile}: job id and pid`);
    if (profile === 'gemini') assert.match(bg.output, new RegExp(`PID: ${info.pid}`));
    else assert.ok(bg.output.includes(info.jobId), `${profile}: the note names the job id`);
    if (v.output) {
      const out = v.output;
      let seen = bg.output.includes('bg-marker');
      const ok = await waitFor(async () => {
        const r = await call(tools, env, out[0], out[1](info));
        seen ||= r.output.includes('bg-marker');
        return seen;
      });
      assert.ok(ok, `${profile}: background output`);
    }
    assert.ok(info.logFile && (await waitFor(async () => fs.existsSync(info.logFile!) && fs.readFileSync(info.logFile!, 'utf8').includes('bg-marker'))), `${profile}: output mirrored to the log file`);
    if (v.stop) {
      const st = await call(tools, env, v.stop[0], v.stop[1](info));
      assert.match(st.output, /Stopped background job|already exited/, `${profile}: stop`);
    }
  }
}

for (const profile of TOOL_PROFILES) {
  test(`${profile}: write, read, edit, search, shell, todo, question, fetch and background jobs run through the vendor's names`, async () => {
    await exercise(profile);
  });
}

test('Windows shells: every profile runs commands in PowerShell and cmd.exe', { skip: !isWin }, async () => {
  for (const shellSetting of ['powershell', 'cmd'] as const) {
    for (const profile of TOOL_PROFILES) {
      const { env, sh } = workspace(shellSetting);
      assert.equal(sh.kind, shellSetting);
      const tools = toolsFor(profile, { shell: sh, freeform: false });
      const v = VOCABS[profile];
      const name = typeof v.shell[0] === 'function' ? v.shell[0](sh) : v.shell[0];
      if (profile === 'deepseek' || profile === 'generic') assert.equal(name, shellSetting === 'powershell' ? 'pwsh' : 'bash');
      const desc = find(tools, name).spec.description;
      assert.match(desc, shellSetting === 'powershell' ? /PowerShell syntax/ : /cmd\.exe syntax/, `${profile}: description names the shell`);
      const r = await call(tools, env, name, v.shell[1]('echo win-shell-ok'));
      assert.ok(!r.isError, `${profile}/${shellSetting}: ${r.output}`);
      assert.match(r.output, /win-shell-ok/);
    }
  }
  // One full pass including background jobs on PowerShell.
  await exercise('deepseek', 'powershell');
});

// ───────────── vendor-specific semantics ─────────────

test('tolerant edit matching is limited to the vocabularies whose harness has it', async () => {
  const src = 'function f() {\n    if (x) {\n        return 1;\n    }\n}\n';
  for (const [profile, tolerant] of [['glm', true], ['mimo', true], ['claude', false], ['deepseek', false]] as const) {
    const { dir, env, sh } = workspace();
    fs.writeFileSync(path.join(dir, 'f.js'), src);
    const tools = toolsFor(profile, { shell: sh, freeform: false });
    const v = VOCABS[profile];
    const args = v.edit![1]('f.js', '  if (x) {\n      return 1;\n  }', '  if (x) {\n      return 2;\n  }');
    if (tolerant) {
      const r = await call(tools, env, v.edit![0], args);
      assert.match(r.output, /ignoring differences in indentation/, profile);
      assert.equal(fs.readFileSync(path.join(dir, 'f.js'), 'utf8'), 'function f() {\n    if (x) {\n        return 2;\n    }\n}\n', `${profile}: re-indented to the file's indentation`);
    } else {
      await assert.rejects(Promise.resolve(call(tools, env, v.edit![0], args)), /not found/, profile);
    }
  }
});

test('editFile lenient strategies: trailing whitespace, surrounding whitespace, escapes, CRLF and ambiguity', async () => {
  const { dir, env } = workspace();
  const put = (name: string, text: string) => fs.writeFileSync(path.join(dir, name), text);
  const get = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8');
  put('a.txt', 'one  \ntwo\nthree\n');
  await editFile(env, { path: 'a.txt', edits: [{ old: 'one\ntwo', new: 'uno\ndos' }], lenient: true });
  assert.equal(get('a.txt'), 'uno\ndos\nthree\n');
  put('b.txt', 'x = 1\n\tdeep();\ny = 2\n');
  await editFile(env, { path: 'b.txt', edits: [{ old: 'x = 1\n deep();  \ny = 2', new: 'x = 3' }], lenient: true });
  assert.equal(get('b.txt'), 'x = 3\n');
  put('c.txt', 'say("hi")\nnext\n');
  await editFile(env, { path: 'c.txt', edits: [{ old: 'say(\\"hi\\")\\nnext', new: 'say(\\"bye\\")\\nnext' }], lenient: true });
  assert.equal(get('c.txt'), 'say("bye")\nnext\n');
  put('d.txt', 'a\r\n  b\r\nc\r\n');
  await editFile(env, { path: 'd.txt', edits: [{ old: 'a\nb', new: 'A\nB' }], lenient: true });
  assert.equal(get('d.txt'), 'A\r\nB\r\nc\r\n', 'CRLF files keep CRLF');
  put('e.txt', '  dup\n  dup\n');
  await assert.rejects(editFile(env, { path: 'e.txt', edits: [{ old: 'dup', new: 'x' }], lenient: true }), /occurs 2 times/);
  await assert.rejects(editFile(env, { path: 'e.txt', edits: [{ old: 'absent', new: 'x' }], lenient: true }), /not found/);
  put('g.txt', 'k:\n  dup \nk:\n  dup\n');
  await assert.rejects(editFile(env, { path: 'g.txt', edits: [{ old: 'k:\n dup', new: 'x' }], lenient: true }), /occurs 2 times .*ignoring/);
  // Exact behaviour is unchanged when lenient matching is off.
  put('f.txt', 'one  \ntwo\n');
  await assert.rejects(editFile(env, { path: 'f.txt', edits: [{ old: 'one\ntwo', new: 'x' }] }), /not found/);
});

test('Kimi Code: negative line_offset reads the tail, TodoList without todos reads the list back', async () => {
  const { dir, env, sh } = workspace();
  fs.writeFileSync(path.join(dir, 'log.txt'), Array.from({ length: 50 }, (_, i) => `entry ${i + 1}`).join('\n') + '\n');
  const tools = toolsFor('kimi-code', { shell: sh, freeform: false });
  const tail = await call(tools, env, 'Read', { path: 'log.txt', line_offset: -3 });
  assert.match(tail.output, /48\tentry 48/);
  assert.match(tail.output, /50\tentry 50/);
  assert.doesNotMatch(tail.output, /\tentry 47\n/);
  const cut = await call(tools, env, 'Read', { path: 'log.txt', max_chars: 40 });
  assert.match(cut.output, /Output cut at 40 characters/);
  assert.match((await call(tools, env, 'TodoList', {})).output, /empty/);
  await call(tools, env, 'TodoList', { todos: [{ title: 'write tests', status: 'in_progress' }, { title: 'ship', status: 'pending' }] });
  const back = await call(tools, env, 'TodoList', {});
  assert.match(back.output, /\[~\] write tests/);
  assert.match(back.output, /\[ \] ship/);
});

test('Grok Build: the tool names are the ones the official CLI shows its model', async () => {
  const { env, sh, dir } = workspace();
  const tools = toolsFor('grok', { shell: sh, freeform: false });
  // From the tool table of @xai-official/grok 1.0.89 (spawn_subagent is bound with the sub-agent tools).
  assert.deepEqual(
    tools.map((t) => t.spec.name),
    ['run_terminal_command', 'read_file', 'write', 'search_replace', 'list_dir', 'glob', 'grep', 'todo_write', 'web_fetch', 'get_command_or_subagent_output', 'kill_command_or_subagent', 'ask_user_question'],
  );
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export {};\n');
  fs.writeFileSync(path.join(dir, 'src', 'b.md'), '# b\n');
  const found = await call(tools, env, 'glob', { glob_pattern: '**/*.ts' });
  assert.match(found.output ?? '', /src[\\/]a\.ts/);
  assert.doesNotMatch(found.output ?? '', /b\.md/);
  const scoped = await call(tools, env, 'glob', { glob_pattern: '*.md', target_directory: 'src' });
  assert.match(scoped.output ?? '', /b\.md/);
});

test('Grok Build: todo_write with merge updates items by id', async () => {
  const { env, sh } = workspace();
  const tools = toolsFor('grok', { shell: sh, freeform: false });
  await call(tools, env, 'todo_write', { todos: [{ id: 'a', content: 'plan', status: 'in_progress' }, { id: 'b', content: 'build', status: 'pending' }] });
  const merged = await call(tools, env, 'todo_write', { merge: true, todos: [{ id: 'a', content: 'plan', status: 'completed' }, { id: 'c', content: 'verify', status: 'pending' }] });
  assert.deepEqual(
    merged.todos?.map((t) => [t.text, t.status]),
    [
      ['plan', 'completed'],
      ['build', 'pending'],
      ['verify', 'pending'],
    ],
  );
});

test('Gemini CLI: list_background_processes and tail reads by PID', async () => {
  const { env, sh } = workspace();
  const tools = toolsFor('gemini', { shell: sh, freeform: false });
  const bg = await call(tools, env, 'run_shell_command', { command: longCommand(sh), is_background: true });
  const pid = bg.background!.pid!;
  const list = await call(tools, env, 'list_background_processes', {});
  assert.match(list.output, new RegExp(`PID ${pid}\\): running`));
  assert.ok(await waitFor(async () => /bg-marker/.test((await call(tools, env, 'read_background_output', { pid, lines: 5 })).output)), 'tail read by PID');
  killAllJobs();
});

test('system prompt carries the vendor conventions of each profile', async () => {
  const { dir, sh, env } = workspace();
  const notes: [ToolProfile, RegExp][] = [
    ['codex', /request_user_input/],
    ['claude', /TaskOutput/],
    ['gemini', /instruction/],
    ['qwen', /task_stop/],
    ['kimi-code', /negative `line_offset`/],
    ['deepseek', /job_output/],
    ['grok', /block_until_ms/],
    ['mimo', /cannot run in the background/],
    ['minimax', /`edit` takes `file_path`/],
  ];
  for (const [profile, re] of notes) {
    const tools = toolsFor(profile, { shell: sh, freeform: false });
    const text = await buildSystemPrompt({
      model: { id: 'test-model' },
      providerName: 'Test',
      profile,
      cwd: dir,
      workspaceRoot: dir,
      workspaceName: 'ws',
      shell: sh,
      settings: env.settings,
      permissionMode: 'auto',
      planMode: false,
      chatOnly: false,
      tools,
    });
    assert.match(text, re, profile);
    // The generic guidance names this vocabulary's own read and edit tools.
    for (const kind of profile === 'codex' ? ['patch'] : ['read', 'edit']) {
      const name = tools.find((b) => b.kind === kind)!.spec.name;
      assert.ok(text.includes(`\`${name}\``), `${profile}: names ${name}`);
    }
  }
});
