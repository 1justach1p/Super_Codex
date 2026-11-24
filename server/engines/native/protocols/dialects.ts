import type { ModelFamily, Provider } from '../../../../shared/types.ts';
import { bareModelId, detectFamily } from '../../../providers/models.ts';

// ───────────── Vendor dialects ─────────────
//
// One entry per model family describing how that vendor's *own* API extends the three wire
// protocols the engine speaks. The protocol adapters stay generic and read these tables:
//
//   CHAT       OpenAI Chat Completions: reasoning switch and depth, where reasoning lives and
//              whether it is replayed, token-limit field, usage streaming, vendor extras,
//              built-in web search, tool-schema rules.
//   RESPONSES  OpenAI Responses as implemented by the vendor: fields it rejects or ignores,
//              how to turn reasoning off, plaintext reasoning replay, web search.
//   ANTHROPIC  Anthropic Messages as implemented by the vendor: thinking shape, effort,
//              cache markers, server-side web search.
//
// Which entry applies: the *model family* decides how reasoning is controlled in Chat (relays
// and model platforms forward those fields), the *host* decides what a Responses or Anthropic
// endpoint accepts (it is the vendor's server that parses the request). Vendor-only extras
// (`tool_stream`, `clear_thinking`, `reasoning_split`, built-in search…) are sent only to the
// vendor's own hosts. Anything a host still rejects is dropped and retried by
// `learnFromBadRequest`, so a wrong guess costs one round trip, never the turn.
//
// Every non-obvious rule carries the page it comes from and the date it was checked.

export type Vendor = ModelFamily | 'openrouter';

/** Bare, lower-cased model id: aggregator prefixes and `[1m]` tags removed. */
export function bareId(id: string): string {
  return bareModelId(id).toLowerCase();
}

export function hostOf(provider: Pick<Provider, 'baseUrl'>): string {
  try {
    return new URL(provider.baseUrl ?? '').hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** First-party API hosts per vendor (mainland, international and coding-plan endpoints). */
const HOSTS: [Vendor, RegExp][] = [
  ['grok', /(^|\.)x\.ai$/],
  ['glm', /(^|\.)(bigmodel\.cn|z\.ai)$/],
  ['mimo', /(^|\.)xiaomimimo\.com$/],
  ['minimax', /(^|\.)(minimax\.io|minimax\.cn|minimaxi\.com)$/],
  ['hunyuan', /(^|\.)(tencentmaas\.com|tencentmaas\.cn|tencentcloudmaas\.com|lkeap\.cloud\.tencent\.com|hunyuan\.cloud\.tencent\.com|hunyuan\.tencentcloudapi\.com)$/],
  ['qwen', /(^|\.)(dashscope\.aliyuncs\.com|dashscope-intl\.aliyuncs\.com|maas\.aliyuncs\.com|qianwenaiapi\.com|qwencloudapi\.com)$/],
  ['doubao', /(^|\.)(volces\.com|bytepluses\.com)$/],
  ['kimi', /(^|\.)(moonshot\.cn|moonshot\.ai|kimi\.com|kimi\.ai)$/],
  ['deepseek', /(^|\.)deepseek\.com$/],
  ['stepfun', /(^|\.)(stepfun\.com|stepfun\.ai)$/],
  ['ernie', /(^|\.)(baidubce\.com|baiduqianfan\.ai)$/],
  ['spark', /(^|\.)(xf-yun\.com|xfyun\.cn)$/],
  ['mistral', /(^|\.)mistral\.ai$/],
  ['openrouter', /(^|\.)openrouter\.ai$/],
];

const VENDORS = new Set<string>(HOSTS.map(([v]) => v));

/**
 * The vendor whose own server answers at this base URL, if it is one we know.
 * `options.dialect` names it explicitly for a proxy or private deployment in front of a
 * vendor's API (e.g. `glm` for a gateway that forwards to open.bigmodel.cn unchanged).
 */
export function hostVendor(provider: Pick<Provider, 'baseUrl' | 'options'>): Vendor | undefined {
  const forced = provider.options?.dialect;
  if (forced && VENDORS.has(forced)) return forced as Vendor;
  const h = hostOf(provider);
  if (!h) return undefined;
  for (const [v, re] of HOSTS) if (re.test(h)) return v;
  return undefined;
}

// ───────────── Tool schemas ─────────────

export interface SchemaRules {
  /** Keywords removed at every depth. */
  drop?: readonly string[];
  /** The root must be a plain `type: "object"` schema (no root `anyOf`/`oneOf`). */
  rootObject?: boolean;
}

/** JSON-Schema meta keywords no vendor uses for tool calling; some reject them outright. */
const META_KEYWORDS = ['$schema', '$id', '$comment'] as const;

/** Copy a tool's parameter schema with the dialect's restrictions applied. */
export function sanitizeSchema(schema: Record<string, unknown>, rules: SchemaRules | undefined): Record<string, unknown> {
  if (!rules) return schema;
  const drop = new Set(rules.drop ?? []);
  const walk = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(walk);
    if (!v || typeof v !== 'object') return v;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      if (drop.has(k)) continue;
      // `properties` maps names to schemas: a property may legitimately be called `$id`.
      out[k] = k === 'properties' && x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).map(([n, s]) => [n, walk(s)])) : walk(x);
    }
    return out;
  };
  let root = walk(schema) as Record<string, unknown>;
  if (rules.rootObject) {
    const union = (root.anyOf ?? root.oneOf) as Record<string, unknown>[] | undefined;
    if (root.type !== 'object' && Array.isArray(union)) {
      // A root union (often `T | null`) collapses to its first object branch.
      const branch = union.find((b) => b && b.type === 'object');
      const { anyOf: _a, oneOf: _o, ...rest } = root;
      root = { ...rest, ...(branch ?? {}), type: 'object' };
    }
    if (root.type !== 'object') root = { type: 'object', properties: { value: root }, required: ['value'] };
    if (!root.properties || typeof root.properties !== 'object') root.properties = {};
  }
  return root;
}

