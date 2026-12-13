// Converts the vendored CC Switch preset catalogues (one per CC Switch app) into this
// project's `ProviderPreset` shape. Not vendored code: written for Super Codex, following
// CC Switch's own semantics (src/config/*, src/utils/providerConfigUtils.ts).
//
// Each CC Switch app lists the same vendor once in its own config format. Every entry is
// mapped to one of the four wire protocols the built-in engine speaks; entries that end up
// on the same protocol + endpoint + edition are merged (metadata from all of them), and all
// protocol / plan / region editions of a vendor share a `vendor` key.

import type { ModelInfo, ProviderPreset, ProviderType } from '../../../shared/types.ts';
import { isClaudeTransportEnv } from '../fields.ts';
import { providerPresets as claudePresets } from './claudeProviderPresets.ts';
import type { ProviderPreset as ClaudePreset } from './claudeProviderPresets.ts';
import { codexProviderPresets } from './codexProviderPresets.ts';
import type { CodexProviderPreset } from './codexProviderPresets.ts';
import { dshProviderPresets } from './dshProviderPresets.ts';
import { geminiProviderPresets } from './geminiProviderPresets.ts';
import type { GeminiProviderPreset } from './geminiProviderPresets.ts';
import { kimiProviderPresets } from './kimiProviderPresets.ts';
import type { KimiProviderPreset } from './kimiProviderPresets.ts';
import type { McodeProviderPreset } from './mcodeProviderPresets.ts';
import { opencodeProviderPresets } from './opencodeProviderPresets.ts';
import type { OpenCodeProviderPreset } from './opencodeProviderPresets.ts';
import { PRESET_FAMILIES } from './presetFamilies.ts';
import { PRESET_SEARCH_ALIASES } from './presetSearchAliases.ts';
import { codexApiFormatFromWireApi, codexProviderTable, parseCodexToml } from './providerConfigUtils.ts';
import type { ProviderCategory } from './types.ts';
import { universalProviderPresets } from './universalProviderPresets.ts';

export type CcApp = 'claude' | 'codex' | 'gemini' | 'opencode' | 'kimi' | 'dsh' | 'universal';

/** Why an upstream entry was not converted. */
export type ExclusionReason =
  | 'official' // official account login (handled by the vendors' own CLIs here)
  | 'oauth' // managed OAuth / local-proxy impersonation of an official client
  | 'hidden'
  | 'custom-template' // blank templates; the `custom-*` presets cover them
  | 'unsupported-protocol' // AWS Bedrock signing, Vertex, Oh My OpenCode…
  | 'unsupported-auth'
  | 'no-endpoint';

export interface CatalogStats {
  /** Upstream entries per app, and how many were converted. */
  apps: Record<CcApp, { total: number; converted: number; excluded: Partial<Record<ExclusionReason, number>> }>;
  /** Converted entries that collapsed into an identical protocol + endpoint from another app. */
  merged: number;
  /** Entries dropped because a hand-written preset already covers the same protocol + endpoint. */
  shadowed: number;
  /** Final converted presets per protocol (hand-written ones not included). */
  byProtocol: Partial<Record<ProviderType, number>>;
  total: number;
}

type TemplateValues = NonNullable<ProviderPreset['templateValues']>;

/** One converted entry before merging. */
interface Draft {
  app: CcApp;
  slug: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  category: ProviderPreset['category'];
  website?: string;
  keyUrl?: string;
  icon?: string;
  iconColor?: string;
  models: ModelInfo[];
  defaultModel?: string;
  options?: Record<string, string>;
  headers?: Record<string, string>;
  env?: Record<string, string>;
  endpointCandidates?: string[];
  templateValues?: TemplateValues;
  modelsUrl?: string;
  family?: string;
  plan?: string;
  region?: string;
  isPartner?: boolean;
  apps: CcApp[];
}

// ───────────────────────────── small helpers ─────────────────────────────

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
};

export const PROTOCOL_LABELS: Partial<Record<ProviderType, string>> = {
  anthropic: 'Anthropic',
  'openai-responses': 'OpenAI Responses',
  'openai-chat': 'OpenAI Chat',
  gemini: 'Gemini',
};

const PROTOCOL_ORDER: ProviderType[] = ['anthropic', 'openai-responses', 'openai-chat', 'gemini'];

const PLAN_LABELS: Record<string, string> = {
  payg: 'Pay as you go',
  coding: 'Coding',
  codingPlan: 'Coding Plan',
  agentPlan: 'Agent Plan',
  tokenPlan: 'Token Plan',
  enterpriseLite: 'Enterprise Lite',
  enterprisePro: 'Enterprise Pro',
  stepPlan: 'Step Plan',
  aksk: 'AK/SK',
  apiKey: 'API Key',
};

const REGION_LABELS: Record<string, string> = { cn: 'China', intl: 'International' };

