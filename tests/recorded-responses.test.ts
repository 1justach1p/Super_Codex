import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, Provider, Settings, ToolItem } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { streamModel } from '../server/engines/native/protocols/index.ts';
import type { AssistantMsg, ModelRequest, StreamEvent, ToolSpec } from '../server/engines/native/protocols/types.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ProviderError } from '../server/net.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

// Real model output, played back.
//
// The files under tests/fixtures/recorded are recordings of what Google's and xAI's own APIs
// answered: the responses Google's Gemini CLI keeps for its own replay tests, and the stream
// captures the AI SDK keeps for its Google and xAI providers (both Apache-2.0, unmodified; see
// the README beside them). A small server sends them again, framed the way the APIs frame
// them, and the built-in engine has to read them as it would the live service. Nothing here
// was written by us to match our own parser.

const FIX = path.join(import.meta.dirname, 'fixtures', 'recorded');

/** One recorded call of Gemini CLI: the method it used and the chunks the API streamed back. */
interface Recorded {
  method: 'generateContent' | 'generateContentStream';
  chunks: any[];
}

function geminiCli(name: string): Recorded[] {
  return fs
    .readFileSync(path.join(FIX, 'gemini-cli', `${name}.responses`), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l))
    .map((o) => ({ method: o.method, chunks: Array.isArray(o.response) ? o.response : [o.response] }));
}

/** A capture of the AI SDK: one JSON payload per line, each of them one server-sent event. */
function chunks(name: string): any[] {
  return fs
    .readFileSync(path.join(FIX, 'ai-sdk', name), 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l));
}

// ───────────── the replay server ─────────────

