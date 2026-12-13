import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { applyImport, ccSwitchDbPath, currentInCcSwitch, previewImport } from '../server/providers/ccswitch.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Store } from '../server/store.ts';

// `os.homedir()` follows USERPROFILE on Windows and HOME elsewhere; both are redirected to a temp home
// before the importer is first called, and the secrets-bearing environment variables are cleared so the
// "environment" candidates do not depend on the machine running the tests.
const SAVED: Record<string, string | undefined> = {};
const ENV_KEYS = ['USERPROFILE', 'HOME', 'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GEMINI_BASE_URL', 'DEEPSEEK_API_KEY', 'DEEPSEEK_BASE_URL', 'MOONSHOT_API_KEY', 'KIMI_API_KEY', 'OPENROUTER_API_KEY', 'DSH_TEST_KEY'];

let tmp: string;
let home: string;
let dbFile: string;
let store: Store;
let reg: ProviderRegistry;

before(() => {
  for (const k of ENV_KEYS) SAVED[k] = process.env[k];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-ccs-'));
  home = path.join(tmp, 'home');
  fs.mkdirSync(path.join(home, '.cc-switch'), { recursive: true });
  dbFile = path.join(home, '.cc-switch', 'cc-switch.db');
  setDataHome(path.join(tmp, 'data'));
  ensureDataDirs();
});

