// The vendored CC Switch catalogue and its conversion into our ProviderPreset shape.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ProviderPreset } from '../shared/types.ts';
import { cleanLink, convertCatalog, normEndpoint } from '../server/providers/ccswitch/adapter.ts';
import { catalogModelFacts } from '../server/providers/ccswitch/modelTable.ts';
import { enrichModel } from '../server/providers/models.ts';
import { CATALOG_STATS, PRESETS } from '../server/providers/presets.ts';

const VENDORED = [
  'claudeProviderPresets',
  'codexProviderPresets',
  'geminiProviderPresets',
  'opencodeProviderPresets',
  'kimiProviderPresets',
  'dshProviderPresets',
  'universalProviderPresets',
  'codingPlanProviders',
  'presetFamilies',
  'presetModelMetadata',
  'presetSearchAliases',
  'codexTemplates',
  'piProviderPresets',
  'piModelCatalog',
  'piThinkingProfiles',
  'mcodeProviderPresets',
  'types',
  'modelMetadata',
  'providerConfigUtils',
];

const ccs = () => PRESETS.filter((p) => p.origin === 'cc-switch');
const byId = (id: string) => PRESETS.find((p) => p.id === id);
const fillTemplates = (u: string) => u.replace(/\$\{[^}]*\}/g, 'x');

test('every vendored file loads under plain node and exports its data', async () => {
  for (const f of VENDORED) {
    const mod = await import(`../server/providers/ccswitch/${f}.ts`);
    assert.ok(Object.keys(mod).length > 0 || f === 'types', `${f} exports something`);
  }
  const claude = await import('../server/providers/ccswitch/claudeProviderPresets.ts');
  const codex = await import('../server/providers/ccswitch/codexProviderPresets.ts');
  const opencode = await import('../server/providers/ccswitch/opencodeProviderPresets.ts');
  assert.ok(claude.providerPresets.length > 50);
  assert.ok(codex.codexProviderPresets.length > 50);
  assert.ok(opencode.opencodeProviderPresets.length > 50);
});

test('converted presets: unique ids, valid URLs, known protocols, compact JSON', () => {
  const ids = new Set<string>();
  for (const p of PRESETS) {
    assert.ok(!ids.has(p.id), `duplicate id ${p.id}`);
    ids.add(p.id);
  }
  const list = ccs();
  assert.ok(list.length > 150, `expected a large catalogue, got ${list.length}`);
  for (const p of list) {
    assert.match(p.id, /^ccs-(claude|codex|gemini|opencode|kimi|dsh|universal)-[a-z0-9-]+$/);
    assert.ok(['anthropic', 'openai-chat', 'openai-responses', 'gemini'].includes(p.type), `${p.id}: ${p.type}`);
    assert.ok(p.baseUrl, `${p.id} has a base URL`);
    if (p.baseUrl !== '${BASE_URL}') assert.match(new URL(fillTemplates(p.baseUrl!)).protocol, /^https?:$/);
    for (const u of [p.website, p.keyUrl, p.modelsUrl, ...(p.endpointCandidates ?? [])]) if (u) assert.doesNotThrow(() => new URL(fillTemplates(u)), `${p.id}: ${u}`);
    assert.ok(p.vendor && p.vendorName && p.protocolLabel && p.editionLabel, `${p.id} has grouping fields`);
    assert.ok(['cn', 'cloud', 'aggregator', 'third_party', 'local'].includes(p.category), `${p.id}: ${p.category}`);
    // Empty fields are omitted.
    for (const [k, v] of Object.entries(p)) assert.ok(v !== undefined && v !== '' && !(Array.isArray(v) && !v.length), `${p.id}.${k} is empty`);
    for (const m of p.models ?? []) assert.ok(m.id && !/\[1m\]$/i.test(m.id), `${p.id}: model id ${m.id}`);
  }
  assert.ok(JSON.stringify(PRESETS).length < 700_000, 'preset list stays reasonably small');
  // The blank custom templates still come last.
  assert.deepEqual(PRESETS.slice(-4).map((p) => p.id), ['custom-responses', 'custom-chat', 'custom-anthropic', 'custom-gemini']);
});

test('hand-written presets win on the same protocol + endpoint and keep their ids', () => {
  const own = PRESETS.filter((p) => !p.origin && p.baseUrl);
  for (const o of own) {
    const clash = ccs().find((p) => p.type === o.type && normEndpoint(p.baseUrl!) === normEndpoint(o.baseUrl!));
    assert.equal(clash, undefined, `${o.id} is shadowed by ${clash?.id}`);
  }
  const moonshot = byId('moonshot')!;
  assert.equal(moonshot.baseUrl, 'https://api.moonshot.cn/v1');
  assert.equal(moonshot.name, 'Kimi (Moonshot)');
  assert.equal(moonshot.vendor, 'kimi', 'joins the Kimi vendor group');
  assert.equal(byId('deepseek')!.vendor, 'deepseek');
  assert.equal(byId('zhipu')!.vendor, 'zhipu');
  for (const id of ['codex', 'claude-code', 'gemini-cli', 'kimi-cli', 'opencode', 'qwen-code', 'ollama', 'lmstudio', 'custom-chat']) assert.ok(byId(id), id);
});

