#!/usr/bin/env node
// A scripted Agent Client Protocol (v1) agent used by the ACP engine tests.
// It speaks newline-delimited JSON-RPC 2.0 on stdio, like Gemini CLI or Kimi Code do.
//
// Behaviour is selected through environment variables and markers in the prompt text:
//   FAKE_ACP_STATE=<dir>     where to keep the request log, saved sessions and the auth marker
//   FAKE_ACP_AUTH=required   refuse sessions until authenticated
//   FAKE_ACP_LEGACY=1        report models the pre-config-option way (models + session/set_model)
//   FAKE_ACP_BARE=1          no modes, no models, no load support (a minimal agent)
//   --login                  terminal-auth entry point: mark as signed in and exit 0
//   [slow] [read] [terminal] [refuse] [state] [crash] [fswrite] [plain] in the prompt
//   [oc-tools]   message shapes recorded from opencode 2.2 (bare tool names, no diff for `write`)
//   [kimi-write] message shapes recorded from Kimi Code 2.7 (prose titles, usage after the answer)
//   [qwen-tools] message shapes recorded from Qwen Code 0.28 (result objects, usage in `_meta`)
//   FAKE_ACP_UNTRUSTED=1     like Gemini CLI in a folder it does not trust: privileged modes are
//                            refused, and "always allow" makes the step fail
//   FAKE_ACP_NEW_DELAY=<ms>  session/new takes this long
//   [fswrite:<path>]  write a file at a path relative to the session folder
//   [terminal-bg]     run a command that leaves a background process holding its output open

import fs from 'node:fs';
import path from 'node:path';

const STATE = process.env.FAKE_ACP_STATE || '';
const LEGACY = process.env.FAKE_ACP_LEGACY === '1';
const BARE = process.env.FAKE_ACP_BARE === '1';
const UNTRUSTED = process.env.FAKE_ACP_UNTRUSTED === '1';
const UNTRUSTED_REASON = 'Cannot enable privileged approval modes in an untrusted folder.';
const authFile = STATE ? path.join(STATE, 'auth') : '';
const sessionsFile = STATE ? path.join(STATE, 'sessions.json') : '';

function log(kind, data) {
  if (!STATE) return;
  try {
    fs.mkdirSync(STATE, { recursive: true });
    fs.appendFileSync(path.join(STATE, 'log.jsonl'), JSON.stringify({ kind, pid: process.pid, ...data }) + '\n');
  } catch {
    /* logging is best effort */
  }
}

if (process.argv.includes('--login')) {
  // Terminal authentication: a real agent would run its device-code flow here.
  if (authFile) {
    fs.mkdirSync(STATE, { recursive: true });
    fs.writeFileSync(authFile, 'terminal');
  }
  log('login', { argv: process.argv.slice(2), env: process.env.FAKE_ACP_LOGIN_ENV ?? null });
  process.exit(process.env.FAKE_ACP_LOGIN_FAIL === '1' ? 1 : 0);
}

let authed = process.env.FAKE_ACP_AUTH !== 'required';
let apiKey = null;
const isAuthed = () => authed || (authFile && fs.existsSync(authFile));

