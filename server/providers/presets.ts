import type { ModelInfo, ProviderPreset, ProviderType } from '../../shared/types.ts';
import { convertCatalog } from './ccswitch/adapter.ts';
import type { CatalogStats } from './ccswitch/adapter.ts';

const m = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, ...extra });

/**
 * Hand-written templates offered in "Add provider". Endpoints are the vendors' documented ones;
 * model lists are only seeds — the live list is fetched from the provider once a key is set.
 * `PRESETS` (below) adds the converted CC Switch catalogue to these.
 */
const OWN_PRESETS: ProviderPreset[] = [
  // ───────── Official CLIs (account login handled by the vendor's own client) ─────────
  {
    id: 'codex',
    name: 'Codex',
    type: 'codex',
    category: 'cli',
    official: true,
    icon: 'openai',
    website: 'https://chatgpt.com/codex',
    description: {
      'zh-CN': '通过官方 Codex CLI 使用 ChatGPT 账号登录（订阅额度），由 Codex 自己执行代理循环。',
      fr: 'Connexion avec votre compte ChatGPT via le CLI Codex officiel ; Codex exécute lui-même la boucle d’agent.',
      en: 'Sign in with your ChatGPT account through the official Codex CLI; Codex runs the agent loop itself.',
    },
  },
  {
    id: 'claude-code',
    name: 'Claude Code',
    type: 'claude-code',
    category: 'cli',
    official: true,
    icon: 'anthropic',
    website: 'https://claude.com/claude-code',
    description: {
      'zh-CN': '通过官方 Claude Code 使用其自身的登录状态，工具与权限完全由 Claude Code 处理。',
      fr: 'Utilise Claude Code officiel avec sa propre session ; outils et permissions sont gérés par Claude Code.',
      en: 'Drives the official Claude Code with its own login; tools and permissions are handled by Claude Code.',
    },
  },
  {
    id: 'gemini-cli',
    name: 'Gemini CLI',
    type: 'acp',
    category: 'cli',
    official: true,
    icon: 'gemini',
    website: 'https://github.com/google-gemini/gemini-cli',
    acp: { agent: 'gemini', command: 'gemini', args: ['--acp'] },
    description: {
      'zh-CN': '通过 ACP 协议驱动官方 Gemini CLI，可使用 Google 账号登录。',
      fr: 'Pilote le Gemini CLI officiel via le protocole ACP ; connexion avec un compte Google.',
      en: 'Drives the official Gemini CLI over ACP; sign in with a Google account.',
    },
  },
  {
    id: 'kimi-cli',
    name: 'Kimi Code CLI',
    type: 'acp',
    category: 'cli',
    official: true,
    icon: 'kimi',
    website: 'https://www.kimi.com/coding',
    acp: { agent: 'kimi', command: 'kimi', args: ['acp'] },
    description: {
      'zh-CN': '通过 ACP 协议驱动官方 Kimi CLI，可使用 Kimi 账号登录（Kimi Code 会员）。',
      fr: 'Pilote le Kimi CLI officiel via ACP ; connexion avec un compte Kimi (abonnement Kimi Code).',
      en: 'Drives the official Kimi CLI over ACP; sign in with a Kimi account (Kimi Code plan).',
    },
  },
  {
    id: 'opencode',
    name: 'opencode',
    type: 'acp',
    category: 'cli',
    icon: 'opencode',
    website: 'https://opencode.ai',
    acp: { agent: 'opencode', command: 'opencode', args: ['acp'] },
    description: { 'zh-CN': '通过 ACP 协议驱动 opencode。', fr: 'Pilote opencode via ACP.', en: 'Drives opencode over ACP.' },
  },
  {
    id: 'qwen-code',
    name: 'Qwen Code',
    type: 'acp',
    category: 'cli',
    icon: 'qwen',
    website: 'https://github.com/QwenLM/qwen-code',
    acp: { agent: 'qwen', command: 'qwen', args: ['--acp'] },
    description: { 'zh-CN': '通过 ACP 协议驱动 Qwen Code。', fr: 'Pilote Qwen Code via ACP.', en: 'Drives Qwen Code over ACP.' },
  },

  // ───────── First-party APIs ─────────
  {
    id: 'openai',
    name: 'OpenAI',
    type: 'openai-responses',
    category: 'official',
    icon: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    website: 'https://platform.openai.com',
    keyUrl: 'https://platform.openai.com/api-keys',
    models: [m('gpt-6.2-sol'), m('gpt-6.2-astra'), m('gpt-6.1-terra'), m('gpt-6-luna')],
  },
  {
    id: 'anthropic',
    name: 'Anthropic',
    type: 'anthropic',
    category: 'official',
    icon: 'anthropic',
    baseUrl: 'https://api.anthropic.com',
    website: 'https://platform.claude.com',
    keyUrl: 'https://platform.claude.com/settings/keys',
    models: [m('claude-opus-5-5'), m('claude-sonnet-5-5'), m('claude-haiku-5-5'), m('claude-fable-5-2')],
  },
  {
    id: 'gemini',
    name: 'Google Gemini',
    type: 'gemini',
    category: 'official',
    icon: 'gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    website: 'https://aistudio.google.com',
    keyUrl: 'https://aistudio.google.com/apikey',
    models: [m('gemini-4-hydrogen'), m('gemini-4-neon'), m('gemini-4-carbon'), m('gemini-4-argon'), m('gemini-3.8-flash'), m('gemini-3.6-flash')],
  },
  {
    id: 'moonshot',
    name: 'Kimi (Moonshot)',
    type: 'openai-chat',
    category: 'cn',
    icon: 'kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    website: 'https://platform.kimi.com',
    keyUrl: 'https://platform.kimi.com/console/api-keys',
    models: [m('kimi-k3.1-pro'), m('kimi-k3.1-pro-highspeed'), m('kimi-k3')],
  },
  {
    id: 'moonshot-global',
    name: 'Kimi Global',
    type: 'openai-chat',
    category: 'global',
    icon: 'kimi',
    baseUrl: 'https://api.moonshot.ai/v1',
    website: 'https://platform.moonshot.ai',
    keyUrl: 'https://platform.kimi.ai/console/api-keys',
    models: [m('kimi-k3.1-pro'), m('kimi-k3.1-pro-highspeed'), m('kimi-k3')],
  },
  {
    id: 'kimi-coding',
    name: 'Kimi For Coding',
    type: 'anthropic',
    category: 'cn',
    icon: 'kimi',
    baseUrl: 'https://api.kimi.com/coding/',
    website: 'https://www.kimi.com/coding',
    models: [m('kimi-for-coding')],
  },
  {
    id: 'kimi-coding-responses',
    name: 'Kimi Code (China)',
    type: 'openai-responses',
    category: 'cn',
    icon: 'kimi',
    baseUrl: 'https://api.kimi.com/coding/v1',
    website: 'https://www.kimi.com/code',
    keyUrl: 'https://www.kimi.com/code/console',
    plan: 'coding',
    models: [m('kimi-for-coding')],
  },
  {
    id: 'kimi-coding-responses-global',
    name: 'Kimi Code (International)',
    type: 'openai-responses',
    category: 'global',
    icon: 'kimi',
    baseUrl: 'https://api.kimi.ai/coding/v1',
    website: 'https://www.kimi.ai/code',
    keyUrl: 'https://www.kimi.ai/code/console',
    plan: 'coding',
    models: [m('kimi-for-coding')],
  },
  {
    id: 'deepseek',
    name: 'DeepSeek',
    type: 'openai-chat',
    category: 'cn',
    icon: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    website: 'https://platform.deepseek.com',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    models: [m('deepseek-flash'), m('deepseek-v4-pro')],
  },
  {
    id: 'deepseek-anthropic',
    name: 'DeepSeek (Anthropic API)',
    type: 'anthropic',
    category: 'cn',
    icon: 'deepseek',
    baseUrl: 'https://api.deepseek.com/anthropic',
    website: 'https://platform.deepseek.com',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    models: [m('deepseek-flash'), m('deepseek-v4-pro')],
  },
  {
    id: 'zhipu',
    name: '智谱 GLM',
    type: 'anthropic',
    category: 'cn',
    icon: 'glm',
    baseUrl: 'https://open.bigmodel.cn/api/anthropic',
    website: 'https://open.bigmodel.cn',
    models: [m('glm-5.3', { contextWindow: 1_000_000 })],
  },
  {
    id: 'zai',
    name: 'Z.ai GLM',
    type: 'anthropic',
    category: 'global',
    icon: 'glm',
    baseUrl: 'https://api.z.ai/api/anthropic',
    website: 'https://z.ai',
    models: [m('glm-5.3', { contextWindow: 1_000_000 })],
  },
  {
    id: 'zhipu-api',
    name: '智谱 GLM API',
    type: 'openai-chat',
    category: 'cn',
    icon: 'glm',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    website: 'https://open.bigmodel.cn',
    keyUrl: 'https://bigmodel.cn/usercenter/proj-mgmt/apikeys',
    vendor: 'zhipu',
    vendorName: 'Zhipu GLM',
    protocolLabel: 'OpenAI Chat',
    plan: 'payg',
    region: 'cn',
    models: [m('glm-5.3', { contextWindow: 1_000_000 })],
  },
  {
    id: 'zai-api',
    name: 'Z.ai GLM API',
    type: 'openai-chat',
    category: 'global',
    icon: 'glm',
    baseUrl: 'https://api.z.ai/api/paas/v4',
    website: 'https://z.ai',
    keyUrl: 'https://z.ai/manage-apikey/apikey-list',
    vendor: 'zhipu',
    vendorName: 'Zhipu GLM',
    protocolLabel: 'OpenAI Chat',
    plan: 'payg',
    region: 'intl',
    models: [m('glm-5.3', { contextWindow: 1_000_000 })],
  },
  {
    id: 'qwen',
    name: '通义千问 Qwen',
    type: 'openai-chat',
    category: 'cn',
    icon: 'qwen',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    website: 'https://bailian.console.aliyun.com',
    models: [m('qwen3.8-max', { contextWindow: 1_000_000 }), m('qwen3.7-plus', { contextWindow: 1_000_000 })],
  },
  {
    id: 'minimax',
    name: 'MiniMax',
    type: 'anthropic',
    category: 'cn',
    icon: 'minimax',
    baseUrl: 'https://api.minimax.cn/anthropic',
    website: 'https://platform.minimaxi.com',
    models: [m('MiniMax-M3.1-Flash', { contextWindow: 1_000_000 })],
  },
  {
    id: 'doubao',
    name: '火山方舟 Doubao',
    type: 'openai-chat',
    category: 'cn',
    icon: 'doubao',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    website: 'https://console.volcengine.com/ark',
    models: [m('doubao-seed-2-1-pro-260915')],
  },
  {
    id: 'xai',
    name: 'xAI Grok',
    // xAI's documentation names the Responses API as the current one (encrypted reasoning,
    // built-in web search); Chat Completions and /v1/messages are deprecated there.
    type: 'openai-responses',
    category: 'global',
    icon: 'grok',
    baseUrl: 'https://api.x.ai/v1',
    website: 'https://console.x.ai',
    keyUrl: 'https://console.x.ai/team/default/api-keys',
    models: [m('grok-4.7'), m('grok-4.6'), m('grok-4.5')],
    defaultModel: 'grok-4.7',
  },
  {
    id: 'mistral',
    name: 'Mistral',
    type: 'openai-chat',
    category: 'global',
    icon: 'mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    website: 'https://console.mistral.ai',
    models: [],
  },

  // ───────── Aggregators ─────────
  {
    id: 'openrouter',
    name: 'OpenRouter',
    type: 'openai-chat',
    category: 'aggregator',
    icon: 'openrouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    website: 'https://openrouter.ai',
    keyUrl: 'https://openrouter.ai/keys',
    models: [],
  },
  {
    id: 'siliconflow',
    name: '硅基流动 SiliconFlow',
    type: 'openai-chat',
    category: 'aggregator',
    icon: 'siliconflow',
    baseUrl: 'https://api.siliconflow.cn/v1',
    website: 'https://siliconflow.cn',
    models: [],
  },
  {
    id: 'opencode-zen',
    name: 'OpenCode Zen',
    type: 'anthropic',
    category: 'aggregator',
    icon: 'opencode',
    baseUrl: 'https://opencode.ai/zen',
    website: 'https://opencode.ai/zen',
    models: [],
  },

  // ───────── Local runtimes ─────────
  {
    id: 'ollama',
    name: 'Ollama',
    type: 'openai-chat',
    category: 'local',
    icon: 'ollama',
    baseUrl: 'http://localhost:11434/v1',
    website: 'https://ollama.com',
    models: [],
  },
  {
    id: 'lmstudio',
    name: 'LM Studio',
    type: 'openai-chat',
    category: 'local',
    icon: 'lmstudio',
    baseUrl: 'http://localhost:1234/v1',
    website: 'https://lmstudio.ai',
    models: [],
  },

  // ───────── Bring-your-own endpoint (relays, gateways) ─────────
  {
    id: 'custom-responses',
    name: 'Custom · OpenAI Responses',
    type: 'openai-responses',
    category: 'aggregator',
    description: {
      'zh-CN': '任意兼容 OpenAI Responses 协议的中转 / 网关（Codex 类中转站）。',
      fr: 'N’importe quel relais ou passerelle compatible avec l’API OpenAI Responses.',
      en: 'Any relay or gateway that speaks the OpenAI Responses API.',
    },
  },
  {
    id: 'custom-chat',
    name: 'Custom · OpenAI Chat Completions',
    type: 'openai-chat',
    category: 'aggregator',
    description: {
      'zh-CN': '任意兼容 OpenAI Chat Completions 协议的服务。',
      fr: 'N’importe quel service compatible avec OpenAI Chat Completions.',
      en: 'Any service that speaks OpenAI Chat Completions.',
    },
  },
  {
    id: 'custom-anthropic',
    name: 'Custom · Anthropic Messages',
    type: 'anthropic',
    category: 'aggregator',
    description: {
      'zh-CN': '任意兼容 Anthropic Messages 协议的中转 / 网关（Claude Code 类中转站）。',
      fr: 'N’importe quel relais compatible avec l’API Anthropic Messages.',
      en: 'Any relay or gateway that speaks the Anthropic Messages API.',
    },
  },
  {
    id: 'custom-gemini',
    name: 'Custom · Gemini',
    type: 'gemini',
    category: 'aggregator',
    description: {
      'zh-CN': '任意兼容 Gemini 原生协议的服务。',
      fr: 'N’importe quel service compatible avec l’API native Gemini.',
      en: 'Any service that speaks the native Gemini API.',
    },
  },
];

