import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { TestContext } from 'node:test';
import type { Provider, ProviderType } from '../shared/types.ts';
import { buildResponsesBody } from '../server/engines/native/protocols/openai-responses.ts';
import type { ModelRequest } from '../server/engines/native/protocols/types.ts';
import { dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { AccountCredentials } from '../server/providers/accounts/credentials.ts';
import { ProviderAccountManager } from '../server/providers/accounts/manager.ts';
import { BrowserOAuth } from '../server/providers/accounts/oauth.ts';
import { draftProvider } from '../server/providers/tools/draft.ts';
import { PRESETS } from '../server/providers/presets.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';

const CHATGPT_SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const GOOGLE_SCOPE = 'openid email https://www.googleapis.com/auth/generative-language.retriever';
const CLIENT = 'oaiapp_test_123';
const GOOGLE_CLIENT = '1234567890-testclient.apps.googleusercontent.com';
const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256', use: 'sig' };
const jwks = { keys: [jwk] };
let root: string;
let dir = 0;

before(async () => { root = await mkdtemp(path.join(os.tmpdir(), 'sc-official-')); });
after(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function identity(issuer: string, audience: string, nonce: string, subject = 'test-subject'): string {
  const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = b64({ alg: 'RS256', kid: jwk.kid });
  const payload = b64({ iss: issuer, aud: audience, sub: subject, nonce, exp: Math.floor(Date.now() / 1000) + 300, email: 'test@example.com' });
  const body = `${header}.${payload}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), privateKey).toString('base64url')}`;
}

function setup(t: TestContext) {
  setDataHome(path.join(root, String(++dir)));
  ensureDataDirs();
  const store = new Store();
  store.load();
  const requests: { url: string; body: URLSearchParams }[] = [];
  let authorization: URL;
  let scopes: string | undefined;
  let nonce: string | undefined;
  let subject: string | undefined;
  let catalogError: Error | undefined;
  const oauth = new BrowserOAuth(async (url, init) => {
    assert.equal(init.redirect, 'error');
    if (url.endsWith('jwks.json') || url.endsWith('/certs')) return Response.json(jwks);
    assert.ok(init.body instanceof URLSearchParams);
    requests.push({ url, body: init.body });
    if (url.endsWith('/revoke')) return new Response(null, { status: 200 });
    if (init.body.get('grant_type') === 'refresh_token') {
      assert.equal(init.body.get('refresh_token'), 'mock-refresh-token');
      return Response.json({ access_token: 'renewed-access-token', refresh_token: 'rotated-refresh-token', expires_in: 3600 });
    }
    assert.equal(init.body.get('grant_type'), 'authorization_code');
    assert.equal(init.body.get('redirect_uri'), authorization.searchParams.get('redirect_uri'));
    assert.equal(createHash('sha256').update(init.body.get('code_verifier')!).digest('base64url'), authorization.searchParams.get('code_challenge'));
    const google = url === 'https://oauth2.googleapis.com/token';
    const issuer = google ? 'https://accounts.google.com' : 'https://auth.openai.com';
    const audience = google ? GOOGLE_CLIENT : CLIENT;
    assert.equal(init.body.get('client_id'), audience);
    return Response.json({
      access_token: 'mock-access-token', refresh_token: 'mock-refresh-token', token_type: 'Bearer', expires_in: 3600,
      scope: scopes ?? (google ? GOOGLE_SCOPE : CHATGPT_SCOPE),
      id_token: identity(issuer, audience, nonce ?? authorization.searchParams.get('nonce')!, subject),
    });
  });
  const creds = new AccountCredentials(oauth);
  const registry = new ProviderRegistry(store, creds);
  registry.load();
  const checked: { vendor: string | undefined; token: string; project?: string }[] = [];
  const manager = new ProviderAccountManager(registry, () => store.settings, async (provider, _, access) => {
    checked.push({ vendor: provider.officialAccount, token: access.accessToken, project: access.project });
    if (catalogError) throw catalogError;
    return [{ id: provider.officialAccount === 'chatgpt' ? 'gpt-6.2-sol' : 'gemini-test' }, { id: 'unrelated-embedding' }];
  });
  t.after(async () => { manager.shutdown(); await Promise.all([registry.flush(), store.flush()]); });

  return {
    manager, store, registry, oauth, creds, requests, checked,
    setScopes: (input: string) => { scopes = input; },
    setNonce: (input?: string) => { nonce = input; },
    setSubject: (input?: string) => { subject = input; },
    setCatalogError: (error: Error) => { catalogError = error; },
    open: (url: string) => { authorization = new URL(url); return authorization; },
  };
}

function callbackFor(authorization: URL, overrides: Record<string, string> = {}): URL {
  const callback = new URL(authorization.searchParams.get('redirect_uri')!);
  callback.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, code: 'test-authorization-code', client_id: CLIENT, ...overrides }).toString();
  return callback;
}

