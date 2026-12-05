import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { Provider, Settings } from '../shared/types.ts';
import type { ProviderError } from '../server/net.ts';
import { streamModel } from '../server/engines/native/protocols/index.ts';
import type { ModelRequest, StreamEvent } from '../server/engines/native/protocols/types.ts';

// The Responses stream as relays really send it. Gateways that translate another protocol into
// Responses events are loose with ids: a text delta may name no item, the finished item may carry
// another id than the one in the final `response.completed`, or no id at all. Whatever the shape,
// the answer must come out once, on screen and in the history that is sent back next turn.

let server: http.Server;
let base = '';
let events: unknown[] = [];

before(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const e of events) res.write(`event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function run(stream: unknown[]): Promise<{ text: string; reasoning: string; events: StreamEvent[]; parts: any[]; calls: { id: string; name: string; args: string }[] }> {
  events = stream;
  const provider = { id: 'pv_test', name: 'relay', type: 'openai-responses', enabled: true, baseUrl: base, apiKey: 'k', proxy: 'direct', models: [] } as unknown as Provider;
  const req: ModelRequest = {
    provider,
    model: { id: 'kimi-k3.1-pro' },
    system: 'sys',
    history: [{ role: 'user', parts: [{ t: 'text', text: 'hi' }] }] as ModelRequest['history'],
    tools: [],
    effort: null,
    fast: false,
    cacheKey: 'c',
    signal: new AbortController().signal,
    settings: { proxy: { mode: 'none' } } as Settings,
  };
  const out: StreamEvent[] = [];
  for await (const ev of streamModel(req)) out.push(ev);
  const done = out.find((e) => e.type === 'done') as Extract<StreamEvent, { type: 'done' }>;
  const calls = new Map<string, { id: string; name: string; args: string }>();
  for (const e of out) {
    if (e.type === 'tool_start') calls.set(e.id, { id: e.id, name: e.name, args: '' });
    else if (e.type === 'tool_args') calls.get(e.id)!.args += e.delta;
  }
  return {
    text: out.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join(''),
    reasoning: out.filter((e) => e.type === 'reasoning').map((e) => (e as { text: string }).text).join(''),
    events: out,
    parts: done.message.parts,
    calls: [...calls.values()],
  };
}

const message = (id: string | undefined, text: string) => ({ ...(id ? { id } : {}), type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text }] });
const completed = (output: unknown[]) => ({ type: 'response.completed', response: { status: 'completed', output, usage: { input_tokens: 10, output_tokens: 2 } } });

test('the official shape: deltas, the finished item, and the final response all name the same item', async () => {
  const r = await run([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', content: [] } },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'O' },
    { type: 'response.output_text.delta', item_id: 'msg_1', output_index: 0, delta: 'K' },
    { type: 'response.output_text.done', item_id: 'msg_1', output_index: 0, text: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item: message('msg_1', 'OK') },
    completed([message('msg_1', 'OK')]),
  ]);
  assert.equal(r.text, 'OK');
  assert.deepEqual(r.parts.map((p) => [p.t, p.text]), [['text', 'OK']]);
});

test('a relay whose deltas name no item: the finished item does not repeat the text', async () => {
  const r = await run([
    { type: 'response.output_text.delta', delta: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item: message('msg_1', 'OK') },
    completed([message('msg_1', 'OK')]),
  ]);
  assert.equal(r.text, 'OK');
  assert.equal(r.parts.length, 1);
});

test('a relay that gives the item another id in the final response: one answer, one history entry', async () => {
  const r = await run([
    { type: 'response.output_text.delta', item_id: 'msg_a', delta: 'OK' },
    { type: 'response.output_item.done', output_index: 0, item: message('msg_a', 'OK') },
    completed([message('msg_b', 'OK')]),
  ]);
  assert.equal(r.text, 'OK');
  assert.deepEqual(r.parts.map((p) => [p.t, p.text]), [['text', 'OK']]);
});

test('items without any id, repeated in the final response', async () => {
  const r = await run([
    { type: 'response.output_text.delta', delta: 'Hel' },
    { type: 'response.output_text.delta', delta: 'lo' },
    { type: 'response.output_item.done', item: message(undefined, 'Hello') },
    completed([message(undefined, 'Hello')]),
  ]);
  assert.equal(r.text, 'Hello');
  assert.equal(r.parts.length, 1);
});

test('only part of the text was streamed: the rest follows, nothing twice', async () => {
  const r = await run([{ type: 'response.output_text.delta', delta: 'Hel' }, { type: 'response.output_item.done', item: message('m', 'Hello there') }, completed([message('m', 'Hello there')])]);
  assert.equal(r.text, 'Hello there');
});

test('a gateway that delivers everything in the final response only', async () => {
  const r = await run([completed([{ id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking it over' }] }, message('msg_1', 'OK')])]);
  assert.equal(r.text, 'OK');
  assert.equal(r.reasoning, 'thinking it over');
  assert.deepEqual(r.parts.map((p) => p.t), ['reasoning', 'text']);
});

test('two messages with the same words are still two messages', async () => {
  const r = await run([
    { type: 'response.output_text.delta', item_id: 'm1', delta: 'Done.' },
    { type: 'response.output_item.done', output_index: 0, item: message('m1', 'Done.') },
    { type: 'response.output_text.delta', item_id: 'm2', delta: 'Done.' },
    { type: 'response.output_item.done', output_index: 1, item: message('m2', 'Done.') },
    completed([message('m1', 'Done.'), message('m2', 'Done.')]),
  ]);
  assert.equal(r.text, 'Done.Done.');
  assert.equal(r.parts.length, 2);
});

test('tool calls: one call per call id, whatever the item ids do; identical calls with different ids both run', async () => {
  const call = (id: string | undefined, callId: string, args: string) => ({ ...(id ? { id } : {}), type: 'function_call', call_id: callId, name: 'shell', arguments: args, status: 'completed' });
  const r = await run([
    { type: 'response.output_item.added', output_index: 0, item: { id: 'fc_1', type: 'function_call', call_id: 'call_A', name: 'shell', arguments: '' } },
    { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"command":"ls"}' },
    { type: 'response.output_item.done', output_index: 0, item: call('fc_1', 'call_A', '{"command":"ls"}') },
    { type: 'response.output_item.done', output_index: 1, item: call(undefined, 'call_B', '{"command":"ls"}') },
    // The final response renames the first item and repeats both.
    completed([call('fc_other', 'call_A', '{"command":"ls"}'), call(undefined, 'call_B', '{"command":"ls"}')]),
  ]);
  assert.deepEqual(r.calls, [
    { id: 'call_A', name: 'shell', args: '{"command":"ls"}' },
    { id: 'call_B', name: 'shell', args: '{"command":"ls"}' },
  ]);
  assert.deepEqual(r.parts.map((p) => [p.t, p.id]), [
    ['tool_call', 'call_A'],
    ['tool_call', 'call_B'],
  ]);
  const done = r.events.find((e) => e.type === 'done') as Extract<StreamEvent, { type: 'done' }>;
  assert.equal(done.stop, 'tool_calls');
});

test('reasoning streamed without item ids is not shown again when the item finishes', async () => {
  const reasoning = { id: 'rs_1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'step by step' }] };
  const r = await run([
    { type: 'response.reasoning_summary_text.delta', delta: 'step by ' },
    { type: 'response.reasoning_summary_text.delta', delta: 'step' },
    { type: 'response.output_item.done', output_index: 0, item: reasoning },
    { type: 'response.output_text.delta', item_id: 'm', delta: 'OK' },
    { type: 'response.output_item.done', output_index: 1, item: message('m', 'OK') },
    completed([{ ...reasoning, id: 'rs_renamed' }, message('m', 'OK')]),
  ]);
  assert.equal(r.reasoning, 'step by step');
  assert.equal(r.text, 'OK');
  assert.deepEqual(r.parts.map((p) => p.t), ['reasoning', 'text']);
});

async function failureOf(stream: unknown[]): Promise<ProviderError> {
  try {
    await run(stream);
  } catch (e) {
    return e as ProviderError;
  }
  throw new Error('the stream did not fail');
}

test('a relay whose upstream dropped the answer says so in its own words: the request is asked again', async () => {
  // As sent by a relay in front of DeepSeek, twenty minutes into a goal (2026-12-05).
  const dropped = await failureOf([
    { type: 'response.output_text.delta', delta: 'Let me' },
    { type: 'error', code: 'upstream_incomplete', message: 'Upstream response ended before completion. The client may retry automatically.' },
  ]);
  assert.deepEqual([dropped.code, dropped.retryable], ['SERVER', true]);
  const failed = await failureOf([{ type: 'response.failed', response: { status: 'failed', error: { code: 'stream_error', message: 'upstream connection reset by peer' } } }]);
  assert.deepEqual([failed.code, failed.retryable], ['SERVER', true]);
});

test('an error of unknown code that will not pass by itself is still not asked again', async () => {
  const refused = await failureOf([{ type: 'error', code: 'model_blocked', message: 'This model is not allowed for your group' }]);
  assert.equal(refused.retryable, false);
  // "retry" in the wording does not make an empty balance worth another try.
  const broke = await failureOf([{ type: 'error', code: 'pre_consume_failed', message: 'Insufficient balance, please top up and retry' }]);
  assert.equal(broke.retryable, false);
});
