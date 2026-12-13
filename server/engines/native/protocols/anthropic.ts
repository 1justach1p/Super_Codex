import type Anthropic from '@anthropic-ai/sdk';
import type { ModelInfo, Provider, Settings } from '../../../../shared/types.ts';
import { MANY_IMAGES, MANY_IMAGES_MAX_SIDE, oversizedImageText } from '../../../images.ts';
import { OUT_OF_CREDIT, ProviderError, apiTrace, dispatcherFor, fetchWith, transientStreamError } from '../../../net.ts';
import { bareModelId, detectFamily } from '../../../providers/models.ts';
import { Semaphore, abortError, errMessage } from '../../../util.ts';
import { claudeImage, effectiveEffort, fullUrlFetch, imageBase64, missingImageText, providerHeaders, requireBase, requireKey } from './common.ts';
import type { AnthropicDialect } from './dialects.ts';
import { anthropicDialect, bareId, mapEffort, sameFamily, sanitizeSchema } from './dialects.ts';
import { officialBearer } from './official.ts';
import type { OfficialAccess, OfficialProtocolAdapter } from './official.ts';
import type { AssistantPart, ModelRequest, ProtocolAdapter, Quirks, StopReason, StreamEvent } from './types.ts';
import { learnFromBadRequest, quirksFor } from './types.ts';

// Anthropic Messages API through the official SDK. Also used for Anthropic-compatible
// endpoints (DeepSeek, Kimi, GLM, MiniMax, MiMo, TokenHub, relays): each vendor's thinking
// shape, effort, cache markers and server-side search come from `dialects.ts` (ANTHROPIC);
// anything else an endpoint rejects is dropped on demand.

// (A field inside another comes before it: an error naming `thinking.block_binding` must not cost `thinking`.)
const DROPPABLE = ['fallbacks', 'speed', 'eager_input_streaming', 'output_config', 'thinking.block_binding', 'thinking', 'cache_control', 'web_search', 'metadata'];
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const BINDING_BETA = 'thinking-binding-controls-2026-08-01';
/** The setting each beta is sent for: refusing the beta costs that setting alone. */
const BETA_FIELDS: Record<string, string> = { [BINDING_BETA]: 'thinking.block_binding', [FALLBACK_BETA]: 'fallbacks' };
const CLAUDE_API = 'https://api.anthropic.com';
const CLAUDE_API_VERSION = '2026-10-21';

type Tier = 'adaptive' | 'budget' | 'foreign';

function isOfficial(provider: Provider): boolean {
  try {
    return new URL(provider.baseUrl ?? '').hostname === 'api.anthropic.com';
  } catch {
    return false;
  }
}

/** How a model takes its thinking configuration. */
function tierOf(id: string): Tier {
  const s = bareModelId(id).toLowerCase();
  if (detectFamily(s) !== 'claude') return 'foreign';
  // Claude 4.6 and later use adaptive thinking; earlier models take a token budget.
  if (/(fable|mythos)-5|opus-5|sonnet-5|haiku-5|opus-4[.-][6-9]|sonnet-4[.-][6-9]/.test(s)) return 'adaptive';
  return 'budget';
}

/** Models that decline through `stop_reason: "refusal"` and support server-side fallbacks. */
function wantsFallbacks(id: string): boolean {
  return /^claude-(fable-5-[12]|opus-5(-5)?|sonnet-5-5)$/.test(bareModelId(id).toLowerCase());
}

type Sdk = typeof import('@anthropic-ai/sdk').default;
let sdk: Sdk | undefined;

/**
 * The SDK is a few megabytes of code that only matters to models speaking this protocol, so it
 * is loaded when the first of them is used, not when the app starts.
 */
async function loadSdk(): Promise<Sdk> {
  sdk ??= (await import('@anthropic-ai/sdk')).default;
  return sdk;
}

const clients = new Map<string, Anthropic>();

