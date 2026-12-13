// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// The provider form's working copy: seeding from a provider or a preset (with `${KEY}`
// template values), re-seeding when another edition is picked, validation, the payload sent
// to the server, and the editable JSON view.
import type { AcpAgentConfig, ModelInfo, Provider, ProviderPreset, ProviderType } from '../../../../../shared/types.ts';
import { MASKED_VALUE } from '../../../providerTools.ts';
import type { ProviderDraft } from '../../../providerTools.ts';
import { proxyPreview, proxyProblem } from '../proxy.ts';

export const API_TYPES: ProviderType[] = ['openai-responses', 'openai-chat', 'anthropic', 'gemini'];
export type Kind = 'api' | 'cli' | 'acp';
export const kindOf = (t: ProviderType): Kind => (API_TYPES.includes(t) ? 'api' : t === 'acp' ? 'acp' : 'cli');
export const canRunCli = (t: ProviderType) => t === 'openai-responses' || t === 'anthropic';

/** Option keys the form edits itself; anything else in `options` is carried along untouched. */
export const MANAGED_OPTIONS = ['geminiApi', 'anthropicAuth', 'anthropicVersion', 'webSearch', 'maxOutput', 'fullUrl', 'userAgent'];

export interface Draft {
  name: string;
  notes: string;
  website: string;
  icon: string;
  color: string;
  type: ProviderType;
  enabled: boolean;
  runner: 'builtin' | 'cli';
  baseUrl: string;
  headers: Record<string, string>;
  env: Record<string, string>;
  proxyMode: 'auto' | 'direct' | 'custom';
  proxyUrl: string;
  models: ModelInfo[];
  defaultModel: string;
  options: Record<string, string>;
  modelsUrl: string;
  keyUrl: string;
  agent: AcpAgentConfig['agent'];
  command: string;
  args: string;
  acpEnv: Record<string, string>;
  /** Values typed for the preset's `${KEY}` placeholders. */
  templateValues: Record<string, string>;
  /** Custom endpoints of a provider that is not saved yet (saved ones live on the server). */
  endpoints: string[];
}

/**
 * A command line into arguments: whitespace separates them, double quotes group (also in the
 * middle of an argument, `--dir="C:\My Files"`), and backslashes are literal unless they precede
 * a double quote (Windows argv rules, so paths stay as typed). A single-quoted argument is taken
 * literally.
 */
export function splitArgs(s: string): string[] {
  const out: string[] = [];
  let cur = '';
  let started = false;
  let quoted = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      let n = 0;
      while (s[i + n] === '\\') n++;
      if (s[i + n] === '"') {
        // 2n backslashes + quote → n backslashes and a delimiter; 2n+1 → n backslashes and a literal quote.
        cur += '\\'.repeat(Math.floor(n / 2));
        if (n % 2) {
          cur += '"';
          i += n;
        } else i += n - 1;
      } else {
        cur += '\\'.repeat(n);
        i += n - 1;
      }
      started = true;
    } else if (quoted) {
      if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') {
      quoted = true;
      started = true;
    } else if (c === "'" && !started && s.indexOf("'", i + 1) > i) {
      const end = s.indexOf("'", i + 1);
      cur += s.slice(i + 1, end);
      i = end;
      started = true;
    } else if (/\s/.test(c)) {
      if (started) out.push(cur);
      cur = '';
      started = false;
    } else {
      cur += c;
      started = true;
    }
  }
  if (started) out.push(cur);
  return out;
}

