import type { ModelInfo, Provider, ProviderType, Settings, UsageInfo } from '../../../../shared/types.ts';
import { ProviderError } from '../../../net.ts';
import { getOfficialAccess } from '../../../providers/accounts/credentials.ts';
import { anthropic, claudeLinkedBilling } from './anthropic.ts';
import { gemini, geminiOAuth } from './gemini.ts';
import { openaiChat } from './openai-chat.ts';
import { chatgptPlan, openaiResponses } from './openai-responses.ts';
import { redactOfficialError } from './official.ts';
import type { OfficialAccess, OfficialProtocolAdapter } from './official.ts';
import type { ModelRequest, ProtocolAdapter, StreamEvent } from './types.ts';

const ADAPTERS: Partial<Record<ProviderType, ProtocolAdapter>> = {
  'openai-responses': openaiResponses,
  'openai-chat': openaiChat,
  anthropic,
  gemini,
};

const OFFICIAL_ADAPTERS: Record<NonNullable<Provider['officialAccount']>, OfficialProtocolAdapter> = {
  chatgpt: chatgptPlan,
  gemini: geminiOAuth,
  claude: claudeLinkedBilling,
};

export function adapterFor(type: ProviderType): ProtocolAdapter {
  const a = ADAPTERS[type];
  if (!a) throw new ProviderError('INVALID_REQUEST', `The built-in engine does not speak “${type}”.`);
  return a;
}

export function streamModel(req: ModelRequest): AsyncGenerator<StreamEvent> {
  return req.provider.officialAccount ? streamOfficial(req) : adapterFor(req.provider.type).stream(req);
}

function officialAdapter(provider: Provider): OfficialProtocolAdapter {
  const vendor = provider.officialAccount;
  if (!vendor || !Object.hasOwn(OFFICIAL_ADAPTERS, vendor)) throw new ProviderError('INVALID_REQUEST', 'Unknown managed OAuth provider.');
  return OFFICIAL_ADAPTERS[vendor];
}

async function* streamOfficial(req: ModelRequest): AsyncGenerator<StreamEvent> {
  const adapter = officialAdapter(req.provider);
  const access = await getOfficialAccess(req.provider, req.settings, req.signal);
  try {
    yield* adapter.stream(req, access);
  } catch (e) {
    throw redactOfficialError(e, access);
  }
}

/** Discover the catalog with credentials that may still be pending sign-in. */
export async function listOfficialModels(provider: Provider, settings: Settings, access: OfficialAccess, signal?: AbortSignal): Promise<ModelInfo[]> {
  try {
    return await officialAdapter(provider).listModels(provider, settings, access, signal);
  } catch (e) {
    throw redactOfficialError(e, access);
  }
}

export async function listModels(provider: Provider, settings: Settings): Promise<ModelInfo[]> {
  if (!provider.officialAccount) return adapterFor(provider.type).listModels(provider, settings);
  return listOfficialModels(provider, settings, await getOfficialAccess(provider, settings));
}

/**
 * Run a request to completion and return just the text (titles, summaries, commit messages).
 * `onUsage` gets the tokens the request used, for the usage meter.
 */
export async function completeText(req: ModelRequest, onUsage?: (u: UsageInfo) => void): Promise<string> {
  let text = '';
  for await (const ev of streamModel(req)) {
    if (ev.type === 'text') text += ev.text;
    else if (ev.type === 'usage') onUsage?.(ev.usage);
    else if (ev.type === 'done' && !text) {
      text = ev.message.parts
        .filter((p) => p.t === 'text')
        .map((p) => (p as { text: string }).text)
        .join('');
    }
  }
  return text.trim();
}
