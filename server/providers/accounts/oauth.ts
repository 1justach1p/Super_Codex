import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import type { JsonWebKey } from 'node:crypto';
import type { OfficialAccountStart, Settings } from '../../../shared/types.ts';
import { dispatcherFor, fetchWith } from '../../net.ts';
import { HttpError } from '../../util.ts';

export const CHATGPT_API = 'https://api.openai.com/v1';
export const GEMINI_API = 'https://generativelanguage.googleapis.com';
export const CHATGPT_REGISTRATION = 'dynamic_agent_client';
const CHATGPT_SCOPE = 'chatgpt.tokens.use.direct';
const GEMINI_SCOPE = 'https://www.googleapis.com/auth/generative-language.retriever';
const REFRESH_FAILURES = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

const OIDC = {
  chatgpt: {
    issuer: 'https://auth.openai.com',
    authorize: 'https://auth.openai.com/api/accounts/authorize',
    token: 'https://auth.openai.com/api/accounts/oauth/token',
    revoke: 'https://auth.openai.com/api/accounts/oauth/revoke',
    jwks: 'https://auth.openai.com/.well-known/jwks.json',
    scope: CHATGPT_SCOPE,
  },
  gemini: {
    issuer: 'https://accounts.google.com',
    authorize: 'https://accounts.google.com/o/oauth2/v2/auth',
    token: 'https://oauth2.googleapis.com/token',
    revoke: 'https://oauth2.googleapis.com/revoke',
    jwks: 'https://www.googleapis.com/oauth2/v3/certs',
    scope: GEMINI_SCOPE,
  },
};

export interface AccountTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt?: number;
  scopes?: string[];
}

export interface OAuthIdentity {
  subject: string;
  email?: string;
}

export type BrowserClient =
  | { vendor: 'chatgpt'; clientId: string; hostId: string; email?: string }
  | { vendor: 'gemini'; clientId: string; clientSecret: string; project: string; email?: string };

export interface CodeRequest {
  redirectUri: string;
  state: string;
  nonce: string;
  verifier: string;
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  refresh_token_expires_in?: unknown;
  id_token?: unknown;
  scope?: unknown;
  token_type?: unknown;
  error?: unknown;
}

interface SigningKey extends JsonWebKey {
  kid?: string;
  alg?: string;
  use?: string;
}

export type OAuthFetch = (url: string, init: RequestInit, settings: Settings) => Promise<Response>;

const fetchOAuth: OAuthFetch = (url, init, settings) => fetchWith(dispatcherFor(settings))(url, init);

export class OAuthTokenError extends Error {
  readonly requiresRelink: boolean;

  readonly status: number;

  constructor(status: number, code?: string) {
    const requiresRelink = REFRESH_FAILURES.has(code ?? '');
    super(requiresRelink
      ? 'The provider rejected this authorization. Start a new sign-in.'
      : code === 'invalid_client' || code === 'unauthorized_client'
        ? 'The provider rejected the OAuth client configuration.'
        : `The authorization service returned HTTP ${status}. Try again.`);
    this.status = status;
    this.requiresRelink = requiresRelink;
  }
}

export function googleClient(config: OfficialAccountStart['google']): Pick<Extract<BrowserClient, { vendor: 'gemini' }>, 'clientId' | 'clientSecret' | 'project'> {
  const clientId = typeof config?.clientId === 'string' ? config.clientId.trim() : '';
  const clientSecret = typeof config?.clientSecret === 'string' ? config.clientSecret.trim() : '';
  const project = typeof config?.project === 'string' ? config.project.trim() : '';
  if (!/^[0-9]+-[a-z\d-]{1,150}\.apps\.googleusercontent\.com$/i.test(clientId)) throw new HttpError(400, 'Enter a Google Desktop OAuth client ID.');
  if (!/^[\x21-\x7e]{1,256}$/.test(clientSecret)) throw new HttpError(400, 'Enter the client secret from the Google Desktop OAuth credentials.');
  if (!/^(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|\d{6,20})$/.test(project)) throw new HttpError(400, 'Enter the Gemini API Google Cloud project ID or number.');
  return { clientId, clientSecret, project };
}

export function opaqueValue(): string {
  return randomBytes(32).toString('base64url');
}

