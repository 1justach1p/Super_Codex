// A scripted stand-in for model providers, speaking the same wire formats as the real ones:
// OpenAI Responses, OpenAI Chat Completions, Anthropic Messages, Gemini Interactions and
// Gemini generateContent. Used by the test suite and for trying the UI without an API key.
//
// Vendor dialects are played by flags in an `x-mock-dialect` request header (comma-separated;
// set it through the provider's headers):
//   Chat       reasoning-field | think-tags | mistral | reasoning-details | encrypted | no-reasoning
//              args-whole · search-annotations | glm-search
//              usage:deepseek | usage:kimi | usage:qwen | usage:moonshot-legacy | usage:glm-chunk
//   Responses  plain-reasoning · web-search
//   Anthropic  always-think · web-search
//   All        strict-replay (400 when a tool-call turn that carried reasoning comes back without it)
//              strict-replay-field (Chat: 400 when any tool-call turn lacks `reasoning_content`, DeepSeek / MiMo)
//              reject:<field> (400 "Unsupported parameter" while the field is present)

import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Recorded {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: any;
}

export interface Mock {
  port: number;
  url: string;
  requests: Recorded[];
  close(): Promise<void>;
}

/** What the scripted "model" decides to do next. */
type Action =
  | { kind: 'final'; reasoning?: string; text: string }
  | { kind: 'shell'; reasoning?: string; text?: string; command: string }
  | { kind: 'write'; file: string; content: string }
  | { kind: 'read'; file: string };

interface Turn {
  userText: string;
  /** Tool results seen since the last user message. */
  results: string[];
  tools: string[];
  /** Parameter schemas of the offered tools, by name. */
  schemas?: Schemas;
}

type Schemas = Map<string, any>;

const SHELL_TOOLS = ['shell_command', 'Bash', 'run_shell_command', 'Shell', 'bash', 'pwsh'];
const WRITE_TOOLS = ['apply_patch', 'Write', 'write_file', 'WriteFile', 'write'];
const READ_TOOLS = ['Read', 'read_file', 'ReadFile', 'read'];
const PATH_KEYS = ['file_path', 'path', 'filePath', 'file', 'filename', 'absolute_path', 'target_file'];
const CONTENT_KEYS = ['content', 'contents', 'file_text', 'text'];
const PATCH_KEYS = ['input', 'patchText', 'patch', 'patch_text'];

const pick = (tools: string[], names: string[]) => names.find((n) => tools.includes(n));
const propsOf = (s: Schemas | undefined, name: string): Record<string, any> => s?.get(name)?.properties ?? {};
const keyOf = (s: Schemas | undefined, name: string, keys: string[]) => keys.find((k) => k in propsOf(s, name));

/** The tool to use for an action: a known name first, else one whose schema fits (any vocabulary). */
function findTool(kind: 'shell' | 'write' | 'read', tools: string[], s?: Schemas): string | undefined {
  const named = pick(tools, kind === 'shell' ? SHELL_TOOLS : kind === 'write' ? WRITE_TOOLS : READ_TOOLS);
  if (named) return named;
  if (kind === 'shell') return tools.find((n) => 'command' in propsOf(s, n) && /bash|shell|pwsh|terminal|command|exec|run/i.test(n));
  if (kind === 'write') return tools.find((n) => keyOf(s, n, PATH_KEYS) && keyOf(s, n, CONTENT_KEYS) && !/edit|replace/i.test(n)) ?? tools.find((n) => /patch/i.test(n));
  return tools.find((n) => /read|view|cat/i.test(n) && keyOf(s, n, PATH_KEYS) && !keyOf(s, n, CONTENT_KEYS));
}

/** Conversations that already got their one empty answer (`[empty-once]`). */
const emptiedOnce = new Set<string>();

/**
 * What the user said, without the notes the harness adds for the model alone (after an empty
 * answer it asks again and says why): the script follows the user's words, not those.
 */
const said = (text: string): string => text.replace(/\[System note:[^\]]*\]/g, '').trim();

