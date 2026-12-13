import fsp from 'node:fs/promises';
import type { Provider } from '../../../../shared/types.ts';
import { ProviderError, dispatcherFor, errorFromResponse, hasVersionSuffix, httpRequest, joinUrl } from '../../../net.ts';
import { CLAUDE_MAX_EDGE, shrinkImage } from '../../../images.ts';
import { appVersion } from '../../../paths.ts';
import { safeJsonParse } from '../../../util.ts';
import type { ModelRequest, Quirks } from './types.ts';

export const USER_AGENT = `SuperCodex/${appVersion()} (${process.platform}; ${process.arch}) node/${process.versions.node}`;

/**
 * Headers every request to a provider carries: `base`, then one `user-agent` (the provider's
 * own when it sets one, as the `userAgent` option or as a header in any letter case; ours
 * otherwise), then the provider's extra headers.
 */
export function providerHeaders(provider: Pick<Provider, 'headers' | 'options'>, base: Record<string, string> = {}): Record<string, string> {
  const merged = new Map<string, [string, string]>();
  let own = provider.options?.userAgent?.trim() || '';
  for (const [k, v] of [...Object.entries(base), ...Object.entries(provider.headers ?? {})]) {
    if (k.toLowerCase() === 'user-agent') continue;
    merged.set(k.toLowerCase(), [k, v]);
  }
  for (const [k, v] of Object.entries(provider.headers ?? {})) {
    if (k.toLowerCase() === 'user-agent') own ||= String(v).trim();
  }
  return { ...Object.fromEntries(merged.values()), 'user-agent': own || USER_AGENT };
}

/** Bytes of base64 kept for images re-sent with every request. */
const IMAGE_CACHE_BYTES = 128 * 1024 * 1024;
/** An image as a request carries it; `mediaType`, `width` and `height` are known for Claude's copies. */
export type CachedImage = { b64: string; mediaType?: string; width?: number; height?: number };
const imageCache = new Map<string, { stamp: string; image: CachedImage }>();
let imageCacheBytes = 0;

/**
 * Read an attachment, cached under `key` because the same image is re-sent on every request. The
 * file's size and modification time are part of the key: an image rewritten at the same path is
 * read again. Undefined when the file can no longer be read (moved or deleted since): the history
 * still refers to it, and one lost image must not make every later request of the thread fail.
 */
async function cachedImage(file: string, key: string, prepare: (data: Buffer) => Promise<CachedImage>): Promise<CachedImage | undefined> {
  let stamp: string;
  try {
    const st = await fsp.stat(file);
    stamp = `${st.size}|${st.mtimeMs}`;
  } catch {
    return undefined;
  }
  const hit = imageCache.get(key);
  if (hit && hit.stamp === stamp) {
    // Most recently used last.
    imageCache.delete(key);
    imageCache.set(key, hit);
    return hit.image;
  }
  let image: CachedImage;
  try {
    image = await prepare(await fsp.readFile(file));
  } catch {
    return undefined;
  }
  // (Looked up again: a concurrent read of the same file may have stored it meanwhile.)
  const prev = imageCache.get(key);
  if (prev) {
    imageCache.delete(key);
    imageCacheBytes -= prev.image.b64.length;
  }
  if (image.b64.length <= IMAGE_CACHE_BYTES) {
    imageCache.set(key, { stamp, image });
    imageCacheBytes += image.b64.length;
    for (const [k, v] of imageCache) {
      if (imageCacheBytes <= IMAGE_CACHE_BYTES) break;
      imageCache.delete(k);
      imageCacheBytes -= v.image.b64.length;
    }
  }
  return image;
}

/** An attachment as base64, as it is on disk. */
export async function imageBase64(file: string): Promise<string | undefined> {
  return (await cachedImage(file, file, async (data) => ({ b64: data.toString('base64') })))?.b64;
}

