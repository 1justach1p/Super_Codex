// Typed client for the provider tooling endpoints (`/api/provider-tools/*`): endpoint speed
// test, model listing for an unsaved draft, connectivity check, CC Switch deep links,
// alternative endpoints, User-Agent presets, preset vendor groups and model metadata.
//
// Related existing endpoints:
//   GET  /api/providers/presets  → ProviderPreset[] (now includes the converted CC Switch catalogue;
//                                  see `vendor` / `protocolLabel` / `plan` / `region` / `templateValues`)
//   POST /api/providers          → body `CreateProviderInput` (accepts `presetId` + `templateValues`)
//   PATCH /api/providers/:id     → `Partial<Provider>`; header values shown as `••••••` may be sent back
//                                  unchanged (they are kept as stored); `endpoints` is persisted.

import type { ID, ModelInfo, Provider, ProviderPreset, ProviderType } from '../../shared/types.ts';
import { http } from './api.ts';

/** Shown instead of secret header / env values; sending it back means "unchanged". */
export const MASKED_VALUE = '••••••';

// ───────────── shared shapes ─────────────

/** Connection settings of a provider that is being edited and is not saved yet. */
export interface ProviderDraft {
  type: ProviderType;
  baseUrl: string;
  /**
   * Omit to use the stored key of `providerId` (when given). A stored key is only sent to that
   * provider's own addresses (base URL, endpoints, models URL); another host is a 400 with code `KEY_HOST`.
   */
  apiKey?: string;
  headers?: Record<string, string>;
  /** Same keys as `Provider.options` (`fullUrl`, `userAgent`, `anthropicAuth`…). */
  options?: Record<string, string>;
  /** `auto` (global setting), `direct`, or a proxy URL. Defaults to the stored provider's, then `auto`. */
  proxy?: string;
}

export type CreateProviderInput = Partial<Omit<Provider, 'id' | 'hasKey' | 'createdAt' | 'order'>> & {
  /** Start from a preset of `GET /api/providers/presets`. */
  presetId?: string;
  /**
   * Values for the preset's `templateValues` placeholders (`${KEY}`); keys without a value fall
   * back to the preset's `defaultValue`. A missing required value is a 400 naming the field.
   */
  templateValues?: Record<string, string>;
  /**
   * Copying a provider: the server takes the key, the secret header / env values and the proxy
   * password from this one (the client only ever saw them masked).
   */
  copySecretsFrom?: ID;
};

// ───────────── speed test ─────────────

export interface SpeedTestRequest {
  /** http(s) URLs; tested in parallel, each with one warm-up request then one timed GET. */
  urls: string[];
  /** Per-request timeout, clamped to 2–30 s (default 8). */
  timeoutSecs?: number;
  /** Route the requests through this provider's proxy setting. */
  providerId?: string;
  /** Explicit proxy for an unsaved draft (`auto` / `direct` / URL); wins over `providerId`. */
  proxy?: string;
}

export interface SpeedTestResult {
  url: string;
  /** Round trip of the timed request; null when it failed. Any HTTP status counts as reachable. */
  latencyMs: number | null;
  status?: number;
  error?: string;
}

// ───────────── model listing ─────────────

export interface ListModelsRequest extends ProviderDraft {
  providerId?: string;
  /** Complete model-listing URL; otherwise `/v1/models`, `/models` and compat-path-stripped variants are tried. */
  modelsUrl?: string;
}

// ───────────── connectivity check ─────────────

export interface CheckRequest {
  /** Check a saved provider (its stored key is used)… */
  providerId?: string;
  /** …or an unsaved draft. With both, the draft's fields override the stored provider's. */
  draft?: ProviderDraft;
  /** Model to test; defaults to the provider's default / first model. */
  model?: string;
}

export interface CheckResult {
  /** `degraded` = answered, but the first token took longer than 6 s. */
  status: 'operational' | 'degraded' | 'failed';
  /** Total time of the (last) attempt. */
  latencyMs: number;
  /** Time to the first streamed token. */
  firstTokenMs?: number;
  model: string;
  httpStatus?: number;
  /** Human-readable outcome or error. */
  message?: string;
  /** Number of retries that were needed (only timeouts are retried, once). */
  retries?: number;
}

// ───────────── deep links ─────────────

export interface DeepLinkPreview {
  name: string;
  /** CC Switch app the link was written for (`claude`, `codex`, `gemini`, `opencode`…). */
  app: string;
  type: ProviderType;
  baseUrl: string;
  /** Extra endpoints (comma-separated `endpoint` values), saved as `Provider.endpoints`. */
  endpoints?: string[];
  model?: string;
  models?: string[];
  hasKey: boolean;
  /** Masked key: at most the first 4 and last 4 characters. */
  keyPreview?: string;
  notes?: string;
  website?: string;
  icon?: string;
  /** Environment variables the import writes (only model aliases and limits are taken from links). */
  env?: Record<string, string>;
  /** Extra request headers it will send; credential-like values masked like the key. */
  headers?: Record<string, string>;
  /** Things that were ignored or need attention (e.g. a remote `configUrl` that is never fetched). */
  warnings: string[];
}

// ───────────── endpoints, user agents, presets, metadata ─────────────

export interface EndpointRequest {
  providerId: string;
  url: string;
}

export interface UserAgentPreset {
  label: string;
  value: string;
  description?: string;
}

/** One row of a vendor-grouped preset picker. */
export interface PresetGroup {
  vendor: string;
  name: string;
  icon?: string;
  iconColor?: string;
  category: ProviderPreset['category'];
  /** Ids of the editions in display order (protocol, then plan, then region). */
  presetIds: string[];
  aliases?: string[];
  website?: string;
}

export interface ModelMetadata {
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
  efforts?: string[];
  vision?: boolean;
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

// ───────────── client ─────────────

const BASE = '/api/provider-tools';

export const providerTools = {
  speedTest: (req: SpeedTestRequest) => http.post<SpeedTestResult[]>(`${BASE}/speedtest`, req),
  /** Enriched model list for a draft (or a saved provider's settings with overrides). */
  listModels: (req: ListModelsRequest) => http.post<ModelInfo[]>(`${BASE}/models`, req),
  check: (req: CheckRequest) => http.post<CheckResult>(`${BASE}/check`, req),
  parseDeepLink: (url: string) => http.post<DeepLinkPreview>(`${BASE}/deeplink/parse`, { url }),
  /** Creates the provider (public form, no key) from a `ccswitch://v1/import?resource=provider&…` link. */
  importDeepLink: (url: string) => http.post<Provider>(`${BASE}/deeplink/import`, { url }),
  addEndpoint: (req: EndpointRequest) => http.post<Provider>(`${BASE}/endpoints/add`, req),
  removeEndpoint: (req: EndpointRequest) => http.post<Provider>(`${BASE}/endpoints/remove`, req),
  userAgents: () => http.get<UserAgentPreset[]>(`${BASE}/user-agents`),
  presetGroups: () => http.get<PresetGroup[]>(`${BASE}/preset-groups`),
  /**
   * models.dev facts by model id (cached on the server for 24 h); unknown ids are omitted. With
   * `baseUrl`, the models.dev provider serving that endpoint is consulted first (prices included).
   */
  modelMetadata: (ids: string[], baseUrl?: string) => http.get<Record<string, ModelMetadata>>(`${BASE}/model-metadata${http.q({ ids: ids.join(','), baseUrl })}`),
  /** Convenience wrapper around the existing `POST /api/providers`. */
  createProvider: (input: CreateProviderInput) => http.post<Provider>('/api/providers', input),
};