interface Seen {
  path: string;
  body: any;
}
let server: http.Server;
let base = '';
/** What the next requests are answered with, in order. */
let queue: { status?: number; json?: unknown; events?: any[]; named?: boolean; done?: boolean }[] = [];
let seen: Seen[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    const bufs: Buffer[] = [];
    req.on('data', (d: Buffer) => bufs.push(d));
    req.on('end', () => {
      let body: any;
      try {
        body = JSON.parse(Buffer.concat(bufs).toString('utf8') || 'null');
      } catch {
        body = null;
      }
      // The engine also asks for a title for a new conversation: that is no part of any recording.
      if (JSON.stringify(body ?? '').includes('You write titles for conversations')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'Recorded session' }] }, finishReason: 'STOP' }] })}\n\n`);
      }
      seen.push({ path: new URL(req.url ?? '/', 'http://local').pathname, body });
      const next = queue.shift();
      if (!next) {
        res.writeHead(500, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'nothing left to replay' } }));
      }
      if (next.json !== undefined) {
        res.writeHead(next.status ?? 200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify(next.json));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // Several events per network packet and events split across packets, as on a real connection.
      const wire = (next.events ?? []).map((e) => `${next.named && e.type ? `event: ${e.type}\n` : ''}data: ${JSON.stringify(e)}\n\n`).join('') + (next.done ? 'data: [DONE]\n\n' : '');
      const buf = Buffer.from(wire, 'utf8');
      const step = Math.max(1, Math.ceil(buf.length / 7));
      let at = 0;
      const send = () => {
        if (at >= buf.length) return res.end();
        res.write(buf.subarray(at, (at += step)));
        setImmediate(send);
      };
      send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

// ───────────── asking a model through the engine's protocol layer ─────────────

let n = 0;
const settings = { proxy: { mode: 'none' } } as Settings;
const tool = (name: string, props: string[]): ToolSpec => ({ name, description: name, parameters: { type: 'object', properties: Object.fromEntries(props.map((p) => [p, { type: 'string' }])), required: props.slice(0, 1) } });
/** The tools the recordings were made with (Gemini CLI's own names). */
const GEMINI_TOOLS = [tool('read_file', ['file_path']), tool('write_file', ['file_path', 'content']), tool('run_shell_command', ['command']), tool('weather', ['location']), tool('getWeather', ['location'])];

interface Asked {
  events: StreamEvent[];
  message: AssistantMsg;
  text: string;
  reasoning: string;
  usage?: Extract<StreamEvent, { type: 'usage' }>['usage'];
  stop: string;
}

function request(type: Provider['type'], model: string, history: ModelRequest['history'], tools: ToolSpec[] = GEMINI_TOOLS, options?: Record<string, string>): ModelRequest {
  // A provider of its own each time: what an endpoint refuses is remembered per provider.
  const provider = { id: `pv_rec${++n}`, name: 'recorded', type, enabled: true, baseUrl: type === 'gemini' ? base : `${base}/v1`, apiKey: 'k', proxy: 'direct', models: [], options } as unknown as Provider;
  return { provider, model: { id: model }, system: 'sys', history, tools, effort: null, fast: false, cacheKey: 'c', signal: new AbortController().signal, settings };
}

async function ask(req: ModelRequest): Promise<Asked> {
  const events: StreamEvent[] = [];
  for await (const ev of streamModel(req)) events.push(ev);
  const done = events.find((e): e is Extract<StreamEvent, { type: 'done' }> => e.type === 'done');
  assert.ok(done, 'the stream ends with a final message');
  const join = (t: 'text' | 'reasoning') => events.filter((e) => e.type === t).map((e) => (e as { text: string }).text).join('');
  return { events, message: done.message, text: join('text'), reasoning: join('reasoning'), usage: events.filter((e): e is Extract<StreamEvent, { type: 'usage' }> => e.type === 'usage').pop()?.usage, stop: done.stop };
}

const USER: ModelRequest['history'] = [{ role: 'user', parts: [{ t: 'text', text: 'hi' }] }];

/** What a Gemini recording says, worked out from the recording alone (not by the code under test). */
function geminiTruth(recorded: any[]) {
  const parts = recorded.flatMap((c) => c.candidates?.[0]?.content?.parts ?? []);
  const last = [...recorded].reverse().find((c) => c.usageMetadata)?.usageMetadata;
  return {
    text: parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text).join(''),
    thoughts: parts.filter((p) => typeof p.text === 'string' && p.thought).map((p) => p.text).join(''),
    calls: parts.filter((p) => p.functionCall?.name && !p.functionCall.willContinue).map((p) => ({ name: p.functionCall.name as string, args: (p.functionCall.args ?? {}) as Record<string, unknown>, signature: p.thoughtSignature as string | undefined })),
    textSignature: parts.filter((p) => typeof p.text === 'string' && !p.thought && p.thoughtSignature).map((p) => p.thoughtSignature as string).pop(),
    finish: recorded.map((c) => c.candidates?.[0]?.finishReason).filter(Boolean).pop() as string | undefined,
    usage: last,
  };
}

function checkGemini(got: Asked, recorded: any[], what: string): void {
  const truth = geminiTruth(recorded);
  assert.equal(got.text, truth.text, `${what}: the answer, word for word`);
  assert.equal(got.reasoning, truth.thoughts, `${what}: the thinking that was shown`);
  const calls = got.message.parts.filter((p) => p.t === 'tool_call');
  assert.deepEqual(
    calls.map((c) => ({ name: c.t === 'tool_call' && c.name, args: c.t === 'tool_call' && c.args })),
    truth.calls.map((c) => ({ name: c.name, args: c.args })),
    `${what}: every tool call, in order, with its arguments`,
  );
  // A signature must come back to the API exactly as it was given, on the part it came with.
  truth.calls.forEach((c, i) => {
    const mine = calls[i];
    assert.equal(mine.t === 'tool_call' && (mine.data as { thoughtSignature?: string } | undefined)?.thoughtSignature, c.signature, `${what}: signature of call ${i}`);
  });
  if (truth.textSignature) {
    const textPart = got.message.parts.filter((p) => p.t === 'text').pop();
    assert.equal((textPart as { data?: { thoughtSignature?: string } } | undefined)?.data?.thoughtSignature, truth.textSignature, `${what}: signature on the answer`);
  }
  assert.equal(got.stop, truth.calls.length ? 'tool_calls' : 'end', `${what}: why the model stopped`);
  if (truth.usage) {
    assert.equal(got.usage?.inputTokens, truth.usage.promptTokenCount ?? 0, `${what}: input tokens`);
    assert.equal(got.usage?.reasoningTokens, truth.usage.thoughtsTokenCount ?? 0, `${what}: thinking tokens`);
    assert.equal(got.usage?.outputTokens, (truth.usage.candidatesTokenCount ?? 0) + (truth.usage.thoughtsTokenCount ?? 0), `${what}: output tokens (answer + thinking)`);
    assert.equal(got.usage?.cachedTokens, truth.usage.cachedContentTokenCount ?? 0, `${what}: cached tokens`);
  }
  // Calls have ids of their own even though the API gave none: results are matched by them.
  const ids = calls.map((c) => c.t === 'tool_call' && c.id);
  assert.equal(new Set(ids).size, ids.length, `${what}: distinct call ids`);
}

// ───────────── Gemini: what Google's CLI recorded ─────────────

test('Gemini, recorded by Gemini CLI: every streamed answer reads as it was sent', async () => {
  let checked = 0;
  for (const name of ['json-output.france', 'api-resilience', 'parallel-tools', 'json-output.error', 'hooks-system.tail-tool-call', 'hooks-system.allow-tool', 'context-compress-interactive.compress']) {
    const calls = geminiCli(name);
    for (const [i, call] of calls.entries()) {
      if (call.method !== 'generateContentStream') continue;
      const truth = geminiTruth(call.chunks);
      // Empty and broken answers have their own tests below.
      if (truth.finish === 'MALFORMED_FUNCTION_CALL' || (!truth.text && !truth.calls.length)) continue;
      queue = [{ events: call.chunks }];
      seen = [];
      const got = await ask(request('gemini', 'gemini-3-pro-preview', USER));
      assert.equal(seen[0].path, '/v1beta/models/gemini-3-pro-preview:streamGenerateContent');
      checkGemini(got, call.chunks, `${name} #${i}`);
      checked++;
    }
  }
  assert.ok(checked >= 10, `${checked} recorded answers were replayed`);
});

