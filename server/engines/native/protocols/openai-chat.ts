import type { ModelFamily, ModelInfo, Provider, Settings } from '../../../../shared/types.ts';
import { OUT_OF_CREDIT, ProviderError, dispatcherFor, getJson, sseEvents, transientStreamError } from '../../../net.ts';
import { detectFamily } from '../../../providers/models.ts';
import { safeJsonParse } from '../../../util.ts';
import { argsText, effectiveEffort, imageDataUrl, missingImageText, parseArgs, postJson, providerHeaders, providerUrls, requireKey } from './common.ts';
import type { ChatContext, ResolvedChatDialect } from './dialects.ts';
import { bareId, chatDialect, mapEffort, sameFamily, sanitizeSchema } from './dialects.ts';
import type { AssistantPart, ModelRequest, ProtocolAdapter, Quirks, StopReason, StreamEvent } from './types.ts';
import { learnFromBadRequest, quirksFor } from './types.ts';

// OpenAI Chat Completions and its vendor dialects.
//
// The request shape is shared; what differs per vendor (reasoning switch and depth, where
// reasoning lives and whether it goes back, token-limit field, extras, built-in search) is
// described in `dialects.ts` and applied here without vendor branches.

/**
 * Fields a strict endpoint may reject. The first name found in the error message is dropped, so
 * names containing another (`enable_thinking` ⊃ `thinking`) come first.
 */
const DROPPABLE = [
  'stream_options',
  'prompt_cache_key',
  'reasoning_effort',
  'reasoning_split',
  'thinking.clear_thinking',
  'thinking.keep',
  'enable_thinking',
  'preserve_thinking',
  'thinking',
  'tool_stream',
  'max_completion_tokens',
  'parallel_tool_calls',
  'reasoning',
  'service_tier',
  'web_search',
];

function deletePath(body: Record<string, unknown>, path: string): void {
  const parts = path.split('.');
  let o: any = body;
  for (let i = 0; i < parts.length - 1; i++) {
    o = o?.[parts[i]];
    if (!o || typeof o !== 'object') return;
  }
  delete o[parts[parts.length - 1]];
}

/**
 * Mistral answers 400 unless tool-call ids are 9 alphanumeric characters (its API error text;
 * unverified in today's docs), so ids written by other models are mapped stably.
 */
export function mistralToolId(id: string): string {
  if (/^[a-zA-Z0-9]{9}$/.test(id)) return id;
  const abc = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let h = 2166136261;
  let out = '';
  for (let round = 0; out.length < 9; round++) {
    for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619) >>> 0;
    h = Math.imul(h ^ (round + 1), 16777619) >>> 0;
    for (let k = 0; k < 3 && out.length < 9; k++) out += abc[(h >>> (k * 8)) % abc.length];
  }
  return out;
}

async function imagePart(path: string, mediaType: string): Promise<unknown> {
  const url = await imageDataUrl(path, mediaType);
  return url === undefined ? { type: 'text', text: missingImageText(path) } : { type: 'image_url', image_url: { url } };
}

