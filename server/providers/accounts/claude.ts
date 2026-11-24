import { readFile } from 'node:fs/promises';
import { request as undiciRequest } from 'undici';
import type { Settings } from '../../../shared/types.ts';
import { dispatcherFor } from '../../net.ts';
import { abortError } from '../../util.ts';

const AUTH_ORIGIN = 'https://auth.claude.com';
const CLIENT_ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_REPLAY_WINDOW_MS = 30_000;

export interface ClaudeOAuthConfig {
  clientId: string;
  userProfileId: string;
  assertionFile: string;
}

export interface ClaudeTokens {
  accessToken: string;
  refreshToken: string;
  /** Unix epoch milliseconds. */
  expiresAt: number;
  refreshExpiresAt?: number;
}

export class ClaudeRefreshError extends Error {
  readonly requiresRelink: boolean;
  /** Minimum wait before retrying a refresh that Claude throttled. */
  readonly retryAfterMs?: number;

  constructor(message: string, requiresRelink: boolean, retryAfterMs?: number) {
    super(message);
    this.name = 'ClaudeRefreshError';
    this.requiresRelink = requiresRelink;
    this.retryAfterMs = retryAfterMs;
  }
}

export function claudeOAuthConfig(): ClaudeOAuthConfig | undefined {
  const clientId = process.env.SUPER_CODEX_CLAUDE_OAUTH_CLIENT_ID?.trim();
  const userProfileId = process.env.SUPER_CODEX_CLAUDE_OAUTH_USER_PROFILE_ID?.trim();
  const assertionFile = process.env.ANTHROPIC_IDENTITY_TOKEN_FILE?.trim();
  if (clientId && userProfileId && assertionFile) return { clientId, userProfileId, assertionFile };
  return undefined;
}

type JsonObject = Record<string, unknown>;
type OAuthResponse = {
  kind: 'response';
  status: number;
  data: JsonObject;
  retryAfter?: string;
  requestedAt: number;
};
type OAuthFailure = {
  kind: 'cancelled' | 'setup' | 'unreachable' | 'dropped' | 'timeout' | 'unknown';
  message: string;
};
type OAuthResult = OAuthResponse | OAuthFailure;

const connectFailures = new Set([
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_PRX_TLS', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH',
]);
const droppedConnections = new Set(['UND_ERR_SOCKET', 'UND_ERR_RES_CONTENT_LENGTH_MISMATCH', 'ECONNRESET', 'EPIPE']);
const timeoutFailures = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT']);
const safeRefreshRefusals = new Set(['invalid_client', 'unauthorized_client', 'invalid_scope', 'invalid_request', 'unsupported_grant_type']);

function isOpaqueString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !/[^\x21-\x7e]/.test(value);
}

function parseJsonObject(text: string): JsonObject {
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonObject;
  } catch {
    // A gateway can return an empty body or an HTML error page.
  }
  return {};
}

async function postOAuth(
  config: ClaudeOAuthConfig,
  endpoint: 'par' | 'token' | 'revoke',
  params: Record<string, string>,
  settings: Settings,
  { signal, sendBefore }: { signal?: AbortSignal; sendBefore?: number } = {},
): Promise<OAuthResult> {
  const cancelled: OAuthFailure = { kind: 'cancelled', message: 'Claude authorization was cancelled.' };
  if (signal?.aborted) return cancelled;

  const identityError: OAuthFailure = {
    kind: 'setup',
    message: 'Claude needs a readable workload identity token. Ask your administrator to check the server configuration.',
  };
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;

  // The identity provider rotates this file. Read the assertion fresh for each POST.
  let assertion: string;
  try {
    assertion = (await readFile(config.assertionFile, { encoding: 'utf8', signal: requestSignal })).trim();
  } catch {
    return signal?.aborted ? cancelled : identityError;
  }
  if (!isOpaqueString(assertion)) return identityError;

  let dispatcher: ReturnType<typeof dispatcherFor>;
  try {
    dispatcher = dispatcherFor(settings);
  } catch {
    return { kind: 'setup', message: 'Check the server proxy settings for Claude authorization.' };
  }

  if (signal?.aborted) return cancelled;
  if (timeout.aborted || (sendBefore !== undefined && performance.now() >= sendBefore)) {
    return { kind: 'setup', message: 'Claude authorization could not start in time.' };
  }

  const requestedAt = Date.now();
  try {
    // Undici's single-request API keeps the POST on the fixed host and outside model tracing.
    const response = await undiciRequest(`${AUTH_ORIGIN}/v1/oauth/${endpoint}`, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json' },
      body: JSON.stringify({
        ...params,
        client_id: config.clientId,
        client_assertion_type: CLIENT_ASSERTION_TYPE,
        client_assertion: assertion,
      }),
      dispatcher,
      idempotent: false,
      signal: requestSignal,
    });
    const data = parseJsonObject(await response.body.text());
    const retryAfter = response.headers['retry-after'];
    return { kind: 'response', status: response.statusCode, data, requestedAt, retryAfter: typeof retryAfter === 'string' ? retryAfter : undefined };
  } catch (error) {
    if (signal?.aborted) return cancelled;
    const code = (error as NodeJS.ErrnoException | undefined)?.code ?? '';
    if (timeout.aborted || timeoutFailures.has(code)) {
      return { kind: 'timeout', message: 'Claude authorization timed out.' };
    }
    if (connectFailures.has(code)) {
      return { kind: 'unreachable', message: 'Could not connect to Claude. Check the network or proxy and try again.' };
    }
    return {
      kind: droppedConnections.has(code) ? 'dropped' : 'unknown',
      message: 'Claude did not return an authorization response.',
    };
  }
}