/** The inverse of `splitArgs`: what it reads back as the same list. */
export function joinArgs(a: string[]): string {
  return a.map((x) => (x && !/[\s"]/.test(x) && !x.startsWith("'") ? x : `"${x.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`)).join(' ');
}

/** Key of a header row whose name has not been typed yet (kept out of payloads). */
export const HEADER_DRAFT_PREFIX = '__new_header__:';
export const realHeaders = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).filter(([k]) => k.trim() && !k.startsWith(HEADER_DRAFT_PREFIX)));

export const normUrl = (u: string) => u.trim().replace(/\/+$/, '');
export const isHttpUrl = (u: string) => /^https?:\/\/[^\s/?#]+/i.test(u.trim());

export function fromProvider(p: Provider): Draft {
  const proxy = p.proxy ?? 'auto';
  return {
    name: p.name,
    notes: p.notes ?? '',
    website: p.website ?? '',
    icon: p.icon ?? '',
    color: p.color ?? '',
    type: p.type,
    enabled: p.enabled,
    runner: p.runner === 'cli' ? 'cli' : 'builtin',
    baseUrl: p.baseUrl ?? '',
    headers: p.headers ?? {},
    env: p.env ?? {},
    proxyMode: proxy === 'auto' || proxy === 'direct' ? proxy : 'custom',
    proxyUrl: proxy === 'auto' || proxy === 'direct' ? '' : proxy,
    models: p.models,
    defaultModel: p.defaultModel ?? '',
    options: p.options ?? {},
    modelsUrl: p.modelsUrl ?? '',
    keyUrl: p.keyUrl ?? '',
    agent: p.acp?.agent ?? 'custom',
    command: p.acp?.command ?? '',
    args: joinArgs(p.acp?.args ?? []),
    acpEnv: p.acp?.env ?? {},
    templateValues: {},
    endpoints: [],
  };
}

// ───────────── template values ─────────────

const PLACEHOLDER = /\$\{([A-Za-z0-9_]+)\}/g;

export function templateDefaults(pr: ProviderPreset | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(pr?.templateValues ?? {}).map(([k, c]) => [k, c.defaultValue ?? '']));
}

/** Replace `${KEY}` with the typed value (or the default); unknown or empty keys stay as they are. */
export function substitute(s: string, values: Record<string, string>, pr?: ProviderPreset): string {
  return s.replace(PLACEHOLDER, (whole, k: string) => {
    const v = (values[k] ?? '').trim() || (pr?.templateValues?.[k]?.defaultValue ?? '').trim();
    return v || whole;
  });
}

const subMap = (o: Record<string, string> | undefined, values: Record<string, string>, pr?: ProviderPreset) => Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, substitute(v, values, pr)]));
const subModels = (ms: ModelInfo[] | undefined, values: Record<string, string>, pr?: ProviderPreset) => (ms ?? []).map((m) => ({ ...m, id: substitute(m.id, values, pr), ...(m.name ? { name: substitute(m.name, values, pr) } : {}) }));

export function fromPreset(pr: ProviderPreset | undefined, values?: Record<string, string>): Draft {
  const tv = values ?? templateDefaults(pr);
  const models = subModels(pr?.models, tv, pr);
  const def = pr?.defaultModel ? substitute(pr.defaultModel, tv, pr) : '';
  return {
    name: pr && !pr.id.startsWith('custom-') ? pr.name : '',
    notes: '',
    website: pr?.website ?? '',
    icon: pr?.icon ?? '',
    color: pr?.iconColor ?? '',
    type: pr?.type ?? 'openai-chat',
    enabled: true,
    runner: 'builtin',
    baseUrl: substitute(pr?.baseUrl ?? '', tv, pr),
    headers: subMap(pr?.headers, tv, pr),
    env: subMap(pr?.env, tv, pr),
    proxyMode: 'auto',
    proxyUrl: '',
    models,
    defaultModel: models.some((m) => m.id === def) ? def : '',
    options: subMap(pr?.options, tv, pr),
    modelsUrl: pr?.modelsUrl ? substitute(pr.modelsUrl, tv, pr) : '',
    keyUrl: pr?.keyUrl ?? '',
    agent: pr?.acp?.agent ?? 'custom',
    command: pr?.acp?.command ?? '',
    args: joinArgs(pr?.acp?.args ?? []),
    acpEnv: pr?.acp?.env ?? {},
    templateValues: { ...tv },
    endpoints: [],
  };
}

/**
 * A template value changed: update only the fields that still show what the preset produced
 * with the previous values (the user may have rewritten some of them by hand).
 */
export function applyTemplate(d: Draft, pr: ProviderPreset, key: string, value: string): Draft {
  const prev = d.templateValues;
  const next = { ...prev, [key]: value };
  const swap = (cur: string, raw: string | undefined) => (raw !== undefined && cur === substitute(raw, prev, pr) ? substitute(raw, next, pr) : cur);
  const rawModels = pr.models ?? [];
  const out: Draft = {
    ...d,
    templateValues: next,
    baseUrl: swap(d.baseUrl, pr.baseUrl),
    modelsUrl: swap(d.modelsUrl, pr.modelsUrl),
    headers: Object.fromEntries(Object.entries(d.headers).map(([k, v]) => [k, swap(v, pr.headers?.[k])])),
    env: Object.fromEntries(Object.entries(d.env).map(([k, v]) => [k, swap(v, pr.env?.[k])])),
    options: Object.fromEntries(Object.entries(d.options).map(([k, v]) => [k, swap(v, pr.options?.[k])])),
    models: d.models.map((m) => {
      const raw = rawModels.find((r) => substitute(r.id, prev, pr) === m.id);
      return raw ? { ...m, id: substitute(raw.id, next, pr) } : m;
    }),
  };
  if (d.defaultModel) {
    const raw = rawModels.find((r) => substitute(r.id, prev, pr) === d.defaultModel);
    if (raw) out.defaultModel = substitute(raw.id, next, pr);
  }
  return out;
}