async function buildMessages(req: ModelRequest, family: ModelFamily, d: ResolvedChatDialect): Promise<unknown[]> {
  const out: unknown[] = [];
  if (req.system) out.push({ role: 'system', content: req.system });
  const callId = d.replayAs === 'mistral-chunks' ? mistralToolId : (id: string) => id;
  for (const msg of req.history) {
    if (msg.role === 'user') {
      const hasImage = msg.parts.some((p) => p.t === 'image');
      if (!hasImage) {
        out.push({ role: 'user', content: msg.parts.map((p) => (p.t === 'text' ? p.text : '')).join('\n') });
      } else {
        const content: unknown[] = [];
        for (const p of msg.parts) {
          if (p.t === 'text') content.push({ type: 'text', text: p.text });
          else if (req.model.vision !== false) content.push(await imagePart(p.path, p.mediaType));
          else content.push({ type: 'text', text: '[image omitted: this model does not accept images]' });
        }
        out.push({ role: 'user', content });
      }
    } else if (msg.role === 'assistant') {
      const text = msg.parts.filter((p) => p.t === 'text').map((p) => (p as { text: string }).text).join('');
      const reasoningParts = msg.parts.filter((p) => p.t === 'reasoning') as Extract<AssistantPart, { t: 'reasoning' }>[];
      const reasoning = reasoningParts.map((p) => p.text).filter(Boolean).join('\n\n');
      const calls = msg.parts.filter((p) => p.t === 'tool_call') as Extract<AssistantPart, { t: 'tool_call' }>[];
      // An assistant turn with neither text nor calls is invalid for most endpoints.
      if (!text && !calls.length) continue;
      const m: Record<string, unknown> = { role: 'assistant', content: text || (calls.length ? null : '') };
      if (calls.length) {
        m.tool_calls = calls.map((c) => ({ id: callId(c.id), type: 'function', function: { name: c.name, arguments: c.custom ? JSON.stringify({ input: c.input ?? '' }) : JSON.stringify(c.args ?? {}) } }));
      }
      // Reasoning is replayed only to the vendor family that wrote it.
      const own = sameFamily(msg.origin.model, family);
      if (d.replayAs === 'reasoning_content') {
        if (own && reasoning) m.reasoning_content = reasoning;
        // Vendors that reject a tool-call turn without reasoning get an empty one for turns that
        // have none (written by another model, or answered without thinking).
        else if (d.replayPlaceholder && calls.length) m.reasoning_content = '';
        if (own && d.replayEncrypted) {
          const enc = reasoningParts.map((p) => (p.data as { encrypted_content?: string } | undefined)?.encrypted_content).find(Boolean);
          if (enc) m.encrypted_content = enc;
        }
      } else if (d.replayAs === 'mistral-chunks' && own && reasoning) {
        m.content = [{ type: 'thinking', thinking: [{ type: 'text', text: reasoning }] }, ...(text ? [{ type: 'text', text }] : [])];
      }
      out.push(m);
    } else {
      out.push({ role: 'tool', tool_call_id: callId(msg.callId), content: msg.output || '(no output)' });
      if (msg.images?.length && req.model.vision !== false) {
        const content: unknown[] = [{ type: 'text', text: 'Attached image(s) from tool result:' }];
        for (const im of msg.images) content.push(await imagePart(im.path, im.mediaType));
        out.push({ role: 'user', content });
      }
    }
  }
  return mergeToolImageMessages(out);
}

/** Tool-result images must come after *all* tool messages of the same assistant turn. */
function mergeToolImageMessages(msgs: unknown[]): unknown[] {
  const out: any[] = [];
  let deferred: any[] = [];
  for (const m of msgs as any[]) {
    const isToolImage = m.role === 'user' && Array.isArray(m.content) && m.content[0]?.text === 'Attached image(s) from tool result:';
    if (isToolImage) {
      deferred.push(m);
      continue;
    }
    if (m.role !== 'tool' && deferred.length) {
      out.push(...deferred);
      deferred = [];
    }
    out.push(m);
  }
  out.push(...deferred);
  return out;
}

/** Reasoning switch and depth, as the dialect spells them. */
function applyReasoning(body: Record<string, unknown>, d: ResolvedChatDialect, id: string, effort: string | null, off: boolean): void {
  if (d.openRouter) {
    if (effort && !off) body.reasoning = { effort };
    return;
  }
  if (effort !== null && d.thinking !== 'none' && !d.noThinkingSwitch?.test(id) && !(off && d.alwaysThinks?.test(id))) {
    if (d.thinking === 'type') body.thinking = { type: off ? 'disabled' : 'enabled' };
    else if (d.thinking === 'type-adaptive') body.thinking = { type: off ? 'disabled' : 'adaptive' };
    else body.enable_thinking = !off;
  }
  if (effort && !off) {
    const values = d.effortValues?.(id);
    if (values === 'any') body.reasoning_effort = effort;
    else if (values?.length) body.reasoning_effort = mapEffort(effort, values);
  } else if (off) {
    const v = d.offEffort?.(id) ?? (/^gpt[-.]/i.test(id) ? 'none' : null);
    if (v) body.reasoning_effort = v;
  }
}

