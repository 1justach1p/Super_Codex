// Port of the Codex TOML helpers from CC Switch (https://github.com/farion1231/cc-switch),
// src/utils/providerConfigUtils.ts, main branch as of 2026-11-19 (v4.0.36).
// MIT License, Copyright (c) 2025 Jason Young; see ./LICENSE.
// Local edits (see ./README.md): re-implemented on top of `smol-toml` instead of the upstream
// line-based TOML scanner; only the read-side helpers the adapter needs are kept.

import { parse as parseToml } from 'smol-toml';

type Toml = Record<string, unknown>;

// 后端 codex_config::CHAT_WIRE_APIS / ANTHROPIC_WIRE_APIS 的前端副本
export const CODEX_CHAT_WIRE_API_VALUES: readonly string[] = ['chat', 'chat_completions', 'chat-completions', 'openai_chat', 'openai-chat', 'openai_chat_completions'];

export const CODEX_ANTHROPIC_WIRE_API_VALUES: readonly string[] = ['anthropic', 'anthropic_messages', 'anthropic-messages', 'messages', 'claude'];

export type CodexApiFormat = 'openai_responses' | 'openai_chat' | 'anthropic';

export const codexApiFormatFromWireApi = (wireApi: string | undefined | null): CodexApiFormat | undefined => {
  const v = (wireApi ?? '').trim().toLowerCase();
  if (CODEX_CHAT_WIRE_API_VALUES.includes(v)) return 'openai_chat';
  if (CODEX_ANTHROPIC_WIRE_API_VALUES.includes(v)) return 'anthropic';
  switch (v) {
    case 'responses':
    case 'openai_responses':
    case 'openai-responses':
      return 'openai_responses';
    default:
      return undefined;
  }
};

/** Parse a Codex `config.toml`; malformed text yields `undefined`. */
export function parseCodexToml(configText: string | undefined | null): Toml | undefined {
  if (typeof configText !== 'string' || !configText.trim()) return undefined;
  try {
    return parseToml(configText) as Toml;
  } catch {
    return undefined;
  }
}

/** The `[model_providers.<model_provider>]` table the config selects, if any. */
export function codexProviderTable(toml: Toml | undefined): Toml | undefined {
  if (!toml) return undefined;
  const id = typeof toml.model_provider === 'string' ? toml.model_provider : undefined;
  const tables = toml.model_providers && typeof toml.model_providers === 'object' ? (toml.model_providers as Record<string, Toml>) : undefined;
  if (id && tables?.[id] && typeof tables[id] === 'object') return tables[id];
  // Same recovery as upstream: a single provider table is unambiguous.
  const all = tables ? Object.values(tables).filter((t) => t && typeof t === 'object') : [];
  return all.length === 1 ? all[0] : undefined;
}

// 从 Codex 的 TOML 配置文本中提取 base_url：选中的 provider 表优先，其次顶层。
export const extractCodexBaseUrl = (configText: string | undefined | null): string | undefined => {
  const toml = parseCodexToml(configText);
  const table = codexProviderTable(toml);
  const v = table?.base_url ?? toml?.base_url ?? toml?.openai_base_url;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};

// 从 Codex 的 TOML 配置文本中提取 wire_api
export const extractCodexWireApi = (configText: string | undefined | null): string | undefined => {
  const v = codexProviderTable(parseCodexToml(configText))?.wire_api;
  return typeof v === 'string' ? v : undefined;
};

export const extractCodexModelName = (configText: string | undefined | null): string | undefined => {
  const v = parseCodexToml(configText)?.model;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
};
