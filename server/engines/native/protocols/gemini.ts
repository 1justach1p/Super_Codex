import type { ModelInfo, Provider, Settings } from '../../../../shared/types.ts';
import { ProviderError, dispatcherFor, errorFromResponse, getJson, httpRequest, sseEvents } from '../../../net.ts';
import { safeJsonParse } from '../../../util.ts';
import { effectiveEffort, imageBase64, missingImageText, parseArgs, providerHeaders, requestUrl, requireBase, requireKey } from './common.ts';
import { officialJson, officialRequest, redactOfficialToken } from './official.ts';
import type { OfficialAccess, OfficialProtocolAdapter } from './official.ts';
import type { AssistantMsg, AssistantPart, ModelRequest, ProtocolAdapter, Quirks, StopReason, StreamEvent } from './types.ts';
import { learnFromBadRequest, quirksFor } from './types.ts';
import { bareId } from './dialects.ts';

// Google Gemini, two native surfaces:
//
//   Interactions API  (POST /v1beta/interactions) — the current API. Run stateless
//     (`store: false`): the whole step list is resent each turn and `thought` steps are
//     returned exactly as received, signatures included.
//   generateContent   (POST /v1beta/models/{model}:streamGenerateContent) — the classic API
//     that Gemini-compatible gateways implement. Thought signatures ride on parts.

const DROPPABLE = ['thinking_summaries', 'thinking_level', 'thinkingConfig', 'parametersJsonSchema', 'service_tier', 'store'];
const GEMINI_DEVELOPER_API = 'https://generativelanguage.googleapis.com/v1beta';

/** Accepted by the API in place of a signature for function calls that Gemini did not produce itself. */
const FOREIGN_CALL_SIGNATURE = 'context_engineering_is_the_way_to_go';

// ───────────────────────────── errors ─────────────────────────────

/** "34.074824224s", "60s", "900ms" → milliseconds. */
function durationMs(v: unknown): number | undefined {
  if (typeof v !== 'string' || !/^\d+(?:\.\d+)?m?s$/.test(v)) return undefined;
  const n = Number.parseFloat(v);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.ceil(v.endsWith('ms') ? n : n * 1000);
}

/** A wait the service asks for beyond this is not a pause, it is being locked out (Gemini CLI: five minutes). */
const MAX_WAIT_MS = 300_000;

/**
 * Google answers "you exceeded your quota" (429) both for a limit that resets in half a minute
 * and for one that resets tomorrow, and says which in the error's details — not in the status,
 * and not in a Retry-After header. Read the way Gemini CLI reads them (its googleQuotaErrors.ts):
 *
 *   - a quota named `…PerDay…` / `…Daily…`, `limit: 0`, exhausted capacity → nothing to wait for;
 *   - a `RetryInfo` delay, or "Please retry in 34s" in the message → wait exactly that long;
 *   - a per-minute quota without a stated delay → wait a minute;
 *   - anything else on 429 / 499 / 503 → a passing limit, retried with the usual back-off.
 */
export function refineGoogleError(err: ProviderError): ProviderError {
  const status = err.status ?? 0;
  if (![429, 499, 503].includes(status) || !err.body) return err;
  const g = safeJsonParse<{ error?: { message?: string; details?: any[] } }>(err.body)?.error;
  const message = typeof g?.message === 'string' && g.message ? g.message : err.message;
  const details = Array.isArray(g?.details) ? g.details : [];
  const of = (type: string) => details.find((d) => typeof d?.['@type'] === 'string' && d['@type'].endsWith(type));
  const terminal = (text = message) => new ProviderError('QUOTA', text, { status, body: err.body, retryable: false });
  const wait = (ms: number | undefined) => (ms !== undefined && ms > MAX_WAIT_MS ? terminal() : new ProviderError('RATE_LIMIT', message, { status, body: err.body, retryAfterMs: ms ?? err.retryAfterMs }));

  if (/limit:\s*0(?!\d|\.\d)/i.test(message)) return terminal();
  const quotaIds: string[] = (of('QuotaFailure')?.violations ?? []).map((v: any) => String(v?.quotaId ?? ''));
  if (quotaIds.some((q) => /PerDay|Daily/.test(q))) return terminal('You have exhausted your daily quota on this model.');
  const reason = String(of('ErrorInfo')?.reason ?? '');
  if (/MODEL_CAPACITY_EXHAUSTED|MODEL_CAPACITY_EXCEEDED|INSUFFICIENT_G1_CREDITS_BALANCE|QUOTA_EXHAUSTED/.test(reason)) return terminal();
  const stated = durationMs(of('RetryInfo')?.retryDelay) ?? durationMs(/Please retry in ([0-9.]+(?:ms|s))/.exec(message)?.[1]);
  if (stated !== undefined) return wait(stated);
  if (quotaIds.some((q) => /PerMinute/.test(q))) return wait(60_000);
  if (/exhausted your capacity|capacity exceeded/i.test(message)) return terminal();
  if (status === 429) return wait(undefined);
  // 499 (CANCELLED) is not a fault of the request either: back off and retry like a 503.
  if (status === 499 && !err.retryable) return new ProviderError('SERVER', message, { status, body: err.body, retryAfterMs: err.retryAfterMs });
  return err;
}