/** What a preset puts into the connection fields; compared to tell hand edits apart. */
function seedSignature(d: Draft): string {
  return JSON.stringify([d.type, normUrl(d.baseUrl), d.models.map((m) => m.id), d.options, d.headers, d.modelsUrl]);
}

/** True when the user changed what the current edition filled in (beyond name, key, notes). */
export function seedEdited(d: Draft, pr: ProviderPreset | undefined): boolean {
  return seedSignature(d) !== seedSignature(fromPreset(pr, d.templateValues));
}

/** Switch to another edition of the same vendor: re-seed connection fields, keep what the user typed. */
export function reseed(d: Draft, from: ProviderPreset | undefined, to: ProviderPreset): Draft {
  const keep = { ...templateDefaults(to) };
  for (const k of Object.keys(keep)) if (d.templateValues[k]?.trim()) keep[k] = d.templateValues[k];
  const next = fromPreset(to, keep);
  const typedName = d.name.trim() && d.name !== (from?.name ?? '') ? d.name : next.name;
  return {
    ...next,
    name: typedName,
    notes: d.notes,
    website: d.website && d.website !== (from?.website ?? '') ? d.website : next.website,
    icon: d.icon && d.icon !== (from?.icon ?? '') ? d.icon : next.icon,
    color: d.color && d.color !== (from?.iconColor ?? '') ? d.color : next.color,
    enabled: d.enabled,
    runner: canRunCli(next.type) ? d.runner : 'builtin',
    proxyMode: d.proxyMode,
    proxyUrl: d.proxyUrl,
    endpoints: d.endpoints,
    options: { ...next.options, ...(d.options.userAgent ? { userAgent: d.options.userAgent } : {}) },
  };
}

/** CLI agents that can also run on an API key and an endpoint of the user's (the server hands both over at launch). */
export const ACP_KEY_AGENTS: string[] = ['gemini', 'qwen'];

// ───────────── validation ─────────────

export type Errors = Partial<Record<'name' | 'baseUrl' | 'website' | 'proxy' | 'command' | 'modelsUrl' | `tpl.${string}`, string>>;

export function validate(d: Draft, pr: ProviderPreset | undefined, t: (k: string, v?: Record<string, string | number>) => string, isNew: boolean, orig?: Provider): Errors {
  const e: Errors = {};
  const kind = kindOf(d.type);
  if (!d.name.trim()) e.name = t('pv.err.name');
  if (d.website.trim() && !isHttpUrl(d.website)) e.website = t('pv.err.url');
  if (kind === 'api') {
    const u = d.baseUrl.trim();
    if (!u) e.baseUrl = t('pv.ep.required');
    else if (!isHttpUrl(u)) e.baseUrl = t('pv.err.url');
    if (d.modelsUrl.trim() && !isHttpUrl(d.modelsUrl)) e.modelsUrl = t('pv.err.url');
    const problem = d.proxyMode === 'custom' && proxyProblem(d.proxyUrl, orig?.proxy);
    if (problem) e.proxy = t(problem);
    if (isNew && pr?.templateValues)
      for (const [k, c] of Object.entries(pr.templateValues)) if (!(d.templateValues[k] ?? '').trim() && !(c.defaultValue ?? '').trim()) e[`tpl.${k}`] = t('pv.tpl.required', { label: c.label });
  }
  if (kind === 'acp' && !d.command.trim()) e.command = t('provider.err.command');
  // Only the agents that take an endpoint show (and send) one.
  if (kind === 'acp' && ACP_KEY_AGENTS.includes(d.agent) && d.baseUrl.trim() && !isHttpUrl(d.baseUrl.trim())) e.baseUrl = t('pv.err.url');
  return e;
}

