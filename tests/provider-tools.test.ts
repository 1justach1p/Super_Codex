// Provider tooling: speed test, model listing for drafts, connectivity check, deep links,
// template values, full-URL mode, header masking and alternative endpoints.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { ModelInfo, Provider, ProviderType } from '../shared/types.ts';
import { USER_AGENT, modelsUrlFromFullUrl, providerUrls, requestUrl } from '../server/engines/native/protocols/common.ts';
import { listModels } from '../server/engines/native/protocols/index.ts';
import { Router } from '../server/http.ts';
import { dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { MASK } from '../server/providers/fields.ts';
import { modelsDevSource, resetModelsDevCache } from '../server/providers/modelsdev.ts';
import { ProviderRegistry, publicProvider } from '../server/providers/registry.ts';
import { registerProviderToolRoutes } from '../server/providers/routes.ts';
import { checkProvider, shouldRetry, statusFor } from '../server/providers/tools/check.ts';
import { decodeBase64Param, maskKey, parseDeepLink } from '../server/providers/tools/deeplink.ts';
import { buildModelsUrlCandidates } from '../server/providers/tools/modelFetch.ts';
import { sanitizeTimeout, testEndpoints } from '../server/providers/tools/speedtest.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { HttpError } from '../server/util.ts';
import { startMock } from './mock-provider.ts';
import type { Mock } from './mock-provider.ts';

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let router: Router;
let mock: Mock;
const servers: http.Server[] = [];
let fast: string;
let slow: string;
let dead: string;
let lister: string;
let listerHits: string[] = [];
let configHost: string;
let configHits = 0;
let silent: string;

async function serve(handler: http.RequestListener): Promise<string> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-ptools-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' } });
  registry = new ProviderRegistry(store);
  registry.load();
  registry.setLister((p) => listModels(p, store.settings));
  runtime = new Runtime(store, registry, new UsageLog(store));
  router = new Router();
  registerProviderToolRoutes(router, { runtime });
  mock = await startMock();

  fast = await serve((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"no route"}');
  });
  slow = await serve((_req, res) => {
    setTimeout(() => {
      res.writeHead(200);
      res.end('ok');
    }, 3000);
  });
  // A port that was open a moment ago and is closed now: connection refused.
  const tmpSrv = http.createServer();
  await new Promise<void>((r) => tmpSrv.listen(0, '127.0.0.1', () => r()));
  dead = `http://127.0.0.1:${(tmpSrv.address() as AddressInfo).port}`;
  await new Promise<void>((r) => tmpSrv.close(() => r()));
  // Lists models only at the root (`/v1/models`) and at a custom URL, like gateways that put
  // the Anthropic protocol under a sub-path.
  lister = await serve((req, res) => {
    const p = new URL(req.url ?? '/', 'http://x').pathname;
    listerHits.push(`${p}|${req.headers.authorization ?? ''}|${req.headers['x-api-key'] ?? ''}|${req.headers['user-agent'] ?? ''}`);
    if (p === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'root-model', owned_by: 'x' }, { id: 'text-embedding-x' }] }));
    } else if (p === '/custom/list') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ slug: 'slug-model' }, { id: 'id-model' }] }));
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: `no route ${p}` } }));
    }
  });
  configHost = await serve((_req, res) => {
    configHits++;
    res.end('{}');
  });
  // Accepts the connection and never answers.
  silent = await serve(() => {});
});