async function googleError(res: Response): Promise<ProviderError> {
  return refineGoogleError(await errorFromResponse(res));
}

// ───────────────────────────── tool calls streamed in pieces ─────────────────────────────

/** `$.a.b[0]['c d']` → ['a', 'b', 0, 'c d'] */
function pathOf(jsonPath: string): (string | number)[] {
  const out: (string | number)[] = [];
  if (!jsonPath.startsWith('$')) return [];
  // Consume the entire path: skipping an unsupported component writes to a different key.
  const re = /\.([^.[\]]+)|\[(\d+)\]|\['([^']*)'\]|\["([^"]*)"\]/y;
  re.lastIndex = 1;
  while (re.lastIndex < jsonPath.length) {
    const m = re.exec(jsonPath);
    if (!m || out.length >= 128) return [];
    const key = m[2] !== undefined ? Number(m[2]) : (m[1] ?? m[3] ?? m[4]);
    if (typeof key === 'number' ? !Number.isSafeInteger(key) || key > 100_000 : ['__proto__', 'prototype', 'constructor'].includes(key)) return [];
    out.push(key);
  }
  return out;
}

/**
 * One piece of a streamed argument (Gemini 3): `{ jsonPath: "$.location", stringValue: "Bos" }`.
 * Strings arrive in several pieces that are joined; numbers, booleans and nulls arrive whole.
 */
export function applyPartialArg(args: Record<string, unknown>, piece: any): boolean {
  const path = pathOf(String(piece?.jsonPath ?? ''));
  if (!path.length || typeof path[0] === 'number') return false;
  let at: any = args;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    const array = typeof path[i + 1] === 'number';
    if (!Object.hasOwn(at, key)) at[key] = array ? [] : {};
    else if (!at[key] || typeof at[key] !== 'object' || Array.isArray(at[key]) !== array) return false;
    at = at[key];
  }
  const last = path[path.length - 1];
  if (Object.hasOwn(at, last) && !(typeof piece.stringValue === 'string' && typeof at[last] === 'string')) return false;
  if (typeof piece.stringValue === 'string') at[last] = (Object.hasOwn(at, last) ? at[last] : '') + piece.stringValue;
  else if (Number.isFinite(piece.numberValue)) at[last] = piece.numberValue;
  else if (typeof piece.boolValue === 'boolean') at[last] = piece.boolValue;
  else if (Object.hasOwn(piece, 'nullValue')) at[last] = null;
  else return false;
  return true;
}

function apiRoot(provider: Provider): string {
  return requireBase(provider).replace(/\/+$/, '').replace(/\/v1(beta)?$/i, '') + '/v1beta';
}

function isOfficial(provider: Provider): boolean {
  try {
    return new URL(provider.baseUrl ?? '').hostname.endsWith('googleapis.com');
  } catch {
    return false;
  }
}

function headers(provider: Provider, stream = false): Record<string, string> {
  const key = requireKey(provider);
  return providerHeaders(provider, { 'content-type': 'application/json', 'x-goog-api-key': key, ...(stream ? { accept: 'text/event-stream' } : {}) });
}

function quotaProjectHeaders(access: OfficialAccess): Record<string, string> {
  return access.project ? { 'x-goog-user-project': access.project } : {};
}

/**
 * Thought signatures (and thought steps) only validate on the model that wrote them: turns from
 * another Gemini model (2.5 before 3, say) are replayed without them.
 */
