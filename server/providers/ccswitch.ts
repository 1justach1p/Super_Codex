import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { ModelInfo, ModelRef, Provider, ProviderType } from '../../shared/types.ts';
import { errMessage } from '../util.ts';
import { isClaudeTransportEnv, isSecretEnv, maskRecord } from './fields.ts';
import { withEffort } from './models.ts';
import { mergeDiscoveredModels, type ProviderRegistry } from './registry.ts';

/** One importable provider discovered in another tool's configuration. */
export interface ImportCandidate {
  key: string;
  name: string;
  type: ProviderType;
  baseUrl: string;
  /** Which apps' profiles it came from (claude, codex, kimi, dsh, opencode, env…), joined with `+`. */
  app: string;
  models: ModelInfo[];
  hasKey: boolean;
  /** Already present in our registry. */
  exists: boolean;
  /** Present, brought in from CC Switch earlier, and CC Switch says something else about it now. */
  differs?: boolean;
  /** One of its profiles is the one in use in its app. */
  current?: boolean;
  env?: Record<string, string>;
  defaultModel?: string;
}

interface Candidate extends ImportCandidate {
  apiKey?: string;
  /** Names of the profiles merged into this one, in the order met. */
  names: string[];
  /**
   * What a profile states outright about one model (Codex's `model_context_window` and
   * `model_reasoning_effort` are about the model the profile runs): it beats what a list of
   * models says about that model.
   */
  stated: Record<string, Partial<ModelInfo>>;
}

interface Row {
  id: string;
  app_type: string;
  name: string;
  settings_config: string;
  category: string | null;
  meta: string | null;
  /** Absent in databases written by older versions of CC Switch. */
  is_current?: number | null;
}

export function ccSwitchDbPath(): string {
  return path.join(os.homedir(), '.cc-switch', 'cc-switch.db');
}

const API_FORMAT: Record<string, ProviderType> = {
  anthropic: 'anthropic',
  openai_chat: 'openai-chat',
  openai_legacy: 'openai-chat',
  openai_responses: 'openai-responses',
  gemini_native: 'gemini',
  gemini: 'gemini',
  kimi: 'openai-chat',
  'openai-responses': 'openai-responses',
  'openai-completions': 'openai-chat',
  'openai-chat': 'openai-chat',
  'anthropic-messages': 'anthropic',
  'google-generative-ai': 'gemini',
  '@ai-sdk/openai': 'openai-responses',
  '@ai-sdk/openai-compatible': 'openai-chat',
  '@ai-sdk/anthropic': 'anthropic',
  '@ai-sdk/google': 'gemini',
};

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
/** A positive integer; CC Switch's forms store limits as strings (`"256000"`). */
const num = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.trunc(n) : undefined;
};

/** A key written into a profile. `{env:NAME}` and `$NAME` name an environment variable instead. */
function keyOf(v: unknown): string | undefined {
  const s = str(v);
  if (!s) return undefined;
  const ref = /^\{\s*env\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}$/.exec(s) ?? /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/.exec(s);
  return ref ? str(process.env[ref[1]]) : s;
}

/** Canonical form of a base URL for comparing profiles: case, trailing slashes and a trailing `/v1` do not matter. */
function normBase(u: string): string {
  return u.trim().replace(/\/+$/, '').replace(/\/v1$/i, '').toLowerCase();
}

function candidateKey(type: string, baseUrl: string, apiKey?: string): string {
  return createHash('sha256').update(`${type}|${normBase(baseUrl)}|${apiKey ?? ''}`).digest('hex').slice(0, 16);
}

function model(id: string, extra: Partial<ModelInfo> = {}): ModelInfo {
  const out: ModelInfo = { id };
  for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) (out as unknown as Record<string, unknown>)[k] = v;
  if (/\[1m\]$/i.test(id)) out.contextWindow = Math.max(out.contextWindow ?? 0, 1_000_000);
  return out;
}

