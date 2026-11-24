import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Item, ModelFamily, Provider, ProviderType, Settings, ToolItem } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { buildParams } from '../server/engines/native/protocols/anthropic.ts';
import { anthropicDialect, chatDialect, hostVendor, mapEffort, responsesDialect, sanitizeSchema } from '../server/engines/native/protocols/dialects.ts';
import { listModels } from '../server/engines/native/protocols/index.ts';
import { buildChatBody, mistralToolId, usageFrom } from '../server/engines/native/protocols/openai-chat.ts';
import { buildResponsesBody } from '../server/engines/native/protocols/openai-responses.ts';
import type { HistoryMsg, ModelRequest, ToolSpec } from '../server/engines/native/protocols/types.ts';
import { killAllJobs } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { detectFamily, enrichModel } from '../server/providers/models.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { startMock } from './mock-provider.ts';
import type { Mock } from './mock-provider.ts';

// One focused test per vendor dialect: the exact request fields for effort on/off/levels, what a
// second turn replays, usage normalisation and schema rules. End-to-end cases drive the real
// engine against the scripted mock (`x-mock-dialect` flags play the vendor's wire format);
// `options.dialect` makes the local mock count as the vendor's own host.

// ───────────── pure units ─────────────

test('detectFamily: current vendor ids, with and without aggregator prefixes', () => {
  const cases: [string, ModelFamily][] = [
    ['grok-4.7', 'grok'],
    ['x-ai/grok-4.5', 'grok'],
    ['glm-5.3', 'glm'],
    ['z-ai/glm-5.3-flash', 'glm'],
    ['glm-5-3-flash-260828', 'glm'],
    ['zai-glm-5-3', 'glm'],
    ['mimo-v2.6-pro', 'mimo'],
    ['xiaomi/mimo-v2.6-flash', 'mimo'],
    ['MiniMax-M3.1-Flash', 'minimax'],
    ['MiniMaxAI/MiniMax-M3', 'minimax'],
    ['abab6.5s-chat', 'minimax'],
    ['hy3', 'hunyuan'],
    ['hy4-flash', 'hunyuan'],
    ['tencent/hy3', 'hunyuan'],
    ['hunyuan-t1-latest', 'hunyuan'],
    ['tc-code-latest', 'hunyuan'],
    ['qwen4-max', 'qwen'],
    ['qwen/qwen3.8-max', 'qwen'],
    ['doubao-seed-2-1-pro-260915', 'doubao'],
    ['ark-code-latest', 'doubao'],
    ['ep-20261101123456-abcde', 'doubao'],
    ['bytedance-seed/seed-oss-36b', 'doubao'],
    ['step-3.7-flash', 'stepfun'],
    ['stepfun-ai/step-5-preview', 'stepfun'],
    ['ernie-5.0', 'ernie'],
    ['qianfan-code-latest', 'ernie'],
    ['spark-x2', 'spark'],
    ['astron-code-latest', 'spark'],
    ['xsparkx2agent', 'spark'],
    ['xopglm52', 'glm'],
    ['gpt-5.3-codex-spark', 'gpt'],
    ['moonshot-ai/kimi-k3.1-pro', 'kimi'],
    ['k3', 'kimi'],
    ['k3-256k', 'kimi'],
    ['kimi-for-coding-highspeed', 'kimi'],
    ['mistral-large-4-0', 'mistral'],
    ['meta/muse-spark-1.3', 'other'],
    ['my-local-model', 'other'],
    ['phi-4', 'other'],
  ];
  for (const [id, family] of cases) assert.equal(detectFamily(id), family, id);
});

test('KNOWN: effort lists and defaults follow each vendor', () => {
  const e = (id: string) => {
    const m = enrichModel({ id });
    return [m.efforts, m.defaultEffort, m.family];
  };
  assert.deepEqual(e('grok-4.7'), [['low', 'medium', 'high', 'xhigh'], 'high', 'grok']);
  assert.deepEqual(e('grok-4.5'), [['low', 'medium', 'high'], 'high', 'grok']);
  assert.deepEqual(e('glm-5.3'), [['low', 'high', 'max'], 'max', 'glm']);
  assert.equal(enrichModel({ id: 'glm-5.3-flash' }).vision, true);
  assert.equal(enrichModel({ id: 'glm-5.3' }).vision, false);
  assert.deepEqual(e('mimo-v2.6-pro'), [['off', 'high'], 'high', 'mimo']);
  assert.deepEqual(e('MiniMax-M3.1-Flash'), [['low', 'medium', 'high', 'xhigh', 'max'], 'max', 'minimax']);
  assert.deepEqual(e('MiniMax-M3'), [['off', 'high'], 'high', 'minimax']);
  assert.deepEqual(e('hy3'), [['off', 'low', 'high'], 'high', 'hunyuan']);
  assert.deepEqual(e('hy4'), [['off', 'high'], 'high', 'hunyuan']);
  assert.equal(enrichModel({ id: 'hy4' }).vision, true);
  assert.deepEqual(e('qwen3.8-max'), [['off', 'low', 'medium', 'xhigh'], 'xhigh', 'qwen']);
  assert.deepEqual(e('qwen4-max'), [['off', 'low', 'high', 'xhigh'], 'high', 'qwen']);
  assert.deepEqual(e('doubao-seed-2-1-pro-260915'), [['off', 'low', 'medium', 'high'], 'high', 'doubao']);
  assert.deepEqual(e('doubao-seed-2-0-pro-260215'), [['off', 'low', 'medium', 'high'], 'medium', 'doubao']);
  assert.deepEqual(e('kimi-k2.7-code'), [[], undefined, 'kimi']);
  assert.deepEqual(e('step-3.7-flash'), [['low', 'medium', 'high'], 'medium', 'stepfun']);
  assert.equal(enrichModel({ id: 'deepseek-flash' }).vision, true);
  assert.equal(enrichModel({ id: 'deepseek-v4-pro' }).vision, false);
  assert.equal(enrichModel({ id: 'deepseek-flash' }).maxOutput, 384_000);
  assert.equal(enrichModel({ id: 'doubao-seed-2-1-pro-260915' }).name, 'Doubao Seed 2.1 Pro 260915');
  assert.equal(enrichModel({ id: 'mimo-v2.6-flash' }).name, 'MiMo V2.6 Flash');
});

