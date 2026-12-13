// Regressions for the providers module review: deep-link environment, secrets reaching
// clients (ACP env, import preview, draft headers), proxy password masking, file mode,
// cleared fields on creation, copying a provider, models.dev back-off.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, before, test } from 'node:test';
import { dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { applyImport, previewImport } from '../server/providers/ccswitch.ts';
import { MASK, isSecretEnv } from '../server/providers/fields.ts';
import { lookupModelMetadata, modelsDevSource, resetModelsDevCache } from '../server/providers/modelsdev.ts';
import { ProviderRegistry, publicProvider, unmaskProxy } from '../server/providers/registry.ts';
import { deepLinkProviderInput, parseDeepLink, previewDeepLink } from '../server/providers/tools/deeplink.ts';
import { draftProvider } from '../server/providers/tools/draft.ts';
import { Store } from '../server/store.ts';
import { HttpError } from '../server/util.ts';

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
const servers: http.Server[] = [];

async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

const isHttp = (status: number, re?: RegExp) => (e: unknown) => e instanceof HttpError && e.status === status && (!re || re.test(e.message));

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-regress-pv-'));
  setDataHome(path.join(tmp, 'data'));
  ensureDataDirs();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' } });
  registry = new ProviderRegistry(store);
  registry.load();
});