/** A candidate made from one profile. */
function cand(row: Row, c: Pick<Candidate, 'type' | 'baseUrl' | 'models'> & Partial<Pick<Candidate, 'name' | 'apiKey' | 'env' | 'defaultModel' | 'stated'>> & { app?: string }): Candidate {
  const name = c.name ?? row.name;
  return {
    key: candidateKey(c.type, c.baseUrl, c.apiKey),
    name,
    type: c.type,
    baseUrl: c.baseUrl,
    app: c.app ?? row.app_type,
    models: c.models,
    hasKey: !!c.apiKey,
    exists: false,
    current: Number(row.is_current) === 1 || undefined,
    apiKey: c.apiKey,
    env: c.env,
    defaultModel: c.defaultModel,
    names: [name],
    stated: c.stated ?? {},
  };
}

function fromClaude(row: Row, cfg: any, meta: any): Candidate | undefined {
  const env = (cfg?.env ?? {}) as Record<string, string>;
  const baseUrl = str(env.ANTHROPIC_BASE_URL);
  if (!baseUrl) return undefined;
  const apiKey = str(env.ANTHROPIC_AUTH_TOKEN) ?? str(env.ANTHROPIC_API_KEY);
  // Model id -> what the profile says about it: Claude Code's `[1m]` tag (or Claude Desktop's
  // "supports 1M" switch) and the name the user gave it.
  const seen = new Map<string, { big: boolean; name?: string }>();
  const add = (raw: string, name?: string, big = false) => {
    // Only the context tag is local to Claude Code; a relay needs the full routed id.
    const id = raw.trim().replace(/\[1m\]$/i, '').trimEnd();
    if (!id) return;
    const prev = seen.get(id);
    seen.set(id, { big: (prev?.big ?? false) || big || /\[1m\]$/i.test(raw.trim()), name: prev?.name ?? name });
  };
  for (const k of ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'ANTHROPIC_DEFAULT_FABLE_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL']) {
    const v = str(env[k]);
    if (v) add(v, str(env[`${k}_NAME`]));
  }
  for (const r of Object.values((meta?.claudeDesktopModelRoutes ?? {}) as Record<string, { model?: string; labelOverride?: string; supports1m?: boolean }>)) {
    if (str(r?.model)) add(r.model!, str(r.labelOverride), r.supports1m === true);
  }
  const type = API_FORMAT[String(meta?.apiFormat ?? 'anthropic')] ?? 'anthropic';
  // Keep non-secret Claude Code settings so the CLI runner behaves like the original profile.
  const keep: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (isClaudeTransportEnv(k) || typeof v !== 'string') continue;
    keep[k] = v;
  }
  const models = [...seen].map(([id, s]) => model(id, { name: s.name && s.name !== id ? s.name : undefined, contextWindow: s.big ? 1_000_000 : undefined }));
  return cand(row, { type, baseUrl, apiKey, models, env: keep, defaultModel: models[0]?.id });
}

function fromCodex(row: Row, cfg: any, meta: any): Candidate | undefined {
  let toml: any = {};
  try {
    toml = typeof cfg?.config === 'string' ? parseToml(cfg.config) : {};
  } catch {
    /* tolerate hand-edited TOML */
  }
  const providerId = str(toml.model_provider);
  const mp = providerId ? toml.model_providers?.[providerId] : undefined;
  const baseUrl = str(mp?.base_url) ?? str(toml.openai_base_url);
  if (!baseUrl) return undefined;
  const apiKey = str(cfg?.auth?.OPENAI_API_KEY) ?? str(mp?.experimental_bearer_token);
  // What the endpoint itself speaks. CC Switch lets a Codex profile point at an endpoint of
  // another protocol and translates on the way: `apiFormat` names the endpoint's protocol,
  // `wire_api` only what Codex sends (to CC Switch, when it translates).
  const format = str(meta?.apiFormat);
  const type: ProviderType = (format && API_FORMAT[format]) || (/chat/.test(String(mp?.wire_api ?? 'responses')) ? 'openai-chat' : 'openai-responses');
  const models = new Map<string, ModelInfo>();
  for (const m of (cfg?.modelCatalog?.models ?? []) as any[]) {
    const id = str(m?.model);
    if (!id) continue;
    models.set(id, model(id, { name: str(m.displayName) !== id ? str(m.displayName) : undefined, contextWindow: num(m.contextWindow), efforts: Array.isArray(m.reasoningLevels) ? m.reasoningLevels : undefined, vision: Array.isArray(m.inputModalities) ? m.inputModalities.includes('image') : undefined }));
  }
  const def = str(toml.model);
  const stated: Candidate['stated'] = {};
  if (def) {
    if (!models.has(def)) models.set(def, model(def));
    const ctx = typeof toml.model_context_window === 'number' && toml.model_context_window > 0 ? toml.model_context_window : undefined;
    const effort = str(toml.model_reasoning_effort);
    if (ctx || effort) stated[def] = { ...(ctx ? { contextWindow: ctx } : {}), ...(effort ? { defaultEffort: effort } : {}) };
  }
  return cand(row, { type, baseUrl, apiKey, models: [...models.values()], defaultModel: def, stated, app: 'codex' });
}