test('Gemini, recorded by the AI SDK: text, thinking with a signature, a Gemini 3 tool call', async () => {
  for (const name of ['google-text.chunks.txt', 'google-reasoning-gemini3.chunks.txt', 'google-tool-call-gemini3.chunks.txt']) {
    const recorded = chunks(name);
    queue = [{ events: recorded }];
    const got = await ask(request('gemini', 'gemini-3-pro-preview', USER));
    checkGemini(got, recorded, name);
  }
  // The Gemini 3 call: 29 tokens in, 15 of answer and 804 of thinking out.
  queue = [{ events: chunks('google-tool-call-gemini3.chunks.txt') }];
  const call = await ask(request('gemini', 'gemini-3-pro-preview', USER));
  assert.deepEqual(call.usage && [call.usage.inputTokens, call.usage.outputTokens, call.usage.reasoningTokens], [29, 819, 804]);
  const part = call.message.parts.find((p) => p.t === 'tool_call');
  assert.ok(part?.t === 'tool_call' && part.name === 'weather');
  assert.deepEqual(part.args, { location: 'San Francisco' });
});

test('Gemini: a thought signature goes back to the API untouched on the next request', async () => {
  const recorded = chunks('google-tool-call-gemini3.chunks.txt');
  const signature = geminiTruth(recorded).calls[0].signature!;
  assert.ok(signature.length > 500, 'a real signature is long');
  queue = [{ events: recorded }];
  const first = await ask(request('gemini', 'gemini-3-pro-preview', USER));
  const call = first.message.parts.find((p) => p.t === 'tool_call');
  assert.ok(call?.t === 'tool_call');

  // The result of the call goes back; the model's own turn is replayed with it.
  queue = [{ events: chunks('google-text.chunks.txt') }];
  seen = [];
  await ask(request('gemini', 'gemini-3-pro-preview', [...USER, first.message, { role: 'tool', callId: call.id, name: call.name, output: '18°C, clear' }]));
  const contents = seen[0].body.contents as { role: string; parts: any[] }[];
  const model = contents.find((c) => c.role === 'model')!;
  const sent = model.parts.find((p) => p.functionCall);
  assert.deepEqual(sent.functionCall.args, { location: 'San Francisco' });
  assert.equal(sent.functionCall.name, 'weather');
  assert.equal(sent.thoughtSignature, signature, 'byte for byte');
  const answer = contents[contents.length - 1].parts.find((p) => p.functionResponse);
  assert.equal(answer.functionResponse.name, 'weather');
  assert.match(JSON.stringify(answer.functionResponse.response), /18°C, clear/);
});