function sameSource(msg: AssistantMsg, req: ModelRequest): boolean {
  return msg.origin.protocol === 'gemini' && bareId(msg.origin.model) === bareId(req.model.id);
}

/**
 * `generateContent` is the default everywhere: it is what Gemini CLI itself speaks, and its
 * request shapes are checked against Google's live schema validation
 * (`scripts/check-gemini-schema.ts`). The newer, stateful Interactions API is used when the
 * provider asks for it, and given up for the rest of the run if the endpoint will not take it.
 */
function usesInteractions(provider: Provider, q: Quirks): boolean {
  if (q.drop.has('interactions')) return false;
  return provider.options?.geminiApi === 'interactions';
}

// ───────────────────────────── Interactions API ─────────────────────────────

async function interactionImage(path: string, mediaType: string): Promise<unknown> {
  const data = await imageBase64(path);
  return data === undefined ? { type: 'text', text: missingImageText(path) } : { type: 'image', data, mime_type: mediaType };
}

async function interactionSteps(req: ModelRequest): Promise<unknown[]> {
  const steps: unknown[] = [];
  for (const msg of req.history) {
    if (msg.role === 'user') {
      const content: unknown[] = [];
      for (const p of msg.parts) {
        // An empty text part (an image sent without words) is rejected.
        if (p.t === 'text') {
          if (p.text) content.push({ type: 'text', text: p.text });
        } else content.push(await interactionImage(p.path, p.mediaType));
      }
      if (content.length) steps.push({ type: 'user_input', content });
    } else if (msg.role === 'assistant') {
      const native = sameSource(msg, req);
      for (const p of msg.parts) {
        if (p.t === 'reasoning') {
          const d = p.data as { api?: string; step?: unknown } | undefined;
          // Thought steps must be resent exactly as received.
          if (native && d?.api === 'interactions' && d.step) steps.push(d.step);
        } else if (p.t === 'text') {
          if (p.text) steps.push({ type: 'model_output', content: [{ type: 'text', text: p.text }] });
        } else if (p.t === 'tool_call') {
          steps.push({ type: 'function_call', id: p.id, name: p.name, arguments: p.custom ? { input: p.input ?? '' } : (p.args ?? {}) });
        } else if (p.t === 'opaque') {
          const d = p.data as { api?: string; step?: unknown } | undefined;
          if (native && d?.api === 'interactions' && d.step) steps.push(d.step);
        }
      }
    } else {
      let result: unknown = msg.output || '(no output)';
      if (msg.images?.length) {
        const parts: unknown[] = [{ type: 'text', text: msg.output || '(no output)' }];
        for (const im of msg.images) parts.push(await interactionImage(im.path, im.mediaType));
        result = parts;
      }
      steps.push({ type: 'function_result', call_id: msg.callId, name: msg.name, result, is_error: msg.isError || undefined });
    }
  }
  return steps;
}