/** Non-blocking remarks on the endpoint (CC Switch: "avoid trailing slash"; Anthropic uses the host only). */
export function endpointWarning(d: Draft, seeded = ''): string | null {
  const u = d.baseUrl.trim();
  // The preset's own address is taken as it is.
  if (seeded && u === seeded.trim()) return null;
  if (!u || !isHttpUrl(u)) return null;
  if (d.options.fullUrl === 'on') return /\/v\d+[a-z]*\/?$/i.test(u) ? 'pv.ep.warn.fullUrl' : null;
  if (/\/$/.test(u)) return 'pv.ep.warn.slash';
  if (d.type === 'anthropic' && /\/v1$/i.test(u)) return 'pv.ep.warn.v1';
  return null;
}

// ───────────── payload ─────────────

function cleanOptions(o: Record<string, string>, type: ProviderType): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(o)) {
    if (!v?.trim()) continue;
    if (k === 'geminiApi' && type !== 'gemini') continue;
    if ((k === 'anthropicAuth' || k === 'anthropicVersion') && type !== 'anthropic') continue;
    if (k === 'fullUrl' && v !== 'on') continue;
    out[k] = v.trim();
  }
  return out;
}

const sameMap = (a: Record<string, string> = {}, b: Record<string, string> = {}) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/** Fields a new provider takes from its preset when they are absent from the body. */
const PRESET_FIELDS: string[] = ['defaultModel', 'modelsUrl', 'keyUrl', 'icon', 'website', 'color'];

/** The proxy setting as stored: `auto`, `direct` or the URL. */
export const proxyOf = (d: Draft) => (d.proxyMode === 'custom' ? d.proxyUrl.trim() : d.proxyMode);

/** A proxy that's already stored belongs on the server, not in a patch or tool request. */
export function proxyOverride(d: Draft, orig?: Provider): string | undefined {
  const proxy = proxyOf(d);
  return orig && proxy === (orig.proxy ?? 'auto').trim() ? undefined : proxy;
}

/**
 * The body of a create / update. `seed` is what the preset filled in for a provider that is not
 * saved yet: what the user emptied is sent as `null`, or the server would put the preset's value back.
 */
export function toPayload(d: Draft, orig: Provider | undefined, seed?: Draft): Partial<Provider> {
  const kind = kindOf(d.type);
  const out: Record<string, unknown> = { name: d.name.trim(), enabled: d.enabled, models: d.models };
  const seeded = (key: string) => !!seed && PRESET_FIELDS.includes(key) && !!String((seed as unknown as Record<string, unknown>)[key] ?? '').trim();
  // `null` clears a field on the server (an absent key leaves the old value in place).
  const opt = (key: keyof Provider, v: string) => {
    const s = v.trim();
    if (s) out[key] = s;
    else if (orig ? orig[key] : seeded(key)) out[key] = null;
  };
  opt('defaultModel', d.defaultModel);
  opt('notes', d.notes);
  opt('website', d.website);
  opt('icon', d.icon);
  opt('color', d.color);
  if (kind === 'api') {
    out.type = d.type;
    out.baseUrl = d.baseUrl.trim();
    out.runner = canRunCli(d.type) ? d.runner : 'builtin';
    out.headers = realHeaders(d.headers);
    const proxy = proxyOverride(d, orig);
    if (proxy !== undefined) out.proxy = proxy;
    const options: Record<string, string | null> = cleanOptions(d.options, d.type);
    // Preset options the user removed (or that no longer apply to the protocol) are cleared explicitly.
    if (!orig && seed) for (const [k, v] of Object.entries(seed.options)) if (v?.trim() && !(k in options)) options[k] = null;
    out.options = options;
    opt('modelsUrl', d.modelsUrl);
    opt('keyUrl', d.keyUrl);
    if (!orig ? Object.keys(d.env).length : !sameMap(d.env, orig.env)) out.env = d.env;
    else if (!orig && Object.keys(seed?.env ?? {}).length) out.env = null;
    if (!orig && d.endpoints.length) {
      const now = Date.now();
      out.endpoints = d.endpoints.map((url, i) => ({ url, addedAt: now - i }));
    }
  } else if (kind === 'acp') {
    out.acp = { agent: d.agent, command: d.command.trim(), args: splitArgs(d.args), ...(Object.keys(d.acpEnv).length ? { env: d.acpEnv } : {}) };
    // An endpoint of one's own, for the agents that can be pointed at one (see ACP_KEY_AGENTS).
    if (ACP_KEY_AGENTS.includes(d.agent)) opt('baseUrl', d.baseUrl);
    else if (orig?.baseUrl) out.baseUrl = null;
  }
  return out as Partial<Provider>;
}

