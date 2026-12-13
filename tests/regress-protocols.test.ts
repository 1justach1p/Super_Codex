import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Provider, Settings } from '../shared/types.ts';
import { ProviderError } from '../server/net.ts';
import { buildParams, learnFromBeta, toolUseId } from '../server/engines/native/protocols/anthropic.ts';
import { imageBase64, parseArgs } from '../server/engines/native/protocols/common.ts';
import { applyPartialArg, refineGoogleError } from '../server/engines/native/protocols/gemini.ts';
import { streamModel } from '../server/engines/native/protocols/index.ts';
import type { HistoryMsg, ModelRequest, StreamEvent } from '../server/engines/native/protocols/types.ts';
import { learnFromBadRequest } from '../server/engines/native/protocols/types.ts';

// Regressions found in the protocol review: images that went away, truncated answers taken as
// complete, fields dropped on a guess, ids and signatures another model cannot take.

const settings = { proxy: { mode: 'none' } } as Settings;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-regress-protocols-'));

let server: http.Server;
let base = '';
/** What the next request is answered with: SSE `data:` payloads, written as they are. */
let reply: string[] = [];
let jsonReply: string | undefined;
let holdOpen = false;
let lastBody: any;
let lastHeaders: http.IncomingHttpHeaders;

before(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      lastBody = raw ? JSON.parse(raw) : undefined;
      lastHeaders = req.headers;
      if (jsonReply !== undefined) {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(jsonReply);
        jsonReply = undefined;
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const d of reply) {
        if (req.url?.includes('/messages')) res.write(`event: ${JSON.parse(d).type}\n`);
        res.write(`data: ${d}\n\n`);
      }
      if (!holdOpen) res.end();
      holdOpen = false;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(tmp, { recursive: true, force: true });
});

let n = 0;
function request(type: Provider['type'], model: string, history: HistoryMsg[], baseUrl = type === 'gemini' ? base : `${base}/v1`): ModelRequest {
  const provider = { id: `pv_regress${++n}`, name: 'regress', type, enabled: true, baseUrl, apiKey: 'k', proxy: 'direct', models: [] } as unknown as Provider;
  return { provider, model: { id: model }, system: 'sys', history, tools: [], effort: null, fast: false, cacheKey: 'c', signal: new AbortController().signal, settings };
}

async function run(req: ModelRequest): Promise<{ events: StreamEvent[]; done: Extract<StreamEvent, { type: 'done' }> }> {
  const events: StreamEvent[] = [];
  for await (const ev of streamModel(req)) events.push(ev);
  const done = events.find((e): e is Extract<StreamEvent, { type: 'done' }> => e.type === 'done');
  assert.ok(done);
  return { events, done };
}

const USER: HistoryMsg[] = [{ role: 'user', parts: [{ t: 'text', text: 'hi' }] }];
const retryableStream = (e: unknown) => e instanceof ProviderError && e.code === 'STREAM' && e.retryable;