// ───────────── OpenAI Chat Completions ─────────────

/** How thinking is switched on and off. */
export type ThinkingSwitch =
  /** No switch: the model's own default applies. */
  | 'none'
  /** `thinking: {type: "enabled" | "disabled"}` */
  | 'type'
  /** `thinking: {type: "adaptive" | "disabled"}` (MiniMax) */
  | 'type-adaptive'
  /** `enable_thinking: boolean` (Qwen / Alibaba Model Studio) */
  | 'enable_thinking';

export interface ChatContext {
  /** Bare, lower-cased model id. */
  id: string;
  effort: string | null;
  off: boolean;
  hasTools: boolean;
  provider: Provider;
}

export interface ChatDialect {
  vendor: Vendor;
  thinking: ThinkingSwitch;
  /** Models that cannot turn thinking off: an "off" switch is never sent. */
  alwaysThinks?: RegExp;
  /** Models that take no thinking switch at all. */
  noThinkingSwitch?: RegExp;
  /**
   * Levels the vendor accepts in `reasoning_effort` for a model. `any` forwards our level
   * unchanged, `null` (or no function) means the field is not sent.
   */
  effortValues?: (id: string) => readonly string[] | 'any' | null;
  /** `reasoning_effort` value that turns thinking off, for vendors that use one. */
  offEffort?: (id: string) => string | null;
  /** Shape of reasoning on replayed assistant turns. */
  replayAs: 'reasoning_content' | 'mistral-chunks' | 'none';
  /** Assistant tool-call turns written by another model get `reasoning_content: ""`. */
  replayPlaceholder?: boolean;
  /** Chat Completions sends reasoning as `encrypted_content` too, to be echoed verbatim. */
  replayEncrypted?: boolean;
  maxTokensField: 'max_tokens' | 'max_completion_tokens';
  /** Send `stream_options: {include_usage: true}`. */
  streamUsage: boolean;
  /** Send `prompt_cache_key` = the thread id. */
  promptCacheKey?: boolean;
  /** Send `parallel_tool_calls: true` with tools. */
  parallelToolCalls?: boolean;
  schema?: SchemaRules;
  /** Vendor extras added on the vendor's own hosts only (may adjust fields already set). */
  native?: (body: Record<string, unknown>, ctx: ChatContext) => void;
  /** Built-in web search on the vendor's own hosts. */
  webSearch?: (ctx: ChatContext) => { tools?: unknown[]; fields?: Record<string, unknown> } | null;
  /** Rules this vendor's platform applies to models of other families it hosts. */
  platform?: Partial<Pick<ChatDialect, 'thinking' | 'noThinkingSwitch' | 'replayAs' | 'maxTokensField' | 'streamUsage' | 'effortValues' | 'offEffort'>>;
}

const BASE_SCHEMA: SchemaRules = { drop: META_KEYWORDS };

const DEFAULT_CHAT: ChatDialect = {
  vendor: 'other',
  thinking: 'none',
  effortValues: () => 'any',
  replayAs: 'none',
  maxTokensField: 'max_completion_tokens',
  streamUsage: true,
};

