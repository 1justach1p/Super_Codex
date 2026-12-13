// Field-level helpers for provider records: preset template values (`${KEY}` placeholders,
// ported from CC Switch's `useTemplateValues` / `applyTemplateValues`), secret masking for the
// client-facing form, and the alternative-endpoint list (CC Switch `custom_endpoints`).

import type { Provider, ProviderPreset } from '../../shared/types.ts';
import { HttpError, now } from '../util.ts';

/** Shown instead of secret values; sending it back in an update means "unchanged". */
export const MASK = '••••••';

// ───────────────────────────── template values ─────────────────────────────

type TemplateDefs = NonNullable<ProviderPreset['templateValues']>;

/** Replace every `${KEY}` of `values` in all strings of `config` (CC Switch `applyTemplateValues`). */
export function applyTemplateValues<T>(config: T, values: Record<string, string>): T {
  const replace = (s: string) => Object.entries(values).reduce((acc, [k, v]) => (acc.includes(`\${${k}}`) ? acc.split(`\${${k}}`).join(v) : acc), s);
  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return replace(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };
  return walk(config) as T;
}

/**
 * Resolve the values for a preset's placeholders: the given value, else the preset default.
 * Like CC Switch's `validateTemplateValues`, every placeholder that is still referenced must
 * end up non-empty; the first missing one is reported by its label.
 */