const anthropicPartial = [
  { type: 'message_start', message: { id: 'msg_1', role: 'assistant', type: 'message', model: 'claude-opus-4.6', content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
].map((e) => JSON.stringify(e));

test('Anthropic: dotted 4.6 takes adaptive thinking; a truncated SDK stream is retryable', async () => {
  const req = request('anthropic', 'claude-opus-4.6', USER);
  req.effort = 'high';
  req.provider.headers = { 'X-Api-Key': 'relay-key' };
  reply = anthropicPartial;
  await assert.rejects(run(req), retryableStream);
  assert.equal(lastBody.thinking.type, 'adaptive');
  assert.equal(lastHeaders['x-api-key'], 'relay-key');
  reply = [];
  await assert.rejects(run(req), retryableStream);
});

test('Anthropic: a stalled SDK stream times out without aborting the user turn', async (t) => {
  const req = request('anthropic', 'claude-sonnet-4.6', USER);
  reply = anthropicPartial;
  holdOpen = true;
  const stream = streamModel(req);
  assert.deepEqual((await stream.next()).value, { type: 'text', text: 'partial' });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const next = stream.next();
    t.mock.timers.tick(300_001);
    await assert.rejects(next, (e: unknown) => e instanceof ProviderError && e.code === 'TIMEOUT' && e.retryable);
    assert.equal(req.signal.aborted, false);
  } finally {
    t.mock.timers.reset();
    await stream.return(undefined);
  }
});

test('an image file that is gone is described, not a reason to fail every later request', async () => {
  const gone = path.join(tmp, 'deleted.png');
  assert.equal(await imageBase64(gone), undefined);
  const history: HistoryMsg[] = [
    { role: 'user', parts: [{ t: 'image', mediaType: 'image/png', path: gone }, { t: 'text', text: 'look' }] },
    { role: 'assistant', parts: [{ t: 'tool_call', id: 'call_1', name: 'view_image', args: { path: gone } }], origin: { protocol: 'anthropic', providerId: 'p', model: 'claude-sonnet-4-5' } },
    { role: 'tool', callId: 'call_1', name: 'view_image', output: 'Image attached.', images: [{ mediaType: 'image/png', path: gone }] },
  ];
  const { params } = await buildParams(request('anthropic', 'claude-sonnet-4-5', history, 'https://api.anthropic.com'), { drop: new Set() });
  const json = JSON.stringify(params.messages);
  assert.match(json, /image no longer available/);
  assert.doesNotMatch(json, /"type":"image"/);
});

test('an image rewritten at the same path is read again', async () => {
  const file = path.join(tmp, 'plot.png');
  fs.writeFileSync(file, 'first');
  assert.equal(await imageBase64(file), Buffer.from('first').toString('base64'));
  fs.writeFileSync(file, 'second version');
  assert.equal(await imageBase64(file), Buffer.from('second version').toString('base64'));
});

test('Anthropic: tool ids written by other vendors are mapped to the allowed alphabet, call and result alike', async () => {
  const kimi = 'functions.read_file:0';
  const history: HistoryMsg[] = [
    ...USER,
    { role: 'assistant', parts: [{ t: 'tool_call', id: kimi, name: 'read_file', args: { path: 'a' } }], origin: { protocol: 'openai-chat', providerId: 'k', model: 'kimi-k2.6' } },
    { role: 'tool', callId: kimi, name: 'read_file', output: 'x' },
  ];
  const { params } = await buildParams(request('anthropic', 'claude-sonnet-4-5', history, 'https://api.anthropic.com'), { drop: new Set() });
  const blocks = (params.messages as any[]).flatMap((m) => m.content);
  const use = blocks.find((b) => b.type === 'tool_use');
  const result = blocks.find((b) => b.type === 'tool_result');
  assert.match(use.id, /^[a-zA-Z0-9_-]+$/);
  assert.equal(result.tool_use_id, use.id);
  assert.equal(toolUseId('toolu_01abc'), 'toolu_01abc');
  assert.notEqual(toolUseId('a.b'), toolUseId('a:b'));
});

test('learning from a 400: only a field the request carries and the error names on its own', () => {
  const q = () => ({ drop: new Set<string>() });
  // About a thinking block in the history, not about the `thinking` parameter.
  assert.equal(learnFromBadRequest(q(), 'messages.1.content.0: Invalid `signature` in `thinking` block', ['thinking'], { thinking: { type: 'adaptive' } }), undefined);
  // A function called `store` is not the `store` field.
  assert.equal(learnFromBadRequest(q(), "Invalid schema for function 'store': bad", ['store'], { store: false }), undefined);
  // Part of a longer name.
  assert.equal(learnFromBadRequest(q(), 'Unknown field enable_thinking', ['thinking'], { thinking: {} }), undefined);
  // Not in the request.
  assert.equal(learnFromBadRequest(q(), 'Unsupported parameter: store', ['store'], {}), undefined);
  // The real thing.
  assert.equal(learnFromBadRequest(q(), 'Unsupported parameter: store', ['store'], { store: false }), 'store');
  assert.equal(learnFromBadRequest(q(), "tools.5: unsupported tool type 'web_search_20260209'", ['web_search'], { tools: [{ type: 'web_search_20260209' }] }), 'web_search');
  assert.equal(learnFromBadRequest(q(), 'Unsupported parameter: thinking.clear_thinking', ['thinking.clear_thinking', 'thinking'], { thinking: { type: 'enabled', clear_thinking: false } }), 'thinking.clear_thinking');
});

test('Anthropic: thinking whose conversation changed since is dropped by the API, not a 400 on every later request', async () => {
  const history: HistoryMsg[] = [
    ...USER,
    { role: 'assistant', origin: { protocol: 'anthropic', providerId: 'p', model: 'claude-opus-5-5' }, parts: [{ t: 'reasoning', text: 't', data: { type: 'thinking', thinking: 't', signature: 'sig' } }, { t: 'text', text: 'ok' }] },
    { role: 'user', parts: [{ t: 'text', text: 'again' }] },
  ];
  const official = await buildParams(request('anthropic', 'claude-opus-5-5', history, 'https://api.anthropic.com'), { drop: new Set() });
  assert.equal(official.beta, true);
  assert.deepEqual((official.params.thinking as any).block_binding, { prefix_mismatch_behavior: 'drop_block' });
  assert.ok((official.params.betas as string[]).includes('thinking-binding-controls-2026-08-01'));
  assert.ok((official.params.betas as string[]).includes('server-side-fallback-2026-07-01'), 'next to the fallback beta');
  assert.ok(JSON.stringify(official.params.messages).includes('"signature":"sig"'), 'the thinking still goes back');
  // Models taking a token budget get it as well.
  const budget = await buildParams({ ...request('anthropic', 'claude-sonnet-4-5', history, 'https://api.anthropic.com'), effort: 'high' }, { drop: new Set() });
  assert.deepEqual([budget.beta, (budget.params.thinking as any).block_binding, budget.params.betas], [true, { prefix_mismatch_behavior: 'drop_block' }, ['thinking-binding-controls-2026-08-01']]);
  // Only where the beta is known to be understood: not through a relay.
  const relay = await buildParams(request('anthropic', 'claude-opus-5-5', history, 'https://relay.example/v1'), { drop: new Set() });
  assert.deepEqual([relay.beta, (relay.params.thinking as any).block_binding, relay.params.betas], [false, undefined, undefined]);
  // An endpoint that refuses the setting loses that setting alone, not thinking.
  const q = { drop: new Set<string>() };
  const body = (await buildParams(request('anthropic', 'claude-opus-5-5', history, 'https://api.anthropic.com'), q)).params;
  assert.equal(learnFromBadRequest(q, 'thinking.block_binding: Extra inputs are not permitted', ['fallbacks', 'thinking.block_binding', 'thinking'], body), 'thinking.block_binding');
  const after = await buildParams(request('anthropic', 'claude-opus-5-5', history, 'https://api.anthropic.com'), q);
  assert.equal((after.params.thinking as any).type, 'adaptive');
  assert.equal((after.params.thinking as any).block_binding, undefined);
  assert.ok(!(after.params.betas as string[]).includes('thinking-binding-controls-2026-08-01'));
});

test('Anthropic: an endpoint refusing a beta loses the setting it is for, not thinking', async () => {
  const q = { drop: new Set<string>() };
  const req = request('anthropic', 'claude-opus-5-5', USER, 'https://api.anthropic.com');
  const body = (await buildParams(req, q)).params;
  const refused = (beta: string) => `Unexpected value(s) \`${beta}\` for the \`anthropic-beta\` header. Please consult our documentation or try again without the header.`;
  assert.equal(learnFromBeta(q, refused('thinking-binding-controls-2026-08-01'), body), 'thinking.block_binding');
  const next = (await buildParams(req, q)).params;
  assert.equal((next.thinking as any).type, 'adaptive', 'thinking stays');
  assert.equal((next.thinking as any).block_binding, undefined);
  assert.deepEqual(next.betas, ['server-side-fallback-2026-07-01']);
  assert.equal(learnFromBeta(q, refused('server-side-fallback-2026-07-01'), next), 'fallbacks');
  const last = await buildParams(req, q);
  assert.deepEqual([last.beta, last.params.betas, last.params.fallbacks, (last.params.thinking as any).type], [false, undefined, undefined, 'adaptive']);
  // Anything else is left to the field rules.
  assert.equal(learnFromBeta({ drop: new Set() }, 'Unsupported parameter: speed', body), undefined);
});

test('parseArgs takes arguments a gateway sent as an object', () => {
  assert.deepEqual(parseArgs({ a: 1 }), { args: { a: 1 }, ok: true });
  assert.deepEqual(parseArgs('{"a":1}').args, { a: 1 });
});

test('Gemini: a call whose streamed arguments the output limit cut off does not run', async () => {
  reply = [
    JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'write_file', willContinue: true } }] } }] }),
    JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ functionCall: { partialArgs: [{ jsonPath: '$.content', stringValue: 'half of the fi', willContinue: true }], willContinue: true } }] }, finishReason: 'MAX_TOKENS' }] }),
  ];
  const { done } = await run(request('gemini', 'gemini-3-pro-preview', USER));
  assert.equal(done.stop, 'max_tokens');
});