const CHAT: Partial<Record<Vendor, ChatDialect>> = {
  // DeepSeek — https://api-docs.deepseek.com/guides/thinking_mode (checked 2026-11-20):
  // `thinking: {type}` + `reasoning_effort` low|high|max (default high; other levels are mapped
  // server-side). With tools, reasoning_content of *every* earlier assistant turn must be sent
  // back or the API answers 400. Thinking mode ignores temperature/penalties.
  deepseek: {
    vendor: 'deepseek',
    thinking: 'type',
    effortValues: () => ['low', 'high', 'max'],
    replayAs: 'reasoning_content',
    replayPlaceholder: true,
    maxTokensField: 'max_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
  },

  // Moonshot Kimi — https://platform.kimi.ai/docs/api/models-overview.md and /docs/api/chat.md
  // (checked 2026-11-20): the K3 series (kimi-k3, kimi-k3.1-pro[-highspeed]) always thinks with
  // Preserved Thinking and takes top-level `reasoning_effort` low|high|max (default max), no
  // `thinking` field. kimi-k2.7-code only accepts `thinking.type: "enabled"` (default, preserved).
  // kimi-k2.6 takes `thinking: {type, keep}`; `keep: "all"` enables Preserved Thinking.
  // `reasoning_content` must be passed back with tool calls. `max_tokens` is deprecated in favour
  // of `max_completion_tokens`; `prompt_cache_key` is recommended for coding agents.
  // Web search on Chat is a client-executed Formula tool (/docs/guide/use-official-tools.md),
  // not a server-side search, so it stays off here (Responses has one, see below).
  kimi: {
    vendor: 'kimi',
    thinking: 'type',
    noThinkingSwitch: /^(kimi-k3|k3|kimi-for-coding|kimi-k2\.7-code)/,
    // Kimi Code's kimi-for-coding (K2.8 preview) takes the same three levels; its highspeed
    // variant is not documented as taking any (CC Switch catalogue, 2026-09-15), so none is sent.
    effortValues: (id) => (/^kimi-for-coding-highspeed/.test(id) ? null : /^(kimi-k3|k3|kimi-for-coding)/.test(id) ? ['low', 'high', 'max'] : null),
    replayAs: 'reasoning_content',
    replayPlaceholder: true,
    maxTokensField: 'max_completion_tokens',
    streamUsage: true,
    promptCacheKey: true,
    schema: BASE_SCHEMA,
    native: (body, ctx) => {
      const t = body.thinking as Record<string, unknown> | undefined;
      if (t && t.type === 'enabled' && /^kimi-k2\.6/.test(ctx.id)) t.keep = 'all';
    },
  },

  // Zhipu GLM (bigmodel.cn / z.ai) —
  // https://docs.bigmodel.cn/api-reference/模型-api/对话补全 (checked 2026-11-20): `thinking.type`
  // enabled|disabled (default enabled), `thinking.clear_thinking` (default true = earlier
  // reasoning ignored; false = Preserved Thinking, reasoning must be passed back unchanged),
  // `reasoning_effort` only GLM-5.2+ (GLM-5.3 series: low|high|max, default max), `tool_stream`
  // streams tool arguments (GLM-5.x/4.6/4.7; otherwise they arrive whole), `tool_choice` only
  // "auto", `max_tokens` 1–131072, usage via `stream_options.chunk_include_usage` (cumulative per
  // chunk), so `include_usage` is not sent. GLM-5.3 / 5.3-Flash cannot disable thinking
  // (https://docs.bigmodel.cn/cn/guide/models/text/glm-5.3). Interleaved thinking with tools
  // requires reasoning to be returned with the tool results
  // (https://docs.bigmodel.cn/cn/guide/capabilities/thinking-mode). The `web_search` tool exists
  // but combining it with function tools is not documented, so it stays off.
  glm: {
    vendor: 'glm',
    thinking: 'type',
    alwaysThinks: /glm-5[.-]3/,
    effortValues: (id) => (/glm-5[.-]3/.test(id) ? ['low', 'high', 'max'] : /glm-5[.-]2/.test(id) ? ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : null),
    replayAs: 'reasoning_content',
    maxTokensField: 'max_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
    native: (body, ctx) => {
      // Preserved Thinking: reasoning from earlier turns stays in context (and in the cache).
      const t = body.thinking as Record<string, unknown> | undefined;
      if (t && t.type === 'enabled') t.clear_thinking = false;
      if (ctx.hasTools && /glm-(5|4\.[67])/.test(ctx.id)) body.tool_stream = true;
      delete body.stream_options;
    },
  },

  // Alibaba Qwen (Model Studio / DashScope, compatible-mode) —
  // https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions (checked
  // 2026-11-20): hybrid models switch with `enable_thinking`; qwen3.8 models take
  // `reasoning_effort` low|medium|xhigh (default xhigh; none = enable_thinking false); qwen4-max
  // takes low|high|xhigh (https://help.aliyun.com/zh/model-studio/qwen4-max). `preserve_thinking`
  // (default false; true for qwen4-max) makes the model read earlier `reasoning_content`.
  // `max_completion_tokens` includes reasoning; `stream_options.include_usage` supported.
  // Thinking-only models: qwen3.8-2.4t-a95b, qwen3.7-max-preview
  // (https://help.aliyun.com/zh/model-studio/deep-thinking). `enable_search` exists but its use
  // together with function tools is not documented, so it stays off.
  // The platform applies `enable_thinking` to the third-party models it hosts as well.
  qwen: {
    vendor: 'qwen',
    thinking: 'enable_thinking',
    alwaysThinks: /qwen3\.8-2\.4t|qwen3\.7-max-preview|qwen3\.7-max-2026|qwq|qvq/,
    noThinkingSwitch: /coder|qwen3\.5-ocr|-instruct/,
    effortValues: (id) => (/qwen4-max/.test(id) ? ['low', 'high', 'xhigh'] : /qwen3\.8/.test(id) ? ['low', 'medium', 'xhigh'] : null),
    replayAs: 'reasoning_content',
    maxTokensField: 'max_completion_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
    native: (body) => {
      if (body.enable_thinking === true || body.reasoning_effort) body.preserve_thinking = true;
    },
    platform: { thinking: 'enable_thinking' },
  },

  // MiniMax — https://platform.minimax.io/docs/api-reference/text-openai-api.md (checked
  // 2026-11-20): `thinking.type` adaptive|disabled (MiniMax-M3.1-Flash always thinks: "disabled"
  // returns 400), `reasoning_effort` low|medium|high|xhigh|max for M3.1-Flash only (default max,
  // "none" rejected), `reasoning_split: true` keeps thinking out of `content` (otherwise it is
  // wrapped in <think> tags), `max_completion_tokens`, `stream_options.include_usage`.
  // Interleaved thinking: the whole assistant message incl. `reasoning_content` must be
  // appended (https://platform.minimax.io/docs/guides/text-m3-function-call.md). Server-side
  // web search exists on Anthropic and Responses only (/docs/guides/server-tools.md).
  minimax: {
    vendor: 'minimax',
    thinking: 'type-adaptive',
    alwaysThinks: /m3\.1|m2\.[57]/,
    effortValues: (id) => (/m3\.1/.test(id) ? ['low', 'medium', 'high', 'xhigh', 'max'] : null),
    replayAs: 'reasoning_content',
    maxTokensField: 'max_completion_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
    native: (body) => {
      body.reasoning_split = true;
    },
  },

  // Xiaomi MiMo — https://mimo.mi.com/static/docs/api/chat/openai-api-post.md and
  // /quick-start/usage-guide/text-generation/deep-thinking.md (checked 2026-11-20):
  // `thinking.type` enabled|disabled (default enabled), no reasoning depth on Chat, temperature /
  // top_p forced in thinking mode, `max_completion_tokens` (≤131072). When earlier turns contain
  // tool calls, their `reasoning_content` must be passed back completely or the API answers 400.
  // `tool_choice` only "auto". Web search is a `{type: "web_search"}` tool that works together
  // with function tools, returns `annotations` (url_citation) and must first be activated as a
  // paid plugin in the console (/quick-start/usage-guide/text-generation/tool-calling/web-search.md),
  // so it is only sent when the provider's web search option is explicitly "on".
  mimo: {
    vendor: 'mimo',
    thinking: 'type',
    replayAs: 'reasoning_content',
    replayPlaceholder: true,
    maxTokensField: 'max_completion_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
    webSearch: (ctx) => (ctx.provider.options?.webSearch === 'on' ? { tools: [{ type: 'web_search' }] } : null),
  },

  // Tencent Hunyuan / HY (TokenHub) — https://cloud.tencent.com/document/product/1823/131208,
  // /1823/132252 and https://www.tencentcloud.com/zh/document/product/1300/80637 (checked
  // 2026-11-20): `thinking.type` enabled|disabled, `reasoning_effort` hy3 low|high, hy4 /
  // hy4-flash high (no_think = off), default high. In tool calls the earlier `reasoning_content`
  // must be sent back. `prompt_tokens_details.cached_tokens`, usage needs
  // `stream_options.include_usage`. `tool_choice` only "auto" (/1823/130930). Built-in search is
  // `web_search_options` (/1823/132358) but it is not documented together with function tools.
  // TokenHub forwards `thinking`/`reasoning_effort` to the GLM, DeepSeek and Kimi models it hosts.
  hunyuan: {
    vendor: 'hunyuan',
    thinking: 'type',
    effortValues: (id) => (/hy3/.test(id) ? ['low', 'high'] : /hy4/.test(id) ? ['high'] : null),
    replayAs: 'reasoning_content',
    maxTokensField: 'max_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
  },

  // Volcengine Ark (Doubao) — https://docs.volcengine.com/docs/82379/1449737 (checked
  // 2026-11-20): `thinking.type` enabled|disabled, `reasoning_effort` (doubao-seed-2.1: default
  // high, xhigh/max map to high; 2.0: default medium), `max_completion_tokens`. Reasoning arrives
  // in `reasoning_content`; models with thinking summaries also return `encrypted_content`,
  // which must be echoed verbatim in agent loops. Omitting reasoning is not an error.
  // Chat web search (`web_search_options`) is skipped when custom tools are present
  // (https://docs.volcengine.com/docs/ark/web-search), so it stays off here.
  doubao: {
    vendor: 'doubao',
    thinking: 'type',
    effortValues: () => ['low', 'medium', 'high'],
    replayAs: 'reasoning_content',
    replayEncrypted: true,
    maxTokensField: 'max_completion_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
  },

  // xAI Grok — https://docs.x.ai/docs/guides/reasoning (checked 2026-11-20): grok-4.5/4.6/4.7
  // always reason ("Reasoning cannot be disabled"); effort low|medium|high|xhigh (4.5: xhigh is
  // treated as high), default high. Chat Completions is deprecated and returns no reasoning
  // (https://docs.x.ai/developers/model-capabilities/text/comparison); tool arguments arrive in
  // one chunk; root tool schemas must be objects (https://docs.x.ai/docs/guides/function-calling).
  grok: {
    vendor: 'grok',
    thinking: 'none',
    effortValues: (id) => (/grok-4\.5/.test(id) ? ['low', 'medium', 'high'] : /grok-(4\.[6-9]|[5-9])/.test(id) ? ['low', 'medium', 'high', 'xhigh'] : null),
    replayAs: 'none',
    maxTokensField: 'max_completion_tokens',
    streamUsage: true,
    parallelToolCalls: true,
    schema: { drop: META_KEYWORDS, rootObject: true },
  },

  // StepFun — https://platform.stepfun.com/docs/zh/guides/developer/reasoning (checked
  // 2026-11-20): three-level models take `reasoning_effort` low|medium|high (default medium);
  // reasoning arrives in `delta.reasoning`. Replaying it is not documented, so it is not sent.
  stepfun: {
    vendor: 'stepfun',
    thinking: 'none',
    effortValues: (id) => (/step-(3\.7|5)/.test(id) ? ['low', 'medium', 'high'] : /step-3\.5-flash-2603/.test(id) ? ['low', 'high'] : null),
    replayAs: 'none',
    maxTokensField: 'max_tokens',
    streamUsage: true,
    schema: BASE_SCHEMA,
  },

  // Mistral — https://docs.mistral.ai/capabilities/reasoning/ (checked 2026-11-20):
  // `reasoning_effort` (Large 4: low|medium|high, default high; Small 4 / Medium 3.5: high|none).
  // Reasoning comes inside `content` as `{type: "thinking", thinking: [TextChunk]}` chunks and the
  // full assistant message, thinking chunk included, should be replayed.
  // The API rejects unknown fields, so nothing non-standard is sent.
  mistral: {
    vendor: 'mistral',
    thinking: 'none',
    effortValues: (id) => (/large-4/.test(id) ? ['low', 'medium', 'high'] : /(small|medium)-(4|3[.-]5|26)/.test(id) ? ['high'] : null),
    offEffort: (id) => (/(small|medium)-(4|3[.-]5|26)/.test(id) ? 'none' : null),
    replayAs: 'mistral-chunks',
    maxTokensField: 'max_tokens',
    streamUsage: false,
    parallelToolCalls: true,
    schema: BASE_SCHEMA,
    platform: { replayAs: 'mistral-chunks', streamUsage: false, thinking: 'none' },
  },

  // Baidu Qianfan (ERNIE) — unverified: the v2 API index
  // (https://cloud.baidu.com/doc/qianfan-api/s/3m9b5lqft, 2026-11-20) documents only the common
  // request format (Bearer key, JSON), not the thinking fields. Nothing vendor-specific is sent;
  // reasoning is still parsed from `reasoning_content`.
  ernie: { ...DEFAULT_CHAT, vendor: 'ernie', effortValues: () => null, maxTokensField: 'max_tokens', schema: BASE_SCHEMA },

  // iFlytek Astron Coding Plan — https://www.xfyun.cn/doc/spark/CodingPlan.html (2026-11-20):
  // Chat at …/v2, Responses at …/v1/responses, Anthropic at …/anthropic; no thinking or effort
  // parameter is documented (unverified), so nothing vendor-specific is sent.
  spark: { ...DEFAULT_CHAT, vendor: 'spark', effortValues: () => null, maxTokensField: 'max_tokens', schema: BASE_SCHEMA },

  // OpenRouter normalises reasoning as `reasoning: {effort}` for every model it routes
  // (https://openrouter.ai/docs/use-cases/reasoning-tokens).
  openrouter: { ...DEFAULT_CHAT, vendor: 'openrouter' },
};

