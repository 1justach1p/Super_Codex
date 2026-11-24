// models.dev metadata (https://models.dev/api.json), ported from CC Switch `src/lib/modelsDev.ts`
// and the vendor / provider lookup of `src/lib/modelMetadata.ts`. The document is fetched
// through the configured proxy and cached in `modelsdev.json` for 24 hours.

import fs from 'node:fs';
import type { Settings } from '../../shared/types.ts';
import { dispatcherFor, httpRequest } from '../net.ts';
import { dataDir } from '../paths.ts';
import { HttpError, errMessage, writeFileAtomic } from '../util.ts';
import { normalizeModelId } from './ccswitch/modelTable.ts';

export const modelsDevSource = { url: 'https://models.dev/api.json', ttlMs: 24 * 60 * 60 * 1000, maxBytes: 48 * 1024 * 1024 };

interface MdModel {
  id?: string;
  name?: string;
  cost?: { input?: number; output?: number; cache_read?: number; cache_write?: number };
  modalities?: { input?: string[]; output?: string[] };
  limit?: { context?: number; input?: number; output?: number };
  reasoning?: boolean;
  reasoning_options?: { type?: string; values?: string[] }[];
  canonical_model_id?: string;
}
interface MdProvider {
  id?: string;
  api?: string;
  models?: Record<string, MdModel>;
}
type MdData = Record<string, MdProvider>;

export interface ModelMetadata {
  contextWindow?: number;
  maxOutput?: number;
  reasoning?: boolean;
  efforts?: string[];
  vision?: boolean;
  price?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
}

interface Index {
  byId: Map<string, Map<string, MdModel>>;
  byNormalized: Map<string, { providerId: string; model: MdModel }[]>;
  vendors: Set<string>;
  byEndpoint: Map<string, Map<string, MdModel>>;
}

let memory: { fetchedAt: number; data: MdData; index?: Index } | undefined;
let inflight: Promise<MdData> | undefined;
/** The last failed download: lookups do not wait for another one before `RETRY_AFTER_MS`. */
let failure: { at: number; message: string } | undefined;
const RETRY_AFTER_MS = 5 * 60_000;

const file = () => dataDir('modelsdev.json');

/** `host/path` without trailing version or request segments, like CC Switch's `endpointKey`. */
export function endpointKey(url: string): string | undefined {
  try {
    const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(url.trim()) ? url.trim() : `https://${url.trim()}`);
    const segs = u.pathname.split('/').filter(Boolean).map((s) => s.toLowerCase());
    for (;;) {
      const last = segs[segs.length - 1];
      if (last === 'completions' && segs[segs.length - 2] === 'chat') segs.length -= 2;
      else if (last === 'responses' || last === 'messages' || /^v\d+(?:(?:alpha|beta)\d*)?$/.test(last ?? '')) segs.length -= 1;
      else break;
    }
    return [u.hostname.toLowerCase(), ...segs].join('/');
  } catch {
    return undefined;
  }
}

function buildIndex(data: MdData): Index {
  const byId = new Map<string, Map<string, MdModel>>();
  const byNormalized = new Map<string, { providerId: string; model: MdModel }[]>();
  const byEndpoint = new Map<string, Map<string, MdModel>>();
  const vendors = new Set<string>();
  for (const [pid, p] of Object.entries(data)) {
    if (!p || typeof p !== 'object') continue;
    const models = new Map<string, MdModel>();
    for (const [mid, m] of Object.entries(p.models ?? {})) {
      if (!m || typeof m !== 'object') continue;
      models.set(mid, m);
      const n = normalizeModelId(mid);
      if (n) (byNormalized.get(n) ?? byNormalized.set(n, []).get(n)!).push({ providerId: pid, model: m });
      if (typeof m.canonical_model_id === 'string' && m.canonical_model_id.includes('/')) vendors.add(m.canonical_model_id.slice(0, m.canonical_model_id.indexOf('/')));
    }
    byId.set(pid, models);
    const key = typeof p.api === 'string' ? endpointKey(p.api) : undefined;
    if (key) byEndpoint.set(key, models);
  }
  return { byId, byNormalized, vendors, byEndpoint };
}

function readCache(): { fetchedAt: number; data: MdData } | undefined {
  try {
    const raw = JSON.parse(fs.readFileSync(file(), 'utf8'));
    if (raw && typeof raw.fetchedAt === 'number' && raw.data && typeof raw.data === 'object') return raw;
  } catch {
    /* no cache */
  }
  return undefined;
}

