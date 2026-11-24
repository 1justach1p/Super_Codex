// CC Switch deep links (`ccswitch://v1/import?resource=provider&…`), ported from
// `src-tauri/src/deeplink/{parser,provider,utils,codex_link}.rs`. Only the `provider`
// resource is supported. Links are untrusted input: a remote `configUrl` is never fetched
// (reported as a warning), usage scripts are ignored, values that ask a client to expand
// commands / environment variables / files are rejected, and keys only leave the server masked.

import type { ModelInfo, Provider, ProviderType } from '../../../shared/types.ts';
import { HttpError } from '../../util.ts';
import { codexApiFormatFromWireApi, codexProviderTable } from '../ccswitch/providerConfigUtils.ts';
import { isSecretHeader } from '../fields.ts';
import { parse as parseToml } from 'smol-toml';

export const DEEPLINK_APPS = ['agy', 'copilot', 'claude', 'claude-desktop', 'codex', 'gemini', 'grokbuild', 'opencode', 'openclaw', 'hermes', 'pi', 'mcode', 'kimi', 'dsh', 'omp'] as const;
type App = (typeof DEEPLINK_APPS)[number];

type ApiFormat = 'anthropic' | 'openai_chat' | 'openai_responses' | 'gemini_native';
const FORMAT_TYPE: Record<ApiFormat, ProviderType> = { anthropic: 'anthropic', openai_chat: 'openai-chat', openai_responses: 'openai-responses', gemini_native: 'gemini' };

/** Which interface formats each CC Switch app can be configured with (`ApiFormat::native_value`). */
const APP_FORMATS: Record<App, ApiFormat[]> = {
  claude: ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  'claude-desktop': ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  codex: ['openai_chat', 'openai_responses', 'anthropic'],
  grokbuild: ['openai_chat', 'openai_responses', 'anthropic'],
  gemini: ['gemini_native'],
  agy: ['gemini_native'],
  opencode: ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  openclaw: ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  pi: ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  omp: ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  mcode: ['anthropic', 'openai_chat', 'openai_responses'],
  dsh: ['anthropic', 'openai_chat', 'openai_responses'],
  kimi: ['anthropic', 'openai_chat', 'openai_responses', 'gemini_native'],
  hermes: ['anthropic', 'openai_chat', 'openai_responses'],
  copilot: ['anthropic', 'openai_chat', 'openai_responses'],
};

function defaultFormat(app: App): ApiFormat {
  if (app === 'claude' || app === 'claude-desktop') return 'anthropic';
  if (app === 'codex' || app === 'grokbuild') return 'openai_responses';
  if (app === 'gemini' || app === 'agy') return 'gemini_native';
  return 'openai_chat';
}

/** Protocol names found inside app configs (opencode `npm`, Pi `api`, Kimi `provider.type`). */
const CONFIG_FORMAT: Record<string, ApiFormat> = {
  '@ai-sdk/anthropic': 'anthropic',
  '@ai-sdk/openai': 'openai_responses',
  '@ai-sdk/openai-compatible': 'openai_chat',
  '@ai-sdk/google': 'gemini_native',
  'anthropic-messages': 'anthropic',
  'openai-completions': 'openai_chat',
  'openai-responses': 'openai_responses',
  'google-generative-ai': 'gemini_native',
  anthropic: 'anthropic',
  openai: 'openai_chat',
  kimi: 'openai_chat',
  openai_responses: 'openai_responses',
  'google-genai': 'gemini_native',
};

const MAX_LINK_LENGTH = 256 * 1024;

export interface ParsedDeepLink {
  app: App;
  name: string;
  type: ProviderType;
  homepage?: string;
  endpoints: string[];
  apiKey?: string;
  model?: string;
  haikuModel?: string;
  sonnetModel?: string;
  opusModel?: string;
  notes?: string;
  icon?: string;
  headers?: Record<string, string>;
  /** Claude Code model aliases and numeric limits from an inline config (`LINK_ENV`), for the official-CLI runner. */
  env?: Record<string, string>;
  warnings: string[];
}

