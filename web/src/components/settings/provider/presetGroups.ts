// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Step 1 of "Add provider": one row per vendor (all protocol / plan / region editions of a
// vendor share `vendor`), grouped by category, searched by name, vendor name, aliases and
// host, sorted by name with Chinese names slotted in by pinyin initial.
import type { ProviderPreset } from '../../../../../shared/types.ts';

export type PickCategory = 'cli' | 'official' | 'cn' | 'cloud' | 'aggregator' | 'third_party' | 'global' | 'local';

/** Section order under the pinned "Custom configuration" row. */
export const CATEGORY_ORDER: PickCategory[] = ['official', 'cn', 'cloud', 'aggregator', 'third_party', 'global', 'local', 'cli'];

type Translate = (key: string, vars?: Record<string, string | number>) => string;

export interface VendorRow {
  key: string;
  name: string;
  icon?: string;
  iconColor?: string;
  category: PickCategory;
  /** Editions in display order; one for a vendor without variants. */
  editions: ProviderPreset[];
  /** Main domain (website, else base URL host). */
  domain: string;
}

/** Presets that the picker replaces with its single "Custom configuration" row. */
export const isCustomPreset = (p: ProviderPreset) => p.id.startsWith('custom-');

export function hostname(url?: string): string {
  if (!url) return '';
  try {
    return new URL(url.replace(/\$\{[^}]+\}/g, 'x')).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function presetDomain(p: ProviderPreset): string {
  return hostname(p.website) || hostname(p.baseUrl);
}

const DOMAIN_PREFIXES = /^(www|api|platform|open|console|cloud|dashboard|app)\./;
const DOMAIN_SUFFIXES = /(\.(com|cn|ai|io|net|org|dev|app|top|xyz|cc|co|me|tech|site|pro|vip|us|hk|jp))+$/;

/** Domain without www/api prefixes and .com/.cn suffixes, so "com" or "api" do not match everything. */
export function domainBody(domain: string): string {
  return domain.replace(DOMAIN_PREFIXES, '').replace(DOMAIN_SUFFIXES, '');
}

/** Every word of the query appears in `texts`; a word with a dot may also match a full host. */
function fieldsMatch(query: string, texts: string[], hosts: string[] = []): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const hay = texts.join(' ').toLowerCase();
  const hs = hosts.filter(Boolean).map((h) => h.toLowerCase());
  return needle.split(/\s+/).every((part) => part.length > 0 && (hay.includes(part) || (part.includes('.') && hs.some((h) => h.includes(part)))));
}

function editionHosts(p: ProviderPreset): string[] {
  return [hostname(p.baseUrl), hostname(p.website), ...(p.endpointCandidates ?? []).map(hostname)].filter(Boolean);
}

// ───────────── grouping ─────────────

const REGION_ORDER = ['cn', 'intl'];

function rankBy<T>(list: T[], key: (x: T) => string | undefined): (x: T) => number {
  const seen: string[] = [];
  for (const x of list) {
    const k = key(x) ?? '';
    if (!seen.includes(k)) seen.push(k);
  }
  return (x) => seen.indexOf(key(x) ?? '');
}

/** Recommended editions first, then protocol (in catalogue order), plan and region (China before global). */
export function sortEditions(list: ProviderPreset[]): ProviderPreset[] {
  const proto = rankBy(list, (p) => p.protocolLabel ?? p.type);
  const plan = rankBy(list, (p) => p.plan);
  const region = (p: ProviderPreset) => (p.region ? REGION_ORDER.indexOf(p.region) + 1 || 9 : 0);
  return list
    .map((p, i) => ({ p, i }))
    .sort((a, b) => Number(!!b.p.recommended) - Number(!!a.p.recommended) || proto(a.p) - proto(b.p) || plan(a.p) - plan(b.p) || region(a.p) - region(b.p) || a.i - b.i)
    .map((x) => x.p);
}

export function categoryOf(p: ProviderPreset): PickCategory {
  return p.category;
}

/** One row per vendor; presets without `vendor` are rows of their own. */
export function buildRows(presets: ProviderPreset[]): VendorRow[] {
  const byVendor = new Map<string, ProviderPreset[]>();
  const rows: VendorRow[] = [];
  for (const p of presets) {
    if (isCustomPreset(p)) continue;
    if (p.vendor) {
      const list = byVendor.get(p.vendor);
      if (list) {
        list.push(p);
        continue;
      }
      const fresh = [p];
      byVendor.set(p.vendor, fresh);
      rows.push({ key: `v:${p.vendor}`, name: '', category: categoryOf(p), editions: fresh, domain: '' });
    } else rows.push({ key: p.id, name: '', category: categoryOf(p), editions: [p], domain: '' });
  }
  for (const r of rows) {
    r.editions = sortEditions(r.editions);
    const first = r.editions[0];
    r.name = first.vendorName ?? first.name;
    r.icon = r.editions.find((e) => e.icon)?.icon;
    r.iconColor = r.editions.find((e) => e.iconColor)?.iconColor;
    r.domain = presetDomain(first);
  }
  return rows;
}

/** The editions of the vendor a preset belongs to (itself only when it has none). */
export function editionsOf(presets: ProviderPreset[], preset: ProviderPreset): ProviderPreset[] {
  if (!preset.vendor) return [preset];
  const list = presets.filter((p) => p.vendor === preset.vendor && !isCustomPreset(p));
  return list.length > 1 ? sortEditions(list) : [preset];
}

// ───────────── search ─────────────

/**
 * Match one row. `null` = no match; `hits` = indexes of the editions that matched on their own
 * (empty = the whole vendor matched). Vendor name, aliases and main domain count for the whole
 * row; otherwise each edition's own name, label and hosts are tried.
 */
