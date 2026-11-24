// Model listing, ported from CC Switch `src-tauri/src/services/model_fetch.rs` and
// `src/lib/api/model-fetch.ts`, folded into the protocol adapters' own listers:
//
//  1. an explicit `modelsUrl` is the only candidate;
//  2. otherwise the adapter's lister runs first (it knows each protocol's richest format);
//  3. when that finds no route (404/405), CC Switch's candidates are tried: `{base}/v1/models`
//     (or `{base}/models` when the base already ends in a version segment such as `/v4`), then
//     the same after stripping a known compatibility sub-path (`/anthropic`, `/api/coding`,
//     `/claudecode`…, longest first), plus `/compatible-mode/v1/models` for `/apps/anthropic`.
//
// Responses are read in the OpenAI / Anthropic shape (`data[].id`) or the Codex catalogue shape
// (`models[].slug`); error bodies are truncated and scrubbed of the key.

import type { ModelInfo, Provider, Settings } from '../../../shared/types.ts';
import { USER_AGENT, endpointCandidates, isFullUrl, modelsUrlFromFullUrl } from '../../engines/native/protocols/common.ts';
import { listModels as adapterListModels } from '../../engines/native/protocols/index.ts';
import { ProviderError, dispatcherFor, httpRequest } from '../../net.ts';

const FETCH_TIMEOUT_MS = 15_000;
const ERROR_BODY_MAX_CHARS = 512;

/** Known "Anthropic-compatible sub-path" suffixes, longest first so `/api/anthropic` wins over `/anthropic`. */
export const KNOWN_COMPAT_SUFFIXES = ['/api/claudecode', '/api/anthropic', '/apps/anthropic', '/api/coding', '/claudecode', '/anthropic', '/step_plan', '/coding', '/claude'];

/** Matrix Origin Genesis mixes embedding / rerank models into `/v1/models`; ask for chat models only. */
const GENESIS_ORIGIN = 'https://token.moi.matrixorigin.cn';

function endsWithVersionSegment(url: string): boolean {
  const last = url.split('/').pop() ?? '';
  return /^v\d+$/.test(last);
}

function stripCompatSuffix(base: string): string | undefined {
  for (const s of KNOWN_COMPAT_SUFFIXES) if (base.endsWith(s)) return base.slice(0, -s.length);
  return undefined;
}

/** CC Switch `build_models_url_candidates`, deduplicated and in order. */
export function buildModelsUrlCandidates(baseUrl: string, opts: { fullUrl?: boolean; modelsUrl?: string } = {}): string[] {
  const override = opts.modelsUrl?.trim();
  if (override) return [override];
  const trimmed = baseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) throw new ProviderError('INVALID_REQUEST', 'Base URL is empty');
  if (opts.fullUrl) return [modelsUrlFromFullUrl(trimmed)];
  if (!opts.modelsUrl) {
    try {
      const u = new URL(trimmed);
      if (u.origin === GENESIS_ORIGIN && (u.pathname === '/' || /^\/v1\/?$/.test(u.pathname))) return [`${GENESIS_ORIGIN}/v1/models?type=chat`];
    } catch {
      /* validated by the caller */
    }
  }
  const out: string[] = [];
  if (endsWithVersionSegment(trimmed)) {
    out.push(`${trimmed}/models`);
    if (!trimmed.endsWith('/v1')) out.push(`${trimmed}/v1/models`);
  } else out.push(`${trimmed}/v1/models`);
  const stripped = stripCompatSuffix(trimmed)?.replace(/\/+$/, '');
  if (stripped && stripped.includes('://')) {
    out.push(`${stripped}/v1/models`, `${stripped}/models`);
    if (trimmed.endsWith('/apps/anthropic')) out.push(`${stripped}/compatible-mode/v1/models`);
  }
  return [...new Set(out)];
}

function redact(body: string, secrets: string[]): string {
  let s = body;
  for (const x of secrets) if (x && x.length >= 4) s = s.split(x).join('[REDACTED]');
  return s.length > ERROR_BODY_MAX_CHARS ? s.slice(0, ERROR_BODY_MAX_CHARS) + '…' : s;
}

/** Authentication headers for a listing request, per protocol (CC Switch `build_model_fetch_headers`). */
function authHeaders(p: Provider): Record<string, string> {
  const key = p.apiKey ?? '';
  const h: Record<string, string> = {};
  if (!key) return h;
  if (p.type === 'gemini') h['x-goog-api-key'] = key;
  else if (p.type === 'anthropic') {
    const mode = p.options?.anthropicAuth ?? 'both';
    if (mode !== 'x-api-key') h.authorization = `Bearer ${key}`;
    if (mode !== 'bearer') h['x-api-key'] = key;
    h['anthropic-version'] = p.options?.anthropicVersion || '2023-06-01';
  } else h.authorization = `Bearer ${key}`;
  return h;
}