export interface ResolvedChatDialect extends ChatDialect {
  /** The request goes to this vendor's own server (vendor extras apply). */
  native: ChatDialect['native'];
  firstParty: boolean;
  /** The host is OpenRouter (reasoning goes in `reasoning: {effort}`). */
  openRouter: boolean;
}

/** The Chat Completions dialect for a model at a provider. */
export function chatDialect(family: ModelFamily, provider: Provider): ResolvedChatDialect {
  const base = CHAT[family] ?? { ...DEFAULT_CHAT, vendor: family };
  const hv = hostVendor(provider);
  const firstParty = hv === family;
  const out: ResolvedChatDialect = { ...base, firstParty, openRouter: hv === 'openrouter', native: firstParty ? base.native : undefined };
  if (!firstParty) out.webSearch = undefined;
  // A vendor platform serving another family's model applies its own conventions.
  if (hv && hv !== family) Object.assign(out, CHAT[hv]?.platform ?? {});
  return out;
}

// ───────────── OpenAI Responses ─────────────

export interface ResponsesDialect {
  vendor: Vendor;
  /** Request fields the endpoint rejects or ignores (never sent). */
  omit?: readonly ('store' | 'include' | 'prompt_cache_key' | 'parallel_tool_calls' | 'reasoning.summary' | 'service_tier')[];
  /** `reasoning.effort` value that turns thinking off (else "off" sends no reasoning object). */
  offEffort?: string | ((id: string) => string | null);
  /**
   * Reasoning items come back as plaintext `content` and are replayed that way: `content`
   * keeps the item shape (`summary` included), `content-only` sends just the reasoning text.
   */
  plainReasoning?: 'content' | 'content-only';
  /** The hosted `web_search` tool: `off` never, `opt-in` only when the provider option is "on". */
  webSearch?: 'on' | 'off' | 'opt-in';
  schema?: SchemaRules;
}