async function* streamInteractions(req: ModelRequest, q: Quirks, sent: { body?: unknown }): AsyncGenerator<StreamEvent> {
  const body: Record<string, unknown> = {
    model: req.model.id,
    input: await interactionSteps(req),
    system_instruction: req.system,
    stream: true,
  };
  sent.body = body;
  if (!q.drop.has('store')) body.store = false;
  if (req.tools.length) {
    const tools: unknown[] = req.tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.freeform ? { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } : t.parameters,
    }));
    if (req.webSearch && isOfficial(req.provider)) tools.push({ type: 'google_search' });
    body.tools = tools;
  }
  const gen: Record<string, unknown> = {};
  const effort = effectiveEffort(req);
  if (effort && effort !== 'off' && effort !== 'none' && !q.drop.has('thinking_level')) gen.thinking_level = effort;
  if (!q.drop.has('thinking_summaries') && req.purpose !== 'title') gen.thinking_summaries = 'auto';
  const cap = req.maxOutput ?? Number(req.provider.options?.maxOutput || 0);
  if (cap) gen.max_output_tokens = cap;
  if (Object.keys(gen).length) body.generation_config = gen;
  if (req.fast && req.model.fast && !q.drop.has('service_tier')) body.service_tier = 'priority';

  const res = await httpRequest({
    url: requestUrl(req.provider, `${apiRoot(req.provider)}/interactions`),
    headers: headers(req.provider, true),
    body,
    signal: req.signal,
    dispatcher: dispatcherFor(req.settings, req.provider),
  });
  if (!res.ok) throw await googleError(res);

  interface StepState {
    type: string;
    text: string;
    summary: string;
    signature?: string;
    id?: string;
    name?: string;
    args: string;
    argsObj?: Record<string, unknown>;
    raw: any;
    started?: boolean;
  }
  const steps: StepState[] = [];
  let status: string | undefined;
  let completed = false;
  let thoughts = 0;
  let usage: any;

  for await (const msg of sseEvents(res, { signal: req.signal })) {
    if (!msg.data || msg.data === '[DONE]') continue;
    const ev = safeJsonParse<any>(msg.data);
    if (!ev) continue;
    const type: string = ev.event_type ?? msg.event ?? '';
    switch (type) {
      case 'step.start': {
        const s = ev.step ?? {};
        const st: StepState = { type: s.type, text: '', summary: '', args: '', raw: s };
        steps[ev.index] = st;
        if (s.type === 'function_call') {
          st.id = s.id;
          st.name = s.name;
          if (s.arguments && typeof s.arguments === 'object' && Object.keys(s.arguments).length) st.argsObj = s.arguments;
          if (st.id && st.name) {
            st.started = true;
            yield { type: 'tool_start', id: st.id, name: st.name };
            if (st.argsObj) yield { type: 'tool_args', id: st.id, delta: JSON.stringify(st.argsObj) };
          }
        } else if (s.type === 'thought') {
          st.signature = s.signature;
          if (thoughts++ > 0) yield { type: 'reasoning_break' };
          for (const c of s.summary ?? []) {
            if (c.type === 'text' && c.text) {
              st.summary += c.text;
              yield { type: 'reasoning', text: c.text };
            }
          }
        } else if (s.type === 'model_output') {
          for (const c of s.content ?? []) {
            if (c.type === 'text' && c.text) {
              st.text += c.text;
              yield { type: 'text', text: c.text };
            }
          }
        } else if (s.type === 'google_search_call') {
          yield { type: 'server_tool', id: s.id ?? `gs_${ev.index}`, kind: 'web_search', title: (s.arguments?.queries ?? []).join(' · ') || 'Google Search', status: 'running' };
        } else if (s.type === 'google_search_result') {
          yield { type: 'server_tool', id: s.call_id ?? `gs_${ev.index}`, kind: 'web_search', title: '', status: 'completed' };
        }
        break;
      }
      case 'step.delta': {
        const st = steps[ev.index];
        const d = ev.delta ?? {};
        if (!st) break;
        if (d.type === 'text' && d.text) {
          st.text += d.text;
          yield { type: 'text', text: d.text };
        } else if (d.type === 'thought_summary') {
          const t = d.content?.text ?? '';
          if (t) {
            st.summary += t;
            yield { type: 'reasoning', text: t };
          }
        } else if (d.type === 'thought_signature') {
          st.signature = d.signature;
        } else if (d.type === 'arguments_delta' && d.arguments) {
          st.args += d.arguments;
          if (st.id) {
            if (!st.started) {
              st.started = true;
              yield { type: 'tool_start', id: st.id, name: st.name ?? '' };
            }
            yield { type: 'tool_args', id: st.id, delta: d.arguments };
          }
        }
        break;
      }
      case 'interaction.status_update':
        status = ev.status;
        if (ev.usage) usage = ev.usage;
        if (ev.status === 'failed') throw new ProviderError('SERVER', 'Gemini reported a failed interaction.');
        break;
      case 'interaction.completed':
        completed = true;
        status = ev.interaction?.status ?? status;
        usage = ev.interaction?.usage ?? usage;
        if (status === 'failed') {
          const e = ev.interaction?.errors?.[0];
          throw new ProviderError('SERVER', e?.message ?? 'Gemini reported a failed interaction.');
        }
        break;
      case 'error': {
        const m = ev.error?.message ?? 'Gemini stream error';
        const code = String(ev.error?.code ?? '').toLowerCase();
        throw new ProviderError(/resource_exhausted|429|rate/.test(code) ? 'RATE_LIMIT' : /invalid|400/.test(code) ? 'INVALID_REQUEST' : 'SERVER', m);
      }
      default:
        if (ev.usage) usage = ev.usage;
        break;
    }
  }

  if (!completed || (status && !['completed', 'requires_action', 'incomplete'].includes(status))) {
    throw new ProviderError('STREAM', 'The interaction ended before the model finished.');
  }
  const parts: AssistantPart[] = [];
  for (const st of steps) {
    if (!st) continue;
    if (st.type === 'thought') {
      const step: Record<string, unknown> = { type: 'thought' };
      if (st.signature) step.signature = st.signature;
      if (st.summary) step.summary = [{ type: 'text', text: st.summary }];
      parts.push({ t: 'reasoning', text: st.summary, data: { api: 'interactions', step } });
    } else if (st.type === 'model_output') {
      if (st.text) parts.push({ t: 'text', text: st.text });
    } else if (st.type === 'function_call') {
      const args = st.argsObj ?? parseArgs(st.args).args;
      const id = st.id ?? `call_${parts.length}_${Date.now().toString(36)}`;
      if (!st.started) yield { type: 'tool_start', id, name: st.name ?? '' };
      parts.push({ t: 'tool_call', id, name: st.name ?? '', args });
    } else if (/_call$|_result$/.test(st.type ?? '')) {
      // Built-in tool steps carry signatures and are echoed back verbatim.
      parts.push({ t: 'opaque', data: { api: 'interactions', step: st.raw } });
    }
  }
  if (usage) {
    const input = usage.total_input_tokens ?? 0;
    const output = (usage.total_output_tokens ?? 0) + (usage.total_thought_tokens ?? 0);
    yield { type: 'usage', usage: { inputTokens: input, outputTokens: output, cachedTokens: usage.total_cached_tokens ?? 0, reasoningTokens: usage.total_thought_tokens ?? 0, contextTokens: input + output } };
  }
  const stop: StopReason = status === 'incomplete' ? 'max_tokens' : parts.some((p) => p.t === 'tool_call') ? 'tool_calls' : 'end';
  yield { type: 'done', stop, message: { role: 'assistant', parts, origin: { protocol: 'gemini', providerId: req.provider.id, model: req.model.id } } };
}