function isThrottled(response: OAuthResponse): boolean {
  return response.status === 429 || (response.status === 503 && response.retryAfter !== undefined && response.data.type === 'error');
}

function responseError(response: OAuthResponse): string {
  if (isThrottled(response)) return 'Claude is limiting authorization requests. Try again later.';
  switch (response.data.error) {
    case 'invalid_client':
      return 'Claude could not verify this app. Ask your administrator to check its OAuth registration and workload identity.';
    case 'unauthorized_client':
    case 'invalid_scope':
      return 'Ask your administrator to check the app’s Linked billing permissions, operator and workspace in Claude Console.';
    case 'invalid_request':
      return 'Claude rejected the authorization request. Check the registered callback and user profile in Claude Console.';
    case 'invalid_grant':
      return 'Claude could not complete the link. Check Linked platforms in Claude Console, then start the link again.';
    case 'user_profile_already_linked':
      return 'This Claude organization or user profile is already linked. Check Linked platforms in Claude Console.';
    default:
      return `Claude returned an unexpected authorization response (HTTP ${response.status}).`;
  }
}

function requireResponse(result: OAuthResult, status: number): OAuthResponse {
  if (result.kind === 'cancelled') throw abortError(result.message);
  if (result.kind !== 'response') throw new Error(result.message);
  if (result.status !== status) throw new Error(responseError(result));
  return result;
}

function expiresAt(requestedAt: number, seconds: unknown): number | undefined {
  if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 0) return undefined;
  const expiry = requestedAt + seconds * 1000;
  return Number.isSafeInteger(expiry) ? expiry : undefined;
}

function readTokens({ data, requestedAt }: OAuthResponse): ClaudeTokens | undefined {
  const { access_token: accessToken, refresh_token: refreshToken, expires_in, refresh_token_expires_in } = data;
  const accessExpiry = expiresAt(requestedAt, expires_in);
  const refreshExpiry = expiresAt(requestedAt, refresh_token_expires_in);
  if (!isOpaqueString(accessToken) || !isOpaqueString(refreshToken) || accessExpiry === undefined) return undefined;
  if (refresh_token_expires_in !== undefined && refreshExpiry === undefined) return undefined;
  const tokens: ClaudeTokens = { accessToken, refreshToken, expiresAt: accessExpiry };
  if (refreshExpiry !== undefined) tokens.refreshExpiresAt = refreshExpiry;
  return tokens;
}

export async function startClaudeOAuth(
  config: ClaudeOAuthConfig,
  request: { redirectUri: string; state: string; challenge: string },
  settings: Settings,
  signal?: AbortSignal,
): Promise<string> {
  const result = await postOAuth(config, 'par', {
    response_type: 'code',
    redirect_uri: request.redirectUri,
    scope: 'billing:attribution offline_access',
    connection_type: 'organization_shared',
    connection_auth_target: 'platform',
    user_profile_id: config.userProfileId,
    state: request.state,
    code_challenge: request.challenge,
    code_challenge_method: 'S256',
  }, settings, { signal });
  const { data } = requireResponse(result, 201);
  if (!isOpaqueString(data.request_uri)) throw new Error('Claude did not return an approval URL. Start the link again.');

  const url = new URL('/oauth/authorize', AUTH_ORIGIN);
  url.searchParams.set('client_id', config.clientId);
  url.searchParams.set('request_uri', data.request_uri);
  return url.href;
}