after(() => {
  for (const k of ENV_KEYS) {
    if (SAVED[k] === undefined) delete process.env[k];
    else process.env[k] = SAVED[k];
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.USERPROFILE = home;
  process.env.HOME = home;
  fs.rmSync(dbFile, { force: true });
  setDataHome(path.join(tmp, `data-${Math.random().toString(36).slice(2)}`));
  ensureDataDirs();
  store = new Store();
  store.load();
  reg = new ProviderRegistry(store);
  reg.load();
});
afterEach(async () => {
  await reg.flush();
});

interface Row {
  id: string;
  app: string;
  name: string;
  config: unknown;
  category?: string | null;
  meta?: unknown;
  sort?: number;
  /** The profile in use in its app. Any row with it makes the table carry CC Switch's `is_current` column. */
  current?: boolean;
}

function makeDb(rows: Row[]): void {
  fs.rmSync(dbFile, { force: true });
  const db = new DatabaseSync(dbFile);
  // Older versions of CC Switch have no `is_current` column.
  const withCurrent = rows.some((r) => r.current !== undefined);
  db.exec(`create table providers (id text, app_type text, name text, settings_config text, category text, meta text, sort_index integer${withCurrent ? ', is_current integer' : ''})`);
  const ins = db.prepare(`insert into providers (id, app_type, name, settings_config, category, meta, sort_index${withCurrent ? ', is_current' : ''}) values (?, ?, ?, ?, ?, ?, ?${withCurrent ? ', ?' : ''})`);
  rows.forEach((r, i) => ins.run(r.id, r.app, r.name, typeof r.config === 'string' ? r.config : JSON.stringify(r.config), r.category ?? null, r.meta === undefined ? null : JSON.stringify(r.meta), r.sort ?? i, ...(withCurrent ? [r.current ? 1 : 0] : [])));
  db.close();
}

/** A Codex profile as CC Switch stores it. */
function codexRow(id: string, name: string, o: { base: string; key: string; model: string; ctx?: number; effort?: string; wire?: string; format?: string; catalog?: { model: string; contextWindow?: number; reasoningLevels?: string[] }[]; current?: boolean }): Row {
  const toml = [`model_provider = "custom"`, `model = "${o.model}"`, ...(o.ctx ? [`model_context_window = ${o.ctx}`] : []), ...(o.effort ? [`model_reasoning_effort = "${o.effort}"`] : []), '[model_providers.custom]', `base_url = "${o.base}"`, `wire_api = "${o.wire ?? 'responses'}"`].join('\n');
  return { id, app: 'codex', name, config: { auth: { OPENAI_API_KEY: o.key }, config: toml, ...(o.catalog ? { modelCatalog: { models: o.catalog } } : {}) }, meta: o.format ? { apiFormat: o.format } : undefined, ...(o.current === undefined ? {} : { current: o.current }) };
}

const CODEX_TOML = 'model_provider = "custom"\nmodel = "gpt-6.1-sol"\n[model_providers.custom]\nbase_url = "https://relay.example"\nwire_api = "responses"\n';

const ROWS: Row[] = [
  {
    id: 'c1',
    app: 'claude',
    name: 'Relay Claude',
    config: { env: { ANTHROPIC_BASE_URL: 'https://relay.example/anthropic', ANTHROPIC_AUTH_TOKEN: 'sk-claude-SECRET', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-5-5', API_TIMEOUT_MS: '600000' } },
  },
  {
    id: 'x1',
    app: 'codex',
    name: 'Relay Codex',
    config: { auth: { OPENAI_API_KEY: 'sk-codex-SECRET' }, config: CODEX_TOML, modelCatalog: { models: [{ model: 'gpt-6.1-sol', contextWindow: 272000, reasoningLevels: ['low', 'high'] }] } },
  },
  {
    id: 'k1',
    app: 'kimi',
    name: 'Kimi Relay',
    config: { provider: { base_url: 'https://kimi.example/v1', api_key: 'sk-kimi-SECRET', type: 'kimi' }, models: { a: { model: 'kimi-k3', max_context_size: 262144, support_efforts: ['low', 'high'], default_effort: 'high', capabilities: ['image_in'] } } },
  },
  { id: 'k2', app: 'kimi', name: 'Kimi OAuth', config: { provider: { base_url: 'https://kimi.example/managed', oauth: { id: 'x' } } } },
  {
    id: 'd1',
    app: 'dsh',
    name: 'raw-name',
    config: { baseURL: 'https://dsh.example/v1', api: 'openai-responses', apiKey: 'sk-dsh-SECRET', displayName: 'DSH Relay', models: { 'deepseek-flash': { name: 'DeepSeek Flash', contextWindow: 1000000, reasoningEfforts: { low: {}, high: {} } } } },
  },
  {
    id: 'o1',
    app: 'opencode',
    name: 'OC Relay',
    config: { npm: '@ai-sdk/anthropic', options: { baseURL: 'https://oc.example', apiKey: 'sk-oc-SECRET' }, models: { 'claude-x': { name: 'X', limit: { context: 200000, output: 8192 } } } },
  },
  { id: 'off1', app: 'claude', name: 'Official', category: 'official', config: { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: 'sk-official-SECRET' } } },
  { id: 'bad1', app: 'claude', name: 'Broken JSON', config: '{not json' },
  { id: 'unk1', app: 'somethingnew', name: 'Unknown app', config: { env: { ANTHROPIC_BASE_URL: 'https://unk.example', ANTHROPIC_AUTH_TOKEN: 'sk-unk-SECRET' } } },
];

const find = (res: ReturnType<typeof previewImport>, app: string) => res.candidates.find((c) => c.app === app);

test('ccSwitchDbPath follows the redirected home directory', () => {
  assert.equal(ccSwitchDbPath(), path.join(home, '.cc-switch', 'cc-switch.db'));
});

test('no database: nothing found, only environment candidates are offered', () => {
  const none = previewImport(reg);
  assert.equal(none.found, false);
  assert.equal(none.error, undefined);
  assert.deepEqual(none.candidates, []);
  process.env.OPENROUTER_API_KEY = 'sk-or-ENVSECRET';
  const withEnv = previewImport(reg);
  assert.equal(withEnv.found, false);
  assert.equal(withEnv.candidates.length, 1);
  assert.equal(withEnv.candidates[0].app, 'env');
  assert.equal(withEnv.candidates[0].type, 'openai-chat');
  assert.equal(withEnv.candidates[0].baseUrl, 'https://openrouter.ai/api/v1');
  assert.equal(withEnv.candidates[0].hasKey, true);
  assert.ok(!JSON.stringify(withEnv).includes('ENVSECRET'));
});

test('environment: Anthropic and Gemini keys follow their own configured base URLs, including the Google key alias', () => {
  process.env.ANTHROPIC_API_KEY = 'anthropic-test-key';
  process.env.GOOGLE_API_KEY = 'google-test-key';
  process.env.ANTHROPIC_BASE_URL = '   ';
  const defaults = previewImport(reg).candidates;
  assert.deepEqual(defaults.map((c) => c.baseUrl), ['https://api.anthropic.com', 'https://generativelanguage.googleapis.com']);
  process.env.ANTHROPIC_BASE_URL = '  https://relay.example/anthropic  ';
  process.env.GOOGLE_GEMINI_BASE_URL = 'https://relay.example/google';
  const preview = previewImport(reg).candidates;
  assert.deepEqual(preview.map((c) => c.baseUrl), ['https://relay.example/anthropic', 'https://relay.example/google']);
  assert.deepEqual(applyImport(reg, defaults.map((c) => c.key)), [], 'stale selections do not match the new endpoints');
  const made = applyImport(reg, preview.map((c) => c.key));
  assert.deepEqual(made.map((p) => [p.type, p.baseUrl, p.apiKey]), [
    ['anthropic', preview[0].baseUrl, 'anthropic-test-key'],
    ['gemini', preview[1].baseUrl, 'google-test-key'],
  ]);
});

test('Claude import keeps routing prefixes distinct, strips only [1M] and carries token limits, not tokens', () => {
  const env = {
    ANTHROPIC_BASE_URL: 'https://claude.example', ANTHROPIC_AUTH_TOKEN: 'SECRET',
    ANTHROPIC_MODEL: 'anthropic/claude-sonnet-4[1m]', ANTHROPIC_DEFAULT_SONNET_MODEL: 'other/claude-sonnet-4',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8192', MAX_THINKING_TOKENS: '4096',
    SESSION_TOKEN: 'SECRET', API_TOKENS: 'SECRET',
  };
  makeDb([{ id: 'one', app: 'claude', name: 'Routed', config: { env }, meta: { claudeDesktopModelRoutes: {
    alias: { model: 'anthropic/claude-sonnet-4', labelOverride: 'Sonnet' },
    other: { model: 'third/claude-sonnet-4[1M]' },
  } } }]);
  const [c] = previewImport(reg).candidates;
  assert.doesNotMatch(JSON.stringify(c), /SECRET/);
  assert.deepEqual(c.models.map((m) => m.id), ['anthropic/claude-sonnet-4', 'other/claude-sonnet-4', 'third/claude-sonnet-4']);
  assert.equal(c.models[0].name, 'Sonnet');
  assert.equal(c.models[2].contextWindow, 1_000_000);
  const [p] = applyImport(reg, [c.key]);
  assert.equal(p.defaultModel, 'anthropic/claude-sonnet-4');
  assert.equal(p.models[0].contextWindow, 1_000_000);
  assert.equal(p.env?.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8192');
  assert.equal(p.env?.MAX_THINKING_TOKENS, '4096');
  assert.equal(p.env?.ANTHROPIC_AUTH_TOKEN, undefined);
  assert.equal(p.apiKey, 'SECRET');
});

test('previewImport maps every app type, skips official/broken/unknown rows and never returns key material', () => {
  makeDb(ROWS);
  const res = previewImport(reg);
  assert.equal(res.found, true);
  assert.equal(res.error, undefined);
  assert.deepEqual(res.candidates.map((c) => c.app).sort(), ['claude', 'codex', 'dsh', 'kimi', 'opencode']);
  const json = JSON.stringify(res);
  assert.ok(!json.includes('SECRET'), 'no secret appears anywhere in the preview');
  assert.ok(res.candidates.every((c) => !('apiKey' in c)));
  assert.ok(res.candidates.every((c) => c.hasKey && !c.exists && c.key.length === 16));
  assert.ok(!json.includes('api.anthropic.com'), 'official rows are skipped');
  assert.ok(!json.includes('unk.example'));
  assert.ok(!json.includes('kimi.example/managed'), 'OAuth-managed Kimi accounts are not imported');
});

test('previewImport: Claude profile - base URL, protocol, per-model 1M windows and non-secret env', () => {
  makeDb(ROWS);
  const c = find(previewImport(reg), 'claude')!;
  assert.equal(c.name, 'Relay Claude');
  assert.equal(c.type, 'anthropic');
  assert.equal(c.baseUrl, 'https://relay.example/anthropic');
  assert.deepEqual(
    c.models.map((m) => m.id),
    ['claude-opus-5-5', 'claude-sonnet-5-5'],
  );
  assert.equal(c.models[0].contextWindow, 1_000_000);
  assert.equal(c.models[1].contextWindow, undefined, 'only the model tagged [1M] gets the explicit 1M window');
  assert.equal(c.defaultModel, 'claude-opus-5-5');
  assert.equal(c.env?.API_TIMEOUT_MS, '600000');
  assert.equal(c.env?.ANTHROPIC_DEFAULT_OPUS_MODEL, 'claude-opus-5-5[1M]', 'the CLI environment keeps the original tag');
  assert.ok(!('ANTHROPIC_AUTH_TOKEN' in (c.env ?? {})));
  assert.ok(!('ANTHROPIC_BASE_URL' in (c.env ?? {})));
});

test('previewImport: Codex profile - TOML provider table, wire API and model catalog', () => {
  makeDb(ROWS);
  const c = find(previewImport(reg), 'codex')!;
  assert.equal(c.type, 'openai-responses');
  assert.equal(c.baseUrl, 'https://relay.example');
  assert.equal(c.defaultModel, 'gpt-6.1-sol');
  assert.equal(c.models.length, 1);
  assert.equal(c.models[0].contextWindow, 272000);
  assert.deepEqual(c.models[0].efforts, ['low', 'high']);
});

test('previewImport: Codex chat wire API maps to the chat protocol; a missing catalog still lists the default model', () => {
  makeDb([{ id: 'x', app: 'codex', name: 'Chat relay', config: { auth: { OPENAI_API_KEY: 'sk-x-SECRET' }, config: 'model = "m1"\nmodel_provider = "p"\nmodel_context_window = 64000\nmodel_reasoning_effort = "high"\n[model_providers.p]\nbase_url = "https://chat.example/v1"\nwire_api = "chat"\n' } }]);
  const c = find(previewImport(reg), 'codex')!;
  assert.equal(c.type, 'openai-chat');
  assert.deepEqual(
    c.models.map((m) => [m.id, m.contextWindow, m.defaultEffort]),
    [['m1', 64000, 'high']],
  );
});

test('previewImport: Kimi, dsh and opencode profiles', () => {
  makeDb(ROWS);
  const res = previewImport(reg);
  const kimi = find(res, 'kimi')!;
  assert.equal(kimi.type, 'openai-chat');
  assert.equal(kimi.baseUrl, 'https://kimi.example/v1');
  assert.equal(kimi.models[0].id, 'kimi-k3');
  assert.equal(kimi.models[0].contextWindow, 262144);
  assert.deepEqual(kimi.models[0].efforts, ['low', 'high']);
  assert.equal(kimi.models[0].vision, true);
  const dsh = find(res, 'dsh')!;
  assert.equal(dsh.name, 'DSH Relay');
  assert.equal(dsh.type, 'openai-responses');
  assert.deepEqual(dsh.models[0].efforts, ['low', 'high']);
  assert.equal(dsh.models[0].name, 'DeepSeek Flash');
  assert.equal(dsh.models[0].contextWindow, 1000000);
  const oc = find(res, 'opencode')!;
  assert.equal(oc.type, 'anthropic');
  assert.equal(oc.models[0].contextWindow, 200000);
  assert.equal(oc.models[0].maxOutput, 8192);
  assert.equal(oc.models[0].name, 'X');
});

test('dsh: the key may come from a named environment variable', () => {
  makeDb([{ id: 'd', app: 'dsh', name: 'Env key', config: { baseURL: 'https://dsh2.example/v1', apiKeyEnv: 'DSH_TEST_KEY' } }]);
  assert.equal(find(previewImport(reg), 'dsh')!.hasKey, false);
  process.env.DSH_TEST_KEY = 'sk-from-env-SECRET';
  const res = previewImport(reg);
  assert.equal(find(res, 'dsh')!.hasKey, true);
  assert.ok(!JSON.stringify(res).includes('SECRET'));
});

test('duplicates (same type, URL ignoring case/trailing slash, and key) merge their models and apps', () => {
  makeDb([
    { id: 'a', app: 'claude', name: 'One', config: { env: { ANTHROPIC_BASE_URL: 'https://relay.example/anthropic', ANTHROPIC_AUTH_TOKEN: 'sk-same', ANTHROPIC_MODEL: 'model-a' } } },
    { id: 'b', app: 'claude-desktop', name: 'Two', config: { env: { ANTHROPIC_BASE_URL: 'https://RELAY.example/anthropic/', ANTHROPIC_AUTH_TOKEN: 'sk-same', ANTHROPIC_MODEL: 'model-b', EXTRA: 'e' } } },
    { id: 'c', app: 'claude', name: 'Three', config: { env: { ANTHROPIC_BASE_URL: 'https://relay.example/anthropic', ANTHROPIC_AUTH_TOKEN: 'sk-other', ANTHROPIC_MODEL: 'model-c' } } },
  ]);
  const res = previewImport(reg);
  assert.equal(res.candidates.length, 2, 'a different key stays separate');
  const merged = res.candidates.find((c) => c.models.some((m) => m.id === 'model-a'))!;
  assert.deepEqual(merged.models.map((m) => m.id).sort(), ['model-a', 'model-b']);
  assert.equal(merged.app, 'claude+claude-desktop');
  assert.equal(merged.env?.EXTRA, 'e');
  assert.equal(merged.name, 'One');
});

test('a keyless profile is folded into the same endpoint when a keyed one exists', () => {
  makeDb([
    { id: 'g1', app: 'gemini', name: 'Gem keyless', config: { env: { GOOGLE_GEMINI_BASE_URL: 'https://gem.example', GEMINI_MODEL: 'gemini-4-neon' } } },
    { id: 'g2', app: 'gemini', name: 'Gem keyed', config: { env: { GOOGLE_GEMINI_BASE_URL: 'https://gem.example', GEMINI_API_KEY: 'gk-SECRET', GEMINI_MODEL: 'gemini-4-carbon' } } },
    { id: 'g3', app: 'gemini', name: 'Lonely keyless', config: { env: { GOOGLE_GEMINI_BASE_URL: 'https://other.example' } } },
  ]);
  const res = previewImport(reg);
  assert.equal(res.candidates.length, 2);
  const keyed = res.candidates.find((c) => c.hasKey)!;
  assert.equal(keyed.type, 'gemini');
  assert.deepEqual(keyed.models.map((m) => m.id).sort(), ['gemini-4-carbon', 'gemini-4-neon']);
  const lonely = res.candidates.find((c) => !c.hasKey)!;
  assert.equal(lonely.baseUrl, 'https://other.example');
});

test('applyImport creates providers that carry the keys, only for selected, not-yet-imported candidates', () => {
  makeDb(ROWS);
  const preview = previewImport(reg);
  const claude = find(preview, 'claude')!;
  const kimi = find(preview, 'kimi')!;
  const created = applyImport(reg, [claude.key, kimi.key, 'not-a-real-key']);
  assert.equal(created.length, 2);
  const pc = created.find((p) => p.sourceRef === 'claude')!;
  assert.equal(pc.apiKey, 'sk-claude-SECRET');
  assert.equal(pc.baseUrl, 'https://relay.example/anthropic');
  assert.equal(pc.type, 'anthropic');
  assert.equal(pc.source, 'cc-switch');
  assert.equal(pc.runner, 'builtin');
  assert.equal(pc.defaultModel, 'claude-opus-5-5');
  assert.equal(pc.env?.API_TIMEOUT_MS, '600000');
  assert.equal(pc.models.find((m) => m.id === 'claude-opus-5-5')?.contextWindow, 1_000_000);
  assert.equal(created.find((p) => p.sourceRef === 'kimi')!.apiKey, 'sk-kimi-SECRET');
  assert.equal(reg.list().length, 2);

  // The registry's public view still hides the keys that were just imported.
  assert.ok(!JSON.stringify(reg.publicList()).includes('SECRET'));

  // They now show as existing, and importing again creates nothing.
  const again = previewImport(reg);
  assert.equal(find(again, 'claude')!.exists, true);
  assert.equal(find(again, 'kimi')!.exists, true);
  assert.equal(find(again, 'codex')!.exists, false);
  assert.deepEqual(applyImport(reg, [claude.key, kimi.key]), []);
  assert.equal(reg.list().length, 2);
});

test('applyImport: environment candidates are imported as user providers', () => {
  process.env.DEEPSEEK_API_KEY = 'sk-ds-ENVSECRET';
  const env = previewImport(reg).candidates.find((c) => c.app === 'env')!;
  assert.equal(env.name, 'DeepSeek');
  assert.deepEqual(
    env.models.map((m) => m.id),
    ['deepseek-flash', 'deepseek-v4-pro'],
  );
  const [p] = applyImport(reg, [env.key]);
  assert.equal(p.source, 'user');
  assert.equal(p.apiKey, 'sk-ds-ENVSECRET');
  assert.equal(p.baseUrl, 'https://api.deepseek.com');
});

// ───────────── what a profile says must be what arrives here ─────────────
//
// Each of these is something a real set of CC Switch profiles had and an import got wrong: the
// user opened the model picker and it did not show what they had set up.

test('Codex: the protocol is the one CC Switch names for the endpoint, not what Codex sends to CC Switch', () => {
  // CC Switch translates for Codex: the profile says `wire_api = "responses"` (what Codex speaks)
  // while the endpoint behind it speaks Chat Completions, or Anthropic Messages.
  makeDb([
    codexRow('a', 'chat-only relay', { base: 'https://chat.example', key: 'sk-a-SECRET', model: 'gpt-6.1-sol', format: 'openai_chat' }),
    codexRow('b', 'anthropic relay', { base: 'https://anth.example', key: 'sk-b-SECRET', model: 'deepseek-v4.1-flash', format: 'anthropic' }),
    codexRow('c', 'plain relay', { base: 'https://resp.example', key: 'sk-c-SECRET', model: 'gpt-6.1-sol', format: 'openai_responses' }),
    codexRow('d', 'no format, chat wire', { base: 'https://old.example', key: 'sk-d-SECRET', model: 'm', wire: 'chat' }),
  ]);
  const byName = Object.fromEntries(previewImport(reg).candidates.map((c) => [c.name, c.type]));
  assert.deepEqual(byName, { 'chat-only relay': 'openai-chat', 'anthropic relay': 'anthropic', 'plain relay': 'openai-responses', 'no format, chat wire': 'openai-chat' });
});

test('Codex: the context size and reasoning level set for the model win over the list beside them', () => {
  makeDb([
    codexRow('a', 'Relay', {
      base: 'https://relay.example',
      key: 'sk-a-SECRET',
      model: 'gpt-6.1-sol',
      ctx: 1_000_000,
      effort: 'ultra',
      catalog: [
        { model: 'gpt-6.1-sol', contextWindow: 272_000, reasoningLevels: ['low', 'medium', 'high', 'xhigh', 'max'] },
        { model: 'gpt-6-astra', contextWindow: 272_000, reasoningLevels: ['low', 'medium', 'high'] },
      ],
    }),
    codexRow('b', 'Quiet', { base: 'https://quiet.example', key: 'sk-b-SECRET', model: 'gpt-6-astra', effort: 'none', catalog: [{ model: 'gpt-6-astra', contextWindow: 272_000, reasoningLevels: ['low', 'medium', 'high'] }] }),
    codexRow('c', 'Bare', { base: 'https://bare.example', key: 'sk-c-SECRET', model: 'gpt-5.6-sol', ctx: 1_000_000, effort: 'ultra' }),
  ]);
  const pre = previewImport(reg);
  const relay = pre.candidates.find((c) => c.name === 'Relay')!;
  assert.deepEqual(
    relay.models.map((m) => [m.id, m.contextWindow, m.defaultEffort, m.efforts?.join('/')]),
    [
      ['gpt-6.1-sol', 1_000_000, 'ultra', 'low/medium/high/xhigh/max/ultra'],
      ['gpt-6-astra', 272_000, undefined, 'low/medium/high'],
    ],
    'only the model the profile runs takes what the profile sets',
  );
  assert.deepEqual(pre.candidates.find((c) => c.name === 'Quiet')!.models[0].efforts, ['none', 'low', 'medium', 'high'], 'a level is put where it belongs');
  // Once imported — where the levels of a model without a list come from our own tables — the level is still there.
  const made = applyImport(reg, pre.candidates.map((c) => c.key));
  const bare = made.find((p) => p.name === 'Bare')!.models[0];
  assert.equal(bare.contextWindow, 1_000_000);
  assert.equal(bare.defaultEffort, 'ultra');
  assert.ok(bare.efforts!.includes('ultra') && bare.efforts!.includes('high'), `ultra joins the known levels: ${bare.efforts}`);
  assert.equal(made.find((p) => p.name === 'Relay')!.models[0].defaultEffort, 'ultra');
  assert.equal(made.find((p) => p.name === 'Quiet')!.models[0].defaultEffort, 'none');
});

test('dsh: a key written under `options` is a key; a reference to an environment variable is followed', () => {
  makeDb([
    { id: 'd1', app: 'dsh', name: 'one', config: { apiKeyEnv: 'UNSET_VARIABLE', api: 'openai-responses', baseURL: 'https://ds.example', options: { baseURL: 'https://ds.example', apiKey: 'sk-ds-one-SECRET', headers: {} }, models: { 'deepseek-v4.1-flash': { id: 'deepseek-v4.1-flash', limit: { context: 1_000_000 } } } } },
    { id: 'd2', app: 'dsh', name: 'two', config: { api: 'anthropic-messages', baseURL: 'https://ds2.example', options: { apiKey: '{env:DSH_TEST_KEY}' } } },
  ]);
  const before = previewImport(reg);
  assert.deepEqual(
    before.candidates.map((c) => [c.name, c.type, c.hasKey]),
    [
      ['one', 'openai-responses', true],
      ['two', 'anthropic', false],
    ],
  );
  process.env.DSH_TEST_KEY = 'sk-ds-two-SECRET';
  const pre = previewImport(reg);
  assert.ok(pre.candidates.every((c) => c.hasKey));
  assert.ok(!JSON.stringify(pre).includes('SECRET'));
  const made = applyImport(reg, pre.candidates.map((c) => c.key));
  assert.deepEqual(made.map((p) => p.apiKey).sort(), ['sk-ds-one-SECRET', 'sk-ds-two-SECRET']);
});

test('one endpoint and key under several profiles: one entry, with the name most of them carry and every model', () => {
  const callai = { base: 'https://sub.example/v1', key: 'sk-shared-SECRET' };
  makeDb([
    codexRow('a', 'default', { ...callai, model: 'gpt-5.6-sol', ctx: 1_000_000, effort: 'ultra' }),
    codexRow('b', 'callai', { ...callai, model: 'gpt-6-astra', ctx: 1_000_000, catalog: [{ model: 'gpt-6-astra', contextWindow: 272_000 }, { model: 'gpt-6.1-sol', contextWindow: 272_000 }] }),
    { id: 'c', app: 'opencode', name: 'callai', config: { npm: '@ai-sdk/openai', options: { baseURL: 'https://sub.example/v1', apiKey: 'sk-shared-SECRET' }, models: { 'gpt-6.1-sol': { name: 'gpt-6.1-sol', limit: { context: 900_000, output: 128_000 } } } } },
    // The same relay with another key is another entry: its models are not this key's models.
    { id: 'd', app: 'dsh', name: 'callai', config: { api: 'openai-responses', baseURL: 'https://sub.example/v1', options: { apiKey: 'sk-other-SECRET' }, models: { 'deepseek-v4.1-flash': { id: 'deepseek-v4.1-flash' } } } },
    // And one without any key cannot be folded into either of two.
    { id: 'e', app: 'opencode', name: 'keyless', config: { npm: '@ai-sdk/openai', options: { baseURL: 'https://sub.example/v1' }, models: { 'model-x': {} } } },
  ]);
  const pre = previewImport(reg);
  assert.equal(pre.candidates.length, 3);
  const shared = pre.candidates.find((c) => c.app === 'codex+opencode')!;
  assert.equal(shared.name, 'callai', 'not the placeholder name of the profile that happened to come first');
  assert.deepEqual(
    shared.models.map((m) => [m.id, m.contextWindow, m.defaultEffort]),
    [
      ['gpt-5.6-sol', 1_000_000, 'ultra'],
      ['gpt-6-astra', 1_000_000, undefined],
      ['gpt-6.1-sol', 272_000, undefined],
    ],
    'each profile’s own setting lands on its own model; a model listed twice keeps its first listing',
  );
  assert.equal(shared.models.find((m) => m.id === 'gpt-6.1-sol')!.maxOutput, 128_000, 'the second listing fills what the first left out');
  assert.equal(shared.defaultModel, 'gpt-5.6-sol');
  const other = pre.candidates.find((c) => c.app === 'dsh')!;
  assert.deepEqual([other.hasKey, other.models.map((m) => m.id)], [true, ['deepseek-v4.1-flash']]);
  const keyless = pre.candidates.find((c) => !c.hasKey)!;
  assert.deepEqual(keyless.models.map((m) => m.id), ['model-x']);
  assert.ok(!shared.models.some((m) => m.id === 'model-x') && !other.models.some((m) => m.id === 'model-x'));
});

test('Claude: the names given to models and Claude Desktop’s “1M” switch are kept', () => {
  makeDb([
    { id: 'a', app: 'claude', name: 'Relay', config: { env: { ANTHROPIC_BASE_URL: 'https://c.example', ANTHROPIC_AUTH_TOKEN: 'sk-c-SECRET', ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_OPUS_MODEL_NAME: 'Opus 5.5', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-opus-5-5[1M]', ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME: 'Opus 5.5' } } },
    { id: 'b', app: 'claude', name: 'Bare', config: { env: { ANTHROPIC_BASE_URL: 'https://d.example/v1', ANTHROPIC_AUTH_TOKEN: 'sk-d-SECRET' } } },
    {
      id: 'c',
      app: 'claude-desktop',
      name: 'Bare',
      config: { env: { ANTHROPIC_BASE_URL: 'https://d.example', ANTHROPIC_AUTH_TOKEN: 'sk-d-SECRET' } },
      meta: { apiFormat: 'anthropic', claudeDesktopModelRoutes: { 'claude-opus-5-5': { model: 'claude-opus-5-5', labelOverride: 'Opus 5.5', supports1m: true }, 'claude-haiku-4-5': { model: 'claude-haiku-4-5', supports1m: false } } },
    },
  ]);
  const pre = previewImport(reg);
  const relay = pre.candidates.find((c) => c.name === 'Relay')!;
  assert.deepEqual(relay.models, [{ id: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 1_000_000 }]);
  const bare = pre.candidates.find((c) => c.name === 'Bare')!;
  assert.equal(bare.app, 'claude+claude-desktop');
  assert.deepEqual(bare.models, [{ id: 'claude-opus-5-5', name: 'Opus 5.5', contextWindow: 1_000_000 }, { id: 'claude-haiku-4-5' }]);
  assert.equal(bare.defaultModel, 'claude-opus-5-5', 'the first profile named no model: the entry still starts with one');
  const made = applyImport(reg, [relay.key]);
  assert.equal(made[0].models[0].name, 'Opus 5.5', 'the user’s name for the model is the one shown');
});

test('an entry brought in earlier that no longer says what CC Switch says can be brought in line, in place', () => {
  const row = (ctx: number, effort: string, models: string[]) => codexRow('a', 'Relay', { base: 'https://relay.example', key: 'sk-a-SECRET', model: models[0], ctx, effort, catalog: models.map((model) => ({ model, contextWindow: 272_000, reasoningLevels: ['low', 'high', 'ultra'] })) });
  makeDb([row(272_000, 'high', ['gpt-6.1-sol', 'gpt-6-astra'])]);
  const first = previewImport(reg).candidates[0];
  assert.deepEqual([first.exists, first.differs], [false, undefined]);
  const [p] = applyImport(reg, [first.key]);
  reg.update(p.id, { models: p.models.map((m) => (m.id === 'gpt-6-astra' ? { ...m, hidden: true } : m)) });
  const same = previewImport(reg).candidates[0];
  assert.deepEqual([same.exists, same.differs], [true, undefined], 'hiding a model here is not a difference from CC Switch');
  assert.deepEqual(applyImport(reg, [same.key]), [], 'nothing to do');

  // The profile is edited in CC Switch.
  makeDb([row(1_000_000, 'ultra', ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol'])]);
  const changed = previewImport(reg).candidates[0];
  assert.deepEqual([changed.exists, changed.differs], [true, true]);
  const [updated] = applyImport(reg, [changed.key]);
  assert.equal(updated.id, p.id, 'the same entry: conversations that use it keep pointing at it');
  assert.equal(reg.list().length, 1);
  assert.deepEqual(
    updated.models.map((m) => [m.id, m.contextWindow, m.defaultEffort, !!m.hidden]),
    [
      ['gpt-6.1-sol', 1_000_000, 'ultra', false],
      ['gpt-6-astra', 272_000, 'high', true],
      ['gpt-6-sol', 272_000, 'high', false],
    ],
  );
  assert.equal(updated.apiKey, 'sk-a-SECRET');
  assert.equal(previewImport(reg).candidates[0].differs, undefined);
});

test('reimport and refresh keep only genuine model edits and preserve custom models', async () => {
  const profile = (output: number): Row => ({
    id: 'op', app: 'opencode', name: 'Relay',
    config: { npm: '@ai-sdk/openai-compatible', options: { baseURL: 'https://relay.example' }, models: {
      'relay-model': { name: 'Catalogue', limit: { context: 64000, output } },
      'second-model': { limit: { context: 32000 } },
    } },
  });
  makeDb([profile(4096)]);
  const [{ key }] = previewImport(reg).candidates;
  const [p] = applyImport(reg, [key]);
  reg.update(p.id, { models: [{ ...p.models[0], name: 'Mine', hidden: true }, p.models[1], { id: 'custom-model', custom: true }] });
  assert.equal(previewImport(reg).candidates[0].differs, undefined, 'local overrides alone do not request a reimport');
  makeDb([profile(8192)]);
  const [updated] = applyImport(reg, [key]);
  assert.equal(updated.models[0].maxOutput, 8192);
  assert.deepEqual(updated.models[0].edited, ['name']);
  assert.equal(updated.models[1].edited, undefined);
  assert.deepEqual(applyImport(reg, [key]), [], 'a second import is a no-op');
  reg.setLister(async () => [{ id: 'relay-model', name: 'Fresh', contextWindow: 128000, maxOutput: 16384 }]);
  const refreshed = await reg.refreshModels(p.id);
  assert.deepEqual(refreshed.models.map((m) => m.id), ['relay-model', 'custom-model']);
  const [m] = refreshed.models;
  assert.deepEqual([m.name, m.hidden, m.contextWindow, m.maxOutput], ['Mine', true, 128000, 16384]);
});

test('an entry made by hand for the same endpoint is never changed by an import', () => {
  makeDb([codexRow('a', 'Relay', { base: 'https://relay.example', key: 'sk-a-SECRET', model: 'gpt-6.1-sol' })]);
  const mine = reg.create({ name: 'My own name', type: 'openai-responses', baseUrl: 'https://relay.example/v1/', apiKey: 'sk-a-SECRET', models: [{ id: 'something-else' }] });
  const c = previewImport(reg).candidates[0];
  assert.deepEqual([c.exists, c.differs], [true, undefined]);
  assert.deepEqual(applyImport(reg, [c.key]), []);
  assert.deepEqual([reg.get(mine.id)!.name, reg.get(mine.id)!.models.map((m) => m.id)], ['My own name', ['something-else']]);
});

test('an entry brought in under the wrong protocol is that same entry once the protocol is known', () => {
  // What an earlier import made of a Codex profile whose endpoint speaks Chat Completions.
  const old = reg.create({ name: 'yi', type: 'openai-responses', baseUrl: 'https://yi.example', apiKey: 'sk-yi-SECRET', models: [{ id: 'gpt-6.1-sol' }], defaultModel: 'gpt-6.1-sol', source: 'cc-switch', sourceRef: 'codex' });
  // …and of one whose endpoint is set up twice: the entry is the Responses one, the Anthropic one is new.
  const both = reg.create({ name: 'po', type: 'openai-responses', baseUrl: 'https://po.example', apiKey: 'sk-po-SECRET', models: [{ id: 'deepseek-v4.1-flash' }], defaultModel: 'deepseek-v4.1-flash', source: 'cc-switch', sourceRef: 'codex' });
  makeDb([
    codexRow('a', 'yi', { base: 'https://yi.example', key: 'sk-yi-SECRET', model: 'gpt-6.1-sol', format: 'openai_chat' }),
    codexRow('b', 'po', { base: 'https://po.example', key: 'sk-po-SECRET', model: 'deepseek-v4.1-flash', format: 'anthropic' }),
    { id: 'c', app: 'dsh', name: 'po', config: { api: 'openai-responses', baseURL: 'https://po.example', options: { apiKey: 'sk-po-SECRET' }, models: { 'deepseek-v4.1-flash': { id: 'deepseek-v4.1-flash' } } } },
  ]);
  const pre = previewImport(reg);
  const state = Object.fromEntries(pre.candidates.map((c) => [`${c.name}/${c.type}`, [c.exists, !!c.differs]]));
  assert.deepEqual(state, { 'yi/openai-chat': [true, true], 'po/anthropic': [false, false], 'po/openai-responses': [true, false] });
  const done = applyImport(reg, pre.candidates.map((c) => c.key));
  assert.equal(done.length, 2);
  assert.deepEqual([reg.get(old.id)!.type, reg.get(old.id)!.apiKey], ['openai-chat', 'sk-yi-SECRET'], 'retyped in place');
  assert.equal(reg.get(both.id)!.type, 'openai-responses', 'left as it is');
  assert.deepEqual(reg.list().map((p) => `${p.name}/${p.type}`).sort(), ['po/anthropic', 'po/openai-responses', 'yi/openai-chat']);
});

test('the profile in use in CC Switch is known, once it is here', () => {
  makeDb([
    codexRow('a', 'first', { base: 'https://one.example', key: 'sk-1-SECRET', model: 'gpt-6.1-sol', current: false }),
    codexRow('b', 'in use', { base: 'https://two.example', key: 'sk-2-SECRET', model: 'kimi-k3.1-pro', effort: 'high', current: true }),
    { id: 'off', app: 'claude', name: 'Official', category: 'official', config: { env: {} }, current: true },
  ]);
  const pre = previewImport(reg);
  assert.deepEqual(pre.candidates.map((c) => [c.name, !!c.current]), [['first', false], ['in use', true]]);
  assert.equal(currentInCcSwitch(reg), undefined, 'not imported yet');
  const made = applyImport(reg, pre.candidates.map((c) => c.key));
  assert.deepEqual(currentInCcSwitch(reg), { providerId: made.find((p) => p.name === 'in use')!.id, modelId: 'kimi-k3.1-pro' });
  // A database of an older CC Switch has no such column: nothing is in use, nothing breaks.
  makeDb([codexRow('a', 'first', { base: 'https://one.example', key: 'sk-1-SECRET', model: 'gpt-6.1-sol' })]);
  assert.equal(currentInCcSwitch(reg), undefined);
  assert.equal(previewImport(reg).candidates[0].current, undefined);
});

test('candidate keys are stable across calls and differ per endpoint/key', () => {
  makeDb(ROWS);
  const a = previewImport(reg).candidates.map((c) => c.key);
  const b = previewImport(reg).candidates.map((c) => c.key);
  assert.deepEqual(a, b);
  assert.equal(new Set(a).size, a.length);
});

test('a database that is not SQLite is reported as an error rather than thrown', () => {
  fs.writeFileSync(dbFile, 'this is not a database');
  const res = previewImport(reg);
  assert.equal(res.found, true);
  assert.ok(res.error && res.error.length > 0);
  assert.deepEqual(res.candidates, []);
});

test('a database without a providers table is reported as an error', () => {
  const db = new DatabaseSync(dbFile);
  db.exec('create table other (x integer)');
  db.close();
  const res = previewImport(reg);
  assert.equal(res.found, true);
  assert.match(res.error ?? '', /providers/);
});