const RESPONSES: Partial<Record<Vendor, ResponsesDialect>> = {
  // xAI — https://docs.x.ai/docs/api-reference (checked 2026-11-20): `store`, `include`
  // (reasoning.encrypted_content), `prompt_cache_key` (routing via x-grok-conv-id),
  // `parallel_tool_calls`, `web_search`/`x_search` tools are all documented. Root tool schemas must
  // be objects (https://docs.x.ai/docs/guides/function-calling). Reasoning cannot be disabled.
  grok: { vendor: 'grok', webSearch: 'on', schema: { drop: META_KEYWORDS, rootObject: true } },

  // Moonshot — https://platform.kimi.ai/docs/api/responses.md (checked 2026-11-20): tools
  // function|namespace|custom(apply_patch only)|web_search (server-side, mixes with functions),
  // `reasoning.effort` low|high|max, `prompt_cache_key`, `store` always false. `include` only
  // lists web_search entries; reasoning items still carry `encrypted_content`.
  kimi: { vendor: 'kimi', webSearch: 'on', schema: BASE_SCHEMA },

  // DeepSeek — https://api-docs.deepseek.com/guides/responses_api (checked 2026-11-20):
  // `store`, `include`, `prompt_cache_key`, `previous_response_id` are not supported,
  // `parallel_tool_calls` is ignored, `reasoning.summary` produces nothing. Input reasoning
  // items: `summary` and `encrypted_content` are not supported, plaintext `content` is used.
  // `reasoning.effort` none disables thinking (https://api-docs.deepseek.com/guides/thinking_mode).
  // `web_search` works with deepseek-v4-pro and is ignored by deepseek-flash.
  deepseek: {
    vendor: 'deepseek',
    omit: ['store', 'include', 'prompt_cache_key', 'parallel_tool_calls', 'reasoning.summary', 'service_tier'],
    offEffort: 'none',
    plainReasoning: 'content-only',
    webSearch: 'on',
    schema: BASE_SCHEMA,
  },

  // Xiaomi MiMo — https://mimo.mi.com/static/docs/api/chat/responses-post.md (checked
  // 2026-11-20): "Only the parameters documented here will be processed normally; undefined
  // parameters will be filtered out and may cause request errors" — documented: model, input,
  // instructions, max_output_tokens, reasoning.effort, stream, temperature, top_p, text, tools,
  // tool_choice. `reasoning.effort` none disables thinking, every other value enables it.
  // Reasoning items are plaintext `content: [{type: "reasoning_text"}]` and should be kept in
  // the input. Web search is Chat-only.
  mimo: {
    vendor: 'mimo',
    omit: ['store', 'include', 'prompt_cache_key', 'parallel_tool_calls', 'reasoning.summary', 'service_tier'],
    offEffort: 'none',
    plainReasoning: 'content-only',
    webSearch: 'off',
    schema: BASE_SCHEMA,
  },

  // MiniMax — https://platform.minimax.io/docs/api-reference/responses-create.md and
  // /docs/guides/server-tools.md (checked 2026-11-20): reasoning items carry plaintext
  // `reasoning_text` content (no encrypted_content), `web_search` is a server tool usable with
  // function tools. MiniMax-M3 turns thinking off with effort "none"; M3.1-Flash rejects it.
  minimax: { vendor: 'minimax', offEffort: (id) => (/m3\.1/.test(id) ? null : 'none'), plainReasoning: 'content', webSearch: 'on', schema: BASE_SCHEMA },

  // Alibaba Model Studio — https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-responses
  // (checked 2026-11-20): unlisted parameters are ignored, `store` defaults to true,
  // `reasoning.effort` none|minimal|low|medium|high|xhigh|max (mapped per model, overrides
  // enable_thinking); reasoning items are returned in plaintext unless `reasoning.summary` is set
  // (then summary + encrypted_content) and can be passed back as returned. Built-in `web_search`.
  qwen: { vendor: 'qwen', offEffort: 'none', plainReasoning: 'content', webSearch: 'on', schema: BASE_SCHEMA },

  // Tencent TokenHub — https://cloud.tencent.com/document/product/1823/132358 (checked
  // 2026-11-20): `reasoning.effort` no_think turns reasoning off; `web_search` tool exists but its
  // combination with function tools is not documented, so it stays off.
  hunyuan: { vendor: 'hunyuan', offEffort: 'no_think', webSearch: 'off', schema: BASE_SCHEMA },

  // Volcengine Ark — https://docs.volcengine.com/docs/82379/1449737 and
  // https://docs.volcengine.com/docs/ark/web-search (checked 2026-11-20): `minimal` closes
  // thinking; the Responses `web_search` tool can be mixed with function tools.
  doubao: { vendor: 'doubao', offEffort: 'minimal', webSearch: 'on', schema: BASE_SCHEMA },

  // Zhipu — the Responses endpoint is https://open.bigmodel.cn/api/v1 (and api.z.ai/api/v1)
  // (https://docs.bigmodel.cn/cn/coding-plan/tool/others, checked 2026-11-20); its field support is
  // not documented (unverified): defaults + retry, no hosted search.
  glm: { vendor: 'glm', webSearch: 'off', schema: BASE_SCHEMA },

  // StepFun — Responses lists step-3.7-flash only (unverified beyond the model list): no search.
  stepfun: { vendor: 'stepfun', webSearch: 'off', schema: BASE_SCHEMA },
  ernie: { vendor: 'ernie', webSearch: 'off', schema: BASE_SCHEMA },
  spark: { vendor: 'spark', webSearch: 'off', schema: BASE_SCHEMA },
};

