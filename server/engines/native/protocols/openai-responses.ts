import type { ModelInfo, Provider, Settings } from '../../../../shared/types.ts';
import { ProviderError, chatgptPlanErrorCode, dispatcherFor, getJson, sseEvents, transientStreamError } from '../../../net.ts';
import { safeJsonParse } from '../../../util.ts';
import { detectFamily } from '../../../providers/models.ts';
import { argsText, effectiveEffort, imageDataUrl, missingImageText, parseArgs, postJson, providerHeaders, providerUrls, requireKey } from './common.ts';
import type { ResponsesDialect } from './dialects.ts';
import { bareId, responsesDialect, responsesOffEffort, sanitizeSchema } from './dialects.ts';
import { officialJson, officialRequest, redactOfficialToken } from './official.ts';
import type { OfficialAccess, OfficialProtocolAdapter } from './official.ts';
import type { AssistantPart, ModelRequest, ProtocolAdapter, Quirks, StopReason, StreamEvent } from './types.ts';
import { learnFromBadRequest, quirksFor } from './types.ts';

// OpenAI Responses API (also what Codex-style relays expose).
//
// We run stateless (`store: false`) and replay reasoning through `encrypted_content`,
// the same way the Codex CLI does, so nothing depends on server-side conversation state.
// Vendors implementing this API (xAI, Moonshot, DeepSeek, MiMo, MiniMax, Model Studio, Ark…)
// differ in the fields they accept and in returning reasoning as plaintext; their rules are
// in `dialects.ts` (RESPONSES).

const DROPPABLE = ['prompt_cache_key', 'service_tier', 'include', 'reasoning.summary', 'parallel_tool_calls', 'web_search', 'custom', 'reasoning', 'store'];
const CHATGPT_API = 'https://api.openai.com/v1';
const CHATGPT_TOOL_NAMESPACE = 'functions';

type Omittable = NonNullable<ResponsesDialect['omit']>[number];

function dialectFor(req: ModelRequest): ResponsesDialect | undefined {
  if (req.provider.officialAccount === 'chatgpt') return undefined;
  return responsesDialect(req.model.family ?? detectFamily(bareId(req.model.id)), req.provider);
}

async function imagePart(path: string, mediaType: string): Promise<unknown> {
  const url = await imageDataUrl(path, mediaType);
  return url === undefined ? { type: 'input_text', text: missingImageText(path) } : { type: 'input_image', image_url: url };
}

async function buildInput(req: ModelRequest, q: Quirks, d: ResponsesDialect | undefined): Promise<unknown[]> {
  const omit = new Set<string>(d?.omit ?? []);
  const namespace = req.provider.officialAccount === 'chatgpt' ? { namespace: CHATGPT_TOOL_NAMESPACE } : {};
  const out: unknown[] = [];
  for (const msg of req.history) {
    if (msg.role === 'user') {
      const content: unknown[] = [];
      for (const p of msg.parts) {
        if (p.t === 'text') content.push({ type: 'input_text', text: p.text });
        else content.push(await imagePart(p.path, p.mediaType));
      }
      out.push({ type: 'message', role: 'user', content });
    } else if (msg.role === 'assistant') {
      // Encrypted reasoning is only meaningful to the model/endpoint that produced it.
      const sameSource = msg.origin.protocol === 'openai-responses' && msg.origin.providerId === req.provider.id && msg.origin.model === req.model.id;
      for (const p of msg.parts) {
        if (p.t === 'reasoning') {
          const data = p.data as { summary?: unknown[]; encrypted_content?: string; content?: unknown[] } | undefined;
          if (!sameSource) continue;
          if (data?.encrypted_content && !q.drop.has('include') && !omit.has('include')) {
            out.push({ type: 'reasoning', summary: data.summary ?? [], encrypted_content: data.encrypted_content });
          } else if (d?.plainReasoning && p.text) {
            // Vendors returning plaintext reasoning items take them back the same way.
            const content = Array.isArray(data?.content) && data.content.length ? data.content : [{ type: 'reasoning_text', text: p.text }];
            out.push(d.plainReasoning === 'content-only' ? { type: 'reasoning', content: [{ type: 'reasoning_text', text: p.text }] } : { type: 'reasoning', summary: data?.summary ?? [], content });
          }
        } else if (p.t === 'text') {
          if (!p.text) continue;
          const item: Record<string, unknown> = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: p.text }] };
          if (p.phase && sameSource) item.phase = p.phase;
          out.push(item);
        } else if (p.t === 'opaque') {
          continue;
        } else if (p.custom && !q.drop.has('custom')) {
          out.push({ type: 'custom_tool_call', call_id: p.id, name: p.name, ...namespace, input: p.input ?? '' });
        } else {
          out.push({ type: 'function_call', call_id: p.id, name: p.name, ...namespace, arguments: p.custom ? JSON.stringify({ input: p.input ?? '' }) : JSON.stringify(p.args ?? {}) });
        }
      }
    } else {
      let output: unknown = msg.output || '(no output)';
      if (msg.images?.length) {
        const parts: unknown[] = [{ type: 'input_text', text: msg.output || '(no output)' }];
        for (const im of msg.images) parts.push(await imagePart(im.path, im.mediaType));
        output = parts;
      }
      out.push({ type: msg.custom && !q.drop.has('custom') ? 'custom_tool_call_output' : 'function_call_output', call_id: msg.callId, output });
    }
  }
  return out;
}

