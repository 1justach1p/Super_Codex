import type { ID, ModelInfo, ModelRef, OfficialAccountVendor, Provider, ProviderType } from '../../shared/types.ts';
import { dataDir } from '../paths.ts';
import type { Store } from '../store.ts';
import { HttpError, debounce, newId, now, readJsonSync, writeFileAtomic } from '../util.ts';
import { ACCOUNT_PROVIDERS } from './accounts/catalog.ts';
import { accountCredentials } from './accounts/credentials.ts';
import type { AccountCredentials } from './accounts/credentials.ts';
import { addEndpoint, applyTemplateValues, cleanOptionalUrl, isSecretEnv, isSecretHeader, maskRecord, mergeEnv, mergeHeaders, removeEndpoint, resolveTemplateValues, sanitizeEndpoints, stampEndpoint } from './fields.ts';
import { enrichModel, isChatModel } from './models.ts';
import { PRESETS } from './presets.ts';
import { listProviderModels } from './tools/modelFetch.ts';

export type ModelLister = (provider: Provider) => Promise<ModelInfo[]>;

export interface ResolvedModel {
  provider: Provider;
  model: ModelInfo;
}

const NATIVE_TYPES: ProviderType[] = ['openai-responses', 'openai-chat', 'anthropic', 'gemini'];

export function isNativeType(t: ProviderType): boolean {
  return NATIVE_TYPES.includes(t);
}

/** Agents the ACP engine knows by name; any other ACP provider is a hand-configured one. */
const NAMED_ACP_AGENTS = ['gemini', 'kimi', 'opencode', 'qwen'];

/**
 * The outside client a provider's conversations would run through, if any — the id that has
 * to be in `Settings.externalRuntimes` for that to happen.
 */
export function externalRuntimeOf(p: Provider): string | undefined {
  if (p.type === 'codex') return 'codex';
  if (p.type === 'claude-code') return 'claude-code';
  if (p.type === 'acp') return p.acp?.agent && NAMED_ACP_AGENTS.includes(p.acp.agent) ? p.acp.agent : 'acp';
  if (p.runner === 'cli') {
    if (p.type === 'openai-responses') return 'codex';
    if (p.type === 'anthropic') return 'claude-code';
  }
  return undefined;
}

/**
 * Which engine executes turns for a provider. With `allowed` (the outside clients that are
 * switched on), an endpoint the built-in engine can speak to is never sent through a client
 * that is off: `runner: 'cli'` only applies while its client is on.
 */
export function engineOf(p: Provider, allowed?: ReadonlySet<string>): 'native' | 'codex' | 'claude-code' | 'acp' {
  if (p.type === 'codex') return 'codex';
  if (p.type === 'claude-code') return 'claude-code';
  if (p.type === 'acp') return 'acp';
  if (p.runner === 'cli') {
    const ext = externalRuntimeOf(p);
    if (allowed && ext && !allowed.has(ext)) return 'native';
    if (p.type === 'openai-responses') return 'codex';
    if (p.type === 'anthropic') return 'claude-code';
  }
  return 'native';
}

/** Provider configurations (official logins + third-party endpoints), persisted in providers.json. */
export class ProviderRegistry {
  private providers: Provider[] = [];
  private readonly store: Store;
  readonly accounts: AccountCredentials;
  private lister?: ModelLister;
  private save = debounce(() => writeFileAtomic(dataDir('providers.json'), JSON.stringify({ providers: this.providers }, null, 1)), 150);

  constructor(store: Store, accounts: AccountCredentials = accountCredentials) {
    this.store = store;
    this.accounts = accounts;
  }

  setLister(l: ModelLister): void {
    this.lister = l;
  }

  load(): void {
    const data = readJsonSync<{ providers: Provider[] }>(dataDir('providers.json'), { providers: [] });
    this.providers = (data.providers ?? []).map((p) => ({ ...p, models: (p.models ?? []).map(enrichModel) }));
  }

  private changed(): void {
    this.save();
    this.store.bus.emit({ t: 'providers', providers: this.publicList() });
  }

  flush(): Promise<void> {
    return this.save.flush();
  }

  list(): Provider[] {
    return [...this.providers].sort((a, b) => a.order - b.order);
  }

  /** Client-safe view: secrets are replaced by a `hasKey` flag. */
  publicList(): Provider[] {
    return this.list().map((p) => this.view(p));
  }

  /** One provider as clients see it: no secrets, and marked when it cannot run right now. */
  view(p: Provider): Provider {
    return this.dormant(p) ? { ...publicProvider(p), dormant: true } : publicProvider(p);
  }

  /** The outside clients the user switched on. */
  allowedRuntimes(): ReadonlySet<string> {
    return new Set(this.store.settings.externalRuntimes ?? []);
  }