after(async () => {
  await runtime.shutdown();
  await registry.flush();
  await store.flush();
  await mock.close();
  for (const s of servers) {
    s.closeAllConnections?.();
    await new Promise<void>((r) => s.close(() => r()));
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function call<T = any>(method: string, url: string, body?: unknown): Promise<T> {
  const u = new URL(url, 'http://x');
  const m = router.match(method, u.pathname);
  assert.ok(m, `route ${method} ${u.pathname}`);
  return (await m.route.handler({ body, params: m.params, query: u.searchParams, url: u } as never)) as T;
}

const isHttp = (status: number, re?: RegExp) => (e: unknown) => e instanceof HttpError && e.status === status && (!re || re.test(e.message));

// ───────────── speed test ─────────────

test('speed test: fast, slow and dead endpoints in parallel, input order kept', async () => {
  const started = Date.now();
  const r = await call<any[]>('POST', '/api/provider-tools/speedtest', { urls: [fast, slow, dead, 'ftp://example.com', '  ', 'not a url'], timeoutSecs: 2 });
  assert.equal(r.length, 6);
  assert.equal(r[0].url, fast);
  assert.equal(typeof r[0].latencyMs, 'number');
  assert.equal(r[0].status, 404, 'any HTTP status counts as reachable');
  assert.equal(r[1].latencyMs, null);
  assert.equal(r[1].error, 'Request timed out');
  assert.equal(r[2].latencyMs, null);
  assert.match(r[2].error, /Connection failed|ECONNREFUSED/);
  assert.equal(r[3].error, 'Only http and https URLs can be tested');
  assert.equal(r[4].error, 'URL cannot be empty');
  assert.equal(r[5].error, 'Invalid URL');
  // Warm-up + timed request for the slow one, all URLs in parallel: well under the serial sum.
  assert.ok(Date.now() - started < 7000, `took ${Date.now() - started}ms`);
});

test('speed test: timeout clamping and validation', async () => {
  assert.equal(sanitizeTimeout(1), 2);
  assert.equal(sanitizeTimeout(999), 30);
  assert.equal(sanitizeTimeout(10), 10);
  assert.equal(sanitizeTimeout(undefined), 8);
  assert.deepEqual(await testEndpoints([], { settings: store.settings }), []);
  await assert.rejects(() => call('POST', '/api/provider-tools/speedtest', { urls: 'x' }), isHttp(400));
  await assert.rejects(() => call('POST', '/api/provider-tools/speedtest', { urls: [fast], providerId: 'nope' }), isHttp(404));
});

// ───────────── model listing ─────────────

test('models URL candidates follow CC Switch', () => {
  assert.deepEqual(buildModelsUrlCandidates('https://api.siliconflow.cn'), ['https://api.siliconflow.cn/v1/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://api.example.com/'), ['https://api.example.com/v1/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://api.example.com/v1'), ['https://api.example.com/v1/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://open.bigmodel.cn/api/coding/paas/v4'), ['https://open.bigmodel.cn/api/coding/paas/v4/models', 'https://open.bigmodel.cn/api/coding/paas/v4/v1/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://proxy.example.com/v1/chat/completions', { fullUrl: true }), ['https://proxy.example.com/v1/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://api.deepseek.com/anthropic', { modelsUrl: 'https://api.deepseek.com/models' }), ['https://api.deepseek.com/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://api.siliconflow.cn', { modelsUrl: '   ' }), ['https://api.siliconflow.cn/v1/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://api.deepseek.com/anthropic'), ['https://api.deepseek.com/anthropic/v1/models', 'https://api.deepseek.com/v1/models', 'https://api.deepseek.com/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://dashscope.aliyuncs.com/apps/anthropic'), [
    'https://dashscope.aliyuncs.com/apps/anthropic/v1/models',
    'https://dashscope.aliyuncs.com/v1/models',
    'https://dashscope.aliyuncs.com/models',
    'https://dashscope.aliyuncs.com/compatible-mode/v1/models',
  ]);
  assert.deepEqual(buildModelsUrlCandidates('https://api.z.ai/api/anthropic'), ['https://api.z.ai/api/anthropic/v1/models', 'https://api.z.ai/v1/models', 'https://api.z.ai/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://openrouter.ai/api'), ['https://openrouter.ai/api/v1/models']);
  assert.deepEqual(buildModelsUrlCandidates('https://token.moi.matrixorigin.cn/v1'), ['https://token.moi.matrixorigin.cn/v1/models?type=chat']);
  assert.throws(() => buildModelsUrlCandidates(''));
});

test('draft model listing: OpenAI-style draft, enriched', async () => {
  const models = await call<ModelInfo[]>('POST', '/api/provider-tools/models', { type: 'openai-chat', baseUrl: mock.url, apiKey: 'draft-key', proxy: 'direct' });
  const sol = models.find((m) => m.id === 'gpt-6.2-sol');
  assert.ok(sol, 'listed');
  assert.equal(sol.contextWindow, 1_050_000, 'enriched from the knowledge base');
  assert.equal(sol.family, 'gpt');
});

test('draft model listing: Anthropic sub-path falls back to the stripped root, then modelsUrl wins', async () => {
  listerHits = [];
  const models = await call<ModelInfo[]>('POST', '/api/provider-tools/models', { type: 'anthropic', baseUrl: `${lister}/anthropic`, apiKey: 'sk-sub-path-key', proxy: 'direct', options: { userAgent: 'MyAgent/1.0' } });
  assert.deepEqual(models.map((m) => m.id).sort(), ['root-model', 'text-embedding-x']);
  assert.ok(listerHits.some((h) => h.startsWith('/anthropic/v1/models|')), 'the adapter tried the sub-path first');
  const root = listerHits.find((h) => h.startsWith('/v1/models|'))!;
  assert.ok(root, 'then the stripped root');
  assert.match(root, /MyAgent\/1\.0/, 'custom User-Agent is sent');

  listerHits = [];
  const custom = await call<ModelInfo[]>('POST', '/api/provider-tools/models', { type: 'openai-chat', baseUrl: lister, apiKey: 'k', proxy: 'direct', modelsUrl: `${lister}/custom/list` });
  assert.deepEqual(custom.map((m) => m.id).sort(), ['id-model', 'slug-model']);
  assert.deepEqual(listerHits.map((h) => h.split('|')[0]), ['/custom/list']);
});

test('draft model listing with providerId uses the stored key; errors are readable', async () => {
  const p = registry.create({ name: 'stored', type: 'openai-chat', baseUrl: `${lister}/nothing-here`, apiKey: 'stored-secret-key', proxy: 'direct' });
  listerHits = [];
  await assert.rejects(() => call('POST', '/api/provider-tools/models', { providerId: p.id }), isHttp(502, /not found/i));
  assert.ok(listerHits.length && listerHits.every((h) => h.includes('Bearer stored-secret-key')), 'the stored key is used');
  // A draft override replaces the stored URL; the stored key is still used.
  listerHits = [];
  const models = await call<ModelInfo[]>('POST', '/api/provider-tools/models', { providerId: p.id, type: 'openai-chat', baseUrl: lister });
  assert.ok(models.some((m) => m.id === 'root-model'));
  assert.ok(listerHits.every((h) => h.includes('Bearer stored-secret-key')));
  await assert.rejects(() => call('POST', '/api/provider-tools/models', { type: 'codex', baseUrl: lister }), isHttp(400));
  await assert.rejects(() => call('POST', '/api/provider-tools/models', { type: 'openai-chat', baseUrl: 'file:///etc/passwd' }), isHttp(400));
});

test('model listing sends one User-Agent and explicit draft clears do not fall back to the saved settings', async () => {
  const p = registry.create({ type: 'openai-chat', baseUrl: lister, proxy: 'direct', apiKey: 'test-key',
    headers: { 'User-Agent': 'Header/1' }, modelsUrl: `${lister}/custom/list`, options: { userAgent: 'Chosen/2', fullUrl: 'on' } });
  listerHits = [];
  await registry.refreshModels(p.id);
  assert.deepEqual(listerHits, ['/custom/list|Bearer test-key||Chosen/2']);
  await call('POST', '/api/provider-tools/models', { providerId: p.id, options: {} });
  assert.equal(listerHits.at(-1), '/custom/list|Bearer test-key||Header/1');
  await call('POST', '/api/provider-tools/models', { providerId: p.id, options: {}, headers: {}, apiKey: '', modelsUrl: '' });
  // The OpenAI adapter uses its keyless loopback sentinel, never the saved key.
  assert.equal(listerHits.at(-1), `/v1/models|Bearer local||${USER_AGENT}`);
  assert.equal(p.options?.fullUrl, 'on');
  assert.equal(p.modelsUrl, `${lister}/custom/list`);
  assert.equal(p.apiKey, 'test-key');
});

test('refreshModels honours a stored modelsUrl', async () => {
  const p = registry.create({ name: 'with-models-url', type: 'openai-chat', baseUrl: lister, apiKey: 'k', proxy: 'direct', modelsUrl: `${lister}/custom/list` });
  const out = await registry.refreshModels(p.id);
  assert.deepEqual(out.models.map((m) => m.id).sort(), ['id-model', 'slug-model']);
});

// ───────────── connectivity check ─────────────

const MODELS: Record<string, string> = { 'openai-responses': 'gpt-6.2-sol', 'openai-chat': 'mock-generic', anthropic: 'claude-sonnet-5-5', gemini: 'gemini-4-hydrogen' };

for (const type of Object.keys(MODELS) as ProviderType[]) {
  test(`check: one streaming request through the ${type} adapter`, async () => {
    const r = await call('POST', '/api/provider-tools/check', { draft: { type, baseUrl: mock.url, apiKey: 'check-key', proxy: 'direct' }, model: MODELS[type] });
    assert.equal(r.status, 'operational', r.message);
    assert.equal(r.model, MODELS[type]);
    assert.equal(typeof r.latencyMs, 'number');
    assert.equal(typeof r.firstTokenMs, 'number');
    assert.match(r.message, /Model answered/);
    assert.equal(r.retries, 0);
  });
}

test('check: a saved provider, failures and the retry policy', async () => {
  const p = registry.create({ name: 'mock-saved', type: 'openai-chat', baseUrl: mock.url, apiKey: 'k', proxy: 'direct', models: [{ id: 'mock-generic' }] });
  const ok = await call('POST', '/api/provider-tools/check', { providerId: p.id });
  assert.equal(ok.status, 'operational');
  assert.equal(ok.model, 'mock-generic', 'defaults to the first model');

  const down = await call('POST', '/api/provider-tools/check', { draft: { type: 'openai-chat', baseUrl: dead, apiKey: 'k', proxy: 'direct' }, model: 'm' });
  assert.equal(down.status, 'failed');
  assert.match(down.message, /Cannot reach/);
  assert.equal(down.retries, 0, 'connection errors are not retried');

  const bad = await call('POST', '/api/provider-tools/check', { draft: { type: 'anthropic', baseUrl: lister, apiKey: 'k', proxy: 'direct' }, model: 'claude-x' });
  assert.equal(bad.status, 'failed');
  assert.equal(bad.httpStatus, 404);
  assert.match(bad.message, /not found/i);

  const draft = registry.get(p.id)!;
  const timedOut = await checkProvider({ ...draft, baseUrl: silent }, store.settings, 'mock-generic', { timeoutMs: 300 });
  assert.equal(timedOut.status, 'failed');
  assert.match(timedOut.message!, /timeout/i);
  assert.equal(timedOut.retries, 1, 'timeouts are retried once');

  assert.equal(statusFor(6000), 'operational');
  assert.equal(statusFor(6001), 'degraded');
  assert.ok(shouldRetry('Request timeout') && shouldRetry('connection abort') && !shouldRetry('Authentication failed'));
  await assert.rejects(() => call('POST', '/api/provider-tools/check', {}), isHttp(400));
  await assert.rejects(() => call('POST', '/api/provider-tools/check', { draft: { type: 'openai-chat', baseUrl: mock.url } }), isHttp(400, /model/));
});

test('a saved key is only sent to the provider’s own addresses; errors never echo it', async () => {
  const p = registry.create({ name: 'guarded', type: 'openai-chat', baseUrl: lister, apiKey: 'guarded-secret-key-123', proxy: 'direct', endpoints: [{ url: mock.url, addedAt: 1 }] });
  await assert.rejects(() => call('POST', '/api/provider-tools/models', { providerId: p.id, baseUrl: 'http://127.0.0.2:9/v1' }), isHttp(400, /saved API key/));
  await assert.rejects(() => call('POST', '/api/provider-tools/check', { providerId: p.id, draft: { type: 'openai-chat', baseUrl: 'http://127.0.0.2:9' } }), isHttp(400, /saved API key/));
  const viaEndpoint = await call<ModelInfo[]>('POST', '/api/provider-tools/models', { providerId: p.id, baseUrl: mock.url });
  assert.ok(viaEndpoint.length, 'one of its own endpoints is fine');

  const echo = await serve((req, res) => {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `Invalid key ${String(req.headers.authorization).replace('Bearer ', '')}` } }));
  });
  const r = await call('POST', '/api/provider-tools/check', { draft: { type: 'openai-chat', baseUrl: echo, apiKey: 'echoed-secret-key-456', proxy: 'direct' }, model: 'm' });
  assert.equal(r.status, 'failed');
  assert.equal(r.httpStatus, 401);
  assert.match(r.message, /Authentication failed/);
  assert.ok(!r.message.includes('echoed-secret-key-456'), r.message);
  await assert.rejects(
    () => call('POST', '/api/provider-tools/models', { type: 'openai-chat', baseUrl: echo, apiKey: 'echoed-secret-key-456', proxy: 'direct' }),
    (e) => e instanceof HttpError && e.status === 502 && !e.message.includes('echoed-secret-key-456') && /REDACTED/.test(e.message),
  );
});