/** The request body for one attempt; exported for the dialect tests. */
export async function buildResponsesBody(req: ModelRequest, q: Quirks, d: ResponsesDialect | undefined = dialectFor(req)): Promise<Record<string, unknown>> {
  const managed = req.provider.officialAccount === 'chatgpt';
  const omit = new Set<Omittable>(d?.omit ?? []);
  const skip = (f: Omittable) => q.drop.has(f) || omit.has(f);
  const body: Record<string, unknown> = {
    model: req.model.id,
    instructions: req.system,
    input: await buildInput(req, q, d),
    stream: true,
  };
  if (managed || !skip('store')) body.store = false;
  if (req.tools.length) {
    const localTools = req.tools.map((t) =>
      t.freeform && !q.drop.has('custom')
        ? { type: 'custom', name: t.name, description: t.description, format: { type: 'grammar', syntax: t.freeform.syntax, definition: t.freeform.definition } }
        : { type: 'function', name: t.name, description: t.description, parameters: t.freeform ? { type: 'object', properties: { input: { type: 'string', description: 'The full tool input.' } }, required: ['input'], additionalProperties: false } : sanitizeSchema(t.parameters, d?.schema), strict: false },
    );
    const tools: unknown[] = managed
      ? [{ type: 'namespace', name: CHATGPT_TOOL_NAMESPACE, description: 'Tools run by the client.', tools: localTools }]
      : localTools;
    const search = d?.webSearch ?? 'on';
    if (req.webSearch && !q.drop.has('web_search') && (search === 'on' || (search === 'opt-in' && req.provider.options?.webSearch === 'on'))) tools.push({ type: 'web_search' });
    body.tools = tools;
    body.tool_choice = 'auto';
    if (!skip('parallel_tool_calls')) body.parallel_tool_calls = true;
  }
  const effort = effectiveEffort(req);
  const off = effort === 'off' || effort === 'none';
  if (effort && !q.drop.has('reasoning')) {
    if (!off || effort === 'none') {
      const reasoning: Record<string, unknown> = { effort };
      if (!skip('reasoning.summary') && req.purpose !== 'title') reasoning.summary = 'auto';
      body.reasoning = reasoning;
      if (!skip('include')) body.include = ['reasoning.encrypted_content'];
    } else {
      // Thinking off: vendors that think by default take an explicit "off" level.
      const v = responsesOffEffort(d, req.model.id);
      if (v) body.reasoning = { effort: v };
    }
  }
  if (!skip('prompt_cache_key')) body.prompt_cache_key = req.cacheKey;
  if (!managed) {
    if (req.fast && req.model.fast && !skip('service_tier')) body.service_tier = 'fast';
    const cap = req.maxOutput ?? Number(req.provider.options?.maxOutput || 0);
    if (cap) body.max_output_tokens = cap;
  }
  return body;
}