export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function authorizationUrl(client: BrowserClient, request: CodeRequest, { needsConsent, idTokenHint }: { needsConsent?: boolean; idTokenHint?: string } = {}): string {
  const service = OIDC[client.vendor];
  const url = new URL(service.authorize);
  const params = new URLSearchParams({
    client_id: client.clientId,
    redirect_uri: request.redirectUri,
    response_type: 'code',
    state: request.state,
    nonce: request.nonce,
    code_challenge: pkceChallenge(request.verifier),
    code_challenge_method: 'S256',
  });
  if (client.email) params.set('login_hint', client.email);
  if (client.vendor === 'chatgpt') {
    params.set('resource', CHATGPT_API);
    params.set('scope', `openid profile email offline_access resource.invoke ${service.scope}`);
    params.set('ext_agent_host_id', client.hostId);
    if (needsConsent) params.set('prompt', 'consent');
    if (idTokenHint) params.set('id_token_hint', idTokenHint);
    if (client.clientId === CHATGPT_REGISTRATION) params.set('agent_name_hint', 'Super Codex');
  } else {
    params.set('scope', `openid email ${service.scope}`);
    params.set('access_type', 'offline');
    params.set('prompt', 'consent');
  }
  url.search = params.toString();
  return url.href;
}

function tokenParameters(client: BrowserClient, values: Record<string, string>): URLSearchParams {
  const form = new URLSearchParams({ ...values, client_id: client.clientId });
  if (client.vendor === 'chatgpt') form.set('resource', CHATGPT_API);
  else form.set('client_secret', client.clientSecret);
  return form;
}

function lifetime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value * 1000 : undefined;
}

function grantedScopes(value: TokenResponse, previous?: AccountTokens): string[] {
  return typeof value.scope === 'string' ? value.scope.split(/\s+/).filter(Boolean) : previous?.scopes ?? [];
}

function tokenSet(client: BrowserClient, value: TokenResponse, previous?: AccountTokens): AccountTokens {
  const now = Date.now();
  const expiresIn = lifetime(value.expires_in);
  // Google refreshes access tokens without rotating the existing refresh token.
  const refreshToken = value.refresh_token ?? (client.vendor === 'gemini' ? previous?.refreshToken : undefined);
  const scopes = grantedScopes(value, previous);
  if (!scopes.includes(OIDC[client.vendor].scope)) {
    const detail = client.vendor === 'chatgpt' ? 'ChatGPT plan usage' : 'Gemini API access';
    throw new HttpError(403, `The account did not grant ${detail}.`, 'OAUTH_SCOPE');
  }
  if (typeof value.access_token !== 'string' || !value.access_token || typeof refreshToken !== 'string' || !refreshToken || !expiresIn ||
      (typeof value.token_type === 'string' && value.token_type.toLowerCase() !== 'bearer')) {
    throw new HttpError(502, 'The authorization service did not return a renewable session.');
  }
  const refreshExpiresIn = lifetime(value.refresh_token_expires_in) ?? (client.vendor === 'chatgpt' ? 30 * 24 * 60 * 60_000 : undefined);
  return {
    accessToken: value.access_token,
    refreshToken,
    expiresAt: now + expiresIn,
    refreshExpiresAt: refreshExpiresIn ? now + refreshExpiresIn : previous?.refreshExpiresAt,
    scopes,
  };
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('Invalid record');
  return value as Record<string, unknown>;
}

/** This transport keeps OAuth codes and responses out of the model wire trace. */
export class BrowserOAuth {
  private readonly keys = new Map<string, { expiresAt: number; keys: SigningKey[] }>();

  private readonly request: OAuthFetch;

  constructor(request: OAuthFetch = fetchOAuth) {
    this.request = request;
  }