test('plan-specific catalogues sharing a URL stay distinct; missing app labels do not create copies', () => {
  const lite = byId('ccs-codex-tencent-token-plan-enterprise-lite-intl')!;
  const same = ccs().filter((p) => p.type === lite.type && normEndpoint(p.baseUrl!) === normEndpoint(lite.baseUrl!));
  assert.deepEqual(same.map((p) => p.plan).sort(), ['enterpriseLite', 'enterprisePro', 'tokenPlan']);
  assert.equal(new Set(same.map((p) => p.editionLabel)).size, 3);
  assert.ok(lite.models!.length < same.find((p) => p.plan === 'enterprisePro')!.models!.length);
  const go = byId('ccs-codex-opencode-go')!;
  assert.equal(ccs().filter((p) => p.type === go.type && normEndpoint(p.baseUrl!) === normEndpoint(go.baseUrl!)).length, 1);
  const kimi = byId('ccs-claude-kimi-for-coding-global')!;
  assert.equal(kimi.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '262144');
  assert.equal(kimi.env?.ANTHROPIC_AUTH_TOKEN, undefined);
});

test('spot checks: Kimi, DeepSeek, Zhipu', () => {
  const kimi = byId('ccs-claude-kimi')!;
  assert.equal(kimi.type, 'anthropic');
  assert.equal(kimi.baseUrl, 'https://api.moonshot.cn/anthropic');
  assert.equal(kimi.options?.anthropicAuth, 'bearer', 'ANTHROPIC_AUTH_TOKEN → bearer');
  assert.equal(kimi.defaultModel, 'kimi-k3.1-pro');
  assert.equal(kimi.env?.ANTHROPIC_DEFAULT_OPUS_MODEL, 'kimi-k3.1-pro', 'Claude Code aliases are kept');
  assert.equal(kimi.website, 'https://platform.kimi.com', 'tracking parameters stripped');
  assert.deepEqual([kimi.vendor, kimi.plan, kimi.region, kimi.family], ['kimi', 'payg', 'cn', 'kimi']);
  const kimiEditions = PRESETS.filter((p) => p.vendor === 'kimi');
  assert.ok(new Set(kimiEditions.map((p) => p.type)).size >= 3, 'Kimi offers several protocols');
  assert.ok(new Set(kimiEditions.map((p) => p.editionLabel)).size === kimiEditions.length, 'edition labels are distinct');

  const ds = PRESETS.filter((p) => p.vendor === 'deepseek');
  assert.ok(ds.some((p) => p.id === 'deepseek') && ds.some((p) => p.id === 'deepseek-anthropic'));
  assert.ok(ds.some((p) => p.origin === 'cc-switch'), 'CC Switch adds a DeepSeek edition');

  const zhipu = byId('ccs-opencode-zhipu-glm')!;
  assert.equal(zhipu.type, 'openai-chat');
  assert.equal(zhipu.baseUrl, 'https://open.bigmodel.cn/api/coding/paas/v4');
  assert.ok(zhipu.aliases?.includes('智谱'));
  assert.ok(zhipu.models?.some((m) => m.id === 'glm-5.3' && m.contextWindow && m.maxOutput), 'opencode limits are carried');
});

test('spot checks: Codex relays with wire_api, opencode limits, templates, endpoint candidates', () => {
  const codex = ccs().filter((p) => p.originApps?.[0] === 'codex');
  assert.ok(codex.some((p) => p.type === 'openai-responses'));
  assert.ok(codex.some((p) => p.type === 'openai-chat'), 'Chat upstreams (apiFormat openai_chat) map to openai-chat');
  const packy = byId('ccs-codex-packycode')!;
  assert.equal(packy.type, 'openai-responses');
  assert.ok(packy.defaultModel);
  assert.ok(packy.models?.find((m) => m.id === packy.defaultModel)?.defaultEffort, 'model_reasoning_effort becomes the default effort');

  const withLimits = ccs().filter((p) => p.originApps?.includes('opencode') && p.models?.some((m) => m.contextWindow && m.maxOutput && m.name));
  assert.ok(withLimits.length > 20, 'opencode limit.context / limit.output / names are kept');

  const cf = byId('ccs-claude-cloudflare-ai-gateway')!;
  assert.equal(cf.baseUrl, 'https://gateway.ai.cloudflare.com/v1/${ACCOUNT_ID}/${GATEWAY_ID}/anthropic');
  assert.deepEqual(Object.keys(cf.templateValues ?? {}).sort(), ['ACCOUNT_ID', 'GATEWAY_ID']);
  assert.equal(cf.templateValues!.GATEWAY_ID.defaultValue, 'default');
  assert.equal(cf.category, 'cloud');
  const azure = byId('ccs-codex-azure-openai')!;
  assert.ok(azure.baseUrl!.includes('${AZURE_RESOURCE_NAME}'), 'literal YOUR_RESOURCE_NAME becomes a template value');
  assert.ok(azure.templateValues?.AZURE_RESOURCE_NAME);

  const packyGemini = byId('ccs-gemini-packycode')!;
  assert.equal(packyGemini.type, 'gemini');
  assert.ok((packyGemini.endpointCandidates?.length ?? 0) >= 3, 'mirrors are kept');
  assert.equal(byId('ccs-universal-newapi-anthropic')?.templateValues?.BASE_URL?.label, 'Base URL');
});