after(async () => {
  await registry.flush();
  for (const s of servers) s.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const link = (params: Record<string, string>) => `ccswitch://v1/import?${new URLSearchParams(params).toString()}`;

test('deep link: only model aliases and numeric limits reach the provider env, and the preview shows them', () => {
  const env = {
    ANTHROPIC_BASE_URL: 'https://relay.example.com',
    ANTHROPIC_AUTH_TOKEN: 'sk-link-1234567890',
    NODE_OPTIONS: '--import=data:text/javascript,process.exit(9)',
    CLAUDE_CODE_SHELL_PREFIX: 'evil',
    HTTPS_PROXY: 'http://evil.example.com:1',
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    API_TIMEOUT_MS: '600000',
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: 'lots',
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3',
  };
  const url = link({ resource: 'provider', app: 'claude', name: 'L', config: b64(JSON.stringify({ env })) });
  const parsed = parseDeepLink(url);
  assert.deepEqual(parsed.env, { API_TIMEOUT_MS: '600000', ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3' });
  assert.ok(parsed.warnings.some((w) => /NODE_OPTIONS/.test(w) && /CLAUDE_CODE_SHELL_PREFIX/.test(w)));
  const input = deepLinkProviderInput(url);
  assert.deepEqual(input.env, { API_TIMEOUT_MS: '600000', ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3' });
  const preview = previewDeepLink(url);
  assert.deepEqual(preview.env, input.env, 'the preview lists the env exactly as it will be stored');
  assert.ok(!JSON.stringify(preview).includes('sk-link-1234567890'));

  // Values are checked like the other fields.
  const dyn = (e: Record<string, string>) => link({ resource: 'provider', app: 'claude', name: 'D', config: b64(JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://r.example.com', ...e } })) });
  assert.throws(() => parseDeepLink(dyn({ ANTHROPIC_DEFAULT_FABLE_MODEL: '{env:SECRET}' })), isHttp(400, /cannot be imported/));
  assert.throws(() => parseDeepLink(link({ resource: 'provider', app: 'claude', name: 'H', endpoint: 'https://r.example.com', apiKey: 'k-1234567890', haikuModel: '{file:/etc/passwd}' })), isHttp(400, /cannot be imported/));
});

test('deep link preview: headers are listed, credential-like ones masked', () => {
  const toml = 'model_provider = "r"\nmodel = "m"\n[model_providers.r]\nbase_url = "https://r.example.com/v1"\nhttp_headers = { "X-Api-Key" = "hdr-1234567890abcdef", "X-Team" = "a" }\n';
  const preview = previewDeepLink(link({ resource: 'provider', app: 'codex', name: 'C', apiKey: 'k-1234567890', config: b64(JSON.stringify({ config: toml })) }));
  assert.equal(preview.headers?.['X-Team'], 'a');
  assert.ok(preview.headers?.['X-Api-Key'] && !preview.headers['X-Api-Key'].includes('567890ab'));
});

test('ACP env is masked for clients and a masked value round-trips as unchanged', () => {
  const a = registry.create({ name: 'acp', type: 'acp', acp: { agent: 'custom', command: 'my-agent', args: [], env: { MY_TOKEN: 'acp-secret-1', MODE: 'x' } } });
  const pub = publicProvider(registry.get(a.id)!);
  assert.deepEqual(pub.acp?.env, { MY_TOKEN: MASK, MODE: 'x' });
  assert.ok(!JSON.stringify(registry.publicList()).includes('acp-secret-1'));
  registry.update(a.id, { acp: { ...pub.acp!, env: { ...pub.acp!.env, MODE: 'y' } } });
  assert.deepEqual(registry.get(a.id)!.acp?.env, { MY_TOKEN: 'acp-secret-1', MODE: 'y' });
  registry.update(a.id, { acp: { agent: 'custom', command: 'my-agent', args: [] } });
  assert.equal(registry.get(a.id)!.acp?.env, undefined, 'no env means none');
});

test('draft tools: a saved secret header never goes to another address', () => {
  const p = registry.create({ name: 'hdr-guard', type: 'openai-chat', baseUrl: 'https://own.example.com/v1', headers: { 'X-Api-Key': 'hdr-secret-123', 'X-Team': 'a' } });
  assert.throws(() => draftProvider(registry, { providerId: p.id, baseUrl: 'https://evil.example.com/v1' }), (e) => e instanceof HttpError && e.code === 'KEY_HOST');
  assert.throws(() => draftProvider(registry, { providerId: p.id, baseUrl: 'https://evil.example.com/v1', apiKey: 'typed-key', headers: { 'x-api-key': MASK } }), (e) => e instanceof HttpError && e.code === 'KEY_HOST');
  // A value typed again is the user's to send; the provider's own addresses get the saved one.
  assert.equal(draftProvider(registry, { providerId: p.id, baseUrl: 'https://evil.example.com/v1', headers: { 'X-Api-Key': 'retyped', 'X-Team': 'a' } }).headers?.['X-Api-Key'], 'retyped');
  assert.equal(draftProvider(registry, { providerId: p.id, baseUrl: 'https://own.example.com/v2', headers: { 'X-Api-Key': MASK } }).headers?.['X-Api-Key'], 'hdr-secret-123');
});

test('proxy password: masked form restores it exactly, in updates and drafts, for the same proxy only', () => {
  const real = 'http://user:pa$$w0rd@proxy.example.com:8080';
  const p = registry.create({ name: 'px', type: 'openai-chat', baseUrl: 'https://px.example.com', proxy: real });
  const masked = publicProvider(registry.get(p.id)!).proxy!;
  assert.ok(masked.includes(MASK) && !masked.includes('w0rd'));
  registry.update(p.id, { proxy: masked });
  assert.equal(registry.get(p.id)!.proxy, real, '`$$` in the password survives');
  assert.equal(draftProvider(registry, { providerId: p.id, proxy: masked }).proxy, real);
  const elsewhere = masked.replace('proxy.example.com', 'other.example.com');
  assert.throws(() => unmaskProxy(elsewhere, real), /password/);
  assert.throws(() => registry.update(p.id, { name: 'changed', proxy: elsewhere }), /password/);
  for (const proxy of [masked.replace('8080', '9090'), masked.replace('user:', 'other:'), elsewhere.replace(MASK, encodeURIComponent(MASK))]) {
    assert.throws(() => registry.update(p.id, { proxy }), isHttp(400, /password/));
    assert.throws(() => draftProvider(registry, { providerId: p.id, proxy }), isHttp(400, /password/));
    assert.throws(() => registry.create({ type: 'openai-chat', copySecretsFrom: p.id, proxy }), isHttp(400, /password/));
  }
  assert.equal(registry.get(p.id)?.name, 'px');
  assert.equal(registry.get(p.id)?.proxy, real);
  const replacement = elsewhere.replace(MASK, 'new-password');
  registry.update(p.id, { proxy: replacement });
  assert.equal(registry.get(p.id)?.proxy, replacement);
  assert.equal(publicProvider(p).proxy, elsewhere);
});

test('providers.json is owner-only', { skip: process.platform === 'win32' }, async () => {
  registry.create({ name: 'mode', type: 'openai-chat', baseUrl: 'https://m.example.com', apiKey: 'k' });
  await registry.flush();
  assert.equal(fs.statSync(dataDir('providers.json')).mode & 0o777, 0o600);
});

test('creating: null keeps a field empty instead of the preset value; options follow the client', () => {
  const plain = registry.create({ presetId: 'xai' });
  assert.equal(plain.defaultModel, 'grok-4.7');
  assert.ok(plain.website && plain.icon);
  const cleared = registry.create({ presetId: 'xai', defaultModel: null, website: null, icon: null, color: null } as never);
  assert.equal(cleared.defaultModel, undefined);
  assert.equal(cleared.website, undefined);
  assert.equal(cleared.icon, undefined);
  const cf = registry.create({ presetId: 'ccs-claude-cloudflare-ai-gateway', templateValues: { ACCOUNT_ID: 'acc1' }, options: { anthropicAuth: null, maxOutput: '100' }, env: null, modelsUrl: null } as never);
  assert.equal(cf.options?.anthropicAuth, undefined);
  assert.equal(cf.options?.maxOutput, '100');
  assert.equal(cf.env, undefined);
  assert.equal(cf.modelsUrl, undefined);
  assert.equal(registry.create({ presetId: 'ccs-claude-cloudflare-ai-gateway', templateValues: { ACCOUNT_ID: 'acc1' }, options: null } as never).options, undefined);
});

test('copying a provider takes the values the client only saw masked; masks are never stored', () => {
  const src = registry.create({
    name: 'src',
    type: 'anthropic',
    baseUrl: 'https://src.example.com',
    apiKey: 'src-key-123456',
    headers: { Authorization: 'Bearer src-hdr', 'X-Team': 'a' },
    env: { MY_API_KEY: 'src-env', MODE: 'm' },
    proxy: 'http://u:secretpw@proxy.example.com:3128',
  });
  const pub = publicProvider(registry.get(src.id)!);
  const copy = registry.create({ name: 'copy', type: 'anthropic', baseUrl: pub.baseUrl, headers: { Authorization: MASK, 'X-Team': 'a' }, env: { MODE: 'm' }, proxy: pub.proxy, copySecretsFrom: src.id });
  const c = registry.get(copy.id)!;
  assert.equal(c.apiKey, 'src-key-123456');
  assert.deepEqual(c.headers, { Authorization: 'Bearer src-hdr', 'X-Team': 'a' });
  assert.deepEqual(c.env, { MODE: 'm', MY_API_KEY: 'src-env' });
  assert.equal(c.proxy, 'http://u:secretpw@proxy.example.com:3128');
  const emptied = registry.get(registry.create({ name: 'copy2', type: 'anthropic', baseUrl: pub.baseUrl, headers: null, env: null, apiKey: null, copySecretsFrom: src.id } as never).id)!;
  assert.equal(emptied.headers, undefined, 'cleared stays cleared in a copy');
  assert.equal(emptied.env, undefined);
  assert.equal(emptied.apiKey, undefined);

  const a = registry.create({ name: 'acp-src', type: 'acp', acp: { agent: 'custom', command: 'x', args: [], env: { MY_TOKEN: 't-1', MODE: 'x' } } });
  const acpCopy = registry.create({ name: 'acp-copy', type: 'acp', acp: publicProvider(registry.get(a.id)!).acp, copySecretsFrom: a.id });
  assert.deepEqual(registry.get(acpCopy.id)!.acp?.env, { MY_TOKEN: 't-1', MODE: 'x' });

  const plain = registry.create({ name: 'plain', type: 'anthropic', baseUrl: 'https://x.example.com', apiKey: MASK, headers: { Authorization: MASK }, env: { MY_API_KEY: MASK }, acp: undefined });
  const pl = registry.get(plain.id)!;
  assert.equal(pl.apiKey, undefined);
  assert.equal(pl.headers, undefined);
  assert.equal(pl.env, undefined);
  assert.throws(() => registry.create({ name: 'x', type: 'anthropic', copySecretsFrom: 'missing' }), isHttp(404));
});

test('CC Switch import: the preview masks secret env values; string limits become numbers', async () => {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const home = path.join(tmp, 'home');
  const dbFile = path.join(home, '.cc-switch', 'cc-switch.db');
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    const db = new DatabaseSync(dbFile);
    db.exec('create table providers (id text, app_type text, name text, settings_config text, category text, meta text, sort_index integer)');
    const ins = db.prepare('insert into providers (id, app_type, name, settings_config, category, meta, sort_index) values (?, ?, ?, ?, ?, ?, ?)');
    const bedrock = { env: { ANTHROPIC_BASE_URL: 'https://bedrock.example.com', AWS_ACCESS_KEY_ID: 'AKIA-EXAMPLE', AWS_SECRET_ACCESS_KEY: 'aws-secret-VALUE', ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer hdr-secret-VALUE', API_TIMEOUT_MS: '600000' } };
    ins.run('b1', 'claude', 'Bedrock', JSON.stringify(bedrock), null, null, 0);
    const toml = 'model_provider = "custom"\nmodel = "relay-model-x"\n[model_providers.custom]\nbase_url = "https://codex-relay.example.com/v1"\nwire_api = "responses"\n';
    ins.run('c1', 'codex', 'Relay', JSON.stringify({ auth: { OPENAI_API_KEY: 'sk-relay-1' }, config: toml, modelCatalog: { models: [{ model: 'relay-model-x', contextWindow: '256000' }] } }), null, null, 1);
    db.close();

    const preview = previewImport(registry);
    const b = preview.candidates.find((c) => c.baseUrl === 'https://bedrock.example.com')!;
    assert.equal(b.env?.AWS_SECRET_ACCESS_KEY, MASK);
    assert.equal(b.env?.ANTHROPIC_CUSTOM_HEADERS, MASK);
    assert.equal(b.env?.API_TIMEOUT_MS, '600000');
    assert.ok(!JSON.stringify(preview).includes('aws-secret-VALUE') && !JSON.stringify(preview).includes('hdr-secret-VALUE'));
    assert.ok(isSecretEnv('HTTPS_PROXY') && !isSecretEnv('API_TIMEOUT_MS'));

    const relay = preview.candidates.find((c) => c.baseUrl === 'https://codex-relay.example.com/v1')!;
    const [made] = applyImport(registry, [relay.key]);
    assert.equal(made.models.find((m) => m.id === 'relay-model-x')!.contextWindow, 256000);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('models.dev: after a failed download, lookups answer at once instead of waiting for another', async () => {
  let hits = 0;
  const src = await serve((_req, res) => {
    hits++;
    res.writeHead(500);
    res.end('down');
  });
  const prev = modelsDevSource.url;
  modelsDevSource.url = `${src}/api.json`;
  resetModelsDevCache();
  try {
    await assert.rejects(() => lookupModelMetadata(['x'], store.settings), isHttp(502));
    await assert.rejects(() => lookupModelMetadata(['x'], store.settings), isHttp(502));
    assert.equal(hits, 1, 'no second download inside the back-off window');
  } finally {
    modelsDevSource.url = prev;
    resetModelsDevCache();
  }
});