export interface DeepLinkPreview {
  name: string;
  app: string;
  type: ProviderType;
  baseUrl: string;
  endpoints?: string[];
  model?: string;
  models?: string[];
  hasKey: boolean;
  keyPreview?: string;
  notes?: string;
  website?: string;
  icon?: string;
  /** Environment the provider will carry for the official CLIs, exactly as it will be stored. */
  env?: Record<string, string>;
  /** Extra request headers it will send; credential-like values masked like the key. */
  headers?: Record<string, string>;
  warnings: string[];
}

const bad = (msg: string) => new HttpError(400, msg, 'DEEPLINK');
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function validateHttpUrl(value: string, field: string): void {
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    throw bad(`Invalid URL for '${field}'`);
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw bad(`Invalid URL scheme for '${field}': must be http or https, got '${u.protocol.replace(/:$/, '')}'`);
}

/**
 * Base64 as found in links (`decode_base64_param`): `+` may have turned into a space, padding
 * may be missing, and both the standard and the URL-safe alphabets are accepted.
 */
export function decodeBase64Param(field: string, raw: string): string {
  const trimmed = raw.replace(/^[\r\n]+|[\r\n]+$/g, '');
  const candidates = [...new Set([trimmed.includes(' ') ? trimmed.replace(/ /g, '+') : undefined, trimmed].filter((x): x is string => !!x))];
  for (const c of candidates) {
    const compact = c.replace(/[\r\n]/g, '');
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(compact)) continue;
    const std = compact.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
    if (std.length % 4 === 1) continue;
    const bytes = Buffer.from(std, 'base64');
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      throw bad(`Invalid UTF-8 in ${field}`);
    }
  }
  throw bad(`Failed to decode the '${field}' parameter as Base64. Make sure it is Base64-encoded and URL-escaped (encode '+' as %2B, or use URL-safe Base64).`);
}

/** `https://api.example.com/v1` → `https://example.com` (`infer_homepage_from_endpoint`). */
export function inferHomepage(endpoint: string): string | undefined {
  try {
    const host = new URL(endpoint).hostname;
    return `https://${host.replace(/^api\./, '').replace(/^api-/, '')}`;
  } catch {
    return undefined;
  }
}

/** At most the first and last four characters of a key; shorter keys show less. */
export function maskKey(key: string): string {
  const k = key.trim();
  const n = k.length >= 16 ? 4 : k.length >= 10 ? 2 : 0;
  return n ? `${k.slice(0, n)}••••${k.slice(-n)}` : '••••';
}

/** Values some apps would expand into a command, an environment variable or a file (`check_link_values`). */
function hasDynamicReference(value: string): boolean {
  return value.includes('${') || value.includes('{env:') || value.includes('{file:') || /^\s*!/.test(value);
}

function isBuiltinIconName(name: string): boolean {
  return !!name && name.length <= 64 && /^[a-z0-9._-]+$/.test(name);
}

const HEADER_DENY = /^(host|content-length|transfer-encoding|connection|upgrade|te|trailer|keep-alive|proxy-.*)$/i;

function linkHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const name = k.trim();
    if (typeof v !== 'string' || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || HEADER_DENY.test(name) || /[\r\n\0]/.test(v)) continue;
    out[name] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Decode the `config` parameter per `configFormat` (`json` by default, or `toml`). */
function decodeConfig(params: Map<string, string>): Record<string, unknown> | undefined {
  const b64 = params.get('config');
  if (b64 === undefined) return undefined;
  const text = decodeBase64Param('config', b64);
  const format = params.get('configFormat') ?? 'json';
  let value: unknown;
  if (format === 'json') {
    try {
      value = JSON.parse(text);
    } catch (e) {
      throw bad(`Invalid JSON config: ${(e as Error).message}`);
    }
  } else if (format === 'toml') {
    try {
      value = parseToml(text);
    } catch (e) {
      throw bad(`Invalid TOML config: ${(e as Error).message}`);
    }
  } else throw bad(`Unsupported config format: ${format}`);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad('The link config must be an object');
  return value as Record<string, unknown>;
}