/** The Responses dialect: the host's own rules when it is a known vendor, else the family's. */
export function responsesDialect(family: ModelFamily, provider: Provider): ResponsesDialect | undefined {
  const hv = hostVendor(provider);
  return (hv && RESPONSES[hv]) || (hv ? undefined : RESPONSES[family]);
}

export function responsesOffEffort(d: ResponsesDialect | undefined, modelId: string): string | null {
  if (!d?.offEffort) return null;
  return typeof d.offEffort === 'function' ? d.offEffort(bareId(modelId)) : d.offEffort;
}

// ───────────── Anthropic Messages ─────────────

export interface AnthropicDialect {
  vendor: Vendor;
  /**
   * Shape of `thinking` when on: `adaptive` (`{type: "adaptive"}`), `enabled`
   * (`{type: "enabled"}`), `budget` (`{type: "enabled", budget_tokens}`), or `none` (never sent).
   * Off is always `{type: "disabled"}` unless the shape is `none` or the model always thinks.
   */
  thinking: 'adaptive' | 'enabled' | 'budget' | 'none';
  alwaysThinks?: RegExp;
  /** Send `output_config.effort` (for every model, or the ones matching). */
  effort: boolean | RegExp;
  /** Values accepted in `output_config.effort`; our level is mapped onto the closest. */
  effortValues?: readonly string[];
  /** `cache_control` markers (system block + automatic top-level) are understood. */
  cacheControl: boolean;
  /** `metadata.user_id` = the thread's cache key (documented to improve cache hits). */
  userIdCacheKey?: boolean;
  /** A server-side web search tool usable together with client tools. */
  webSearchTool?: Record<string, unknown>;
  schema?: SchemaRules;
}