// ───────────── full-URL mode ─────────────

test('full-URL mode: the base URL is the request URL, verbatim, for every protocol', async () => {
  const cases: [ProviderType, string, string][] = [
    ['openai-chat', '/gw/chat/completions', 'mock-generic'],
    ['openai-responses', '/gw/x/responses', 'gpt-6.2-sol'],
    ['anthropic', '/gw/v1/messages', 'claude-sonnet-5-5'],
    ['gemini', '/gw/v1beta/models/gemini-4-hydrogen:streamGenerateContent', 'gemini-4-hydrogen'],
  ];
  for (const [type, pathname, model] of cases) {
    const from = mock.requests.length;
    const r = await call('POST', '/api/provider-tools/check', { draft: { type, baseUrl: mock.url + pathname, apiKey: 'k', proxy: 'direct', options: { fullUrl: 'on' } }, model });
    assert.equal(r.status, 'operational', `${type}: ${r.message}`);
    const paths = mock.requests.slice(from).map((q) => q.path);
    assert.deepEqual(paths, [pathname], `${type} called exactly the full URL`);
  }
  // Without the option the same base gets the usual suffix.
  const from = mock.requests.length;
  await call('POST', '/api/provider-tools/check', { draft: { type: 'openai-chat', baseUrl: `${mock.url}/gw`, apiKey: 'k', proxy: 'direct' }, model: 'mock-generic' });
  assert.equal(mock.requests[from].path, '/gw/v1/chat/completions');
});