function decide(t: Turn): Action {
  const text = t.userText;
  // An answer with nothing in it: always, or only the first time the question is asked.
  if (text.includes('[empty]') && t.tools.length) return { kind: 'final', text: '' };
  if (text.includes('[empty-once]') && t.tools.length) {
    if (emptiedOnce.has(text)) return { kind: 'final', text: 'The second attempt has an answer.' };
    emptiedOnce.add(text);
    return { kind: 'final', text: '' };
  }
  if (/handoff summary/i.test(text)) return { kind: 'final', text: 'SUMMARY: the user asked for a demo; a file named mock-output.txt was created.' };
  // Title requests from the harness arrive as "Message:" + newline + the first user message, without tools.
  if (t.tools.length === 0 && /^Message:\n/.test(text)) return { kind: 'final', text: text.slice(9).split('\n')[0].replace(/\[\w+\]\s*/g, '').slice(0, 42) || 'Mock conversation' };
  if (/commit message|Diff to describe/i.test(text)) return { kind: 'final', text: 'Add mock output file\n\nCreated by the scripted provider.' };
  if (/\[plain\]/.test(text) || !t.tools.length) return { kind: 'final', reasoning: 'A short answer is enough.', text: `Echo: ${text.replace('[plain]', '').trim()}` };
  const n = t.results.length;
  if (/\[fail\]/.test(text)) {
    if (n === 0) return { kind: 'shell', text: 'Running a command that fails.', command: 'exit 3' };
    return { kind: 'final', text: 'The command failed with exit code 3, as expected.' };
  }
  if (/\[slow\]/.test(text)) {
    if (n === 0) return { kind: 'shell', text: 'Starting a slow command.', command: process.platform === 'win32' ? 'ping -n 30 127.0.0.1' : 'sleep 30' };
    return { kind: 'final', text: 'Slow command finished.' };
  }
  if (n === 0) return { kind: 'shell', reasoning: 'First I should look at the workspace.', text: 'I will check the workspace, then create the file.', command: 'echo hello-from-mock' };
  if (n === 1) return { kind: 'write', file: 'mock-output.txt', content: 'hello from the mock provider\n' };
  if (n === 2 && findTool('read', t.tools, t.schemas)) return { kind: 'read', file: 'mock-output.txt' };
  return {
    kind: 'final',
    reasoning: 'Everything is in place; summarise.',
    text: 'Done. I created `mock-output.txt`.\n\n- Ran `echo hello-from-mock`\n- Wrote **one** file\n\n```ts\nconst answer: number = 42;\n```\n',
  };
}

/** Arguments for a tool call, in the vocabulary of whichever tool the harness offered. */
function toolCall(a: Exclude<Action, { kind: 'final' }>, tools: string[], s?: Schemas): { name: string; args: Record<string, unknown>; patch?: string } {
  if (a.kind === 'shell') {
    const name = findTool('shell', tools, s)!;
    return { name, args: { command: a.command } };
  }
  if (a.kind === 'read') {
    const name = findTool('read', tools, s)!;
    if (name === 'ReadFile') return { name, args: { path: a.file } };
    return { name, args: { [keyOf(s, name, PATH_KEYS) ?? 'file_path']: a.file } };
  }
  const name = findTool('write', tools, s)!;
  if (/patch/i.test(name)) {
    const patch = `*** Begin Patch\n*** Add File: ${a.file}\n${a.content.replace(/\n$/, '').split('\n').map((l) => `+${l}`).join('\n')}\n*** End Patch\n`;
    return { name, args: { [keyOf(s, name, PATCH_KEYS) ?? 'input']: patch }, patch };
  }
  if (name === 'WriteFile') return { name, args: { path: a.file, content: a.content } };
  return { name, args: { [keyOf(s, name, PATH_KEYS) ?? 'file_path']: a.file, [keyOf(s, name, CONTENT_KEYS) ?? 'content']: a.content } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chunks = (s: string, n = 12) => s.match(new RegExp(`[\\s\\S]{1,${n}}`, 'g')) ?? [];

function sse(res: http.ServerResponse, data: unknown, event?: string): void {
  res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

function startSse(res: http.ServerResponse): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
}

let seq = 0;
const id = (p: string) => `${p}_${(++seq).toString(36)}${Date.now().toString(36)}`;

type Flags = Set<string>;

function fail(res: http.ServerResponse, status: number, message: string): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message, type: 'invalid_request_error' } }));
}