/** An attachment as Claude is sent it: no longer on its long edge than Claude reads (see images.ts). */
export async function claudeImage(file: string, mediaType: string): Promise<(CachedImage & { mediaType: string }) | undefined> {
  const image = await cachedImage(file, `claude\0${file}`, async (data) => {
    const pic = await shrinkImage(data, mediaType, CLAUDE_MAX_EDGE);
    return { b64: pic.data.toString('base64'), mediaType: pic.mediaType, width: pic.width, height: pic.height };
  });
  return image && { ...image, mediaType: image.mediaType ?? mediaType };
}

export async function imageDataUrl(file: string, mediaType: string): Promise<string | undefined> {
  const b64 = await imageBase64(file);
  return b64 === undefined ? undefined : `data:${mediaType};base64,${b64}`;
}

/** What the model is told in place of an image that can no longer be read. */
export function missingImageText(file: string): string {
  return `[image no longer available: ${file}]`;
}

/**
 * Candidate URLs for an OpenAI-style endpoint. Bases are accepted with or without the
 * version segment ("https://host", "https://host/v1"), because relays document both.
 */
export function endpointCandidates(base: string, tail: string, version = 'v1'): string[] {
  const b = base.replace(/\/+$/, '');
  if (hasVersionSuffix(b)) return [joinUrl(b, tail)];
  return [joinUrl(b, `${version}/${tail}`), joinUrl(b, tail)];
}

// ── Full-URL mode (`options.fullUrl = 'on'`, CC Switch's `isFullUrl`): `baseUrl` is the complete
// request URL and is used verbatim; only query parameters the adapter needs (`alt=sse`…) are
// added when the URL does not set them. Model listing derives its URL from it.

export function isFullUrl(provider: Pick<Provider, 'options'>): boolean {
  return provider.options?.fullUrl === 'on';
}

/** Model-listing URL for a full request URL (CC Switch: `…/v1/…` → `…/v1/models`, else the parent path + `/v1/models`). */
export function modelsUrlFromFullUrl(full: string): string {
  let u: URL;
  try {
    u = new URL(full.trim());
  } catch {
    throw new ProviderError('INVALID_REQUEST', `Invalid full request URL: ${full}`);
  }
  const path = u.pathname.replace(/\/+$/, '');
  for (const version of ['/v1/', '/v1beta/']) {
    const i = path.indexOf(version);
    if (i >= 0) return `${u.origin}${path.slice(0, i)}${version}models`;
  }
  const slash = path.lastIndexOf('/');
  if (slash < 0 || !path) throw new ProviderError('INVALID_REQUEST', 'Cannot derive the model-listing URL from this full URL; set a models URL instead.');
  return `${u.origin}${path.slice(0, slash)}/v1/models`;
}

function withQueryOf(target: string, built: string): string {
  let t: URL;
  let b: URL;
  try {
    t = new URL(target);
    b = new URL(built);
  } catch {
    return target;
  }
  for (const [k, v] of b.searchParams) if (!t.searchParams.has(k)) t.searchParams.append(k, v);
  return t.toString();
}

/** The URL to call: `built` normally; in full-URL mode the provider's own URL (or, for `models`, the derived listing URL). */
export function requestUrl(provider: Provider, built: string, kind: 'request' | 'models' = 'request'): string {
  if (!isFullUrl(provider)) return built;
  const full = requireBase(provider).trim();
  return withQueryOf(kind === 'models' ? modelsUrlFromFullUrl(full) : full, built);
}

/** OpenAI-style URL candidates for `tail` (`responses`, `chat/completions`, `models`), honouring full-URL mode. */
export function providerUrls(provider: Provider, tail: string): string[] {
  if (isFullUrl(provider)) return [tail === 'models' ? modelsUrlFromFullUrl(requireBase(provider)) : requireBase(provider).trim()];
  return endpointCandidates(requireBase(provider), tail);
}

/** For SDK clients that build their own paths: in full-URL mode, requests go to the provider's URL instead. */
export function fullUrlFetch(provider: Provider, f: typeof fetch): typeof fetch {
  if (!isFullUrl(provider)) return f;
  return ((input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    let path = '';
    try {
      path = new URL(raw).pathname;
    } catch {
      return f(input, init);
    }
    const kind = /\/models(\/|$)/.test(path) ? 'models' : 'request';
    return f(requestUrl(provider, raw, kind), init);
  }) as typeof fetch;
}