function failure(err: { code?: string; type?: string; message?: string } | undefined, fallback: string): ProviderError {
  const message = err?.message || fallback;
  const code = `${err?.code ?? ''} ${err?.type ?? ''}`.toLowerCase();
  if (/context_length|context window|too many tokens/.test(`${code} ${message.toLowerCase()}`)) return new ProviderError('CONTEXT_WINDOW', message);
  if (/rate_limit/.test(code)) return new ProviderError('RATE_LIMIT', message);
  if (/insufficient_quota|billing|usage_limit/.test(code)) return new ProviderError('QUOTA', message);
  if (/invalid_api_key|authentication|unauthorized/.test(code)) return new ProviderError('AUTH', message);
  if (/invalid_request|invalid_prompt|unsupported/.test(code)) return new ProviderError('INVALID_REQUEST', message);
  if (/server_error|overloaded|unavailable|timeout/.test(code)) return new ProviderError('SERVER', message);
  // A relay's own code for an upstream that dropped the answer: its wording says so.
  if (transientStreamError(`${code} ${message}`)) return new ProviderError('SERVER', message);
  return new ProviderError('UNKNOWN', message, { retryable: false });
}

function messageText(item: any): string {
  let text = '';
  for (const c of item.content ?? []) {
    if (c.type === 'output_text' || c.type === 'text') text += c.text ?? '';
    else if (c.type === 'refusal') text += c.refusal ?? '';
  }
  return text;
}

function reasoningText(item: any): { text: string; raw: string[] } {
  const summary = (item.summary ?? []).map((s: any) => s.text ?? '').filter(Boolean);
  const raw = (item.content ?? []).map((s: any) => s.text ?? '').filter(Boolean);
  return { text: (summary.length ? summary : raw).join('\n\n'), raw };
}

/**
 * What an output item is, apart from its id. Relays that translate another protocol into
 * Responses events are loose with ids: the finished item may carry another id in the final
 * `response.completed` than in its own event, or none at all. A call is its call id (or, failing
 * that, its name and arguments); a message or a piece of reasoning is its words.
 */
function signature(item: any): { sig: string; alt?: string } {
  switch (item.type) {
    case 'message':
      return { sig: `m|${messageText(item)}` };
    case 'reasoning':
      return { sig: `r|${reasoningText(item).text}|${typeof item.encrypted_content === 'string' ? item.encrypted_content.length : 0}` };
    case 'function_call':
    case 'custom_tool_call':
      return { sig: `c|${item.call_id ?? item.id ?? ''}`, alt: `c|${item.name ?? ''}|${item.arguments ?? item.input ?? ''}` };
    default:
      return { sig: `${item.type}|${item.id ?? ''}` };
  }
}

/** Of an item's text, the part that the deltas streamed so far have not shown yet. */
function unseen(live: string, text: string): { matched: boolean; rest: string; live: string } {
  if (!live) return { matched: false, rest: text, live: '' };
  // All of it was streamed (what follows belongs to the next item).
  if (live.startsWith(text)) return { matched: true, rest: '', live: live.slice(text.length) };
  // Only its beginning was.
  if (text.startsWith(live)) return { matched: true, rest: text.slice(live.length), live: '' };
  return { matched: false, rest: text, live: '' };
}

const squash = (s: string) => s.replace(/\s+/g, '');