async function finish(authorization: URL, overrides?: Record<string, string>): Promise<Response> {
  const response = await fetch(callbackFor(authorization, overrides));
  const body = await response.text();
  assert.ok(!body.includes('test-authorization-code') && !body.includes('mock-access-token'));
  return response;
}

test('ChatGPT official login uses a strictly local callback, account catalog and separate protected credentials', async (t) => {
  const { manager, open, registry, requests, checked, creds } = setup(t);
  const start = await manager.start({ vendor: 'chatgpt' });
  assert.equal(start.status, 'pending');
  const url = open(start.authorizationUrl!);
  assert.equal(url.origin, 'https://auth.openai.com');
  assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(url.searchParams.get('agent_name_hint'), 'Super Codex');
  assert.match(url.searchParams.get('ext_agent_host_id')!, /^urn:uuid:/);
  assert.equal(url.searchParams.get('resource'), 'https://api.openai.com/v1');
  assert.match(url.searchParams.get('redirect_uri')!, /^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);
  assert.deepEqual(new Set(url.searchParams.get('scope')!.split(' ')), new Set(CHATGPT_SCOPE.split(' ')));
  assert.equal((await finish(url, { state: 'unexpected' })).status, 400);
  assert.equal(manager.result(start.id).status, 'pending');
  assert.equal(requests.length, 0);
  assert.equal((await finish(url)).status, 200);
  const { providerId, showPlanWelcome } = manager.result(start.id);
  assert.equal(showPlanWelcome, true);
  const provider = registry.get(providerId!)!;
  assert.equal(provider.officialAccount, 'chatgpt');
  assert.equal(registry.engineOf(provider), 'native');
  assert.deepEqual(registry.defaultModel(), { providerId, modelId: 'gpt-6.2-sol' });
  assert.deepEqual(checked, [{ vendor: 'chatgpt', token: 'mock-access-token', project: undefined }]);
  assert.equal((await creds.access(provider, {} as ModelRequest['settings'])).accessToken, 'mock-access-token');
  assert.ok(!/mock-(?:access|refresh)-token/.test(JSON.stringify(registry.publicList())));
  assert.ok(!/mock-(?:access|refresh)-token/.test(await readFile(dataDir('providers.json'), 'utf8')));
  assert.ok((await readFile(dataDir('provider-accounts.json'), 'utf8')).includes('mock-refresh-token'));
  if (process.platform !== 'win32') assert.equal((await stat(dataDir('provider-accounts.json'))).mode & 0o777, 0o600);
  assert.equal(manager.status(false).channels.flatMap((channel) => channel.connections).length, 0);
  assert.throws(() => registry.update(provider.id, { runner: 'cli', baseUrl: 'https://example.net' }), /managed/);
  assert.throws(() => registry.update(provider.id, { officialAccount: undefined }), /managed/);
  assert.equal(draftProvider(registry, { providerId, baseUrl: 'https://example.net' }).baseUrl, 'https://api.openai.com/v1');
  for (const channel of manager.status(true).channels) for (const presetId of channel.presetIds) {
    const preset = PRESETS.find((entry) => entry.id === presetId);
    assert.ok(preset, presetId);
    assert.ok(['openai-responses', 'openai-chat', 'anthropic', 'gemini'].includes(preset.type), presetId);
  }
});