/** Connection settings for the tools that work on an unsaved draft (model list, check, speed test). */
export function toToolDraft(d: Draft, keyInput: string, orig?: Provider, clearKey = false): ProviderDraft {
  const draft: ProviderDraft = {
    type: d.type,
    baseUrl: d.baseUrl.trim(),
    headers: realHeaders(d.headers),
    options: cleanOptions(d.options, d.type),
  };
  const proxy = proxyOverride(d, orig);
  if (proxy !== undefined) draft.proxy = proxy;
  if (keyInput.trim() || clearKey) draft.apiKey = keyInput.trim();
  return draft;
}

// ───────────── JSON view ─────────────

const JSON_KEYS_API = ['name', 'type', 'enabled', 'runner', 'baseUrl', 'models', 'defaultModel', 'headers', 'env', 'options', 'proxy', 'modelsUrl', 'keyUrl', 'notes', 'website', 'icon', 'color'] as const;
const JSON_KEYS_OTHER = ['name', 'type', 'enabled', 'models', 'defaultModel', 'acp', 'notes', 'website', 'icon', 'color'] as const;

/** The editable provider object, without the key (header / env secrets stay masked). */
export function toJson(d: Draft): Record<string, unknown> {
  const kind = kindOf(d.type);
  const full: Record<string, unknown> = {
    name: d.name,
    type: d.type,
    enabled: d.enabled,
    runner: d.runner,
    baseUrl: d.baseUrl,
    models: d.models,
    defaultModel: d.defaultModel || undefined,
    headers: realHeaders(d.headers),
    env: Object.keys(d.env).length ? d.env : undefined,
    options: d.options,
    proxy: d.proxyMode === 'custom' ? proxyPreview(d.proxyUrl) : d.proxyMode,
    modelsUrl: d.modelsUrl || undefined,
    keyUrl: d.keyUrl || undefined,
    notes: d.notes || undefined,
    website: d.website || undefined,
    icon: d.icon || undefined,
    color: d.color || undefined,
    acp: kind === 'acp' ? { agent: d.agent, command: d.command, args: splitArgs(d.args), ...(Object.keys(d.acpEnv).length ? { env: d.acpEnv } : {}) } : undefined,
  };
  const keys: readonly string[] = kind === 'api' ? JSON_KEYS_API : JSON_KEYS_OTHER;
  return Object.fromEntries(keys.filter((k) => full[k] !== undefined).map((k) => [k, full[k]]));
}

type T = (k: string, v?: Record<string, string | number>) => string;

function isStringMap(x: unknown): x is Record<string, string> {
  return !!x && typeof x === 'object' && !Array.isArray(x) && Object.values(x).every((v) => typeof v === 'string');
}

/** Only HTTP header names are case-insensitive. Removing a row or replacing its value is fine. */
function checkMasks(field: string, before: Record<string, string>, after: Record<string, string>, t: T): string | undefined {
  const key = (name: string) => field === 'headers' ? name.trim().toLowerCase() : name;
  const masked = new Set(Object.entries(before).filter(([, v]) => isMasked(v)).map(([name]) => key(name)));
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(after)) {
    const k = key(name);
    if (seen.has(k)) return t('pv.h.dup');
    seen.add(k);
    if (value.includes(MASKED_VALUE) && (!isMasked(value) || !masked.has(k))) {
      return t('pv.json.field', { field: `${field}.${name}`, error: t('pv.h.secret') });
    }
  }
}