async function clientFor(provider: Provider, settings: Settings): Promise<Anthropic> {
  const Anthropic = await loadSdk();
  const key = requireKey(provider);
  const base = requireBase(provider).replace(/\/+$/, '').replace(/\/v1$/i, '');
  // The SDK sends API keys as `Authorization: Bearer` (API version 2026-10-21). Gateways written
  // for the earlier convention still look for `x-api-key`, so third-party endpoints get both
  // unless the provider is configured otherwise.
  const authMode = provider.options?.anthropicAuth ?? (isOfficial(provider) ? 'bearer' : 'both');
  const version = provider.options?.anthropicVersion ?? '';
  const cacheKey = [provider.id, base, key, provider.proxy ?? '', settings.proxy.mode, settings.proxy.url ?? '', authMode, version, JSON.stringify(provider.headers ?? {}), provider.options?.fullUrl ?? '', provider.options?.userAgent ?? ''].join('|');
  let c = clients.get(cacheKey);
  if (c) return c;
  const headers: Record<string, string | null> = providerHeaders(provider, {
    ...(authMode === 'both' || authMode === 'x-api-key' ? { 'x-api-key': key } : {}),
    ...(version ? { 'anthropic-version': version } : {}),
  });
  if (authMode === 'x-api-key' && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) headers.authorization = null;
  c = new Anthropic({
    apiKey: key,
    baseURL: base,
    fetch: fullUrlFetch(provider, fetchWith(dispatcherFor(settings, provider))),
    defaultHeaders: headers,
    // Retries are owned by the agent loop so the user sees them.
    maxRetries: 0,
    timeout: 30 * 60_000,
  });
  if (clients.size > 32) clients.clear();
  clients.set(cacheKey, c);
  return c;
}

async function linkedBillingClient(provider: Provider, settings: Settings, access: OfficialAccess): Promise<Anthropic> {
  const authorization = officialBearer(access);
  const Anthropic = await loadSdk();
  const fetch = fetchWith(dispatcherFor(settings, provider));
  return new Anthropic({
    baseURL: CLAUDE_API,
    apiKey: null,
    authToken: access.accessToken,
    maxRetries: 0,
    timeout: 30 * 60_000,
    logLevel: 'off',
    openTelemetry: false,
    // The SDK can import headers from the environment. Only send this route's wire headers.
    fetch: (input, init) => {
      const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
      const messages = init?.method === 'POST' && url.pathname === '/v1/messages' && !url.search;
      const models = init?.method === 'GET' && url.pathname === '/v1/models';
      if (url.origin !== CLAUDE_API || (!messages && !models)) {
        throw new ProviderError('INVALID_REQUEST', 'Unsupported Claude Linked billing endpoint.');
      }
      return fetch(url, {
        ...init,
        headers: {
          authorization,
          'anthropic-version': CLAUDE_API_VERSION,
          ...(messages ? { 'content-type': 'application/json', accept: 'text/event-stream' } : { accept: 'application/json' }),
        },
        redirect: 'error',
      });
    },
  });
}

/**
 * Tool-use ids must match `^[a-zA-Z0-9_-]+$`; ids written by other vendors (Kimi's
 * `functions.read_file:0`) are mapped stably, the same way for the call and its result.
 */
export function toolUseId(id: string): string {
  if (/^[a-zA-Z0-9_-]+$/.test(id)) return id;
  let h = 2166136261;
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
  return `${id.replace(/[^a-zA-Z0-9_-]/g, '_')}_${h.toString(36)}`;
}

type Picture = { b64: string; mediaType: string; width?: number; height?: number };

/**
 * Every picture the history refers to, read once, and how to put each in the request. Claude gets
 * them shrunk to what it reads (images.ts). Should that not have been possible (sharp missing), a
 * picture the API would refuse because the request carries more than MANY_IMAGES is described in
 * words instead, so the thread can go on; other models get every picture as it is.
 */