function parseList(data: any): ModelInfo[] {
  const rows: any[] = Array.isArray(data?.data) ? data.data : Array.isArray(data?.models) ? data.models : Array.isArray(data) ? data : [];
  const out: ModelInfo[] = [];
  for (const m of rows) {
    if (typeof m === 'string') {
      out.push({ id: m });
      continue;
    }
    const id = [m?.id, m?.slug, typeof m?.name === 'string' ? m.name.replace(/^models\//, '') : undefined, m?.model].find((x) => typeof x === 'string' && x.trim());
    if (!id) continue;
    const name = m.display_name ?? m.displayName ?? (typeof m.name === 'string' && m.name !== id && !m.name.startsWith('models/') ? m.name : undefined);
    out.push({
      id,
      ...(typeof name === 'string' && name !== id ? { name } : {}),
      ...(numberOf(m.context_length ?? m.context_window ?? m.max_input_tokens ?? m.inputTokenLimit ?? m.max_context_size) ? { contextWindow: numberOf(m.context_length ?? m.context_window ?? m.max_input_tokens ?? m.inputTokenLimit ?? m.max_context_size) } : {}),
      ...(numberOf(m.max_output_tokens ?? m.max_tokens ?? m.outputTokenLimit ?? m.top_provider?.max_completion_tokens) ? { maxOutput: numberOf(m.max_output_tokens ?? m.max_tokens ?? m.outputTokenLimit ?? m.top_provider?.max_completion_tokens) } : {}),
    });
  }
  const seen = new Set<string>();
  return out.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}

function numberOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.trunc(v) : undefined;
}

/** GET each candidate in order; only "no such route" (404/405) moves on to the next one. */
export async function fetchModelsFromCandidates(p: Provider, settings: Settings, candidates: string[]): Promise<ModelInfo[]> {
  const headers = { accept: 'application/json', 'user-agent': USER_AGENT, ...authHeaders(p), ...(p.headers ?? {}) };
  const secrets = [p.apiKey ?? '', ...Object.values(p.headers ?? {})];
  let last: ProviderError | undefined;
  for (const url of candidates) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
    let res: Response;
    try {
      res = await httpRequest({ url, headers, dispatcher: dispatcherFor(settings, p), signal: ctl.signal });
    } catch (e) {
      clearTimeout(timer);
      if (ctl.signal.aborted) throw new ProviderError('TIMEOUT', `Listing models timed out after ${FETCH_TIMEOUT_MS / 1000}s`);
      throw e;
    }
    try {
      if (res.ok) {
        const text = await res.text();
        let data: unknown;
        try {
          data = JSON.parse(text);
        } catch {
          throw new ProviderError('INVALID_REQUEST', `The model list at ${url} is not JSON`);
        }
        return parseList(data).sort((a, b) => a.id.localeCompare(b.id));
      }
      const body = redact(await res.text().catch(() => ''), secrets);
      const err = new ProviderError(res.status === 401 || res.status === 403 ? 'AUTH' : res.status === 404 || res.status === 405 ? 'NOT_FOUND' : res.status >= 500 ? 'SERVER' : 'UNKNOWN', `HTTP ${res.status}${body ? `: ${body}` : ''}`, { status: res.status });
      if (res.status !== 404 && res.status !== 405) throw err;
      last = err;
    } finally {
      clearTimeout(timer);
    }
  }
  throw last ?? new ProviderError('NOT_FOUND', 'No model-listing endpoint found');
}

/**
 * List a provider's models: `modelsUrl` if set, else the protocol adapter, falling back to
 * CC Switch's candidate URLs when the adapter's URLs do not exist. Non-chat models are kept
 * (callers filter); ids are unique.
 */
export async function listProviderModels(p: Provider, settings: Settings, primary: (p: Provider) => Promise<ModelInfo[]> = (x) => adapterListModels(x, settings)): Promise<ModelInfo[]> {
  if (p.officialAccount) return primary(p);
  if (p.modelsUrl?.trim()) return fetchModelsFromCandidates(p, settings, [p.modelsUrl.trim()]);
  try {
    return await primary(p);
  } catch (e) {
    // Only a missing route (or a gateway whose listing the SDK cannot read) justifies other URLs.
    if (!(e instanceof ProviderError) || !(e.code === 'NOT_FOUND' || (p.type === 'anthropic' && e.code === 'INVALID_REQUEST'))) throw e;
    if (p.type === 'gemini' && !isFullUrl(p)) throw e;
    // Skip what the OpenAI-style adapters already tried.
    const tried = p.type === 'openai-chat' || p.type === 'openai-responses' ? endpointCandidates(p.baseUrl ?? '', 'models') : [];
    const candidates = buildModelsUrlCandidates(p.baseUrl ?? '', { fullUrl: isFullUrl(p) }).filter((u) => isFullUrl(p) || !tried.includes(u));
    if (!candidates.length) throw e;
    try {
      return await fetchModelsFromCandidates(p, settings, candidates);
    } catch (e2) {
      // Report the original error when the fallbacks found nothing either.
      if (e2 instanceof ProviderError && e2.code === 'NOT_FOUND') throw e;
      throw e2;
    }
  }
}