function getPath(o: any, path: string): unknown {
  return path.split('.').reduce((v, k) => (v && typeof v === 'object' ? v[k] : undefined), o);
}

/** `reject:<field>`: answer like a strict endpoint that does not know the field. */
function rejected(body: any, flags: Flags, res: http.ServerResponse): boolean {
  for (const f of flags) {
    if (!f.startsWith('reject:')) continue;
    const field = f.slice(7);
    const hit = field === 'web_search' ? JSON.stringify(body.tools ?? []).includes('"web_search') : getPath(body, field) !== undefined;
    if (hit) {
      fail(res, 400, `Unsupported parameter: ${field}`);
      return true;
    }
  }
  return false;
}

/** Thinking was switched off in whichever way the dialect spells it. */
function thinkingOff(body: any): boolean {
  return body.thinking?.type === 'disabled' || body.enable_thinking === false || ['none', 'no_think', 'minimal'].includes(body.reasoning?.effort) || body.reasoning_effort === 'none';
}

const SEARCH_URLS = ['https://example.com/mock-news', 'https://docs.example.org/page'];

// ───────────────────────────── OpenAI Responses ─────────────────────────────

async function responses(body: any, res: http.ServerResponse, delay: number, flags: Flags): Promise<void> {
  if (rejected(body, flags, res)) return;
  const tools: string[] = (body.tools ?? []).map((t: any) => t.name).filter(Boolean);
  const schemas: Schemas = new Map((body.tools ?? []).filter((t: any) => t.name).map((t: any) => [t.name, t.parameters]));
  const customTools = new Set<string>((body.tools ?? []).filter((t: any) => t.type === 'custom').map((t: any) => t.name));
  const input: any[] = Array.isArray(body.input) ? body.input : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: String(body.input ?? '') }] }];
  let userText = '';
  const results: string[] = [];
  let sawReasoning = false;
  for (const it of input) {
    if (it.type === 'message' && it.role === 'user') {
      const t = said((it.content ?? []).map((c: any) => c.text ?? '').join(''));
      if (t) {
        userText = t;
        results.length = 0;
      }
    } else if (it.type === 'function_call_output' || it.type === 'custom_tool_call_output') results.push(typeof it.output === 'string' ? it.output : JSON.stringify(it.output));
    if (it.type === 'reasoning') sawReasoning = true;
    if (it.type === 'message' && it.role === 'user') sawReasoning = false;
    if (flags.has('strict-replay') && it.type === 'function_call' && String(it.call_id).startsWith('call_r') && !sawReasoning) return fail(res, 400, 'Missing reasoning item before a function_call (mock strict replay).');
  }
  const action = decide({ userText, results, tools, schemas });
  startSse(res);
  const rid = id('resp');
  sse(res, { type: 'response.created', response: { id: rid, status: 'in_progress' } });
  const output: any[] = [];
  let idx = 0;

  if (flags.has('web-search') && (body.tools ?? []).some((t: any) => t.type === 'web_search')) {
    const item: any = { type: 'web_search_call', id: id('ws'), status: 'in_progress', action: { type: 'search', query: 'mock query' } };
    sse(res, { type: 'response.output_item.added', output_index: idx, item });
    sse(res, { type: 'response.web_search_call.searching', item_id: item.id, output_index: idx });
    const done = { ...item, status: 'completed', action: { ...item.action, sources: SEARCH_URLS.map((url) => ({ type: 'url', url })) } };
    sse(res, { type: 'response.output_item.done', output_index: idx++, item: done });
    output.push(done);
  }

  const reasoning = 'reasoning' in action ? action.reasoning : undefined;
  if (reasoning && flags.has('plain-reasoning') && !thinkingOff(body)) {
    // MiniMax / MiMo / DeepSeek: plaintext reasoning items, no encrypted_content.
    const item: any = { type: 'reasoning', id: id('rs'), summary: [], content: [] };
    sse(res, { type: 'response.output_item.added', output_index: idx, item });
    for (const c of chunks(reasoning)) {
      sse(res, { type: 'response.reasoning_text.delta', item_id: item.id, output_index: idx, content_index: 0, delta: c });
      await sleep(delay);
    }
    item.content = [{ type: 'reasoning_text', text: reasoning }];
    sse(res, { type: 'response.output_item.done', output_index: idx++, item });
    output.push(item);
  } else if (reasoning && body.reasoning && !thinkingOff(body)) {
    const item = { type: 'reasoning', id: id('rs'), summary: [] as any[], encrypted_content: `enc:${Buffer.from(reasoning).toString('base64')}` };
    sse(res, { type: 'response.output_item.added', output_index: idx, item: { ...item, encrypted_content: undefined } });
    sse(res, { type: 'response.reasoning_summary_part.added', item_id: item.id, summary_index: 0 });
    for (const c of chunks(reasoning)) {
      sse(res, { type: 'response.reasoning_summary_text.delta', item_id: item.id, summary_index: 0, delta: c });
      await sleep(delay);
    }
    item.summary = [{ type: 'summary_text', text: reasoning }];
    sse(res, { type: 'response.output_item.done', output_index: idx++, item });
    output.push(item);
  }
  const text = action.kind === 'final' ? action.text : action.kind === 'shell' ? action.text : undefined;
  if (text) {
    const item = { type: 'message', id: id('msg'), role: 'assistant', phase: action.kind === 'final' ? 'final_answer' : 'commentary', content: [] as any[] };
    sse(res, { type: 'response.output_item.added', output_index: idx, item });
    for (const c of chunks(text)) {
      sse(res, { type: 'response.output_text.delta', item_id: item.id, output_index: idx, content_index: 0, delta: c });
      await sleep(delay);
    }
    item.content = [{ type: 'output_text', text }];
    sse(res, { type: 'response.output_item.done', output_index: idx++, item });
    output.push(item);
  }
  if (action.kind !== 'final') {
    const call = toolCall(action, tools, schemas);
    const callId = id(output.some((o) => o.type === 'reasoning') ? 'call_r' : 'call');
    if (customTools.has(call.name)) {
      const item = { type: 'custom_tool_call', id: id('ctc'), call_id: callId, name: call.name, input: '' };
      sse(res, { type: 'response.output_item.added', output_index: idx, item });
      for (const c of chunks(call.patch ?? '', 20)) {
        sse(res, { type: 'response.custom_tool_call_input.delta', item_id: item.id, output_index: idx, delta: c });
        await sleep(delay);
      }
      item.input = call.patch ?? '';
      sse(res, { type: 'response.output_item.done', output_index: idx++, item });
      output.push(item);
    } else {
      const args = JSON.stringify(call.args);
      const item = { type: 'function_call', id: id('fc'), call_id: callId, name: call.name, arguments: '' };
      sse(res, { type: 'response.output_item.added', output_index: idx, item });
      for (const c of chunks(args, 20)) {
        sse(res, { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: idx, delta: c });
        await sleep(delay);
      }
      item.arguments = args;
      sse(res, { type: 'response.output_item.done', output_index: idx++, item });
      output.push(item);
    }
  }
  sse(res, { type: 'response.completed', response: { id: rid, status: 'completed', output, usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 800 }, output_tokens: 60, output_tokens_details: { reasoning_tokens: 20 }, total_tokens: 1260 } } });
  res.end();
}

