import { Agent, Dispatcher, EnvHttpProxyAgent, ProxyAgent, fetch as undiciFetch } from 'undici';
import type { Provider, Settings } from '../shared/types.ts';
import fs from 'node:fs';
import { environmentProxies } from './proxy-url.ts';
import { abortError, errMessage, isAbort } from './util.ts';

/**
 * Wire trace of the conversation with model providers, for working out what an endpoint really
 * sends (third-party relays differ in small ways): set `SUPER_CODEX_API_TRACE` to a file path.
 * Each request is logged as method, URL and a shortened body, each stream event as it arrives.
 * Request headers, where the key travels, are never written.
 */
const API_TRACE = process.env.SUPER_CODEX_API_TRACE?.trim() || '';

function shorten(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}… (${value.length} chars)` : value;
  if (value === null || typeof value !== 'object' || depth > 8) return value;
  if (Array.isArray(value)) return value.length > 12 ? [...value.slice(0, 12).map((v) => shorten(v, depth + 1)), `… (${value.length} items)`] : value.map((v) => shorten(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, /key|token$|secret|authorization|password/i.test(k) && typeof v === 'string' ? '[redacted]' : shorten(v, depth + 1)]));
}

/** Also used by the adapter that talks through a vendor SDK instead of `httpRequest`. */
export function apiTrace(kind: string, what: unknown): void {
  if (!API_TRACE) return;
  try {
    fs.appendFileSync(API_TRACE, `${new Date().toISOString()} ${kind} ${typeof what === 'string' ? what : JSON.stringify(shorten(what))}\n`);
  } catch {
    /* a trace must never break a request */
  }
}

/** A failed call to a model provider, classified so the agent loop knows whether to retry. */
export class ProviderError extends Error {
  status?: number;
  code:
    | 'AUTH'
    | 'QUOTA'
    | 'RATE_LIMIT'
    | 'CONTEXT_WINDOW'
    | 'INVALID_REQUEST'
    | 'NOT_FOUND'
    | 'SERVER'
    | 'TRANSPORT'
    | 'TIMEOUT'
    | 'STREAM'
    | 'REFUSAL'
    | 'UNKNOWN';
  retryable: boolean;
  retryAfterMs?: number;
  body?: string;
  providerCode?: string;
  requestId?: string;
  constructor(code: ProviderError['code'], message: string, opts: { status?: number; retryable?: boolean; retryAfterMs?: number; body?: string; providerCode?: string; requestId?: string } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? (code === 'RATE_LIMIT' || code === 'SERVER' || code === 'TRANSPORT' || code === 'TIMEOUT' || code === 'STREAM');
    this.retryAfterMs = opts.retryAfterMs;
    this.body = opts.body;
    this.providerCode = opts.providerCode;
    this.requestId = opts.requestId;
  }
}

const dispatchers = new Map<string, Dispatcher>();
const TIMEOUTS = { headersTimeout: 10 * 60_000, bodyTimeout: 0, connect: { timeout: 30_000 } };
/** Explicit proxy routes kept at once (any string a provider names becomes one). */
const MAX_PROXY_ROUTES = 16;

function environmentAgent() {
  return new EnvHttpProxyAgent({ ...TIMEOUTS, ...environmentProxies(process.env) });
}

/**
 * The environment route under one lasting handle. SDK clients and MCP connections keep the
 * dispatcher they were built with, so a change of proxy swaps what is behind the handle
 * instead of closing the handle under them.
 */
class EnvRoute extends Dispatcher {
  private inner = environmentAgent();
  override dispatch(opts: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean {
    return this.inner.dispatch(opts, handler);
  }
  /** Build the route anew from the proxy variables; requests in flight finish on the old one, which is closed once they are done. */
  renew(): void {
    const old = this.inner;
    this.inner = environmentAgent();
    void old.close().catch(() => {});
  }
  override close(...args: any[]): any {
    return (this.inner.close as (...a: any[]) => any)(...args);
  }
  override destroy(...args: any[]): any {
    return (this.inner.destroy as (...a: any[]) => any)(...args);
  }
}

/** Pick the outbound route (direct / environment proxy / explicit proxy) for a provider. */
export function dispatcherFor(settings: Settings, provider?: Pick<Provider, 'proxy'>): Dispatcher {
  let key: string;
  const p = provider?.proxy;
  if (p && p !== 'auto') key = p === 'direct' ? 'direct' : `proxy:${p}`;
  else if (settings.proxy.mode === 'none') key = 'direct';
  else if (settings.proxy.mode === 'custom' && settings.proxy.url) key = `proxy:${settings.proxy.url}`;
  else key = 'env';
  let d = dispatchers.get(key);
  if (d) {
    // Most recently used last, so the oldest explicit route is the one let go.
    dispatchers.delete(key);
    dispatchers.set(key, d);
    return d;
  }
  if (key === 'direct') d = new Agent(TIMEOUTS);
  else if (key === 'env') d = new EnvRoute();
  else d = new ProxyAgent({ uri: key.slice('proxy:'.length), ...TIMEOUTS });
  dispatchers.set(key, d);
  if (key.startsWith('proxy:')) {
    const proxies = [...dispatchers.keys()].filter((k) => k.startsWith('proxy:'));
    // Only forgotten, not closed: whoever still holds an old route (a request in flight, a
    // cached SDK client) keeps using it, and it goes away with its last user.
    for (const k of proxies.slice(0, Math.max(0, proxies.length - MAX_PROXY_ROUTES))) dispatchers.delete(k);
  }
  return d;
}

/** The proxy variables changed (the system proxy was switched): build the environment route anew. */
export function resetEnvRoute(): void {
  (dispatchers.get('env') as EnvRoute | undefined)?.renew();
}

export type FetchLike = (url: string, init?: RequestInit & { dispatcher?: Dispatcher }) => Promise<Response>;

/** A `fetch` bound to a dispatcher; structurally compatible with the WHATWG fetch SDKs expect. */
export function fetchWith(dispatcher: Dispatcher): typeof fetch {
  return ((input: any, init?: any) => undiciFetch(input, { ...(init ?? {}), dispatcher })) as unknown as typeof fetch;
}

export interface HttpStreamOptions {
  url: string;
  method?: string;
  headers: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  dispatcher: Dispatcher;
  redirect?: RequestRedirect;
  /** Abort when no bytes arrive for this long. */
  idleTimeoutMs?: number;
}

/** Issue a request and return the raw response, mapping transport failures to ProviderError. */
export async function httpRequest(opts: HttpStreamOptions): Promise<Response> {
  try {
    // The query string can carry a key (Gemini's `?key=`): only the path is traced.
    if (API_TRACE) apiTrace('>', { method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'), url: opts.url.split('?')[0], body: typeof opts.body === 'string' ? '(text)' : opts.body });
    const res = (await undiciFetch(opts.url, {
      method: opts.method ?? (opts.body === undefined ? 'GET' : 'POST'),
      headers: opts.headers,
      body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body),
      signal: opts.signal,
      dispatcher: opts.dispatcher,
      redirect: opts.redirect,
    })) as unknown as Response;
    if (API_TRACE) apiTrace('<', `HTTP ${res.status} ${res.headers.get('content-type') ?? ''}`);
    return res;
  } catch (e) {
    if (isAbort(e) || opts.signal?.aborted) throw abortError();
    const cause = (e as { cause?: unknown }).cause;
    const detail = cause ? `${errMessage(e)}: ${errMessage(cause)}` : errMessage(e);
    let host = opts.url;
    try {
      host = new URL(opts.url).host;
    } catch {
      /* keep full url */
    }
    throw new ProviderError('TRANSPORT', `Cannot reach ${host} (${detail})`);
  }
}

/**
 * How providers say that the account has nothing left to spend. Not a bare "billing": rate-limit
 * messages link to the billing page too ("…by adding a payment method at …/account/billing").
 */
export const OUT_OF_CREDIT = /insufficient.{0,12}(quota|balance|credit|funds)|quota.{0,12}exceeded|exceeded your (current )?quota|check your (plan and )?billing|billing.{0,20}(not active|inactive|hard limit|required)|余额不足|余额已用尽|欠费|额度不足/;

/**
 * How a gateway says the answer was cut off on its side and asking again may work ("Upstream
 * response ended before completion. The client may retry automatically.", seen from relays).
 */
const TRANSIENT = /\bupstream\b|ended before|before (it )?complet|prematurely|unexpected(ly)? (eof|end)|\beof\b|connection (was )?(reset|closed|lost|aborted|interrupted|error)|reset by peer|socket hang up|stream.?(was )?(error|closed|interrupted|terminated|disconnected)|timed? ?out|deadline exceeded|temporar(il)?y|try again|retry|overloaded|unavailable|bad.?gateway|internal.?(server.?)?error|server.?error|服务繁忙|稍后重试|请重试|上游/;
/** Wording that means asking again cannot help, whatever else the message says. */
const TERMINAL = /invalid.{0,20}(api.?key|token)|unauthori[sz]ed|authenticat|forbidden|permission|not allowed|content.?(filter|policy)|moderation|safety|not found|does not exist|context.{0,20}(length|window)|too many tokens/;

/**
 * Whether an error sent inside a stream is worth asking again for. Such errors carry no HTTP
 * status and often a code of the gateway's own: the wording is all there is to tell a dropped
 * upstream connection from a request that will never succeed.
 */
export function transientStreamError(text: string): boolean {
  const s = text.toLowerCase();
  return !OUT_OF_CREDIT.test(s) && !TERMINAL.test(s) && TRANSIENT.test(s);
}

export function chatgptPlanErrorCode(code: string | undefined): ProviderError['code'] | undefined {
  switch (code) {
    case 'subscription_sharing_usage_limit_exceeded':
      return 'QUOTA';
    case 'subscription_sharing_usage_unavailable':
    case 'subscription_sharing_user_unavailable':
      return 'SERVER';
    case 'subscription_sharing_unsupported_capability':
      return 'INVALID_REQUEST';
    case 'subscription_sharing_user_not_eligible':
    case 'subscription_sharing_route_not_supported':
    case 'subscription_sharing_invalid_user':
    case 'chatpass_v2_scope_not_authorized':
    case 'chatpass_v2_invalid_authorization_context':
      return 'AUTH';
  }
}

/** Turn a non-2xx response into a classified ProviderError. */
export async function errorFromResponse(res: Response, redact?: (text: string) => string): Promise<ProviderError> {
  let body = '';
  try {
    body = await res.text();
  } catch {
    /* ignore */
  }
  const safeBody = redact ? redact(body) : body;
  if (API_TRACE) apiTrace('<', { status: res.status, errorBody: safeBody.slice(0, 3000) });
  let message = body.slice(0, 2000);
  let providerCode = '';
  try {
    const j = JSON.parse(body);
    const err = j.error ?? j;
    if (typeof err === 'string') message = err;
    else {
      message = err.message ?? j.message ?? j.msg ?? j.detail ?? message;
      providerCode = String(err.code ?? err.type ?? err.status ?? '');
    }
  } catch {
    if (/<html/i.test(body)) message = `HTTP ${res.status} ${res.statusText}`.trim();
  }
  if (typeof message !== 'string') message = JSON.stringify(message);
  // A refusal without a word of explanation (seen from relays for models they list but do not
  // actually serve): say so, since the bare status reads like a fault in the request.
  const silent = !message.trim() && res.status >= 400 && res.status < 500 && res.status !== 401 && res.status !== 403 && res.status !== 404 && res.status !== 429;
  message = message.trim() || `HTTP ${res.status} ${res.statusText}`.trim();
  if (silent) message += ' — the endpoint gave no reason. It may list this model without serving it, or not accept this protocol for it.';
  const status = res.status;
  const lower = `${message} ${providerCode}`.toLowerCase();
  let retryAfter = parseRetryAfter(res.headers.get('retry-after'));
  // A limit that names its wait is taken at its word. A gateway that is down and asks for a
  // minute between tries (seen from relays answering 502) is not: five such waits would hold a
  // turn for five minutes, when the user would rather know, or switch model.
  if (retryAfter !== undefined && (status >= 500 || status === 409)) retryAfter = Math.min(retryAfter, 20_000);
  const opts = {
    status,
    retryAfterMs: retryAfter,
    body: safeBody.slice(0, 4000),
    providerCode: redact && providerCode ? redact(providerCode) : undefined,
    requestId: redact?.(res.headers.get('x-request-id') ?? '') || undefined,
  };
  if (redact) {
    message = redact(message);
    const planCode = chatgptPlanErrorCode(providerCode);
    if (planCode) return new ProviderError(planCode, message, opts);
  }
  // Relays answer 403 for an empty balance as readily as for a bad key.
  if (status === 401 || status === 403) return new ProviderError(OUT_OF_CREDIT.test(lower) ? 'QUOTA' : 'AUTH', message, opts);
  if (/context.{0,20}(length|window)|maximum context|too many tokens|prompt is too long|context_length_exceeded|exceeds? the (model'?s )?(maximum|context)/.test(lower)) {
    return new ProviderError('CONTEXT_WINDOW', message, opts);
  }
  if (status === 402 || OUT_OF_CREDIT.test(lower)) {
    return new ProviderError('QUOTA', message, opts);
  }
  if (status === 429) return new ProviderError('RATE_LIMIT', message, opts);
  if (status === 404) return new ProviderError('NOT_FOUND', message, opts);
  if (status === 408) return new ProviderError('TIMEOUT', message, opts);
  if (status >= 500 || status === 409) return new ProviderError('SERVER', message, opts);
  if (status === 400 || status === 413 || status === 422) return new ProviderError('INVALID_REQUEST', message, opts);
  return new ProviderError('UNKNOWN', message, opts);
}

function parseRetryAfter(v: string | null): number | undefined {
  if (!v) return undefined;
  const n = Number(v);
  if (Number.isFinite(n)) return n > 0 ? Math.min(n * 1000, 120_000) : undefined;
  const wait = Date.parse(v) - Date.now();
  return wait > 0 ? Math.min(wait, 120_000) : undefined;
}

export interface SseMessage {
  event?: string;
  data: string;
}

/**
 * Parse a Server-Sent Events body. Tolerates CRLF, comments, multi-line `data:` and
 * servers that omit the trailing blank line; enforces an idle timeout between chunks.
 */
export async function* sseEvents(res: Response, opts: { signal?: AbortSignal; idleTimeoutMs?: number; redactTrace?: (text: string) => string } = {}): AsyncGenerator<SseMessage> {
  if (!res.body) throw new ProviderError('STREAM', 'Response has no body');
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const decoder = new TextDecoder();
  const idle = opts.idleTimeoutMs ?? 5 * 60_000;
  let buf = '';
  let event: string | undefined;
  let data: string[] = [];

  const flush = (): SseMessage | undefined => {
    if (!data.length && !event) return undefined;
    const msg = { event, data: data.join('\n') };
    event = undefined;
    data = [];
    if (API_TRACE) {
      const text = opts.redactTrace ? opts.redactTrace(msg.data) : msg.data;
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        /* not JSON: logged as text */
      }
      const event = msg.event && opts.redactTrace ? opts.redactTrace(msg.event) : msg.event;
      apiTrace('<', { event, data: body });
    }
    return msg;
  };

  try {
    while (true) {
      let timer: NodeJS.Timeout | undefined;
      const chunk = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new ProviderError('TIMEOUT', `No data from the provider for ${Math.round(idle / 1000)}s`)), idle);
        }),
      ])
        .catch((e) => {
          if (e instanceof ProviderError) throw e;
          if (isAbort(e) || opts.signal?.aborted) throw abortError();
          throw new ProviderError('STREAM', `Stream interrupted: ${errMessage(e)}`);
        })
        .finally(() => clearTimeout(timer));
      if (chunk.done) break;
      buf += decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        let line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line === '') {
          const msg = flush();
          if (msg) yield msg;
          continue;
        }
        if (line.startsWith(':')) continue;
        const colon = line.indexOf(':');
        const field = colon < 0 ? line : line.slice(0, colon);
        let value = colon < 0 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) value = value.slice(1);
        if (field === 'event') event = value;
        else if (field === 'data') data.push(value);
      }
    }
    buf += decoder.decode();
    if (buf.trim().startsWith('data:')) data.push(buf.trim().slice(5).trimStart());
    const last = flush();
    if (last) yield last;
  } finally {
    reader.cancel().catch(() => {});
  }
}

/** Join a base URL and a path, tolerating bases given with or without a version segment. */
export function joinUrl(base: string, pathPart: string): string {
  return base.replace(/\/+$/, '') + '/' + pathPart.replace(/^\/+/, '');
}

/** True when the URL path already ends in an API version segment like `/v1` or `/v4`. */
export function hasVersionSuffix(base: string): boolean {
  try {
    return /\/v\d+[a-z]*\d*$/i.test(new URL(base).pathname.replace(/\/+$/, ''));
  } catch {
    return /\/v\d+[a-z]*\d*\/*$/i.test(base);
  }
}

export async function getJson<T>(opts: HttpStreamOptions): Promise<T> {
  const res = await httpRequest(opts);
  if (!res.ok) throw await errorFromResponse(res);
  return (await res.json()) as T;
}