test('Gemini: tool-call arguments that arrive in pieces are put together', async () => {
  // Gemini 3 can stream a call as a name, then pieces of each argument, then an empty marker.
  const recorded = chunks('google-stream-tool-call-arguments.chunks.txt');
  queue = [{ events: recorded }];
  const got = await ask(request('gemini', 'gemini-3-pro-preview', USER));
  const calls = got.message.parts.filter((p) => p.t === 'tool_call');
  assert.deepEqual(
    calls.map((c) => c.t === 'tool_call' && [c.name, c.args]),
    [
      ['getWeather', { location: 'Boston' }],
      ['getWeather', { location: 'San Francisco' }],
    ],
  );
  // The signature came on the first piece of the first call.
  const firstSig = recorded.flatMap((c) => c.candidates?.[0]?.content?.parts ?? []).find((p) => p.thoughtSignature).thoughtSignature;
  assert.equal(calls[0].t === 'tool_call' && (calls[0].data as { thoughtSignature?: string }).thoughtSignature, firstSig);
  assert.equal(got.stop, 'tool_calls');
  // The transcript hears of each call once, with complete arguments.
  const starts = got.events.filter((e) => e.type === 'tool_start');
  assert.deepEqual(starts.map((e) => e.type === 'tool_start' && e.name), ['getWeather', 'getWeather']);
  const args = new Map<string, string>();
  for (const e of got.events) if (e.type === 'tool_args') args.set(e.id, (args.get(e.id) ?? '') + e.delta);
  assert.deepEqual([...args.values()].map((a) => JSON.parse(a)), [{ location: 'Boston' }, { location: 'San Francisco' }]);
});

// ───────────── Gemini: what Google's quota errors mean ─────────────

