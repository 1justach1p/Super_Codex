// Vendored from CC Switch (https://github.com/farion1231/cc-switch), src/config/presetModelMetadata.ts,
// main branch as of 2026-11-19 (v4.0.36). MIT License, Copyright (c) 2025 Jason Young; see ./LICENSE.
// Local edits (see ./README.md): import paths rewritten to relative `.ts` files; type-only imports marked `import type`; `@/lib/modelMetadata` and `@/utils/providerConfigUtils` imports point at the local subsets `./modelMetadata.ts` and `./providerConfigUtils.ts`; Hermes and OpenClaw sources removed (those catalogues are not vendored).
// 把各应用预设里手工核实过的模型参数整理成 `PresetModelSource`，作为表单补全
// 模型参数时的第一优先级（见 `resolveModelMetadata`）。每个应用首次用到时才整理。

import {
  positiveInteger,
  stringList,
  type KnownModelMetadata,
  type PresetModelSource,
} from "./modelMetadata.ts";
import { extractCodexBaseUrl } from "./providerConfigUtils.ts";
import type { OpenCodeModel } from "./types.ts";
import { codexProviderPresets } from "./codexProviderPresets.ts";
import { kimiProviderPresets } from "./kimiProviderPresets.ts";
import { mcodeProviderPresets } from "./mcodeProviderPresets.ts";
import { opencodeProviderPresets } from "./opencodeProviderPresets.ts";
import { piProviderPresets } from "./piProviderPresets.ts";

function compact(metadata: KnownModelMetadata): KnownModelMetadata | null {
  const entries = Object.entries(metadata).filter(
    ([, value]) => value !== undefined,
  );
  return entries.length > 0
    ? (Object.fromEntries(entries) as KnownModelMetadata)
    : null;
}

function buildSources<M>(
  endpoints: (string | undefined)[],
  models: Iterable<readonly [string, M]>,
  toMetadata: (model: M) => KnownModelMetadata,
): PresetModelSource[] {
  const map = new Map<string, KnownModelMetadata>();
  for (const [id, model] of models) {
    const metadata = id ? compact(toMetadata(model)) : null;
    if (metadata) map.set(id, metadata);
  }
  if (map.size === 0) return [];
  return [...new Set(endpoints.filter((url): url is string => !!url))].map(
    (baseUrl) => ({ baseUrl, models: map }),
  );
}

function lazy<T>(build: () => T): () => T {
  let value: T | undefined;
  return () => (value ??= build());
}

export const codexPresetModelSources = lazy(() =>
  codexProviderPresets.flatMap((preset) =>
    buildSources(
      [
        extractCodexBaseUrl(preset.config),
        ...(preset.endpointCandidates ?? []),
      ],
      (preset.modelCatalog ?? []).map((row) => [row.model, row] as const),
      (row) => ({
        contextWindow: positiveInteger(row.contextWindow),
        reasoningEfforts: stringList(row.reasoningLevels),
        inputModalities: stringList(row.inputModalities),
      }),
    ),
  ),
);

function openCodeModelMetadata(model: OpenCodeModel): KnownModelMetadata {
  const modalities =
    model.modalities && typeof model.modalities === "object"
      ? (model.modalities as { input?: unknown; output?: unknown })
      : undefined;
  return {
    contextWindow: positiveInteger(model.limit?.context),
    maxOutputTokens: positiveInteger(model.limit?.output),
    reasoning:
      typeof model.reasoning === "boolean" ? model.reasoning : undefined,
    inputModalities: stringList(modalities?.input),
    outputModalities: stringList(modalities?.output),
  };
}

export const opencodePresetModelSources = lazy(() =>
  opencodeProviderPresets.flatMap((preset) =>
    buildSources(
      [preset.settingsConfig.options?.baseURL],
      Object.entries(preset.settingsConfig.models ?? {}),
      openCodeModelMetadata,
    ),
  ),
);

export const mcodePresetModelSources = lazy(() =>
  mcodeProviderPresets.flatMap((preset) =>
    buildSources(
      [preset.settingsConfig.options.baseURL],
      Object.entries(preset.settingsConfig.models ?? {}),
      openCodeModelMetadata,
    ),
  ),
);

export const piPresetModelSources = lazy(() =>
  piProviderPresets.flatMap((preset) =>
    buildSources(
      [preset.settingsConfig.baseUrl],
      preset.settingsConfig.models.map((model) => [model.id, model] as const),
      (model) => ({
        contextWindow: positiveInteger(model.contextWindow),
        maxOutputTokens: positiveInteger(model.maxTokens),
        reasoning: model.reasoning,
        inputModalities: stringList(model.input),
        piThinking: model.thinkingLevelMap && {
          thinkingLevelMap: model.thinkingLevelMap,
          api: preset.settingsConfig.api,
          baseUrl: preset.settingsConfig.baseUrl,
          compat: model.compat,
        },
      }),
    ),
  ),
);

export const kimiPresetModelSources = lazy(() =>
  kimiProviderPresets.flatMap((preset) =>
    buildSources(
      [preset.settingsConfig.provider.base_url],
      Object.values(preset.settingsConfig.models).map(
        (model) => [model.model, model] as const,
      ),
      (model) => ({
        contextWindow: positiveInteger(model.max_context_size),
        reasoning: model.capabilities?.includes("thinking"),
        inputModalities: model.capabilities?.includes("image_in")
          ? ["text", "image"]
          : undefined,
      }),
    ),
  ),
);