const CATEGORY: Partial<Record<ProviderCategory, ProviderPreset['category']>> = {
  cn_official: 'cn',
  cloud_provider: 'cloud',
  aggregator: 'aggregator',
  third_party: 'third_party',
  local: 'local',
};

/** Canonical endpoint for merging: case, trailing slashes and a trailing `/v1` do not matter. */
export function normEndpoint(u: string): string {
  return u.trim().replace(/\/+$/, '').replace(/\/v1$/i, '').replace(/\/+$/, '').toLowerCase();
}

export function slugify(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function hostLabel(url: string | undefined): string | undefined {
  try {
    const h = new URL((url ?? '').replace(/\$\{[^}]*\}/g, 'x')).hostname.replace(/^(www|api)\./, '');
    return h.split('.')[0] || undefined;
  } catch {
    return undefined;
  }
}

/** ASCII slug for an upstream name; names in Chinese borrow the family, icon or host. */
function slugFor(name: string, family: string | undefined, icon: string | undefined, baseUrl: string | undefined): string {
  const ascii = slugify(name);
  if (!/[^\x00-\x7f]/.test(name) && ascii) return ascii;
  const prefix = slugify(family ?? icon ?? hostLabel(baseUrl) ?? 'provider');
  const tokens = [...new Set([...prefix.split('-'), ...ascii.split('-')].filter(Boolean))];
  return tokens.join('-') || 'provider';
}

// ── affiliate / tracking clean-up ──

const TRACKING_PARAMS = /^(aff|aff_?code|aff_?id|affiliate|ref|ref_?code|referr?al|referr?er|refer|invite|invite_?code|invitecode|inviter|inviter_?code|code|promo|promo_?code|coupon|track_?id|trackid|channel|ch|from|source|src|ac|rc|ytag|spm|gclid|fbclid)$/i;
/** Path segments that introduce a referral code (`/invite/X`, `/i/X`, `/r/X`, `/agent/register/X`). */
const REFERRAL_SEGMENT = /^(invite|i|r|ref|aff|agent)$/i;

/**
 * Strip affiliate and tracking parameters (and obvious referral paths) from a landing-page URL.
 * Returns undefined when nothing useful is left.
 */
export function cleanLink(raw: string | undefined): string | undefined {
  const s = str(raw);
  if (!s) return undefined;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
  for (const key of [...url.searchParams.keys()]) if (TRACKING_PARAMS.test(key) || /^utm_/i.test(key)) url.searchParams.delete(key);
  const segs = url.pathname.split('/').filter(Boolean);
  const cut = segs.findIndex((p) => REFERRAL_SEGMENT.test(p));
  let path = segs;
  if (cut >= 0 && cut < segs.length - 1) path = segs.slice(0, cut);
  // Landing pages made for the upstream app (`/activity/ccswitch`) or a bare short code
  // (`/VjM74M`) only make sense with the referral; fall back to the site root.
  if (path.some((p) => /cc-?switch/i.test(p))) path = [];
  if (path.length === 1 && /^[A-Za-z0-9]{5,12}$/.test(path[0]) && /[A-Z]/.test(path[0]) && /[a-z]/.test(path[0])) {
    // A short link on a dedicated short-link host is meaningless without its code.
    if (/^s\./i.test(url.hostname)) return undefined;
    path = [];
  }
  url.pathname = '/' + path.join('/');
  if (url.hash === '#/' || url.hash === '#') url.hash = '';
  let out = url.toString();
  if (!path.length && !url.search && !url.hash) out = out.replace(/\/$/, '');
  return out;
}

// ── models ──

function mkModel(id: string, extra: Partial<ModelInfo> = {}): ModelInfo {
  const out: ModelInfo = { id };
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined || v === null || (Array.isArray(v) && !v.length)) continue;
    (out as unknown as Record<string, unknown>)[k] = v;
  }
  return out;
}

/** Facts that hold for a model whatever protocol or host serves it. */
const PORTABLE_FIELDS = ['name', 'contextWindow', 'maxOutput', 'vision'] as const;

/**
 * Merge `b` into `a` per model id; fields already present in `a` win. Reasoning levels are wire
 * values of one endpoint, so `efforts` + `defaultEffort` travel together from a single source.
 * With `portable`, only protocol-independent facts are copied (and no new models are added).
 */
function mergeModels(a: ModelInfo[], b: ModelInfo[], portable = false): ModelInfo[] {
  const out = a.map((m) => ({ ...m }));
  for (const m of b) {
    const hit = out.find((x) => x.id === m.id);
    if (!hit) {
      if (!portable) out.push({ ...m });
      continue;
    }
    const target = hit as unknown as Record<string, unknown>;
    for (const k of PORTABLE_FIELDS) if (target[k] === undefined && m[k] !== undefined) target[k] = m[k];
    if (portable) continue;
    if (!hit.efforts?.length && m.efforts?.length) {
      hit.efforts = m.efforts;
      if (m.defaultEffort) hit.defaultEffort = m.defaultEffort;
    } else if (!hit.defaultEffort && m.defaultEffort && (!hit.efforts?.length || hit.efforts.includes(m.defaultEffort))) hit.defaultEffort = m.defaultEffort;
    if (hit.price === undefined && m.price) hit.price = m.price;
  }
  return out;
}