test('dialect table: the family decides reasoning control, the host decides extras and protocol limits', () => {
  const p = (baseUrl: string, options?: Record<string, string>) => ({ baseUrl, options }) as Provider;
  // First-party hosts (mainland, international, coding plan).
  for (const url of ['https://open.bigmodel.cn/api/coding/paas/v4', 'https://api.z.ai/api/paas/v4']) assert.equal(chatDialect('glm', p(url)).firstParty, true, url);
  assert.equal(hostVendor(p('https://token-plan-cn.xiaomimimo.com/v1')), 'mimo');
  assert.equal(hostVendor(p('https://tokenhub.tencentmaas.com/v1')), 'hunyuan');
  assert.equal(hostVendor(p('https://ark.cn-beijing.volces.com/api/coding/v3')), 'doubao');
  assert.equal(hostVendor(p('https://coding-intl.dashscope.aliyuncs.com/v1')), 'qwen');
  assert.equal(hostVendor(p('https://api.kimi.com/coding/v1')), 'kimi');
  assert.equal(hostVendor(p('http://127.0.0.1:9', { dialect: 'glm' })), 'glm', 'options.dialect names a proxied vendor');
  assert.equal(hostVendor(p('https://relay.example.com/v1')), undefined);
  // GLM served by TokenHub: GLM reasoning fields, but no Zhipu-only extras.
  const onTokenHub = chatDialect('glm', p('https://tokenhub.tencentmaas.com/v1'));
  assert.equal(onTokenHub.thinking, 'type');
  assert.equal(onTokenHub.native, undefined);
  // Model Studio switches thinking with enable_thinking for the models it hosts.
  assert.equal(chatDialect('glm', p('https://dashscope.aliyuncs.com/compatible-mode/v1')).thinking, 'enable_thinking');
  // Responses / Anthropic limits come from the host when it is a known vendor.
  assert.equal(responsesDialect('kimi', p('https://dashscope.aliyuncs.com/compatible-mode/v1'))?.vendor, 'qwen');
  assert.equal(responsesDialect('deepseek', p('https://relay.example.com/v1'))?.vendor, 'deepseek');
  assert.equal(responsesDialect('gpt', p('https://api.openai.com/v1')), undefined);
  assert.equal(anthropicDialect('glm', p('https://tokenhub.tencentmaas.com')).vendor, 'hunyuan');
  assert.equal(anthropicDialect('other', p('https://relay.example.com')).vendor, 'other');
});

test('mapEffort follows the vendors’ own fallbacks', () => {
  assert.equal(mapEffort('medium', ['low', 'high', 'max']), 'high');
  assert.equal(mapEffort('xhigh', ['low', 'high', 'max']), 'high');
  assert.equal(mapEffort('minimal', ['low', 'high', 'max']), 'low');
  assert.equal(mapEffort('high', ['low', 'medium', 'xhigh']), 'xhigh');
  assert.equal(mapEffort('max', ['low', 'medium', 'xhigh']), 'xhigh');
  assert.equal(mapEffort('xhigh', ['low', 'medium', 'high']), 'high');
  assert.equal(mapEffort('low', ['high']), 'high');
});

test('schema sanitising: meta keywords go, property names stay, xAI roots become objects', () => {
  const schema = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { $id: { type: 'string', $comment: 'x' }, n: { type: 'number' } } };
  assert.deepEqual(sanitizeSchema(schema, { drop: ['$schema', '$id', '$comment'] }), { type: 'object', properties: { $id: { type: 'string' }, n: { type: 'number' } } });
  const union = { anyOf: [{ type: 'null' }, { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] }], description: 'd' };
  assert.deepEqual(sanitizeSchema(union, { rootObject: true }), { description: 'd', type: 'object', properties: { a: { type: 'string' } }, required: ['a'] });
  assert.deepEqual(sanitizeSchema({ type: 'object' }, { rootObject: true }), { type: 'object', properties: {} });
});

test('usage normalisation across vendor shapes', () => {
  const u = (x: any) => (usageFrom(x) as any).usage;
  assert.equal(u({ prompt_tokens: 900, completion_tokens: 50, prompt_cache_hit_tokens: 700 }).cachedTokens, 700, 'DeepSeek');
  const kimi = u({ prompt_tokens: 900, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 200 } });
  assert.deepEqual([kimi.cachedTokens, kimi.cacheWriteTokens], [600, 200], 'Kimi');
  const qwen = u({ prompt_tokens: 900, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 500, cache_creation: { cache_creation_input_tokens: 120 } } });
  assert.deepEqual([qwen.cachedTokens, qwen.cacheWriteTokens], [500, 120], 'Qwen explicit cache');
  assert.equal(u({ prompt_tokens: 900, completion_tokens: 50, cached_tokens: 650 }).cachedTokens, 650, 'legacy Moonshot');
  assert.equal(u({ prompt_tokens: 900, completion_tokens: 50, completion_tokens_details: { reasoning_tokens: 15 } }).reasoningTokens, 15);
  assert.equal(u({ prompt_tokens: 900, completion_tokens: 50 }).contextTokens, 950);
});