async function pictures(history: ModelRequest['history'], claude: boolean): Promise<(path: string) => Anthropic.ImageBlockParam | Anthropic.TextBlockParam> {
  const refs: { path: string; mediaType: string }[] = [];
  for (const msg of history) {
    if (msg.role === 'user') for (const p of msg.parts) if (p.t === 'image') refs.push(p);
    if (msg.role === 'tool') refs.push(...(msg.images ?? []));
  }
  const files = new Map(refs.map((r) => [r.path, r.mediaType]));
  const gate = new Semaphore(4);
  const loaded = await Promise.all(
    [...files].map(([path, mediaType]) =>
      gate.run(async (): Promise<[string, Picture | undefined]> => {
        if (claude) return [path, await claudeImage(path, mediaType)];
        const b64 = await imageBase64(path);
        return [path, b64 === undefined ? undefined : { b64, mediaType }];
      }),
    ),
  );
  const pics = new Map(loaded);
  const many = claude && refs.filter((r) => pics.get(r.path)).length > MANY_IMAGES;
  return (path) => {
    const pic = pics.get(path);
    if (!pic) return { type: 'text', text: missingImageText(path) };
    if (many && pic.width && pic.height && Math.max(pic.width, pic.height) > MANY_IMAGES_MAX_SIDE) return { type: 'text', text: oversizedImageText(path, pic.width, pic.height) };
    return { type: 'image', source: { type: 'base64', media_type: pic.mediaType as 'image/png', data: pic.b64 } };
  };
}

async function buildMessages(req: ModelRequest): Promise<Anthropic.MessageParam[]> {
  const out: Anthropic.MessageParam[] = [];
  const family = req.model.family ?? detectFamily(bareId(req.model.id));
  const imageBlock = await pictures(req.history, family === 'claude');
  const push = (role: 'user' | 'assistant', blocks: Anthropic.ContentBlockParam[]) => {
    if (!blocks.length) return;
    const last = out[out.length - 1];
    // Tool results and a following user message belong to the same user turn.
    if (last && last.role === role && Array.isArray(last.content)) (last.content as Anthropic.ContentBlockParam[]).push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const msg of req.history) {
    if (msg.role === 'user') {
      const blocks: Anthropic.ContentBlockParam[] = [];
      for (const p of msg.parts) {
        if (p.t === 'text') {
          if (p.text) blocks.push({ type: 'text', text: p.text });
        } else {
          blocks.push(imageBlock(p.path));
        }
      }
      push('user', blocks);
    } else if (msg.role === 'assistant') {
      // Thinking and server-tool blocks go back unchanged, but only to the model family that
      // wrote them: another vendor's signatures fail validation ("Invalid signature").
      const native = msg.origin.protocol === 'anthropic' && sameFamily(msg.origin.model, family);
      const blocks: Anthropic.ContentBlockParam[] = [];
      for (const p of msg.parts) {
        if (p.t === 'reasoning') {
          if (native && p.data) blocks.push(p.data as Anthropic.ContentBlockParam);
        } else if (p.t === 'opaque') {
          if (native && p.data) blocks.push(p.data as Anthropic.ContentBlockParam);
        } else if (p.t === 'text') {
          if (p.text.trim()) blocks.push({ type: 'text', text: p.text });
        } else {
          blocks.push({ type: 'tool_use', id: toolUseId(p.id), name: p.name, input: p.custom ? { input: p.input ?? '' } : (p.args ?? {}) });
        }
      }
      push('assistant', blocks);
    } else {
      let content: Anthropic.ToolResultBlockParam['content'] = msg.output || '(no output)';
      if (msg.images?.length) {
        const parts: Anthropic.ContentBlockParam[] = [{ type: 'text', text: msg.output || '(no output)' }];
        for (const im of msg.images) parts.push(imageBlock(im.path));
        content = parts as Anthropic.ToolResultBlockParam['content'];
      }
      push('user', [{ type: 'tool_result', tool_use_id: toolUseId(msg.callId), content, is_error: msg.isError || undefined }]);
    }
  }
  return out;
}

const BUDGETS: Record<string, number> = { minimal: 1024, low: 4000, medium: 10_000, high: 24_000, xhigh: 32_000, max: 48_000 };