// ───────────────────────────── generateContent ─────────────────────────────

/** Reduce a JSON Schema to the OpenAPI subset older endpoints accept in `parameters`. */
function simplifySchema(s: any): any {
  if (!s || typeof s !== 'object') return s;
  if (Array.isArray(s)) return s.map(simplifySchema);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (['additionalProperties', '$schema', 'default', 'examples', 'title', '$id', 'const', 'exclusiveMinimum', 'exclusiveMaximum'].includes(k)) continue;
    if (k === 'type' && Array.isArray(v)) {
      const t = v.filter((x) => x !== 'null');
      out.type = t[0] ?? 'string';
      if (v.includes('null')) out.nullable = true;
      continue;
    }
    // `properties` maps names to schemas: a parameter may well be called `title` or `default`.
    out[k] = k === 'properties' && v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).map(([n, x]) => [n, simplifySchema(x)])) : simplifySchema(v);
  }
  return out;
}

async function generateContents(req: ModelRequest, needsSignature: boolean): Promise<unknown[]> {
  const contents: { role: string; parts: unknown[] }[] = [];
  const wireCallIds = new Map<string, string>();
  const push = (role: string, parts: unknown[]) => {
    if (!parts.length) return;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  };
  const image = async (path: string, mediaType: string) => {
    const data = await imageBase64(path);
    return data === undefined ? { text: missingImageText(path) } : { inlineData: { mimeType: mediaType, data } };
  };
  for (const msg of req.history) {
    if (msg.role === 'user') {
      const parts: unknown[] = [];
      for (const p of msg.parts) {
        // An empty text part (an image sent without words) is rejected ("required oneof field 'data'").
        if (p.t === 'text') {
          if (p.text) parts.push({ text: p.text });
        } else parts.push(await image(p.path, p.mediaType));
      }
      push('user', parts);
    } else if (msg.role === 'assistant') {
      const native = sameSource(msg, req);
      const parts: unknown[] = [];
      let firstCall = true;
      for (const p of msg.parts) {
        const d = (p as { data?: { api?: string; thoughtSignature?: string; wireCallId?: string } }).data;
        const sig = native && d?.api === 'generate' ? d.thoughtSignature : undefined;
        if (p.t === 'text') {
          if (p.text) parts.push(sig ? { text: p.text, thoughtSignature: sig } : { text: p.text });
        } else if (p.t === 'tool_call') {
          const id = req.provider.officialAccount === 'gemini' && native && d?.api === 'generate' ? d.wireCallId : undefined;
          if (id) wireCallIds.set(p.id, id);
          const part: Record<string, unknown> = { functionCall: { name: p.name, args: p.custom ? { input: p.input ?? '' } : (p.args ?? {}), ...(id ? { id } : {}) } };
          // The first call of each step must carry a signature on thinking models.
          if (sig) part.thoughtSignature = sig;
          else if (needsSignature && firstCall) part.thoughtSignature = FOREIGN_CALL_SIGNATURE;
          firstCall = false;
          parts.push(part);
        }
      }
      push('model', parts);
    } else {
      const response = msg.isError ? { error: msg.output || 'error' } : { output: msg.output || '(no output)' };
      const id = wireCallIds.get(msg.callId);
      const parts: unknown[] = [{ functionResponse: { name: msg.name, response, ...(id ? { id } : {}) } }];
      for (const im of msg.images ?? []) parts.push(await image(im.path, im.mediaType));
      push('user', parts);
    }
  }
  return contents;
}