// ───────────────────────────── OpenAI Chat Completions ─────────────────────────────

/** Final usage in the shape a vendor reports it. */
function chatUsage(flags: Flags): any {
  const base = { prompt_tokens: 900, completion_tokens: 50, total_tokens: 950 };
  if (flags.has('usage:deepseek')) return { ...base, prompt_cache_hit_tokens: 700, prompt_cache_miss_tokens: 200, completion_tokens_details: { reasoning_tokens: 15 } };
  if (flags.has('usage:kimi')) return { ...base, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 200 }, completion_tokens_details: { reasoning_tokens: 15 } };
  if (flags.has('usage:qwen')) return { ...base, prompt_tokens_details: { cached_tokens: 500, cache_creation: { ephemeral_5m_input_tokens: 120, cache_creation_input_tokens: 120 }, cache_type: 'ephemeral' }, completion_tokens_details: { reasoning_tokens: 15 } };
  if (flags.has('usage:moonshot-legacy')) return { ...base, cached_tokens: 650 };
  return { ...base, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens_details: { reasoning_tokens: 15 } };
}

async function chat(body: any, res: http.ServerResponse, delay: number, flags: Flags): Promise<void> {
  if (rejected(body, flags, res)) return;
  const tools: string[] = (body.tools ?? []).map((t: any) => t.function?.name).filter(Boolean);
  const schemas: Schemas = new Map((body.tools ?? []).filter((t: any) => t.function).map((t: any) => [t.function.name, t.function.parameters]));
  const searchTool = (body.tools ?? []).some((t: any) => t.type === 'web_search');
  let userText = '';
  const results: string[] = [];
  for (const m of body.messages ?? []) {
    if (m.role === 'user') {
      const t = said(typeof m.content === 'string' ? m.content : (m.content ?? []).map((c: any) => c.text ?? '').join(''));
      if (t && !t.startsWith('Attached image(s) from tool result')) {
        userText = t;
        results.length = 0;
      }
    } else if (m.role === 'tool') results.push(String(m.content));
    // Calls the mock made while thinking carry an `_r` id: their reasoning must come back.
    if (m.role === 'assistant' && m.tool_calls?.length) {
      const thought = m.tool_calls.some((c: any) => String(c.id).startsWith('call_r'));
      if (flags.has('strict-replay') && thought && !(typeof m.reasoning_content === 'string' && m.reasoning_content) && !Array.isArray(m.content)) {
        return fail(res, 400, 'Missing reasoning_content on an assistant tool-call turn (mock strict replay).');
      }
      // DeepSeek / MiMo: every tool-call turn must carry the field.
      if (flags.has('strict-replay-field') && typeof m.reasoning_content !== 'string') return fail(res, 400, 'Missing reasoning_content field on an assistant tool-call turn (mock strict replay).');
    }
  }
  const action = decide({ userText, results, tools, schemas });
  startSse(res);
  const cid = id('chatcmpl');
  const chunk = (delta: any, finish: string | null = null, extra: any = {}) => sse(res, { id: cid, object: 'chat.completion.chunk', model: body.model, choices: [{ index: 0, delta, finish_reason: finish }], ...extra });
  const glmUsage = (n: number) => (flags.has('usage:glm-chunk') ? { usage: { prompt_tokens: 900, completion_tokens: n, total_tokens: 900 + n, prompt_tokens_details: { cached_tokens: 640 } } } : {});
  chunk({ role: 'assistant', content: '', ...(flags.has('reasoning-field') || flags.has('mistral') ? {} : { reasoning_content: '' }) }, null, glmUsage(0));
  if (searchTool && flags.has('search-annotations')) chunk({ annotations: SEARCH_URLS.map((url, i) => ({ type: 'url_citation', url, title: `Source ${i + 1}` })) });
  if (searchTool && flags.has('glm-search')) sse(res, { id: cid, web_search: SEARCH_URLS.map((link, i) => ({ link, title: `Source ${i + 1}`, refer: `ref_${i + 1}` })), choices: [] });
  const reasoning = 'reasoning' in action && !thinkingOff(body) && !flags.has('no-reasoning') ? action.reasoning : undefined;
  const text = action.kind === 'final' ? action.text : action.kind === 'shell' ? action.text : undefined;
  if (flags.has('think-tags')) {
    // Reasoning inline in content, with tags split across chunk boundaries.
    const all = `${reasoning ? `<think>${reasoning}</think>` : ''}${text ?? ''}`;
    for (const c of chunks(all, 5)) {
      chunk({ content: c });
      await sleep(delay);
    }
  } else {
    if (reasoning) {
      for (const c of chunks(reasoning)) {
        if (flags.has('reasoning-field')) chunk({ reasoning: c });
        else if (flags.has('mistral')) chunk({ content: [{ type: 'thinking', thinking: [{ type: 'text', text: c }] }] });
        else if (flags.has('reasoning-details')) chunk({ reasoning_details: [{ type: 'reasoning.text', text: c, format: 'unknown' }] });
        else chunk({ reasoning_content: c });
        await sleep(delay);
      }
      if (flags.has('encrypted')) chunk({ encrypted_content: `enc-ark:${Buffer.from(reasoning).toString('base64')}` });
    }
    if (text) {
      for (const c of chunks(text)) {
        chunk({ content: c }, null, glmUsage(10));
        await sleep(delay);
      }
    }
  }
  if (action.kind !== 'final') {
    const call = toolCall(action, tools, schemas);
    const args = JSON.stringify(call.args);
    const callId = flags.has('mistral') ? Math.random().toString(36).slice(2, 11).padEnd(9, 'x') : id(reasoning ? 'call_r' : 'call');
    if (flags.has('args-whole')) {
      // xAI / GLM without tool_stream: the call arrives complete in one chunk.
      chunk({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: call.name, arguments: args } }] });
    } else {
      chunk({ tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: call.name, arguments: '' } }] });
      for (const c of chunks(args, 20)) {
        chunk({ tool_calls: [{ index: 0, function: { arguments: c } }] });
        await sleep(delay);
      }
    }
    chunk({}, 'tool_calls', glmUsage(40));
  } else chunk({}, 'stop', glmUsage(50));
  if (!flags.has('usage:glm-chunk')) sse(res, { id: cid, object: 'chat.completion.chunk', model: body.model, choices: [], usage: chatUsage(flags) });
  sse(res, '[DONE]');
  res.end();
}

