import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ModelFamily, ModelInfo } from '../shared/types.ts';
import { bareModelId, detectFamily, enrichModel, estimateCost, isChatModel, prettyModelName, profileFor, withEffort } from '../server/providers/models.ts';

// ───────────── detectFamily / profileFor ─────────────

test('detectFamily: recognises each vendor family from typical ids', () => {
  const cases: [string, ModelFamily][] = [
    ['claude-opus-5-5', 'claude'],
    ['claude-3-5-sonnet-20241022', 'claude'],
    ['anthropic/claude-sonnet-5', 'claude'],
    ['gpt-6.2-sol', 'gpt'],
    ['gpt-oss-120b', 'gpt'],
    ['openai/gpt-6', 'gpt'],
    ['o3-mini', 'gpt'],
    ['o1', 'gpt'],
    ['o4-mini', 'gpt'],
    ['codex-mini-latest', 'gpt'],
    ['text-davinci-003', 'gpt'],
    ['gemini-4-neon', 'gemini'],
    ['gemma-3-27b', 'gemini'],
    ['kimi-k3.1-pro', 'kimi'],
    ['moonshot-v1-128k', 'kimi'],
    ['deepseek-v4-pro', 'deepseek'],
    ['qwen3-coder', 'qwen'],
    ['qwq-32b', 'qwen'],
    ['glm-5', 'glm'],
    ['chatglm3', 'glm'],
    ['grok-4', 'grok'],
    ['MiniMax-M2', 'minimax'],
    ['codestral-latest', 'mistral'],
    ['devstral-small', 'mistral'],
    ['meta-llama/Llama-3.3-70B', 'llama'],
    ['phi-4', 'other'],
    ['my-local-model', 'other'],
    ['', 'other'],
  ];
  for (const [id, family] of cases) assert.equal(detectFamily(id), family, id);
});

test('detectFamily: "o" followed by a digit inside another word is not a GPT model', () => {
  for (const id of ['bio4-model', 'foo3bar', 'mo1']) assert.equal(detectFamily(id), 'other', id);
});

test("profileFor: each family gets its own vendor's tool vocabulary, everything else is generic", () => {
  const own: [ModelFamily, string][] = [
    ['gpt', 'codex'],
    ['claude', 'claude'],
    ['gemini', 'gemini'],
    ['kimi', 'kimi-code'],
    ['deepseek', 'deepseek'],
    ['qwen', 'qwen'],
    ['glm', 'glm'],
    ['grok', 'grok'],
    ['mimo', 'mimo'],
    ['minimax', 'minimax'],
    ['hunyuan', 'hunyuan'],
    // Volcengine's coding plan targets Claude Code, so Doubao gets that vocabulary.
    ['doubao', 'claude'],
  ];
  for (const [family, profile] of own) assert.equal(profileFor(family), profile, family);
  for (const f of ['mistral', 'llama', 'stepfun', 'ernie', 'spark', 'other'] as ModelFamily[]) assert.equal(profileFor(f), 'generic', f);
});

// ───────────── bareModelId / prettyModelName ─────────────

test('bareModelId strips provider prefixes and Claude Code context suffixes', () => {
  assert.equal(bareModelId('claude-opus-5-5[1M]'), 'claude-opus-5-5');
  assert.equal(bareModelId('claude-opus-5-5[1m]'), 'claude-opus-5-5');
  assert.equal(bareModelId('openrouter/anthropic/claude-sonnet-5'), 'claude-sonnet-5');
  assert.equal(bareModelId('  gpt-6  '), 'gpt-6');
  assert.equal(bareModelId('plain'), 'plain');
});