/** Thinking, effort and extras for a non-Claude model, in its vendor's Anthropic dialect. */
function applyForeign(params: Record<string, unknown>, req: ModelRequest, q: Quirks, d: AnthropicDialect, effort: string | null, maxTokens: number): void {
  const id = bareId(req.model.id);
  const off = effort === 'off' || effort === 'none';
  if (effort) {
    if (off) {
      if (d.thinking !== 'none' && !d.alwaysThinks?.test(id) && !q.drop.has('thinking')) params.thinking = { type: 'disabled' };
    } else {
      if (!q.drop.has('thinking')) {
        if (d.thinking === 'adaptive') params.thinking = d.vendor === 'other' ? { type: 'adaptive', display: 'summarized' } : { type: 'adaptive' };
        else if (d.thinking === 'enabled') params.thinking = { type: 'enabled' };
        else if (d.thinking === 'budget') params.thinking = { type: 'enabled', budget_tokens: Math.min(BUDGETS[effort] ?? 10_000, Math.max(1024, maxTokens - 4096)) };
      }
      const wantsEffort = d.effort === true || (d.effort instanceof RegExp && d.effort.test(id));
      if (wantsEffort && !q.drop.has('output_config')) params.output_config = { effort: d.effortValues ? mapEffort(effort, d.effortValues) : effort };
    }
  }
  if (d.userIdCacheKey) params.metadata = { user_id: req.cacheKey };
}

/** The request parameters for one attempt; exported for the dialect tests. */
export async function buildParams(req: ModelRequest, q: Quirks): Promise<{ params: Record<string, unknown>; beta: boolean }> {
  const tier = tierOf(req.model.id);
  const linkedBilling = req.provider.officialAccount === 'claude';
  const official = linkedBilling || isOfficial(req.provider);
  const aux = !!req.purpose && req.purpose !== 'turn';
  const cap = req.maxOutput ?? Number(req.provider.options?.maxOutput || 0);
  let maxTokens = cap || Math.min(req.model.maxOutput ?? 64_000, 64_000);
  if (aux) maxTokens = Math.min(maxTokens, 16_000);
  const dialect = tier === 'foreign' && !linkedBilling ? anthropicDialect(req.model.family ?? detectFamily(bareId(req.model.id)), req.provider) : undefined;

  const cacheable = !q.drop.has('cache_control') && dialect?.cacheControl !== false;
  const params: Record<string, unknown> = {
    model: req.model.id,
    max_tokens: maxTokens,
    messages: await buildMessages(req),
    system: [{ type: 'text', text: req.system, ...(cacheable ? { cache_control: { type: 'ephemeral' } } : {}) }],
  };
  // Automatic caching of the growing conversation prefix.
  if (cacheable) params.cache_control = { type: 'ephemeral' };

  if (req.tools.length) {
    const tools: unknown[] = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.freeform ? { type: 'object', properties: { input: { type: 'string', description: 'The full tool input.' } }, required: ['input'] } : sanitizeSchema(t.parameters, dialect?.schema),
      // Stream large tool inputs (file contents) as they are generated. Inputs are validated
      // against their schema before execution, as the tolerant parser can return a cut-off object.
      ...(official && !q.drop.has('eager_input_streaming') ? { eager_input_streaming: true } : {}),
    }));
    if (req.webSearch && official && tier === 'adaptive' && !q.drop.has('web_search')) tools.push({ type: 'web_search_20260209', name: 'web_search', max_uses: 8 });
    // Vendors with a documented server-side search usable next to client tools (MiniMax).
    else if (req.webSearch && dialect?.webSearchTool && !q.drop.has('web_search')) tools.push({ ...dialect.webSearchTool });
    params.tools = tools;
  }

  const effort = effectiveEffort(req);
  const off = effort === 'off' || effort === 'none';
  if (tier === 'adaptive') {
    // Thinking cannot be disabled on the newest models; depth is steered through effort.
    if (!q.drop.has('thinking')) params.thinking = { type: 'adaptive', display: 'summarized' };
    if (effort && !off && !q.drop.has('output_config')) params.output_config = { effort };
  } else if (tier === 'budget') {
    if (effort && !off && !q.drop.has('thinking')) {
      const budget = Math.min(BUDGETS[effort] ?? 10_000, Math.max(1024, maxTokens - 4096));
      params.thinking = { type: 'enabled', budget_tokens: budget };
    }
  } else if (dialect) {
    applyForeign(params, req, q, dialect, effort, maxTokens);
  }

  if (req.fast && req.model.fast && official && !q.drop.has('speed')) params.speed = 'fast';

  const betas: string[] = [];
  const thinking = params.thinking as Record<string, unknown> | undefined;
  if (official && !linkedBilling && (thinking?.type === 'adaptive' || thinking?.type === 'enabled') && !q.drop.has('thinking.block_binding')) {
    // Thinking is signed for the request it was written in: system prompt, tools and every
    // message before it. Those change for good reasons (settings, MCP servers, a newer version of
    // the app, old tool output cleared to save context), and the API then rejects the old block
    // with a 400 that every later request of the conversation repeats. Ask it to drop such
    // blocks instead: the model loses that earlier reasoning, the conversation goes on.
    thinking.block_binding = { prefix_mismatch_behavior: 'drop_block' };
    betas.push(BINDING_BETA);
  }
  if (official && !linkedBilling && wantsFallbacks(req.model.id) && !q.drop.has('fallbacks') && req.provider.options?.fallbacks !== 'off') {
    // A policy decline is re-run server-side on a fallback model inside the same call.
    betas.push(FALLBACK_BETA);
    params.fallbacks = 'default';
  }
  if (betas.length) params.betas = betas;
  return { params, beta: betas.length > 0 };
}