test('full-URL mode: URL helpers', () => {
  const p = { id: 'x', name: 'x', type: 'openai-chat', enabled: true, models: [], order: 0, createdAt: 0, baseUrl: 'https://gw.example.com/v1/chat/completions?key=1', options: { fullUrl: 'on' } } as Provider;
  assert.deepEqual(providerUrls(p, 'chat/completions'), ['https://gw.example.com/v1/chat/completions?key=1']);
  assert.deepEqual(providerUrls(p, 'models'), ['https://gw.example.com/v1/models']);
  assert.equal(requestUrl({ ...p, baseUrl: 'https://g.example.com/v1beta/models/m:streamGenerateContent' }, 'https://g.example.com/x?alt=sse'), 'https://g.example.com/v1beta/models/m:streamGenerateContent?alt=sse', 'needed query parameters are added');
  assert.equal(modelsUrlFromFullUrl('https://g.example.com/v1beta/models/m:streamGenerateContent'), 'https://g.example.com/v1beta/models');
  assert.equal(modelsUrlFromFullUrl('https://x.example.com/chat'), 'https://x.example.com/v1/models');
  assert.throws(() => modelsUrlFromFullUrl('https://x.example.com'));
  assert.deepEqual(providerUrls({ ...p, baseUrl: 'https://gw.example.com/v1', options: {} }, 'models'), ['https://gw.example.com/v1/models'], 'normal mode is unchanged');
  assert.deepEqual(providerUrls({ ...p, baseUrl: 'https://gw.example.com', options: {} }, 'responses'), ['https://gw.example.com/v1/responses', 'https://gw.example.com/responses']);
});