export async function exchangeClaudeCode(
  config: ClaudeOAuthConfig,
  request: { redirectUri: string; code: string; verifier: string },
  settings: Settings,
  signal?: AbortSignal,
): Promise<{ connectionId: string; tokens: ClaudeTokens }> {
  const result = await postOAuth(config, 'token', {
    grant_type: 'authorization_code',
    redirect_uri: request.redirectUri,
    code: request.code,
    code_verifier: request.verifier,
  }, settings, { signal });
  const response = requireResponse(result, 200);
  const tokens = readTokens(response);
  const connectionId = response.data.connection_id;
  if (!tokens || !isOpaqueString(connectionId)) {
    throw new Error('Claude did not return the connection credentials. Check Linked platforms in Claude Console, then start the link again.');
  }
  return { connectionId, tokens };
}

function retryDelay(header: string | undefined): number | undefined {
  const value = header?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const delay = Number(value) * 1000;
    return Number.isSafeInteger(delay) ? delay : undefined;
  }
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

/** The caller holds the connection across the refresh and atomic storage of the returned pair. */
export async function refreshClaudeOAuth(config: ClaudeOAuthConfig, refreshToken: string, settings: Settings): Promise<ClaudeTokens> {
  if (!isOpaqueString(refreshToken)) throw new ClaudeRefreshError('The Claude connection needs to be linked again.', true);
  const params = { grant_type: 'refresh_token', refresh_token: refreshToken };
  // Leave a full request timeout inside Claude's replay window, measured from the first attempt.
  const sendBefore = performance.now() + REFRESH_REPLAY_WINDOW_MS - REQUEST_TIMEOUT_MS;
  let result = await postOAuth(config, 'token', params, settings);
  const canRecover = result.kind === 'dropped' || (
    result.kind === 'response' && result.status >= 500 && result.data.error !== 'invalid_grant' && !isThrottled(result)
  );
  if (canRecover && performance.now() < sendBefore) {
    result = await postOAuth(config, 'token', params, settings, { sendBefore });
  }

  if (result.kind === 'response' && result.data.error === 'invalid_grant') {
    throw new ClaudeRefreshError('Claude refused this refresh token. Check your organization in Claude Console, then link it again.', true);
  }
  if (result.kind === 'response' && result.status === 200) {
    const tokens = readTokens(result);
    if (tokens && tokens.refreshToken !== refreshToken) return tokens;
  }
  if (canRecover || result.kind === 'timeout' || result.kind === 'unknown') {
    throw new ClaudeRefreshError('Claude could not confirm the refresh. Link your Claude organization again.', true);
  }
  if (result.kind !== 'response') throw new ClaudeRefreshError(result.message, false);
  if (isThrottled(result)) throw new ClaudeRefreshError(responseError(result), false, retryDelay(result.retryAfter));
  if (result.status >= 400 && result.status < 500 && typeof result.data.error === 'string' && safeRefreshRefusals.has(result.data.error)) {
    throw new ClaudeRefreshError(responseError(result), false);
  }
  throw new ClaudeRefreshError('Claude returned an unusable refresh response. Link your Claude organization again.', true);
}

/** True when Claude confirms that this request revoked the connection. */
export async function revokeClaudeOAuth(config: ClaudeOAuthConfig, connectionId: string, settings: Settings): Promise<boolean> {
  if (!isOpaqueString(connectionId)) throw new Error('A Claude connection ID is required to unlink the organization.');
  const result = await postOAuth(config, 'revoke', { connection_id: connectionId }, settings);
  const { data } = requireResponse(result, 200);
  const revoked = data.revoked_connection_ids;
  if (!Array.isArray(revoked) || !revoked.every(isOpaqueString)) {
    throw new Error('Claude did not confirm the result of unlinking. Check Linked platforms in Claude Console.');
  }
  return revoked.includes(connectionId);
}