/** The request body for one attempt; exported for the dialect tests. */
export async function buildChatBody(req: ModelRequest, q: Quirks, family: ModelFamily, d: ResolvedChatDialect): Promise<Record<string, unknown>> {
  const id = bareId(req.model.id);
  const body: Record<string, unknown> = {
    model: req.model.id,
    messages: await buildMessages(req, family, d),
    stream: true,
  };
  if (d.streamUsage) body.stream_options = { include_usage: true };
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.freeform ? { type: 'object', properties: { input: { type: 'string', description: 'The full tool input.' } }, required: ['input'] } : sanitizeSchema(t.parameters, d.schema),
      },
    }));
    body.tool_choice = 'auto';
    if (d.parallelToolCalls) body.parallel_tool_calls = true;
  }

  const effort = effectiveEffort(req);
  const off = effort === 'off' || effort === 'none';
  applyReasoning(body, d, id, effort, off);
  if (d.promptCacheKey) body.prompt_cache_key = req.cacheKey;

  const ctx: ChatContext = { id, effort, off, hasTools: req.tools.length > 0, provider: req.provider };
  d.native?.(body, ctx);
  if (req.webSearch && req.tools.length && d.webSearch && !q.drop.has('web_search')) {
    const ws = d.webSearch(ctx);
    if (ws?.tools?.length) body.tools = [...((body.tools as unknown[]) ?? []), ...ws.tools];
    if (ws?.fields) Object.assign(body, ws.fields);
  }

  const cap = req.maxOutput ?? Number(req.provider.options?.maxOutput || 0);
  if (cap) body[d.maxTokensField === 'max_completion_tokens' && !q.drop.has('max_completion_tokens') ? 'max_completion_tokens' : 'max_tokens'] = cap;
  if (req.fast && req.model.fast) body.service_tier = 'fast';
  // Whatever this endpoint has rejected before stays out.
  for (const f of q.drop) if (f !== 'max_completion_tokens' && f !== 'web_search') deletePath(body, f);
  return body;
}

/**
 * Splits inline `<think>…</think>` blocks (open-weight models, MiniMax without reasoning_split) out of
 * the content stream. They open the answer: a `<think>` after the first words of it is just text
 * (an answer about these tags).
 */
class ThinkSplitter {
  private inThink = false;
  /** Words of the answer were seen outside a think block: no block opens any more. */
  private sawText = false;
  private buf = '';
  push(chunk: string): { text: string; reasoning: string } {
    this.buf += chunk;
    let text = '';
    let reasoning = '';
    for (;;) {
      if (!this.inThink) {
        if (this.sawText) {
          text += this.buf;
          this.buf = '';
          return { text, reasoning };
        }
        const lead = this.buf.length - this.buf.trimStart().length;
        const rest = this.buf.slice(lead);
        if (rest.startsWith('<think>')) {
          text += this.buf.slice(0, lead);
          this.buf = rest.slice('<think>'.length);
          this.inThink = true;
          continue;
        }
        // Only blanks so far, or the beginning of an opening tag: wait for more.
        if (!rest || '<think>'.startsWith(rest)) return { text, reasoning };
        this.sawText = true;
        continue;
      }
      const i = this.buf.indexOf('</think>');
      if (i >= 0) {
        reasoning += this.buf.slice(0, i);
        this.buf = this.buf.slice(i + '</think>'.length);
        this.inThink = false;
        continue;
      }
      // Hold back a possible partial tag at the end of the buffer.
      let keep = 0;
      for (let k = Math.min('</think>'.length - 1, this.buf.length); k > 0; k--) {
        if ('</think>'.startsWith(this.buf.slice(this.buf.length - k))) {
          keep = k;
          break;
        }
      }
      reasoning += this.buf.slice(0, this.buf.length - keep);
      this.buf = this.buf.slice(this.buf.length - keep);
      return { text, reasoning };
    }
  }
  flush(): { text: string; reasoning: string } {
    const rest = this.buf;
    this.buf = '';
    return this.inThink ? { text: '', reasoning: rest } : { text: rest, reasoning: '' };
  }
}

