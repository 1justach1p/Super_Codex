import assert from 'node:assert/strict';
import { test } from 'node:test';
import { USER_AGENT, providerHeaders } from '../server/engines/native/protocols/common.ts';
import { PRESETS } from '../server/providers/presets.ts';

test('providerHeaders: exactly one User-Agent, the provider’s own when it has one', () => {
  assert.deepEqual(providerHeaders({}), { 'user-agent': USER_AGENT });
  assert.deepEqual(providerHeaders({ headers: { 'X-Org': 'acme' } }, { authorization: 'Bearer k' }), { authorization: 'Bearer k', 'user-agent': USER_AGENT, 'X-Org': 'acme' });
  // The option wins; a header spelled in any letter case is folded into the single lowercase key.
  assert.deepEqual(providerHeaders({ options: { userAgent: ' MyTool/1.0 ' } }), { 'user-agent': 'MyTool/1.0' });
  assert.deepEqual(providerHeaders({ headers: { 'User-Agent': 'FromHeader/2', 'X-A': '1' } }), { 'user-agent': 'FromHeader/2', 'X-A': '1' });
  assert.deepEqual(providerHeaders({ headers: { 'USER-AGENT': 'FromHeader/2' }, options: { userAgent: 'FromOption/3' } }), { 'user-agent': 'FromOption/3' });
  // A provider header may replace a base header (a relay that wants its own content type), never duplicate the UA.
  const h = providerHeaders({ headers: { 'content-type': 'application/json; charset=utf-8' } }, { 'content-type': 'application/json' });
  assert.equal(h['content-type'], 'application/json; charset=utf-8');
  assert.equal(Object.keys(h).filter((k) => k.toLowerCase() === 'user-agent').length, 1);
});

test('presets: one recommended edition per major vendor, on the protocol its own agent endpoint speaks', () => {
  const byVendor = new Map<string, typeof PRESETS>();
  for (const p of PRESETS) if (p.vendor) byVendor.set(p.vendor, [...(byVendor.get(p.vendor) ?? []), p]);
  const want: Record<string, string> = {
    'xai-grok': 'openai-responses',
    volcengine: 'openai-responses',
    minimax: 'anthropic',
    zhipu: 'openai-chat',
    'xiaomi-mimo': 'openai-chat',
    tencent: 'openai-chat',
    qianwen: 'openai-chat',
    deepseek: 'openai-chat',
  };
  for (const [vendor, type] of Object.entries(want)) {
    const list = byVendor.get(vendor);
    assert.ok(list?.length, `vendor ${vendor} exists`);
    const rec = list.filter((p) => p.recommended);
    assert.ok(rec.length >= 1, `${vendor} has a recommended edition`);
    assert.ok(rec.every((p) => p.type === type), `${vendor}: ${rec.map((p) => `${p.id}=${p.type}`).join(', ')}`);
  }
  // Kimi: Chat Completions on the pay-as-you-go platform, and the one case its documentation
  // names for the coding plan: Responses on api.kimi.com/coding/v1.
  const kimi = byVendor.get('kimi')!;
  const isCoding = (url?: string) => /api\.kimi\.(com|ai)\/coding/.test(url ?? '');
  for (const p of kimi) assert.equal(!!p.recommended, p.type === (isCoding(p.baseUrl) ? 'openai-responses' : 'openai-chat'), p.id);
  assert.ok(kimi.some((p) => p.recommended && isCoding(p.baseUrl)) && kimi.some((p) => p.recommended && !isCoding(p.baseUrl)));
  // The first-party xAI entry speaks Responses and offers a model.
  const xai = PRESETS.find((p) => p.id === 'xai')!;
  assert.equal(xai.type, 'openai-responses');
  assert.ok(xai.models?.length && xai.defaultModel);
});