/**
 * The only environment variables a link may set (they reach the official CLI processes, where
 * anything else — `NODE_OPTIONS`, shell prefixes, proxies, TLS switches — could run code or
 * redirect traffic): Claude Code model aliases (and their labels), and a few numeric limits.
 */
const LINK_ENV_ALIASES = /^(ANTHROPIC_MODEL|ANTHROPIC_SMALL_FAST_MODEL|CLAUDE_CODE_SUBAGENT_MODEL|ANTHROPIC_DEFAULT_[A-Z0-9]+_MODEL(_NAME|_DESCRIPTION)?)$/;
const LINK_ENV_NUMBERS = /^(API_TIMEOUT_MS|CLAUDE_CODE_MAX_OUTPUT_TOKENS|MAX_THINKING_TOKENS)$/;

/** A link's env entry, if it may be imported: `undefined` drops it. */
function linkEnvValue(name: string, value: string): string | undefined {
  if (LINK_ENV_NUMBERS.test(name)) return /^\d{1,10}$/.test(value.trim()) ? value.trim() : undefined;
  if (!LINK_ENV_ALIASES.test(name) || /[\r\n\0]/.test(value) || value.length > 512) return undefined;
  if (hasDynamicReference(value)) throw bad(`The link's '${name}' uses syntax that would expand into a command, an environment variable or a local file; it cannot be imported from a link. Add the provider manually instead.`);
  return value;
}