/** Third-party endpoints we know nothing about keep the established behaviour. */
const DEFAULT_ANTHROPIC: AnthropicDialect = { vendor: 'other', thinking: 'adaptive', effort: true, cacheControl: true };
/** Conservative shape for vendors whose Anthropic layer is not documented in detail. */
const CLASSIC_ANTHROPIC = { thinking: 'budget', effort: false, cacheControl: true, schema: BASE_SCHEMA } as const;

const ANTHROPIC: Partial<Record<Vendor, AnthropicDialect>> = {
  // DeepSeek — https://api-docs.deepseek.com/guides/anthropic_api (checked 2026-11-20):
  // thinking enabled|disabled (adaptive treated as enabled, budget ignored), `output_config` only
  // `effort`, `cache_control` ignored, `redacted_thinking` unsupported, the complete assistant
  // content (thinking + tool_use) must be passed back.
  deepseek: { vendor: 'deepseek', thinking: 'adaptive', effort: true, effortValues: ['low', 'high', 'max'], cacheControl: true, schema: BASE_SCHEMA },

  // Moonshot — https://platform.kimi.ai/docs/api/messages.md (checked 2026-11-20): K3 series
  // only, no `thinking` field (always thinks), `output_config.effort` low|high|max, top-level
  // `cache_control` (markers inside messages are ignored), `metadata.user_id` should be the
  // session id for cache hits.
  kimi: { vendor: 'kimi', thinking: 'none', effort: true, effortValues: ['low', 'high', 'max'], cacheControl: true, userIdCacheKey: true, schema: BASE_SCHEMA },

  // MiniMax — https://platform.minimax.io/docs/api-reference/text-anthropic-api.md (checked
  // 2026-11-20): `thinking.type` adaptive|disabled (M3 is off when omitted; M3.1-Flash cannot
  // be disabled), `output_config.effort` low..max for M3.1-Flash only, `tool_choice` only auto,
  // thinking blocks must be returned unchanged. Server tool `web_search_20250305`
  // (/docs/guides/server-tools.md) returns `server_tool_use` / `web_search_tool_result` blocks.
  minimax: {
    vendor: 'minimax',
    thinking: 'adaptive',
    alwaysThinks: /m3\.1/,
    effort: /m3\.1/,
    effortValues: ['low', 'medium', 'high', 'xhigh', 'max'],
    cacheControl: true,
    webSearchTool: { type: 'web_search_20250305', name: 'web_search' },
    schema: BASE_SCHEMA,
  },

  // Xiaomi MiMo — https://mimo.mi.com/static/docs/api/chat/anthropic-api-post.md (checked
  // 2026-11-20): documented fields are model, messages, max_tokens, system, stream, temperature,
  // top_p, stop_sequences, thinking ({type: enabled|disabled}), tool_choice (auto), tools — no
  // effort, no cache markers. Thinking blocks should be kept in later turns.
  mimo: { vendor: 'mimo', thinking: 'enabled', effort: false, cacheControl: false, schema: BASE_SCHEMA },

  // Tencent TokenHub — https://cloud.tencent.com/document/product/1823/135874 (checked
  // 2026-11-20): thinking enabled (+budget_tokens < max_tokens) | disabled | adaptive,
  // `output_config.effort` accepted by most models, `cache_control` partially supported,
  // `web_search_20250305` support varies by model (left off).
  hunyuan: { vendor: 'hunyuan', thinking: 'budget', effort: true, cacheControl: true, schema: BASE_SCHEMA },

  // Alibaba Model Studio — https://help.aliyun.com/zh/model-studio/qwen4-max (checked
  // 2026-11-20): Anthropic Messages takes `output_config.effort` with the Chat values; the
  // thinking shape on that endpoint is not documented (unverified), so the classic one is used.
  qwen: { vendor: 'qwen', ...CLASSIC_ANTHROPIC, effort: /qwen4-max|qwen3\.8/ },

  // Unverified Anthropic layers (Zhipu /api/anthropic, Ark /api/compatible|/api/coding|/api/plan,
  // StepFun /step_plan, Qianfan /anthropic/coding, Astron): checked 2026-11-20, no field-level
  // documentation found. Classic `thinking: {type: "enabled", budget_tokens}` and no effort.
  glm: { vendor: 'glm', ...CLASSIC_ANTHROPIC },
  doubao: { vendor: 'doubao', ...CLASSIC_ANTHROPIC },
  stepfun: { vendor: 'stepfun', ...CLASSIC_ANTHROPIC },
  ernie: { vendor: 'ernie', ...CLASSIC_ANTHROPIC },
  spark: { vendor: 'spark', ...CLASSIC_ANTHROPIC },
  // xAI's Anthropic-compatible endpoint is deprecated (https://docs.x.ai/developers/rest-api-reference/inference/legacy).
  grok: { vendor: 'grok', thinking: 'none', effort: false, cacheControl: false, schema: { drop: META_KEYWORDS, rootObject: true } },
};