test('Gemini: no executable call from an unfinished argument, missing terminator or filtered response', async () => {
  const data = (functionCall: unknown, finishReason?: string) => JSON.stringify({ candidates: [{ content: { parts: [{ functionCall }] }, finishReason }] });
  const start = data({ name: 'write_file', args: { path: 'test' }, willContinue: true });
  const piece = { jsonPath: '$.content', stringValue: 'prefix', willContinue: true };
  const complete = { name: 'write_file', args: { path: 'test', content: 'full' } };
  for (const parts of [
    [start, data({ partialArgs: [piece], willContinue: true })],
    [start, data({ partialArgs: [piece] }, 'STOP')],
    [start, data({ partialArgs: [piece], willContinue: true }), data({}, 'STOP')],
    [start, data(complete, 'STOP')],
    [data(complete)],
    [start, data({ partialArgs: [{ ...piece, jsonPath: '$.bad[invalid].content' }] }, 'STOP')],
  ]) {
    reply = parts;
    await assert.rejects(run(request('gemini', 'gemini-3-pro-preview', USER)), retryableStream);
  }
  for (const [reason, stop] of [['SAFETY', 'filtered'], ['MAX_TOKENS', 'max_tokens'], ['STOP', 'tool_calls']]) {
    reply = [data(complete, reason)];
    const req = request('gemini', 'gemini-3-pro-preview', USER);
    req.provider.headers = { Accept: 'text/event-stream' };
    assert.equal((await run(req)).done.stop, stop);
    assert.equal(lastHeaders.accept, 'text/event-stream');
  }
});