function fromGemini(row: Row, cfg: any): Candidate | undefined {
  const env = (cfg?.env ?? {}) as Record<string, string>;
  const baseUrl = str(env.GOOGLE_GEMINI_BASE_URL);
  const apiKey = str(env.GEMINI_API_KEY) ?? str(env.GOOGLE_API_KEY);
  if (!baseUrl && !apiKey) return undefined;
  const url = baseUrl ?? 'https://generativelanguage.googleapis.com';
  const def = str(env.GEMINI_MODEL);
  return cand(row, { type: 'gemini', baseUrl: url, apiKey, models: def ? [model(def)] : [], defaultModel: def, app: 'gemini' });
}

function fromKimi(row: Row, cfg: any): Candidate | undefined {
  const pv = cfg?.provider ?? {};
  const baseUrl = str(pv.base_url);
  const apiKey = str(pv.api_key);
  // Managed (OAuth) Kimi accounts are used through the Kimi CLI itself, not imported as keys.
  if (!baseUrl || pv.oauth) return undefined;
  const type = API_FORMAT[String(pv.type)] ?? 'openai-chat';
  const models: ModelInfo[] = [];
  for (const v of Object.values((cfg?.models ?? {}) as Record<string, any>)) {
    const id = str(v?.model);
    if (!id) continue;
    models.push(model(id, { contextWindow: num(v.max_context_size), efforts: Array.isArray(v.support_efforts) ? v.support_efforts : undefined, defaultEffort: str(v.default_effort), vision: Array.isArray(v.capabilities) ? v.capabilities.includes('image_in') : undefined }));
  }
  return cand(row, { type, baseUrl, apiKey, models, defaultModel: models[0]?.id, app: 'kimi' });
}

function fromGenericModels(raw: Record<string, any> | undefined): ModelInfo[] {
  const out: ModelInfo[] = [];
  for (const [key, v] of Object.entries(raw ?? {})) {
    const id = str(v?.id) ?? key;
    const efforts = v?.reasoningEfforts ? Object.keys(v.reasoningEfforts) : v?.variants ? Object.keys(v.variants) : undefined;
    const input = (v?.modalities?.input ?? v?.input) as string[] | undefined;
    out.push(model(id, { name: str(v?.name) !== id ? str(v?.name) : undefined, contextWindow: num(v?.contextWindow ?? v?.limit?.context), maxOutput: num(v?.maxTokens ?? v?.limit?.output), efforts: efforts?.length ? efforts : undefined, vision: Array.isArray(input) ? input.includes('image') : undefined }));
  }
  return out;
}

function fromDsh(row: Row, cfg: any): Candidate | undefined {
  const baseUrl = str(cfg?.baseURL) ?? str(cfg?.options?.baseURL);
  if (!baseUrl) return undefined;
  const type = API_FORMAT[String(cfg?.api)] ?? 'openai-chat';
  // The key is written in the profile (CC Switch puts it under `options`), or only the *name*
  // of an environment variable is: that one is used if it is set here.
  const envName = str(cfg?.apiKeyEnv);
  const apiKey = keyOf(cfg?.apiKey) ?? keyOf(cfg?.options?.apiKey) ?? (envName ? str(process.env[envName]) : undefined);
  const models = fromGenericModels(cfg?.models);
  return cand(row, { name: str(cfg?.displayName) ?? row.name, type, baseUrl, apiKey, models, defaultModel: models[0]?.id, app: 'dsh' });
}