/** Literal `YOUR_…` placeholders some upstream entries leave in host names become template values. */
const PLACEHOLDER_KEYS: Record<string, { key: string; label: string; placeholder: string }> = {
  YOUR_RESOURCE_NAME: { key: 'AZURE_RESOURCE_NAME', label: 'Azure Resource Name', placeholder: 'my-foundry-resource' },
  YOUR_ACCOUNT_ID: { key: 'ACCOUNT_ID', label: 'Account ID', placeholder: '32-character account ID' },
};

function liftPlaceholders(d: Draft): Draft {
  const found = Object.keys(PLACEHOLDER_KEYS).filter((k) => d.baseUrl.includes(k) || d.endpointCandidates?.some((u) => u.includes(k)));
  if (!found.length) return d;
  const sub = (s: string) => found.reduce((acc, k) => acc.split(k).join(`\${${PLACEHOLDER_KEYS[k].key}}`), s);
  const templateValues: TemplateValues = { ...(d.templateValues ?? {}) };
  for (const k of found) templateValues[PLACEHOLDER_KEYS[k].key] ??= { label: PLACEHOLDER_KEYS[k].label, placeholder: PLACEHOLDER_KEYS[k].placeholder };
  return { ...d, baseUrl: sub(d.baseUrl), endpointCandidates: d.endpointCandidates?.map(sub), templateValues };
}

/** Claude Code's `[1M]` suffix asks for the 1M-context variant of the model. */
function claudeModels(env: Record<string, unknown>): { models: ModelInfo[]; defaultModel?: string } {
  const ids = new Map<string, boolean>();
  for (const k of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
    const raw = str(env[k]);
    if (!raw) continue;
    const id = raw.replace(/\[[^\]]*\]$/, '').trim();
    ids.set(id, (ids.get(id) ?? false) || /\[1m\]$/i.test(raw));
  }
  const models = [...ids].map(([id, big]) => mkModel(id, big ? { contextWindow: 1_000_000 } : {}));
  const def = str(env.ANTHROPIC_MODEL);
  return { models, defaultModel: def ? def.replace(/\[[^\]]*\]$/, '').trim() : models[0]?.id };
}

function opencodeModels(record: Record<string, unknown> | undefined): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const [id, raw] of Object.entries(record ?? {})) {
    const m = (raw ?? {}) as Record<string, any>;
    const variants = m.variants && typeof m.variants === 'object' ? Object.entries(m.variants as Record<string, any>).filter(([, v]) => !v?.disabled).map(([k]) => k) : undefined;
    const reasoningMap = m.reasoningEfforts && typeof m.reasoningEfforts === 'object' ? Object.entries(m.reasoningEfforts as Record<string, unknown>).filter(([k, v]) => v !== null && k !== 'off').map(([, v]) => String(v)) : undefined;
    const input = (m.modalities?.input ?? m.input) as unknown;
    out.push(
      mkModel(id, {
        name: str(m.name) && m.name !== id ? str(m.name) : undefined,
        contextWindow: num(m.limit?.context),
        maxOutput: num(m.limit?.output),
        efforts: variants?.length ? variants : reasoningMap?.length ? [...new Set(reasoningMap)] : undefined,
        vision: Array.isArray(input) ? input.includes('image') : undefined,
        price: typeof m.cost?.input === 'number' && typeof m.cost?.output === 'number' ? { input: m.cost.input, output: m.cost.output, ...(typeof m.cost.cache_read === 'number' ? { cacheRead: m.cost.cache_read } : {}), ...(typeof m.cost.cache_write === 'number' ? { cacheWrite: m.cost.cache_write } : {}) } : undefined,
      }),
    );
  }
  return out;
}

/** Template placeholders actually referenced by the entry (`${KEY}`), with their form labels. */
function usedTemplates(defs: Record<string, { label: string; placeholder?: string; defaultValue?: string }> | undefined, haystack: unknown): TemplateValues | undefined {
  if (!defs) return undefined;
  const text = JSON.stringify(haystack ?? '');
  const out: TemplateValues = {};
  for (const [key, def] of Object.entries(defs)) {
    if (!text.includes(`\${${key}}`)) continue;
    out[key] = { label: def.label, ...(str(def.placeholder) ? { placeholder: def.placeholder } : {}), ...(str(def.defaultValue) ? { defaultValue: def.defaultValue } : {}) };
  }
  return Object.keys(out).length ? out : undefined;
}

