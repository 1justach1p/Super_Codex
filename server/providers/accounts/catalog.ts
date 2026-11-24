import type { OfficialAccountChannel, OfficialAccountVendor, Provider } from '../../../shared/types.ts';
import { CHATGPT_API, GEMINI_API } from './oauth.ts';

export const ACCOUNT_PROVIDERS: Record<OfficialAccountVendor, Pick<Provider, 'name' | 'type' | 'baseUrl' | 'icon' | 'website'>> = {
  chatgpt: { name: 'ChatGPT', type: 'openai-responses', baseUrl: CHATGPT_API, icon: 'openai', website: 'https://chatgpt.com/settings/usage' },
  gemini: { name: 'Gemini Google Cloud', type: 'gemini', baseUrl: GEMINI_API, icon: 'gemini', website: 'https://aistudio.google.com/docs/oauth' },
  claude: { name: 'Claude Console', type: 'anthropic', baseUrl: 'https://api.anthropic.com', icon: 'anthropic', website: 'https://platform.claude.com/docs/en/manage-claude/oauth-apps/organization-billing-connections' },
};

type Channel = Omit<OfficialAccountChannel, 'connections'>;

export function officialChannels(claudeOAuth: boolean): Channel[] {
  const claude: Channel[] = claudeOAuth ? [{ id: 'claude', name: 'Claude Console', icon: 'anthropic', mode: 'oauth', billing: 'api', presetIds: [], website: ACCOUNT_PROVIDERS.claude.website }] : [];
  return [
    { id: 'chatgpt', name: 'ChatGPT', icon: 'openai', mode: 'oauth', billing: 'chatgpt-plan', presetIds: [], website: ACCOUNT_PROVIDERS.chatgpt.website },
    { id: 'openai-api', name: 'OpenAI API', icon: 'openai', mode: 'api-key', billing: 'api', presetIds: ['openai'] },
    ...claude,
    { id: 'claude-api', name: 'Claude API', icon: 'anthropic', mode: 'api-key', billing: 'api', presetIds: ['anthropic'], website: 'https://platform.claude.com/settings/keys' },
    { id: 'gemini', name: 'Gemini Google Cloud', icon: 'gemini', mode: 'oauth', billing: 'cloud', presetIds: ['gemini'], website: ACCOUNT_PROVIDERS.gemini.website },
    { id: 'grok', name: 'Grok', icon: 'grok', mode: 'api-key', billing: 'api', presetIds: ['xai'], website: 'https://console.x.ai' },
    { id: 'kimi', name: 'Kimi API', icon: 'kimi', mode: 'api-key', billing: 'api', presetIds: ['moonshot', 'moonshot-global'], website: 'https://platform.kimi.com' },
    { id: 'kimi-code', name: 'Kimi Code', icon: 'kimi', mode: 'api-key', billing: 'coding-plan', presetIds: ['kimi-coding-responses', 'kimi-coding-responses-global'], website: 'https://www.kimi.com/coding' },
    { id: 'deepseek', name: 'DeepSeek', icon: 'deepseek', mode: 'api-key', billing: 'api', presetIds: ['deepseek', 'deepseek-anthropic'], website: 'https://platform.deepseek.com/api_keys' },
    { id: 'glm', name: 'GLM', icon: 'glm', mode: 'api-key', billing: 'api', presetIds: ['zhipu-api', 'zai-api'], website: 'https://open.bigmodel.cn' },
    { id: 'qwen', name: 'Qwen', icon: 'qwen', mode: 'api-key', billing: 'api', presetIds: ['qwen'] },
    { id: 'minimax', name: 'MiniMax', icon: 'minimax', mode: 'api-key', billing: 'api', presetIds: ['minimax'] },
    { id: 'doubao', name: 'Doubao', icon: 'doubao', mode: 'api-key', billing: 'api', presetIds: ['doubao'] },
    { id: 'mistral', name: 'Mistral', icon: 'mistral', mode: 'api-key', billing: 'api', presetIds: ['mistral'] },
  ];
}