/** The error body carries an API error code (`model_not_found`): the route exists. */
function hasApiCode(err: ProviderError): boolean {
  const code = safeJsonParse<{ error?: { code?: unknown } }>(err.body ?? '')?.error?.code;
  return typeof code === 'string' && code.trim() !== '';
}

/** POST a JSON body, probing URL shapes on 404/405 and remembering the one that works. */
export async function postJson(
  req: Pick<ModelRequest, 'provider' | 'settings' | 'signal'>,
  quirks: Quirks,
  candidates: string[],
  headers: Record<string, string>,
  body: unknown,
): Promise<Response> {
  // A remembered URL only applies while it is still one of the candidates (e.g. full-URL mode toggled).
  const urls = quirks.url && candidates.includes(quirks.url) ? [quirks.url] : candidates;
  let lastErr: ProviderError | undefined;
  for (const url of urls) {
    const res = await httpRequest({
      url,
      headers: providerHeaders(req.provider, { 'content-type': 'application/json', accept: 'text/event-stream', ...headers }),
      body,
      signal: req.signal,
      dispatcher: dispatcherFor(req.settings, req.provider),
    });
    if (res.ok) {
      quirks.url = url;
      return res;
    }
    const err = await errorFromResponse(res);
    // Only a "no such route" answer justifies trying the next URL shape. A 404 that is the API's
    // own answer (`model_not_found`…) comes from the right URL: it is what the user must see.
    if (!(res.status === 404 || res.status === 405) || urls.length === 1 || (res.status === 404 && hasApiCode(err))) throw err;
    // When no shape works, the first (the documented one) says best what is wrong.
    lastErr ??= err;
  }
  throw lastErr ?? new ProviderError('NOT_FOUND', 'Endpoint not found');
}

export function requireKey(provider: Provider): string {
  if (provider.apiKey) return provider.apiKey;
  // Local runtimes (Ollama, LM Studio) accept any token.
  try {
    const h = new URL(provider.baseUrl ?? '').hostname;
    // (A URL's hostname keeps the brackets of an IPv6 address.)
    if (h === 'localhost' || h === '127.0.0.1' || h === '[::1]') return 'local';
  } catch {
    /* fall through */
  }
  throw new ProviderError('AUTH', `No API key configured for “${provider.name}”.`);
}

export function requireBase(provider: Provider): string {
  if (!provider.baseUrl) throw new ProviderError('INVALID_REQUEST', `No base URL configured for “${provider.name}”.`);
  return provider.baseUrl;
}

/** Arguments as the JSON text the transcript streams: gateways occasionally send an object instead of a string. */
export function argsText(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  return typeof raw === 'string' ? raw : JSON.stringify(raw);
}

/** Parse tool-call arguments; models occasionally emit an empty string for no-arg calls. */
export function parseArgs(value: unknown): { args: Record<string, unknown>; ok: boolean } {
  if (value && typeof value === 'object' && !Array.isArray(value)) return { args: value as Record<string, unknown>, ok: true };
  const raw = argsText(value);
  if (!raw.trim()) return { args: {}, ok: true };
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? { args: v as Record<string, unknown>, ok: true } : { args: { value: v }, ok: true };
  } catch {
    return { args: { __raw: raw }, ok: false };
  }
}

/** Lowest-cost reasoning setting for auxiliary calls. */
export function minimalEffort(efforts: string[] | undefined): string | null {
  if (!efforts?.length) return null;
  for (const e of ['none', 'off', 'minimal', 'low']) if (efforts.includes(e)) return e;
  return efforts[0];
}

export function effectiveEffort(req: ModelRequest): string | null {
  if (req.purpose && req.purpose !== 'turn') return minimalEffort(req.model.efforts);
  const e = req.effort ?? req.model.defaultEffort ?? null;
  if (!e) return null;
  const list = req.model.efforts;
  // A level the model does not list is still sent as-is only when the list is unknown.
  if (list && list.length && !list.includes(e)) return req.model.defaultEffort ?? null;
  return e;
}