export function resolveTemplateValues(defs: TemplateDefs | undefined, given: unknown, referenced: unknown): Record<string, string> {
  if (!defs) return {};
  const input = given && typeof given === 'object' ? (given as Record<string, unknown>) : {};
  const text = JSON.stringify(referenced ?? '');
  const out: Record<string, string> = {};
  for (const [key, def] of Object.entries(defs)) {
    const raw = input[key];
    const value = (typeof raw === 'string' ? raw : raw == null ? '' : String(raw)).trim() || (def.defaultValue ?? '').trim();
    if (!value && text.includes(`\${${key}}`)) throw new HttpError(400, `Missing value for “${def.label}” (${key})`, 'TEMPLATE_VALUE');
    // A value must not smuggle in another URL component or a new placeholder.
    if (/[\s/?#@]|\$\{/.test(value) && !/url/i.test(key)) throw new HttpError(400, `Invalid value for “${def.label}” (${key})`, 'TEMPLATE_VALUE');
    if (value) out[key] = value;
  }
  return out;
}

// ───────────────────────────── secrets ─────────────────────────────

/** Header names whose values are credentials. */
export function isSecretHeader(name: string): boolean {
  return /authorization|key|token(?!s)|secret|cookie|passw|session|credential|signature/i.test(name);
}

// MAX_OUTPUT_TOKENS, CLAUDE_CODE_MAX_CONTEXT_TOKENS, MAX_THINKING_TOKENS etc.
const tokenLimit = /(?:^|_)MAX(?:_[A-Z0-9]+)*_TOKENS$/i;

/** The endpoint and authentication are carried separately from Claude Code's settings. */
export function isClaudeTransportEnv(name: string): boolean {
  return /API_KEY|BASE_URL/i.test(name) || (/TOKEN/i.test(name) && !tokenLimit.test(name));
}

export function isSecretEnv(name: string): boolean {
  // Header lists (`ANTHROPIC_CUSTOM_HEADERS: Authorization: …`) and proxy URLs carry credentials too.
  return /key|secret|passw|credential|headers|(^|_)proxy$/i.test(name) || (/token/i.test(name) && !tokenLimit.test(name));
}

export function maskRecord(rec: Record<string, string> | undefined, secret: (k: string) => boolean): Record<string, string> | undefined {
  if (!rec) return undefined;
  return Object.fromEntries(Object.entries(rec).map(([k, v]) => [k, secret(k) && v ? MASK : v]));
}

/**
 * Copying a provider: the secret entries of `source` that `merged` lacks (the client only ever
 * saw them masked, so it sent the mask or left them out) are taken from the source.
 */
export function addMissingSecrets(merged: Record<string, string> | undefined, source: Record<string, string> | undefined, secret: (k: string) => boolean): Record<string, string> | undefined {
  const out = { ...(merged ?? {}) };
  const have = new Set(Object.keys(out).map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(source ?? {})) if (secret(k) && v && !have.has(k.toLowerCase())) out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

/**
 * Validate a header map from a client: names and values are kept exactly as given (engines map
 * them by name, e.g. Codex's `env_http_headers`), values must not contain line breaks, and a
 * masked value is replaced by what is stored under the same name (compared case-insensitively).
 * A new provider without a source has no secrets to copy. With a source, a mask must match.
 */
export function mergeHeaders(next: unknown, stored: Record<string, string> | undefined): Record<string, string> | undefined {
  if (next === undefined) return stored;
  if (next === null) return undefined;
  if (typeof next !== 'object' || Array.isArray(next)) throw new HttpError(400, 'Headers must be an object of strings');
  const prev = new Map(Object.entries(stored ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const names = new Set<string>();
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(next as Record<string, unknown>)) {
    const name = rawName.trim();
    if (!name) continue;
    if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name)) throw new HttpError(400, `Invalid header name: ${rawName}`);
    const key = name.toLowerCase();
    if (names.has(key)) throw new HttpError(400, `Duplicate header name: ${name}`);
    names.add(key);
    let value = typeof rawValue === 'string' ? rawValue : rawValue == null ? '' : String(rawValue);
    if (value !== MASK && value.includes(MASK)) throw new HttpError(400, 'Enter the value again without the placeholder.');
    if (value === MASK) {
      const old = prev.get(key);
      if (!old || !isSecretHeader(name)) {
        if (stored) throw new HttpError(400, 'A hidden header was renamed. Enter its value again.');
        continue;
      }
      value = old;
    }
    if (/[\r\n\0]/.test(value)) throw new HttpError(400, `Invalid value for header ${name}`);
    out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Same rule for the CLI environment map: a masked value keeps what is stored. */
export function mergeEnv(next: unknown, stored: Record<string, string> | undefined): Record<string, string> | undefined {
  if (next === undefined) return stored;
  if (next === null) return undefined;
  if (typeof next !== 'object' || Array.isArray(next)) throw new HttpError(400, 'Environment must be an object of strings');
  const out: Record<string, string> = {};
  for (const [k, raw] of Object.entries(next as Record<string, unknown>)) {
    let v = typeof raw === 'string' ? raw : raw == null ? '' : String(raw);
    if (v !== MASK && v.includes(MASK)) throw new HttpError(400, 'Enter the value again without the placeholder.');
    if (v === MASK) {
      if (!stored) continue;
      if (!Object.hasOwn(stored, k) || !stored[k] || !isSecretEnv(k)) throw new HttpError(400, 'A hidden environment variable was renamed. Enter its value again.');
      v = stored[k];
    }
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

// ───────────────────────────── endpoints ─────────────────────────────

export type ProviderEndpoint = NonNullable<Provider['endpoints']>[number];

const MAX_ENDPOINTS = 50;

/** Trim and drop trailing slashes (CC Switch stores endpoints that way); http(s) only. */
export function normalizeEndpointUrl(raw: unknown): string {
  const url = typeof raw === 'string' ? raw.trim().replace(/\/+$/, '') : '';
  if (!url) throw new HttpError(400, 'URL cannot be empty');
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new HttpError(400, `Invalid URL: ${url}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new HttpError(400, 'Only http and https URLs are allowed');
  return url;
}

/** Validate a client-supplied endpoint list, keeping known timestamps; newest first. */
export function sanitizeEndpoints(next: unknown, stored: ProviderEndpoint[] | undefined): ProviderEndpoint[] | undefined {
  if (next === undefined) return stored;
  if (next === null) return undefined;
  if (!Array.isArray(next)) throw new HttpError(400, 'Endpoints must be a list');
  const prev = new Map((stored ?? []).map((e) => [e.url, e]));
  const out: ProviderEndpoint[] = [];
  for (const raw of next) {
    const r = typeof raw === 'string' ? { url: raw } : ((raw ?? {}) as Partial<ProviderEndpoint>);
    const url = normalizeEndpointUrl(r.url);
    if (out.some((e) => e.url === url)) continue;
    const old = prev.get(url);
    const e: ProviderEndpoint = { url, addedAt: old?.addedAt ?? (typeof r.addedAt === 'number' ? r.addedAt : now()) };
    const last = old?.lastUsedAt ?? (typeof r.lastUsedAt === 'number' ? r.lastUsedAt : undefined);
    if (last) e.lastUsedAt = last;
    out.push(e);
  }
  if (out.length > MAX_ENDPOINTS) throw new HttpError(400, `At most ${MAX_ENDPOINTS} endpoints per provider`);
  out.sort((a, b) => b.addedAt - a.addedAt);
  return out.length ? out : undefined;
}

export function addEndpoint(list: ProviderEndpoint[] | undefined, rawUrl: unknown): ProviderEndpoint[] {
  const url = normalizeEndpointUrl(rawUrl);
  const cur = list ?? [];
  if (cur.some((e) => e.url === url)) return cur;
  if (cur.length >= MAX_ENDPOINTS) throw new HttpError(400, `At most ${MAX_ENDPOINTS} endpoints per provider`);
  return [{ url, addedAt: now() }, ...cur];
}

export function removeEndpoint(list: ProviderEndpoint[] | undefined, rawUrl: unknown): ProviderEndpoint[] | undefined {
  const url = typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : '';
  const out = (list ?? []).filter((e) => e.url !== url);
  return out.length ? out : undefined;
}

/** Switching `baseUrl` to one of the saved endpoints stamps it as used. */
export function stampEndpoint(list: ProviderEndpoint[] | undefined, baseUrl: string | undefined): void {
  if (!list || !baseUrl) return;
  const url = baseUrl.trim().replace(/\/+$/, '');
  const hit = list.find((e) => e.url === url);
  if (hit) hit.lastUsedAt = now();
}

export function cleanOptionalUrl(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new HttpError(400, `${field} must be a URL`);
  const s = raw.trim();
  if (!s) return undefined;
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
  } catch {
    throw new HttpError(400, `${field} must be an http(s) URL`);
  }
  return s;
}