test('plan consent can be granted later to the saved registration without sending inference first', async (t) => {
  const { manager, open, checked, setScopes, registry } = setup(t);
  setScopes('openid email profile');
  const start = await manager.start({ vendor: 'chatgpt' });
  const first = open(start.authorizationUrl!);
  assert.equal((await finish(first)).status, 200);
  const result = manager.result(start.id);
  assert.equal(result.status, 'failed');
  assert.ok(result.providerId);
  assert.equal(registry.defaultModel(), null);
  assert.equal(checked.length, 0);
  assert.equal(manager.status(true).channels[0].connections[0].status, 'consent-required');
  setScopes(CHATGPT_SCOPE);
  const reconnect = await manager.start({ vendor: 'chatgpt', providerId: result.providerId });
  const next = open(reconnect.authorizationUrl!);
  assert.equal(next.searchParams.get('client_id'), CLIENT);
  assert.equal(next.searchParams.get('ext_agent_host_id'), first.searchParams.get('ext_agent_host_id'));
  assert.equal(next.searchParams.get('prompt'), 'consent');
  assert.equal(next.searchParams.get('agent_name_hint'), null);
  assert.ok(next.searchParams.get('id_token_hint'));
  assert.ok(!JSON.stringify(manager.result(reconnect.id)).includes('id_token_hint'));
  assert.equal((await finish(next)).status, 200);
  assert.equal(manager.result(reconnect.id).providerId, result.providerId);
  assert.equal(manager.status(true).channels[0].connections[0].status, 'connected');
});

test('a model catalog failure preserves the verified authorization and redacts diagnostic details', async (t) => {
  const { manager, open, registry, creds, setCatalogError, store } = setup(t);
  setCatalogError(new Error('Catalog temporarily unavailable for mock-access-token'));
  const start = await manager.start({ vendor: 'chatgpt' });
  assert.equal((await finish(open(start.authorizationUrl!))).status, 200);
  const result = manager.result(start.id);
  assert.equal(result.status, 'connected');
  assert.equal(result.warning, 'Catalog temporarily unavailable for [redacted]');
  const provider = registry.get(result.providerId!)!;
  assert.deepEqual(provider.models, []);
  assert.equal((await creds.access(provider, store.settings)).accessToken, 'mock-access-token');
  assert.equal(registry.defaultModel(), null);
  registry.setLister(async () => [{ id: 'gpt-6.2-sol' }]);
  await registry.refreshModels(provider.id);
  assert.equal(registry.defaultModel()?.providerId, provider.id);
});

test('managed OAuth rejects identity mismatch and cancellation clears the callback', async (t) => {
  const { manager, open, setNonce, registry, setSubject } = setup(t);
  setNonce('incorrect');
  const invalid = await manager.start({ vendor: 'chatgpt' });
  assert.equal((await finish(open(invalid.authorizationUrl!))).status, 400);
  assert.match(manager.result(invalid.id).error!, /identity token/);
  assert.equal(registry.list().length, 0);
  setNonce();
  const start = await manager.start({ vendor: 'chatgpt' });
  assert.equal((await finish(open(start.authorizationUrl!))).status, 200);
  const providerId = manager.result(start.id).providerId!;
  setSubject('different-subject');
  const reconnect = await manager.start({ vendor: 'chatgpt', providerId });
  assert.equal((await finish(open(reconnect.authorizationUrl!))).status, 400);
  assert.match(manager.result(reconnect.id).error!, /same account/);
  assert.equal(registry.list().length, 1);
  const pending = await manager.start({ vendor: 'chatgpt' });
  assert.equal(manager.cancel(pending.id).status, 'failed');
  await assert.rejects(fetch(callbackFor(open(pending.authorizationUrl!))));
  assert.equal(registry.list().length, 1);
});

test('Google sign-in confirms the Cloud project and keeps the Desktop client secret server-side', async (t) => {
  const { manager, open, checked, requests } = setup(t);
  const missing = await manager.start({ vendor: 'gemini' });
  assert.equal(missing.status, 'failed');
  assert.match(missing.error!, /Desktop OAuth client ID/);
  const start = await manager.start({ vendor: 'gemini', google: { clientId: GOOGLE_CLIENT, clientSecret: 'desktop-client-secret', project: 'gemini-test-project' } });
  const url = open(start.authorizationUrl!);
  assert.equal(url.origin, 'https://accounts.google.com');
  assert.equal(url.searchParams.get('access_type'), 'offline');
  assert.ok(!url.href.includes('desktop-client-secret'));
  assert.equal((await finish(url, { client_id: GOOGLE_CLIENT })).status, 200);
  assert.equal(manager.result(start.id).status, 'connected');
  assert.equal(requests[0].body.get('client_secret'), 'desktop-client-secret');
  assert.deepEqual(checked, [{ vendor: 'gemini', token: 'mock-access-token', project: 'gemini-test-project' }]);
  assert.ok(!JSON.stringify(manager.status(true)).includes('desktop-client-secret'));
});