// ───────────── request bodies (no network) ─────────────

let pseq = 0;
const SHELL: ToolSpec = { name: 'shell', description: 'Run a command', parameters: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', properties: { command: { type: 'string' } }, required: ['command'] } };

function mkReq(modelId: string, baseUrl: string, opts: { effort?: string | null; type?: ProviderType; options?: Record<string, string>; history?: HistoryMsg[]; tools?: ToolSpec[]; webSearch?: boolean } = {}): ModelRequest {
  const provider = { id: `unit-${++pseq}`, name: 'unit', type: opts.type ?? 'openai-chat', enabled: true, baseUrl, apiKey: 'k', models: [], options: opts.options, order: 0, createdAt: 0 } as Provider;
  return {
    provider,
    model: enrichModel({ id: modelId }),
    system: 'You are a test.',
    history: opts.history ?? [{ role: 'user', parts: [{ t: 'text', text: 'hi' }] }],
    tools: opts.tools ?? [SHELL],
    effort: opts.effort === undefined ? null : opts.effort,
    fast: false,
    cacheKey: 'thread-1',
    signal: new AbortController().signal,
    settings: {} as Settings,
    webSearch: opts.webSearch ?? true,
    purpose: 'turn',
  };
}

const q = () => ({ drop: new Set<string>() });

async function chatBody(modelId: string, baseUrl: string, opts: Parameters<typeof mkReq>[2] = {}): Promise<any> {
  const r = mkReq(modelId, baseUrl, opts);
  const family = r.model.family!;
  return buildChatBody(r, q(), family, chatDialect(family, r.provider));
}

/** A finished tool-call turn written by `model`, followed by its result. */
function toolTurn(model: string, reasoning: string, data?: unknown): HistoryMsg[] {
  return [
    { role: 'user', parts: [{ t: 'text', text: 'run it' }] },
    { role: 'assistant', origin: { protocol: 'openai-chat', providerId: 'x', model }, parts: [{ t: 'reasoning', text: reasoning, data }, { t: 'tool_call', id: 'call_abc_123', name: 'shell', args: { command: 'ls' } }] },
    { role: 'tool', callId: 'call_abc_123', name: 'shell', output: 'ok' },
  ];
}

test('DeepSeek (chat): thinking switch + effort mapping, placeholder reasoning for foreign tool turns', async () => {
  const on = await chatBody('deepseek-flash', 'https://api.deepseek.com', { effort: 'low' });
  assert.deepEqual([on.thinking, on.reasoning_effort], [{ type: 'enabled' }, 'low']);
  const off = await chatBody('deepseek-flash', 'https://api.deepseek.com', { effort: 'off' });
  assert.deepEqual([off.thinking, off.reasoning_effort], [{ type: 'disabled' }, undefined]);
  assert.equal(on.tools[0].function.parameters.$schema, undefined, 'meta keywords are stripped');
  // A tool-call turn written by another model has no DeepSeek reasoning: an empty one is sent.
  const foreign = await chatBody('deepseek-flash', 'https://api.deepseek.com', { effort: 'high', history: toolTurn('gpt-6.2-sol', 'gpt thoughts') });
  const a = foreign.messages.find((m: any) => m.role === 'assistant');
  assert.equal(a.reasoning_content, '');
  const own = await chatBody('deepseek-flash', 'https://api.deepseek.com', { effort: 'high', history: toolTurn('deepseek-flash', 'ds thoughts') });
  assert.equal(own.messages.find((m: any) => m.role === 'assistant').reasoning_content, 'ds thoughts');
});

test('Kimi (chat): K3 effort only, K2.7 Code nothing, K2.6 preserved thinking; Bailian-hosted K3 keeps its dialect', async () => {
  const k3 = await chatBody('kimi-k3.1-pro', 'https://api.moonshot.ai/v1', { effort: 'max' });
  assert.deepEqual([k3.thinking, k3.reasoning_effort, k3.prompt_cache_key], [undefined, 'max', 'thread-1']);
  const code = await chatBody('kimi-k2.7-code', 'https://api.moonshot.cn/v1', { effort: 'high' });
  assert.deepEqual([code.thinking, code.reasoning_effort], [undefined, undefined]);
  const k26 = await chatBody('kimi-k2.6', 'https://api.moonshot.cn/v1', { effort: 'high' });
  assert.deepEqual(k26.thinking, { type: 'enabled', keep: 'all' });
  const k26off = await chatBody('kimi-k2.6', 'https://api.moonshot.cn/v1', { effort: 'off' });
  assert.deepEqual(k26off.thinking, { type: 'disabled' });
  const bailian = await chatBody('kimi-k3.1-pro', 'https://dashscope.aliyuncs.com/compatible-mode/v1', { effort: 'low' });
  assert.deepEqual([bailian.enable_thinking, bailian.thinking, bailian.reasoning_effort], [undefined, undefined, 'low']);
  assert.equal(k3.max_tokens, undefined);
  const capped = await chatBody('kimi-k3.1-pro', 'https://api.moonshot.ai/v1', { effort: 'max', options: { maxOutput: '4096' } });
  assert.deepEqual([capped.max_completion_tokens, capped.max_tokens], [4096, undefined]);
});

test('GLM (chat): extras only on Zhipu hosts; GLM-5.3 never sends "disabled"; GLM-5.1 can turn off', async () => {
  const native = await chatBody('glm-5.3', 'https://open.bigmodel.cn/api/coding/paas/v4', { effort: 'low' });
  assert.deepEqual(native.thinking, { type: 'enabled', clear_thinking: false });
  assert.deepEqual([native.reasoning_effort, native.tool_stream, native.stream_options], ['low', true, undefined]);
  const tokenhub = await chatBody('glm-5.3', 'https://tokenhub.tencentmaas.com/v1', { effort: 'low' });
  assert.deepEqual([tokenhub.thinking, tokenhub.tool_stream, tokenhub.stream_options], [{ type: 'enabled' }, undefined, { include_usage: true }]);
  const off = await chatBody('glm-5.1', 'https://api.z.ai/api/paas/v4', { effort: 'off' });
  assert.deepEqual([off.thinking, off.reasoning_effort], [{ type: 'disabled' }, undefined]);
  const capped = await chatBody('glm-5.3', 'https://api.z.ai/api/paas/v4', { effort: 'max', options: { maxOutput: '8192' } });
  assert.deepEqual([capped.max_tokens, capped.max_completion_tokens], [8192, undefined]);
});

test('Qwen (chat): enable_thinking + 3.8 effort + preserve_thinking; coder models get nothing', async () => {
  const on = await chatBody('qwen3.8-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1', { effort: 'medium' });
  assert.deepEqual([on.enable_thinking, on.reasoning_effort, on.preserve_thinking], [true, 'medium', true]);
  const off = await chatBody('qwen3.8-max', 'https://dashscope.aliyuncs.com/compatible-mode/v1', { effort: 'off' });
  assert.deepEqual([off.enable_thinking, off.reasoning_effort, off.preserve_thinking], [false, undefined, undefined]);
  const q4 = await chatBody('qwen4-max', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', { effort: 'xhigh' });
  assert.equal(q4.reasoning_effort, 'xhigh');
  const coder = await chatBody('qwen3-coder-plus', 'https://coding.dashscope.aliyuncs.com/v1', { effort: null });
  assert.deepEqual([coder.enable_thinking, coder.reasoning_effort], [undefined, undefined]);
});

test('MiniMax (chat): adaptive thinking, M3.1-Flash depth and never "disabled", reasoning_split on MiniMax hosts', async () => {
  const flash = await chatBody('MiniMax-M3.1-Flash', 'https://api.minimax.io/v1', { effort: 'xhigh' });
  assert.deepEqual([flash.thinking, flash.reasoning_effort, flash.reasoning_split], [{ type: 'adaptive' }, 'xhigh', true]);
  const m3off = await chatBody('MiniMax-M3', 'https://api.minimaxi.com/v1', { effort: 'off' });
  assert.deepEqual([m3off.thinking, m3off.reasoning_effort], [{ type: 'disabled' }, undefined]);
  const m3on = await chatBody('MiniMax-M3', 'https://api.minimax.cn/v1', { effort: 'high' });
  assert.deepEqual([m3on.thinking, m3on.reasoning_effort], [{ type: 'adaptive' }, undefined]);
});

test('MiMo (chat): on/off switch only; paid web search only when explicitly on', async () => {
  const on = await chatBody('mimo-v2.6-pro', 'https://api.xiaomimimo.com/v1', { effort: 'high' });
  assert.deepEqual([on.thinking, on.reasoning_effort], [{ type: 'enabled' }, undefined]);
  assert.ok(!on.tools.some((t: any) => t.type === 'web_search'), 'search needs the console plugin: opt-in');
  const search = await chatBody('mimo-v2.6-pro', 'https://api.xiaomimimo.com/v1', { effort: 'high', options: { webSearch: 'on' } });
  assert.ok(search.tools.some((t: any) => t.type === 'web_search'));
  const off = await chatBody('mimo-v2.6-flash', 'https://token-plan-cn.xiaomimimo.com/v1', { effort: 'off' });
  assert.deepEqual(off.thinking, { type: 'disabled' });
});

test('Hunyuan (chat): thinking switch + hy3 depth; hy4 off', async () => {
  const hy3 = await chatBody('hy3', 'https://tokenhub.tencentmaas.com/v1', { effort: 'low' });
  assert.deepEqual([hy3.thinking, hy3.reasoning_effort, hy3.stream_options], [{ type: 'enabled' }, 'low', { include_usage: true }]);
  const hy4off = await chatBody('hy4', 'https://tokenhub.tencentmaas.com/v1', { effort: 'off' });
  assert.deepEqual([hy4off.thinking, hy4off.reasoning_effort], [{ type: 'disabled' }, undefined]);
});

test('Doubao (chat): thinking switch + effort; encrypted reasoning echoed to the same family', async () => {
  const on = await chatBody('doubao-seed-2-1-pro-260915', 'https://ark.cn-beijing.volces.com/api/v3', { effort: 'medium' });
  assert.deepEqual([on.thinking, on.reasoning_effort], [{ type: 'enabled' }, 'medium']);
  const off = await chatBody('doubao-seed-2-1-pro-260915', 'https://ark.cn-beijing.volces.com/api/v3', { effort: 'off' });
  assert.deepEqual([off.thinking, off.reasoning_effort], [{ type: 'disabled' }, undefined]);
  const replay = await chatBody('doubao-seed-2-1-pro-260915', 'https://ark.cn-beijing.volces.com/api/v3', { effort: 'high', history: toolTurn('doubao-seed-2-1-pro-260915', 'seed thoughts', { encrypted_content: 'enc-ark:abc' }) });
  const a = replay.messages.find((m: any) => m.role === 'assistant');
  assert.deepEqual([a.reasoning_content, a.encrypted_content], ['seed thoughts', 'enc-ark:abc']);
});

test('Grok (chat): reasoning_effort only, mapped per model, object root schemas, parallel calls', async () => {
  const unionTool: ToolSpec = { name: 'u', description: 'union root', parameters: { anyOf: [{ type: 'object', properties: { a: { type: 'string' } } }, { type: 'null' }] } };
  const b = await chatBody('grok-4.7', 'https://api.x.ai/v1', { effort: 'xhigh', tools: [unionTool] });
  assert.deepEqual([b.reasoning_effort, b.thinking, b.parallel_tool_calls], ['xhigh', undefined, true]);
  assert.equal(b.tools[0].function.parameters.type, 'object');
  assert.equal(b.tools[0].function.parameters.anyOf, undefined);
  const r = mkReq('grok-4.5', 'https://api.x.ai/v1', { effort: 'high' });
  r.model = { ...r.model, efforts: undefined };
  r.effort = 'xhigh';
  const b45 = await buildChatBody(r, q(), 'grok', chatDialect('grok', r.provider));
  assert.equal(b45.reasoning_effort, 'high', 'grok-4.5 tops out at high');
});

test('Mistral (chat): reasoning_effort none for off; foreign tool ids become 9 alphanumerics', async () => {
  const off = await chatBody('mistral-medium-3-5', 'https://api.mistral.ai/v1', { effort: 'off' });
  assert.deepEqual([off.reasoning_effort, off.stream_options], ['none', undefined]);
  const on = await chatBody('mistral-large-4-0', 'https://api.mistral.ai/v1', { effort: 'medium' });
  assert.equal(on.reasoning_effort, 'medium');
  const turn = await chatBody('mistral-medium-3-5', 'https://api.mistral.ai/v1', { effort: 'high', history: toolTurn('gpt-6.2-sol', 'x') });
  const a = turn.messages.find((m: any) => m.role === 'assistant');
  const t = turn.messages.find((m: any) => m.role === 'tool');
  assert.match(a.tool_calls[0].id, /^[a-zA-Z0-9]{9}$/);
  assert.equal(t.tool_call_id, a.tool_calls[0].id);
  assert.equal(mistralToolId('abcDEF123'), 'abcDEF123');
});

test('Responses dialects: MiMo/DeepSeek strip unsupported fields; off levels per vendor', async () => {
  const mimo: any = await buildResponsesBody(mkReq('mimo-v2.6-pro', 'https://api.xiaomimimo.com/v1', { type: 'openai-responses', effort: 'high' }), q());
  for (const f of ['store', 'include', 'prompt_cache_key', 'parallel_tool_calls']) assert.equal(mimo[f], undefined, f);
  assert.deepEqual(mimo.reasoning, { effort: 'high' });
  assert.ok(!mimo.tools.some((t: any) => t.type === 'web_search'), 'MiMo search is Chat-only');
  const mimoOff = await buildResponsesBody(mkReq('mimo-v2.6-pro', 'https://api.xiaomimimo.com/v1', { type: 'openai-responses', effort: 'off' }), q());
  assert.deepEqual(mimoOff.reasoning, { effort: 'none' });
  const ds = await buildResponsesBody(mkReq('deepseek-v4-pro', 'https://api.deepseek.com', { type: 'openai-responses', effort: 'off' }), q());
  assert.deepEqual([ds.reasoning, ds.store, ds.include], [{ effort: 'none' }, undefined, undefined]);
  const ark: any = await buildResponsesBody(mkReq('doubao-seed-2-1-pro-260915', 'https://ark.cn-beijing.volces.com/api/v3', { type: 'openai-responses', effort: 'off' }), q());
  assert.deepEqual(ark.reasoning, { effort: 'minimal' });
  assert.ok(ark.tools.some((t: any) => t.type === 'web_search'), 'Ark mixes web_search with functions');
  const hy = await buildResponsesBody(mkReq('hy3', 'https://tokenhub.tencentmaas.com/v1', { type: 'openai-responses', effort: 'off' }), q());
  assert.deepEqual(hy.reasoning, { effort: 'no_think' });
  // M3.1-Flash publishes no "off" level; even a stray one is not turned into effort "none".
  const m31req = mkReq('MiniMax-M3.1-Flash', 'https://api.minimax.io/v1', { type: 'openai-responses', effort: 'off' });
  m31req.model = { ...m31req.model, efforts: undefined };
  assert.equal((await buildResponsesBody(m31req, q())).reasoning, undefined, 'M3.1-Flash cannot be switched off');
  assert.equal(enrichModel({ id: 'MiniMax-M3.1-Flash' }).efforts?.includes('off'), false);
  const grok = await buildResponsesBody(mkReq('grok-4.7', 'https://api.x.ai/v1', { type: 'openai-responses', effort: 'high' }), q());
  assert.deepEqual([grok.store, grok.include, grok.prompt_cache_key], [false, ['reasoning.encrypted_content'], 'thread-1']);
});

test('Anthropic dialects: thinking shape, effort, cache markers per vendor; foreign thinking is not replayed', async () => {
  const params = async (model: string, url: string, effort: string | null, history?: HistoryMsg[], anyEffort = false) => {
    const r = mkReq(model, url, { type: 'anthropic', effort, history });
    if (anyEffort) r.model = { ...r.model, efforts: undefined };
    return (await buildParams(r, q())).params as any;
  };
  const kimi = await params('kimi-k3.1-pro', 'https://api.moonshot.ai/anthropic', 'high');
  assert.deepEqual([kimi.thinking, kimi.output_config, kimi.metadata, kimi.cache_control], [undefined, { effort: 'high' }, { user_id: 'thread-1' }, { type: 'ephemeral' }]);
  const mimo = await params('mimo-v2.6-pro', 'https://api.xiaomimimo.com/anthropic', 'high');
  assert.deepEqual([mimo.thinking, mimo.output_config, mimo.cache_control, mimo.system[0].cache_control], [{ type: 'enabled' }, undefined, undefined, undefined]);
  const hy = await params('hy3', 'https://tokenhub.tencentmaas.com', 'high');
  assert.equal(hy.thinking.type, 'enabled');
  assert.ok(hy.thinking.budget_tokens > 1000 && hy.thinking.budget_tokens < hy.max_tokens);
  assert.deepEqual(hy.output_config, { effort: 'high' });
  const glm = await params('glm-5.3', 'https://open.bigmodel.cn/api/anthropic', 'max');
  assert.equal(glm.thinking.type, 'enabled');
  assert.equal(glm.output_config, undefined, 'unverified layer: classic thinking only');
  const m3 = await params('MiniMax-M3', 'https://api.minimax.io/anthropic', 'high');
  assert.deepEqual([m3.thinking, m3.output_config], [{ type: 'adaptive' }, undefined]);
  const m31off = await params('MiniMax-M3.1-Flash', 'https://api.minimax.io/anthropic', 'off', undefined, true);
  assert.equal(m31off.thinking, undefined, 'M3.1-Flash rejects disabled');
  // A Claude thinking block (Claude signature) is not sent to another vendor's model.
  const history: HistoryMsg[] = [
    { role: 'user', parts: [{ t: 'text', text: 'go' }] },
    { role: 'assistant', origin: { protocol: 'anthropic', providerId: 'x', model: 'claude-opus-5-5' }, parts: [{ t: 'reasoning', text: 't', data: { type: 'thinking', thinking: 't', signature: 'sig-claude' } }, { t: 'text', text: 'done' }] },
    { role: 'user', parts: [{ t: 'text', text: 'again' }] },
  ];
  const cross = await params('deepseek-flash', 'https://api.deepseek.com/anthropic', 'high', history);
  assert.ok(!JSON.stringify(cross.messages).includes('sig-claude'));
  const same = await params('claude-opus-5-5', 'https://api.anthropic.com', 'high', history);
  assert.ok(JSON.stringify(same.messages).includes('sig-claude'));
});

// ───────────── end to end through the engine and the mock ─────────────

let mock: Mock;
let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-dialects-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  mock = await startMock();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' } });
  registry = new ProviderRegistry(store);
  registry.load();
  registry.setLister((p) => listModels(p, store.settings));
  runtime = new Runtime(store, registry, new UsageLog(store));
  runtime.registerEngine(new NativeEngine(store));
});