/**
 * A 400 refusing a beta the request sent (``Unexpected value(s) `…` for the `anthropic-beta`
 * header``) drops the setting that beta is for. Left to `learnFromBadRequest`, the beta's name
 * (`thinking-binding-controls-…`) would cost `thinking` itself.
 */
export function learnFromBeta(q: Quirks, message: string, params: Record<string, unknown> | undefined): string | undefined {
  const sent = Array.isArray(params?.betas) ? (params.betas as string[]) : [];
  for (const beta of sent) {
    const field = BETA_FIELDS[beta];
    if (!field || q.drop.has(field) || !message.includes(beta)) continue;
    q.drop.add(field);
    return field;
  }
  return undefined;
}

/** The provider's own words: the SDK's message is the status followed by the whole JSON body. */
function said(e: { message: string; error?: unknown }): string {
  const body = e.error as { error?: { message?: unknown }; message?: unknown } | undefined;
  const inner = body?.error?.message ?? body?.message;
  return typeof inner === 'string' && inner.trim() ? inner.trim() : e.message;
}

function mapError(e: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted) return abortError();
  if (e instanceof ProviderError) return e;
  // Errors of the SDK can only come from the SDK: when it is not loaded, this is something else.
  const Anthropic = sdk;
  if (!Anthropic) return e instanceof Error ? e : new Error(String(e));
  if (e instanceof Anthropic.APIUserAbortError) return abortError();
  if (e instanceof Anthropic.AuthenticationError || e instanceof Anthropic.PermissionDeniedError) {
    // Relays answer 403 for an empty balance as readily as for a bad key.
    const text = said(e);
    const type = String((e.error as { error?: { type?: unknown } } | undefined)?.error?.type ?? '');
    return new ProviderError(OUT_OF_CREDIT.test(`${text} ${type}`.toLowerCase()) ? 'QUOTA' : 'AUTH', text, { status: e.status });
  }
  if (e instanceof Anthropic.RateLimitError) {
    const ra = Number(e.headers?.get?.('retry-after'));
    return new ProviderError('RATE_LIMIT', said(e), { status: 429, retryAfterMs: Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 120_000) : undefined });
  }
  if (e instanceof Anthropic.PaymentRequiredError) return new ProviderError('QUOTA', said(e), { status: 402 });
  if (e instanceof Anthropic.NotFoundError) return new ProviderError('NOT_FOUND', said(e), { status: 404 });
  if (e instanceof Anthropic.BadRequestError || e instanceof Anthropic.UnprocessableEntityError || e instanceof Anthropic.ContentTooLargeError) {
    const ctx = /prompt is too long|context (window|length)|too many tokens|exceed.{0,30}(context|maximum)/i.test(e.message);
    return new ProviderError(ctx ? 'CONTEXT_WINDOW' : 'INVALID_REQUEST', said(e), { status: e.status });
  }
  if (e instanceof Anthropic.APIConnectionTimeoutError) return new ProviderError('TIMEOUT', e.message);
  if (e instanceof Anthropic.APIConnectionError) {
    const cause = (e as { cause?: unknown }).cause;
    return new ProviderError('TRANSPORT', cause ? `${e.message}: ${errMessage(cause)}` : e.message);
  }
  if (e instanceof Anthropic.APIError) {
    const status = e.status ?? 0;
    const text = said(e);
    if (status >= 500 || status === 409 || status === 408) return new ProviderError('SERVER', status ? `${text} (HTTP ${status})` : text, { status });
    // An `event: error` in the stream carries no status, only the error type.
    const type = String((e as { type?: unknown }).type ?? (e.error as { error?: { type?: unknown } } | undefined)?.error?.type ?? '');
    if (!status && type === 'rate_limit_error') return new ProviderError('RATE_LIMIT', text);
    if (!status && (type === 'api_error' || type === 'overloaded_error' || type === 'timeout_error')) return new ProviderError('SERVER', text);
    if (/overloaded/i.test(e.message)) return new ProviderError('SERVER', text, { status });
    // A relay's own error type for an upstream that dropped the answer: its wording says so.
    if (!status && transientStreamError(`${type} ${text}`)) return new ProviderError('SERVER', text);
    return new ProviderError('UNKNOWN', text, { status, retryable: false });
  }
  if (e instanceof Error && (transientStreamError(e.message) || /terminated|stream.*(?:ended|closed|interrupt)|without.*(?:message|chunks)|connection.*reset|socket hang up/i.test(e.message))) return new ProviderError('STREAM', e.message);
  return e instanceof Error ? e : new Error(errMessage(e));
}