test('Gemini: a quota error is read the way Gemini CLI reads it — wait when it says how long, stop when it is the daily limit', async () => {
  const { refineGoogleError } = await import('../server/engines/native/protocols/gemini.ts');
  // Recorded from the API: a free-tier per-minute limit, with the wait it asks for.
  const recorded = JSON.parse(fs.readFileSync(path.join(FIX, 'ai-sdk', 'google-429-retry-info.json'), 'utf8'));
  queue = [{ status: 429, json: recorded }];
  const perMinute = await ask(request('gemini', 'gemini-3-pro-preview', USER)).then(
    () => undefined,
    (e) => e as ProviderError,
  );
  assert.ok(perMinute instanceof ProviderError);
  assert.equal(perMinute.code, 'RATE_LIMIT');
  assert.equal(perMinute.retryable, true);
  assert.equal(perMinute.retryAfterMs, 34_400, 'the wait Google asked for, not a guess');
  assert.match(perMinute.message, /exceeded your current quota/);

  // The same answer for a quota that only comes back tomorrow: nothing to wait for.
  const body = (edit: (e: any) => void) => {
    const copy = structuredClone(recorded);
    edit(copy.error);
    return new ProviderError('RATE_LIMIT', copy.error.message, { status: 429, body: JSON.stringify(copy) });
  };
  const daily = refineGoogleError(body((e) => (e.details[0].violations[0].quotaId = 'GenerateRequestsPerDayPerProjectPerModel-FreeTier')));
  assert.deepEqual([daily.code, daily.retryable], ['QUOTA', false]);
  assert.match(daily.message, /daily quota/);
  // A wait longer than five minutes is being locked out, not a pause.
  const long = refineGoogleError(body((e) => (e.details[1].retryDelay = '3600s')));
  assert.deepEqual([long.code, long.retryable], ['QUOTA', false]);
  // No details at all, but the message names the wait.
  const inWords = refineGoogleError(body((e) => ((e.details = []), (e.message = 'Resource has been exhausted. Please retry in 12.5s.'))));
  assert.deepEqual([inWords.code, inWords.retryAfterMs], ['RATE_LIMIT', 12_500]);
  // A per-minute quota without a stated wait: a minute.
  const minute = refineGoogleError(body((e) => (e.details = [e.details[0]])));
  assert.deepEqual([minute.code, minute.retryAfterMs], ['RATE_LIMIT', 60_000]);
  // "limit: 0" means the model is not available on this plan at all.
  const zero = refineGoogleError(body((e) => (e.message = 'Quota exceeded for metric generate_content_free_tier_requests, limit: 0, model: gemini-3-pro')));
  assert.equal(zero.code, 'QUOTA');
  // Other errors are left as they are.
  const other = new ProviderError('INVALID_REQUEST', 'bad', { status: 400, body: '{}' });
  assert.equal(refineGoogleError(other), other);
});

// ───────────── Grok: what xAI's API recorded ─────────────

/** Text, thinking, calls and usage of a recorded Chat Completions stream, worked out from the recording alone. */
function chatTruth(recorded: any[]) {
  const deltas = recorded.flatMap((c) => (c.choices ?? []).map((ch: any) => ch.delta ?? {}));
  const calls = deltas.flatMap((d) => d.tool_calls ?? []);
  return {
    text: deltas.map((d) => d.content ?? '').join(''),
    thoughts: deltas.map((d) => d.reasoning_content ?? '').join(''),
    calls: calls.filter((c: any) => c.function?.name).map((c: any) => ({ id: c.id as string, name: c.function.name as string, args: JSON.parse(c.function.arguments) })),
    usage: [...recorded].reverse().find((c) => c.usage)?.usage,
  };
}

test('Grok, recorded Chat Completions streams: thinking, answer, tool call and what it cost', async () => {
  for (const name of ['xai-text.chunks.txt', 'xai-tool-call.chunks.txt']) {
    const recorded = chunks(name);
    const truth = chatTruth(recorded);
    queue = [{ events: recorded, done: true }];
    seen = [];
    const got = await ask(request('openai-chat', 'grok-3-mini', USER, [tool('weather', ['location'])]));
    assert.equal(seen[0].path, '/v1/chat/completions');
    assert.equal(got.text, truth.text, `${name}: the answer`);
    assert.equal(got.reasoning, truth.thoughts, `${name}: the thinking`);
    assert.ok(truth.thoughts.length > 0, 'the recording does contain thinking');
    const calls = got.message.parts.filter((p) => p.t === 'tool_call');
    assert.deepEqual(
      calls.map((c) => c.t === 'tool_call' && { id: c.id, name: c.name, args: c.args }),
      truth.calls,
      `${name}: tool calls`,
    );
    assert.equal(got.stop, truth.calls.length ? 'tool_calls' : 'end');
    // xAI counts thinking apart from the answer here (prompt + completion + reasoning = total),
    // bills it as output, and reports the cost itself in ten-billionths of a dollar.
    const u = truth.usage;
    assert.equal(u.prompt_tokens + u.completion_tokens + u.completion_tokens_details.reasoning_tokens, u.total_tokens, 'the arithmetic of the recording itself');
    assert.equal(got.usage?.inputTokens, u.prompt_tokens);
    assert.equal(got.usage?.cachedTokens, u.prompt_tokens_details.cached_tokens);
    assert.equal(got.usage?.reasoningTokens, u.completion_tokens_details.reasoning_tokens);
    assert.equal(got.usage?.outputTokens, u.completion_tokens + u.completion_tokens_details.reasoning_tokens, `${name}: output tokens include the thinking that is billed`);
    assert.equal(got.usage?.costUsd, u.cost_in_usd_ticks / 1e10, `${name}: the cost xAI reported`);
  }
});