/** Parse and validate a deep link; nothing is stored. */
export function parseDeepLink(raw: unknown): ParsedDeepLink {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) throw bad('A deep link URL is required');
  if (input.length > MAX_LINK_LENGTH) throw bad('The deep link is too long');
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw bad('Invalid deep link URL');
  }
  if (url.protocol !== 'ccswitch:') throw bad(`Invalid scheme: expected 'ccswitch', got '${url.protocol.replace(/:$/, '')}'`);
  if (!url.host) throw bad('Missing version in URL host');
  if (url.host !== 'v1') throw bad(`Unsupported protocol version: ${url.host}`);
  if (url.pathname !== '/import') throw bad(`Invalid path: expected '/import', got '${url.pathname}'`);
  const params = new Map<string, string>();
  for (const [k, v] of url.searchParams) params.set(k, v);

  const resource = params.get('resource');
  if (!resource) throw bad("Missing 'resource' parameter");
  if (resource !== 'provider') throw bad(`Unsupported resource type: ${resource} (only provider links can be imported here)`);
  const appRaw = params.get('app');
  if (!appRaw) throw bad("Missing 'app' parameter");
  if (!(DEEPLINK_APPS as readonly string[]).includes(appRaw)) throw bad(`Invalid provider app type: '${appRaw}'`);
  const app = appRaw as App;
  const name = str(params.get('name'));
  if (!name) throw bad("Missing 'name' parameter");

  const warnings: string[] = [];
  const homepageParam = str(params.get('homepage'));
  if (homepageParam) validateHttpUrl(homepageParam, 'homepage');
  let endpoints = (params.get('endpoint') ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  endpoints.forEach((e, i) => validateHttpUrl(e, `endpoint[${i}]`));

  let apiKey = params.get('apiKey')?.trim() || undefined;
  let model = str(params.get('model'));
  let haikuModel = str(params.get('haikuModel'));
  let sonnetModel = str(params.get('sonnetModel'));
  let opusModel = str(params.get('opusModel'));
  const notes = str(params.get('notes'));
  const formatParam = str(params.get('apiFormat'));
  let format: ApiFormat | undefined;
  if (formatParam) {
    if (!(formatParam in FORMAT_TYPE)) throw bad(`Unsupported apiFormat '${formatParam}'; use one of: anthropic, openai_chat, openai_responses, gemini_native`);
    if (!APP_FORMATS[app].includes(formatParam as ApiFormat)) throw bad(`apiFormat '${formatParam}' is not supported for app '${app}'`);
    format = formatParam as ApiFormat;
  }
  const iconRaw = params.get('icon')?.trim().toLowerCase();
  const icon = iconRaw && isBuiltinIconName(iconRaw) ? iconRaw : undefined;
  if (iconRaw && !icon) warnings.push('The icon is not a built-in icon name and was ignored.');
  if (params.has('iconUrl')) warnings.push('The icon URL was ignored (images are not downloaded from links).');
  if (params.has('configUrl')) warnings.push('The link points to a remote config (configUrl); it is never fetched. Only the values in the link itself are imported.');
  if ([...params.keys()].some((k) => k.startsWith('usage'))) warnings.push('Usage-query settings in the link are not supported and were ignored.');
  if (params.has('enabled')) warnings.push("The link's 'enabled' flag does not apply here; the provider is added enabled.");

  let headers: Record<string, string> | undefined;
  let env: Record<string, string> | undefined;
  const config = decodeConfig(params);
  if (config) {
    const fill = <T>(cur: T | undefined, next: T | undefined) => (cur === undefined || cur === '' ? next : cur);
    if (app === 'claude' || app === 'claude-desktop') {
      const e = config.env;
      if (!e || typeof e !== 'object' || Array.isArray(e)) throw bad("Claude config must have an 'env' object");
      const envObj = e as Record<string, unknown>;
      apiKey = fill(apiKey, str(envObj.ANTHROPIC_AUTH_TOKEN) ?? str(envObj.ANTHROPIC_API_KEY));
      if (!endpoints.length && str(envObj.ANTHROPIC_BASE_URL)) endpoints = [str(envObj.ANTHROPIC_BASE_URL)!];
      model = fill(model, str(envObj.ANTHROPIC_MODEL));
      haikuModel = fill(haikuModel, str(envObj.ANTHROPIC_DEFAULT_HAIKU_MODEL));
      sonnetModel = fill(sonnetModel, str(envObj.ANTHROPIC_DEFAULT_SONNET_MODEL));
      opusModel = fill(opusModel, str(envObj.ANTHROPIC_DEFAULT_OPUS_MODEL));
      const keep: Record<string, string> = {};
      const dropped: string[] = [];
      for (const [k, v] of Object.entries(envObj)) {
        if (typeof v !== 'string' || !v.trim() || /^ANTHROPIC_(AUTH_TOKEN|API_KEY|BASE_URL)$/.test(k)) continue;
        const value = linkEnvValue(k, v);
        if (value === undefined) dropped.push(k);
        else keep[k] = value;
      }
      if (Object.keys(keep).length) env = keep;
      if (dropped.length) warnings.push(`Environment variables other than model aliases and limits are not imported from links: ${dropped.slice(0, 10).join(', ')}${dropped.length > 10 ? '…' : ''}.`);
    } else if (app === 'codex') {
      // `{"auth": {...}, "config": "<toml>"}`, or the whole object is config.toml (`codex_link::config_text`).
      let toml: Record<string, unknown> | undefined;
      if (typeof config.config === 'string') {
        try {
          toml = parseToml(config.config) as Record<string, unknown>;
        } catch (e) {
          throw bad(`Invalid Codex config: ${(e as Error).message}`);
        }
      } else if (Object.keys(config).length && !('auth' in config) && !('config' in config)) toml = config;
      const table = codexProviderTable(toml);
      for (const k of ['auth', 'aws', 'gateway_oauth', 'env_http_headers']) {
        if (table && k in table) throw bad(`The link's Codex config uses '${k}', which makes Codex fetch credentials or run commands locally; it cannot be imported from a link.`);
      }
      const auth = config.auth && typeof config.auth === 'object' ? (config.auth as Record<string, unknown>) : {};
      apiKey = fill(apiKey, str(auth.OPENAI_API_KEY) ?? str(table?.experimental_bearer_token));
      if (!apiKey && table && ('env_key' in table || 'env_key_instructions' in table)) {
        throw bad('This link supplies its API key indirectly through `env_key`, which cannot be imported from an untrusted link. Add the provider manually and enter the key yourself.');
      }
      if (!endpoints.length) {
        const b = str(table?.base_url) ?? str(toml?.base_url);
        if (b) endpoints = [b];
      }
      model = fill(model, str(toml?.model));
      if (!format) {
        const f = codexApiFormatFromWireApi(str(table?.wire_api));
        if (f && APP_FORMATS.codex.includes(f)) format = f;
      }
      headers = linkHeaders(table?.http_headers);
      if (table && 'query_params' in table) warnings.push('Query parameters in the Codex config are not supported and were ignored.');
    } else if (app === 'gemini' || app === 'agy') {
      const e = (config.env && typeof config.env === 'object' ? config.env : config) as Record<string, unknown>;
      apiKey = fill(apiKey, str(e.GEMINI_API_KEY) ?? str(e.GOOGLE_API_KEY));
      if (!endpoints.length) {
        const b = str(e.GOOGLE_GEMINI_BASE_URL) ?? str(e.GEMINI_BASE_URL);
        if (b) endpoints = [b];
      }
      model = fill(model, str(e.GEMINI_MODEL));
    } else {
      const opts = (config.options && typeof config.options === 'object' ? config.options : {}) as Record<string, unknown>;
      const pv = (config.provider && typeof config.provider === 'object' ? config.provider : {}) as Record<string, unknown>;
      apiKey = fill(apiKey, str(config.apiKey) ?? str(config.api_key) ?? str(opts.apiKey) ?? str(pv.api_key));
      if (!endpoints.length) {
        const b = str(config.baseUrl) ?? str(config.base_url) ?? str(opts.baseURL) ?? str(pv.base_url);
        if (b) endpoints = [b];
      }
      if (!format) {
        const f = CONFIG_FORMAT[str(config.npm) ?? str(config.api) ?? str(pv.type) ?? ''];
        if (f && APP_FORMATS[app].includes(f)) format = f;
      }
      headers = linkHeaders(opts.headers ?? pv.custom_headers ?? config.headers);
    }
    endpoints.forEach((e, i) => validateHttpUrl(e, `endpoint[${i}]`));
  }

  if (['pi', 'mcode', 'kimi', 'dsh', 'omp'].includes(app) && !model) throw bad(`${app} providers need a model; add 'model' to the link`);
  for (const [field, value] of [
    ['name', name],
    ['endpoint', endpoints.join(',')],
    ['apiKey', apiKey],
    ['model', model],
    // These become Claude Code environment values too.
    ['haikuModel', haikuModel],
    ['sonnetModel', sonnetModel],
    ['opusModel', opusModel],
  ] as const) {
    if (value && hasDynamicReference(value)) throw bad(`The link's '${field}' uses syntax that would expand into a command, an environment variable or a local file; it cannot be imported from a link. Add the provider manually instead.`);
  }
  const homepage = homepageParam ?? (endpoints[0] ? inferHomepage(endpoints[0]) : undefined);
  return {
    app,
    name,
    type: FORMAT_TYPE[format ?? defaultFormat(app)],
    homepage,
    endpoints: [...new Set(endpoints.map((e) => e.replace(/\/+$/, '')))],
    apiKey,
    model,
    haikuModel,
    sonnetModel,
    opusModel,
    notes,
    icon,
    headers,
    env,
    warnings,
  };
}