async function* parse(res: Response, req: ModelRequest, access?: OfficialAccess): AsyncGenerator<StreamEvent> {
  const parts: AssistantPart[] = [];
  const callIdByItem = new Map<string, string>();
  const started = new Set<string>();
  const streamedText = new Set<string>();
  const streamedReasoning = new Set<string>();
  const finished = new Set<string>();
  /** Items completed through their own events, in order: the final response repeats them. */
  const closed: { sig: string; alt?: string; claimed: boolean }[] = [];
  /** Text streamed as deltas since the last item of that kind finished, whatever item the deltas named. */
  let liveText = '';
  let liveReasoning = '';
  let reasoningSections = 0;
  let completed = false;
  let stop: StopReason | undefined;
  let detail: string | undefined;
  const toolPrefix = `${CHATGPT_TOOL_NAMESPACE}.`;
  const localName = (name: string) => access && name?.startsWith(toolPrefix) ? name.slice(toolPrefix.length) : name;
  const requestId = access ? res.headers.get('x-request-id') ?? undefined : undefined;
  const fail = (err: Parameters<typeof failure>[0], fallback: string): ProviderError => {
    if (!access) return failure(err, fallback);
    const providerCode = err?.code ?? err?.type;
    const planCode = chatgptPlanErrorCode(providerCode);
    if (planCode) return new ProviderError(planCode, err?.message || fallback, { providerCode, requestId });
    const e = failure(err, fallback);
    e.providerCode = providerCode;
    e.requestId = requestId;
    return e;
  };

  /** A call keeps the id it was announced with, even when the finished item adds a call id only then. */
  const startedId = (item: any): string => (typeof item.id === 'string' && item.id ? callIdByItem.get(item.id) : undefined) ?? item.call_id ?? item.id;

  const finishItem = function* (item: any, final = false): Generator<StreamEvent> {
    if (!item || typeof item !== 'object') return;
    const ids = [item.id, item.call_id].filter((x): x is string => typeof x === 'string' && !!x);
    if (ids.some((x) => finished.has(x))) return;
    const { sig, alt } = signature(item);
    if (final) {
      // The final response lists what the stream already delivered: same call, or same words.
      const twin = closed.find((c) => !c.claimed && c.sig === sig) ?? (alt ? closed.find((c) => !c.claimed && c.alt === alt) : undefined);
      if (twin) {
        twin.claimed = true;
        for (const x of ids) finished.add(x);
        return;
      }
    } else closed.push({ sig, alt, claimed: false });
    for (const x of ids) finished.add(x);
    switch (item.type) {
      case 'message': {
        const text = messageText(item);
        const seen = unseen(liveText, text);
        liveText = seen.live;
        const rest = seen.matched ? seen.rest : streamedText.has(item.id) ? '' : text;
        if (rest) yield { type: 'text', text: rest };
        if (text) parts.push({ t: 'text', text, phase: item.phase ?? undefined });
        break;
      }
      case 'reasoning': {
        const { text, raw } = reasoningText(item);
        // Sections are streamed without the blank lines that join them in the finished item.
        const partly = !!liveReasoning && text.startsWith(liveReasoning) && text.length > liveReasoning.length;
        const shown = streamedReasoning.has(item.id) || (!!liveReasoning && !!text && squash(liveReasoning).startsWith(squash(text)));
        if (partly) yield { type: 'reasoning', text: text.slice(liveReasoning.length) };
        else if (text && !shown) yield { type: 'reasoning', text };
        liveReasoning = '';
        // Plaintext `content` (MiniMax, MiMo, DeepSeek, Model Studio) is kept for replay.
        parts.push({ t: 'reasoning', text, data: { summary: item.summary ?? [], encrypted_content: item.encrypted_content ?? undefined, content: raw.length ? item.content : undefined } });
        break;
      }
      case 'function_call': {
        const id = startedId(item);
        const name = localName(item.name);
        const args = argsText(item.arguments);
        if (!started.has(id)) {
          started.add(id);
          yield { type: 'tool_start', id, name };
          if (args) yield { type: 'tool_args', id, delta: args };
        }
        parts.push({ t: 'tool_call', id, name, args: parseArgs(item.arguments).args, input: args });
        break;
      }
      case 'custom_tool_call': {
        const id = startedId(item);
        const name = localName(item.name);
        if (!started.has(id)) {
          started.add(id);
          yield { type: 'tool_start', id, name };
          if (item.input) yield { type: 'tool_args', id, delta: item.input };
        }
        parts.push({ t: 'tool_call', id, name, args: { input: item.input ?? '' }, custom: true, input: item.input ?? '' });
        break;
      }
      case 'web_search_call': {
        yield { type: 'server_tool', id: item.id, kind: 'web_search', title: searchTitle(item), status: item.status === 'failed' ? 'failed' : 'completed' };
        break;
      }
      default:
        break;
    }
  };

  // Feed a non-streaming relay reply through the same final-item, usage and stop logic.
  async function* messages(): AsyncGenerator<{ type: string; ev: any }> {
    if (/application\/(?:[\w.+-]+\+)?json\b/i.test(res.headers.get('content-type') ?? '')) {
      let response: any;
      try {
        response = await res.json();
      } catch (e) {
        if (req.signal.aborted) throw e;
        throw new ProviderError('STREAM', 'Invalid Responses JSON.');
      }
      if (!response?.error && response?.status !== 'failed' && !Array.isArray(response?.output)) throw new ProviderError('STREAM', 'Invalid Responses JSON.');
      yield { type: 'response.completed', ev: { response } };
      return;
    }
    for await (const msg of sseEvents(res, { signal: req.signal, redactTrace: access && redactOfficialToken(access) })) {
      if (!msg.data || msg.data === '[DONE]') continue;
      const ev = safeJsonParse<any>(msg.data);
      if (ev) yield { type: ev.type ?? msg.event ?? '', ev };
    }
  }
  events: for await (const { type, ev } of messages()) {
    switch (type) {
      case 'response.output_item.added': {
        const item = ev.item ?? {};
        if (item.type === 'function_call' || item.type === 'custom_tool_call') {
          const id = item.call_id ?? item.id;
          callIdByItem.set(item.id, id);
          if (!started.has(id)) {
            started.add(id);
            yield { type: 'tool_start', id, name: localName(item.name) };
          }
        } else if (item.type === 'web_search_call') {
          // (xAI announces a search that is already over; the item says so.)
          yield { type: 'server_tool', id: item.id, kind: 'web_search', title: searchTitle(item), status: item.status === 'completed' ? 'completed' : item.status === 'failed' ? 'failed' : 'running' };
        }
        break;
      }
      case 'response.output_text.delta':
      case 'response.refusal.delta':
        if (ev.delta) {
          if (ev.item_id) streamedText.add(ev.item_id);
          liveText += ev.delta;
          yield { type: 'text', text: ev.delta };
        }
        break;
      case 'response.reasoning_summary_part.added':
        if (reasoningSections++ > 0) yield { type: 'reasoning_break' };
        break;
      case 'response.reasoning_summary_text.delta':
      case 'response.reasoning_text.delta':
        if (ev.delta) {
          if (ev.item_id) streamedReasoning.add(ev.item_id);
          liveReasoning += ev.delta;
          yield { type: 'reasoning', text: ev.delta };
        }
        break;
      case 'response.function_call_arguments.delta':
      case 'response.custom_tool_call_input.delta': {
        const id = callIdByItem.get(ev.item_id) ?? ev.call_id ?? ev.item_id;
        if (id && ev.delta) {
          if (!started.has(id)) {
            started.add(id);
            yield { type: 'tool_start', id, name: localName(ev.name ?? '') };
          }
          yield { type: 'tool_args', id, delta: ev.delta };
        }
        break;
      }
      case 'response.output_item.done':
        yield* finishItem(ev.item);
        break;
      case 'response.completed':
      case 'response.done':
      case 'response.incomplete': {
        const r = ev.response ?? {};
        if (r.error || r.status === 'failed') throw fail(r.error, 'The provider reported a failed response');
        if (r.status && !['completed', 'incomplete'].includes(r.status)) throw new ProviderError('STREAM', `The response did not complete (${r.status}).`);
        if (access && type === 'response.done') break;
        completed = !access || type === 'response.completed';
        // Some gateways only deliver the final output here; the others repeat it.
        for (const item of r.output ?? []) yield* finishItem(item, true);
        if (type === 'response.incomplete' || r.status === 'incomplete') {
          const reason = r.incomplete_details?.reason;
          stop = reason === 'content_filter' ? 'filtered' : 'max_tokens';
          detail = reason;
        }
        const u = r.usage;
        if (u) {
          const input = u.input_tokens ?? u.prompt_tokens ?? 0;
          const output = u.output_tokens ?? u.completion_tokens ?? 0;
          yield {
            type: 'usage',
            usage: {
              inputTokens: input,
              outputTokens: output,
              cachedTokens: u.input_tokens_details?.cached_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0,
              reasoningTokens: u.output_tokens_details?.reasoning_tokens ?? 0,
              contextTokens: input + output,
            },
          };
        }
        if (access) {
          if (stop) {
            const reason = detail ? ` (${detail})` : '';
            throw new ProviderError(stop === 'filtered' ? 'REFUSAL' : 'STREAM', `ChatGPT returned an incomplete response${reason}.`, { requestId, retryable: false });
          }
          break events;
        }
        break;
      }
      case 'response.failed':
        throw fail(ev.response?.error, 'The provider reported a failed response');
      case 'error':
        throw fail(ev.error ?? ev, ev.message ?? 'Provider stream error');
      default:
        // Chat-completions style error objects occasionally leak through relays.
        if (ev.error && !ev.type) throw fail(ev.error, 'Provider stream error');
        break;
    }
  }

  if (access && !completed) throw new ProviderError('STREAM', 'The ChatGPT stream ended without response.completed.', { requestId });
  if (!completed && parts.length === 0) throw new ProviderError('STREAM', 'The response stream ended before the model produced anything.');
  // Without a final response, words or a call that were streamed but never finished mean the
  // connection was closed in the middle of the answer.
  if (!completed && (liveText || liveReasoning || [...started].some((id) => !finished.has(id)))) {
    throw new ProviderError('STREAM', 'The response stream ended before the model finished its answer.');
  }
  const hasCalls = parts.some((p) => p.t === 'tool_call');
  yield {
    type: 'done',
    stop: stop ?? (hasCalls ? 'tool_calls' : 'end'),
    detail,
    message: { role: 'assistant', parts, origin: { protocol: 'openai-responses', providerId: req.provider.id, model: req.model.id } },
  };
}

