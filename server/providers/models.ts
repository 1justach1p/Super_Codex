import type { ModelFamily, ModelInfo, ToolProfile } from '../../shared/types.ts';
import { catalogModelFacts } from './ccswitch/modelTable.ts';

/**
 * The vendor family of a model id, with or without aggregator prefixes (`z-ai/glm-5.3-flash`,
 * `moonshotai/kimi-k3.1-pro`, `tencent/hy3`). Model platforms that host other vendors' models
 * under date-suffixed ids (Ark `glm-5-3-flash-260828`, TokenHub `deepseek-v4-flash-202605`)
 * resolve to the model's own family; the protocol dialects account for the host separately.
 */
export function detectFamily(id: string): ModelFamily {
  const s = id.toLowerCase();
  if (/claude|fable|mythos|\bopus\b|\bsonnet\b|\bhaiku\b/.test(s)) return 'claude';
  // Not Gemma: Google's open models have neither Gemini's limits nor its thinking controls.
  if (/gemini/.test(s)) return 'gemini';
  // Kimi Code also lists bare `k3` / `k3-256k`.
  if (/kimi|moonshot|(^|\/)k\d(\.\d+)?(-[a-z0-9]+)*$/.test(s)) return 'kimi';
  if (/deepseek/.test(s)) return 'deepseek';
  if (/qwen|qwq|qvq/.test(s)) return 'qwen';
  if (/glm|zhipu|chatglm/.test(s)) return 'glm';
  if (/grok/.test(s)) return 'grok';
  if (/minimax|abab/.test(s)) return 'minimax';
  if (/(^|[/_-])mimo([-_.]|$)|xiaomi/.test(s)) return 'mimo';
  // `hy3`, `hy4-flash`, `hunyuan-t1`, Tencent Token Plan's `tc-code-latest` router.
  if (/hunyuan|(^|[/_-])hy\d|(^|\/)tc-code-|tencent\//.test(s)) return 'hunyuan';
  // Doubao / Seed models, Ark's `ark-code-latest` router and Ark endpoint ids (`ep-20261101123456-abcde`).
  if (/doubao|bytedance|(^|[/_-])seed-|(^|\/)ark-code-|(^|\/)ep-\d{14}-/.test(s)) return 'doubao';
  if (/stepfun|(^|[/_-])step-?\d/.test(s)) return 'stepfun';
  if (/ernie|wenxin|qianfan/.test(s)) return 'ernie';
  if (/mistral|ministral|codestral|devstral|magistral|pixtral|voxtral/.test(s)) return 'mistral';
  if (/llama/.test(s)) return 'llama';
  if (/(^|[/_-])(gpt|chatgpt|codex|o[134])([-.\d]|$)|davinci/.test(s)) return 'gpt';
  // After GPT, so `gpt-5.3-codex-spark` stays GPT. Astron Coding Plan ids: `xsparkx2`, `xsparkx2agent`.
  if (/iflytek|xunfei|(^|\/)(spark|astron)([-.\d]|$)|(^|\/)xspark|^(4\.0ultra|generalv\d)/.test(s)) return 'spark';
  return 'other';
}

/**
 * The tool vocabulary of the family vendor's own coding agent (see `ToolProfile`). Families
 * without an established harness of their own get the closest one; anything unknown (including
 * families added later) falls back to the neutral `generic` set.
 */
export function profileFor(family: ModelFamily): ToolProfile {
  switch (family as string) {
    case 'gpt':
      return 'codex';
    case 'claude':
      return 'claude';
    case 'gemini':
      return 'gemini';
    case 'qwen':
      return 'qwen';
    case 'kimi':
      // Kimi Code 2.x is the harness Moonshot ships today; the Kimi CLI 1.x vocabulary (`kimi`)
      // remains available for a model entry that asks for it explicitly.
      return 'kimi-code';
    case 'deepseek':
      return 'deepseek';
    case 'glm':
      return 'glm';
    case 'grok':
      return 'grok';
    case 'mimo':
      return 'mimo';
    case 'minimax':
      return 'minimax';
    case 'hunyuan':
      return 'hunyuan';
    case 'doubao':
      // Volcengine's coding plan targets Claude Code through its Anthropic-compatible endpoint.
      return 'claude';
    default:
      return 'generic';
  }
}

interface Known {
  match: RegExp;
  info: Partial<ModelInfo>;
}

const M = 1_000_000;

/**
 * Facts for first-party models, taken from each vendor's documentation (2026-11).
 * Anything not matched here falls back to family defaults and to whatever the provider's
 * model-listing endpoint reports, so new models work without a code change.
 */
const KNOWN: Known[] = [
  // ── Anthropic ──
  { match: /^claude-(fable|mythos)-5(-[12])?$/, info: { contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', vision: true, fast: true } },
  { match: /^claude-fable-5-2$/, info: { name: 'Claude Fable 5.2', price: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 } } },
  { match: /^claude-fable-5-1$/, info: { name: 'Claude Fable 5.1', price: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 } } },
  { match: /^claude-fable-5$/, info: { name: 'Claude Fable 5', price: { input: 10, output: 50, cacheRead: 1, cacheWrite: 12.5 } } },
  { match: /^claude-opus-5-5$/, info: { name: 'Claude Opus 5.5', contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', vision: true, fast: true, price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } } },
  { match: /^claude-opus-5$/, info: { name: 'Claude Opus 5', contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', vision: true, price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } },
  { match: /^claude-opus-4-[78]$/, info: { contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', vision: true, price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } },
  { match: /^claude-opus-4-6$/, info: { name: 'Claude Opus 4.6', contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', vision: true, price: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 } } },
  { match: /^claude-sonnet-5-5$/, info: { name: 'Claude Sonnet 5.5', contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', vision: true, price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } } },
  { match: /^claude-sonnet-5$/, info: { name: 'Claude Sonnet 5', contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', vision: true, price: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 } } },
  { match: /^claude-sonnet-4-6$/, info: { name: 'Claude Sonnet 4.6', contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'max'], defaultEffort: 'high', vision: true, price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } } },
  { match: /^claude-haiku-5-5$/, info: { name: 'Claude Haiku 5.5', contextWindow: M, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', vision: true, price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 } } },
  { match: /^claude-haiku-4-5/, info: { name: 'Claude Haiku 4.5', contextWindow: 200_000, maxOutput: 64_000, efforts: [], vision: true, price: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } },
  // ── OpenAI ──
  { match: /^gpt-6\.2-(astra|sol)$/, info: { contextWindow: 1_050_000, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', vision: true, fast: true } },
  { match: /^gpt-6(\.1)?-(terra|luna)$/, info: { contextWindow: 1_050_000, maxOutput: 128_000, efforts: ['none', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', vision: true } },
  // ── Google ──
  { match: /^gemini-4-(neon|hydrogen)$/, info: { contextWindow: M, maxOutput: 64_000, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', vision: true } },
  { match: /^gemini-4-(carbon|argon)$/, info: { contextWindow: M, maxOutput: 64_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', vision: true } },
  { match: /^gemini-3\.8-flash$/, info: { contextWindow: M, maxOutput: 64_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', vision: true } },
  { match: /^gemini-3\.(6-flash|1-flash-lite)$|^gemini-3-flash-preview$/, info: { contextWindow: M, maxOutput: 64_000, efforts: ['minimal', 'low', 'medium', 'high'], defaultEffort: 'medium', vision: true } },
  { match: /^gemini-3\.5-flash-lite$/, info: { contextWindow: M, maxOutput: 64_000, efforts: ['minimal', 'low', 'medium', 'high'], defaultEffort: 'minimal', vision: true } },
  { match: /^gemini-3\.1-pro-preview/, info: { contextWindow: M, maxOutput: 64_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', vision: true } },
  // ── Moonshot ──
  { match: /^kimi-k3(\.\d+)?(-pro)?(-highspeed)?$/, info: { contextWindow: 1_048_576, maxOutput: 131_072, efforts: ['low', 'high', 'max'], defaultEffort: 'high', vision: true } },
  { match: /^kimi-for-coding$/, info: { contextWindow: 1_048_576, maxOutput: 131_072, efforts: ['low', 'high', 'max'], defaultEffort: 'high', vision: true } },
  { match: /^kimi-k2/, info: { contextWindow: 262_144, maxOutput: 32_768, efforts: ['off', 'high'], defaultEffort: 'high' } },
  // platform.kimi.ai/docs/api/models-overview.md (2026-11-20): K2.7 Code always thinks (only
  // `thinking.type: "enabled"`), K2.6 can turn it off; both 256K and multimodal.
  { match: /^kimi-k2\.[67]/, info: { vision: true } },
  { match: /^kimi-k2\.7-code/, info: { efforts: [] } },
  // Kimi Code (api.kimi.com/coding): `k3` (1M with the plan's entitlement), `k3-256k`, highspeed router.
  { match: /^k3(-256k)?$/, info: { efforts: ['low', 'high', 'max'], defaultEffort: 'high', vision: true } },
  { match: /^kimi-for-coding-highspeed$/, info: { efforts: [] } },
  // ── DeepSeek ── api-docs.deepseek.com/quick_start/pricing (2026-11-20): 1M context, 384K
  // output; deepseek-flash (V4.1 Flash 1017, also serving the legacy v4-flash names) reads images,
  // deepseek-v4-pro does not. Peak-hour prices.
  { match: /^deepseek-(flash|v4(\.\d+)?-(flash|pro))/, info: { contextWindow: M, maxOutput: 384_000, efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' } },
  { match: /^deepseek-(flash|v4(\.\d+)?-flash)/, info: { vision: true, price: { input: 0.3, output: 1.2, cacheRead: 0.006 } } },
  { match: /^deepseek-v4(\.\d+)?-pro/, info: { vision: false, price: { input: 1.32, output: 3.96, cacheRead: 0.044 } } },
  // ── xAI ── docs.x.ai/docs/models and /docs/guides/reasoning (2026-11-20): reasoning cannot be
  // disabled; 4.6/4.7 take low…xhigh, 4.5 low…high. Prices below 200K prompt tokens.
  { match: /^grok-4\.[67]($|-)/, info: { contextWindow: 500_000, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', vision: true, price: { input: 2, output: 6, cacheRead: 0.5 } } },
  { match: /^grok-4\.5($|-)/, info: { contextWindow: 500_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', vision: true, price: { input: 2, output: 6, cacheRead: 0.3 } } },
  { match: /^grok-4\.(3|20)($|-)/, info: { contextWindow: M, efforts: [], price: { input: 1.25, output: 2.5, cacheRead: 0.2 } } },
  // ── Zhipu ── docs.bigmodel.cn/cn/guide/models/text/glm-5.3, …/vlm/glm-5.3-flash, the chat API
  // reference and docs.z.ai/guides/overview/pricing (2026-11-20): GLM-5.3 family always thinks,
  // reasoning_effort low|high|max (default max), 1M context, 128K output; GLM-5.2 takes
  // none…max; GLM-5.x/4.6/4.7 can switch thinking off. USD prices from z.ai.
  { match: /^glm-5[.-]3/, info: { contextWindow: 1_048_576, maxOutput: 131_072, efforts: ['low', 'high', 'max'], defaultEffort: 'max', vision: false, price: { input: 1.4, output: 4.4, cacheRead: 0.26 } } },
  { match: /^glm-5[.-]3-flash/, info: { vision: true, price: { input: 0.15, output: 0.5, cacheRead: 0.03 } } },
  { match: /^glm-5[.-]3-flashx/, info: { price: { input: 0.37, output: 1.25, cacheRead: 0.075 } } },
  { match: /^glm-5[.-]2/, info: { maxOutput: 131_072, efforts: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'max', price: { input: 1.4, output: 4.4, cacheRead: 0.26 } } },
  { match: /^glm-5([.-]1)?(-turbo)?$|^glm-5v-turbo$/, info: { maxOutput: 131_072, efforts: ['off', 'high'], defaultEffort: 'high' } },
  { match: /^glm-5[.-]1$/, info: { price: { input: 1.4, output: 4.4, cacheRead: 0.26 } } },
  { match: /^glm-5$/, info: { price: { input: 1, output: 3.2, cacheRead: 0.2 } } },
  { match: /^glm-5v-turbo$/, info: { vision: true } },
  { match: /^glm-4\.[67]$/, info: { maxOutput: 131_072, efforts: ['off', 'high'], defaultEffort: 'high', price: { input: 0.6, output: 2.2, cacheRead: 0.11 } } },
  // ── Xiaomi ── mimo.mi.com/static/docs/quick-start/summary/model.md and /price/pay-as-you-go.md
  // (2026-11-20): 1M context, 128K output, full-modal input; thinking is on/off only. Overseas prices.
  { match: /^mimo-v2\.6-(pro|flash)(-ultraspeed)?$/, info: { contextWindow: 1_048_576, maxOutput: 131_072, efforts: ['off', 'high'], defaultEffort: 'high', vision: true } },
  { match: /^mimo-v2\.6-pro$/, info: { name: 'MiMo V2.6 Pro', price: { input: 0.435, output: 0.87, cacheRead: 0.0036 } } },
  { match: /^mimo-v2\.6-flash$/, info: { name: 'MiMo V2.6 Flash', price: { input: 0.14, output: 0.28, cacheRead: 0.0028 } } },
  { match: /^mimo-v2\.6-pro-ultraspeed$/, info: { name: 'MiMo V2.6 Pro UltraSpeed', price: { input: 4.35, output: 8.7, cacheRead: 0.036 } } },
  // ── MiniMax ── platform.minimax.io/docs/api-reference/text-openai-api.md and
  // /docs/pricing/overview.md (2026-11-20): M3.1-Flash always thinks, low…max (default max);
  // M3 thinking on/off only. Both 1M context, text+image+video input. M2.5/M2.7 retired 2026-11-18.
  { match: /^minimax-m3\.1-flash/, info: { name: 'MiniMax-M3.1-Flash', contextWindow: M, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'max', vision: true, price: { input: 0.15, output: 0.6, cacheRead: 0.015 } } },
  { match: /^minimax-m3$/, info: { name: 'MiniMax-M3', contextWindow: M, efforts: ['off', 'high'], defaultEffort: 'high', vision: true, price: { input: 0.3, output: 1.2, cacheRead: 0.06 } } },
  // ── Tencent ── cloud.tencent.com/document/product/1823/132252 and tencentcloud.com/…/1300/80637
  // (2026-11-20): hy4 / hy4-flash 1024K context (960K input), 64K output, effort high|no_think;
  // hy3 256K context, 128K output, low|high|none. hy4 is the first with image input.
  { match: /^hy4(-flash|-preview)?$/, info: { contextWindow: 1_048_576, maxOutput: 65_536, efforts: ['off', 'high'], defaultEffort: 'high', vision: false } },
  { match: /^hy4$/, info: { name: 'Hy4', vision: true } },
  { match: /^hy3(-preview)?$/, info: { efforts: ['off', 'low', 'high'], defaultEffort: 'high', vision: false } },
  // ── Alibaba ── help.aliyun.com/zh/model-studio/qwen4-max and the Chat Completions reference
  // (2026-11-20): qwen4-max low|high|xhigh (default high); qwen3.8 low|medium|xhigh (default
  // xhigh, 983,616 input tokens in thinking mode); hybrid models switch with enable_thinking.
  { match: /^qwen4-max/, info: { contextWindow: M, maxOutput: 131_072, efforts: ['off', 'low', 'high', 'xhigh'], defaultEffort: 'high', vision: true } },
  { match: /^qwen3\.8-(max|flash|27b)/, info: { efforts: ['off', 'low', 'medium', 'xhigh'], defaultEffort: 'xhigh', vision: true } },
  { match: /^qwen3\.8-2\.4t/, info: { efforts: ['low', 'medium', 'xhigh'], defaultEffort: 'xhigh', vision: false } },
  { match: /^qwen3\.7-max/, info: { efforts: ['off', 'high'], defaultEffort: 'high', vision: false } },
  { match: /^qwen3\.7-max-preview/, info: { efforts: ['high'] } },
  { match: /^qwen3\.[67]-(plus|flash)/, info: { efforts: ['off', 'high'], defaultEffort: 'high', vision: true } },
  { match: /^qwen3-coder-(plus|next|flash)/, info: { efforts: [], vision: false } },
  // ── ByteDance ── docs.volcengine.com/docs/82379/1449737 (2026-11-20): Seed 2.1 default high,
  // 2.0 default medium; "off" closes thinking. ark-code-latest (Coding / Agent Plan router) is
  // documented with low|medium|high only (CC Switch catalogue, Ark Codex docs 2026-08-24).
  { match: /^doubao-seed-2-[01]/, info: { efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high', vision: true } },
  { match: /^doubao-seed-2-0/, info: { defaultEffort: 'medium' } },
  { match: /^ark-code-latest$/, info: { efforts: ['low', 'medium', 'high'], defaultEffort: 'high', vision: false } },
  // ── StepFun ── platform.stepfun.com/docs/zh/guides/developer/reasoning (2026-11-20): three-level
  // models low|medium|high (default medium); step-5-preview has a 1M window and reads images.
  { match: /^step-5-preview/, info: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', vision: true } },
  { match: /^step-3\.7-flash/, info: { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', vision: true } },
  { match: /^step-3\.5-flash/, info: { efforts: [], vision: false } },
  { match: /^step-3\.5-flash-2603/, info: { efforts: ['low', 'high'], defaultEffort: 'high' } },
  // ── Mistral ── docs.mistral.ai/capabilities/reasoning (2026-11-20): Large 4 low|medium|high
  // (default high); Small 4 / Medium 3.5 reason with "high" and answer directly with "none".
  { match: /^mistral-large-4/, info: { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' } },
  { match: /^mistral-(small-2603|medium-3[.-]5)/, info: { efforts: ['off', 'high'], defaultEffort: 'high' } },
];

const FAMILY_DEFAULTS: Record<ModelFamily, Partial<ModelInfo>> = {
  gpt: { contextWindow: 272_000, maxOutput: 128_000, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'medium', vision: true },
  claude: { contextWindow: 200_000, maxOutput: 64_000, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'high', vision: true },
  gemini: { contextWindow: M, maxOutput: 64_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', vision: true },
  kimi: { contextWindow: 262_144, maxOutput: 32_768, efforts: ['low', 'high', 'max'], defaultEffort: 'high' },
  deepseek: { contextWindow: M, maxOutput: 64_000, efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high' },
  qwen: { contextWindow: 256_000, maxOutput: 32_768, efforts: [] },
  // GLM-4.5 and later switch thinking with `thinking.type` (docs.bigmodel.cn, 2026-11-20).
  glm: { contextWindow: 200_000, maxOutput: 32_768, efforts: ['off', 'high'], defaultEffort: 'high' },
  grok: { contextWindow: 500_000, maxOutput: 32_768, efforts: ['low', 'medium', 'high'], defaultEffort: 'high', vision: true },
  minimax: { contextWindow: M, maxOutput: 32_768, efforts: ['off', 'high'], defaultEffort: 'high' },
  mistral: { contextWindow: 128_000, maxOutput: 16_384, efforts: [] },
  llama: { contextWindow: 128_000, maxOutput: 8192, efforts: [] },
  mimo: { contextWindow: 1_048_576, maxOutput: 32_768, efforts: ['off', 'high'], defaultEffort: 'high', vision: true },
  hunyuan: { contextWindow: 256_000, maxOutput: 32_768, efforts: ['off', 'high'], defaultEffort: 'high' },
  doubao: { contextWindow: 256_000, maxOutput: 32_768, efforts: ['off', 'low', 'medium', 'high'], defaultEffort: 'high', vision: true },
  stepfun: { contextWindow: 256_000, maxOutput: 32_768, efforts: [] },
  ernie: { contextWindow: 128_000, maxOutput: 16_384, efforts: [] },
  spark: { contextWindow: 128_000, maxOutput: 16_384, efforts: [] },
  other: { contextWindow: 128_000, maxOutput: 16_384, efforts: [] },
};

/** Strip provider prefixes and Claude Code's `[1m]` suffix to reach the bare model id. */
export function bareModelId(id: string): string {
  return id.replace(/\[[^\]]*\]$/, '').split('/').pop()!.trim();
}

/** Fill in anything missing on a model entry from the knowledge base. Explicit fields always win. */
/** Reasoning levels the vendors use, from none to the most. */
const EFFORT_ORDER = ['none', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** `list` with `effort` put where it belongs among the known levels (at the end if it is not one of them). */
export function withEffort(list: readonly string[], effort: string): string[] {
  if (list.includes(effort)) return [...list];
  const rank = EFFORT_ORDER.indexOf(effort);
  const at = rank < 0 ? -1 : list.findIndex((e) => EFFORT_ORDER.indexOf(e) > rank);
  return at < 0 ? [...list, effort] : [...list.slice(0, at), effort, ...list.slice(at)];
}

export function enrichModel(m: ModelInfo): ModelInfo {
  const bare = bareModelId(m.id);
  const family = m.family ?? detectFamily(bare);
  let known: Partial<ModelInfo> = {};
  for (const k of KNOWN) if (k.match.test(bare.toLowerCase())) known = { ...known, ...k.info };
  // Hand-checked limits from the CC Switch catalogue beat family guesses, never our own table.
  const base = { ...FAMILY_DEFAULTS[family], ...(catalogModelFacts(bare) ?? {}), ...known };
  const out: ModelInfo = { ...base, ...stripUndefined(m), family, profile: m.profile ?? profileFor(family) };
  if (/\[1m\]$/i.test(m.id)) out.contextWindow = Math.max(out.contextWindow ?? 0, M);
  // A level given for this model outright, with no list beside it (a profile brought in from
  // another tool that runs the model at `ultra`, say): the endpoint takes it, so it joins the
  // levels we know of rather than being replaced by one of them.
  if (m.defaultEffort && m.efforts == null && out.efforts?.length && !out.efforts.includes(m.defaultEffort) && EFFORT_ORDER.includes(m.defaultEffort)) {
    out.efforts = withEffort(out.efforts, m.defaultEffort);
  }
  if (out.efforts?.length && (!out.defaultEffort || !out.efforts.includes(out.defaultEffort))) {
    out.defaultEffort = out.efforts.includes('high') ? 'high' : out.efforts[Math.floor(out.efforts.length / 2)];
  }
  // A model with no configurable reasoning levels must not inherit the family's default level.
  if (out.efforts && !out.efforts.length && m.defaultEffort === undefined) delete out.defaultEffort;
  out.name ??= prettyModelName(bare);
  return out;
}

function stripUndefined<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as T;
}

/** `gpt-6.2-sol` → `GPT-6.2-Sol`, `claude-opus-5-5` → `Claude Opus 5.5`, `kimi-k3.1-pro` → `Kimi K3.1 Pro`. */
export function prettyModelName(id: string): string {
  const s = bareModelId(id);
  if (/^gpt-/i.test(s)) {
    return s
      .split('-')
      .map((p, i) => (i === 0 ? 'GPT' : /^\d/.test(p) ? p : p.charAt(0).toUpperCase() + p.slice(1)))
      .join('-');
  }
  if (/^claude-/i.test(s)) {
    const parts = s.replace(/-\d{8}$/, '').split('-').slice(1);
    const words: string[] = [];
    const nums: string[] = [];
    for (const p of parts) (/^\d+$/.test(p) ? nums : words).push(p);
    return `Claude ${words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')}${nums.length ? ' ' + nums.join('.') : ''}`.trim();
  }
  return (
    s
      // Ark spells versions with dashes: `doubao-seed-2-1-pro-260915` → Doubao Seed 2.1 Pro 260915.
      .replace(/^(doubao-seed-)(\d)-(\d)(?=-|$)/i, '$1$2.$3')
      .split(/[-_]/)
      .map((p) => (/^(k\d|v\d)/i.test(p) ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1)))
      .join(' ')
      .replace(/\bDeepseek\b/, 'DeepSeek')
      .replace(/\bGlm\b/, 'GLM')
      .replace(/\bQwen\b/, 'Qwen')
      .replace(/\bMimo\b/, 'MiMo')
      .replace(/\bMinimax\b/, 'MiniMax')
      .replace(/\bErnie\b/, 'ERNIE')
      .replace(/\bStepfun\b/, 'StepFun')
  );
}

/** Whether a listed model id is a chat/agent model we should offer (filters embeddings, audio, image…). */
export function isChatModel(id: string): boolean {
  const s = id.toLowerCase();
  if (/embed|whisper|tts|transcri|audio|speech|realtime|live|image|imagen|dall-?e|sora|veo|video|moderation|rerank|guard|lyria|music|aqa|robotics|computer-use|babbage|davinci-00|search-preview|nano-banana/.test(s)) return false;
  // Vendor media models: Grok Imagine / Voice, Doubao Seedream / Seedance / SeedEdit, MiniMax
  // Hailuo / H3 video, Qwen Wan / Paraformer / CosyVoice, speech recognition (`mimo-v2.5-asr`).
  return !/imagine|voice|seedream|seedance|seededit|hailuo|minimax-h\d|(^|\/)wan\d|paraformer|(^|[/_.-])asr([-_.]|$)/.test(s);
}

export function estimateCost(model: ModelInfo | undefined, u: { input: number; output: number; cacheRead?: number; cacheWrite?: number }): number {
  const p = model?.price;
  if (!p) return 0;
  const fresh = Math.max(0, u.input - (u.cacheRead ?? 0) - (u.cacheWrite ?? 0));
  return (
    (fresh * p.input + u.output * p.output + (u.cacheRead ?? 0) * (p.cacheRead ?? p.input * 0.1) + (u.cacheWrite ?? 0) * (p.cacheWrite ?? p.input * 1.25)) /
    1_000_000
  );
}