function fromOpencode(row: Row, cfg: any): Candidate | undefined {
  const baseUrl = str(cfg?.options?.baseURL);
  if (!baseUrl) return undefined;
  const type = API_FORMAT[String(cfg?.npm)] ?? 'openai-chat';
  const apiKey = keyOf(cfg?.options?.apiKey);
  const models = fromGenericModels(cfg?.models);
  return cand(row, { type, baseUrl, apiKey, models, defaultModel: models[0]?.id, app: 'opencode' });
}

/** Well-known environment variables, offered alongside CC Switch profiles. */
function fromEnvironment(): Candidate[] {
  const out: Candidate[] = [];
  const add = (name: string, type: ProviderType, baseUrl: string, apiKey: string | undefined, models: string[]) => {
    if (!apiKey) return;
    out.push({ key: candidateKey(type, baseUrl, apiKey), name, type, baseUrl, app: 'env', models: models.map((id) => model(id)), hasKey: true, exists: false, apiKey, names: [name], stated: {} });
  };
  const e = process.env;
  add('OpenAI', 'openai-responses', str(e.OPENAI_BASE_URL) ?? 'https://api.openai.com/v1', str(e.OPENAI_API_KEY), []);
  add('Anthropic', 'anthropic', str(e.ANTHROPIC_BASE_URL) ?? 'https://api.anthropic.com', str(e.ANTHROPIC_API_KEY), []);
  add('Google Gemini', 'gemini', str(e.GOOGLE_GEMINI_BASE_URL) ?? 'https://generativelanguage.googleapis.com', str(e.GEMINI_API_KEY) ?? str(e.GOOGLE_API_KEY), []);
  add('DeepSeek', 'openai-chat', str(e.DEEPSEEK_BASE_URL) ?? 'https://api.deepseek.com', str(e.DEEPSEEK_API_KEY), ['deepseek-flash', 'deepseek-v4-pro']);
  add('Kimi (Moonshot)', 'openai-chat', 'https://api.moonshot.cn/v1', str(e.MOONSHOT_API_KEY) ?? str(e.KIMI_API_KEY), ['kimi-k3.1-pro']);
  add('OpenRouter', 'openai-chat', 'https://openrouter.ai/api/v1', str(e.OPENROUTER_API_KEY), []);
  return out;
}

/** Names nobody chose: the name of a merged entry is taken from another profile when there is one. */
const PLACEHOLDER_NAME = /^(default|custom|untitled|provider|new provider|未命名|默认)$/i;

/** The name most of the merged profiles carry; a placeholder loses a tie, then the first one met wins. */
function pickName(names: string[]): string {
  const count = new Map<string, number>();
  for (const n of names) count.set(n, (count.get(n) ?? 0) + 1);
  return [...count.keys()].sort((a, b) => count.get(b)! - count.get(a)! || Number(PLACEHOLDER_NAME.test(a)) - Number(PLACEHOLDER_NAME.test(b)) || names.indexOf(a) - names.indexOf(b))[0];
}

/** Several profiles for one endpoint and key are one provider here: fold `c` into `prev`. */
function fold(prev: Candidate, c: Candidate): void {
  const byId = new Map(prev.models.map((m) => [m.id, m]));
  for (const m of c.models) {
    const have = byId.get(m.id) as unknown as Record<string, unknown> | undefined;
    if (!have) prev.models.push(m);
    // The same model listed twice: the first listing stands, the second only fills what it left out.
    else for (const [k, v] of Object.entries(m)) if (have[k] === undefined) have[k] = v;
  }
  for (const [id, s] of Object.entries(c.stated)) prev.stated[id] = { ...s, ...(prev.stated[id] ?? {}) };
  prev.names.push(...c.names);
  for (const app of c.app.split('+')) if (!prev.app.split('+').includes(app)) prev.app += `+${app}`;
  prev.env = { ...(c.env ?? {}), ...(prev.env ?? {}) };
  // The profile in use decides which model the entry starts with.
  if (c.current && !prev.current) {
    prev.current = true;
    prev.defaultModel = c.defaultModel ?? prev.defaultModel;
  }
  prev.defaultModel ??= c.defaultModel;
}