// ───────────── deep links ─────────────

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const link = (params: Record<string, string>) => `ccswitch://v1/import?${new URLSearchParams(params).toString()}`;

test('deep link parse: Claude link with masked key, aliases and extra endpoints', async () => {
  const url = link({ resource: 'provider', app: 'claude', name: 'My Relay', endpoint: 'https://relay.example.com/,https://backup.example.com', apiKey: 'sk-test-abcdefghijkl1234', model: 'glm-5.3[1M]', haikuModel: 'glm-5.3-flash', homepage: 'https://relay.example.com', notes: 'hello', icon: 'Zhipu', usageScript: 'eval(x)', enabled: 'true' });
  const r = await call('POST', '/api/provider-tools/deeplink/parse', { url });
  assert.equal(r.name, 'My Relay');
  assert.equal(r.app, 'claude');
  assert.equal(r.type, 'anthropic');
  assert.equal(r.baseUrl, 'https://relay.example.com');
  assert.deepEqual(r.endpoints, ['https://backup.example.com']);
  assert.equal(r.model, 'glm-5.3');
  assert.deepEqual(r.models, ['glm-5.3', 'glm-5.3-flash']);
  assert.equal(r.hasKey, true);
  assert.equal(r.keyPreview, 'sk-t••••1234');
  assert.ok(!JSON.stringify(r).includes('abcdefghijkl'), 'the key never appears in the preview');
  assert.equal(r.icon, 'zhipu');
  assert.ok(r.warnings.some((w: string) => /Usage/.test(w)));
  assert.equal(maskKey('short'), '••••');
  assert.equal(maskKey('0123456789'), '01••••89');
});

test('deep link parse: Codex base64 TOML config, configUrl never fetched', async () => {
  const toml = 'model_provider = "relay"\nmodel = "gpt-6.2-sol"\n[model_providers.relay]\nname = "Relay"\nbase_url = "https://codex-relay.example.com/v1"\nwire_api = "chat"\nhttp_headers = { "X-Team" = "a" }\n';
  const config = JSON.stringify({ auth: { OPENAI_API_KEY: 'sk-codex-1234567890abcd' }, config: toml });
  const r = parseDeepLink(link({ resource: 'provider', app: 'codex', name: 'Codex Relay', config: b64(config), configUrl: `${configHost}/config.json` }));
  assert.equal(r.type, 'openai-chat', 'wire_api = "chat"');
  assert.deepEqual(r.endpoints, ['https://codex-relay.example.com/v1']);
  assert.equal(r.model, 'gpt-6.2-sol');
  assert.equal(r.apiKey, 'sk-codex-1234567890abcd');
  assert.deepEqual(r.headers, { 'X-Team': 'a' });
  assert.equal(r.homepage, 'https://codex-relay.example.com');
  assert.ok(r.warnings.some((w) => /configUrl/.test(w)));
  const preview = await call('POST', '/api/provider-tools/deeplink/parse', { url: link({ resource: 'provider', app: 'codex', name: 'X', configUrl: `${configHost}/c`, endpoint: 'https://a.example.com' }) });
  assert.equal(preview.hasKey, false);
  assert.ok(preview.warnings.some((w: string) => /no API key/.test(w)));
  assert.equal(configHits, 0, 'the remote config is never fetched');

  // configFormat=toml with the whole object being config.toml; URL-safe base64 without padding.
  const tomlOnly = Buffer.from('model = "m1"\nbase_url = "https://t.example.com"\n').toString('base64url');
  const t = parseDeepLink(link({ resource: 'provider', app: 'codex', name: 'T', apiKey: 'k-1234567890', config: tomlOnly, configFormat: 'toml' }));
  assert.deepEqual(t.endpoints, ['https://t.example.com']);
  assert.equal(t.model, 'm1');
  assert.equal(decodeBase64Param('config', b64('a+b?c>').replace(/\+/g, ' ')), 'a+b?c>', "'+' turned into a space is restored");
});