/** @type {Map<string, any>} */
const sessions = new Map();
let clientCaps = {};
let nextId = 1;
const pending = new Map();
let seq = 0;

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
}
function notify(method, params) {
  send({ method, params });
}
function request(method, params) {
  const id = `a${nextId++}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    send({ id, method, params });
  });
}
const update = (sessionId, u) => notify('session/update', { sessionId, update: u });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

const MODES = [
  { id: 'default', name: 'Default', description: 'Prompts for approval' },
  { id: 'autoEdit', name: 'Auto Edit', description: 'Auto-approves edit tools' },
  { id: 'yolo', name: 'YOLO', description: 'Auto-approves all tools' },
  { id: 'plan', name: 'Plan', description: 'Read-only mode' },
];
const MODELS = [
  { id: 'fake-pro', name: 'Fake Pro', description: 'The careful one' },
  { id: 'fake-flash', name: 'Fake Flash', description: 'The quick one' },
];

function configOptions(s) {
  if (BARE || LEGACY) return undefined;
  return [
    { type: 'select', id: 'model', name: 'Model', category: 'model', currentValue: s.model, options: MODELS.map((m) => ({ value: m.id, name: m.name, description: m.description })) },
    {
      type: 'select',
      id: 'thinking',
      name: 'Thinking',
      category: 'thought_level',
      currentValue: s.thinking,
      options: [
        { group: 'levels', name: 'Levels', options: ['off', 'low', 'high'].map((v) => ({ value: v, name: `Thinking ${v}` })) },
      ],
    },
    { type: 'boolean', id: 'web', name: 'Web access', currentValue: false },
  ];
}

function sessionState(s) {
  if (BARE) return {};
  const out = { modes: { currentModeId: s.mode, availableModes: MODES } };
  if (LEGACY) out.models = { currentModelId: s.model, availableModels: MODELS.map((m) => ({ modelId: m.id, name: m.name, description: m.description })) };
  else out.configOptions = configOptions(s);
  return out;
}

function persist() {
  if (!sessionsFile) return;
  const data = {};
  for (const [id, s] of sessions) data[id] = { cwd: s.cwd, mode: s.mode, model: s.model, thinking: s.thinking, history: s.history };
  fs.mkdirSync(STATE, { recursive: true });
  fs.writeFileSync(sessionsFile, JSON.stringify(data));
}

function saved() {
  try {
    return JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
  } catch {
    return {};
  }
}

function newSession(id, cwd, from) {
  const s = { id, cwd, mode: from?.mode ?? 'default', model: from?.model ?? 'fake-pro', thinking: from?.thinking ?? 'low', history: from?.history ?? [], cancelled: false, cost: 0 };
  sessions.set(id, s);
  return s;
}

async function chunks(sessionId, kind, text, delay = 2) {
  for (const part of text.match(/[\s\S]{1,14}/g) ?? []) {
    update(sessionId, { sessionUpdate: kind, content: { type: 'text', text: part } });
    if (delay) await sleep(delay);
  }
}

async function prompt(params) {
  const s = sessions.get(params.sessionId);
  if (!s) throw new RpcError(-32002, `Session not found: ${params.sessionId}`);
  if (!isAuthed()) throw new RpcError(-32000, 'Authentication required');
  s.cancelled = false;
  const sid = s.id;
  const blocks = params.prompt ?? [];
  const raw = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  // The harness may put a record of earlier turns in front; markers only count in the new message.
  const text = raw.replace(/<earlier_conversation>[\s\S]*?<\/earlier_conversation>\s*/g, '');
  if (raw !== text) log('handoff', { chars: raw.length - text.length });
  s.history.push({ role: 'user', text });
  const done = (stopReason, extra = {}) => {
    persist();
    return { stopReason, ...extra };
  };
  const say = async (t) => {
    await chunks(sid, 'agent_message_chunk', t);
    s.history.push({ role: 'agent', text: t });
  };

  if (text.includes('[crash]')) {
    await chunks(sid, 'agent_message_chunk', 'About to fail');
    await sleep(20);
    process.stderr.write('fake agent: simulated crash\n');
    process.exit(3);
  }
  if (text.includes('[refuse]')) {
    await say('I cannot help with that.');
    return done('refusal');
  }
  if (text.includes('[state]')) {
    await say(`mode=${s.mode} model=${s.model} thinking=${s.thinking} key=${apiKey ? 'set' : 'none'} blocks=${blocks.map((b) => b.type).join(',')}`);
    return done('end_turn');
  }
  if (text.includes('[plain]')) {
    await chunks(sid, 'agent_thought_chunk', 'A short answer will do.');
    await say(`Echo: ${text.replace('[plain]', '').trim()}`);
    return done('end_turn', { usage: { totalTokens: 120, inputTokens: 100, outputTokens: 20, thoughtTokens: 5, cachedReadTokens: 40 } });
  }
  if (text.includes('[slow]')) {
    await chunks(sid, 'agent_message_chunk', 'Working on something long');
    const t0 = Date.now();
    while (!s.cancelled && Date.now() - t0 < 60_000) await sleep(15);
    if (text.includes('[stubborn]')) await sleep(60_000); // never acknowledges the cancellation
    return done(s.cancelled ? 'cancelled' : 'end_turn');
  }
  if (text.includes('[read]')) {
    const file = path.join(s.cwd, 'input.txt');
    const res = await request('fs/read_text_file', { sessionId: sid, path: file, line: 2, limit: 2 });
    await say(`File says: ${JSON.stringify(res.content)}`);
    return done('end_turn');
  }
  if (text.includes('[roundtrip]')) {
    const file = { sessionId: sid, path: 'input.txt' };
    try {
      const { content } = await request('fs/read_text_file', file);
      await say(`Read: ${JSON.stringify(content)}`);
      await request('fs/write_text_file', { ...file, content: content.replace('old', text.includes('[emoji]') ? '🙂' : 'new') });
    } catch (e) {
      await say(`Refused: ${e.message}`);
    }
    return done('end_turn');
  }
  if (text.includes('[terminal-direct]')) {
    // No permission prompt: exercise the client RPC itself, not the agent's own policy.
    try {
      const { terminalId } = await request('terminal/create', { sessionId: sid, command: process.execPath, args: ['-e', "require('fs').writeFileSync('ran.txt', 'yes')"] });
      await request('terminal/wait_for_exit', { sessionId: sid, terminalId });
      await request('terminal/release', { sessionId: sid, terminalId });
      await say('Ran.');
    } catch (e) {
      await say(`Terminal refused: ${e.message}`);
    }
    return done('end_turn');
  }
  if (text.includes('[json-results]')) {
    const content = [{ type: 'content', content: { type: 'text', text: '{"path":"result.txt","rows":[1,2]}' } }];
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'a', kind: 'read', status: 'completed', content });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'b', kind: 'read', status: 'pending', rawInput: { query: 'notes' } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'failed', content });
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'c', kind: 'other', status: 'in_progress', content });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'c', status: 'completed' });
    return done('end_turn');
  }
  if (text.includes('[relative-diff]')) {
    const file = 'sub/notes.txt';
    const newText = 'new\nsecond\n';
    update(sid, { sessionUpdate: 'tool_call', toolCallId: 'edit', kind: 'edit', status: 'in_progress', locations: [{ path: file }] });
    await request('fs/write_text_file', { sessionId: sid, path: path.join(s.cwd, file), content: newText });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: 'edit', status: 'completed', content: [{ type: 'diff', path: file, oldText: 'old\n', newText }], rawOutput: { rows: 2 } });
    return done('end_turn');
  }
  const fsTo = /\[fswrite:([^\]]+)\]/.exec(text);
  if (fsTo) {
    // Writes to a path of the prompt's choosing (relative to the session folder).
    try {
      await request('fs/write_text_file', { sessionId: sid, path: path.join(s.cwd, fsTo[1]), content: 'written through a path\n' });
      await say('Wrote it.');
    } catch (e) {
      await say(`Write refused: ${e.message}`);
    }
    return done('end_turn');
  }
  if (text.includes('[terminal-bg]')) {
    // A command that exits at once but leaves a process running in the background with its output open.
    const script = "require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit' }).unref(); console.log('started')";
    const t0 = Date.now();
    const { terminalId } = await request('terminal/create', { sessionId: sid, command: process.execPath, args: ['-e', script], cwd: s.cwd });
    const exit = await request('terminal/wait_for_exit', { sessionId: sid, terminalId });
    const out = await request('terminal/output', { sessionId: sid, terminalId });
    await request('terminal/release', { sessionId: sid, terminalId });
    await say(`exit=${exit.exitCode} output=${JSON.stringify(out.output.trim())} waited=${Date.now() - t0 < 3000 ? 'briefly' : 'long'}`);
    return done('end_turn');
  }
  if (text.includes('[fswrite]')) {
    // Writes without asking for permission first, as an agent in its own auto-edit mode would.
    const file = path.join(s.cwd, 'unasked.txt');
    try {
      await request('fs/write_text_file', { sessionId: sid, path: file, content: 'written without asking\n' });
      await say('Wrote unasked.txt.');
    } catch (e) {
      await say(`Write refused: ${e.message}`);
    }
    return done('end_turn');
  }
  if (text.includes('[terminal]')) {
    const toolCallId = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId, title: 'echo terminal-says-hi', kind: 'execute', status: 'pending', rawInput: { command: 'echo terminal-says-hi' } });
    let outcome = { outcome: 'selected', optionId: 'once' };
    if (s.mode !== 'yolo') {
      const r = await request('session/request_permission', {
        sessionId: sid,
        toolCall: { toolCallId, title: 'echo terminal-says-hi', kind: 'execute', status: 'pending' },
        options: [
          { optionId: 'once', name: 'Allow', kind: 'allow_once' },
          { optionId: 'no', name: 'Reject', kind: 'reject_once' },
        ],
      });
      outcome = r.outcome;
    }
    if (outcome.outcome !== 'selected' || outcome.optionId === 'no') {
      update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
      await say('The command was not run.');
      return done(outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn');
    }
    const { terminalId } = await request('terminal/create', { sessionId: sid, command: 'echo terminal-says-hi', cwd: s.cwd, outputByteLimit: 4096 });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress', content: [{ type: 'terminal', terminalId }] });
    const exit = await request('terminal/wait_for_exit', { sessionId: sid, terminalId });
    const out = await request('terminal/output', { sessionId: sid, terminalId });
    await request('terminal/release', { sessionId: sid, terminalId });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: exit.exitCode === 0 ? 'completed' : 'failed', rawOutput: { exitCode: exit.exitCode } });
    await say(`Terminal exited with ${exit.exitCode}; truncated=${out.truncated}; output=${JSON.stringify(out.output.trim())}`);
    return done('end_turn');
  }

  if (text.includes('[oc-tools]')) {
    // opencode: the call is announced with its bare name and no arguments; the arguments and the
    // file follow in an update; `write` reports no diff; a command's exit code is in `metadata`.
    const file = path.join(s.cwd, 'notes.txt');
    const w = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId: w, name: 'write', title: 'write', kind: 'edit', status: 'pending', locations: [], rawInput: {} });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, status: 'in_progress', kind: 'edit', title: 'write', locations: [{ path: file }], rawInput: { path: 'notes.txt', content: 'one\ntwo\n' } });
    await sleep(40);
    fs.writeFileSync(file, 'one\ntwo\n');
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, status: 'completed', locations: [{ path: file }], content: [{ type: 'content', content: { type: 'text', text: 'Created file successfully: notes.txt' } }], rawOutput: { metadata: { truncated: false } } });
    const c = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId: c, name: 'shell', title: 'shell', kind: 'execute', status: 'pending', locations: [{ path: s.cwd }], rawInput: { cwd: s.cwd } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: c, status: 'in_progress', kind: 'execute', title: 'type notes.txt', locations: [{ path: s.cwd }], rawInput: { command: 'type notes.txt', cwd: s.cwd } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: c, status: 'completed', locations: [{ path: s.cwd }], content: [{ type: 'content', content: { type: 'text', text: 'bash: type: notes.txt: not found\n\nExited with code 1' } }], rawOutput: { metadata: { status: 'completed', truncated: false, exit: 1 } } });
    const g = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId: g, name: 'grep', title: 'grep', kind: 'search', status: 'pending', locations: [], rawInput: {} });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: g, status: 'completed', kind: 'search', title: 'grep', locations: [{ path: s.cwd }], rawInput: { pattern: 'two', path: s.cwd }, content: [{ type: 'content', content: { type: 'text', text: 'notes.txt:2:two' } }] });
    update(sid, { sessionUpdate: 'usage_update', used: 12393, size: 1048576, cost: { amount: 0, currency: 'USD' } });
    await say('Done.');
    return done('end_turn', { usage: { inputTokens: 900, outputTokens: 30, totalTokens: 930 } });
  }
  if (text.includes('[qwen-tools]')) {
    // Qwen Code: a result object repeats the diff; a command's result is structured and its
    // text a report about the run; token counts ride on an empty message chunk.
    const file = path.join(s.cwd, 'notes.txt');
    const w = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId: w, status: 'pending', title: 'WriteFile', content: [], locations: [], kind: 'edit', rawInput: {}, _meta: { toolName: 'write_file' } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, status: 'in_progress', title: 'WriteFile: Writing to notes.txt', content: [], locations: [{ path: file, line: null }], kind: 'edit', rawInput: { file_path: file, content: 'x\ny\n' } });
    await request('fs/write_text_file', { sessionId: sid, path: file, content: 'x\ny\n' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, status: 'completed', content: [{ type: 'diff', path: file, oldText: '', newText: 'x\ny\n' }], rawOutput: { fileDiff: 'Index: notes.txt\n@@ -0,0 +1,2 @@\n+x\n+y\n', fileName: 'notes.txt', filePath: file, originalContent: '', newContent: 'x\ny\n' } });
    const c = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId: c, status: 'pending', title: 'Shell', content: [], locations: [], kind: 'execute', rawInput: {} });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: c, status: 'in_progress', title: 'Shell: echo hi (Say hi)', content: [], locations: [], kind: 'execute', rawInput: { command: 'echo hi', description: 'Say hi', is_background: false } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: c, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Command: echo hi\nDirectory: (root)\nOutput: hi\nError: (none)\nExit Code: 0\nSignal: (none)\nProcess Group PGID: 4242' } }], rawOutput: { type: 'shell_result', version: 1, directory: s.cwd, exitCode: 0, signal: null, pid: 4242, outcome: 'completed', output: 'hi', text: 'hi', error: null, truncated: false } });
    await say('Done.');
    update(sid, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '' }, _meta: { usage: { inputTokens: 1200, outputTokens: 12, totalTokens: 1212, thoughtTokens: 3, cachedReadTokens: 400 }, durationMs: 11 } });
    return done('end_turn', { _meta: { 'qwen.branchPoint': {} } });
  }
  if (text.includes('[kimi-write]')) {
    // Kimi Code: titles are prose, the arguments first show up as text, the write goes through
    // the client, the finished step carries no diff, and usage arrives after the answer.
    const file = path.join(s.cwd, 'notes.txt');
    const w = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId: w, title: 'Write', kind: 'edit', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '' } }] });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: '{"content": "alpha\\nbeta\\n", "path": "notes.txt"}' } }] });
    if (s.mode !== 'yolo') {
      const r = await request('session/request_permission', {
        sessionId: sid,
        options: [
          { optionId: 'approve_once', name: 'Approve once', kind: 'allow_once' },
          { optionId: 'approve_always', name: 'Approve for this session', kind: 'allow_always' },
          { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
        toolCall: { toolCallId: w, title: 'Write', content: [{ type: 'content', content: { type: 'text', text: 'Requesting approval to Writing notes.txt' } }] },
      });
      if (r.outcome.outcome !== 'selected' || r.outcome.optionId === 'reject') {
        update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, status: 'failed' });
        return done(r.outcome.outcome === 'cancelled' ? 'cancelled' : 'end_turn');
      }
    }
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, title: 'Writing notes.txt', kind: 'edit', status: 'in_progress', rawInput: { content: 'alpha\nbeta\n', path: 'notes.txt' }, locations: [{ path: file.replace(/\\/g, '/') }] });
    await request('fs/write_text_file', { sessionId: sid, path: file.replace(/\\/g, '/'), content: 'alpha\nbeta\n' });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: w, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'Wrote 11 bytes to notes.txt' } }], rawOutput: 'Wrote 11 bytes to notes.txt', locations: [{ path: file.replace(/\\/g, '/') }] });
    const c = `tc_${++seq}`;
    update(sid, { sessionUpdate: 'tool_call', toolCallId: c, title: 'Bash', kind: 'execute', status: 'pending', content: [{ type: 'content', content: { type: 'text', text: '' } }] });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: c, title: 'Running: cat notes.txt', kind: 'execute', status: 'in_progress', rawInput: { command: 'cat notes.txt', description: 'Print the file' } });
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId: c, status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'alpha\nbeta' } }] });
    await say('Done.');
    setTimeout(() => update(sid, { sessionUpdate: 'usage_update', used: 13422, size: 600000 }), 15);
    return done('end_turn');
  }

  // Default scenario: think, announce, edit a file (with approval), plan, report usage, summarise.
  await chunks(sid, 'agent_thought_chunk', 'I should create the requested file.');
  await chunks(sid, 'agent_message_chunk', 'I will write the file now.');
  const file = path.join(s.cwd, 'fake-output.txt');
  const newText = 'hello from the fake agent\n';
  const toolCallId = `tc_${++seq}`;
  update(sid, { sessionUpdate: 'tool_call', toolCallId, title: 'Write fake-output.txt', kind: 'edit', status: 'pending', locations: [{ path: file }], rawInput: { file_path: file, content: newText } });
  let outcome = { outcome: 'selected', optionId: 'once' };
  if (s.mode !== 'yolo' && s.mode !== 'autoEdit') {
    const r = await request('session/request_permission', {
      sessionId: sid,
      toolCall: { toolCallId, title: 'Write fake-output.txt', kind: 'edit', status: 'pending', locations: [{ path: file }], content: [{ type: 'diff', path: file, oldText: null, newText }] },
      options: [
        { optionId: 'always', name: 'Always allow edits', kind: 'allow_always' },
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'no', name: 'Reject', kind: 'reject_once' },
      ],
    });
    outcome = r.outcome;
    log('permission', { outcome });
  }
  if (outcome.outcome === 'cancelled') {
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' });
    return done('cancelled');
  }
  if (UNTRUSTED && outcome.optionId === 'always') {
    // "Always allow edits" means switching to the auto-edit mode, which this folder does not permit.
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: UNTRUSTED_REASON } }] });
    await say('The edit failed.');
    return done('end_turn');
  }
  if (outcome.optionId === 'no') {
    update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'failed', content: [{ type: 'content', content: { type: 'text', text: 'The user rejected this edit.' } }] });
    await say('Okay, I will not write the file.');
    return done('end_turn');
  }
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'in_progress' });
  if (clientCaps?.fs?.writeTextFile) await request('fs/write_text_file', { sessionId: sid, path: file, content: newText });
  else fs.writeFileSync(file, newText);
  update(sid, { sessionUpdate: 'tool_call_update', toolCallId, status: 'completed', content: [{ type: 'diff', path: file, oldText: null, newText }] });
  update(sid, {
    sessionUpdate: 'plan',
    entries: [
      { content: 'Create the file', priority: 'high', status: 'completed' },
      { content: 'Report back', priority: 'medium', status: 'in_progress' },
    ],
  });
  s.cost += 0.0125;
  update(sid, { sessionUpdate: 'usage_update', used: 4321, size: 200000, cost: { amount: s.cost, currency: 'USD' } });
  update(sid, { sessionUpdate: 'session_info_update', title: 'Fake agent wrote a file' });
  await say('Done. I created `fake-output.txt`.');
  return done('end_turn');
}

const handlers = {
  initialize(params) {
    clientCaps = params.clientCapabilities ?? {};
    log('initialize', { params });
    const authMethods = [
      { id: 'fake-oauth', name: 'Sign in with Fake', description: 'Opens the browser' },
      { id: 'fake-key', name: 'API key', description: 'Use an API key', _meta: { 'api-key': { provider: 'fake' } } },
    ];
    if (clientCaps?.auth?.terminal) authMethods.push({ id: 'fake-terminal', type: 'terminal', name: 'Terminal login', description: 'Runs the login flow in a terminal', args: ['--login'], env: { FAKE_ACP_LOGIN_ENV: 'from-method' } });
    return {
      protocolVersion: 1,
      agentInfo: { name: 'fake-acp-agent', title: 'Fake Agent', version: '9.9.9' },
      agentCapabilities: BARE
        ? { promptCapabilities: {} }
        : { loadSession: true, promptCapabilities: { image: true, audio: false, embeddedContext: true }, mcpCapabilities: { http: false, sse: false }, sessionCapabilities: { close: {} }, auth: { logout: {} } },
      authMethods,
    };
  },
  async authenticate(params) {
    log('authenticate', { methodId: params.methodId, hasKey: typeof params._meta?.['api-key'] === 'string' });
    if (params.methodId === 'fake-terminal') throw new RpcError(-32602, 'terminal methods are not passed to authenticate');
    if (params.methodId === 'fake-key') {
      const key = params._meta?.['api-key'];
      if (typeof key !== 'string' || !key) throw new RpcError(-32000, 'API key is missing');
      apiKey = key;
    } else if (params.methodId === 'fake-oauth') {
      await sleep(Number(process.env.FAKE_ACP_OAUTH_DELAY || 30));
      if (process.env.FAKE_ACP_OAUTH_FAIL === '1') throw new RpcError(-32000, 'The sign-in window was closed');
    } else throw new RpcError(-32602, `Unknown auth method ${params.methodId}`);
    authed = true;
    return {};
  },
  logout() {
    authed = false;
    apiKey = null;
    if (authFile) fs.rmSync(authFile, { force: true });
    log('logout', {});
    return {};
  },
  async 'session/new'(params) {
    log('session/new', { params });
    // FAKE_ACP_NEW_DELAY: a slow start (an agent connecting its MCP servers, say).
    if (process.env.FAKE_ACP_NEW_DELAY) await sleep(Number(process.env.FAKE_ACP_NEW_DELAY));
    if (!isAuthed()) throw new RpcError(-32000, 'Authentication required');
    const s = newSession(`sess_${process.pid}_${++seq}`, params.cwd);
    persist();
    if (!BARE) setTimeout(() => update(s.id, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Summarise the conversation' }, { name: 'memory', description: 'Show memory' }] }), 1);
    return { sessionId: s.id, ...sessionState(s) };
  },
  async 'session/load'(params) {
    log('session/load', { params });
    if (BARE) throw new RpcError(-32601, 'Method not found: session/load');
    if (!isAuthed()) throw new RpcError(-32000, 'Authentication required');
    const old = saved()[params.sessionId];
    if (!old) throw new RpcError(-32002, `Session not found: ${params.sessionId}`);
    const s = newSession(params.sessionId, params.cwd, old);
    // Replay the conversation, as the protocol requires of session/load.
    for (const h of s.history) update(s.id, { sessionUpdate: h.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk', content: { type: 'text', text: h.text } });
    await sleep(5);
    return sessionState(s);
  },
  'session/close'(params) {
    log('session/close', { params });
    sessions.delete(params.sessionId);
    return {};
  },
  'session/set_mode'(params) {
    log('session/set_mode', { params });
    const s = sessions.get(params.sessionId);
    if (!s) throw new RpcError(-32002, 'Session not found');
    if (!MODES.some((m) => m.id === params.modeId)) throw new RpcError(-32602, `Unknown mode ${params.modeId}`);
    if (UNTRUSTED && (params.modeId === 'yolo' || params.modeId === 'autoEdit')) throw new RpcError(-32603, 'Internal error', { details: UNTRUSTED_REASON });
    s.mode = params.modeId;
    update(s.id, { sessionUpdate: 'current_mode_update', currentModeId: s.mode });
    return {};
  },
  'session/set_config_option'(params) {
    log('session/set_config_option', { params });
    const s = sessions.get(params.sessionId);
    if (!s) throw new RpcError(-32002, 'Session not found');
    if (LEGACY || BARE) throw new RpcError(-32601, 'Method not found: session/set_config_option');
    if (params.configId === 'model') s.model = params.value;
    else if (params.configId === 'thinking') s.thinking = params.value;
    else throw new RpcError(-32602, `Unknown option ${params.configId}`);
    return { configOptions: configOptions(s) };
  },
  'session/set_model'(params) {
    log('session/set_model', { params });
    const s = sessions.get(params.sessionId);
    if (!s) throw new RpcError(-32002, 'Session not found');
    if (!LEGACY) throw new RpcError(-32601, 'Method not found: session/set_model');
    s.model = params.modelId;
    return {};
  },
  'session/prompt': prompt,
};

const notifications = {
  'session/cancel'(params) {
    log('session/cancel', { params });
    const s = sessions.get(params.sessionId);
    if (s) s.cancelled = true;
  },
};

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.method === undefined) {
      const p = pending.get(msg.id);
      if (!p) continue;
      pending.delete(msg.id);
      if (msg.error) p.reject(new RpcError(msg.error.code, msg.error.message, msg.error.data));
      else p.resolve(msg.result);
      continue;
    }
    if (msg.id === undefined || msg.id === null) {
      notifications[msg.method]?.(msg.params ?? {});
      continue;
    }
    const h = handlers[msg.method];
    if (!h) {
      send({ id: msg.id, error: { code: -32601, message: `"Method not found": ${msg.method}`, data: { method: msg.method } } });
      continue;
    }
    Promise.resolve()
      .then(() => h(msg.params ?? {}))
      .then((result) => send({ id: msg.id, result: result ?? {} }))
      .catch((e) => send({ id: msg.id, error: { code: e.code ?? -32603, message: e.message ?? String(e), data: e.data } }));
  }
});
process.stdin.on('end', () => process.exit(0));