/** After folding: the name, and what profiles state outright laid over the model lists. */
function finish(c: Candidate): void {
  c.name = pickName(c.names);
  for (const m of c.models) {
    const s = c.stated[m.id];
    if (!s) continue;
    if (s.contextWindow) m.contextWindow = s.contextWindow;
    if (s.defaultEffort) {
      m.defaultEffort = s.defaultEffort;
      // A level the profile uses is a level the endpoint takes, whatever the list beside it says.
      if (m.efforts && !m.efforts.includes(s.defaultEffort)) m.efforts = withEffort(m.efforts, s.defaultEffort);
    }
  }
  if (c.defaultModel && !c.models.some((m) => m.id === c.defaultModel)) c.defaultModel = c.models[0]?.id;
}

function collect(): { candidates: Candidate[]; error?: string; found: boolean } {
  const out = new Map<string, Candidate>();
  const put = (c: Candidate | undefined) => {
    if (!c) return;
    const prev = out.get(c.key);
    if (prev) fold(prev, c);
    else out.set(c.key, c);
  };

  const dbFile = ccSwitchDbPath();
  const found = fs.existsSync(dbFile);
  let error: string | undefined;
  if (found) {
    try {
      const rows = readRows(dbFile);
      for (const row of rows) {
        if (row.category === 'official') continue;
        let cfg: any;
        let meta: any = {};
        try {
          cfg = JSON.parse(row.settings_config);
          meta = JSON.parse(row.meta || '{}');
        } catch {
          continue;
        }
        switch (row.app_type) {
          case 'claude':
          case 'claude-desktop':
            put(fromClaude(row, cfg, meta));
            break;
          case 'codex':
            put(fromCodex(row, cfg, meta));
            break;
          case 'gemini':
            put(fromGemini(row, cfg));
            break;
          case 'kimi':
            put(fromKimi(row, cfg));
            break;
          case 'dsh':
            put(fromDsh(row, cfg));
            break;
          case 'opencode':
            put(fromOpencode(row, cfg));
            break;
          default:
            break;
        }
      }
    } catch (e) {
      error = errMessage(e);
    }
  }
  for (const c of fromEnvironment()) put(c);

  // A keyless profile is redundant when the same endpoint is also present with a key — with
  // one key: between two keys there is no telling which one its models belong to.
  const all = [...out.values()];
  const merged: Candidate[] = [];
  for (const c of all) {
    const keyed = c.hasKey ? [] : all.filter((x) => x.hasKey && x.type === c.type && normBase(x.baseUrl) === normBase(c.baseUrl));
    if (keyed.length === 1) {
      const target = keyed[0];
      const ids = new Set(target.models.map((m) => m.id));
      for (const m of c.models) if (!ids.has(m.id)) target.models.push(m);
      continue;
    }
    merged.push(c);
  }
  for (const c of merged) finish(c);
  return { candidates: merged, error, found };
}