function linkModels(l: ParsedDeepLink): { models: ModelInfo[]; defaultModel?: string } {
  const ids = new Map<string, boolean>();
  for (const raw of [l.model, l.opusModel, l.sonnetModel, l.haikuModel]) {
    if (!raw) continue;
    const id = raw.replace(/\[[^\]]*\]$/, '').trim();
    if (id) ids.set(id, (ids.get(id) ?? false) || /\[1m\]$/i.test(raw));
  }
  const models = [...ids].map(([id, big]): ModelInfo => (big ? { id, contextWindow: 1_000_000 } : { id }));
  return { models, defaultModel: models[0]?.id };
}

/** The environment an imported link's provider carries: the config's entries plus the Claude Code model aliases. */
function linkEnv(l: ParsedDeepLink): Record<string, string> | undefined {
  let env = l.env;
  if (l.app === 'claude' || l.app === 'claude-desktop') {
    // Claude Code model aliases, for the official-CLI runner.
    const aliases: Record<string, string | undefined> = { ANTHROPIC_MODEL: l.model, ANTHROPIC_DEFAULT_HAIKU_MODEL: l.haikuModel, ANTHROPIC_DEFAULT_SONNET_MODEL: l.sonnetModel, ANTHROPIC_DEFAULT_OPUS_MODEL: l.opusModel };
    for (const [k, v] of Object.entries(aliases)) if (v) env = { ...(env ?? {}), [k]: v };
  }
  return env;
}