// ───────────────────────────── Anthropic Messages ─────────────────────────────

async function anthropic(body: any, res: http.ServerResponse, delay: number, flags: Flags): Promise<void> {
  if (rejected(body, flags, res)) return;
  const tools: string[] = (body.tools ?? []).filter((t: any) => !String(t.type ?? '').startsWith('web_search')).map((t: any) => t.name).filter(Boolean);
  const schemas: Schemas = new Map((body.tools ?? []).filter((t: any) => t.name).map((t: any) => [t.name, t.input_schema]));
  const searchTool = (body.tools ?? []).some((t: any) => String(t.type ?? '').startsWith('web_search'));
  let userText = '';
  const results: string[] = [];
  for (const m of body.messages ?? []) {
    if (flags.has('strict-replay') && m.role === 'assistant' && Array.isArray(m.content) && m.content.some((b: any) => b.type === 'tool_use' && String(b.id).startsWith('toolu_r')) && !m.content.some((b: any) => b.type === 'thinking')) {
      return fail(res, 400, 'Missing thinking block on an assistant tool_use turn (mock strict replay).');
    }
    if (m.role !== 'user') continue;
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : (m.content ?? []);
    const text = said(blocks.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(''));
    const tr = blocks.filter((b: any) => b.type === 'tool_result');
    if (tr.length) for (const b of tr) results.push(typeof b.content === 'string' ? b.content : JSON.stringify(b.content));
    if (text && !tr.length) {
      userText = text;
      results.length = 0;
    } else if (text) userText = text;
  }
  const action = decide({ userText, results, tools, schemas });
  startSse(res);
  const ev = (type: string, data: any) => sse(res, { type, ...data }, type);
  ev('message_start', { message: { id: id('msg'), type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 300, cache_creation_input_tokens: 200, cache_read_input_tokens: 700, output_tokens: 1 } } });
  let index = 0;
  let thought = false;
  const reasoning = 'reasoning' in action ? action.reasoning : undefined;
  // `always-think`: Kimi K3 takes no thinking field and thinks anyway.
  if (reasoning && ((body.thinking && body.thinking.type !== 'disabled') || (flags.has('always-think') && body.thinking?.type !== 'disabled'))) {
    thought = true;
    ev('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } });
    for (const c of chunks(reasoning)) {
      ev('content_block_delta', { index, delta: { type: 'thinking_delta', thinking: c } });
      await sleep(delay);
    }
    ev('content_block_delta', { index, delta: { type: 'signature_delta', signature: `sig:${Buffer.from(reasoning).toString('base64')}` } });
    ev('content_block_stop', { index: index++ });
  }
  if (searchTool && flags.has('web-search')) {
    // MiniMax / Anthropic server tool: the search runs inside the same response.
    const sid = id('srvtoolu');
    ev('content_block_start', { index, content_block: { type: 'server_tool_use', id: sid, name: 'web_search', input: { query: 'mock query' } } });
    ev('content_block_stop', { index: index++ });
    ev('content_block_start', { index, content_block: { type: 'web_search_tool_result', tool_use_id: sid, content: SEARCH_URLS.map((url, i) => ({ type: 'web_search_result', url, title: `Source ${i + 1}`, page_age: null, encrypted_content: 'x' })) } });
    ev('content_block_stop', { index: index++ });
  }
  const text = action.kind === 'final' ? action.text : action.kind === 'shell' ? action.text : undefined;
  if (text) {
    ev('content_block_start', { index, content_block: { type: 'text', text: '' } });
    for (const c of chunks(text)) {
      ev('content_block_delta', { index, delta: { type: 'text_delta', text: c } });
      await sleep(delay);
    }
    ev('content_block_stop', { index: index++ });
  }
  let stop = 'end_turn';
  if (action.kind !== 'final') {
    const call = toolCall(action, tools, schemas);
    ev('content_block_start', { index, content_block: { type: 'tool_use', id: id(thought ? 'toolu_r' : 'toolu'), name: call.name, input: {} } });
    for (const c of chunks(JSON.stringify(call.args), 20)) {
      ev('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: c } });
      await sleep(delay);
    }
    ev('content_block_stop', { index: index++ });
    stop = 'tool_use';
  }
  ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 70 } });
  ev('message_stop', {});
  res.end();
}