  private async call(url: string, settings: Settings, init: RequestInit = {}, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(20_000);
    try {
      return await this.request(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([timeout, signal]) : timeout }, settings);
    } catch {
      if (signal?.aborted) throw signal.reason;
      throw new HttpError(502, `Could not reach ${new URL(url).hostname} for authorization. Check the network and proxy settings.`);
    }
  }

  private async token(client: BrowserClient, form: URLSearchParams, settings: Settings, signal?: AbortSignal): Promise<TokenResponse> {
    const res = await this.call(OIDC[client.vendor].token, settings, { method: 'POST', body: form }, signal);
    const value = await res.json().then(record).catch(() => undefined);
    if (!res.ok) throw new OAuthTokenError(res.status, typeof value?.error === 'string' ? value.error : undefined);
    if (!value) throw new HttpError(502, 'The authorization service returned an invalid token response.');
    return value;
  }

  async exchange(client: BrowserClient, code: string, request: CodeRequest, settings: Settings, signal?: AbortSignal): Promise<{ identity: OAuthIdentity; tokens?: AccountTokens; idTokenHint?: string }> {
    const params = tokenParameters(client, { grant_type: 'authorization_code', code, code_verifier: request.verifier, redirect_uri: request.redirectUri });
    const value = await this.token(client, params, settings, signal);
    const identity = await this.identity(client, value.id_token, request.nonce, settings, signal);
    const idTokenHint = client.vendor === 'chatgpt' && typeof value.id_token === 'string' ? value.id_token : undefined;
    if (client.vendor === 'chatgpt' && !grantedScopes(value).includes(CHATGPT_SCOPE)) return { identity, idTokenHint };
    return { identity, tokens: tokenSet(client, value), idTokenHint };
  }

  async refresh(client: BrowserClient, tokens: AccountTokens, settings: Settings): Promise<AccountTokens> {
    const params = tokenParameters(client, { grant_type: 'refresh_token', refresh_token: tokens.refreshToken });
    return tokenSet(client, await this.token(client, params, settings), tokens);
  }

  async revoke(client: BrowserClient, refreshToken: string, settings: Settings): Promise<boolean> {
    const params = new URLSearchParams({ token: refreshToken });
    if (client.vendor === 'chatgpt') {
      params.set('client_id', client.clientId);
      params.set('token_type_hint', 'refresh_token');
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const res = await this.call(OIDC[client.vendor].revoke, settings, { method: 'POST', body: params }).catch(() => undefined);
      await res?.body?.cancel().catch(() => {});
      if (res?.ok) return true;
      if (res && res.status < 500) return false;
      if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return false;
  }

  private async signingKeys(url: string, settings: Settings, signal?: AbortSignal): Promise<SigningKey[]> {
    const response = await this.call(url, settings, {}, signal);
    const data = await response.json().then(record).catch(() => undefined);
    if (!response.ok || !Array.isArray(data?.keys)) throw new HttpError(502, 'The authorization service signing keys are unavailable.');
    const keys = data.keys;
    this.keys.set(url, { expiresAt: Date.now() + 10 * 60_000, keys });
    return keys;
  }

  private async identity(client: BrowserClient, token: unknown, nonce: string, settings: Settings, signal?: AbortSignal): Promise<OAuthIdentity> {
    const invalid = () => new HttpError(502, 'The identity token could not be verified. Start a new sign-in.');
    if (typeof token !== 'string' || token.length > 64_000) throw invalid();
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[a-z0-9_-]+$/i.test(p))) throw invalid();
    const [header, payload, signature] = parts;
    let meta: Record<string, unknown>;
    let claims: Record<string, unknown>;
    try {
      meta = record(JSON.parse(Buffer.from(header, 'base64url').toString('utf8')));
      claims = record(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
    } catch {
      throw invalid();
    }
    if (meta.alg !== 'RS256' || typeof meta.kid !== 'string' || !meta.kid) throw invalid();
    const service = OIDC[client.vendor];
    const match = (key: SigningKey) => key && key.kid === meta.kid && key.kty === 'RSA' && (!key.alg || key.alg === 'RS256') && (!key.use || key.use === 'sig');
    const cached = this.keys.get(service.jwks);
    const key = (cached && cached.expiresAt > Date.now() ? cached.keys.find(match) : undefined) ?? (await this.signingKeys(service.jwks, settings, signal)).find(match);
    if (!key) throw invalid();
    try {
      if (!verify('RSA-SHA256', Buffer.from(`${header}.${payload}`), createPublicKey({ key, format: 'jwk' }), Buffer.from(signature, 'base64url'))) throw invalid();
    } catch {
      throw invalid();
    }
    const issuerOk = claims.iss === service.issuer || (client.vendor === 'gemini' && claims.iss === 'accounts.google.com');
    const audienceOk = claims.aud === client.clientId || (Array.isArray(claims.aud) && claims.aud.includes(client.clientId) && (claims.aud.length === 1 || claims.azp === client.clientId));
    const current = Date.now() / 1000;
    if (!issuerOk || !audienceOk || (claims.azp !== undefined && claims.azp !== client.clientId) || claims.nonce !== nonce ||
        typeof claims.exp !== 'number' || !Number.isFinite(claims.exp) || claims.exp <= current ||
        (typeof claims.nbf === 'number' && claims.nbf > current + 60) ||
        typeof claims.sub !== 'string' || !claims.sub) throw invalid();
    const email = typeof claims.email === 'string' && claims.email.length < 256 ? claims.email : undefined;
    return { subject: claims.sub, email };
  }
}