test('Gemini: partial paths are consumed in full and only traverse own object/array entries', () => {
  const args = {};
  for (const key of ['$.constructor.prototype', '$.__proto__', '$["__proto__"]', "$.x['prototype']", '$.x[bad]', '$.x[100001]']) {
    assert.equal(applyPartialArg(args, { jsonPath: `${key}.scTestField`, stringValue: 'bad' }), false);
  }
  assert.equal(Object.hasOwn(Object.prototype, 'scTestField'), false);
  assert.deepEqual(args, {});
  for (const value of ['two ', 'words']) assert.ok(applyPartialArg(args, { jsonPath: "$.a.b[0]['c d']", stringValue: value }));
  assert.ok(applyPartialArg(args, { jsonPath: '$.a.b[1]', boolValue: false }));
  assert.equal(applyPartialArg(args, { jsonPath: '$.a.b.length', numberValue: 0 }), false);
  assert.deepEqual(args, { a: { b: [{ 'c d': 'two words' }, false] } });
});

test('Gemini Interactions: text or an apparently complete function is not a completion marker', async () => {
  const req = request('gemini', 'gemini-4-hydrogen', USER);
  req.provider.options = { geminiApi: 'interactions' };
  reply = [JSON.stringify({ event_type: 'step.start', index: 0, step: { type: 'model_output', content: [{ type: 'text', text: 'partial' }] } })];
  await assert.rejects(run(req), retryableStream);
  reply.push(JSON.stringify({ event_type: 'step.start', index: 1, step: { type: 'function_call', id: 'c', name: 'read_file', arguments: { path: 'a' } } }));
  await assert.rejects(run(req), retryableStream);
  reply.push(JSON.stringify({ event_type: 'interaction.completed', interaction: { status: 'incomplete' } }));
  assert.equal((await run(req)).done.stop, 'max_tokens');
});

test('Gemini: zero retry suggestions leave the usual backoff in place', () => {
  for (const retryDelay of ['0s', '0.000s', '0ms', '0.5s']) {
    const body = JSON.stringify({ error: { details: [{ '@type': 'google.rpc.RetryInfo', retryDelay }] } });
    const err = refineGoogleError(new ProviderError('RATE_LIMIT', 'retry', { status: 429, body }));
    assert.equal(err.retryAfterMs, retryDelay === '0.5s' ? 500 : undefined);
  }
});