export function matchRow(row: VendorRow, query: string, t: Translate): { hits: number[] } | null {
  if (!query.trim()) return { hits: [] };
  const aliases = row.editions.flatMap((e) => e.aliases ?? []);
  const names = [...new Set(row.editions.map((e) => e.vendorName ?? e.name))];
  if (fieldsMatch(query, [row.name, ...names, ...aliases, domainBody(row.domain)], [row.domain])) return { hits: [] };
  const hits: number[] = [];
  row.editions.forEach((e, i) => {
    const hosts = editionHosts(e).filter((h) => h !== row.domain);
    if (fieldsMatch(query, [e.name, editionLabel(e, t), ...hosts.map(domainBody)], hosts)) hits.push(i);
  });
  if (hits.length) return { hits };
  // A host shared by every edition (the API host) still matches the vendor.
  return row.editions.some((e) => fieldsMatch(query, editionHosts(e).map(domainBody), editionHosts(e))) ? { hits: [] } : null;
}

// ───────────── sorting: Chinese names by pinyin initial among the Latin ones ─────────────

const collator = new Intl.Collator(['zh-Hans-u-co-pinyin', 'en'], { sensitivity: 'base', numeric: true });
const PINYIN_LETTERS = 'abcdefghjklmnopqrstwxyz';
const PINYIN_BOUNDARIES = '阿八嚓哒妸发旮哈讥咔垃痳拏噢妑七呥扨它穵夕丫帀';
const HAN = /[㐀-鿿]/;

function sortKey(name: string): string {
  const first = name.charAt(0);
  if (!HAN.test(first)) return name.toLowerCase();
  let letter = 'z';
  for (let i = PINYIN_BOUNDARIES.length - 1; i >= 0; i -= 1) {
    if (collator.compare(PINYIN_BOUNDARIES[i], first) <= 0) {
      letter = PINYIN_LETTERS[i];
      break;
    }
  }
  return `${letter}${name}`;
}

export function sortByName<T>(items: T[], nameOf: (x: T) => string): T[] {
  return items
    .map((item) => ({ item, key: sortKey(nameOf(item)) }))
    .sort((a, b) => collator.compare(a.key, b.key))
    .map((x) => x.item);
}

/** Keyboard selection and drawing must use the same category order. */
export function vendorSections(rows: VendorRow[], query: string, t: Translate) {
  const found = rows.flatMap((row) => {
    const match = matchRow(row, query, t);
    return match ? [{ row, hits: match.hits }] : [];
  });
  const sorted = sortByName(found, (x) => x.row.name);
  return CATEGORY_ORDER.map((c) => ({ c, items: sorted.filter((v) => v.row.category === c) })).filter((s) => s.items.length);
}

// ───────────── editions ─────────────

export type Dim = 'protocol' | 'plan' | 'region';
const DIMS: Dim[] = ['protocol', 'plan', 'region'];

export function dimValue(p: ProviderPreset, d: Dim): string | undefined {
  return d === 'protocol' ? (p.protocolLabel ?? p.type) : d === 'plan' ? p.plan : p.region;
}

export function dimLabel(p: ProviderPreset, d: Dim, t: Translate): string {
  if (d === 'protocol') return p.protocolLabel ?? t(`provider.protoName.${p.type}`);
  const v = dimValue(p, d) ?? '';
  const key = `pv.${d}.${v}`;
  const s = t(key);
  return s === key ? v : s;
}

/** "Anthropic · Coding Plan · China" in the current language; the domain when nothing differs. */
export function editionLabel(p: ProviderPreset, t: Translate): string {
  const parts = DIMS.filter((d) => dimValue(p, d) && (d !== 'protocol' || p.protocolLabel || p.vendor)).map((d) => dimLabel(p, d, t));
  if (parts.length) return parts.join(' · ');
  return p.editionLabel ?? (presetDomain(p) || p.name);
}

/**
 * How to switch editions (CC Switch's plan × region layout, with protocol as a third axis):
 *  - `single`: one dimension varies → one segmented control labelled with that dimension;
 *  - `grid`: several vary and every combination exists once → one segmented control each;
 *  - `list`: anything else → a dropdown of full labels.
 */
export type EditionLayout = { kind: 'single'; dim: Dim | null } | { kind: 'grid'; dims: Dim[]; values: Record<Dim, string[]> } | { kind: 'list' };

export function editionLayout(editions: ProviderPreset[]): EditionLayout {
  const distinct = (xs: (string | undefined)[]) => xs.filter((x, i) => xs.indexOf(x) === i);
  const varying = DIMS.filter((d) => distinct(editions.map((e) => dimValue(e, d))).length > 1);
  const combos = editions.map((e) => varying.map((d) => dimValue(e, d) ?? '').join('|'));
  const unique = distinct(combos).length === editions.length;
  if (varying.length === 0) return distinct(editions.map(presetDomain)).length === editions.length ? { kind: 'single', dim: null } : { kind: 'list' };
  const complete = varying.every((d) => editions.every((e) => dimValue(e, d) !== undefined));
  if (varying.length === 1) return complete && unique ? { kind: 'single', dim: varying[0] } : { kind: 'list' };
  const values = Object.fromEntries(DIMS.map((d) => [d, distinct(editions.map((e) => dimValue(e, d) ?? ''))])) as Record<Dim, string[]>;
  const size = varying.reduce((n, d) => n * values[d].length, 1);
  return complete && unique && size === editions.length ? { kind: 'grid', dims: varying, values } : { kind: 'list' };
}

/** Text of a segmented button: only the dimension that varies. */
export function editionShortLabel(p: ProviderPreset, dim: Dim | null, t: Translate): string {
  if (dim && dimValue(p, dim)) return dimLabel(p, dim, t);
  return editionLabel(p, t);
}
