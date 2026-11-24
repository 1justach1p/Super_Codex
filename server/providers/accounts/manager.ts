import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { ID, ModelInfo, OfficialAccountAttempt, OfficialAccountStart, OfficialAccountStatus, OfficialAccountVendor, Provider, Settings } from '../../../shared/types.ts';
import { listOfficialModels } from '../../engines/native/protocols/index.ts';
import type { OfficialAccess } from '../../engines/native/protocols/official.ts';
import type { Ctx, Router } from '../../http.ts';
import { errMessage, HttpError, isLoopbackAddress, newId } from '../../util.ts';
import { isChatModel } from '../models.ts';
import type { ProviderRegistry } from '../registry.ts';
import { ACCOUNT_PROVIDERS, officialChannels } from './catalog.ts';
import { claudeOAuthConfig, exchangeClaudeCode, startClaudeOAuth } from './claude.ts';
import type { AccountRegistration } from './credentials.ts';
import { authorizationUrl, CHATGPT_REGISTRATION, googleClient, opaqueValue, pkceChallenge } from './oauth.ts';
import type { AccountTokens, BrowserClient, CodeRequest } from './oauth.ts';

const CALLBACK_PATH = '/auth/callback';
const ATTEMPT_TTL = 10 * 60_000;
const RESULT_TTL = 5 * 60_000;

type ClaudeClient = NonNullable<ReturnType<typeof claudeOAuthConfig>> & { vendor: 'claude' };
type LoginClient = BrowserClient | ClaudeClient;
type ModelCatalog = (provider: Provider, settings: Settings, access: OfficialAccess, signal?: AbortSignal) => Promise<ModelInfo[]>;

interface LoginAttempt {
  result: OfficialAccountAttempt;
  vendor: OfficialAccountVendor;
  previous?: AccountRegistration;
  controller: AbortController;
  listener?: Server;
  timer?: NodeJS.Timeout;
  accepted?: boolean;
  committing?: boolean;
}

function stateMatches(expected: string, received: string | null): boolean {
  if (received?.length !== expected.length) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(received);
  return a.length === b.length && timingSafeEqual(a, b);
}