test('Gemini: no empty text part for an image sent without words; no signature replayed to another model', async () => {
  const img = path.join(tmp, 'shot.png');
  fs.writeFileSync(img, 'png');
  reply = [JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] })];
  const history: HistoryMsg[] = [
    { role: 'user', parts: [{ t: 'image', mediaType: 'image/png', path: img }, { t: 'text', text: '' }] },
    { role: 'assistant', parts: [{ t: 'tool_call', id: 'c1', name: 'ls', args: {}, data: { api: 'generate', thoughtSignature: 'SIG_FROM_2_5' } }], origin: { protocol: 'gemini', providerId: 'g', model: 'gemini-2.5-pro' } },
    { role: 'tool', callId: 'c1', name: 'ls', output: 'a' },
  ];
  await run(request('gemini', 'gemini-3-pro-preview', history));
  const contents = lastBody.contents as { role: string; parts: any[] }[];
  assert.ok(!contents[0].parts.some((p) => p.text === ''), 'no empty text part');
  const call = contents.find((c) => c.role === 'model')!.parts.find((p) => p.functionCall);
  assert.equal(call.thoughtSignature, 'context_engineering_is_the_way_to_go');
});

test('Gemini: 499 is retried like a passing fault', () => {
  const e = refineGoogleError(new ProviderError('UNKNOWN', 'cancelled', { status: 499, body: '{"error":{"message":"The operation was cancelled."}}', retryable: false }));
  assert.equal(e.code, 'SERVER');
  assert.equal(e.retryable, true);
});

const chunk = (delta: unknown, finish: string | null = null) => JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] });

test('Chat: explicit GPT none and mixed-case header overrides reach the wire once', async () => {
  const req = request('openai-chat', 'openai/gpt-5.4', USER);
  req.effort = 'none';
  req.provider.headers = { Authorization: 'custom', 'Content-Type': 'application/json; charset=utf-8' };
  reply = [chunk({ content: 'ok' }, 'stop')];
  await run(req);
  assert.equal(lastBody.reasoning_effort, 'none');
  assert.equal(lastHeaders.authorization, 'custom');
  assert.equal(lastHeaders['content-type'], 'application/json; charset=utf-8');
});

test('Chat: parallel calls sharing one index stay separate before names and across split arguments', async () => {
  const delta = (id?: string, name?: string, args?: string) => ({ index: 0, id, function: { name, arguments: args } });
  reply = [
    chunk({ tool_calls: [delta('first'), delta('second')] }),
    chunk({ tool_calls: [delta('first', 'read_file', '{"path":"'), delta('second', 'glob', '{"pattern":"')] }),
    chunk({ tool_calls: [delta(undefined, undefined, 'a"}'), delta(undefined, undefined, '*.ts"}')] }, 'tool_calls'),
  ];
  const { events, done } = await run(request('openai-chat', 'gpt-x', USER));
  assert.deepEqual(events.filter((e) => e.type === 'tool_start').map((e) => e.id), ['first', 'second']);
  assert.deepEqual(done.message.parts.map((p) => p.t === 'tool_call' && [p.id, p.name, p.args]), [
    ['first', 'read_file', { path: 'a' }], ['second', 'glob', { pattern: '*.ts' }],
  ]);
  reply[2] = chunk({ tool_calls: [delta(undefined, undefined, 'unknown"}')] }, 'tool_calls');
  await assert.rejects(run(request('openai-chat', 'gpt-x', USER)), retryableStream);
});

test('Chat: length and moderation override even well-formed tool calls, in JSON or SSE', async () => {
  const message = { tool_calls: [{ id: 'c', index: 0, function: { name: 'read_file', arguments: '{"path":"a"}' } }] };
  for (const [finish, stop] of [['length', 'max_tokens'], ['content_filter', 'filtered']]) {
    reply = [chunk(message, finish), '[DONE]'];
    assert.equal((await run(request('openai-chat', 'gpt-x', USER))).done.stop, stop);
    jsonReply = JSON.stringify({ choices: [{ message, finish_reason: finish }] });
    assert.equal((await run(request('openai-chat', 'gpt-x', USER))).done.stop, stop);
  }
});