  /** The engine that runs this provider's turns, given which outside clients are on. */
  engineOf(p: Provider): ReturnType<typeof engineOf> {
    return engineOf(p, this.allowedRuntimes());
  }

  /** Managed accounts need an active grant, and outside clients must be switched on. */
  dormant(p: Provider): boolean {
    if (p.officialAccount) return !this.accounts.usable(p);
    if (isNativeType(p.type)) return false;
    const ext = externalRuntimeOf(p);
    return !!ext && !this.allowedRuntimes().has(ext);
  }

  /** Tell clients again (which providers are dormant depends on the settings). */
  announce(): void {
    this.store.bus.emit({ t: 'providers', providers: this.publicList() });
  }

  get(id: ID): Provider | undefined {
    return this.providers.find((p) => p.id === id);
  }

  /**
   * `presetId` starts from a preset; `templateValues` fill its `${KEY}` placeholders (base URL,
   * model ids, headers…), a missing required value being a 400 that names the field.
   */
  create(input: Partial<Provider> & { presetId?: string; templateValues?: Record<string, string> }): Provider {
    const preset = input.presetId ? PRESETS.find((p) => p.id === input.presetId) : undefined;
    const type = input.type ?? preset?.type;
    if (!type) throw new HttpError(400, 'Provider type is required');
    // Everything that may carry a placeholder, from the input or else the preset.
    const draft = {
      baseUrl: input.baseUrl ?? preset?.baseUrl,
      models: input.models ?? preset?.models ?? [],
      defaultModel: input.defaultModel ?? preset?.defaultModel,
      headers: input.headers ?? preset?.headers,
      env: input.env ?? preset?.env,
      modelsUrl: input.modelsUrl ?? preset?.modelsUrl,
      candidates: input.endpoints === undefined ? (preset?.endpointCandidates ?? []) : [],
    };
    const filled = applyTemplateValues(draft, resolveTemplateValues(preset?.templateValues, input.templateValues, draft));
    const baseUrl = filled.baseUrl?.trim() || undefined;
    // A preset's mirrors become the provider's alternative endpoints (for the speed test / switcher).
    const fromPreset = filled.candidates
      .map((u) => u.trim().replace(/\/+$/, ''))
      .filter((u) => u && !u.includes('${') && u !== baseUrl?.replace(/\/+$/, '') && /^https?:\/\//i.test(u))
      .map((url) => ({ url, addedAt: now() }));
    const p: Provider = {
      id: newId('pv'),
      name: (input.name ?? preset?.name ?? 'Provider').trim() || 'Provider',
      type,
      enabled: input.enabled ?? true,
      runner: input.runner ?? (isNativeType(type) ? 'builtin' : undefined),
      baseUrl,
      apiKey: input.apiKey?.trim() || undefined,
      headers: mergeHeaders(filled.headers, undefined),
      proxy: input.proxy ?? 'auto',
      models: withDefault(type, filled.models.map(enrichModel)),
      defaultModel: filled.defaultModel,
      official: input.official ?? preset?.official,
      acp: input.acp ?? preset?.acp,
      env: mergeEnv(filled.env, undefined),
      options: preset?.options || input.options ? { ...(preset?.options ?? {}), ...(input.options ?? {}) } : undefined,
      icon: input.icon ?? preset?.icon,
      color: input.color ?? preset?.iconColor,
      notes: input.notes,
      website: input.website ?? preset?.website,
      source: input.source ?? (preset ? 'preset' : 'user'),
      sourceRef: input.sourceRef ?? preset?.id,
      order: Math.max(-1, ...this.providers.map((x) => x.order)) + 1,
      createdAt: now(),
      endpoints: input.endpoints === undefined ? (fromPreset.length ? fromPreset : undefined) : sanitizeEndpoints(input.endpoints, undefined),
      modelsUrl: cleanOptionalUrl(filled.modelsUrl, 'modelsUrl'),
      keyUrl: cleanOptionalUrl(input.keyUrl ?? preset?.keyUrl, 'keyUrl'),
    };
    for (const k of ['endpoints', 'modelsUrl', 'keyUrl', 'defaultModel', 'options', 'headers', 'env', 'color'] as const) if (p[k] === undefined) delete p[k];
    this.providers.push(p);
    this.changed();
    return p;
  }

  update(id: ID, patch: Partial<Provider>): Provider {
    const p = this.get(id);
    if (!p) throw new HttpError(404, 'Provider not found');
    if (p.officialAccount) {
      const editable = new Set(['name', 'enabled', 'order', 'notes', 'defaultModel']);
      if (Object.keys(patch).some((key) => !editable.has(key))) throw new HttpError(400, 'Official account transport is managed by Super Codex.');
      if (patch.defaultModel && !p.models.some((model) => model.id === patch.defaultModel)) throw new HttpError(400, 'Choose a model from the official account catalog.');
    }
    const allowed: (keyof Provider)[] = ['name', 'enabled', 'runner', 'baseUrl', 'proxy', 'models', 'defaultModel', 'acp', 'options', 'icon', 'color', 'notes', 'website', 'order', 'type', 'sourceRef'];
    // Validate everything before touching the record.
    const headers = 'headers' in patch ? mergeHeaders(patch.headers, p.headers) : p.headers;
    const env = 'env' in patch ? mergeEnv(patch.env, p.env) : p.env;
    const endpoints = 'endpoints' in patch ? sanitizeEndpoints(patch.endpoints, p.endpoints) : p.endpoints;
    const modelsUrl = 'modelsUrl' in patch ? cleanOptionalUrl(patch.modelsUrl, 'modelsUrl') : p.modelsUrl;
    const keyUrl = 'keyUrl' in patch ? cleanOptionalUrl(patch.keyUrl, 'keyUrl') : p.keyUrl;
    const storedProxy = p.proxy;
    for (const k of allowed) {
      if (!(k in patch)) continue;
      (p as unknown as Record<string, unknown>)[k] = k === 'models' ? (patch.models ?? []).map(enrichModel) : k === 'proxy' ? unmaskProxy(patch.proxy, storedProxy) : patch[k];
    }
    const rec = p as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries({ headers, env, endpoints, modelsUrl, keyUrl })) {
      if (v === undefined) delete rec[k];
      else rec[k] = v;
    }
    if ('baseUrl' in patch) stampEndpoint(p.endpoints, p.baseUrl);
    // An empty string clears the key; `undefined` leaves it untouched.
    if (typeof patch.apiKey === 'string') p.apiKey = patch.apiKey.trim() || undefined;
    this.changed();
    return p;
  }