// ───────────────────────────── Gemini Interactions ─────────────────────────────

async function interactions(body: any, res: http.ServerResponse, delay: number): Promise<void> {
  const tools: string[] = (body.tools ?? []).map((t: any) => t.name).filter(Boolean);
  const schemas: Schemas = new Map((body.tools ?? []).filter((t: any) => t.name).map((t: any) => [t.name, t.parameters]));
  const steps: any[] = Array.isArray(body.input) ? body.input : [{ type: 'user_input', content: [{ type: 'text', text: String(body.input ?? '') }] }];
  let userText = '';
  const results: string[] = [];
  for (const s of steps) {
    if (s.type === 'user_input') {
      const t = said((s.content ?? []).map((c: any) => c.text ?? '').join(''));
      if (t) {
        userText = t;
        results.length = 0;
      }
    } else if (s.type === 'function_result') results.push(typeof s.result === 'string' ? s.result : JSON.stringify(s.result));
  }
  const action = decide({ userText, results, tools, schemas });
  startSse(res);
  const iid = id('int');
  const ev = (data: any) => sse(res, data, data.event_type);
  ev({ event_type: 'interaction.created', interaction: { id: iid, status: 'in_progress' } });
  let index = 0;
  const reasoning = 'reasoning' in action ? action.reasoning : undefined;
  if (reasoning) {
    ev({ event_type: 'step.start', index, step: { type: 'thought' } });
    for (const c of chunks(reasoning)) {
      ev({ event_type: 'step.delta', index, delta: { type: 'thought_summary', content: { type: 'text', text: c } } });
      await sleep(delay);
    }
    ev({ event_type: 'step.delta', index, delta: { type: 'thought_signature', signature: `gsig:${Buffer.from(reasoning).toString('base64')}` } });
    ev({ event_type: 'step.stop', index: index++ });
  }
  const text = action.kind === 'final' ? action.text : action.kind === 'shell' ? action.text : undefined;
  if (text) {
    ev({ event_type: 'step.start', index, step: { type: 'model_output', content: [] } });
    for (const c of chunks(text)) {
      ev({ event_type: 'step.delta', index, delta: { type: 'text', text: c } });
      await sleep(delay);
    }
    ev({ event_type: 'step.stop', index: index++ });
  }
  if (action.kind !== 'final') {
    const call = toolCall(action, tools, schemas);
    ev({ event_type: 'step.start', index, step: { type: 'function_call', id: id('fc'), name: call.name, arguments: {} } });
    for (const c of chunks(JSON.stringify(call.args), 20)) {
      ev({ event_type: 'step.delta', index, delta: { type: 'arguments_delta', arguments: c } });
      await sleep(delay);
    }
    ev({ event_type: 'step.stop', index: index++ });
  }
  ev({ event_type: 'interaction.completed', interaction: { id: iid, status: action.kind === 'final' ? 'completed' : 'requires_action', usage: { total_input_tokens: 500, total_output_tokens: 40, total_thought_tokens: 12, total_cached_tokens: 100, total_tokens: 552 } } });
  res.end();
}