test('Responses: non-streaming JSON keeps output/usage and respects incomplete, failed and torn replies', async () => {
  const req = request('openai-responses', 'gpt-x', USER);
  const output = [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }];
  jsonReply = JSON.stringify({ status: 'completed', output, usage: { input_tokens: 9, output_tokens: 2 } });
  const { events, done } = await run(req);
  assert.equal(done.stop, 'end');
  assert.deepEqual(events.filter((e) => e.type === 'text').map((e) => e.text), ['hello']);
  assert.equal(events.find((e) => e.type === 'usage')?.usage.inputTokens, 9);
  jsonReply = JSON.stringify({ status: 'incomplete', output: [{ type: 'function_call', call_id: 'c', name: 'read_file', arguments: '{}' }] });
  assert.equal((await run(req)).done.stop, 'max_tokens');
  jsonReply = JSON.stringify({ status: 'failed', error: { message: 'failed generation' } });
  await assert.rejects(run(req), /failed generation/);
  jsonReply = '{"output":[';
  await assert.rejects(run(req), retryableStream);
});

test('Chat: a stream cut off without a finish reason or [DONE] is not a complete answer', async () => {
  reply = [chunk({ content: 'The answer is' })];
  await assert.rejects(run(request('openai-chat', 'gpt-x', USER)), (e: unknown) => e instanceof ProviderError && e.code === 'STREAM');
});

test('Chat: Zhipu finish reasons — moderation is a filtered answer, an overflow a context error', async () => {
  reply = [chunk({ content: 'x' }), chunk({}, 'sensitive'), '[DONE]'];
  assert.equal((await run(request('openai-chat', 'glm-5.2', USER))).done.stop, 'filtered');
  reply = [chunk({ content: 'x' }), chunk({}, 'model_context_window_exceeded'), '[DONE]'];
  await assert.rejects(run(request('openai-chat', 'glm-5.2', USER)), (e: unknown) => e instanceof ProviderError && e.code === 'CONTEXT_WINDOW');
});

test('Chat: an error in the stream is not a context overflow just for saying "maximum"', async () => {
  reply = [JSON.stringify({ error: { message: 'upstream: maximum concurrent requests reached' } })];
  await assert.rejects(run(request('openai-chat', 'gpt-x', USER)), (e: unknown) => e instanceof ProviderError && e.code === 'SERVER');
  reply = [JSON.stringify({ error: { message: 'Failed to generate a response' } })];
  await assert.rejects(run(request('openai-chat', 'gpt-x', USER)), (e: unknown) => e instanceof ProviderError && e.code === 'SERVER');
});

test('Chat: <think> opens an answer only at its start', async () => {
  reply = [chunk({ content: '<think>plan</think>Use ' }), chunk({ content: 'the <think> tag like this.' }, 'stop'), '[DONE]'];
  const { events, done } = await run(request('openai-chat', 'gpt-x', USER));
  const text = events.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join('');
  const reasoning = events.filter((e) => e.type === 'reasoning').map((e) => (e as { text: string }).text).join('');
  assert.equal(text, 'Use the <think> tag like this.');
  assert.equal(reasoning, 'plan');
  assert.equal(done.stop, 'end');
});

test('Responses: words streamed without a final response mean the answer was cut off', async () => {
  reply = [
    JSON.stringify({ type: 'response.output_item.done', item: { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] } }),
    JSON.stringify({ type: 'response.output_text.delta', item_id: 'm1', delta: 'The answer is' }),
  ];
  await assert.rejects(run(request('openai-responses', 'gpt-x', USER)), (e: unknown) => e instanceof ProviderError && e.code === 'STREAM');
});

test('Responses: a call announced by item id and finished with a call id is one call', async () => {
  reply = [
    JSON.stringify({ type: 'response.output_item.added', item: { id: 'fc_1', type: 'function_call', name: 'shell', arguments: '' } }),
    JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"command":"ls"}' }),
    JSON.stringify({ type: 'response.output_item.done', item: { id: 'fc_1', type: 'function_call', call_id: 'call_A', name: 'shell', arguments: '{"command":"ls"}' } }),
    JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 1 } } }),
  ];
  const { events, done } = await run(request('openai-responses', 'gpt-x', USER));
  assert.deepEqual(events.filter((e) => e.type === 'tool_start').map((e) => (e as { id: string }).id), ['fc_1']);
  assert.deepEqual(done.message.parts.map((p) => p.t === 'tool_call' && p.id), ['fc_1']);
});