  /** Add an alternative endpoint (CC Switch "custom endpoint"); a duplicate is a no-op. */
  addEndpoint(id: ID, url: unknown): Provider {
    const p = this.get(id);
    if (!p) throw new HttpError(404, 'Provider not found');
    if (p.officialAccount) throw new HttpError(400, 'Official accounts use a fixed endpoint.');
    p.endpoints = addEndpoint(p.endpoints, url);
    this.changed();
    return p;
  }

  removeEndpoint(id: ID, url: unknown): Provider {
    const p = this.get(id);
    if (!p) throw new HttpError(404, 'Provider not found');
    if (p.officialAccount) throw new HttpError(400, 'Official accounts use a fixed endpoint.');
    const next = removeEndpoint(p.endpoints, url);
    if (next) p.endpoints = next;
    else delete p.endpoints;
    this.changed();
    return p;
  }

  remove(id: ID): void {
    if (this.get(id)?.officialAccount) throw new HttpError(400, 'Disconnect this account in Official access.');
    this.providers = this.providers.filter((p) => p.id !== id);
    this.changed();
  }

  resolve(ref: ModelRef | null | undefined): ResolvedModel | undefined {
    if (!ref) return undefined;
    const provider = this.get(ref.providerId);
    if (!provider || !provider.enabled || this.dormant(provider)) return undefined;
    const model = provider.models.find((m) => m.id === ref.modelId);
    if (!model && provider.officialAccount) return undefined;
    return { provider, model: model ?? enrichModel({ id: ref.modelId }) };
  }

  /** The model a brand-new thread should start with. */
  defaultModel(): ModelRef | null {
    const pref = this.store.settings.defaultModel;
    if (pref && this.resolve(pref)) return pref;
    for (const p of this.list()) {
      if (!p.enabled || this.dormant(p)) continue;
      const usable = p.officialAccount || !isNativeType(p.type) || !!p.apiKey || isLocalUrl(p.baseUrl);
      if (!usable) continue;
      const mid = p.defaultModel ?? p.models.find((x) => !x.hidden)?.id;
      if (mid) return { providerId: p.id, modelId: mid };
    }
    return null;
  }

  /** Query the provider's model-listing endpoint and merge the result with user-added models. */
  async refreshModels(id: ID): Promise<Provider> {
    const p = this.get(id);
    if (!p) throw new HttpError(404, 'Provider not found');
    if (!this.lister) throw new HttpError(500, 'Model listing is not available');
    // `modelsUrl` and CC Switch's fallback URLs on top of the protocol adapter's own lister.
    const listed = (await listProviderModels(p, this.store.settings, this.lister)).filter((m) => isChatModel(m.id));
    const prev = new Map(p.models.map((m) => [m.id, m]));
    const merged: ModelInfo[] = [];
    const seen = new Set<string>();
    for (const m of listed) {
      const old = prev.get(m.id);
      // Keep user edits (name, efforts, hidden…) on top of freshly discovered facts.
      merged.push(enrichModel({ ...m, ...(old ? pickUserFields(old) : {}) }));
      seen.add(m.id);
    }
    for (const m of p.models) if (!seen.has(m.id) && m.custom) merged.push(m);
    // An empty list from a configurable gateway keeps the existing models. Managed
    // accounts use the official catalog even when it has no accessible models.
    if (listed.length || p.officialAccount) {
      p.models = merged;
      if (p.officialAccount && !merged.some((m) => m.id === p.defaultModel)) delete p.defaultModel;
    }
    p.modelsFetchedAt = now();
    this.changed();
    return p;
  }