const THINKING_BUDGETS: Record<string, number> = { minimal: 512, low: 2048, medium: 8192, high: 24_576, xhigh: 32_768, max: 32_768 };

async function* streamGenerate(req: ModelRequest, q: Quirks, sent: { body?: unknown }, access?: OfficialAccess): AsyncGenerator<StreamEvent> {
  const id = req.model.id.replace(/^models\//, '');
  const legacyThinking = /gemini-2\.5/.test(id);
  const thinking = /gemini-(2\.5|[3-9])/.test(id);
  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: req.system }] },
    contents: await generateContents(req, thinking && !legacyThinking),
  };
  sent.body = body;
  if (req.tools.length) {
    const useJsonSchema = !q.drop.has('parametersJsonSchema');
    body.tools = [
      {
        functionDeclarations: req.tools.map((t) => {
          const schema = t.freeform ? { type: 'object', properties: { input: { type: 'string' } }, required: ['input'] } : t.parameters;
          return useJsonSchema ? { name: t.name, description: t.description, parametersJsonSchema: schema } : { name: t.name, description: t.description, parameters: simplifySchema(schema) };
        }),
      },
    ];
  }
  const gen: Record<string, unknown> = {};
  const effort = effectiveEffort(req);
  if (thinking && !q.drop.has('thinkingConfig')) {
    const tc: Record<string, unknown> = { includeThoughts: req.purpose !== 'title' };
    if (effort && effort !== 'off' && effort !== 'none') {
      if (legacyThinking) tc.thinkingBudget = THINKING_BUDGETS[effort] ?? 8192;
      else tc.thinkingLevel = effort;
    } else if (legacyThinking && (effort === 'off' || effort === 'none')) tc.thinkingBudget = 0;
    gen.thinkingConfig = tc;
  }
  const cap = req.maxOutput ?? Number(req.provider.options?.maxOutput || 0);
  if (cap) gen.maxOutputTokens = cap;
  if (Object.keys(gen).length) body.generationConfig = gen;

  const endpoint = `/models/${encodeURIComponent(id)}:streamGenerateContent?alt=sse`;
  const request = {
    url: access ? `${GEMINI_DEVELOPER_API}${endpoint}` : requestUrl(req.provider, `${apiRoot(req.provider)}${endpoint}`),
    headers: access ? { ...quotaProjectHeaders(access), 'content-type': 'application/json', accept: 'text/event-stream' } : headers(req.provider, true),
    body,
    signal: req.signal,
    dispatcher: dispatcherFor(req.settings, req.provider),
  };
  const res = access ? await officialRequest(request, access) : await httpRequest(request);
  if (!res.ok) throw await googleError(res);

  const parts: AssistantPart[] = [];
  let text = '';
  let textSig: string | undefined;
  let reasoning = '';
  let finish: string | undefined;
  let usage: any;
  let n = 0;
  let sawAny = false;
  const flushText = () => {
    if (!text) return;
    parts.push({ t: 'text', text, ...(textSig ? { data: { api: 'generate', thoughtSignature: textSig } } : {}) } as AssistantPart);
    text = '';
    textSig = undefined;
  };
  /** A call whose arguments are still arriving in pieces. */
  let open: { id: string; name: string; args: Record<string, unknown>; signature?: string; wireCallId?: string } | undefined;
  const unfinished = new Set<string>();
  /** The call is complete: tell the transcript its arguments and keep it. */
  const close = (): StreamEvent[] => {
    if (!open) return [];
    const c = open;
    open = undefined;
    const data = c.signature || c.wireCallId ? { api: 'generate', thoughtSignature: c.signature, ...(c.wireCallId ? { wireCallId: c.wireCallId } : {}) } : undefined;
    parts.push({ t: 'tool_call', id: c.id, name: c.name, args: c.args, data });
    return [{ type: 'tool_args', id: c.id, delta: JSON.stringify(c.args) }];
  };

  for await (const msg of sseEvents(res, { signal: req.signal, redactTrace: access && redactOfficialToken(access) })) {
    if (!msg.data || msg.data === '[DONE]') continue;
    const ev = safeJsonParse<any>(msg.data);
    if (!ev) {
      if (open) throw new ProviderError('STREAM', 'Invalid data inside a streamed tool call.');
      continue;
    }
    if (ev.error) throw new ProviderError(ev.error.code === 429 ? 'RATE_LIMIT' : 'SERVER', ev.error.message ?? 'Gemini stream error');
    sawAny = true;
    if (ev.usageMetadata) usage = ev.usageMetadata;
    const cand = ev.candidates?.[0];
    if (!cand) {
      if (ev.promptFeedback?.blockReason) {
        finish = 'SAFETY';
        break;
      }
      continue;
    }
    for (const p of cand.content?.parts ?? []) {
      if (p.functionCall) {
        const fc = p.functionCall;
        // Gemini 3 can send a call in pieces: its name (`willContinue`), then pieces of each
        // argument (`partialArgs`), then an empty marker. Seen in recorded API output.
        if (fc.name) {
          if (open) throw new ProviderError('STREAM', 'The next call started before the previous one finished.');
          flushText();
          const id = fc.id || `call_${Date.now().toString(36)}_${n++}`;
          if (fc.args != null && (typeof fc.args !== 'object' || Array.isArray(fc.args))) throw new ProviderError('STREAM', 'Invalid Gemini tool arguments.');
          open = { id, name: fc.name, args: { ...fc.args }, signature: p.thoughtSignature, wireCallId: fc.id };
          yield { type: 'tool_start', id, name: fc.name };
        } else if (!open || (fc.id && open.wireCallId && fc.id !== open.wireCallId)) {
          throw new ProviderError('STREAM', 'Unexpected Gemini tool call continuation.');
        }
        open.wireCallId ??= fc.id;
        if (fc.partialArgs != null && !Array.isArray(fc.partialArgs)) throw new ProviderError('STREAM', 'Invalid Gemini argument fragments.');
        for (const piece of fc.partialArgs ?? []) {
          if (!applyPartialArg(open.args, piece)) throw new ProviderError('STREAM', 'Invalid Gemini argument fragment.');
          if (piece.willContinue) unfinished.add(piece.jsonPath);
          else unfinished.delete(piece.jsonPath);
        }
        if (!fc.willContinue && !unfinished.size) yield* close();
      } else if (typeof p.text === 'string') {
        if (p.thought) {
          reasoning += p.text;
          if (p.text) yield { type: 'reasoning', text: p.text };
        } else {
          text += p.text;
          if (p.thoughtSignature) textSig = p.thoughtSignature;
          if (p.text) yield { type: 'text', text: p.text };
        }
      } else if (p.thoughtSignature && !textSig) {
        textSig = p.thoughtSignature;
      }
    }
    if (cand.finishReason) finish = cand.finishReason;
  }
  // Even apparently valid JSON can be a prefix of a longer write. Only an explicitly
  // stopped/filtered response can carry a partial call, which the engine will not run.
  const filtered = !!finish && /SAFETY|RECITATION|BLOCKLIST|PROHIBITED|SPII/.test(finish);
  if (open && finish !== 'MAX_TOKENS' && !filtered) throw new ProviderError('STREAM', 'The response ended inside a tool call.');
  yield* close();
  flushText();
  if (reasoning) parts.unshift({ t: 'reasoning', text: reasoning });
  if (!sawAny) throw new ProviderError('STREAM', 'The response stream ended before the model produced anything.');
  const called = parts.some((p) => p.t === 'tool_call');
  if (finish === 'MALFORMED_FUNCTION_CALL' || finish === 'UNEXPECTED_TOOL_CALL') throw new ProviderError('SERVER', `Gemini produced an invalid tool call (${finish}).`);
  if (!finish && (called || ((access || isOfficial(req.provider)) && parts.some((p) => p.t === 'text')))) throw new ProviderError('STREAM', 'The response ended without a finish reason.');
  if (called && finish !== 'STOP' && finish !== 'MAX_TOKENS' && !filtered) throw new ProviderError('STREAM', `Unexpected Gemini tool call finish reason: ${finish}.`);

  if (usage) {
    const input = usage.promptTokenCount ?? 0;
    const output = (usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0);
    yield { type: 'usage', usage: { inputTokens: input, outputTokens: output, cachedTokens: usage.cachedContentTokenCount ?? 0, reasoningTokens: usage.thoughtsTokenCount ?? 0, contextTokens: input + output } };
  }
  const stop: StopReason = finish === 'MAX_TOKENS' ? 'max_tokens' : filtered ? 'filtered' : called ? 'tool_calls' : 'end';
  yield { type: 'done', stop, detail: stop === 'filtered' ? finish : undefined, message: { role: 'assistant', parts, origin: { protocol: 'gemini', providerId: req.provider.id, model: req.model.id } } };
}