/** The Anthropic dialect for a non-Claude model: the host's rules when known, else the family's. */
export function anthropicDialect(family: ModelFamily, provider: Provider): AnthropicDialect {
  const hv = hostVendor(provider);
  return (hv && ANTHROPIC[hv]) || ANTHROPIC[family] || DEFAULT_ANTHROPIC;
}

// ───────────── Shared helpers ─────────────

/** Map our effort name onto the closest level a vendor supports. */
export function mapEffort(effort: string, supported: readonly string[]): string {
  if (supported.includes(effort)) return effort;
  // The vendors' own fallbacks (DeepSeek, Qwen, Ark…) send medium and xhigh to high.
  if ((effort === 'medium' || effort === 'xhigh') && supported.includes('high')) return 'high';
  const order = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const idx = order.indexOf(effort);
  if (idx < 0) return supported[supported.length - 1];
  // Otherwise the nearest supported level, preferring the higher one on a tie.
  let best = supported[supported.length - 1];
  let bestDist = Infinity;
  for (const s of supported) {
    const j = order.indexOf(s);
    if (j < 0) continue;
    const d = Math.abs(j - idx) - (j > idx ? 0.5 : 0);
    if (d < bestDist) {
      bestDist = d;
      best = s;
    }
  }
  return best;
}

/** Whether an assistant turn was written by a model of the same family (its reasoning is readable). */
export function sameFamily(originModel: string, family: ModelFamily): boolean {
  return detectFamily(bareModelId(originModel)) === family;
}