/** Request headers worth carrying: never secrets, never a User-Agent that poses as an official client. */
function cleanHeaders(h: unknown): Record<string, string> | undefined {
  if (!h || typeof h !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
    if (typeof v !== 'string') continue;
    if (/^user-agent$/i.test(k) && /claude-cli|claude-code|codex|kimi-cli|gemini-cli|kilo-code|copilot/i.test(v)) continue;
    if (/authorization|api[-_]?key|token|secret|cookie/i.test(k)) continue;
    out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

function categoryOf(c: ProviderCategory | undefined): ProviderPreset['category'] {
  return (c && CATEGORY[c]) || 'third_party';
}

function identity(app: CcApp, p: { name: string; websiteUrl?: string; apiKeyUrl?: string; category?: ProviderCategory; icon?: string; iconColor?: string; family?: string; planKey?: string; regionKey?: string; isPartner?: boolean }, baseUrl: string) {
  return {
    app,
    slug: slugFor(p.name, p.family, p.icon, baseUrl),
    name: p.name,
    baseUrl,
    category: categoryOf(p.category),
    website: cleanLink(p.websiteUrl),
    keyUrl: cleanLink(p.apiKeyUrl),
    icon: str(p.icon),
    iconColor: str(p.iconColor),
    family: p.family,
    plan: p.planKey,
    region: p.regionKey,
    isPartner: p.isPartner ? true : undefined,
    apps: [app],
  };
}

// ───────────────────────────── per-app converters ─────────────────────────────

type Result = Draft | ExclusionReason;

const CLAUDE_FORMAT: Record<string, ProviderType> = { anthropic: 'anthropic', openai_chat: 'openai-chat', openai_responses: 'openai-responses', gemini_native: 'gemini' };

function fromClaude(p: ClaudePreset): Result {
  if (p.category === 'official' || (p.isOfficial && !str((p.settingsConfig as { env?: Record<string, unknown> }).env?.ANTHROPIC_BASE_URL))) return 'official';
  if (p.requiresOAuth || p.providerType) return 'oauth';
  if (p.hidden) return 'hidden';
  const env = ((p.settingsConfig as { env?: Record<string, unknown> }).env ?? {}) as Record<string, unknown>;
  if (['CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some((k) => str(env[k]) === '1')) return 'unsupported-protocol';
  const baseUrl = str(env.ANTHROPIC_BASE_URL);
  if (!baseUrl) return 'no-endpoint';
  const type = CLAUDE_FORMAT[p.apiFormat ?? 'anthropic'] ?? 'anthropic';
  const { models, defaultModel } = claudeModels(env);
  const options: Record<string, string> = {};
  if (type === 'anthropic') {
    const field = p.apiKeyField ?? ('ANTHROPIC_API_KEY' in env && !('ANTHROPIC_AUTH_TOKEN' in env) ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN');
    options.anthropicAuth = field === 'ANTHROPIC_API_KEY' ? 'x-api-key' : 'bearer';
  }
  const maxOut = num(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS);
  if (maxOut) options.maxOutput = String(maxOut);
  // Non-secret Claude Code settings (model aliases…) for the official-CLI runner.
  const keep: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || !v.trim() || isClaudeTransportEnv(k) || /SECRET|ACCESS_KEY|^AWS_/i.test(k)) continue;
    keep[k] = v;
  }
  return {
    ...identity('claude', p, baseUrl),
    type,
    models,
    defaultModel,
    options: Object.keys(options).length ? options : undefined,
    env: Object.keys(keep).length ? keep : undefined,
    endpointCandidates: p.endpointCandidates,
    templateValues: usedTemplates(p.templateValues, env),
    modelsUrl: str(p.modelsUrl),
  };
}

const CODEX_FORMAT: Record<string, ProviderType> = { openai_responses: 'openai-responses', openai_chat: 'openai-chat', anthropic: 'anthropic' };

function fromCodex(p: CodexProviderPreset): Result {
  // `isOfficial` alone also marks first-party APIs (Azure OpenAI); only account logins are skipped.
  if (p.category === 'official') return 'official';
  if (p.requiresOAuth || p.providerType) return 'oauth';
  if (p.hidden) return 'hidden';
  if (p.isCustomTemplate) return 'custom-template';
  const toml = parseCodexToml(p.config);
  const table = codexProviderTable(toml);
  const baseUrl = str(table?.base_url) ?? str(toml?.base_url);
  if (!baseUrl) return 'no-endpoint';
  // `apiFormat` is the upstream protocol (CC Switch converts locally); `wire_api` is what Codex speaks.
  const format = p.apiFormat ?? codexApiFormatFromWireApi(str(table?.wire_api)) ?? 'openai_responses';
  const type = CODEX_FORMAT[format] ?? 'openai-responses';
  const models: ModelInfo[] = [];
  for (const row of p.modelCatalog ?? []) {
    if (!str(row.model)) continue;
    const efforts = Array.isArray(row.reasoningLevels) ? row.reasoningLevels.filter((x) => typeof x === 'string') : undefined;
    models.push(
      mkModel(row.model, {
        name: str(row.displayName) && row.displayName !== row.model ? row.displayName : undefined,
        contextWindow: num(row.contextWindow),
        efforts,
        defaultEffort: str(row.defaultReasoningLevel),
        vision: Array.isArray(row.inputModalities) ? row.inputModalities.includes('image') : undefined,
      }),
    );
  }
  const def = str(toml?.model);
  const ctx = num(toml?.model_context_window) ?? num(table?.model_context_window);
  if (def && !models.some((m) => m.id === def)) models.unshift(mkModel(def, { contextWindow: ctx }));
  else if (def && ctx) {
    const dm = models.find((m) => m.id === def)!;
    dm.contextWindow ??= ctx;
  }
  const effort = str(toml?.model_reasoning_effort);
  if (def && effort) {
    const dm = models.find((m) => m.id === def)!;
    if (!dm.defaultEffort && (!dm.efforts || dm.efforts.includes(effort))) dm.defaultEffort = effort;
  }
  return {
    ...identity('codex', p, baseUrl),
    type,
    models,
    defaultModel: def ?? models[0]?.id,
    headers: cleanHeaders(table?.http_headers),
    endpointCandidates: p.endpointCandidates,
  };
}

function fromGemini(p: GeminiProviderPreset): Result {
  if (p.category === 'official') return 'official';
  const env = ((p.settingsConfig as { env?: Record<string, unknown> }).env ?? {}) as Record<string, unknown>;
  const baseUrl = str(env.GOOGLE_GEMINI_BASE_URL) ?? str(p.baseURL);
  if (!baseUrl) return 'no-endpoint';
  // The built-in Gemini adapter authenticates with `x-goog-api-key` only.
  if (str(env.GEMINI_API_KEY_AUTH_MECHANISM) && str(env.GEMINI_API_KEY_AUTH_MECHANISM) !== 'api_key') return 'unsupported-auth';
  const model = str(env.GEMINI_MODEL) ?? str(p.model);
  return { ...identity('gemini', p, baseUrl), type: 'gemini', models: model ? [mkModel(model)] : [], defaultModel: model, endpointCandidates: p.endpointCandidates };
}

const NPM: Record<string, ProviderType> = { '@ai-sdk/anthropic': 'anthropic', '@ai-sdk/openai': 'openai-responses', '@ai-sdk/openai-compatible': 'openai-chat', '@ai-sdk/google': 'gemini' };

function fromOpencode(p: OpenCodeProviderPreset): Result {
  if (p.category === 'official' || (p.isOfficial && !str(p.settingsConfig.options?.baseURL))) return 'official';
  if (p.isCustomTemplate || p.category === 'custom') return 'custom-template';
  if (p.category === 'omo' || p.category === 'omo-slim') return 'unsupported-protocol';
  const cfg = p.settingsConfig;
  const type = NPM[cfg.npm];
  if (!type) return 'unsupported-protocol';
  const baseUrl = str(cfg.options?.baseURL) ?? str(p.templateValues?.baseURL?.defaultValue);
  if (!baseUrl) return 'no-endpoint';
  const models = opencodeModels(cfg.models as Record<string, unknown>);
  const { baseURL: _b, apiKey: _k, ...rest } = cfg.options ?? {};
  return {
    ...identity('opencode', p, baseUrl),
    type,
    models,
    defaultModel: models[0]?.id,
    headers: cleanHeaders(rest.headers),
    // `apiKey` / `baseURL` template entries are form fields (our own key / URL), not placeholders.
    templateValues: usedTemplates(p.templateValues, rest),
  };
}

const KIMI_TYPE: Record<string, ProviderType> = { kimi: 'openai-chat', openai: 'openai-chat', openai_responses: 'openai-responses', anthropic: 'anthropic', 'google-genai': 'gemini' };

function fromKimi(p: KimiProviderPreset): Result {
  if (p.category === 'official') return 'official';
  const pv = p.settingsConfig.provider;
  if (pv.oauth) return 'oauth';
  const type = KIMI_TYPE[pv.type];
  if (!type) return 'unsupported-protocol';
  const baseUrl = str(pv.base_url);
  if (!baseUrl) return 'no-endpoint';
  const models: ModelInfo[] = [];
  for (const m of Object.values(p.settingsConfig.models)) {
    const id = str(m.model);
    if (!id) continue;
    const efforts = Array.isArray(m.support_efforts) ? (m.support_efforts as unknown[]).filter((x): x is string => typeof x === 'string') : undefined;
    models.push(mkModel(id, { name: str(m.display_name) !== id ? str(m.display_name) : undefined, contextWindow: num(m.max_context_size), maxOutput: num(m.max_output_size), efforts, defaultEffort: str(m.default_effort), vision: Array.isArray(m.capabilities) ? m.capabilities.includes('image_in') : undefined }));
  }
  return { ...identity('kimi', p, baseUrl), type, models, defaultModel: models[0]?.id, headers: cleanHeaders(pv.custom_headers) };
}

const DSH_API: Record<string, ProviderType> = { 'openai-completions': 'openai-chat', 'openai-responses': 'openai-responses', 'anthropic-messages': 'anthropic' };

function fromDsh(p: McodeProviderPreset): Result {
  if (p.category === 'official') return 'official';
  const cfg = p.settingsConfig;
  const type = DSH_API[cfg.api];
  if (!type) return 'unsupported-protocol';
  const baseUrl = str(cfg.options?.baseURL);
  if (!baseUrl) return 'no-endpoint';
  const models = opencodeModels(cfg.models as Record<string, unknown>);
  return { ...identity('dsh', p, baseUrl), type, models, defaultModel: models[0]?.id, headers: cleanHeaders(cfg.options?.headers) };
}

/** NewAPI-style gateways: one self-hosted address speaking all three upstream protocols. */
function fromUniversal(): { drafts: Draft[]; total: number; excluded: Partial<Record<ExclusionReason, number>> } {
  const drafts: Draft[] = [];
  const excluded: Partial<Record<ExclusionReason, number>> = {};
  for (const p of universalProviderPresets) {
    if (p.isCustomTemplate) {
      excluded['custom-template'] = (excluded['custom-template'] ?? 0) + 1;
      continue;
    }
    const templateValues: TemplateValues = { BASE_URL: { label: 'Base URL', placeholder: 'https://your-gateway.example.com' } };
    const base = { app: 'universal' as CcApp, name: p.name, baseUrl: '${BASE_URL}', category: 'aggregator' as const, website: cleanLink(p.websiteUrl), icon: str(p.icon), iconColor: str(p.iconColor), templateValues, apps: ['universal' as CcApp] };
    const m = p.defaultModels;
    if (p.defaultApps.claude) {
      const { models, defaultModel } = claudeModels({ ANTHROPIC_MODEL: m.claude?.model, ANTHROPIC_DEFAULT_OPUS_MODEL: m.claude?.opusModel, ANTHROPIC_DEFAULT_SONNET_MODEL: m.claude?.sonnetModel, ANTHROPIC_DEFAULT_HAIKU_MODEL: m.claude?.haikuModel });
      drafts.push({ ...base, slug: `${slugify(p.name)}-anthropic`, type: 'anthropic', models, defaultModel });
    }
    if (p.defaultApps.codex && m.codex?.model) drafts.push({ ...base, slug: `${slugify(p.name)}-responses`, type: 'openai-responses', models: [mkModel(m.codex.model, { defaultEffort: m.codex.reasoningEffort })], defaultModel: m.codex.model });
    if (p.defaultApps.gemini && m.gemini?.model) drafts.push({ ...base, slug: `${slugify(p.name)}-gemini`, type: 'gemini', models: [mkModel(m.gemini.model)], defaultModel: m.gemini.model });
  }
  return { drafts, total: universalProviderPresets.length, excluded };
}

// ───────────────────────────── assembly ─────────────────────────────

function mergeDraft(into: Draft, d: Draft): void {
  into.models = mergeModels(into.models, d.models);
  for (const k of ['website', 'keyUrl', 'icon', 'iconColor', 'family', 'plan', 'region', 'modelsUrl', 'defaultModel'] as const) if (into[k] === undefined && d[k] !== undefined) (into as unknown as Record<string, unknown>)[k] = d[k];
  for (const k of ['options', 'headers', 'env', 'templateValues'] as const) if (d[k]) (into as unknown as Record<string, unknown>)[k] = { ...(d[k] as object), ...((into[k] as object | undefined) ?? {}) };
  if (d.endpointCandidates?.length) into.endpointCandidates = [...new Set([...(into.endpointCandidates ?? []), ...d.endpointCandidates])];
  if (d.isPartner) into.isPartner = true;
  for (const a of d.apps) if (!into.apps.includes(a)) into.apps.push(a);
}

function familyName(family: string | undefined): string | undefined {
  return family ? (PRESET_FAMILIES as Record<string, { name: string }>)[family]?.name : undefined;
}

function planOrder(family: string | undefined): readonly string[] {
  return family ? ((PRESET_FAMILIES as Record<string, { planOrder?: readonly string[] }>)[family]?.planOrder ?? []) : [];
}

function aliasesFor(...names: (string | undefined)[]): string[] | undefined {
  const out = new Set<string>();
  for (const n of names) for (const a of (n ? PRESET_SEARCH_ALIASES[n] : undefined)?.split(/\s+/) ?? []) if (a) out.add(a);
  return out.size ? [...out] : undefined;
}

function compact<T extends object>(o: T): T {
  return Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined && v !== null && v !== '' && !(Array.isArray(v) && !v.length) && !(typeof v === 'object' && !Array.isArray(v) && !Object.keys(v as object).length)),
  ) as T;
}

/** Shape of a converted entry's grouping fields, also applied to hand-written presets joining a vendor. */
export type Grouping = Pick<ProviderPreset, 'vendor' | 'vendorName' | 'protocolLabel' | 'plan' | 'region' | 'editionLabel' | 'family' | 'aliases'>;

export interface ConvertedCatalog {
  presets: ProviderPreset[];
  stats: CatalogStats;
}

/**
 * Convert every vendored catalogue. `existing` are hand-written presets: a converted entry on the
 * same protocol + endpoint is dropped in their favour, and its grouping fields are returned in
 * `adopt` (keyed by the hand-written id) so the hand-written entry joins the vendor's group.
 */
export function convertCatalog(existing: readonly ProviderPreset[] = []): ConvertedCatalog & { adopt: Map<string, Grouping & Pick<ProviderPreset, 'endpointCandidates' | 'iconColor' | 'modelsUrl'>> } {
  const emptyApp = () => ({ total: 0, converted: 0, excluded: {} as Partial<Record<ExclusionReason, number>> });
  const stats: CatalogStats = {
    apps: { claude: emptyApp(), codex: emptyApp(), gemini: emptyApp(), opencode: emptyApp(), kimi: emptyApp(), dsh: emptyApp(), universal: emptyApp() },
    merged: 0,
    shadowed: 0,
    byProtocol: {},
    total: 0,
  };
  const drafts: Draft[] = [];
  const run = <P>(app: CcApp, list: readonly P[], fn: (p: P) => Result) => {
    const s = stats.apps[app];
    for (const p of list) {
      s.total++;
      const r = fn(p);
      if (typeof r === 'string') s.excluded[r] = (s.excluded[r] ?? 0) + 1;
      else {
        s.converted++;
        drafts.push(liftPlaceholders(r));
      }
    }
  };
  run('claude', claudePresets, fromClaude);
  run('codex', codexProviderPresets, fromCodex);
  run('gemini', geminiProviderPresets, fromGemini);
  run('opencode', opencodeProviderPresets, fromOpencode);
  run('kimi', kimiProviderPresets, fromKimi);
  run('dsh', dshProviderPresets, fromDsh);
  const uni = fromUniversal();
  stats.apps.universal = { total: uni.total, converted: uni.drafts.length, excluded: uni.excluded };
  drafts.push(...uni.drafts);

  // Apps often omit an edition label. Don't split the same endpoint into copies just because
  // only one app labels it; do split when there are genuinely different plans or regions.
  // Metadata priority per field follows the order below (opencode carries the richest limits).
  const RANK: CcApp[] = ['opencode', 'codex', 'kimi', 'dsh', 'claude', 'gemini', 'universal'];
  const byEndpoint = new Map<string, Draft[]>();
  for (const d of drafts) {
    const key = `${d.type}|${normEndpoint(d.baseUrl)}`;
    const list = byEndpoint.get(key);
    if (list) list.push(d);
    else byEndpoint.set(key, [d]);
  }
  const byKey = new Map<string, Draft[]>();
  for (const [endpoint, entries] of byEndpoint) {
    const splitPlan = new Set(entries.map((d) => d.plan).filter(Boolean)).size > 1;
    const splitRegion = new Set(entries.map((d) => d.region).filter(Boolean)).size > 1;
    for (const d of entries) {
      const key = `${endpoint}|${splitPlan ? d.plan ?? '' : ''}|${splitRegion ? d.region ?? '' : ''}`;
      const list = byKey.get(key);
      if (list) list.push(d);
      else byKey.set(key, [d]);
    }
  }
  const merged: Draft[] = [];
  for (const group of byKey.values()) {
    const head = { ...group[0], apps: [...group[0].apps] };
    const byRank = [...group].sort((a, b) => RANK.indexOf(a.app) - RANK.indexOf(b.app));
    head.models = [];
    for (const d of byRank) head.models = mergeModels(head.models, d.models);
    // Keep the order the first app lists its models in (its first model is its default).
    const order = group.flatMap((d) => d.models.map((m) => m.id));
    head.models.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
    for (const d of group.slice(1)) mergeDraft(head, { ...d, models: [] });
    stats.merged += group.length - 1;
    merged.push(head);
  }

  // Vendor keys: the CC Switch family, else the name.
  const vendorOf = (d: Draft) => d.family || slugify(d.name) || d.slug;
  // Model facts shared across editions of the same vendor (same model id, other protocol).
  const vendorModels = new Map<string, ModelInfo[]>();
  for (const d of merged) vendorModels.set(vendorOf(d), mergeModels(vendorModels.get(vendorOf(d)) ?? [], d.models));
  for (const d of merged) d.models = mergeModels(d.models, vendorModels.get(vendorOf(d)) ?? [], true);

  // Hand-written presets win on the same protocol + endpoint.
  const ownKeys = new Map<string, ProviderPreset>();
  for (const p of existing) if (p.baseUrl) ownKeys.set(`${p.type}|${normEndpoint(p.baseUrl)}`, p);
  const adoptRaw = new Map<string, Draft>();
  const kept: Draft[] = [];
  for (const d of merged) {
    const own = ownKeys.get(`${d.type}|${normEndpoint(d.baseUrl)}`);
    if (own && !adoptRaw.has(own.id) && (!own.plan || own.plan === d.plan) && (!own.region || own.region === d.region)) {
      stats.shadowed++;
      adoptRaw.set(own.id, d);
      continue;
    }
    kept.push(d);
  }

  // Grouping labels.
  const groups = new Map<string, Draft[]>();
  for (const d of [...kept, ...adoptRaw.values()]) {
    const v = vendorOf(d);
    const g = groups.get(v);
    if (g) g.push(d);
    else groups.set(v, [d]);
  }
  const ownName = new Map<Draft, string>();
  for (const [ownId, d] of adoptRaw) ownName.set(d, existing.find((p) => p.id === ownId)!.name);
  const grouping = new Map<Draft, Grouping>();
  for (const [vendor, list] of groups) {
    // A hand-written preset in the group names the vendor unless CC Switch has a family name for it.
    const vendorName = familyName(list.find((d) => d.family)?.family) ?? list.map((d) => ownName.get(d)).find(Boolean) ?? list[0].name;
    const labels = list.map((d) => [PROTOCOL_LABELS[d.type], d.plan ? (PLAN_LABELS[d.plan] ?? d.plan) : undefined, d.region ? (REGION_LABELS[d.region] ?? d.region) : undefined].filter(Boolean).join(' · '));
    list.forEach((d, i) => {
      let label = labels[i];
      // Editions that differ in neither plan nor region are told apart by their host (CC Switch does the same).
      if (labels.filter((l) => l === label).length > 1) {
        try {
          label += ` · ${new URL(d.baseUrl.replace(/\$\{[^}]*\}/g, 'x')).host}`;
        } catch {
          /* keep label */
        }
      }
      grouping.set(d, compact({ vendor, vendorName, protocolLabel: PROTOCOL_LABELS[d.type], plan: d.plan, region: d.region, editionLabel: label, family: d.family, aliases: aliasesFor(d.name, vendorName) }));
    });
  }

  // Stable ids: ccs-<app>-<slug>, unique.
  const used = new Set(existing.map((p) => p.id));
  const presets: ProviderPreset[] = [];
  const editionRank = (d: Draft) => {
    const plans = planOrder(d.family);
    const pi = d.plan ? plans.indexOf(d.plan) : -1;
    return [PROTOCOL_ORDER.indexOf(d.type), pi < 0 ? 99 : pi, d.region === 'intl' ? 1 : 0];
  };
  for (const d of kept) {
    let id = `ccs-${d.app}-${d.slug}`;
    for (let n = 2; used.has(id); n++) id = `ccs-${d.app}-${d.slug}-${n}`;
    used.add(id);
    const g = grouping.get(d)!;
    presets.push(
      compact({
        id,
        name: d.name,
        type: d.type,
        baseUrl: d.baseUrl.trim(),
        website: d.website,
        keyUrl: d.keyUrl,
        icon: d.icon,
        iconColor: d.iconColor,
        category: d.category,
        models: d.models.map((m) => compact(m)),
        defaultModel: d.defaultModel,
        options: d.options,
        headers: d.headers,
        env: d.env,
        endpointCandidates: d.endpointCandidates?.filter((u) => normEndpoint(u) !== normEndpoint(d.baseUrl)).length ? [...new Set(d.endpointCandidates.map((u) => u.trim()))] : undefined,
        templateValues: d.templateValues,
        modelsUrl: d.modelsUrl,
        isPartner: d.isPartner,
        origin: 'cc-switch' as const,
        originApps: d.apps,
        ...g,
      }),
    );
    stats.byProtocol[d.type] = (stats.byProtocol[d.type] ?? 0) + 1;
  }
  stats.total = presets.length;
  // Within a vendor, editions are listed protocol → plan → region; vendors keep catalogue order.
  const vendorIndex = new Map<string, number>();
  presets.forEach((p, i) => vendorIndex.has(p.vendor!) || vendorIndex.set(p.vendor!, i));
  const draftOf = new Map(presets.map((p, i) => [p.id, kept[i]]));
  presets.sort((a, b) => {
    const va = vendorIndex.get(a.vendor!)!;
    const vb = vendorIndex.get(b.vendor!)!;
    if (va !== vb) return va - vb;
    const ra = editionRank(draftOf.get(a.id)!);
    const rb = editionRank(draftOf.get(b.id)!);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  });

  const adopt = new Map<string, Grouping & Pick<ProviderPreset, 'endpointCandidates' | 'iconColor' | 'modelsUrl'>>();
  for (const [ownId, d] of adoptRaw) adopt.set(ownId, compact({ ...grouping.get(d)!, endpointCandidates: d.endpointCandidates, iconColor: d.iconColor, modelsUrl: d.modelsUrl }));
  return { presets, stats, adopt };
}