async function* stream(req: ModelRequest, access?: OfficialAccess): AsyncGenerator<StreamEvent> {
  const q = quirksFor(req.provider, req.model.id);
  const pq = quirksFor(req.provider);
  for (let attempt = 0; ; attempt++) {
    const interactions = !access && usesInteractions(req.provider, pq);
    let yielded = false;
    const sent: { body?: unknown } = {};
    try {
      const gen = interactions ? streamInteractions(req, q, sent) : streamGenerate(req, q, sent, access);
      for await (const ev of gen) {
        yielded = true;
        yield ev;
      }
      return;
    } catch (e) {
      const err = access && e instanceof ProviderError ? refineGoogleError(e) : e;
      if (!yielded && err instanceof ProviderError && attempt < 5) {
        if (err.code === 'INVALID_REQUEST' && learnFromBadRequest(q, err.message, DROPPABLE, sent.body)) continue;
        // An endpoint without the Interactions API, or one that refuses the request as it
        // stands, is asked again the generateContent way.
        if ((err.code === 'NOT_FOUND' || err.code === 'INVALID_REQUEST') && interactions) {
          pq.drop.add('interactions');
          continue;
        }
      }
      throw err;
    }
  }
}

interface GeminiModelList {
  models?: { name?: string; displayName?: string; description?: string; inputTokenLimit?: number; outputTokenLimit?: number; supportedGenerationMethods?: string[] }[];
  nextPageToken?: string;
}