test('concurrent callers renew the token once; disconnect stops threads without changing billing sources', async (t) => {
  const { manager, open, creds, registry, store, requests, oauth } = setup(t);
  const start = await manager.start({ vendor: 'chatgpt' });
  assert.equal((await finish(open(start.authorizationUrl!))).status, 200);
  const providerId = manager.result(start.id).providerId!;
  const saved = creds.registration(providerId)!;
  await creds.connect({ ...saved, tokens: { ...saved.tokens!, expiresAt: Date.now() + 1000 } }, new AbortController().signal);
  const provider = registry.get(providerId)!;
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => creds.access(provider, store.settings)));
  assert.ok(concurrent.every((entry) => entry.accessToken === 'renewed-access-token'));
  assert.equal(requests.filter((request) => request.body.get('grant_type') === 'refresh_token').length, 1);
  const persisted = new AccountCredentials(oauth);
  assert.equal((await persisted.access(provider, store.settings)).accessToken, 'renewed-access-token');
  const paid = registry.create({ type: 'openai-responses', apiKey: 'fallback-test-key', models: [{ id: 'gpt-6.2-sol' }] });
  const runtime = new Runtime(store, registry, new UsageLog(store));
  const workspace = store.createWorkspace(dataDir(), 'Temporary test workspace');
  const ref = { providerId, modelId: provider.models[0].id };
  const { thread } = runtime.createSession(workspace.id, { model: ref });
  assert.equal((await manager.disconnect(providerId)).remoteRevoked, true);
  assert.equal(requests.at(-1)?.body.get('token'), 'rotated-refresh-token');
  assert.equal(registry.view(provider).dormant, true);
  assert.equal(manager.status(true).channels[0].connections[0].status, 'signed-out');
  assert.equal(registry.defaultModel()?.providerId, paid.id);
  await assert.rejects(creds.access(provider, store.settings), /reconnected/);
  await runtime.sendMessage(thread.id, { text: 'Do not change billing sources' });
  for (let i = 0; i < 40 && !thread.lastError; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(thread.lastError, 'OFFICIAL_ACCOUNT_UNAVAILABLE');
  assert.deepEqual(thread.model, ref);
  await runtime.shutdown();
});

test('ChatGPT plan requests are stateless and keep native tools and tool history', async () => {
  const provider = { id: 'pv_plan', name: 'ChatGPT', type: 'openai-responses' as ProviderType, officialAccount: 'chatgpt', enabled: true, models: [], order: 0, createdAt: 0 } satisfies Provider;
  const req: ModelRequest = {
    provider, model: { id: 'gpt-6.2-sol', fast: true }, system: 'Keep responses short.',
    history: [
      { role: 'user', parts: [{ t: 'text', text: 'previous turn' }] },
      { role: 'assistant', origin: { protocol: 'openai-responses', providerId: provider.id, model: 'gpt-6.2-sol' }, parts: [{ t: 'tool_call', id: 'call_test', name: 'read_file', args: { path: 'README.md' } }] },
      { role: 'tool', callId: 'call_test', name: 'read_file', output: 'example output' },
    ],
    tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }], effort: null, fast: true, maxOutput: 50,
    cacheKey: 'test', signal: new AbortController().signal, settings: {} as ModelRequest['settings'],
  };
  const body = await buildResponsesBody(req, { drop: new Set() });
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  for (const unsupported of ['max_output_tokens', 'previous_response_id', 'service_tier', 'conversation']) assert.equal(unsupported in body, false);
  const [namespace] = body.tools as { type: string; name: string; tools: { name: string }[] }[];
  assert.equal(namespace.type, 'namespace');
  assert.equal(namespace.tools[0].name, 'read_file');
  const input = body.input as Record<string, unknown>[];
  assert.equal(input[1].namespace, namespace.name);
  assert.equal(input[2].call_id, 'call_test');
});