/** Reasoning text of a delta, whichever field the vendor uses. */
function reasoningOf(d: any): string {
  // DeepSeek, Kimi, GLM, Qwen, MiniMax, MiMo, TokenHub, Ark: reasoning_content; StepFun /
  // OpenRouter / vLLM: reasoning; a few relays: thinking.
  const r = d.reasoning_content ?? d.reasoning ?? d.thinking;
  if (typeof r === 'string') return r;
  // OpenRouter's structured form.
  if (Array.isArray(d.reasoning_details)) {
    return d.reasoning_details.map((x: any) => (x?.type === 'reasoning.text' ? (x.text ?? '') : x?.type === 'reasoning.summary' ? (x.summary ?? '') : '')).join('');
  }
  return '';
}

/** Mistral sends `content` as chunks during reasoning: `{type: "thinking", thinking: [TextChunk]}` and `{type: "text"}`. */
function contentChunks(content: unknown[]): { text: string; reasoning: string } {
  let text = '';
  let reasoning = '';
  for (const c of content as any[]) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'thinking') {
      const t = c.thinking;
      reasoning += Array.isArray(t) ? t.map((x: any) => (typeof x === 'string' ? x : (x?.text ?? ''))).join('') : typeof t === 'string' ? t : '';
    } else if (c.type === 'text' && typeof c.text === 'string') text += c.text;
  }
  return { text, reasoning };
}

/** Sources of a vendor's built-in web search, in the shapes Chat Completions dialects use. */
function searchSources(ev: any, d: any): string[] {
  const urls: string[] = [];
  // MiMo: `annotations: [{type: "url_citation", url, title}]` on the message / first delta.
  for (const a of Array.isArray(d?.annotations) ? d.annotations : []) if (a?.type === 'url_citation' && a.url) urls.push(String(a.url));
  // Tencent TokenHub: `search_results: [{url, name}]`.
  for (const s of Array.isArray(d?.search_results) ? d.search_results : []) if (s?.url) urls.push(String(s.url));
  // Zhipu: top-level `web_search: [{link, title}]` on the chunk.
  for (const s of Array.isArray(ev?.web_search) ? ev.web_search : []) if (s?.link) urls.push(String(s.link));
  return urls;
}

function searchEvent(urls: string[], n: number): StreamEvent {
  const hosts = [
    ...new Set(
      urls.map((u) => {
        try {
          return new URL(u).hostname;
        } catch {
          return u;
        }
      }),
    ),
  ];
  // `detail` is shown as an error by the engine, so the sources go into the title.
  return { type: 'server_tool', id: `web_search_${n}`, kind: 'web_search', title: `web search · ${hosts.slice(0, 4).join(', ')}`, status: 'completed' };
}

/** An error object sent inside the stream: classified by its code first, then by unambiguous wording. */
function streamError(error: any): ProviderError {
  const m = typeof error === 'string' ? error : (error?.message ?? JSON.stringify(error));
  const code = typeof error === 'object' && error ? `${error.code ?? ''} ${error.type ?? ''}`.toLowerCase() : '';
  const text = `${code} ${String(m).toLowerCase()}`;
  if (/rate.?limit|too many requests|\b429\b/.test(text)) return new ProviderError('RATE_LIMIT', m);
  if (/context_length|context.{0,20}(length|window)|maximum context|prompt is too long|too many tokens/.test(text)) return new ProviderError('CONTEXT_WINDOW', m);
  // An empty balance stays empty: asking again only delays the message.
  if (OUT_OF_CREDIT.test(text)) return new ProviderError('QUOTA', m);
  return new ProviderError('SERVER', m);
}