async function download(settings: Settings): Promise<MdData> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 30_000);
  try {
    const res = await httpRequest({ url: modelsDevSource.url, headers: { accept: 'application/json' }, dispatcher: dispatcherFor(settings), signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') ?? 0);
    if (len > modelsDevSource.maxBytes) throw new Error('response too large');
    const text = await res.text();
    if (text.length > modelsDevSource.maxBytes) throw new Error('response too large');
    const data = JSON.parse(text);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('unexpected document');
    return data as MdData;
  } finally {
    clearTimeout(timer);
  }
}

/** The models.dev document: memory, then the disk cache, then the network (stale data beats an error). */
export async function modelsDevData(settings: Settings): Promise<{ data: MdData; index: Index }> {
  const fresh = (t: number) => Date.now() - t < modelsDevSource.ttlMs;
  if (!memory) memory = readCache();
  // Right after a failed download (blocked or offline), answer at once instead of waiting for
  // the next attempt to time out: with the stale copy if there is one, else with that error.
  const backingOff = !!failure && Date.now() - failure.at < RETRY_AFTER_MS;
  if (!memory && backingOff) throw new HttpError(502, `Cannot load model metadata from models.dev (${failure!.message})`);
  if (!memory || (!fresh(memory.fetchedAt) && !backingOff)) {
    try {
      inflight ??= download(settings).finally(() => (inflight = undefined));
      const data = await inflight;
      memory = { fetchedAt: Date.now(), data };
      failure = undefined;
      await writeFileAtomic(file(), JSON.stringify({ fetchedAt: memory.fetchedAt, data })).catch(() => {});
    } catch (e) {
      failure = { at: Date.now(), message: errMessage(e) };
      if (!memory) throw new HttpError(502, `Cannot load model metadata from models.dev (${failure.message})`);
    }
  }
  memory.index ??= buildIndex(memory.data);
  return { data: memory.data, index: memory.index };
}

/** Forget the in-memory copy (tests). */
export function resetModelsDevCache(): void {
  memory = undefined;
  failure = undefined;
}

function toMetadata(m: MdModel, withPrice: boolean): ModelMetadata {
  const out: ModelMetadata = {};
  const pos = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : undefined);
  const ctx = pos(m.limit?.context);
  const outTok = pos(m.limit?.output);
  if (ctx) out.contextWindow = ctx;
  if (outTok) out.maxOutput = outTok;
  if (typeof m.reasoning === 'boolean') out.reasoning = m.reasoning;
  const efforts = [...new Set((m.reasoning_options ?? []).filter((o) => o?.type === 'effort').flatMap((o) => o.values ?? []).filter((v): v is string => typeof v === 'string').map((v) => v.trim().toLowerCase()).filter(Boolean))];
  if (efforts.length) out.efforts = efforts;
  if (Array.isArray(m.modalities?.input)) out.vision = m.modalities.input.includes('image');
  if (withPrice && typeof m.cost?.input === 'number' && typeof m.cost?.output === 'number') {
    out.price = { input: m.cost.input, output: m.cost.output, ...(typeof m.cost.cache_read === 'number' ? { cacheRead: m.cost.cache_read } : {}), ...(typeof m.cost.cache_write === 'number' ? { cacheWrite: m.cost.cache_write } : {}) };
  }
  return out;
}

function findIn(models: Map<string, MdModel>, id: string): MdModel | undefined {
  const exact = models.get(id);
  if (exact) return exact;
  const lower = id.toLowerCase();
  const norm = normalizeModelId(id);
  let hit: MdModel | undefined;
  for (const [k, v] of models) {
    if (k.toLowerCase() === lower) return v;
    if (!hit && normalizeModelId(k) === norm) hit = v;
  }
  return hit;
}

/** The vendor's own entry (`findByVendor`): what resellers point to, else the vendor's own listing; ambiguous → none. */
function findByVendor(index: Index, id: string): MdModel | undefined {
  const pointed = new Map<string, MdModel>();
  const owned = new Map<string, MdModel>();
  for (const { providerId, model } of index.byNormalized.get(normalizeModelId(id)) ?? []) {
    const canonical = model.canonical_model_id;
    if (typeof canonical === 'string' && canonical.includes('/')) {
      const vendorId = canonical.slice(0, canonical.indexOf('/'));
      const vm = index.byId.get(vendorId)?.get(canonical.slice(vendorId.length + 1));
      if (vm) {
        pointed.set(canonical, vm);
        continue;
      }
      if (vendorId !== providerId) continue;
    }
    if (index.vendors.has(providerId)) owned.set(`${providerId}/${model.id ?? id}`, model);
  }
  const found = pointed.size ? pointed : owned;
  return found.size === 1 ? found.values().next().value : undefined;
}

/**
 * Facts per model id. With `baseUrl`, the models.dev provider serving that endpoint comes first
 * (prices included); the vendor's own entry fills the gaps (no prices: resale is not list price).
 */
export async function lookupModelMetadata(ids: string[], settings: Settings, baseUrl?: string): Promise<Record<string, ModelMetadata>> {
  const { index } = await modelsDevData(settings);
  const out: Record<string, ModelMetadata> = {};
  const endpoint = baseUrl ? endpointKey(baseUrl) : undefined;
  const providerModels = endpoint ? index.byEndpoint.get(endpoint) : undefined;
  for (const id of ids) {
    const meta: ModelMetadata = {};
    const p = providerModels ? findIn(providerModels, id) : undefined;
    if (p) Object.assign(meta, toMetadata(p, true));
    const v = findByVendor(index, id);
    if (v) for (const [k, val] of Object.entries(toMetadata(v, false))) if ((meta as Record<string, unknown>)[k] === undefined) (meta as Record<string, unknown>)[k] = val;
    if (Object.keys(meta).length) out[id] = meta;
  }
  return out;
}