function readRows(dbFile: string): Row[] {
  // `node:sqlite` ships with Node 22.5+; loaded lazily so older runtimes still start.
  const require_ = process.getBuiltinModule?.('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (!require_) throw new Error('This Node.js version has no built-in SQLite; upgrade to Node 22.5 or newer to import from CC Switch.');
  const db = new require_.DatabaseSync(dbFile, { readOnly: true });
  try {
    // Every column: which profile is in use (`is_current`) is not in databases of older versions.
    return db.prepare('select * from providers order by app_type, sort_index').all() as unknown as Row[];
  } finally {
    db.close();
  }
}

const sameEndpoint = (p: Provider, c: Candidate) => normBase(p.baseUrl ?? '') === normBase(c.baseUrl) && (p.apiKey ?? '') === (c.apiKey ?? '');

/** What is compared to tell whether an imported entry still says what CC Switch says. */
function gist(name: string, type: string, defaultModel: string | undefined, models: ModelInfo[]): string {
  return JSON.stringify([name, type, defaultModel, models.map((m) => [m.id, m.name, m.contextWindow, m.maxOutput, m.vision, m.efforts, m.defaultEffort])]);
}

/**
 * Which provider each candidate already is, if any. Besides the plain case (same protocol,
 * endpoint and key), an entry brought in from CC Switch earlier under another protocol than
 * CC Switch names for it now is that candidate too, unless another candidate fits it exactly.
 */
function markExisting(cands: Candidate[], registry: ProviderRegistry): Map<string, Provider> {
  const existing = registry.list().filter((p) => !p.officialAccount);
  const matched = new Map<string, Provider>();
  const taken = new Set<string>();
  for (const c of cands) {
    const p = existing.find((x) => x.type === c.type && sameEndpoint(x, c));
    if (!p) continue;
    matched.set(c.key, p);
    taken.add(p.id);
  }
  for (const c of cands) {
    if (matched.has(c.key)) continue;
    const p = existing.find((x) => x.source === 'cc-switch' && !taken.has(x.id) && x.type !== c.type && sameEndpoint(x, c));
    if (!p) continue;
    matched.set(c.key, p);
    taken.add(p.id);
  }
  for (const c of cands) {
    const p = matched.get(c.key);
    c.exists = !!p;
    // Compare what an import would actually write, not the catalogue without local overrides.
    if (p?.source === 'cc-switch') {
      const next = mergeDiscoveredModels(c.models, p.models);
      c.differs = gist(p.name, p.type, p.defaultModel, p.models) !== gist(c.name, c.type, c.defaultModel, next) || undefined;
    }
  }
  return matched;
}

/** List what could be imported. Secrets never leave the server. */
export function previewImport(registry: ProviderRegistry): { found: boolean; error?: string; candidates: ImportCandidate[] } {
  const { candidates, error, found } = collect();
  markExisting(candidates, registry);
  return {
    found,
    error,
    // Profile environments can carry credentials too (`AWS_SECRET_ACCESS_KEY`, `ANTHROPIC_CUSTOM_HEADERS`…).
    candidates: candidates.map(({ apiKey: _apiKey, names: _names, stated: _stated, env, ...rest }) => (env ? { ...rest, env: maskRecord(env, isSecretEnv) } : rest)),
  };
}

/**
 * Bring the selected candidates in. One that is not here yet becomes a new provider; one that
 * was brought in from CC Switch earlier and differs from it now is brought up to date in place
 * (its name, protocol, models and starting model — conversations keep pointing at it).
 * Providers made by hand are never touched.
 */
export function applyImport(registry: ProviderRegistry, keys: string[]): Provider[] {
  const { candidates } = collect();
  const matched = markExisting(candidates, registry);
  const done: Provider[] = [];
  for (const c of candidates) {
    if (!keys.includes(c.key)) continue;
    const have = matched.get(c.key);
    if (!have) {
      done.push(
        registry.create({
          name: c.name,
          type: c.type,
          baseUrl: c.baseUrl,
          apiKey: c.apiKey,
          models: c.models,
          defaultModel: c.defaultModel,
          env: c.env && Object.keys(c.env).length ? c.env : undefined,
          source: c.app === 'env' ? 'user' : 'cc-switch',
          sourceRef: c.app,
        }),
      );
    } else if (c.differs) {
      done.push(registry.update(have.id, { name: c.name, type: c.type, models: c.models, defaultModel: c.defaultModel, sourceRef: c.app }, { imported: true }));
    }
  }
  return done;
}

/**
 * The model of the profile in use in CC Switch, as a provider here — what a first conversation
 * would be expected to start with after an import.
 */
export function currentInCcSwitch(registry: ProviderRegistry): ModelRef | undefined {
  const { candidates } = collect();
  const matched = markExisting(candidates, registry);
  for (const c of candidates) {
    const p = c.current ? matched.get(c.key) : undefined;
    const modelId = p ? (p.defaultModel ?? p.models.find((m) => !m.hidden)?.id) : undefined;
    if (p && p.enabled && modelId) return { providerId: p.id, modelId };
  }
  return undefined;
}