/**
 * The CC Switch catalogue (see `./ccswitch/README.md`), converted to our preset shape. Hand-written
 * entries win on the same protocol + endpoint and keep their ids; they only gain the vendor
 * grouping fields (and mirrors / models URL) of the entry they replace.
 */
const converted = convertCatalog(OWN_PRESETS);

/** Conversion counts per source app and protocol (exclusions, merges), for diagnostics and tests. */
export const CATALOG_STATS: CatalogStats = converted.stats;

function withGrouping(p: ProviderPreset): ProviderPreset {
  const extra = converted.adopt.get(p.id);
  if (!extra) return p;
  const out: ProviderPreset = { ...extra, ...p };
  if (!p.endpointCandidates && extra.endpointCandidates) out.endpointCandidates = extra.endpointCandidates;
  return out;
}

const isCustom = (p: ProviderPreset) => p.id.startsWith('custom-');

/**
 * The protocol each vendor's endpoints are best used with for agent work, from the vendors'
 * API documentation as checked in 2026-11 (details and sources: `protocols/dialects.ts`).
 * The matching edition is offered first in "Add provider".
 */
const BEST_PROTOCOL: Record<string, ProviderType> = {
  'xai-grok': 'openai-responses',
  volcengine: 'openai-responses',
  minimax: 'anthropic',
  zhipu: 'openai-chat',
  'xiaomi-mimo': 'openai-chat',
  tencent: 'openai-chat',
  qianwen: 'openai-chat',
  qwencloud: 'openai-chat',
  deepseek: 'openai-chat',
  kimi: 'openai-chat',
};

function withRecommendation(p: ProviderPreset): ProviderPreset {
  const best = p.vendor ? BEST_PROTOCOL[p.vendor] : undefined;
  if (!best) return p;
  // Kimi's coding plan is the one case its documentation calls out: Responses on …/coding/v1.
  const kimiCoding = p.vendor === 'kimi' && /api\.kimi\.(com|ai)\/coding/.test(p.baseUrl ?? '');
  return p.type === (kimiCoding ? 'openai-responses' : best) ? { ...p, recommended: true } : p;
}

/** Everything offered in "Add provider": hand-written presets, the converted catalogue, then the blank `custom-*` templates. */
export const PRESETS: ProviderPreset[] = [...OWN_PRESETS.filter((p) => !isCustom(p)).map(withGrouping), ...converted.presets, ...OWN_PRESETS.filter(isCustom)].map(withRecommendation);