test('Grok, recorded Responses stream with reasoning: 66 pieces of thinking and 600 of answer arrive whole', async () => {
  const recorded = chunks('xai-text-with-reasoning-streaming.1.chunks.txt');
  const of = (type: string) => recorded.filter((e) => e.type === type).map((e) => e.delta).join('');
  const done = recorded.find((e) => e.type === 'response.completed').response;
  queue = [{ events: recorded, named: true }];
  seen = [];
  const got = await ask(request('openai-responses', 'grok-code-fast-1', USER, []));
  assert.equal(seen[0].path, '/v1/responses');
  assert.equal(got.text, of('response.output_text.delta'));
  assert.equal(got.reasoning, of('response.reasoning_summary_text.delta'));
  assert.ok(got.text.length > 1500 && got.reasoning.length > 100);
  assert.equal(got.stop, 'end');
  // Here the thinking is inside output_tokens already (input + output = total).
  assert.equal(done.usage.input_tokens + done.usage.output_tokens, done.usage.total_tokens);
  assert.deepEqual(got.usage && [got.usage.inputTokens, got.usage.outputTokens, got.usage.cachedTokens, got.usage.reasoningTokens], [216, 923, 192, 323]);
  // The reasoning item goes back with the next request, so the model keeps its train of thought.
  const reasoningPart = got.message.parts.find((p) => p.t === 'reasoning');
  assert.ok(reasoningPart, 'the thinking is part of the message that is kept');
});

test('Grok, recorded Responses stream with the web search xAI runs itself: the search is shown with its query, the answer is whole', async () => {
  const recorded = chunks('xai-web-search-tool.1.chunks.txt');
  const text = recorded.filter((e) => e.type === 'response.output_text.delta').map((e) => e.delta).join('');
  queue = [{ events: recorded, named: true }];
  const got = await ask(request('openai-responses', 'grok-4-fast-reasoning', USER, []));
  assert.equal(got.text, text);
  const searches = got.events.filter((e): e is Extract<StreamEvent, { type: 'server_tool' }> => e.type === 'server_tool');
  assert.ok(searches.length >= 1, 'the search the provider ran is reported');
  assert.ok(searches.every((s) => s.kind === 'web_search'));
  assert.equal(searches[searches.length - 1].status, 'completed');
  assert.ok(searches.some((s) => s.title === 'what is xAI'), `the row says what was searched for: ${JSON.stringify(searches.map((s) => s.title))}`);
  assert.deepEqual(got.usage && [got.usage.inputTokens, got.usage.outputTokens, got.usage.cachedTokens, got.usage.reasoningTokens], [1875, 695, 1578, 397]);
});

// ───────────── Gemini: whole recorded sessions, through the engine, with the tools really run ─────────────
//
// Gemini CLI's recordings are sequences: what the API answered to each request of one session.
// The built-in engine gives Gemini models the same tools under the same names, so the calls a
// real Gemini model made for Google's own harness can be carried out here as they are.

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;

before(async () => {
  const { EMPTY_ANSWER } = await import('../server/engines/native/engine.ts');
  EMPTY_ANSWER.baseDelayMs = 5; // nothing to wait for in a replay
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-rec-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
});