/** Parse the JSON view back into the draft; the first problem found is returned as a message. */
export function fromJson(text: string, d: Draft, t: T): { draft: Draft } | { error: string } {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    return { error: t('pv.json.invalid', { error: e instanceof Error ? e.message : String(e) }) };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { error: t('pv.json.mustBeObject') };
  const o = v as Record<string, unknown>;
  const kind = kindOf(d.type);
  const allowed: readonly string[] = kind === 'api' ? JSON_KEYS_API : JSON_KEYS_OTHER;
  const bad = (field: string, key: string, vars?: Record<string, string>) => ({ error: t('pv.json.field', { field, error: t(key, vars) }) });
  for (const k of Object.keys(o)) {
    if (k === 'apiKey' || k === 'hasKey') return { error: t('pv.json.noKey') };
    if (['id', 'createdAt', 'order', 'source', 'sourceRef', 'modelsFetchedAt', 'endpoints', 'official'].includes(k)) return bad(k, 'pv.json.readOnly');
    if (!allowed.includes(k)) return bad(k, 'pv.json.unknown');
  }
  const str = (k: string): string | undefined | { error: string } => {
    const x = o[k];
    if (x === undefined || x === null) return undefined;
    return typeof x === 'string' ? x : bad(k, 'pv.json.string');
  };
  const isErr = (x: unknown): x is { error: string } => !!x && typeof x === 'object' && 'error' in (x as object);
  const next: Draft = { ...d };
  for (const k of ['name', 'notes', 'website', 'icon', 'color', 'baseUrl', 'defaultModel', 'modelsUrl', 'keyUrl'] as const) {
    if (!(k in o)) {
      if (k !== 'name' && k !== 'baseUrl') next[k] = '';
      continue;
    }
    const s = str(k);
    if (isErr(s)) return s;
    next[k] = s ?? '';
  }
  for (const k of ['website', 'baseUrl', 'modelsUrl', 'keyUrl'] as const) if (next[k].trim() && !isHttpUrl(next[k])) return bad(k, 'pv.json.url');
  if ('type' in o) {
    const types = kind === 'api' ? API_TYPES : [d.type];
    if (typeof o.type !== 'string' || !types.includes(o.type as ProviderType)) return bad('type', 'pv.json.oneOf', { list: types.join(', ') });
    next.type = o.type as ProviderType;
  }
  if ('enabled' in o) {
    if (typeof o.enabled !== 'boolean') return bad('enabled', 'pv.json.boolean');
    next.enabled = o.enabled;
  }
  if ('runner' in o) {
    if (o.runner !== 'builtin' && o.runner !== 'cli') return bad('runner', 'pv.json.oneOf', { list: 'builtin, cli' });
    next.runner = o.runner;
  }
  if ('models' in o) {
    const ms = o.models;
    if (!Array.isArray(ms) || ms.some((m) => !m || typeof m !== 'object' || typeof (m as ModelInfo).id !== 'string' || !(m as ModelInfo).id.trim())) return bad('models', 'pv.json.models');
    const seen = new Set<string>();
    next.models = (ms as ModelInfo[]).filter((m) => !seen.has(m.id) && seen.add(m.id));
  } else next.models = [];
  if (next.defaultModel && !next.models.some((m) => m.id === next.defaultModel)) next.defaultModel = '';
  for (const k of ['headers', 'env', 'options'] as const) {
    if (kind !== 'api') continue;
    const m = o[k] ?? {};
    if (!isStringMap(m)) return bad(k, 'pv.json.strings');
    if (k !== 'options') {
      const error = checkMasks(k, d[k], m, t);
      if (error) return { error };
    }
    next[k] = m;
  }
  if ('proxy' in o) {
    const p = str('proxy');
    if (isErr(p)) return p;
    const s = (p ?? 'auto').trim();
    if (s === 'auto' || s === 'direct' || !s) {
      next.proxyMode = (s || 'auto') as 'auto' | 'direct';
      next.proxyUrl = '';
    } else {
      const shown = proxyPreview(d.proxyUrl);
      const problem = proxyProblem(s, shown);
      if (problem) return bad('proxy', problem);
      next.proxyMode = 'custom';
      next.proxyUrl = s === shown ? d.proxyUrl : s;
    }
  }
  if ('acp' in o) {
    const a = o.acp as Partial<AcpAgentConfig> | null;
    if (!a || typeof a !== 'object' || typeof a.command !== 'string' || (a.args !== undefined && (!Array.isArray(a.args) || a.args.some((x) => typeof x !== 'string')))) return bad('acp', 'pv.json.strings');
    next.command = a.command;
    next.args = joinArgs(a.args ?? []);
    if (a.agent) next.agent = a.agent;
    const env = a.env ?? {};
    if (!isStringMap(env)) return bad('acp.env', 'pv.json.strings');
    const error = checkMasks('acp.env', d.acpEnv, env, t);
    if (error) return { error };
    next.acpEnv = env;
  }
  return { draft: next };
}

/** Header values that are stored secrets come back masked; they are sent back unchanged. */
export const isMasked = (v: string) => v === MASKED_VALUE;