async function* run(req: ModelRequest, built: { params: Record<string, unknown>; beta: boolean }, access?: OfficialAccess): AsyncGenerator<StreamEvent> {
  const client = access ? await linkedBillingClient(req.provider, req.settings, access) : await clientFor(req.provider, req.settings);
  const { params, beta } = built;
  const opts = { signal: req.signal };
  const stream = beta ? client.beta.messages.stream(params as never, opts) : client.messages.stream(params as never, opts);

  const toolIdByIndex = new Map<number, string>();
  let thinkingBlocks = 0;
  // Bound each wait for an event (including the first), not the whole answer. The SDK
  // aborts its fetch on iterator.return(); report an idle timeout, not a user cancel.
  async function* timedEvents() {
    const iterator = (stream as AsyncIterable<any>)[Symbol.asyncIterator]();
    let timer: NodeJS.Timeout | undefined;
    try {
      for (;;) {
        const next = await Promise.race([
          iterator.next(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ProviderError('TIMEOUT', 'Anthropic stream timed out.')), 5 * 60_000);
          }),
        ]);
        clearTimeout(timer);
        if (next.done) return;
        yield next.value;
      }
    } finally {
      clearTimeout(timer);
      await iterator.return?.();
    }
  }
  let stopped = false;
  for await (const ev of timedEvents()) {
    switch (ev.type) {
      case 'message_stop':
        stopped = true;
        break;
      case 'content_block_start': {
        const b = ev.content_block;
        if (b.type === 'tool_use') {
          toolIdByIndex.set(ev.index, b.id);
          yield { type: 'tool_start', id: b.id, name: b.name };
        } else if (b.type === 'thinking') {
          if (thinkingBlocks++ > 0) yield { type: 'reasoning_break' };
        } else if (b.type === 'server_tool_use') {
          yield { type: 'server_tool', id: b.id, kind: b.name === 'web_fetch' ? 'fetch' : 'web_search', title: b.name, status: 'running' };
        } else if (b.type === 'web_search_tool_result' || b.type === 'web_fetch_tool_result') {
          // A successful search carries a list; an error carries a single object.
          const failed = !Array.isArray(b.content) && b.type === 'web_search_tool_result';
          yield { type: 'server_tool', id: b.tool_use_id, kind: b.type === 'web_fetch_tool_result' ? 'fetch' : 'web_search', title: '', status: failed ? 'failed' : 'completed', detail: failed ? b.content?.error_code : undefined };
        }
        break;
      }
      case 'content_block_delta': {
        const d = ev.delta;
        if (d.type === 'text_delta') yield { type: 'text', text: d.text };
        else if (d.type === 'thinking_delta') yield { type: 'reasoning', text: d.thinking };
        else if (d.type === 'input_json_delta') {
          const id = toolIdByIndex.get(ev.index);
          if (id && d.partial_json) yield { type: 'tool_args', id, delta: d.partial_json };
        }
        break;
      }
      default:
        break;
    }
  }

  if (!stopped) throw new ProviderError('STREAM', 'Anthropic stream ended before message_stop.');
  const final: any = await stream.finalMessage();
  const parts: AssistantPart[] = [];
  for (const b of final.content ?? []) {
    switch (b.type) {
      case 'thinking':
        parts.push({ t: 'reasoning', text: b.thinking ?? '', data: b });
        break;
      case 'redacted_thinking':
        parts.push({ t: 'reasoning', text: '', data: b });
        break;
      case 'text':
        if (b.text) parts.push({ t: 'text', text: b.text });
        break;
      case 'tool_use':
        parts.push({ t: 'tool_call', id: b.id, name: b.name, args: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown> });
        break;
      default:
        // server_tool_use, *_tool_result, fallback… must be echoed back verbatim.
        parts.push({ t: 'opaque', data: b });
        break;
    }
  }

  const u = final.usage ?? {};
  // Thinking blocks the API dropped from the request (`drop_block`) are listed here.
  const transformed = Array.isArray(final.input_transformations) && final.input_transformations.length ? final.input_transformations : undefined;
  apiTrace('<', { anthropic: 'message', model: final.model, stop_reason: final.stop_reason, content: (final.content ?? []).map((b: { type: string }) => b.type), usage: u, input_transformations: transformed });
  const cacheRead = u.cache_read_input_tokens ?? 0;
  const cacheWrite = u.cache_creation_input_tokens ?? 0;
  const input = (u.input_tokens ?? 0) + cacheRead + cacheWrite;
  const output = u.output_tokens ?? 0;
  yield { type: 'usage', usage: { inputTokens: input, outputTokens: output, cachedTokens: cacheRead, cacheWriteTokens: cacheWrite, contextTokens: input + output } };

  let stop: StopReason;
  let detail: string | undefined;
  switch (final.stop_reason) {
    case 'tool_use':
      stop = 'tool_calls';
      break;
    case 'max_tokens':
      stop = 'max_tokens';
      break;
    case 'pause_turn':
      stop = 'pause';
      break;
    case 'refusal':
      stop = 'refusal';
      detail = final.stop_details?.explanation ?? final.stop_details?.category ?? undefined;
      break;
    case 'model_context_window_exceeded':
      throw new ProviderError('CONTEXT_WINDOW', 'The conversation no longer fits in the model context window.');
    default:
      stop = parts.some((p) => p.t === 'tool_call') ? 'tool_calls' : 'end';
      break;
  }
  yield { type: 'done', stop, detail, message: { role: 'assistant', parts, origin: { protocol: 'anthropic', providerId: req.provider.id, model: req.model.id } } };
}

