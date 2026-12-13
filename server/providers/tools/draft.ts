import type { Provider, ProviderType } from '../../../shared/types.ts';
import { HttpError } from '../../util.ts';
import { MASK, isSecretHeader, mergeHeaders } from '../fields.ts';
import type { ProviderRegistry } from '../registry.ts';
import { isNativeType, unmaskProxy } from '../registry.ts';

/** Connection settings sent by the UI for a provider that may not be saved yet. */
export interface DraftInput {
  providerId?: string;
  type?: ProviderType;
  baseUrl?: string;
  apiKey?: string;
  headers?: Record<string, string>;
  options?: Record<string, string>;
  proxy?: string;
  modelsUrl?: string;
}

function stringMap(v: unknown, field: string): Record<string, string> | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'object' || Array.isArray(v)) throw new HttpError(400, `${field} must be an object of strings`);
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, typeof x === 'string' ? x : String(x ?? '')]));
}

export function httpUrl(raw: unknown, field = 'baseUrl'): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) throw new HttpError(400, `${field} is required`);
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    throw new HttpError(400, `${field} is not a valid URL`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new HttpError(400, `${field} must be an http(s) URL`);
  return s;
}

/**
 * A throw-away Provider for a draft: the stored provider (when `providerId` is given) with the
 * draft's fields on top. Omission inherits the saved setting; an explicit empty field clears it.
 */
export function draftProvider(registry: ProviderRegistry, input: DraftInput): Provider {
  const stored = input.providerId ? registry.get(String(input.providerId)) : undefined;
  if (input.providerId && !stored) throw new HttpError(404, 'Provider not found');
  if (stored?.officialAccount) return stored;
  const type = (input.type ?? stored?.type) as ProviderType | undefined;
  if (!type) throw new HttpError(400, 'Provider type is required');
  if (!isNativeType(type)) throw new HttpError(400, `“${type}” providers are run by their own CLI; only API providers can be tested here.`);
  const baseUrl = httpUrl(input.baseUrl ?? stored?.baseUrl);
  const options = input.options === undefined ? stored?.options : stringMap(input.options, 'options');
  const headers = input.headers === undefined ? stored?.headers : mergeHeaders(stringMap(input.headers, 'headers'), stored?.headers);
  if (input.apiKey != null && typeof input.apiKey !== 'string') throw new HttpError(400, 'apiKey must be a string');
  if (input.modelsUrl != null && typeof input.modelsUrl !== 'string') throw new HttpError(400, 'modelsUrl must be a string');
  const useStoredKey = input.apiKey === undefined;
  const apiKey = useStoredKey ? stored?.apiKey : input.apiKey?.trim() || undefined;
  if (apiKey?.includes(MASK)) throw new HttpError(400, 'Enter the replacement key without the placeholder.');
  const modelsUrl = input.modelsUrl === undefined ? stored?.modelsUrl : input.modelsUrl?.trim() ? httpUrl(input.modelsUrl, 'modelsUrl') : undefined;
  // A saved key or secret header only goes to the provider's own addresses (its base URL,
  // endpoints, models URL).
  if (stored) {
    const allowed = new Set([stored.baseUrl, stored.modelsUrl, ...(stored.endpoints ?? []).map((e) => e.url)].map(originOf).filter(Boolean));
    const foreign = [baseUrl, modelsUrl].find((u) => u && !allowed.has(originOf(u)));
    if (foreign && useStoredKey && stored.apiKey) throw new HttpError(400, `The saved API key is only sent to this provider's own addresses; enter the key to use it with ${originOf(foreign)}.`, 'KEY_HOST');
    const saved = foreign ? savedSecretHeaders(input.headers, stored.headers) : [];
    if (saved.length) throw new HttpError(400, `The saved value of the ${saved[0]} header is only sent to this provider's own addresses; enter it again to use it with ${originOf(foreign)}.`, 'KEY_HOST');
  }
  // The client only has the proxy password masked; for the stored proxy it stands for the real one.
  const proxy = typeof input.proxy === 'string' && input.proxy.trim() ? (unmaskProxy(input.proxy.trim(), stored?.proxy) ?? 'auto') : (stored?.proxy ?? 'auto');
  return {
    id: stored?.id ?? 'draft',
    name: stored?.name ?? 'Draft provider',
    type,
    enabled: true,
    runner: 'builtin',
    baseUrl,
    apiKey,
    headers: withUserAgent(headers, options),
    proxy,
    models: stored?.models ?? [],
    defaultModel: stored?.defaultModel,
    options,
    modelsUrl,
    order: 0,
    createdAt: 0,
  };
}

/** Names of the secret headers the draft takes from the stored provider (left out, or sent masked). */
function savedSecretHeaders(next: unknown, stored: Record<string, string> | undefined): string[] {
  const secrets = Object.entries(stored ?? {}).filter(([k, v]) => isSecretHeader(k) && v);
  // No header map at all keeps the stored one (see `draftProvider`).
  if (next == null) return secrets.map(([k]) => k);
  if (typeof next !== 'object') return [];
  const masked = new Set(Object.entries(next as Record<string, unknown>).filter(([, v]) => v === MASK).map(([k]) => k.trim().toLowerCase()));
  return secrets.filter(([k]) => masked.has(k.toLowerCase())).map(([k]) => k);
}

function originOf(u: string | undefined): string {
  try {
    return u ? new URL(u.replace(/\$\{[^}]*\}/g, 'x')).origin.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** Remove a provider's key and secret header values from a message before it reaches a client. */
export function redactSecrets(text: string, p: Pick<Provider, 'apiKey' | 'headers'>): string {
  let s = text;
  const secrets = [p.apiKey, ...Object.entries(p.headers ?? {}).filter(([k]) => isSecretHeader(k)).map(([, v]) => v.replace(/^(Bearer|Basic)\s+/i, ''))];
  for (const v of secrets) if (v && v.length >= 6) s = s.split(v).join('[REDACTED]');
  return s;
}

/**
 * `options.userAgent` as a `user-agent` header: every adapter spreads the provider's headers over
 * its defaults, so this replaces the built-in User-Agent for the tool calls made here.
 */
export function withUserAgent(headers: Record<string, string> | undefined, options: Record<string, string> | undefined): Record<string, string> | undefined {
  const ua = options?.userAgent?.trim();
  if (!ua) return headers;
  if (/[\r\n\0]/.test(ua)) throw new HttpError(400, 'Invalid User-Agent');
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers ?? {})) if (k.toLowerCase() !== 'user-agent') out[k] = v;
  out['user-agent'] = ua;
  return out;
}