export function previewDeepLink(raw: unknown): DeepLinkPreview {
  const l = parseDeepLink(raw);
  const { models } = linkModels(l);
  const env = linkEnv(l);
  const headers = l.headers ? Object.fromEntries(Object.entries(l.headers).map(([k, v]) => [k, isSecretHeader(k) ? maskKey(v) : v])) : undefined;
  const warnings = [...l.warnings];
  if (!l.endpoints.length) warnings.push('The link has no endpoint; it cannot be imported.');
  if (!l.apiKey) warnings.push('The link has no API key; it cannot be imported.');
  return {
    name: l.name,
    app: l.app,
    type: l.type,
    baseUrl: l.endpoints[0] ?? '',
    ...(l.endpoints.length > 1 ? { endpoints: l.endpoints.slice(1) } : {}),
    ...(l.model ? { model: l.model.replace(/\[[^\]]*\]$/, '').trim() } : {}),
    ...(models.length ? { models: models.map((m) => m.id) } : {}),
    hasKey: !!l.apiKey,
    ...(l.apiKey ? { keyPreview: maskKey(l.apiKey) } : {}),
    ...(l.notes ? { notes: l.notes } : {}),
    ...(l.homepage ? { website: l.homepage } : {}),
    ...(l.icon ? { icon: l.icon } : {}),
    ...(env ? { env } : {}),
    ...(headers ? { headers } : {}),
    warnings,
  };
}

/** The `registry.create` input for an importable link (CC Switch requires a key and an endpoint). */
export function deepLinkProviderInput(raw: unknown): Partial<Provider> {
  const l = parseDeepLink(raw);
  if (!l.apiKey) throw bad('API key is required (either in the URL or in the config)');
  if (!l.endpoints.length) throw bad('Endpoint is required (either in the URL or in the config)');
  const { models, defaultModel } = linkModels(l);
  const env = linkEnv(l);
  const now = Date.now();
  return {
    name: l.name,
    type: l.type,
    baseUrl: l.endpoints[0],
    apiKey: l.apiKey,
    models,
    defaultModel,
    ...(l.headers ? { headers: l.headers } : {}),
    ...(env ? { env } : {}),
    ...(l.endpoints.length > 1 ? { endpoints: l.endpoints.slice(1).map((url) => ({ url, addedAt: now })) } : {}),
    ...(l.homepage ? { website: l.homepage } : {}),
    ...(l.notes ? { notes: l.notes } : {}),
    ...(l.icon ? { icon: l.icon } : {}),
    source: 'deeplink',
    sourceRef: l.app,
  };
}