  /** Register a browser authorization only after the callback and model discovery succeed. */
  upsertOfficialAccount(id: ID, vendor: OfficialAccountVendor, label: string, models?: ModelInfo[]): Provider {
    const existing = this.get(id);
    if (existing && existing.officialAccount !== vendor) throw new HttpError(409, 'This provider ID already belongs to a different connection.');
    const descriptor = ACCOUNT_PROVIDERS[vendor];
    const provider: Provider = existing ?? {
      ...descriptor,
      id,
      name: label,
      enabled: true,
      runner: 'builtin',
      proxy: 'auto',
      officialAccount: vendor,
      source: 'builtin',
      models: [],
      order: this.providers.reduce((last, p) => Math.max(last, p.order), -1) + 1,
      createdAt: now(),
    };
    if (models) {
      const oldModels = new Map(provider.models.map((m) => [m.id, m]));
      provider.models = models.map((m) => enrichModel({ ...m, ...(oldModels.get(m.id)?.hidden ? { hidden: true } : {}) }));
      provider.modelsFetchedAt = now();
      if (!provider.models.some((m) => m.id === provider.defaultModel)) delete provider.defaultModel;
      provider.enabled = true;
    }
    if (!existing) this.providers.push(provider);
    this.changed();
    return provider;
  }

  /** Create the official-CLI entries once, when the matching runtime is available. */
  ensureBuiltin(type: 'codex' | 'claude-code', models: ModelInfo[]): Provider {
    let p = this.providers.find((x) => x.type === type && x.official);
    if (!p) {
      const preset = PRESETS.find((x) => x.id === type)!;
      p = this.create({ presetId: preset.id, source: 'builtin', models });
    } else if (models.length) {
      const prev = new Map(p.models.map((m) => [m.id, m]));
      p.models = models.map((m) => enrichModel({ ...m, ...(prev.get(m.id) ? pickUserFields(prev.get(m.id)!) : {}) }));
      this.changed();
    }
    return p;
  }

  setModels(id: ID, models: ModelInfo[]): void {
    const p = this.get(id);
    if (!p) return;
    p.models = models.map(enrichModel);
    p.modelsFetchedAt = now();
    this.changed();
  }
}

/**
 * CLI runtimes choose their own model until they report a list, so they always expose a
 * `default` entry the user can pick.
 */
export const CLI_DEFAULT_MODEL = 'default';

function withDefault(type: ProviderType, models: ModelInfo[]): ModelInfo[] {
  if (isNativeType(type) || models.length) return models;
  return [{ id: CLI_DEFAULT_MODEL, name: 'Default', efforts: [], family: 'other', profile: 'generic' }];
}

function pickUserFields(m: ModelInfo): Partial<ModelInfo> {
  const out: Partial<ModelInfo> = {};
  if (m.hidden) out.hidden = true;
  if (m.custom) out.custom = true;
  return out;
}

/** Client-safe copy: no key (only `hasKey`), and credential-like header / env values masked. */
export function publicProvider(p: Provider): Provider {
  const { apiKey, ...rest } = p;
  return { ...rest, hasKey: !!apiKey, proxy: maskProxy(p.proxy), env: maskRecord(p.env, isSecretEnv), headers: maskRecord(p.headers, isSecretHeader) };
}

const PROXY_MASK = '••••••';

/** A proxy URL may carry a password: clients get it masked. */
export function maskProxy(proxy: Provider['proxy']): Provider['proxy'] {
  if (!proxy || proxy === 'auto' || proxy === 'direct') return proxy;
  try {
    const u = new URL(proxy);
    if (!u.password) return proxy;
    // Rebuilt by hand: assigning the mask to `u.password` would percent-encode it.
    return `${u.protocol}//${u.username}:${PROXY_MASK}@${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}`;
  } catch {
    return proxy;
  }
}

/** A masked password coming back from a client means "keep the stored one". */
export function unmaskProxy(next: Provider['proxy'], stored: Provider['proxy']): Provider['proxy'] {
  if (!next || !next.includes(PROXY_MASK) || !stored) return next;
  try {
    const password = new URL(stored).password;
    return password ? next.replace(PROXY_MASK, password) : next;
  } catch {
    return next;
  }
}

export function isLocalUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}