test('deep link parse: malformed and unsafe links are rejected with a reason', () => {
  const rejects = (url: string, re: RegExp) => assert.throws(() => parseDeepLink(url), (e) => e instanceof HttpError && e.status === 400 && re.test(e.message), url);
  rejects('https://example.com/import?resource=provider', /scheme/);
  rejects('ccswitch://v2/import?resource=provider', /version/);
  rejects('ccswitch://v1/export?resource=provider', /path/);
  rejects('ccswitch://v1/import?app=claude', /resource/);
  rejects(link({ resource: 'mcp', apps: 'claude', config: b64('{}') }), /Unsupported resource type: mcp/);
  rejects(link({ resource: 'provider', app: 'vim', name: 'x' }), /app type/);
  rejects(link({ resource: 'provider', app: 'claude' }), /name/);
  rejects(link({ resource: 'provider', app: 'claude', name: 'x', endpoint: 'ftp://x.example.com' }), /scheme/);
  rejects(link({ resource: 'provider', app: 'gemini', name: 'x', apiFormat: 'anthropic' }), /not supported for app 'gemini'/);
  rejects(link({ resource: 'provider', app: 'claude', name: 'x', apiFormat: 'soap' }), /Unsupported apiFormat/);
  rejects(link({ resource: 'provider', app: 'claude', name: 'x', config: '!!!not-base64!!!' }), /Base64/);
  rejects(link({ resource: 'provider', app: 'claude', name: 'x', config: b64('{"noenv":1}') }), /env/);
  rejects(link({ resource: 'provider', app: 'claude', name: 'x', config: b64('{'), configFormat: 'json' }), /Invalid JSON/);
  rejects(link({ resource: 'provider', app: 'claude', name: 'x', config: b64('{}'), configFormat: 'yaml' }), /Unsupported config format/);
  rejects(link({ resource: 'provider', app: 'opencode', name: 'x', endpoint: 'https://a.example.com', apiKey: '{env:OPENAI_API_KEY}' }), /cannot be imported/);
  rejects(link({ resource: 'provider', app: 'claude', name: 'x', endpoint: 'https://a.example.com', apiKey: '${HOME}' }), /cannot be imported/);
  rejects(link({ resource: 'provider', app: 'pi', name: 'x', endpoint: 'https://a.example.com', apiKey: 'k' }), /need a model/);
  rejects(link({ resource: 'provider', app: 'codex', name: 'x', config: b64(JSON.stringify({ config: '[model_providers.c]\nbase_url = "https://a.example.com"\nenv_key = "OPENAI_API_KEY"\n' })) }), /env_key/);
  rejects(link({ resource: 'provider', app: 'codex', name: 'x', apiKey: 'k', config: b64(JSON.stringify({ config: '[model_providers.c]\nbase_url = "https://a.example.com"\nauth = { command = "x" }\n' })) }), /'auth'/);
  rejects('not a url at all', /Invalid deep link/);
});

test('deep link import: creates the provider, keeps the key server-side', async () => {
  const url = link({ resource: 'provider', app: 'claude', name: 'Imported', endpoint: 'https://imp.example.com,https://imp2.example.com/', apiKey: 'sk-import-secret-000111', model: 'glm-5.3', opusModel: 'glm-5.3-pro' });
  const pub = await call<Provider>('POST', '/api/provider-tools/deeplink/import', { url });
  assert.equal(pub.apiKey, undefined);
  assert.equal(pub.hasKey, true);
  assert.equal(pub.type, 'anthropic');
  assert.equal(pub.source, 'deeplink');
  assert.equal(pub.sourceRef, 'claude');
  assert.equal(pub.website, 'https://imp.example.com');
  assert.deepEqual(pub.endpoints?.map((e) => e.url), ['https://imp2.example.com']);
  assert.equal(pub.env?.ANTHROPIC_DEFAULT_OPUS_MODEL, 'glm-5.3-pro');
  assert.deepEqual(pub.models.map((m) => m.id), ['glm-5.3', 'glm-5.3-pro']);
  assert.equal(registry.get(pub.id)!.apiKey, 'sk-import-secret-000111');
  await assert.rejects(() => call('POST', '/api/provider-tools/deeplink/import', { url: link({ resource: 'provider', app: 'claude', name: 'NoKey', endpoint: 'https://a.example.com' }) }), isHttp(400, /API key is required/));
  await assert.rejects(() => call('POST', '/api/provider-tools/deeplink/import', { url: link({ resource: 'provider', app: 'claude', name: 'NoEndpoint', apiKey: 'k' }) }), isHttp(400, /Endpoint is required/));
});

// ───────────── templates, masking, endpoints ─────────────