async function* parse(res: Response, req: ModelRequest): AsyncGenerator<StreamEvent> {
  let text = '';
  let reasoning = '';
  let encrypted = '';
  type Call = { id: string; name: string; args: string; started: boolean; hasWireId?: boolean };
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  const byIndex = new Map<number, Call[]>();
  const wireIndex = (tc: { index?: number }): number => Number.isSafeInteger(tc.index) ? tc.index! : -1;
  let finish: string | undefined;
  let sawDone = false;
  let sawChunk = false;
  let searches = 0;
  const seenSources = new Set<string>();
  const splitter = new ThinkSplitter();
  let usageEvent: StreamEvent | undefined;

  const onSources = function* (ev: any, d: any): Generator<StreamEvent> {
    const fresh = searchSources(ev, d).filter((u) => !seenSources.has(u));
    if (!fresh.length) return;
    for (const u of fresh) seenSources.add(u);
    yield searchEvent(fresh, searches++);
  };

  const ctype = res.headers.get('content-type') || '';
  if (ctype.includes('application/json')) {
    // A few gateways ignore `stream: true` and answer with a plain completion.
    const j: any = await res.json();
    if (j.error) {
      // An answer that is only an error is asked again for when it reads as passing.
      const e = streamError(j.error);
      if (e.code === 'SERVER' && !transientStreamError(JSON.stringify(j.error))) throw new ProviderError('UNKNOWN', e.message, { retryable: false });
      throw e;
    }
    const m = j.choices?.[0]?.message ?? {};
    yield* onSources(j, m);
    const chunked = Array.isArray(m.content) ? contentChunks(m.content) : { text: typeof m.content === 'string' ? m.content : '', reasoning: '' };
    const inline = new ThinkSplitter();
    const a = inline.push(chunked.text);
    const b = inline.flush();
    reasoning = reasoningOf(m) || chunked.reasoning || a.reasoning + b.reasoning;
    if (reasoning) yield { type: 'reasoning', text: reasoning };
    if (typeof m.encrypted_content === 'string') encrypted = m.encrypted_content;
    text = a.text + b.text;
    if (text) yield { type: 'text', text };
    for (const tc of m.tool_calls ?? []) {
      const args = argsText(tc.function?.arguments);
      const id = tc.id || `call_${Date.now().toString(36)}_${calls.length}`;
      calls.push({ id, name: tc.function?.name ?? '', args, started: true });
      yield { type: 'tool_start', id, name: tc.function?.name ?? '' };
      yield { type: 'tool_args', id, delta: args };
    }
    finish = j.choices?.[0]?.finish_reason;
    if (j.usage) usageEvent = usageFrom(j.usage);
    sawDone = true;
  } else {
    for await (const msg of sseEvents(res, { signal: req.signal })) {
      if (!msg.data) continue;
      if (msg.data === '[DONE]') {
        sawDone = true;
        continue;
      }
      const ev = safeJsonParse<any>(msg.data);
      if (!ev) continue;
      if (ev.error) throw streamError(ev.error);
      sawChunk = true;
      if (ev.usage) usageEvent = usageFrom(ev.usage);
      const choice = ev.choices?.[0];
      const d = choice ? (choice.delta ?? choice.message ?? {}) : undefined;
      yield* onSources(ev, d);
      if (!choice) continue;
      const r = reasoningOf(d);
      if (r) {
        reasoning += r;
        yield { type: 'reasoning', text: r };
      }
      if (typeof d.encrypted_content === 'string') encrypted += d.encrypted_content;
      let content = '';
      if (Array.isArray(d.content)) {
        const chunk = contentChunks(d.content);
        if (chunk.reasoning) {
          reasoning += chunk.reasoning;
          yield { type: 'reasoning', text: chunk.reasoning };
        }
        content = chunk.text;
      } else if (typeof d.content === 'string') content = d.content;
      if (content) {
        const split = splitter.push(content);
        if (split.reasoning) {
          reasoning += split.reasoning;
          yield { type: 'reasoning', text: split.reasoning };
        }
        if (split.text) {
          text += split.text;
          yield { type: 'text', text: split.text };
        }
      }
      if (choice.finish_reason && !['length', 'sensitive', 'content_filter'].includes(finish ?? '')) finish = choice.finish_reason;
      if (!d.tool_calls?.length) continue;
      // Some relays number every parallel call zero. An id wins even before the name
      // arrives. For id-less continuations use the same position within a repeated index.
      const positions = new Map<number, number>();
      const counts = new Map<number, number>();
      for (const tc of d.tool_calls) {
        const wire = wireIndex(tc);
        counts.set(wire, (counts.get(wire) ?? 0) + 1);
      }
      for (const tc of d.tool_calls) {
        const wire = wireIndex(tc);
        const group = byIndex.get(wire) ?? [];
        const pos = positions.get(wire) ?? 0;
        positions.set(wire, pos + 1);
        let call = tc.id ? byId.get(tc.id) : group[pos];
        if (!tc.id && wire === -1 && !group.length && calls.length && !tc.function?.name) {
          if (calls.length !== 1) throw new ProviderError('STREAM', 'Tool arguments arrived without an index or id.');
          call = calls[0];
        }
        if (tc.id && !call && group[pos] && !group[pos].hasWireId && !group[pos].started) call = group[pos];
        if (!tc.id && group.length > 1 && counts.get(wire) !== group.length) {
          // Sequential reuse is unambiguous only after the earlier calls are complete.
          const pending = group.filter((c) => !c.args.trim() || !parseArgs(c.args).ok);
          if (counts.get(wire) !== 1 || pending.length !== 1) throw new ProviderError('STREAM', 'Ambiguous parallel tool call arguments.');
          call = pending[0];
        }
        if (!call) {
          call = { id: tc.id || `call_${Date.now().toString(36)}_${calls.length}`, name: '', args: '', started: false };
          calls.push(call);
          group.push(call);
          byIndex.set(wire, group);
        }
        if (tc.id) {
          call.id = tc.id;
          call.hasWireId = true;
          byId.set(tc.id, call);
        }
        if (tc.function?.name && tc.function.name !== call.name) call.name += tc.function.name;
        if (!call.started && call.name) {
          call.started = true;
          yield { type: 'tool_start', id: call.id, name: call.name };
          if (call.args) yield { type: 'tool_args', id: call.id, delta: call.args };
        }
        const a = argsText(tc.function?.arguments);
        if (a) {
          call.args += a;
          if (call.started) yield { type: 'tool_args', id: call.id, delta: a };
        }
      }
    }
    const tail = splitter.flush();
    if (tail.reasoning) {
      reasoning += tail.reasoning;
      yield { type: 'reasoning', text: tail.reasoning };
    }
    if (tail.text) {
      text += tail.text;
      yield { type: 'text', text: tail.text };
    }
  }

  if (!sawDone && !sawChunk) throw new ProviderError('STREAM', 'The response stream ended before the model produced anything.');
  // Neither `[DONE]` nor a finish reason: the connection was closed in the middle of the answer.
  if (!sawDone && !finish) throw new ProviderError('STREAM', 'The response stream ended before the model finished its answer.');
  // Zhipu ends a response its moderation blocked with `sensitive`, and one that outgrew the
  // context window with `model_context_window_exceeded`.
  if (finish === 'sensitive') finish = 'content_filter';
  if (finish === 'model_context_window_exceeded') throw new ProviderError('CONTEXT_WINDOW', 'The conversation no longer fits in the model context window.');
  // A complete response with nothing in it is not an error of the connection: it is passed on as
  // it is, and the engine asks once more and then says so (the same for every protocol), instead
  // of being retried here six times with a growing wait.
  if (finish && !['stop', 'tool_calls', 'function_call', 'length', 'content_filter', 'eos', 'end_turn'].includes(finish)) {
    // e.g. DeepSeek's `insufficient_system_resource`
    throw new ProviderError('SERVER', `The provider stopped the response: ${finish}`);
  }

  const parts: AssistantPart[] = [];
  if (reasoning || encrypted) parts.push({ t: 'reasoning', text: reasoning, ...(encrypted ? { data: { encrypted_content: encrypted } } : {}) });
  if (text) parts.push({ t: 'text', text });
  for (const c of calls) {
    if (!c.started) yield { type: 'tool_start', id: c.id, name: c.name };
    parts.push({ t: 'tool_call', id: c.id, name: c.name, args: parseArgs(c.args).args, input: c.args });
  }
  if (usageEvent) yield usageEvent;
  const stop: StopReason = finish === 'length' ? 'max_tokens' : finish === 'content_filter' ? 'filtered' : calls.length ? 'tool_calls' : 'end';
  yield { type: 'done', stop, message: { role: 'assistant', parts, origin: { protocol: 'openai-chat', providerId: req.provider.id, model: req.model.id } } };
}