async function* stream(req: ModelRequest, access?: OfficialAccess): AsyncGenerator<StreamEvent> {
  const q = quirksFor(req.provider, req.model.id);
  for (let attempt = 0; ; attempt++) {
    let yielded = false;
    let built: Awaited<ReturnType<typeof buildParams>> | undefined;
    try {
      built = await buildParams(req, q);
      for await (const ev of run(req, built, access)) {
        yielded = true;
        yield ev;
      }
      return;
    } catch (e) {
      const err = mapError(e, req.signal);
      // Retry transparently only if nothing was shown yet and the endpoint rejected a field we can omit.
      if (!yielded && err instanceof ProviderError && err.code === 'INVALID_REQUEST' && attempt < 6 && (learnFromBeta(q, err.message, built?.params) ?? learnFromBadRequest(q, err.message, DROPPABLE, built?.params))) continue;
      throw err;
    }
  }
}

async function listModels(provider: Provider, settings: Settings, access?: OfficialAccess, signal?: AbortSignal): Promise<ModelInfo[]> {
  const client = access ? await linkedBillingClient(provider, settings, access) : await clientFor(provider, settings);
  const out: ModelInfo[] = [];
  try {
    for await (const m of client.models.list({ limit: 1000 }, { signal }) as AsyncIterable<any>) {
      out.push({ id: m.id, name: m.display_name ?? undefined, contextWindow: m.max_input_tokens ?? undefined, maxOutput: m.max_tokens ?? undefined });
    }
  } catch (e) {
    throw mapError(e, signal);
  }
  return out;
}

export const anthropic: ProtocolAdapter = { stream, listModels };
export const claudeLinkedBilling: OfficialProtocolAdapter = { stream, listModels };