/**
 * What a search the provider ran itself was looking for. OpenAI describes it under `action`
 * (`query`, `queries`, or the page it opened); xAI gives a function-call-like item whose
 * `arguments` are the JSON `{"query": …}`.
 */
function searchTitle(item: any): string {
  const a = item?.action ?? {};
  const fromArgs = typeof item?.arguments === 'string' ? safeJsonParse<{ query?: unknown }>(item.arguments)?.query : undefined;
  return a.query ?? (Array.isArray(a.queries) ? a.queries.join(' · ') : undefined) ?? (typeof fromArgs === 'string' && fromArgs ? fromArgs : undefined) ?? a.url ?? 'web search';
}

async function* stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
  const q = quirksFor(req.provider, req.model.id);
  const key = requireKey(req.provider);
  const candidates = providerUrls(req.provider, 'responses');
  const d = dialectFor(req);
  for (let attempt = 0; ; attempt++) {
    const body = await buildResponsesBody(req, q, d);
    let res: Response;
    try {
      res = await postJson(req, q, candidates, { authorization: `Bearer ${key}` }, body);
    } catch (e) {
      if (e instanceof ProviderError && e.code === 'INVALID_REQUEST' && attempt < 5 && learnFromBadRequest(q, e.message, DROPPABLE, body)) continue;
      throw e;
    }
    yield* parse(res, req);
    return;
  }
}

