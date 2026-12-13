import type { ModelChoice } from './store.ts';

/** Model IDs are opaque (some include slashes). A provider qualifier is optional,
 * but we must never silently pick the first relay when names are ambiguous. */
function modelNames({ provider, model }: ModelChoice): string[] {
  const names = model.name ? [model.id, model.name] : [model.id];
  return names.flatMap((name) => [name, `${provider.name}/${name}`, `${provider.id}/${name}`]);
}

export function findModel(choices: ModelChoice[], query: string): ModelChoice | undefined {
  const term = query.trim().toLowerCase();
  if (!term) return undefined;
  const exact = choices.filter((m) => modelNames(m).some((name) => name.toLowerCase() === term));
  return exact.length === 1 ? exact[0] : undefined;
}

export function matchesModel(m: ModelChoice, query: string, hint = ''): boolean {
  const words = query.trim().toLowerCase().split(/\s+/);
  const haystack = [...modelNames(m), hint].join(' ').toLowerCase();
  return words.every((word) => haystack.includes(word));
}
