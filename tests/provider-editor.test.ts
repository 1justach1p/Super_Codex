// Exercise the real form → JSON → request → provider registry boundary without a browser.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { ProviderPreset } from '../shared/types.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { MASK } from '../server/providers/fields.ts';
import { PRESETS } from '../server/providers/presets.ts';
import { ProviderRegistry, publicProvider } from '../server/providers/registry.ts';
import { draftProvider } from '../server/providers/tools/draft.ts';
import { Store } from '../server/store.ts';
import { fromJson, fromPreset, fromProvider, toJson, toPayload, toToolDraft, validate, type Draft } from '../web/src/components/settings/provider/draft.ts';
import { buildRows, vendorSections } from '../web/src/components/settings/provider/presetGroups.ts';
import { proxyField, proxyProblem } from '../web/src/components/settings/proxy.ts';

const t = (key: string, vars?: Record<string, string | number>) => `${key} ${vars?.field ?? ''} ${vars?.error ?? ''}`.trim();
const edit = (d: Draft, fields: Record<string, unknown>) => fromJson(JSON.stringify({ ...toJson(d), ...fields }), d, t);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-provider-editor-'));
let registry: ProviderRegistry;

before(() => {
  setDataHome(tmp);
  ensureDataDirs();
  registry = new ProviderRegistry(new Store());
});
after(async () => {
  await registry.flush();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('JSON rejects orphaned, renamed, mixed and duplicate masks while allowing replacement and deliberate deletion', () => {
  const p = registry.create({ type: 'anthropic', baseUrl: 'https://relay.example', headers: { 'X-Api-Key': 'original', Other: 'old' }, env: { MY_TOKEN: 'stored' } });
  const orig = publicProvider(p);
  const d = fromProvider(orig);
  for (const headers of [{ 'X-Other': MASK }, { Other: MASK }, { 'X-Api-Key': `${MASK}new` }, { 'X-Api-Key': MASK, 'x-api-key': 'new' }]) {
    assert.ok('error' in edit(d, { headers }));
  }
  assert.ok('error' in edit(d, { env: { my_token: MASK } }), 'environment names are exact');
  assert.ok('error' in edit(fromPreset(undefined), { headers: { Authorization: MASK } }));
  const same = edit(d, { headers: { 'x-api-key': MASK, error: 'valid header' } });
  assert.ok('draft' in same);
  registry.update(p.id, toPayload(same.draft, orig));
  assert.deepEqual(p.headers, { 'x-api-key': 'original', error: 'valid header' });
  assert.equal(p.env?.MY_TOKEN, 'stored');
  const replaced = edit(same.draft, { headers: { 'X-New-Key': 'replacement' }, env: {} });
  assert.ok('draft' in replaced);
  registry.update(p.id, toPayload(replaced.draft, publicProvider(p)));
  assert.deepEqual(p.headers, { 'X-New-Key': 'replacement' });
  assert.equal(p.env, undefined);
});

test('ACP JSON also validates environment placeholders and preserves the original on a round trip', () => {
  const p = registry.create({ type: 'acp', acp: { agent: 'custom', command: 'fake', args: [], env: { MY_KEY: 'value' } } });
  const orig = publicProvider(p);
  const d = fromProvider(orig);
  for (const env of [{ OTHER_KEY: MASK }, { MY_KEY: `new${MASK}` }, ['bad'], { MY_KEY: 1 }]) {
    assert.ok('error' in edit(d, { acp: { ...orig.acp, env } }));
  }
  const result = edit(d, { name: 'Renamed' });
  assert.ok('draft' in result);
  registry.update(p.id, toPayload(result.draft, orig));
  assert.equal(p.acp?.env?.MY_KEY, 'value');
});

test('proxy mask is a placeholder, omitted on unchanged requests, and invalid after an address change', () => {
  const real = 'http://user:example-password@localhost:8001';
  const p = registry.create({ type: 'openai-chat', baseUrl: 'https://relay.example', proxy: real });
  const orig = publicProvider(p);
  const d = fromProvider(orig);
  const field = proxyField(d.proxyUrl);
  assert.equal(field.value, '');
  assert.equal(field.placeholder, `http://user:${MASK}@localhost:8001`);
  assert.equal(proxyField(real).type, 'password');
  assert.deepEqual(validate(d, undefined, t, false, orig), {});
  assert.equal('proxy' in toPayload(d, orig), false);
  assert.equal('proxy' in toToolDraft(d, '', orig), false);
  assert.equal(draftProvider(registry, { providerId: p.id, ...toToolDraft(d, '', orig) }).proxy, real);
  for (const proxy of [d.proxyUrl.replace('8001', '8002'), d.proxyUrl.replace('user:', 'other:'), d.proxyUrl.replace(MASK, encodeURIComponent(MASK))]) {
    assert.ok(proxyProblem(proxy, orig.proxy));
    assert.ok(validate({ ...d, proxyUrl: proxy }, undefined, t, false, orig).proxy);
    assert.ok('error' in edit(d, { proxy }));
  }
  const next = 'http://user:replacement@localhost:8002';
  const changed = edit(d, { proxy: next });
  assert.ok('draft' in changed);
  assert.doesNotMatch(JSON.stringify(toJson(changed.draft)), /replacement/);
  const roundTrip = edit(changed.draft, { name: 'New name' });
  assert.ok('draft' in roundTrip);
  registry.update(p.id, toPayload(roundTrip.draft, orig));
  assert.equal(p.proxy, next);
  assert.equal(toToolDraft({ ...d, proxyMode: 'direct' }, '', orig).proxy, 'direct');
});

test('preset fields explicitly cleared stay cleared after creation; draft and saved options agree', () => {
  const preset = PRESETS.find((p) => p.id === 'ccs-claude-kimi-for-coding-global')!;
  const seed = fromPreset(preset);
  assert.ok(seed.options.anthropicAuth && seed.keyUrl && seed.env.ANTHROPIC_MODEL);
  const d = { ...seed, options: {}, keyUrl: '', env: {} };
  const p = registry.create({ presetId: preset.id, ...toPayload(d, undefined, seed) });
  assert.equal(p.keyUrl, undefined);
  assert.equal(p.env, undefined);
  assert.equal(p.options, undefined);
  registry.update(p.id, { apiKey: 'saved-key', options: { fullUrl: 'on', userAgent: 'Previous' } });
  const orig = publicProvider(p);
  const request = toToolDraft(d, '', orig, true);
  const draft = draftProvider(registry, { providerId: p.id, ...request });
  assert.deepEqual(draft.options, {});
  assert.equal(draft.apiKey, undefined);
  assert.equal(draftProvider(registry, { providerId: p.id }).apiKey, 'saved-key');
  registry.update(p.id, toPayload(d, orig));
  assert.equal(registry.get(p.id)?.options, undefined);
});

test('vendor search uses the first displayed category and the matching edition, not the first alphabetical vendor', () => {
  const presets: ProviderPreset[] = [
    { id: 'a', name: 'A matching', type: 'openai-chat', category: 'local' },
    { id: 'b', name: 'Z first', type: 'openai-chat', category: 'official', vendor: 'z', vendorName: 'Z' },
    { id: 'c', name: 'Z matching', type: 'anthropic', category: 'official', vendor: 'z', vendorName: 'Z' },
  ];
  const sections = vendorSections(buildRows(presets), 'matching', t);
  assert.deepEqual(sections.map((s) => s.c), ['official', 'local']);
  const first = sections[0].items[0];
  assert.equal(first.row.editions[first.hits[0] ?? 0].id, 'c');
});
