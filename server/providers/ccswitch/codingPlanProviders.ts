// Vendored from CC Switch (https://github.com/farion1231/cc-switch), src/config/codingPlanProviders.ts,
// main branch as of 2026-11-19 (v4.0.36). MIT License, Copyright (c) 2025 Jason Young; see ./LICENSE.
// Local edits (see ./README.md): usage-script helpers (`extractBaseUrlForUsageDetection`, `injectCodingPlanUsageScript`) and their imports removed: usage scripts are not ported.
/**
 * Coding Plan 供应商的 base_url 路由表。
 *
 * 与后端 `src-tauri/src/services/coding_plan.rs::detect_provider` 保持一致：
 * 后端靠 `url.contains(...)` 做子串判断（MiniMax 例外，按 host 标签匹配），
 * 前端这里用 RegExp 做同效匹配。两边对同一组地址的识别结果由
 * tests/config/backendConstants.test.ts 校验。
 * 新增供应商时改这一处即可（UsageScriptModal 下拉 + useProviderActions
 * 新建自动注入 + 托盘识别全部复用）。
 */

export interface CodingPlanProviderEntry {
  /** 与后端 QuotaTier 的 `codingPlanProvider` 取值对齐 */
  id:
    | "kimi"
    | "zhipu"
    | "zhipu_team"
    | "minimax"
    | "zenmux"
    | "volcengine"
    | "opencode_go"
    | "command_code"
    | "ollama_cloud";
  /** UsageScriptModal 下拉显示用 */
  label: string;
  /** base_url 匹配规则；null 表示不参与自动检测，只能由用户手动选择 */
  pattern: RegExp | null;
}

export const CODING_PLAN_PROVIDERS: readonly CodingPlanProviderEntry[] = [
  { id: "kimi", label: "Kimi For Coding", pattern: /api\.kimi\.com\/coding/i },
  {
    id: "zhipu",
    label: "Zhipu GLM (智谱)",
    pattern: /bigmodel\.cn|api\.z\.ai/i,
  },
  {
    // 智谱团队套餐（Team Plan）。base_url 与个人版智谱（open.bigmodel.cn）相同，
    // 无法靠 base_url 自动区分——靠显式 codingPlanProvider === "zhipu_team" 路由，
    // 只能由用户手动选择。
    id: "zhipu_team",
    label: "Zhipu GLM Team (智谱团队)",
    pattern: null,
  },
  {
    // 按 host 标签边界匹配（同后端 codex_url_host_matches_any），不认
    // api.minimax.cn.example.com 这类伪造后缀或出现在路径里的域名
    id: "minimax",
    label: "MiniMax",
    pattern:
      /^(?:https?:\/\/)?(?:[^/?#@]*@)?(?:[\w-]+\.)*api\.(?:minimaxi\.com|minimax\.(?:io|cn))(?=[:/?#]|$)/i,
  },
  {
    id: "zenmux",
    label: "ZenMux",
    pattern: /zenmux\./i,
  },
  {
    // 火山方舟 Agent Plan / Coding Plan。base_url 形如
    // ark.cn-beijing.volces.com/api/plan[/v3]（Agent Plan）或
    // /api/coding[/v3]（Coding Plan）；与后端 detect_provider 的
    // `volces.com/api/plan` / `volces.com/api/coding` 子串判断同效。
    id: "volcengine",
    label: "火山方舟 (Volcengine)",
    pattern: /volces\.com\/api\/(plan|coding)/i,
  },
  {
    // OpenCode Go（$10/月订阅，三时间窗口美元额度）。用量端点
    // GET /zen/go/v1/usage 是官方第一方但未文档化的路由，只认
    // Authorization: Bearer（与推理侧 /messages 只认 x-api-key 相反）；
    // /inference/go/v1/usage 返回同一份数据，两个入口共用该端点。
    // base 分两档：Anthropic 端 /inference/go/anthropic 与旧入口 /zen/go，
    // OpenAI Chat 端分别是 /inference/go/v1 与 /zen/go/v1；
    // Zen 按量版（/zen/v1）没有用量 API，刻意不命中。
    id: "opencode_go",
    label: "OpenCode Go",
    pattern: /opencode\.ai\/(?:zen|inference)\/go/i,
  },
  {
    // Command Code 的余额与窗口接口由官方 CLI 使用，当前未公开文档化。
    // Claude 使用 /provider，Codex 使用 /provider/v1。
    id: "command_code",
    label: "Command Code",
    pattern: /api\.commandcode\.ai\/provider(?:[/?#]|$)/i,
  },
  {
    // Ollama Cloud（GET https://ollama.com/api/balance，Bearer Key）。按 host
    // 标签匹配（同后端 codex_url_host_matches_any），本地 localhost:11434 不命中。
    id: "ollama_cloud",
    label: "Ollama Cloud",
    pattern:
      /^(?:https?:\/\/)?(?:[^/?#@]*@)?(?:[\w-]+\.)*ollama\.com(?=[:/?#]|$)/i,
  },
] as const;

/** 根据 Base URL 自动检测 Coding Plan 供应商；未命中返回 null */
export function detectCodingPlanProvider(
  baseUrl: string | undefined | null,
): CodingPlanProviderEntry["id"] | null {
  if (!baseUrl) return null;
  for (const cp of CODING_PLAN_PROVIDERS) {
    if (cp.pattern?.test(baseUrl)) return cp.id;
  }
  return null;
}

/**
 * 认出套餐地址后，额度查询是否默认启用。火山查额度要账号级 AccessKey ID +
 * Secret（不是推理 Key），新建或导入时还没有这两项，启用了只会在卡片上显示
 * 「额度查询失败」，被误读成供应商没生效（#8494）。所以火山只预选套餐、不启用，
 * 等用户在额度设置里填好凭据再打开。与后端深链接导入的默认值一致。
 */
export function codingPlanEnabledByDefault(
  id: CodingPlanProviderEntry["id"],
): boolean {
  return id !== "volcengine";
}
