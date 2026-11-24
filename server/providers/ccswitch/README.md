# CC Switch provider catalogue (vendored)

Origin: **CC Switch** — <https://github.com/farion1231/cc-switch>, MIT License,
Copyright (c) 2025 Jason Young (see `LICENSE` in this directory).
Copied from the `main` branch as of **2026-11-19** (package version 4.0.36).

## Vendored files (data, minimal edits)

From `src/config/`, keeping their file names:

| File | Edits |
| --- | --- |
| `claudeProviderPresets.ts`, `codexProviderPresets.ts`, `geminiProviderPresets.ts`, `opencodeProviderPresets.ts`, `piProviderPresets.ts`, `piModelCatalog.ts`, `piThinkingProfiles.ts`, `mcodeProviderPresets.ts`, `dshProviderPresets.ts` | import paths rewritten to relative `.ts` files (`@/types`, `../types` → `./types.ts`); type-only imports marked `import type` (needed by Node's type stripping) |
| `presetFamilies.ts`, `presetSearchAliases.ts`, `codexTemplates.ts` | none |
| `kimiProviderPresets.ts` | as above, plus the zod schema `kimiConfigSchema` replaced by the equivalent plain `KimiProviderConfig` type (zod is not a dependency) |
| `universalProviderPresets.ts` | as above, plus `deepClone` (`@/utils/deepClone`) replaced by a local `structuredClone` wrapper |
| `codingPlanProviders.ts` | the usage-script helpers (`extractBaseUrlForUsageDetection`, `injectCodingPlanUsageScript`) and their imports removed — usage scripts are not ported |
| `presetModelMetadata.ts` | imports point at the local subsets below; the Hermes and OpenClaw sources are removed (those catalogues are not vendored) |

Local subsets of other upstream files:

- `types.ts` — the type declarations from `src/types.ts` that the files above use
  (`UniversalProvider.meta` typed as a plain record).
- `modelMetadata.ts` — the metadata types and `positiveInteger` / `stringList` from `src/lib/modelMetadata.ts`.
- `providerConfigUtils.ts` — the read-side Codex TOML helpers of `src/utils/providerConfigUtils.ts`
  (`extractCodexBaseUrl`, wire-API mapping…), re-implemented on top of `smol-toml`.

Every vendored file starts with a header naming its origin and its local edits.

Not vendored on purpose: `userAgentPresets.ts` (every entry poses as an official first-party
client — `claude-cli`, `claude-code`, `Kilo-Code` — to pass a subscription User-Agent
whitelist), the Hermes / OpenClaw / Grok Build / Copilot / WorkBuddy catalogues, and all UI,
i18n and Tauri code.

## Our code in this directory

- `adapter.ts` — converts the catalogues into `ProviderPreset`s (`convertCatalog`), merged into
  `PRESETS` by `../presets.ts`. Exclusions: official account presets, OAuth / local-proxy
  presets (`requiresOAuth`, `providerType`), hidden entries, blank custom templates, protocols
  the built-in engine cannot speak (AWS Bedrock signing, Vertex, Oh My OpenCode), Gemini
  endpoints requiring bearer auth. Affiliate / tracking parameters, referral paths and
  promotional copy (`partnerPromotionKey`) are dropped, and `User-Agent` headers that pose as
  an official client are not carried over.
- `modelTable.ts` — per-model context window / max output taken from the catalogues, used by
  `enrichModel` as a fallback.

To refresh: copy the upstream files again, re-apply the edits listed above (they are mechanical),
then run `node --test tests/ccswitch-presets.test.ts`.