function respond(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
  });
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Super Codex</title><h1>Super Codex</h1><p>${message}</p><p>Return to Super Codex and close this tab.</p></html>`);
}

function publicError(error: unknown, tokens?: AccountTokens): string {
  let message = errMessage(error);
  for (const secret of [tokens?.accessToken, tokens?.refreshToken]) if (secret) message = message.split(secret).join('[redacted]');
  return message.slice(0, 500) || 'The official account could not be connected.';
}

export class ProviderAccountManager {
  private readonly attempts = new Map<ID, LoginAttempt>();

  private readonly registry: ProviderRegistry;
  private readonly settings: () => Settings;
  private readonly modelCatalog: ModelCatalog;

  constructor(registry: ProviderRegistry, settings: () => Settings, modelCatalog: ModelCatalog = listOfficialModels) {
    this.registry = registry;
    this.settings = settings;
    this.modelCatalog = modelCatalog;
    // Reconcile the two files if the server exited after saving the grant and before saving the provider.
    for (const account of registry.accounts.registrations()) {
      if (!registry.get(account.providerId) && Object.hasOwn(ACCOUNT_PROVIDERS, account.client.vendor)) {
        registry.upsertOfficialAccount(account.providerId, account.client.vendor, account.label);
      }
    }
  }

  status(local: boolean): OfficialAccountStatus {
    const creds = this.registry.accounts;
    const registrations = local ? creds.registrations() : [];
    return {
      local,
      channels: officialChannels(!!claudeOAuthConfig() || registrations.some((a) => a.client.vendor === 'claude')).map((channel) => ({
        ...channel,
        connections: channel.mode === 'oauth' ? registrations.filter((a) => a.client.vendor === channel.id).map((a) => ({
          providerId: a.providerId,
          label: this.registry.get(a.providerId)?.name ?? a.label,
          email: a.client.vendor === 'claude' ? undefined : a.client.email,
          status: creds.status(a),
        })) : [],
      })),
    };
  }

  private async client(input: OfficialAccountStart, previous?: AccountRegistration): Promise<LoginClient> {
    const saved = previous?.client;
    switch (input.vendor) {
      case 'chatgpt':
        return {
          vendor: 'chatgpt',
          clientId: saved?.vendor === 'chatgpt' ? saved.clientId : CHATGPT_REGISTRATION,
          hostId: await this.registry.accounts.hostId(),
          email: saved?.vendor === 'chatgpt' ? saved.email : undefined,
        };
      case 'gemini':
        if (saved?.vendor === 'gemini') return saved;
        return { vendor: 'gemini', ...googleClient(input.google) };
      case 'claude': {
        const config = claudeOAuthConfig();
        if (!config) throw new HttpError(400, 'Configure a Claude Console Linked billing OAuth application first.');
        if (saved?.vendor === 'claude' && (saved.clientId !== config.clientId || saved.userProfileId !== config.userProfileId)) {
          throw new HttpError(400, 'This connection belongs to a different Claude Console OAuth configuration.');
        }
        return { ...config, vendor: 'claude' };
      }
      default:
        throw new HttpError(400, 'Choose a supported official account channel.');
    }
  }

  async start(input: OfficialAccountStart): Promise<OfficialAccountAttempt> {
    if (!input || !Object.hasOwn(ACCOUNT_PROVIDERS, input.vendor)) throw new HttpError(400, 'Choose a supported official account channel.');
    const previous = input.providerId ? this.registry.accounts.registration(input.providerId) : undefined;
    if (input.providerId && previous?.client.vendor !== input.vendor) throw new HttpError(404, 'This official account was not found.');
    if ([...this.attempts.values()].some((a) => a.vendor === input.vendor && a.result.status === 'pending')) {
      throw new HttpError(409, 'A sign-in is already in progress for this provider.');
    }
    if (this.attempts.size >= 100) throw new HttpError(429, 'Too many recent authorization attempts. Try again shortly.');

    const attempt: LoginAttempt = {
      result: { id: newId('oauth'), status: 'pending' },
      vendor: input.vendor,
      previous,
      controller: new AbortController(),
    };
    this.attempts.set(attempt.result.id, attempt);
    attempt.timer = setTimeout(() => this.fail(attempt, 'The authorization attempt timed out. Start a new sign-in.'), ATTEMPT_TTL).unref();
    try {
      const client = await this.client(input, previous);
      const request: CodeRequest = { state: opaqueValue(), nonce: opaqueValue(), verifier: opaqueValue(), redirectUri: '' };
      const listener = createServer({ requestTimeout: 15_000, headersTimeout: 10_000, keepAliveTimeout: 1500 }, (req, res) => {
        void this.callback(attempt, client, request, req, res);
      });
      attempt.controller.signal.throwIfAborted();
      attempt.listener = listener;
      await new Promise<void>((resolve, reject) => {
        const closed = () => reject(new Error('The local authorization callback listener closed.'));
        listener.once('error', reject);
        listener.once('close', closed);
        listener.listen({ host: '127.0.0.1', port: 0, exclusive: true, signal: attempt.controller.signal }, () => {
          listener.off('error', reject);
          listener.off('close', closed);
          resolve();
        });
      });
      listener.on('error', () => this.fail(attempt, 'The local authorization callback listener stopped.'));
      listener.unref();
      const address = listener.address();
      if (!address || typeof address === 'string') throw new Error('The local authorization callback listener did not start.');
      request.redirectUri = `http://127.0.0.1:${address.port}${CALLBACK_PATH}`;
      const url = client.vendor === 'claude'
        ? await startClaudeOAuth(client, { redirectUri: request.redirectUri, state: request.state, challenge: pkceChallenge(request.verifier) }, this.settings(), attempt.controller.signal)
        : authorizationUrl(client, request, { needsConsent: previous?.needsConsent, idTokenHint: previous?.idTokenHint });
      attempt.controller.signal.throwIfAborted();
      return { ...attempt.result, authorizationUrl: url };
    } catch (error) {
      this.fail(attempt, publicError(error));
      return this.result(attempt.result.id);
    }
  }

  result(id: ID): OfficialAccountAttempt {
    const attempt = this.attempts.get(id);
    if (!attempt) throw new HttpError(404, 'Authorization expired. Start a new sign-in.');
    return { ...attempt.result };
  }

  cancel(id: ID): OfficialAccountAttempt {
    const attempt = this.attempts.get(id);
    if (attempt) this.fail(attempt, 'Sign-in cancelled.');
    return this.result(id);
  }

  async disconnect(providerId: ID): Promise<{ remoteRevoked: boolean }> {
    const account = this.registry.accounts.registration(providerId);
    if (!account) throw new HttpError(404, 'Official account not found');
    for (const attempt of this.attempts.values()) {
      if (attempt.previous?.providerId === providerId) this.fail(attempt, 'Sign-in cancelled.');
      // An initial sign-in can match a previously known registration once consent completes.
      else if (attempt.vendor === account.client.vendor && !attempt.previous) this.fail(attempt, 'Sign-in cancelled.');
    }
    const remoteRevoked = await this.registry.accounts.disconnect(providerId, this.settings());
    this.registry.announce();
    return { remoteRevoked };
  }

  shutdown(): void {
    for (const attempt of this.attempts.values()) this.fail(attempt, 'Super Codex is shutting down.');
  }

  private fail(attempt: LoginAttempt, error: string): void {
    if (attempt.committing || attempt.result.status !== 'pending') return;
    this.finish(attempt, { status: 'failed', error });
    attempt.controller.abort();
  }

  private finish(attempt: LoginAttempt, result: Omit<OfficialAccountAttempt, 'id'>): void {
    const id = attempt.result.id;
    attempt.result = { id, ...result };
    if (attempt.timer) clearTimeout(attempt.timer);
    attempt.listener?.close();
    attempt.listener = undefined;
    attempt.previous = undefined;
    attempt.timer = setTimeout(() => this.attempts.delete(id), RESULT_TTL).unref();
  }

  private async callback(attempt: LoginAttempt, client: LoginClient, request: CodeRequest, req: IncomingMessage, res: ServerResponse): Promise<void> {
    let query: URLSearchParams;
    try {
      const redirect = new URL(request.redirectUri);
      const url = new URL(req.url ?? '/', redirect.origin);
      if (req.method !== 'GET' || req.headers.host !== redirect.host || url.origin !== redirect.origin || url.pathname !== CALLBACK_PATH) {
        respond(res, 404, 'This is not the sign-in callback.');
        return;
      }
      query = url.searchParams;
    } catch {
      respond(res, 400, 'This callback could not be read.');
      return;
    }
    if (query.getAll('state').length !== 1 || !stateMatches(request.state, query.get('state'))) {
      respond(res, 400, 'This callback does not match the sign-in attempt.');
      return;
    }
    if (attempt.accepted || attempt.result.status !== 'pending') {
      respond(res, 409, 'This callback was already received.');
      return;
    }
    attempt.accepted = true;
    if (query.has('error')) {
      const denied = query.get('error') === 'access_denied';
      const message = denied && client.vendor === 'claude'
        ? 'Claude did not link an organization. Check that the signed-in account has the Admin or Billing role.'
        : denied ? 'Authorization was declined.' : 'The provider could not authorize this account.';
      this.fail(attempt, message);
      respond(res, 400, 'Authorization did not complete.');
      return;
    }

    let tokens: AccountTokens | undefined;
    try {
      const code = query.get('code');
      if (query.getAll('code').length !== 1 || !code || code.length > 8192) throw new HttpError(400, 'The authorization callback did not return a code.');
      const signal = attempt.controller.signal;
      const config = this.settings();
      let registration: AccountRegistration['client'];
      let subject: string;
      let idTokenHint: string | undefined;
      if (client.vendor === 'claude') {
        const linked = await exchangeClaudeCode(client, { code, redirectUri: request.redirectUri, verifier: request.verifier }, config, signal);
        tokens = linked.tokens;
        subject = linked.connectionId;
        registration = { vendor: 'claude', clientId: client.clientId, userProfileId: client.userProfileId, connectionId: linked.connectionId };
      } else {
        if (client.vendor === 'chatgpt') {
          const issued = query.get('client_id');
          if (query.getAll('client_id').length > 1 || (client.clientId === CHATGPT_REGISTRATION && (!issued || issued === CHATGPT_REGISTRATION || !/^[\w-]{8,180}$/.test(issued))) ||
              (client.clientId !== CHATGPT_REGISTRATION && issued && issued !== client.clientId)) {
            throw new HttpError(400, 'The authorization callback did not identify the expected ChatGPT registration.');
          }
          client = { ...client, clientId: issued ?? client.clientId };
        }
        const exchanged = await this.registry.accounts.oauth.exchange(client, code, request, config, signal);
        tokens = exchanged.tokens;
        idTokenHint = exchanged.idTokenHint;
        subject = exchanged.identity.subject;
        if (attempt.previous && attempt.previous.subject !== subject) throw new HttpError(403, 'Choose the same account when reconnecting, or start a new sign-in.');
        registration = { ...client, email: exchanged.identity.email };
      }
      signal.throwIfAborted();
      const account = { ...this.newAccount(attempt.previous, registration, subject, tokens), idTokenHint };
      const showPlanWelcome = attempt.vendor === 'chatgpt' && !!tokens && !this.registry.accounts.registrations().some((entry) =>
        entry.client.vendor === 'chatgpt' && (entry.planWasAuthorized || entry.tokens));
      if (!tokens) {
        attempt.committing = true;
        await this.registry.accounts.connect({ ...account, needsConsent: true }, signal);
        this.registry.upsertOfficialAccount(account.providerId, attempt.vendor, account.label);
        await this.registry.flush();
        this.finish(attempt, { status: 'failed', providerId: account.providerId, error: 'Your ChatGPT account is signed in. Authorize ChatGPT plan usage to use its models.' });
        respond(res, 200, 'Your account is signed in. Authorize ChatGPT plan usage in Super Codex to use its models.');
        return;
      }
      const descriptor = ACCOUNT_PROVIDERS[attempt.vendor];
      const stored = this.registry.get(account.providerId);
      const provider: Provider = {
        ...descriptor,
        name: account.label,
        id: account.providerId,
        enabled: true,
        runner: 'builtin',
        officialAccount: attempt.vendor,
        models: stored?.models ?? [],
        order: stored?.order ?? 0,
        createdAt: stored?.createdAt ?? Date.now(),
      };
      // OAuth can succeed while the model service is temporarily unavailable. Keep the
      // verified grant so model discovery can be retried without linking the account twice.
      let models: ModelInfo[] | undefined;
      let warning: string | undefined;
      try {
        models = (await this.modelCatalog(provider, config, {
          accessToken: tokens.accessToken,
          ...(registration.vendor === 'gemini' ? { project: registration.project } : {}),
        }, signal)).filter((m) => isChatModel(m.id));
        if (!models.length) warning = 'The official channel has no models available for this account. Check its access and project settings.';
      } catch (error) {
        signal.throwIfAborted();
        warning = publicError(error, tokens);
      }
      signal.throwIfAborted();
      attempt.committing = true;
      await this.registry.accounts.connect(account, signal);
      this.registry.upsertOfficialAccount(account.providerId, attempt.vendor, account.label, models);
      await this.registry.flush();
      this.finish(attempt, { status: 'connected', providerId: account.providerId, warning, ...(showPlanWelcome ? { showPlanWelcome } : {}) });
      respond(res, 200, 'Your account is connected.');
    } catch (error) {
      attempt.committing = false;
      this.fail(attempt, publicError(error, tokens));
      respond(res, 400, 'Authorization did not complete.');
    }
  }

  private newAccount(previous: AccountRegistration | undefined, client: AccountRegistration['client'], subject: string, tokens?: AccountTokens): AccountRegistration {
    const accounts = this.registry.accounts.registrations();
    const match = accounts.find((a) => {
      if (a.client.vendor !== client.vendor || a.client.clientId !== client.clientId) return false;
      if (client.vendor === 'claude') return a.client.vendor === 'claude' && a.client.userProfileId === client.userProfileId;
      if (a.subject !== subject) return false;
      return client.vendor !== 'gemini' || (a.client.vendor === 'gemini' && a.client.project === client.project);
    });
    const existing = previous ?? match;
    if (previous && match && match.providerId !== previous.providerId) throw new HttpError(409, 'That account already has a separate connection.');
    const count = accounts.filter((a) => a.client.vendor === client.vendor).length;
    const base = ACCOUNT_PROVIDERS[client.vendor].name;
    return {
      providerId: existing?.providerId ?? newId('pv'),
      label: existing?.label ?? (count ? `${base} ${count + 1}` : base),
      client,
      subject,
      tokens,
      planWasAuthorized: client.vendor === 'chatgpt' ? !!tokens || existing?.planWasAuthorized || !!existing?.tokens : undefined,
    };
  }
}

function onLoopback(c: Ctx): boolean {
  const host = c.req.headers.host ?? '';
  return isLoopbackAddress(c.req.socket.remoteAddress) && /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i.test(host) &&
    !c.req.headers.forwarded && !c.req.headers['x-forwarded-for'];
}

export function registerProviderAccountRoutes(r: Router, accounts: ProviderAccountManager): void {
  const local = (c: Ctx) => {
    if (!onLoopback(c)) throw new HttpError(403, 'Connect and manage official accounts in Super Codex on the host computer.');
  };
  r.get('/api/provider-accounts', (c) => accounts.status(onLoopback(c)));
  r.post('/api/provider-accounts/start', (c) => {
    local(c);
    return accounts.start(c.body);
  });
  r.get('/api/provider-accounts/attempt/:id', (c) => {
    local(c);
    return accounts.result(c.params.id);
  });
  r.del('/api/provider-accounts/attempt/:id', (c) => {
    local(c);
    return accounts.cancel(c.params.id);
  });
  r.del('/api/provider-accounts/:providerId', (c) => {
    local(c);
    return accounts.disconnect(c.params.providerId);
  });
}