// ───────────────────────────── Gemini generateContent ─────────────────────────────

async function generateContent(body: any, res: http.ServerResponse, delay: number): Promise<void> {
  const tools: string[] = (body.tools ?? []).flatMap((t: any) => (t.functionDeclarations ?? []).map((f: any) => f.name));
  const schemas: Schemas = new Map((body.tools ?? []).flatMap((t: any) => (t.functionDeclarations ?? []).map((f: any) => [f.name, f.parameters ?? f.parametersJsonSchema])));
  let userText = '';
  const results: string[] = [];
  for (const c of body.contents ?? []) {
    if (c.role !== 'user') continue;
    const fr = (c.parts ?? []).filter((p: any) => p.functionResponse);
    const text = said((c.parts ?? []).filter((p: any) => typeof p.text === 'string').map((p: any) => p.text).join(''));
    if (fr.length) for (const p of fr) results.push(JSON.stringify(p.functionResponse.response));
    else if (text) {
      userText = text;
      results.length = 0;
    }
  }
  const action = decide({ userText, results, tools, schemas });
  startSse(res);
  const send = (parts: any[], finish?: string) => sse(res, { candidates: [{ content: { role: 'model', parts }, ...(finish ? { finishReason: finish } : {}) }], ...(finish ? { usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 30, thoughtsTokenCount: 10, cachedContentTokenCount: 50, totalTokenCount: 440 } } : {}) });
  const reasoning = 'reasoning' in action ? action.reasoning : undefined;
  if (reasoning) {
    for (const c of chunks(reasoning)) {
      send([{ text: c, thought: true }]);
      await sleep(delay);
    }
  }
  const text = action.kind === 'final' ? action.text : action.kind === 'shell' ? action.text : undefined;
  if (text) {
    for (const c of chunks(text)) {
      send([{ text: c }]);
      await sleep(delay);
    }
  }
  if (action.kind !== 'final') {
    const call = toolCall(action, tools, schemas);
    send([{ functionCall: { name: call.name, args: call.args }, thoughtSignature: 'tsig-abc123' }], 'STOP');
  } else send([{ text: '' }], 'STOP');
  res.end();
}