test('template values fill ${KEY} placeholders; a missing one is a 400 naming the field', () => {
  const p = registry.create({ presetId: 'ccs-claude-cloudflare-ai-gateway', templateValues: { ACCOUNT_ID: 'acc123' }, apiKey: 'cf-token' });
  assert.equal(p.baseUrl, 'https://gateway.ai.cloudflare.com/v1/acc123/default/anthropic', 'GATEWAY_ID falls back to its default');
  assert.equal(p.options?.anthropicAuth, 'bearer');
  assert.ok(p.env?.ANTHROPIC_MODEL);
  assert.equal(p.source, 'preset');
  assert.throws(() => registry.create({ presetId: 'ccs-claude-cloudflare-ai-gateway' }), (e) => e instanceof HttpError && e.status === 400 && /Account ID/.test(e.message) && e.code === 'TEMPLATE_VALUE');
  assert.throws(() => registry.create({ presetId: 'ccs-claude-microsoft-foundry', templateValues: { AZURE_RESOURCE_NAME: 'evil.com/x?' } }), (e) => e instanceof HttpError && e.status === 400);
  const az = registry.create({ presetId: 'ccs-claude-microsoft-foundry', templateValues: { AZURE_RESOURCE_NAME: 'my-res' } });
  assert.equal(az.baseUrl, 'https://my-res.services.ai.azure.com/anthropic');
  const nw = registry.create({ presetId: 'ccs-universal-newapi-responses', templateValues: { BASE_URL: 'https://newapi.example.com' } });
  assert.equal(nw.baseUrl, 'https://newapi.example.com');
});

test('creating from a preset seeds its mirrors as endpoints', () => {
  const p = registry.create({ presetId: 'ccs-gemini-packycode' });
  assert.ok((p.endpoints?.length ?? 0) >= 2);
  assert.ok(!p.endpoints!.some((e) => e.url === p.baseUrl), 'the base URL itself is not repeated');
});