async function listModels(provider: Provider, settings: Settings): Promise<ModelInfo[]> {
  const key = requireKey(provider);
  let lastErr: unknown;
  for (const url of providerUrls(provider, 'models')) {
    try {
      const data = await getJson<{ data?: any[]; models?: any[] }>({
        url,
        headers: providerHeaders(provider, { authorization: `Bearer ${key}` }),
        dispatcher: dispatcherFor(settings, provider),
      });
      const list = data.data ?? data.models ?? [];
      return list
        .map((m: any): ModelInfo => ({
          id: String(m.id ?? m.slug ?? m.name ?? ''),
          name: m.display_name ?? m.displayName ?? undefined,
          contextWindow: m.context_window ?? m.context_length ?? m.max_context_window ?? undefined,
          maxOutput: m.max_output_tokens ?? m.max_completion_tokens ?? undefined,
          efforts: Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map((x: any) => x.effort ?? x) : undefined,
          defaultEffort: m.default_reasoning_level ?? undefined,
        }))
        .filter((m) => m.id);
    } catch (e) {
      lastErr = e;
      if (!(e instanceof ProviderError && e.code === 'NOT_FOUND')) throw e;
    }
  }
  throw lastErr;
}

export const openaiResponses: ProtocolAdapter = { stream, listModels };

export const chatgptPlan: OfficialProtocolAdapter = {
  async *stream(req, access) {
    const body = await buildResponsesBody(req, { drop: new Set() });
    const res = await officialRequest({
      url: `${CHATGPT_API}/responses`,
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      body,
      signal: req.signal,
      dispatcher: dispatcherFor(req.settings, req.provider),
    }, access);
    yield* parse(res, req, access);
  },
  async listModels(provider, settings, access, signal) {
    const data = await officialJson<{ models?: Array<{ visibility?: string; slug?: string; display_name?: string }> }>({
      url: `${CHATGPT_API}/models`,
      headers: { accept: 'application/json' },
      signal,
      dispatcher: dispatcherFor(settings, provider),
    }, access);
    if (!Array.isArray(data?.models)) throw new ProviderError('INVALID_REQUEST', 'The ChatGPT model catalog did not contain a models list.');
    const models: ModelInfo[] = [];
    for (const model of data.models) {
      if (model?.visibility !== 'list' || typeof model.slug !== 'string' || !model.slug) continue;
      models.push({ id: model.slug, name: typeof model.display_name === 'string' ? model.display_name : undefined });
    }
    return models;
  },
};