/** Usage in the shapes the dialects report it. */
export function usageFrom(u: any): StreamEvent {
  const input = u.prompt_tokens ?? u.input_tokens ?? 0;
  const answer = u.completion_tokens ?? u.output_tokens ?? 0;
  const pd = u.prompt_tokens_details ?? {};
  const thinking = u.completion_tokens_details?.reasoning_tokens ?? u.output_tokens_details?.reasoning_tokens ?? u.reasoning_tokens ?? 0;
  // Most vendors count thinking inside completion_tokens. xAI counts it apart on this API
  // (prompt + completion + reasoning = total, as its recorded responses show) and bills it as
  // output all the same: the total says which convention an answer follows.
  const apart = thinking > 0 && typeof u.total_tokens === 'number' && u.total_tokens === input + answer + thinking;
  const output = apart ? answer + thinking : answer;
  // xAI also states what the request cost, in ten-billionths of a dollar: its figure beats an estimate.
  const cost = typeof u.cost_in_usd_ticks === 'number' && u.cost_in_usd_ticks >= 0 ? u.cost_in_usd_ticks / 1e10 : undefined;
  return {
    type: 'usage',
    usage: {
      inputTokens: input,
      outputTokens: output,
      ...(cost !== undefined ? { costUsd: cost } : {}),
      // OpenAI, Kimi, GLM, Qwen, MiniMax, MiMo, TokenHub: prompt_tokens_details.cached_tokens;
      // DeepSeek: prompt_cache_hit_tokens; older Moonshot: usage.cached_tokens.
      cachedTokens: pd.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cached_tokens ?? u.input_tokens_details?.cached_tokens ?? 0,
      // Kimi: prompt_tokens_details.cache_write_tokens; Qwen explicit cache: cache_creation(_input_tokens).
      cacheWriteTokens: pd.cache_write_tokens ?? pd.cache_creation_input_tokens ?? pd.cache_creation?.cache_creation_input_tokens ?? undefined,
      reasoningTokens: thinking,
      contextTokens: input + output,
    },
  };
}

async function* stream(req: ModelRequest): AsyncGenerator<StreamEvent> {
  const q = quirksFor(req.provider, req.model.id);
  const key = requireKey(req.provider);
  const family = req.model.family ?? detectFamily(bareId(req.model.id));
  const d = chatDialect(family, req.provider);
  const candidates = providerUrls(req.provider, 'chat/completions');
  for (let attempt = 0; ; attempt++) {
    const body = await buildChatBody(req, q, family, d);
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
          id: String(m.id ?? m.name ?? m.model ?? ''),
          name: typeof m.name === 'string' && m.id && m.name !== m.id ? m.name : (m.display_name ?? undefined),
          contextWindow: m.context_length ?? m.context_window ?? m.max_context_size ?? undefined,
          maxOutput: m.top_provider?.max_completion_tokens ?? m.max_output_tokens ?? undefined,
          vision: Array.isArray(m.architecture?.input_modalities) ? m.architecture.input_modalities.includes('image') : undefined,
        }))
        .filter((m) => m.id);
    } catch (e) {
      lastErr = e;
      if (!(e instanceof ProviderError && e.code === 'NOT_FOUND')) throw e;
    }
  }
  throw lastErr;
}

export const openaiChat: ProtocolAdapter = { stream, listModels };
