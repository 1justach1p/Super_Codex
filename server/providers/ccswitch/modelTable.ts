// Model facts gathered from the vendored CC Switch catalogues (their hand-checked per-endpoint
// model rows, see `presetModelMetadata.ts`), flattened to one entry per model id. Used by
// `enrichModel` as a fallback where our own knowledge base has nothing. Not vendored code.

import { codexPresetModelSources, kimiPresetModelSources, mcodePresetModelSources, opencodePresetModelSources, piPresetModelSources } from './presetModelMetadata.ts';
import type { PresetModelSource } from './modelMetadata.ts';

export interface CatalogModelFacts {
  contextWindow?: number;
  maxOutput?: number;
}

/** Same normalisation as CC Switch's `normalizeModelsDevModelId`: no `vendor/` prefix, `:variant` or `[1m]` tag, lower case. */
export function normalizeModelId(id: string): string {
  const afterSlash = id.slice(id.lastIndexOf('/') + 1);
  let s = (afterSlash.split(':')[0] ?? '').trim().replace(/@/g, '-').toLowerCase();
  s = s.replace(/\[[^\]]*\]$/, '').trim();
  return s;
}

let table: Map<string, CatalogModelFacts> | undefined;

/**
 * The same model is deployed with different limits by different hosts (a 200K and a 1M window
 * for the same id are both real), so the most common value wins; ties take the smaller one,
 * which only makes compaction start earlier.
 */
function mode(values: number[]): number | undefined {
  if (!values.length) return undefined;
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: number | undefined;
  let bestCount = 0;
  for (const [v, c] of counts) if (c > bestCount || (c === bestCount && best !== undefined && v < best)) [best, bestCount] = [v, c];
  return best;
}

function build(): Map<string, CatalogModelFacts> {
  const ctx = new Map<string, number[]>();
  const out = new Map<string, number[]>();
  const sources: PresetModelSource[] = [...opencodePresetModelSources(), ...codexPresetModelSources(), ...piPresetModelSources(), ...kimiPresetModelSources(), ...mcodePresetModelSources()];
  // A preset lists its models once per endpoint alias; count each (preset rows, model) once.
  const seen = new Set<object>();
  for (const src of sources) {
    if (seen.has(src.models)) continue;
    seen.add(src.models);
    for (const [id, meta] of src.models) {
      const key = normalizeModelId(id);
      if (!key) continue;
      if (meta.contextWindow) (ctx.get(key) ?? ctx.set(key, []).get(key)!).push(meta.contextWindow);
      if (meta.maxOutputTokens) (out.get(key) ?? out.set(key, []).get(key)!).push(meta.maxOutputTokens);
    }
  }
  const t = new Map<string, CatalogModelFacts>();
  for (const key of new Set([...ctx.keys(), ...out.keys()])) {
    const facts: CatalogModelFacts = {};
    const c = mode(ctx.get(key) ?? []);
    const o = mode(out.get(key) ?? []);
    if (c) facts.contextWindow = c;
    if (o) facts.maxOutput = o;
    t.set(key, facts);
  }
  return t;
}

/** Catalogue facts for a model id (any provider prefix / `[1m]` tag ignored), if CC Switch knows it. */
export function catalogModelFacts(id: string): CatalogModelFacts | undefined {
  table ??= build();
  return table.get(normalizeModelId(id));
}