test('prettyModelName: GPT, Claude and generic names', () => {
  assert.equal(prettyModelName('gpt-6.2-sol'), 'GPT-6.2-Sol');
  assert.equal(prettyModelName('gpt-4o'), 'GPT-4o');
  assert.equal(prettyModelName('claude-opus-5-5'), 'Claude Opus 5.5');
  assert.equal(prettyModelName('claude-sonnet-4-20250514'), 'Claude Sonnet 4');
  assert.equal(prettyModelName('claude-3-5-sonnet-20241022'), 'Claude Sonnet 3.5');
  assert.equal(prettyModelName('claude-opus-5[1m]'), 'Claude Opus 5');
  assert.equal(prettyModelName('openrouter/anthropic/claude-haiku-5-5'), 'Claude Haiku 5.5');
  assert.equal(prettyModelName('kimi-k3.1-pro'), 'Kimi K3.1 Pro');
  assert.equal(prettyModelName('deepseek-v4-pro'), 'DeepSeek V4 Pro');
  assert.equal(prettyModelName('glm-5'), 'GLM 5');
  assert.equal(prettyModelName('qwen3-coder'), 'Qwen3 Coder');
  assert.equal(prettyModelName('gemini-3.1-pro-preview'), 'Gemini 3.1 Pro Preview');
  assert.equal(prettyModelName('my_local_model'), 'My Local Model');
});

// ───────────── enrichModel ─────────────