after(async () => {
  await runtime.shutdown();
  killAllJobs();
  await store.flush();
  await registry.flush();
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

async function waitIdle(threadId: string, timeoutMs = 30_000): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > timeoutMs) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

interface Played {
  items: Item[];
  dir: string;
  requests: Seen[];
  threadId: string;
}

/** Start a conversation with a Gemini model whose answers are the recorded ones, in order. */
async function play(answers: any[][], prepare?: (dir: string) => void): Promise<Played> {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  prepare?.(dir);
  const provider = registry.create({ name: 'gemini-recorded', type: 'gemini', baseUrl: base, apiKey: 'k', proxy: 'direct', models: [{ id: 'gemini-3-pro-preview' }] });
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: 'gemini-3-pro-preview' }, permissionMode: 'full' });
  queue = answers.map((events) => ({ events }));
  seen = [];
  await runtime.sendMessage(thread.id, { text: 'Please do what the session asks.' });
  await waitIdle(thread.id);
  return { items: await store.getItems(thread.id), dir, requests: [...seen], threadId: thread.id };
}

const streamed = (name: string) => geminiCli(name).filter((c) => c.method === 'generateContentStream').map((c) => c.chunks);
const ofType = <T extends Item['type']>(items: Item[], type: T) => items.filter((i): i is Extract<Item, { type: T }> => i.type === type);
const end = (items: Item[]) => ofType(items, 'turn_end').pop();
/** The parts of every turn in a request, flattened. */
const sentParts = (r: Seen): any[] => (r.body.contents as { parts: any[] }[]).flatMap((c) => c.parts);

test('recorded session: Gemini asks to read a file, the file is read, Gemini answers', async () => {
  const session = streamed('hooks-system.tail-tool-call');
  const call = geminiTruth(session[0]).calls[0];
  assert.deepEqual([call.name, call.args], ['read_file', { file_path: 'original.txt' }], 'what the recording asks for');
  const r = await play(session, (dir) => fs.writeFileSync(path.join(dir, 'original.txt'), 'the original line\n'));

  assert.equal(end(r.items)?.status, 'completed');
  const [row] = ofType(r.items, 'tool');
  assert.equal(row.name, 'read_file');
  assert.equal(row.status, 'completed');
  assert.equal(row.kind, 'read');
  assert.match(row.output ?? '', /the original line/);
  assert.deepEqual(ofType(r.items, 'assistant').map((i) => i.text), ['Tail call completed successfully.']);

  // The second request carries the call back as Gemini made it, and the file's content as its result.
  assert.equal(r.requests.length, 2);
  const parts = sentParts(r.requests[1]);
  assert.deepEqual(parts.find((p) => p.functionCall)?.functionCall, { name: 'read_file', args: { file_path: 'original.txt' } });
  const result = parts.find((p) => p.functionResponse);
  assert.equal(result.functionResponse.name, 'read_file');
  assert.match(JSON.stringify(result.functionResponse.response), /the original line/);
  // And the tools were offered under the names the recording uses.
  const offered = (r.requests[0].body.tools[0].functionDeclarations as { name: string }[]).map((t) => t.name);
  for (const name of ['read_file', 'write_file', 'run_shell_command', 'replace']) assert.ok(offered.includes(name), `${name} is offered`);
});

test('recorded session: thinking is shown, a file that is not there is reported, the signature goes back', async () => {
  const session = streamed('json-output.error');
  const truth = geminiTruth(session[0]);
  assert.ok(truth.thoughts.length > 100 && truth.calls[0].signature, 'the recording has thinking and a signed call');
  const r = await play(session);

  assert.equal(end(r.items)?.status, 'completed');
  assert.equal(ofType(r.items, 'reasoning').map((i) => i.text).join(''), truth.thoughts, 'the thinking, as recorded');
  const [row] = ofType(r.items, 'tool');
  assert.equal(row.name, 'read_file');
  assert.equal(row.status, 'failed', 'the file does not exist here either');
  assert.deepEqual(ofType(r.items, 'assistant').map((i) => i.text), ['File not found']);

  const parts = sentParts(r.requests[1]);
  const sent = parts.find((p) => p.functionCall);
  assert.equal(sent.thoughtSignature, truth.calls[0].signature, 'the signature returns with the call it came on');
  assert.deepEqual(sent.functionCall.args, truth.calls[0].args);
  // Thinking itself is never sent back: only its signature is.
  assert.ok(!parts.some((p) => p.thought), 'no thought text in the request');
  // What it cost is what the API said: prompt of the last request, thinking counted as output.
  const th = store.threads.get(r.threadId)!;
  const usage = session.map((s) => geminiTruth(s).usage);
  assert.equal(th.stats.outputTokens, usage.reduce((n, u) => n + (u.candidatesTokenCount ?? 0) + (u.thoughtsTokenCount ?? 0), 0));
});