export async function startMock(opts: { port?: number; delay?: number } = {}): Promise<Mock> {
  const requests: Recorded[] = [];
  const delay = opts.delay ?? 0;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const bufs: Buffer[] = [];
    for await (const c of req) bufs.push(c as Buffer);
    let body: any = {};
    try {
      body = bufs.length ? JSON.parse(Buffer.concat(bufs).toString('utf8')) : {};
    } catch {
      /* not JSON */
    }
    const p = url.pathname;
    requests.push({ path: p, headers: req.headers, body });
    try {
      if (req.method === 'GET' && /\/models$/.test(p)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        if (p.includes('v1beta')) res.end(JSON.stringify({ models: [{ name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', inputTokenLimit: 1_000_000, outputTokenLimit: 64_000, supportedGenerationMethods: ['generateContent'] }] }));
        else res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-gpt', object: 'model' }, { id: 'gpt-6.2-sol', object: 'model' }, { id: 'text-embedding-3-small', object: 'model' }], has_more: false }));
        return;
      }
      const header = req.headers['x-mock-dialect'];
      const flags: Flags = new Set(String(Array.isArray(header) ? header.join(',') : (header ?? '')).split(',').map((s) => s.trim()).filter(Boolean));
      if (p.endsWith('/responses')) return await responses(body, res, delay, flags);
      if (p.endsWith('/chat/completions')) return await chat(body, res, delay, flags);
      if (p.endsWith('/v1/messages')) return await anthropic(body, res, delay, flags);
      if (p.endsWith('/interactions')) return await interactions(body, res, delay);
      if (p.includes(':streamGenerateContent')) return await generateContent(body, res, delay);
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `mock: no route for ${p}`, type: 'not_found' } }));
    } catch (e) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: String(e) } }));
    }
  });
  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}