test('enrichModel: known models get their documented window, efforts, price and name', () => {
  const sol = enrichModel({ id: 'gpt-6.2-sol' });
  assert.equal(sol.family, 'gpt');
  assert.equal(sol.profile, 'codex');
  assert.equal(sol.contextWindow, 1_050_000);
  assert.deepEqual(sol.efforts, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(sol.defaultEffort, 'medium');
  assert.equal(sol.fast, true);
  assert.equal(sol.vision, true);
  assert.equal(sol.name, 'GPT-6.2-Sol');

  const terra = enrichModel({ id: 'gpt-6.1-terra' });
  assert.deepEqual(terra.efforts, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  assert.equal(terra.fast, undefined);

  const opus = enrichModel({ id: 'claude-opus-5-5' });
  assert.equal(opus.name, 'Claude Opus 5.5');
  assert.equal(opus.contextWindow, 1_000_000);
  assert.equal(opus.maxOutput, 128_000);
  assert.equal(opus.defaultEffort, 'medium');
  assert.deepEqual(opus.price, { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 });
  assert.equal(opus.profile, 'claude');

  const o46 = enrichModel({ id: 'claude-opus-4-6' });
  assert.deepEqual(o46.efforts, ['low', 'medium', 'high', 'max']);
  assert.equal(o46.defaultEffort, 'high');

  const kimi = enrichModel({ id: 'kimi-k3.1-pro' });
  assert.equal(kimi.contextWindow, 1_048_576);
  assert.deepEqual(kimi.efforts, ['low', 'high', 'max']);
  assert.equal(kimi.profile, 'kimi-code');

  const k2 = enrichModel({ id: 'kimi-k2-thinking' });
  assert.equal(k2.contextWindow, 262_144);
  assert.deepEqual(k2.efforts, ['off', 'high']);

  const gem = enrichModel({ id: 'gemini-3.5-flash-lite' });
  assert.equal(gem.defaultEffort, 'minimal');
  assert.equal(gem.profile, 'gemini');
});

test('enrichModel: later, more specific KNOWN entries override the generic ones', () => {
  const f52 = enrichModel({ id: 'claude-fable-5-2' });
  assert.equal(f52.name, 'Claude Fable 5.2');
  assert.deepEqual(f52.price, { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 });
  assert.equal(f52.contextWindow, 1_000_000);
  const f5 = enrichModel({ id: 'claude-fable-5' });
  assert.equal(f5.price?.input, 10);
  assert.equal(f5.defaultEffort, 'high');
});

test('enrichModel: provider prefixes and the [1m] suffix are ignored when matching', () => {
  const m = enrichModel({ id: 'openrouter/anthropic/claude-opus-5-5' });
  assert.equal(m.name, 'Claude Opus 5.5');
  assert.equal(m.contextWindow, 1_000_000);
  assert.equal(m.id, 'openrouter/anthropic/claude-opus-5-5', 'the id itself is kept');
  const tagged = enrichModel({ id: 'claude-opus-5-5[1M]' });
  assert.equal(tagged.name, 'Claude Opus 5.5');
});

test('enrichModel: the [1m] suffix lifts the window of models whose family default is smaller', () => {
  assert.equal(enrichModel({ id: 'claude-weird-1' }).contextWindow, 200_000);
  assert.equal(enrichModel({ id: 'claude-weird-1[1m]' }).contextWindow, 1_000_000);
  assert.equal(enrichModel({ id: 'claude-weird-1[1M]' }).contextWindow, 1_000_000);
  // An explicit larger window is never reduced.
  assert.equal(enrichModel({ id: 'claude-weird-1[1m]', contextWindow: 2_000_000 }).contextWindow, 2_000_000);
  // The suffix only counts at the very end.
  assert.equal(enrichModel({ id: 'claude-weird-1[1m]-x' }).contextWindow, 200_000);
});

test('enrichModel: explicit fields always win over knowledge-base facts', () => {
  const m = enrichModel({ id: 'gpt-6.2-sol', name: 'Mine', contextWindow: 5000, maxOutput: 100, efforts: ['low', 'high'], defaultEffort: 'high', vision: false, fast: false, price: { input: 1, output: 2 }, family: 'other', profile: 'generic' });
  assert.equal(m.name, 'Mine');
  assert.equal(m.contextWindow, 5000);
  assert.equal(m.maxOutput, 100);
  assert.deepEqual(m.efforts, ['low', 'high']);
  assert.equal(m.defaultEffort, 'high');
  assert.equal(m.vision, false);
  assert.equal(m.fast, false);
  assert.deepEqual(m.price, { input: 1, output: 2 });
  assert.equal(m.family, 'other');
  assert.equal(m.profile, 'generic');
});

test('enrichModel: undefined and null fields do not erase known values', () => {
  const m = enrichModel({ id: 'gpt-6.2-sol', contextWindow: undefined, efforts: null as never, name: undefined });
  assert.equal(m.contextWindow, 1_050_000);
  assert.equal(m.efforts?.length, 5);
  assert.equal(m.name, 'GPT-6.2-Sol');
});

test('enrichModel: a level given for a model with no list beside it joins the levels we know', () => {
  // A profile from another tool runs this model at `ultra`; our own table stops at `xhigh`.
  const ours = enrichModel({ id: 'gpt-5.6-sol' }).efforts!;
  assert.ok(ours.length > 0 && !ours.includes('ultra'), 'the case this is about');
  const m = enrichModel({ id: 'gpt-5.6-sol', defaultEffort: 'ultra' });
  assert.equal(m.defaultEffort, 'ultra');
  assert.deepEqual(m.efforts, [...ours, 'ultra']);
  // Put where it belongs, not at the end.
  assert.equal(enrichModel({ id: 'gpt-5.6-sol', defaultEffort: 'none' }).efforts![0], 'none');
  assert.deepEqual(withEffort(['low', 'high', 'max'], 'medium'), ['low', 'medium', 'high', 'max']);
  assert.deepEqual(withEffort(['low', 'high'], 'high'), ['low', 'high']);
  // Enriching what was stored gives the same again.
  assert.deepEqual(enrichModel(m).efforts, m.efforts);
  // A word that is no level at all is still replaced; so is a level when a list came with it.
  assert.equal(enrichModel({ id: 'gpt-5.6-sol', defaultEffort: 'bogus' }).defaultEffort, 'high');
  assert.deepEqual(enrichModel({ id: 'gpt-5.6-sol', efforts: ['low', 'high'], defaultEffort: 'ultra' }).efforts, ['low', 'high']);
});

test('enrichModel: an invalid default effort is repaired against the effort list', () => {
  assert.equal(enrichModel({ id: 'x-model', efforts: ['low', 'medium', 'high'], defaultEffort: 'bogus' }).defaultEffort, 'high');
  assert.equal(enrichModel({ id: 'x-model', efforts: ['low', 'medium'], defaultEffort: 'bogus' }).defaultEffort, 'medium');
  assert.equal(enrichModel({ id: 'x-model', efforts: ['a', 'b', 'c', 'd'] }).defaultEffort, 'c');
  assert.equal(enrichModel({ id: 'gpt-6.2-sol', efforts: ['low'] }).defaultEffort, 'low');
});

test('enrichModel: unknown models fall back to family defaults', () => {
  const g = enrichModel({ id: 'gpt-9-unknown' });
  assert.equal(g.contextWindow, 272_000);
  assert.deepEqual(g.efforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(g.defaultEffort, 'medium');
  const o = enrichModel({ id: 'my-local-model' });
  assert.equal(o.family, 'other');
  assert.equal(o.profile, 'generic');
  assert.equal(o.contextWindow, 128_000);
  assert.deepEqual(o.efforts, []);
  assert.equal(o.name, 'My Local Model');
  assert.equal(o.vision, undefined);
});

test('enrichModel: a model that supports no reasoning levels has no default effort either', () => {
  // Haiku 4.5 lists `efforts: []`; the Claude family default effort must not leak through.
  const h = enrichModel({ id: 'claude-haiku-4-5-20251001' });
  assert.deepEqual(h.efforts, []);
  assert.equal(h.defaultEffort, undefined);
  const explicit = enrichModel({ id: 'claude-sonnet-5', efforts: [] });
  assert.equal(explicit.defaultEffort, undefined);
  // An effort list that is unknown (not provided at all) still lets the family default through.
  assert.equal(enrichModel({ id: 'claude-weird-1' }).defaultEffort, 'high');
});

test('enrichModel is idempotent', () => {
  for (const id of ['gpt-6.2-sol', 'claude-opus-5-5[1M]', 'kimi-k3', 'unknown-thing', 'claude-haiku-4-5']) {
    const once = enrichModel({ id });
    assert.deepEqual(enrichModel(once), once, id);
  }
});

// ───────────── isChatModel ─────────────

test('isChatModel: filters embeddings, audio, image, video and similar', () => {
  for (const id of ['text-embedding-3-large', 'whisper-1', 'gpt-4o-mini-tts', 'gpt-4o-realtime-preview', 'gpt-4o-transcribe', 'dall-e-3', 'gpt-image-1', 'imagen-4.0', 'veo-3', 'sora-2', 'omni-moderation-latest', 'rerank-v3', 'llama-guard-4', 'gemini-live-2.5', 'gpt-4o-audio-preview', 'gpt-4o-search-preview', 'lyria-2', 'gemini-2.5-computer-use', 'gemini-2.5-flash-nano-banana']) {
    assert.equal(isChatModel(id), false, id);
  }
  for (const id of ['gpt-6.2-sol', 'claude-opus-5-5', 'gemini-3.8-flash', 'kimi-k3.1-pro', 'deepseek-v4-pro', 'qwen3-coder', 'MiniMax-M2']) {
    assert.equal(isChatModel(id), true, id);
  }
});

// ───────────── estimateCost ─────────────

const priced: ModelInfo = { id: 'p', price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } };

test('estimateCost: prices fresh input, output and cache reads/writes per million tokens', () => {
  assert.equal(estimateCost(priced, { input: 1_000_000, output: 0 }), 2);
  assert.equal(estimateCost(priced, { input: 0, output: 1_000_000 }), 10);
  // input includes the cached tokens: 500k fresh + 400k read + 100k written
  const c = estimateCost(priced, { input: 1_000_000, output: 100_000, cacheRead: 400_000, cacheWrite: 100_000 });
  assert.ok(Math.abs(c - (500_000 * 2 + 100_000 * 10 + 400_000 * 0.1 + 100_000 * 2.5) / 1e6) < 1e-9);
});

test('estimateCost: missing cache prices derive from the input price; no price means zero', () => {
  const m: ModelInfo = { id: 'q', price: { input: 10, output: 20 } };
  // read at 10 % of input, write at 125 %
  assert.ok(Math.abs(estimateCost(m, { input: 2_000_000, output: 0, cacheRead: 1_000_000, cacheWrite: 1_000_000 }) - (0 + 1_000_000 * 1 + 1_000_000 * 12.5) / 1e6) < 1e-9);
  assert.equal(estimateCost({ id: 'z' }, { input: 1e6, output: 1e6 }), 0);
  assert.equal(estimateCost(undefined, { input: 1e6, output: 1e6 }), 0);
});

test('estimateCost: cache tokens larger than the input never produce negative fresh input', () => {
  const c = estimateCost(priced, { input: 100, output: 0, cacheRead: 1_000_000 });
  assert.ok(c >= 0);
  assert.ok(Math.abs(c - (1_000_000 * 0.1) / 1e6) < 1e-9);
});