test('recorded session: Gemini writes a file, then answers nothing twice — it is asked again, with a note, and then answers', async () => {
  const session = streamed('hooks-system.allow-tool');
  assert.equal(session.length, 4);
  for (const i of [1, 2]) assert.deepEqual([geminiTruth(session[i]).text, geminiTruth(session[i]).calls.length, geminiTruth(session[i]).finish], ['', 0, 'STOP'], `recorded answer ${i} is empty`);
  const r = await play(session);

  assert.equal(end(r.items)?.status, 'completed');
  assert.equal(fs.readFileSync(path.join(r.dir, 'approved.txt'), 'utf8'), 'Approved content', 'the file the model asked for was written');
  const [row] = ofType(r.items, 'tool');
  assert.deepEqual([row.name, row.status, row.kind], ['write_file', 'completed', 'write']);
  assert.ok(row.diffs?.length, 'with its diff');
  assert.deepEqual(ofType(r.items, 'assistant').map((i) => i.text), [geminiTruth(session[3]).text]);
  assert.ok(!ofType(r.items, 'notice').length, 'it worked out: nothing to tell the user');

  // Four requests: the call, and three times the question after its result.
  assert.equal(r.requests.length, 4);
  const lastText = (q: Seen) => (q.body.contents as { role: string; parts: any[] }[]).at(-1)!.parts.map((p) => p.text ?? '').join('');
  assert.doesNotMatch(lastText(r.requests[1]), /System note/, 'the first time it is simply asked');
  assert.match(lastText(r.requests[2]), /System note: your previous response was empty/);
  assert.match(lastText(r.requests[3]), /System note: your previous response was empty/);
  // The note is said once and not kept: the next message of the user goes out without it.
  queue = [{ events: chunks('google-text.chunks.txt') }];
  seen = [];
  await runtime.sendMessage(r.threadId, { text: 'thanks' });
  await waitIdle(r.threadId);
  assert.equal(seen.length, 1);
  assert.doesNotMatch(JSON.stringify(seen[0].body.contents), /System note/);
  assert.match(JSON.stringify(seen[0].body.contents), /What would you like me to do next/, 'the answer that did come is part of the conversation');
});

test('recorded session: a tool call Gemini garbled is asked for again, and the answer that follows is shown', async () => {
  const session = streamed('context-compress-interactive.compress');
  assert.equal(geminiTruth(session[0]).finish, 'MALFORMED_FUNCTION_CALL');
  const answer = geminiTruth(session[1]);
  assert.ok(answer.text.length > 500);
  const r = await play(session.slice(0, 2));
  assert.equal(end(r.items)?.status, 'completed');
  assert.equal(r.requests.length, 2);
  assert.equal(ofType(r.items, 'assistant').map((i) => i.text).join(''), answer.text);
  assert.ok(!ofType(r.items, 'notice').length, 'the notice about trying again is gone once it worked');
  assert.ok(!ofType(r.items, 'tool').length, 'nothing was run for the garbled call');
});

test('an answer that stays empty: Gemini is asked four times in all, then the user is told', async () => {
  const empty = streamed('hooks-system.allow-tool')[1];
  const r = await play([empty, empty, empty, empty, empty]);
  assert.equal(r.requests.length, 4, 'one question and three more tries, as Gemini CLI does');
  assert.equal(end(r.items)?.status, 'completed');
  const [notice] = ofType(r.items, 'notice');
  assert.deepEqual([notice.code, notice.level], ['EMPTY_ANSWER', 'warn']);
  assert.ok(!ofType(r.items, 'assistant').length);
});
