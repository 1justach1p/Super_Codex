// Vendored from CC Switch (https://github.com/farion1231/cc-switch), src/config/codexTemplates.ts,
// main branch as of 2026-11-19 (v4.0.36). MIT License, Copyright (c) 2025 Jason Young; see ./LICENSE.
// Local edits (see ./README.md): none.
/**
 * Codex 配置模板
 * 用于新建自定义供应商时的默认配置
 */

export interface CodexTemplate {
  auth: Record<string, any>;
  config: string;
}

/**
 * 获取 Codex 自定义模板
 * @returns Codex 模板配置
 */
export function getCodexCustomTemplate(): CodexTemplate {
  const config = `model_provider = "custom"
model = "gpt-5.6-sol"
model_reasoning_effort = "high"

[model_providers.custom]
name = "custom"
wire_api = "responses"
requires_openai_auth = true`;

  return {
    auth: { OPENAI_API_KEY: "" },
    config,
  };
}