test('header masking: secrets never reach clients; masked values round-trip as unchanged', () => {
  const p = registry.create({ name: 'hdr', type: 'openai-chat', baseUrl: 'https://h.example.com', headers: { Authorization: 'Bearer top-secret', 'X-Api-Key': 'k-secret', 'X-Session-Token': 'tok', 'X-Team': 'alpha', 'User-Agent': 'UA/1' }, env: { MY_API_KEY: 'envsecret', MODE: 'x', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9000' } });
  // The stored record keeps names and values exactly as given.
  assert.deepEqual(registry.get(p.id)!.headers, { Authorization: 'Bearer top-secret', 'X-Api-Key': 'k-secret', 'X-Session-Token': 'tok', 'X-Team': 'alpha', 'User-Agent': 'UA/1' });
  const pub = publicProvider(registry.get(p.id)!);
  assert.deepEqual(pub.headers, { Authorization: MASK, 'X-Api-Key': MASK, 'X-Session-Token': MASK, 'X-Team': 'alpha', 'User-Agent': 'UA/1' });
  assert.deepEqual(pub.env, { MY_API_KEY: MASK, MODE: 'x', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9000' });
  assert.ok(!JSON.stringify(pub).includes('top-secret') && !JSON.stringify(pub).includes('envsecret'));
  // The UI sends the masked form back with one edit.
  registry.update(p.id, { headers: { ...pub.headers, 'X-Team': 'beta', 'X-New': 'n' }, env: { ...pub.env, MODE: 'y' } });
  const stored = registry.get(p.id)!;
  assert.deepEqual(stored.headers, { Authorization: 'Bearer top-secret', 'X-Api-Key': 'k-secret', 'X-Session-Token': 'tok', 'X-Team': 'beta', 'User-Agent': 'UA/1', 'X-New': 'n' });
  assert.deepEqual(stored.env, { MY_API_KEY: 'envsecret', MODE: 'y', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '9000' });
  // Dropping a header removes it; a masked value matches the stored name case-insensitively;
  // Renaming a masked key must not silently drop its value or partially update the provider.
  assert.throws(() => registry.update(p.id, { headers: { authorization: MASK, 'x-other': MASK } }), /hidden header/);
  assert.equal(registry.get(p.id)?.headers?.['X-Api-Key'], 'k-secret');
  registry.update(p.id, { headers: { authorization: MASK } });
  assert.deepEqual(registry.get(p.id)!.headers, { authorization: 'Bearer top-secret' });
  assert.throws(() => registry.update(p.id, { headers: { 'bad header': 'x' } }), (e) => e instanceof HttpError && e.status === 400);
  assert.throws(() => registry.update(p.id, { headers: { 'x-a': 'line\r\nInjected: 1' } }), (e) => e instanceof HttpError && e.status === 400);
});

test('endpoints: add / remove routes, lastUsedAt on switching, persistence', async () => {
  const p = registry.create({ name: 'eps', type: 'openai-chat', baseUrl: 'https://main.example.com/v1', endpoints: [{ url: 'https://mirror1.example.com/v1/', addedAt: 1 }] });
  assert.deepEqual(p.endpoints, [{ url: 'https://mirror1.example.com/v1', addedAt: 1 }]);
  let pub = await call<Provider>('POST', '/api/provider-tools/endpoints/add', { providerId: p.id, url: 'https://mirror2.example.com/v1' });
  assert.deepEqual(pub.endpoints!.map((e) => e.url), ['https://mirror2.example.com/v1', 'https://mirror1.example.com/v1'], 'newest first');
  pub = await call<Provider>('POST', '/api/provider-tools/endpoints/add', { providerId: p.id, url: 'https://mirror2.example.com/v1/' });
  assert.equal(pub.endpoints!.length, 2, 'duplicates are ignored');
  await assert.rejects(() => call('POST', '/api/provider-tools/endpoints/add', { providerId: p.id, url: 'javascript:alert(1)' }), isHttp(400));
  await assert.rejects(() => call('POST', '/api/provider-tools/endpoints/add', { providerId: 'missing', url: 'https://x.example.com' }), isHttp(404));

  registry.update(p.id, { baseUrl: 'https://mirror1.example.com/v1' });
  const used = registry.get(p.id)!.endpoints!.find((e) => e.url === 'https://mirror1.example.com/v1')!;
  assert.equal(typeof used.lastUsedAt, 'number');

  pub = await call<Provider>('POST', '/api/provider-tools/endpoints/remove', { providerId: p.id, url: 'https://mirror2.example.com/v1' });
  assert.deepEqual(pub.endpoints!.map((e) => e.url), ['https://mirror1.example.com/v1']);
  // An update keeps timestamps of known entries.
  registry.update(p.id, { endpoints: [{ url: 'https://mirror1.example.com/v1', addedAt: 999 }, { url: 'https://mirror3.example.com', addedAt: 5 }] });
  assert.equal(registry.get(p.id)!.endpoints!.find((e) => e.url.includes('mirror1'))!.addedAt, 1);
  assert.throws(() => registry.update(p.id, { endpoints: [{ url: 'nope', addedAt: 1 }] }), (e) => e instanceof HttpError && e.status === 400);

  await registry.flush();
  const again = new ProviderRegistry(store);
  again.load();
  assert.deepEqual(again.get(p.id)!.endpoints!.map((e) => e.url).sort(), ['https://mirror1.example.com/v1', 'https://mirror3.example.com']);
  assert.ok(fs.readFileSync(dataDir('providers.json'), 'utf8').includes('mirror3'));
});

// ───────────── small routes ─────────────

test('user agents, preset groups', async () => {
  const uas = await call<{ label: string; value: string }[]>('GET', '/api/provider-tools/user-agents');
  assert.ok(uas.length >= 1);
  assert.ok(uas.every((u) => /^SuperCodex\//.test(u.value)), 'no presets posing as another client');
  const groups = await call<{ vendor: string; name: string; presetIds: string[] }[]>('GET', '/api/provider-tools/preset-groups');
  const kimi = groups.find((g) => g.vendor === 'kimi')!;
  assert.ok(kimi.presetIds.includes('moonshot') && kimi.presetIds.includes('ccs-claude-kimi'));
  assert.equal(kimi.name, 'Kimi');
  assert.equal(new Set(groups.flatMap((g) => g.presetIds)).size, groups.flatMap((g) => g.presetIds).length, 'each preset in exactly one group');
});

test('model metadata from models.dev, cached on disk', async () => {
  let hits = 0;
  const doc = {
    zhipuai: { id: 'zhipuai', api: 'https://open.bigmodel.cn/api/paas/v4', models: { 'glm-9': { id: 'glm-9', limit: { context: 300000, output: 20000 }, reasoning: true, modalities: { input: ['text', 'image'] }, cost: { input: 1, output: 2 } } } },
    reseller: { id: 'reseller', api: 'https://resell.example.com/v1', models: { 'glm-9': { id: 'glm-9', canonical_model_id: 'zhipuai/glm-9', limit: { context: 128000 }, cost: { input: 5, output: 9 } } } },
  };
  const src = await serve((_req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(doc));
  });
  const prev = modelsDevSource.url;
  modelsDevSource.url = `${src}/api.json`;
  resetModelsDevCache();
  try {
    const meta = await call('GET', '/api/provider-tools/model-metadata?ids=glm-9,unknown-x');
    assert.deepEqual(meta, { 'glm-9': { contextWindow: 300000, maxOutput: 20000, reasoning: true, vision: true } }, 'vendor entry, without prices');
    const viaReseller = await call('GET', `/api/provider-tools/model-metadata?ids=vendor/glm-9&baseUrl=${encodeURIComponent('https://resell.example.com/v1')}`);
    assert.deepEqual(viaReseller['vendor/glm-9'].price, { input: 5, output: 9 }, 'the serving provider brings its prices');
    assert.equal(viaReseller['vendor/glm-9'].contextWindow, 128000);
    assert.equal(hits, 1, 'second lookup served from memory');
    assert.ok(fs.existsSync(dataDir('modelsdev.json')));
    resetModelsDevCache();
    await call('GET', '/api/provider-tools/model-metadata?ids=glm-9');
    assert.equal(hits, 1, 'fresh disk cache is reused');
    assert.deepEqual(await call('GET', '/api/provider-tools/model-metadata?ids='), {});
  } finally {
    modelsDevSource.url = prev;
    resetModelsDevCache();
  }
});
