// The provider list's filter: the query is split into words and every word must appear in
// one of the entry's fields (name, request URL, command, model IDs and names), ignoring case.
import type { OfficialAccountChannel, Provider } from '../../../../../shared/types.ts';
import { localName } from '../../../presetNames.ts';

export function searchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function matchesTerms(terms: string[], fields: (string | undefined)[]): boolean {
  if (!terms.length) return true;
  const text = fields.filter(Boolean).join('\n').toLowerCase();
  return terms.every((w) => text.includes(w));
}

export function providerMatches(terms: string[], p: Provider): boolean {
  return matchesTerms(terms, [p.name, localName(p.name), p.baseUrl, p.acp?.command, ...(p.acp?.args ?? []), ...p.models.flatMap((m) => [m.id, m.name])]);
}

export function channelMatches(terms: string[], c: OfficialAccountChannel): boolean {
  return matchesTerms(terms, [c.name, localName(c.name), c.id, c.website, ...c.connections.flatMap((a) => [a.label, a.email])]);
}
