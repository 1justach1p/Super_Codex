import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';
import type { ModelInfo, Provider, ProviderType, ServerEvent } from '../shared/types.ts';
import { dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { MASK } from '../server/providers/fields.ts';
import { ProviderRegistry, engineOf, externalRuntimeOf, isLocalUrl, isNativeType, publicProvider } from '../server/providers/registry.ts';
import { Store } from '../server/store.ts';
import { HttpError } from '../server/util.ts';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-reg-'));
let n = 0;
let store: Store;
let reg: ProviderRegistry;
let events: ServerEvent[];

beforeEach(() => {
  setDataHome(path.join(root, `home${++n}`));
  ensureDataDirs();
  store = new Store();
  store.load();
  events = [];
  store.bus.on((e) => events.push(e));
  reg = new ProviderRegistry(store);
  reg.load();
});
afterEach(async () => {
  await reg.flush();
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const rejectsHttp = (fn: () => unknown, status: number) => assert.throws(fn, (e) => e instanceof HttpError && e.status === status);

// ───────────── create ─────────────

test('create from a preset takes its type, URL, name and enriched models', () => {
  const p = reg.create({ presetId: 'openai' });
  assert.equal(p.type, 'openai-responses');
  assert.equal(p.name, 'OpenAI');
  assert.equal(p.baseUrl, 'https://api.openai.com/v1');
  assert.equal(p.runner, 'builtin');
  assert.equal(p.source, 'preset');
  assert.equal(p.sourceRef, 'openai');
  assert.equal(p.enabled, true);
  assert.equal(p.proxy, 'auto');
  assert.equal(p.order, 0);
  assert.ok(p.id.startsWith('pv_'));
  assert.equal(p.apiKey, undefined);
  assert.ok(p.models.length >= 3);
  assert.ok(p.models.every((m) => m.family && m.profile));
  assert.equal(p.models.find((m) => m.id === 'gpt-6.2-sol')?.contextWindow, 1_050_000);
});

test('create: explicit input overrides the preset; keys and URLs are trimmed; blank key means none', () => {
  const p = reg.create({ presetId: 'openai', name: '  Mine  ', baseUrl: ' http://localhost:1234/v1 ', apiKey: '  sk-abc  ' });
  assert.equal(p.name, 'Mine');
  assert.equal(p.baseUrl, 'http://localhost:1234/v1');
  assert.equal(p.apiKey, 'sk-abc');
  assert.equal(reg.create({ type: 'openai-chat', apiKey: '   ' }).apiKey, undefined);
  assert.equal(reg.create({ type: 'openai-chat', name: '   ' }).name, 'Provider');
});

test('create: a type is required', () => {
  rejectsHttp(() => reg.create({}), 400);
  rejectsHttp(() => reg.create({ presetId: 'no-such-preset' }), 400);
});

test('create: runner defaults to builtin for native protocols only; CLI types get a default model entry', () => {
  for (const type of ['openai-responses', 'openai-chat', 'anthropic', 'gemini'] as ProviderType[]) {
    const p = reg.create({ type });
    assert.equal(p.runner, 'builtin', type);
    assert.deepEqual(p.models, [], type);
  }
  for (const type of ['codex', 'claude-code', 'acp'] as ProviderType[]) {
    const p = reg.create({ type });
    assert.equal(p.runner, undefined, type);
    assert.equal(p.models.length, 1, type);
    assert.equal(p.models[0].id, 'default', type);
  }
  // Models supplied by the caller replace the placeholder.
  assert.equal(reg.create({ type: 'codex', models: [{ id: 'gpt-6.2-sol' }] }).models[0].id, 'gpt-6.2-sol');
});

test('create: orders increase and the change is broadcast without secrets', () => {
  const a = reg.create({ type: 'anthropic', apiKey: 'sk-ant-secret' });
  const b = reg.create({ type: 'gemini' });
  assert.equal(a.order, 0);
  assert.equal(b.order, 1);
  const ev = events.filter((e) => e.t === 'providers');
  assert.equal(ev.length, 2);
  assert.ok(!JSON.stringify(ev).includes('sk-ant-secret'));
});

// ───────────── update ─────────────

test('update: an empty apiKey string clears the key, undefined keeps it, a new value replaces it', () => {
  const p = reg.create({ type: 'anthropic', apiKey: 'sk-1' });
  reg.update(p.id, { name: 'Renamed' });
  assert.equal(reg.get(p.id)?.apiKey, 'sk-1');
  reg.update(p.id, { apiKey: undefined });
  assert.equal(reg.get(p.id)?.apiKey, 'sk-1');
  reg.update(p.id, { apiKey: '  sk-2 ' });
  assert.equal(reg.get(p.id)?.apiKey, 'sk-2');
  reg.update(p.id, { apiKey: '' });
  assert.equal(reg.get(p.id)?.apiKey, undefined);
  reg.update(p.id, { apiKey: 'sk-3' });
  reg.update(p.id, { apiKey: '   ' });
  assert.equal(reg.get(p.id)?.apiKey, undefined);
});

test('update: only whitelisted fields change; models are enriched; unknown provider is a 404', () => {
  const p = reg.create({ type: 'openai-chat' });
  const createdAt = p.createdAt;
  const out = reg.update(p.id, { name: 'N', enabled: false, baseUrl: 'http://x/v1', models: [{ id: 'gpt-6.2-sol' }], id: 'hijack', createdAt: 0, hasKey: true } as Partial<Provider>);
  assert.equal(out.id, p.id);
  assert.equal(out.createdAt, createdAt);
  assert.equal(out.hasKey, undefined);
  assert.equal(out.name, 'N');
  assert.equal(out.enabled, false);
  assert.equal(out.baseUrl, 'http://x/v1');
  assert.equal(out.models[0].contextWindow, 1_050_000);
  rejectsHttp(() => reg.update('pv_missing', { name: 'x' }), 404);
});

test('a failed update publishes nothing, including nested endpoint stamps, model edits and earlier fields', async () => {
  const p = reg.create({ type: 'openai-chat', name: 'Before', baseUrl: 'https://first.example', apiKey: 'original',
    headers: { Authorization: 'stored', 'X-Team': 'plain' }, env: { MY_TOKEN: 'stored' },
    endpoints: [{ url: 'https://second.example', addedAt: 1 }], models: [{ id: 'm' }] });
  await reg.flush();
  const persisted = fs.readFileSync(dataDir('providers.json'), 'utf8');
  const before = structuredClone(p);
  events.length = 0;
  const updates: Partial<Provider>[] = [
    { apiKey: `${MASK}new` }, { env: { NEW_TOKEN: MASK } }, { env: { MY_TOKEN: `new${MASK}` } },
    { headers: { 'X-Team': MASK } }, { headers: { Authorization: MASK, authorization: 'other' } },
    { headers: { Authorization: `${MASK}new` } }, { keyUrl: 'ftp://bad.example' },
  ];
  for (const bad of updates) {
    rejectsHttp(() => reg.update(p.id, { name: 'After', baseUrl: 'https://second.example', models: [{ id: 'm', name: 'new' }], ...bad }), 400);
    assert.equal(reg.get(p.id), p);
    assert.deepEqual(p, before);
  }
  rejectsHttp(() => reg.create({ type: 'openai-chat', apiKey: `${MASK}new` }), 400);
  assert.deepEqual(events, []);
  await reg.flush();
  assert.equal(fs.readFileSync(dataDir('providers.json'), 'utf8'), persisted);
});

test('remove drops the provider', () => {
  const p = reg.create({ type: 'gemini' });
  reg.remove(p.id);
  assert.equal(reg.get(p.id), undefined);
  assert.equal(reg.list().length, 0);
});

// ───────────── publicList ─────────────

test('publicList never exposes apiKey and reports hasKey; env secrets are masked', () => {
  const withKey = reg.create({ type: 'anthropic', name: 'A', apiKey: 'sk-ant-TOPSECRET', env: { ANTHROPIC_AUTH_TOKEN: 'tok-SECRET2', ANTHROPIC_MODEL: 'claude-opus-5', MY_API_KEY: '', DB_PASSWORD: 'pw-SECRET3' } });
  const without = reg.create({ type: 'openai-chat', name: 'B' });
  const list = reg.publicList();
  assert.equal(list.length, 2);
  const [a, b] = list;
  assert.ok(!('apiKey' in a));
  assert.ok(!('apiKey' in b));
  assert.equal(a.hasKey, true);
  assert.equal(b.hasKey, false);
  assert.equal(a.env?.ANTHROPIC_MODEL, 'claude-opus-5');
  assert.notEqual(a.env?.ANTHROPIC_AUTH_TOKEN, 'tok-SECRET2');
  assert.notEqual(a.env?.DB_PASSWORD, 'pw-SECRET3');
  assert.equal(a.env?.MY_API_KEY, '', 'empty values stay empty');
  assert.equal(b.env, undefined);
  const json = JSON.stringify(list);
  for (const secret of ['TOPSECRET', 'SECRET2', 'SECRET3']) assert.ok(!json.includes(secret), secret);
  // The server-side object keeps its key and is not mutated by publicProvider.
  assert.equal(reg.get(withKey.id)?.apiKey, 'sk-ant-TOPSECRET');
  assert.equal(reg.get(withKey.id)?.env?.ANTHROPIC_AUTH_TOKEN, 'tok-SECRET2');
  assert.ok(!('hasKey' in (reg.get(withKey.id) as object)) || reg.get(withKey.id)?.hasKey === undefined);
  assert.equal(publicProvider(withKey).hasKey, true);
});

test('list is ordered by `order`', () => {
  const a = reg.create({ type: 'gemini', name: 'a' });
  const b = reg.create({ type: 'gemini', name: 'b' });
  reg.update(a.id, { order: 5 });
  assert.deepEqual(
    reg.list().map((p) => p.name),
    ['b', 'a'],
  );
  void b;
});

// ───────────── resolve / defaultModel ─────────────

test('resolve: finds the provider and model; unknown models are synthesised; disabled or missing providers give undefined', () => {
  const p = reg.create({ type: 'openai-responses', apiKey: 'k', models: [{ id: 'gpt-6.2-sol', name: 'Sol' }] });
  const hit = reg.resolve({ providerId: p.id, modelId: 'gpt-6.2-sol' });
  assert.equal(hit?.provider.id, p.id);
  assert.equal(hit?.model.name, 'Sol');
  const synth = reg.resolve({ providerId: p.id, modelId: 'gpt-6.1-terra' });
  assert.equal(synth?.model.id, 'gpt-6.1-terra');
  assert.equal(synth?.model.family, 'gpt');
  assert.equal(reg.resolve(null), undefined);
  assert.equal(reg.resolve(undefined), undefined);
  assert.equal(reg.resolve({ providerId: 'pv_nope', modelId: 'x' }), undefined);
  reg.update(p.id, { enabled: false });
  assert.equal(reg.resolve({ providerId: p.id, modelId: 'gpt-6.2-sol' }), undefined);
});

test('defaultModel: honours the settings preference when it still resolves', () => {
  const a = reg.create({ type: 'openai-chat', apiKey: 'k', models: [{ id: 'm-a' }] });
  const b = reg.create({ type: 'openai-chat', apiKey: 'k', models: [{ id: 'm-b' }] });
  assert.deepEqual(reg.defaultModel(), { providerId: a.id, modelId: 'm-a' });
  store.updateSettings({ defaultModel: { providerId: b.id, modelId: 'm-b' } });
  assert.deepEqual(reg.defaultModel(), { providerId: b.id, modelId: 'm-b' });
  reg.update(b.id, { enabled: false });
  assert.deepEqual(reg.defaultModel(), { providerId: a.id, modelId: 'm-a' }, 'a stale preference is ignored');
});

test('defaultModel: skips disabled providers and native providers without a key, prefers defaultModel then first visible model', () => {
  reg.create({ type: 'anthropic', models: [{ id: 'no-key' }] });
  const off = reg.create({ type: 'openai-chat', apiKey: 'k', models: [{ id: 'off' }], enabled: false });
  assert.equal(reg.defaultModel(), null);
  const c = reg.create({ type: 'openai-chat', apiKey: 'k', models: [{ id: 'hidden', hidden: true }, { id: 'shown' }] });
  assert.deepEqual(reg.defaultModel(), { providerId: c.id, modelId: 'shown' });
  reg.update(c.id, { defaultModel: 'hidden' });
  assert.deepEqual(reg.defaultModel(), { providerId: c.id, modelId: 'hidden' });
  void off;
});

test('defaultModel: local endpoints are usable without a key; an outside client only once it is switched on', () => {
  const local = reg.create({ type: 'openai-chat', baseUrl: 'http://localhost:11434/v1', models: [{ id: 'llama3' }] });
  assert.deepEqual(reg.defaultModel(), { providerId: local.id, modelId: 'llama3' });
  reg.remove(local.id);
  const cli = reg.create({ type: 'codex' });
  assert.equal(reg.defaultModel(), null, 'nothing runs through a client the user did not switch on');
  store.updateSettings({ externalRuntimes: ['codex'] });
  assert.deepEqual(reg.defaultModel(), { providerId: cli.id, modelId: 'default' });
});

// ───────────── outside clients are opt-in ─────────────

test('a new installation runs nothing outside: no client is switched on', () => {
  assert.deepEqual(store.settings.externalRuntimes, []);
  assert.equal(reg.allowedRuntimes().size, 0);
});

test('externalRuntimeOf: which client a provider would need', () => {
  const p = (type: ProviderType, extra: Partial<Provider> = {}): Provider => ({ id: 'x', name: 'x', type, enabled: true, models: [], order: 0, createdAt: 0, ...extra });
  assert.equal(externalRuntimeOf(p('codex')), 'codex');
  assert.equal(externalRuntimeOf(p('claude-code')), 'claude-code');
  for (const agent of ['gemini', 'kimi', 'opencode', 'qwen'] as const) assert.equal(externalRuntimeOf(p('acp', { acp: { agent, command: agent, args: [] } })), agent);
  assert.equal(externalRuntimeOf(p('acp', { acp: { agent: 'custom', command: 'my-agent', args: [] } })), 'acp', 'an agent configured by hand');
  assert.equal(externalRuntimeOf(p('acp')), 'acp');
  assert.equal(externalRuntimeOf(p('openai-responses', { runner: 'cli' })), 'codex');
  assert.equal(externalRuntimeOf(p('anthropic', { runner: 'cli' })), 'claude-code');
  for (const t of ['openai-responses', 'openai-chat', 'anthropic', 'gemini'] as ProviderType[]) assert.equal(externalRuntimeOf(p(t)), undefined, t);
  assert.equal(externalRuntimeOf(p('openai-chat', { runner: 'cli' })), undefined, 'no client speaks this protocol');
});

test('an endpoint set to run through a client runs in the built-in engine while that client is off', () => {
  const p = (type: ProviderType, runner?: 'builtin' | 'cli'): Provider => ({ id: 'x', name: 'x', type, enabled: true, runner, models: [], order: 0, createdAt: 0 });
  const none = new Set<string>();
  assert.equal(engineOf(p('openai-responses', 'cli'), none), 'native');
  assert.equal(engineOf(p('anthropic', 'cli'), none), 'native');
  assert.equal(engineOf(p('openai-responses', 'cli'), new Set(['codex'])), 'codex');
  assert.equal(engineOf(p('anthropic', 'cli'), new Set(['codex'])), 'native', 'the other client being on does not count');
  assert.equal(engineOf(p('anthropic', 'cli'), new Set(['claude-code'])), 'claude-code');
  // The registry applies the setting.
  const relay = reg.create({ type: 'anthropic', baseUrl: 'https://relay.example/v1', apiKey: 'k', runner: 'cli', models: [{ id: 'claude-x' }] });
  assert.equal(reg.engineOf(relay), 'native');
  assert.equal(reg.dormant(relay), false, 'it still works, natively');
  assert.ok(reg.resolve({ providerId: relay.id, modelId: 'claude-x' }));
  store.updateSettings({ externalRuntimes: ['claude-code'] });
  assert.equal(reg.engineOf(relay), 'claude-code');
});

test('a provider only a client could run is dormant until that client is switched on', () => {
  const codex = reg.create({ type: 'codex' });
  const gemini = reg.create({ presetId: 'gemini-cli' });
  const api = reg.create({ type: 'openai-chat', apiKey: 'k', models: [{ id: 'm' }] });
  assert.equal(reg.dormant(codex), true);
  assert.equal(reg.dormant(gemini), true);
  assert.equal(reg.dormant(api), false);
  assert.equal(reg.resolve({ providerId: codex.id, modelId: 'default' }), undefined, 'a dormant provider cannot be chosen');
  const view = reg.publicList();
  assert.equal(view.find((p) => p.id === codex.id)!.dormant, true);
  assert.equal(view.find((p) => p.id === gemini.id)!.dormant, true);
  assert.equal('dormant' in view.find((p) => p.id === api.id)!, false);
  // Dormant is a view, never stored.
  assert.equal('dormant' in reg.get(codex.id)!, false);

  store.updateSettings({ externalRuntimes: ['gemini'] });
  assert.equal(reg.dormant(gemini), false);
  assert.equal(reg.dormant(codex), true, 'one client per switch');
  assert.ok(reg.resolve({ providerId: gemini.id, modelId: reg.get(gemini.id)!.models[0].id }));

  events.length = 0;
  reg.announce();
  const ev = events.find((e) => e.t === 'providers');
  assert.ok(ev && ev.t === 'providers');
  assert.equal(ev.providers.find((p) => p.id === gemini.id)!.dormant, undefined);
  assert.equal(ev.providers.find((p) => p.id === codex.id)!.dormant, true);
});

// ───────────── engineOf / helpers ─────────────

test('engineOf: each provider type and runner', () => {
  const p = (type: ProviderType, runner?: 'builtin' | 'cli'): Provider => ({ id: 'x', name: 'x', type, enabled: true, runner, models: [], order: 0, createdAt: 0 });
  assert.equal(engineOf(p('codex')), 'codex');
  assert.equal(engineOf(p('claude-code')), 'claude-code');
  assert.equal(engineOf(p('acp')), 'acp');
  assert.equal(engineOf(p('openai-responses', 'builtin')), 'native');
  assert.equal(engineOf(p('openai-responses')), 'native');
  assert.equal(engineOf(p('openai-responses', 'cli')), 'codex');
  assert.equal(engineOf(p('anthropic', 'builtin')), 'native');
  assert.equal(engineOf(p('anthropic', 'cli')), 'claude-code');
  assert.equal(engineOf(p('openai-chat', 'cli')), 'native');
  assert.equal(engineOf(p('gemini', 'cli')), 'native');
});

test('isNativeType and isLocalUrl', () => {
  for (const t of ['openai-responses', 'openai-chat', 'anthropic', 'gemini'] as ProviderType[]) assert.equal(isNativeType(t), true, t);
  for (const t of ['codex', 'claude-code', 'acp'] as ProviderType[]) assert.equal(isNativeType(t), false, t);
  for (const u of ['http://localhost:11434', 'http://127.0.0.1:8080/v1', 'http://[::1]:3000', 'https://localhost/x']) assert.equal(isLocalUrl(u), true, u);
  for (const u of ['https://api.openai.com/v1', 'http://192.168.1.2', 'http://localhost.evil.com', 'garbage', '', undefined]) assert.equal(isLocalUrl(u), false, String(u));
});

// ───────────── refreshModels / ensureBuiltin / persistence ─────────────

test('refreshModels: filters non-chat models, keeps user flags and custom models, and never wipes the list with an empty answer', async () => {
  const p = reg.create({ type: 'openai-chat', apiKey: 'k', models: [{ id: 'keep-hidden', hidden: true }, { id: 'mine', custom: true }, { id: 'stale' }] });
  rejectsAsync(reg.refreshModels('pv_missing'), 404);
  await assert.rejects(reg.refreshModels(p.id), (e) => e instanceof HttpError && e.status === 500);
  let answer: ModelInfo[] = [{ id: 'keep-hidden' }, { id: 'gpt-6.2-sol' }, { id: 'text-embedding-3' }];
  reg.setLister(async () => answer);
  await reg.refreshModels(p.id);
  const ids = reg.get(p.id)!.models.map((m) => m.id);
  assert.deepEqual(ids, ['keep-hidden', 'gpt-6.2-sol', 'mine']);
  assert.equal(reg.get(p.id)!.models[0].hidden, true);
  assert.equal(reg.get(p.id)!.models[1].contextWindow, 1_050_000);
  assert.ok(reg.get(p.id)!.modelsFetchedAt);
  answer = [];
  await reg.refreshModels(p.id);
  assert.deepEqual(
    reg.get(p.id)!.models.map((m) => m.id),
    ids,
    'an empty listing keeps the existing models',
  );
});

test('refreshModels: fields the user edited survive a refresh, the others follow the listing', async () => {
  const p = reg.create({ type: 'openai-chat', apiKey: 'k', models: [{ id: 'gpt-6.2-sol' }, { id: 'relay-x' }] });
  const before = reg.get(p.id)!.models;
  // The editor sends the whole list back: one name and one context window changed by hand.
  reg.update(p.id, { models: before.map((m) => (m.id === 'gpt-6.2-sol' ? { ...m, name: 'My GPT', contextWindow: 400_000 } : m)) });
  assert.deepEqual(reg.get(p.id)!.models.find((m) => m.id === 'gpt-6.2-sol')!.edited?.sort(), ['contextWindow', 'name']);
  assert.equal(reg.get(p.id)!.models.find((m) => m.id === 'relay-x')!.edited, undefined, 'an untouched model has no edits');
  reg.setLister(async () => [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', maxOutput: 99_000 }, { id: 'relay-x', name: 'Relay X' }]);
  await reg.refreshModels(p.id);
  const sol = reg.get(p.id)!.models.find((m) => m.id === 'gpt-6.2-sol')!;
  assert.equal(sol.name, 'My GPT');
  assert.equal(sol.contextWindow, 400_000);
  assert.equal(sol.maxOutput, 99_000, 'a field the user left alone takes the listed value');
  assert.equal(reg.get(p.id)!.models.find((m) => m.id === 'relay-x')!.name, 'Relay X');
});

function rejectsAsync(p: Promise<unknown>, status: number): void {
  p.then(
    () => assert.fail('expected rejection'),
    (e) => assert.ok(e instanceof HttpError && e.status === status),
  );
}

test('ensureBuiltin creates the official entry once and refreshes its models afterwards', () => {
  const a = reg.ensureBuiltin('codex', [{ id: 'gpt-6.2-sol' }, { id: 'gpt-6.1-terra', hidden: true }]);
  assert.equal(a.type, 'codex');
  assert.equal(a.official, true);
  assert.equal(a.source, 'builtin');
  assert.equal(a.runner, undefined);
  assert.equal(a.models.length, 2);
  const b = reg.ensureBuiltin('codex', [{ id: 'gpt-6.1-terra' }, { id: 'gpt-6-luna' }]);
  assert.equal(b.id, a.id);
  assert.equal(reg.list().length, 1);
  assert.deepEqual(
    b.models.map((m) => m.id),
    ['gpt-6.1-terra', 'gpt-6-luna'],
  );
  assert.equal(b.models[0].hidden, true, 'user flags survive a refresh');
  // No models reported: the existing list is kept.
  assert.equal(reg.ensureBuiltin('codex', []).models.length, 2);
  const c = reg.ensureBuiltin('claude-code', []);
  assert.equal(c.type, 'claude-code');
  assert.equal(c.models[0].id, 'default');
});

test('builtin model updates retain custom entries exactly once and merge genuine edits', () => {
  const p = reg.ensureBuiltin('codex', [{ id: 'catalogue', contextWindow: 10000 }]);
  reg.update(p.id, { models: [{ ...p.models[0], name: 'My label' }, { id: 'manual', custom: true }] });
  reg.ensureBuiltin('codex', [{ id: 'catalogue', contextWindow: 20000 }]);
  assert.deepEqual(p.models.map((m) => m.id), ['catalogue', 'manual']);
  assert.equal(p.models[0].name, 'My label');
  assert.equal(p.models[0].contextWindow, 20000);
  reg.ensureBuiltin('codex', [{ id: 'manual', contextWindow: 50000 }]);
  assert.deepEqual(p.models.map((m) => [m.id, m.custom, m.contextWindow]), [['manual', true, 50000]]);
});

test('setModels replaces and enriches models; providers persist to disk and reload', async () => {
  const p = reg.create({ type: 'openai-chat', apiKey: 'sk-persisted', baseUrl: 'http://x/v1' });
  reg.setModels(p.id, [{ id: 'gpt-6.2-sol' }]);
  reg.setModels('pv_missing', [{ id: 'ignored' }]);
  await reg.flush();
  const onDisk = JSON.parse(fs.readFileSync(dataDir('providers.json'), 'utf8'));
  assert.equal(onDisk.providers[0].apiKey, 'sk-persisted', 'the key is stored server-side');
  const reg2 = new ProviderRegistry(store);
  reg2.load();
  const q = reg2.get(p.id)!;
  assert.equal(q.apiKey, 'sk-persisted');
  assert.equal(q.models[0].contextWindow, 1_050_000);
  assert.equal(reg2.publicList()[0].hasKey, true);
});