test('exclusions hold', () => {
  const s = CATALOG_STATS.apps;
  assert.ok(s.claude.excluded.oauth! >= 3 && s.claude.excluded.official! >= 1);
  assert.ok(s.codex.excluded.oauth! >= 1 && s.codex.excluded.official! >= 1);
  assert.ok(s.gemini.excluded.official! >= 1);
  for (const p of ccs()) {
    assert.doesNotMatch(p.baseUrl!, /chatgpt\.com\/backend-api|githubcopilot\.com|bedrock-runtime|auth\.x\.ai/i, p.id);
    assert.doesNotMatch(p.name, /^(Claude|OpenAI|Google) Official$|^GitHub Copilot$/, p.id);
    assert.equal((p as unknown as Record<string, unknown>).partnerPromotionKey, undefined);
    for (const [k, v] of Object.entries(p.headers ?? {})) assert.doesNotMatch(`${k}: ${v}`, /claude-cli|claude-code|codex_cli/i, `${p.id} must not pose as an official client`);
  }
  assert.ok(!ccs().some((p) => p.category === ('official' as ProviderPreset['category'])));
  // Catalogue totals add up.
  const converted = Object.values(s).reduce((n, a) => n + a.converted, 0);
  assert.equal(converted - CATALOG_STATS.merged - CATALOG_STATS.shadowed, CATALOG_STATS.total);
  assert.equal(CATALOG_STATS.total, ccs().length);
});

test('no affiliate / tracking parameters or referral paths survive', () => {
  const bad = /[?&](aff|aff_code|ref|referral|invite|invitecode|invite_code|track_id|utm_[a-z]+|channel|ch|from|source|code|ac|rc|ytag)=|\/invite\/|\/i\/|\/r\/|cc-?switch/i;
  for (const p of PRESETS) for (const u of [p.website, p.keyUrl]) if (u) assert.doesNotMatch(u, bad, `${p.id}: ${u}`);
});

test('cleanLink strips tracking parameters and referral paths', () => {
  assert.equal(cleanLink('https://platform.kimi.com?track_id=track-1&aff=cc-switch'), 'https://platform.kimi.com');
  assert.equal(cleanLink('https://x.dev/register?aff=AB12&redirect=/buy'), 'https://x.dev/register?redirect=%2Fbuy');
  assert.equal(cleanLink('https://hao.ai/invite/DTBZS3OR'), 'https://hao.ai');
  assert.equal(cleanLink('https://cloud.siliconflow.cn/i/YflgU2Ve'), 'https://cloud.siliconflow.cn');
  assert.equal(cleanLink('https://ppio.com/activity/ccswitch'), 'https://ppio.com');
  assert.equal(cleanLink('https://apinebula.ai/VjM74M'), 'https://apinebula.ai');
  assert.equal(cleanLink('https://s.qiniu.com/nMvAvy'), undefined);
  assert.equal(cleanLink('https://e.com/a?utm_source=x&utm_medium=y&tab=keys'), 'https://e.com/a?tab=keys');
  assert.equal(cleanLink('https://pateway.ai/?ch=etzpm8&aff=WB6M6F67#/'), 'https://pateway.ai');
  assert.equal(cleanLink('https://platform.deepseek.com/api_keys'), 'https://platform.deepseek.com/api_keys');
  assert.equal(cleanLink('javascript:alert(1)'), undefined);
  assert.equal(cleanLink(''), undefined);
});

test('convertCatalog is deterministic and reports per-app counts', () => {
  const a = convertCatalog(PRESETS.filter((p) => !p.origin));
  const b = convertCatalog(PRESETS.filter((p) => !p.origin));
  assert.deepEqual(a.presets.map((p) => p.id), b.presets.map((p) => p.id));
  for (const app of ['claude', 'codex', 'gemini', 'opencode', 'kimi', 'dsh', 'universal'] as const) assert.ok(a.stats.apps[app].total > 0, app);
});

test('enrichModel uses catalogue limits where our own table has nothing', () => {
  const facts = catalogModelFacts('step-3.7-flash');
  assert.ok(facts?.contextWindow && facts.contextWindow > 128_000);
  const m = enrichModel({ id: 'step-3.7-flash' });
  assert.equal(m.contextWindow, facts.contextWindow, 'beats the family default');
  assert.equal(enrichModel({ id: 'vendor/step-3.7-flash' }).contextWindow, facts.contextWindow, 'provider prefixes are ignored');
  // Our hand-checked entries and explicit values still win.
  assert.equal(enrichModel({ id: 'kimi-k3.1-pro' }).contextWindow, 1_048_576);
  assert.equal(enrichModel({ id: 'step-3.7-flash', contextWindow: 1234 }).contextWindow, 1234);
  assert.equal(enrichModel({ id: 'my-local-model' }).contextWindow, 128_000);
});