async function listModels(provider: Provider, settings: Settings, access?: OfficialAccess, signal?: AbortSignal): Promise<ModelInfo[]> {
  const out: ModelInfo[] = [];
  const generationMethod = access ? /^(?:stream)?generateContent$/i : /generateContent|interactions/i;
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page++) {
    const endpoint = `/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`;
    const request = {
      url: access ? `${GEMINI_DEVELOPER_API}${endpoint}` : requestUrl(provider, `${apiRoot(provider)}${endpoint}`, 'models'),
      headers: access ? quotaProjectHeaders(access) : headers(provider),
      dispatcher: dispatcherFor(settings, provider),
      signal,
    };
    const data = access ? await officialJson<GeminiModelList>(request, access) : await getJson<GeminiModelList>(request);
    for (const m of data.models ?? []) {
      const methods: string[] = m.supportedGenerationMethods ?? [];
      if (methods.length && !methods.some((x) => generationMethod.test(x))) continue;
      out.push({
        id: String(m.name ?? '').replace(/^models\//, ''),
        name: m.displayName ?? undefined,
        description: m.description ?? undefined,
        contextWindow: m.inputTokenLimit ?? undefined,
        maxOutput: m.outputTokenLimit ?? undefined,
      });
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return out.filter((m) => m.id);
}

export const gemini: ProtocolAdapter = { stream, listModels };
export const geminiOAuth: OfficialProtocolAdapter = { stream, listModels };