after(async () => {
  await runtime.shutdown();
  killAllJobs();
  await store.flush();
  await registry.flush();
  await mock.close();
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

const isAux = (r: Mock['requests'][number]) => JSON.stringify(r.body).includes('You write titles for conversations');

interface Run {
  items: Item[];
  requests: Mock['requests'];
  threadId: string;
}

async function run(type: ProviderType, modelId: string, opts: { effort?: string; text?: string; options?: Record<string, string>; flags?: string; baseSuffix?: string } = {}): Promise<Run> {
  const dir = fs.mkdtempSync(path.join(tmp, 'ws-'));
  const provider = registry.create({ name: `dialect-${modelId}`, type, baseUrl: mock.url + (opts.baseSuffix ?? ''), apiKey: 'test-key', proxy: 'direct', models: [{ id: modelId }], options: opts.options, headers: opts.flags ? { 'x-mock-dialect': opts.flags } : undefined });
  const ws = store.createWorkspace(dir);
  const { thread } = runtime.createSession(ws.id, { model: { providerId: provider.id, modelId }, permissionMode: 'full', effort: opts.effort });
  const from = mock.requests.length;
  await runtime.sendMessage(thread.id, { text: opts.text ?? 'Please run the demo task for this workspace.' });
  await waitIdle(thread.id);
  return { items: await store.getItems(thread.id), requests: mock.requests.slice(from).filter((r) => !isAux(r)), threadId: thread.id };
}

function completed(r: Run): void {
  const end = r.items.find((i) => i.type === 'turn_end');
  assert.equal(end?.type === 'turn_end' && end.status, 'completed', `turn should complete: ${JSON.stringify(end)}`);
  const tools = r.items.filter((i): i is ToolItem => i.type === 'tool');
  assert.ok(tools.every((t) => t.status === 'completed'), JSON.stringify(tools.map((t) => [t.name, t.status, t.error])));
}

const reasoningShown = (r: Run) => r.items.filter((i) => i.type === 'reasoning').map((i) => (i as { text: string }).text).join('');
const texts = (r: Run) => r.items.filter((i) => i.type === 'assistant').map((i) => (i as { text: string }).text).join('\n');
const searchItems = (r: Run) => r.items.filter((i): i is ToolItem => i.type === 'tool' && i.kind === 'web_search');
const stats = (r: Run) => store.threads.get(r.threadId)!.stats;
const chatReqs = (r: Run) => r.requests.filter((x) => x.path.endsWith('/chat/completions'));

test('e2e DeepSeek: strict replay of reasoning_content with tool calls, cache-hit usage', async () => {
  const r = await run('openai-chat', 'deepseek-flash', { effort: 'medium', flags: 'strict-replay,strict-replay-field,usage:deepseek' });
  completed(r);
  const reqs = chatReqs(r);
  assert.deepEqual([reqs[0].body.thinking, reqs[0].body.reasoning_effort], [{ type: 'enabled' }, 'high']);
  const last = reqs[reqs.length - 1].body.messages.filter((m: any) => m.role === 'assistant' && m.tool_calls);
  assert.ok(last.length >= 2 && last.every((m: any) => typeof m.reasoning_content === 'string'));
  assert.match(last[0].reasoning_content, /look at the workspace/);
  assert.ok(stats(r).cachedTokens >= 700);
});

test('e2e Kimi K2.6: preserved thinking, reasoning replay, cache write usage', async () => {
  const r = await run('openai-chat', 'kimi-k2.6', { effort: 'high', options: { dialect: 'kimi' }, flags: 'strict-replay,usage:kimi' });
  completed(r);
  const first = chatReqs(r)[0].body;
  assert.deepEqual(first.thinking, { type: 'enabled', keep: 'all' });
  assert.equal(first.prompt_cache_key, r.threadId);
  assert.ok(chatReqs(r)[1].body.messages.find((m: any) => m.role === 'assistant').reasoning_content);
});

test('e2e GLM: native extras, arguments in one chunk, cumulative chunk usage, reasoning replay', async () => {
  const r = await run('openai-chat', 'glm-5.3', { effort: 'high', options: { dialect: 'glm' }, flags: 'usage:glm-chunk,args-whole,strict-replay' });
  completed(r);
  const reqs = chatReqs(r);
  const first = reqs[0].body;
  assert.deepEqual(first.thinking, { type: 'enabled', clear_thinking: false });
  assert.deepEqual([first.reasoning_effort, first.tool_stream, first.stream_options], ['high', true, undefined]);
  assert.ok(reqs[1].body.messages.find((m: any) => m.role === 'assistant').reasoning_content.length > 0);
  const s = stats(r);
  // Cumulative per-chunk usage counts once per request, not once per chunk.
  assert.equal(s.inputTokens, 900 * reqs.length);
  assert.ok(s.cachedTokens >= 640);
});

test('e2e GLM retry: a rejected tool_stream / clear_thinking is dropped without losing thinking', async () => {
  const from = mock.requests.length;
  const r = await run('openai-chat', 'glm-5.3', { effort: 'low', options: { dialect: 'glm' }, flags: 'reject:tool_stream,reject:thinking.clear_thinking', text: '[plain] hello' });
  completed(r);
  // The title call shares the endpoint's learned quirks, so count every request of this run.
  const all = mock.requests.slice(from).filter((x) => x.path.endsWith('/chat/completions') && x.body.model === 'glm-5.3');
  assert.ok(all.some((x) => x.body.tool_stream === true), 'tool_stream was tried first');
  assert.ok(all.some((x) => x.body.thinking?.clear_thinking === false), 'clear_thinking was tried first');
  const last = chatReqs(r)[chatReqs(r).length - 1].body;
  assert.deepEqual([last.thinking, last.tool_stream], [{ type: 'enabled' }, undefined]);
  assert.ok(texts(r).includes('Echo: hello'));
});

test('e2e MiMo: strict reasoning replay and opt-in web search reported as a server tool', async () => {
  const r = await run('openai-chat', 'mimo-v2.6-pro', { effort: 'high', options: { dialect: 'mimo', webSearch: 'on' }, flags: 'strict-replay,strict-replay-field,search-annotations' });
  completed(r);
  const first = chatReqs(r)[0].body;
  assert.deepEqual(first.thinking, { type: 'enabled' });
  assert.ok(first.tools.some((t: any) => t.type === 'web_search'));
  const search = searchItems(r);
  assert.ok(search.length >= 1 && search.every((s) => s.status === 'completed' && !s.error));
  assert.match(search[0].title ?? '', /example\.com/);
});

test('e2e MiMo Responses: only documented fields, plaintext reasoning replayed before the call', async () => {
  const r = await run('openai-responses', 'mimo-v2.6-flash', { effort: 'high', options: { dialect: 'mimo' }, flags: 'plain-reasoning,strict-replay' });
  completed(r);
  const reqs = r.requests.filter((x) => x.path.endsWith('/responses'));
  for (const f of ['store', 'include', 'prompt_cache_key', 'parallel_tool_calls']) assert.equal(reqs[0].body[f], undefined, f);
  const rs = reqs[1].body.input.find((i: any) => i.type === 'reasoning');
  assert.deepEqual(Object.keys(rs).sort(), ['content', 'type']);
  assert.equal(rs.content[0].type, 'reasoning_text');
  assert.ok(reasoningShown(r).length > 0);
});

test('e2e MiniMax Anthropic: adaptive thinking + effort, server web search, thinking and search blocks replayed', async () => {
  const r = await run('anthropic', 'MiniMax-M3.1-Flash', { effort: 'xhigh', options: { dialect: 'minimax' }, flags: 'web-search,strict-replay' });
  completed(r);
  const reqs = r.requests.filter((x) => x.path.endsWith('/v1/messages'));
  const first = reqs[0].body;
  assert.deepEqual([first.thinking, first.output_config], [{ type: 'adaptive' }, { effort: 'xhigh' }]);
  assert.ok(first.tools.some((t: any) => t.type === 'web_search_20250305'));
  assert.ok(searchItems(r).length >= 1);
  const assistant = reqs[1].body.messages.find((m: any) => m.role === 'assistant');
  const types = assistant.content.map((b: any) => b.type);
  for (const t of ['thinking', 'server_tool_use', 'web_search_tool_result', 'tool_use']) assert.ok(types.includes(t), t);
});

test('e2e MiniMax chat: <think> tags in content become reasoning and are replayed as reasoning_content', async () => {
  const r = await run('openai-chat', 'MiniMax-M3', { effort: 'high', options: { dialect: 'minimax' }, flags: 'think-tags' });
  completed(r);
  assert.ok(reasoningShown(r).includes('look at the workspace'));
  assert.ok(!texts(r).includes('<think>') && !texts(r).includes('</think>'));
  const reqs = chatReqs(r);
  assert.equal(reqs[0].body.reasoning_split, true);
  assert.match(reqs[1].body.messages.find((m: any) => m.role === 'assistant').reasoning_content, /look at the workspace/);
});

test('e2e Hunyuan: thinking + low effort, reasoning replay with tool calls', async () => {
  const r = await run('openai-chat', 'hy3', { effort: 'low', options: { dialect: 'hunyuan' }, flags: 'strict-replay' });
  completed(r);
  const reqs = chatReqs(r);
  assert.deepEqual([reqs[0].body.thinking, reqs[0].body.reasoning_effort], [{ type: 'enabled' }, 'low']);
  assert.ok(reqs[1].body.messages.find((m: any) => m.role === 'assistant').reasoning_content);
});

test('e2e Qwen: enable_thinking + effort + preserve_thinking, explicit-cache usage', async () => {
  const r = await run('openai-chat', 'qwen3.8-max', { effort: 'low', options: { dialect: 'qwen' }, flags: 'usage:qwen,strict-replay' });
  completed(r);
  const first = chatReqs(r)[0].body;
  assert.deepEqual([first.enable_thinking, first.reasoning_effort, first.preserve_thinking], [true, 'low', true]);
  assert.ok(stats(r).cachedTokens >= 500);
});

test('e2e Qwen Responses: plaintext reasoning items replayed as returned, hosted search', async () => {
  const r = await run('openai-responses', 'qwen3.8-max', { effort: 'medium', options: { dialect: 'qwen' }, flags: 'plain-reasoning,web-search,strict-replay' });
  completed(r);
  const reqs = r.requests.filter((x) => x.path.endsWith('/responses'));
  assert.ok(reqs[0].body.tools.some((t: any) => t.type === 'web_search'));
  const rs = reqs[1].body.input.find((i: any) => i.type === 'reasoning');
  assert.deepEqual(rs.summary, []);
  assert.equal(rs.content[0].type, 'reasoning_text');
  assert.ok(searchItems(r).length >= 1);
});

test('e2e Doubao: encrypted reasoning from Chat Completions goes back verbatim', async () => {
  const r = await run('openai-chat', 'doubao-seed-2-1-pro-260915', { effort: 'medium', options: { dialect: 'doubao' }, flags: 'encrypted' });
  completed(r);
  const reqs = chatReqs(r);
  assert.deepEqual([reqs[0].body.thinking, reqs[0].body.reasoning_effort], [{ type: 'enabled' }, 'medium']);
  const a = reqs[1].body.messages.find((m: any) => m.role === 'assistant');
  assert.match(a.encrypted_content, /^enc-ark:/);
  assert.ok(a.reasoning_content);
});

test('e2e Grok Responses: encrypted reasoning, xhigh, hosted web search', async () => {
  const r = await run('openai-responses', 'grok-4.7', { effort: 'xhigh', options: { dialect: 'grok' }, flags: 'web-search' });
  completed(r);
  const reqs = r.requests.filter((x) => x.path.endsWith('/responses'));
  const first = reqs[0].body;
  assert.deepEqual([first.reasoning.effort, first.store, first.include], ['xhigh', false, ['reasoning.encrypted_content']]);
  assert.ok(first.tools.some((t: any) => t.type === 'web_search'));
  assert.ok(searchItems(r).length >= 1);
  assert.ok(reqs[1].body.input.some((i: any) => i.type === 'reasoning' && i.encrypted_content));
});

test('e2e StepFun: reasoning from delta.reasoning, effort, nothing replayed', async () => {
  const r = await run('openai-chat', 'step-3.7-flash', { effort: 'low', flags: 'reasoning-field' });
  completed(r);
  const reqs = chatReqs(r);
  assert.deepEqual([reqs[0].body.reasoning_effort, reqs[0].body.thinking], ['low', undefined]);
  assert.ok(reasoningShown(r).length > 0);
  assert.equal(reqs[1].body.messages.find((m: any) => m.role === 'assistant').reasoning_content, undefined);
});

test('e2e Mistral: thinking chunks in content parsed and replayed as chunks', async () => {
  const r = await run('openai-chat', 'mistral-medium-3-5', { effort: 'high', options: { dialect: 'mistral' }, flags: 'mistral' });
  completed(r);
  assert.ok(reasoningShown(r).includes('look at the workspace'));
  const reqs = chatReqs(r);
  assert.deepEqual([reqs[0].body.reasoning_effort, reqs[0].body.stream_options], ['high', undefined]);
  const a = reqs[1].body.messages.find((m: any) => m.role === 'assistant');
  assert.equal(a.content[0].type, 'thinking');
  assert.match(a.tool_calls[0].id, /^[a-zA-Z0-9]{9}$/);
});

test('e2e OpenRouter: reasoning object request, reasoning_details response', async () => {
  const r = await run('openai-chat', 'z-ai/glm-5.3', { effort: 'high', options: { dialect: 'openrouter' }, flags: 'reasoning-details' });
  completed(r);
  const first = chatReqs(r)[0].body;
  assert.deepEqual([first.reasoning, first.thinking, first.tool_stream], [{ effort: 'high' }, undefined, undefined]);
  assert.ok(reasoningShown(r).includes('look at the workspace'));
});

test('e2e Kimi Anthropic: no thinking field, effort via output_config, user_id for cache routing, thinking replayed', async () => {
  const r = await run('anthropic', 'kimi-k3.1-pro', { effort: 'max', options: { dialect: 'kimi' }, flags: 'always-think,strict-replay' });
  completed(r);
  const reqs = r.requests.filter((x) => x.path.endsWith('/v1/messages'));
  assert.deepEqual([reqs[0].body.thinking, reqs[0].body.output_config, reqs[0].body.metadata], [undefined, { effort: 'max' }, { user_id: r.threadId }]);
  assert.ok(reqs[1].body.messages.find((m: any) => m.role === 'assistant').content.some((b: any) => b.type === 'thinking'));
});
