import type { ID, ModelInfo, Provider, ProviderType, Settings, UsageInfo } from '../../../../shared/types.ts';

// ───────────── Provider-neutral conversation history ─────────────
//
// The built-in engine keeps one history per thread in this shape and each protocol adapter
// serialises it to its own wire format. Protocol-native artefacts that must be replayed
// verbatim (encrypted reasoning, thinking signatures, thought signatures…) ride along in
// `data` and are only sent back to the protocol that produced them.

export type UserPart = { t: 'text'; text: string } | { t: 'image'; mediaType: string; path: string };

export interface UserMsg {
  role: 'user';
  parts: UserPart[];
}

export type AssistantPart =
  | { t: 'text'; text: string; phase?: 'commentary' | 'final_answer' }
  | { t: 'reasoning'; text: string; data?: unknown }
  | {
      t: 'tool_call';
      id: string;
      name: string;
      args: Record<string, unknown>;
      /** Free-form (non-JSON) tool input, e.g. an apply_patch body. */
      custom?: boolean;
      input?: string;
      data?: unknown;
    }
  /** A protocol-native block replayed verbatim to the protocol that produced it (server tool results…). */
  | { t: 'opaque'; data: unknown };

export interface AssistantMsg {
  role: 'assistant';
  parts: AssistantPart[];
  origin: { protocol: ProviderType; providerId: ID; model: string };
}

export interface ToolMsg {
  role: 'tool';
  callId: string;
  name: string;
  output: string;
  isError?: boolean;
  custom?: boolean;
  images?: { mediaType: string; path: string }[];
}

export type HistoryMsg = UserMsg | AssistantMsg | ToolMsg;

// ───────────── Tools as presented to a model ─────────────

export interface ToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  /** Present for grammar-constrained free-form tools (OpenAI custom tools). */
  freeform?: { syntax: 'lark' | 'regex'; definition: string };
}

// ───────────── Request / streaming contract ─────────────

export interface ModelRequest {
  provider: Provider;
  model: ModelInfo;
  system: string;
  history: HistoryMsg[];
  tools: ToolSpec[];
  effort: string | null;
  fast: boolean;
  /** Stable per-thread key for provider-side prompt caches. */
  cacheKey: string;
  signal: AbortSignal;
  settings: Settings;
  /** Let the provider run its own web search tool when it has one. */
  webSearch?: boolean;
  maxOutput?: number;
  /** Auxiliary calls (titles, summaries) keep reasoning minimal and skip tools. */
  purpose?: 'turn' | 'title' | 'compact' | 'commit';
}

export type StopReason = 'end' | 'tool_calls' | 'max_tokens' | 'refusal' | 'filtered' | 'pause';

export type StreamEvent =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string }
  /** A new reasoning section begins (shown as a paragraph break). */
  | { type: 'reasoning_break' }
  | { type: 'tool_start'; id: string; name: string }
  | { type: 'tool_args'; id: string; delta: string }
  /** A tool the provider executed itself (web search…). */
  | { type: 'server_tool'; id: string; kind: 'web_search' | 'fetch' | 'other'; title: string; status: 'running' | 'completed' | 'failed'; detail?: string }
  | { type: 'usage'; usage: UsageInfo & { contextTokens?: number } }
  | { type: 'done'; message: AssistantMsg; stop: StopReason; detail?: string };

export interface ProtocolAdapter {
  stream(req: ModelRequest): AsyncGenerator<StreamEvent>;
  listModels(provider: Provider, settings: Settings): Promise<ModelInfo[]>;
}

/** Endpoint quirks discovered at runtime (a relay rejecting a field, a different URL shape…). */
export interface Quirks {
  /** Working URL once probing succeeded. */
  url?: string;
  drop: Set<string>;
}

const quirks = new Map<string, Quirks>();

export function quirksFor(provider: Provider, model?: string): Quirks {
  const key = `${provider.id}|${provider.officialAccount ?? provider.baseUrl ?? ''}|${model ?? ''}`;
  let q = quirks.get(key);
  if (!q) {
    q = { drop: new Set() };
    quirks.set(key, q);
  }
  return q;
}

/** Parts of a request body that hold the conversation or tool schemas, not request fields. */
const NOT_FIELDS = new Set(['messages', 'input', 'contents', 'system', 'systemInstruction', 'system_instruction', 'instructions', 'parameters', 'input_schema', 'parametersJsonSchema', 'properties', 'format']);

/**
 * Whether `field` was sent: a dotted path from the root, or a key / tool `type` (`web_search_20260209`)
 * anywhere in the request's settings — never inside the conversation or a tool's schema.
 */
export function fieldSent(body: unknown, field: string): boolean {
  if (!body || typeof body !== 'object') return false;
  if (field.includes('.')) {
    let v: any = body;
    for (const k of field.split('.')) v = v && typeof v === 'object' ? v[k] : undefined;
    return v !== undefined;
  }
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > 5 || !v || typeof v !== 'object') return false;
    if (Array.isArray(v)) return v.some((x) => walk(x, depth + 1));
    for (const [k, x] of Object.entries(v)) {
      if (x === undefined) continue;
      if (k === field) return true;
      if (k === 'type' && typeof x === 'string' && (x === field || x.startsWith(`${field}_`))) return true;
      if (!NOT_FIELDS.has(k) && walk(x, depth + 1)) return true;
    }
    return false;
  };
  return walk(body, 0);
}

/**
 * Whether an error names `field` itself: the whole path or its last segment as a token of its own
 * (`thinking` is not named by `enable_thinking`; `web_search` is by `web_search_20260209`), and not as
 * the name of a function.
 */
function namesField(lower: string, field: string): boolean {
  const tokens = new Set([field.toLowerCase(), field.split('.').pop()!.toLowerCase()]);
  for (const token of tokens) {
    const re = new RegExp(`(?<![a-z0-9_])${token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9]|_(?!\\d|tool))`, 'g');
    for (const m of lower.matchAll(re)) {
      if (!/function\s*['"`]?$/.test(lower.slice(Math.max(0, m.index - 12), m.index))) return true;
    }
  }
  return false;
}

/**
 * If a 400 names a request field the endpoint does not understand, remember to omit it.
 * Only a field that `body` (the rejected request) actually carries and that the error names
 * on its own is learnt; an error about a place in the conversation (`messages.1…`, `input[3]…`)
 * is about the history, not a field. Returns the field that was newly dropped (so the caller
 * can retry), or undefined.
 */
export function learnFromBadRequest(q: Quirks, message: string, candidates: string[], body: unknown): string | undefined {
  const lower = message.toLowerCase();
  if (!/unknown|unsupported|not supported|unrecognized|unexpected|invalid|not allowed|extra|does not support|no such|不支持|未知/.test(lower)) return undefined;
  if (/(?<![a-z0-9_])(messages|input|contents)(\.\d+|\[\d+\])/.test(lower)) return undefined;
  for (const field of candidates) {
    if (q.drop.has(field) || !fieldSent(body, field) || !namesField(lower, field)) continue;
    q.drop.add(field);
    return field;
  }
  return undefined;
}
