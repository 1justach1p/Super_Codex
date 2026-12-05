import type { ModelFamily, ModelInfo, Provider, ProviderType } from '../../shared/types.ts';
import { t } from './i18n/index.ts';
import { localName } from './presetNames.ts';

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

/**
 * Compact relative time as in the sidebar: `2m`, `5h`, `6d`. The units are the language's own
 * (`5 h`, `6 j` in French); Chinese keeps the compact form the reference pictures show.
 */
export function relTime(ts: number, nowMs = Date.now()): string {
  const s = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (s < 60) return t('time.now');
  const m = Math.floor(s / 60);
  if (m < 60) return t('time.min', { n: m });
  const h = Math.floor(m / 60);
  if (h < 24) return t('time.hour', { n: h });
  const d = Math.floor(h / 24);
  if (d < 30) return t('time.day', { n: d });
  const mo = Math.floor(d / 30);
  if (mo < 12) return t('time.month', { n: mo });
  return t('time.year', { n: Math.floor(d / 365) });
}

/** `55s`, `3m 12s`, `1h 4m`. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return t('time.s', { s });
  const m = Math.floor(s / 60);
  if (m < 60) return t('time.ms', { m, s: s % 60 });
  return t('time.hm', { h: Math.floor(m / 60), m: m % 60 });
}

/** `226`, `1.2k`, `113.7k`, `2.4M`. */
export function compact(n: number): string {
  if (n < 1000) return String(n);
  // One decimal all the way up, as the reference's change counts read: `113.7k`, not `114k`.
  if (n < 999_950) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
}

export function clockTime(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function dayLabel(ts: number, locale: string): string {
  const d = new Date(ts);
  return d.toLocaleDateString(locale, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function money(n: number): string {
  if (n === 0) return '$0';
  if (n < 0.01) return '<$0.01';
  return `$${n.toFixed(n < 10 ? 2 : 1)}`;
}

export function basename(p: string): string {
  const s = p.replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) : s;
}

export function dirname(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i > 0 ? p.slice(0, i) : '';
}

export function extOf(p: string): string {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i > 0 ? b.slice(i + 1).toLowerCase() : '';
}

/** First grapheme, upper-cased: the letter shown in a workspace's coloured square. */
export function initial(name: string): string {
  const ch = Array.from(name.trim())[0] ?? '?';
  return ch.toUpperCase();
}

const FAMILY_HINTS: [RegExp, ModelFamily][] = [
  [/claude|anthropic|fable|opus|sonnet|haiku/i, 'claude'],
  [/gemini|google/i, 'gemini'],
  [/kimi|moonshot/i, 'kimi'],
  [/deepseek/i, 'deepseek'],
  [/qwen|dashscope|tongyi/i, 'qwen'],
  [/glm|zhipu|z\.ai/i, 'glm'],
  [/grok|xai/i, 'grok'],
  [/minimax/i, 'minimax'],
  [/mistral/i, 'mistral'],
  [/gpt|openai|codex|\bo[134]\b/i, 'gpt'],
];

/** Which glyph to draw for a model or provider. */
export function familyOf(model?: ModelInfo | null, provider?: Provider | null): ModelFamily {
  if (model?.family && model.family !== 'other') return model.family;
  const hay = `${model?.id ?? ''} ${provider?.icon ?? ''} ${provider?.type === 'codex' ? 'codex' : provider?.type === 'claude-code' ? 'claude' : ''} ${provider?.name ?? ''}`;
  for (const [re, fam] of FAMILY_HINTS) if (re.test(hay)) return fam;
  return 'other';
}

export function modelLabel(model: ModelInfo | undefined, fallbackId?: string): string {
  return model?.name || model?.id || fallbackId || '';
}

const TYPE_NAMES: Record<ProviderType, string> = {
  'openai-responses': 'Responses',
  'openai-chat': 'Chat Completions',
  anthropic: 'Anthropic',
  gemini: 'Gemini',
  codex: 'Codex CLI',
  'claude-code': 'Claude Code',
  acp: 'ACP',
};

/** The tools a provider can have been brought in from, as their users call them. */
const APP_NAMES: Record<string, string> = { claude: 'Claude Code', 'claude-desktop': 'Claude Desktop', codex: 'Codex', gemini: 'Gemini CLI', kimi: 'Kimi CLI', opencode: 'opencode', dsh: 'DeepSeek Harness' };

/**
 * The preset a provider was made from. `sourceRef` names the preset for entries made here, but the
 * tool for entries brought in from CC Switch or a link (`codex`, `gemini`, `opencode`…), and
 * those tool names are preset ids too: they must not read as "made from that preset".
 */
export function presetIdOf(p: Pick<Provider, 'source' | 'sourceRef'>): string | undefined {
  return p.source === 'cc-switch' || p.source === 'deeplink' ? undefined : p.sourceRef;
}

type Named = Pick<Provider, 'id' | 'name' | 'type' | 'baseUrl'> & Partial<Pick<Provider, 'sourceRef'>>;

/**
 * What tells apart providers that carry the same name, by provider id: the protocol and the
 * address — and, when even those are the same (one relay, two keys), the tool the entry was
 * set up for, or failing that its place among them. One relay is often set up once per
 * protocol, or brought in from several tools under one name; listed together they would be
 * indistinguishable. A provider whose name is its own is not in the map.
 */
export function providerHints(providers: Named[]): Map<string, string> {
  const byName = new Map<string, Named[]>();
  for (const p of providers) byName.set(p.name, [...(byName.get(p.name) ?? []), p]);
  const out = new Map<string, string>();
  const app = (p: Named) => APP_NAMES[(p.sourceRef ?? '').split('+')[0]] ?? '';
  for (const same of byName.values()) {
    if (same.length < 2) continue;
    const base = same.map((p) => {
      let host = '';
      try {
        host = p.baseUrl ? new URL(p.baseUrl).host : '';
      } catch {
        /* an address typed by hand that is not a URL */
      }
      return [TYPE_NAMES[p.type], host].filter(Boolean).join(' · ');
    });
    same.forEach((p, i) => {
      const twins = same.filter((_, j) => base[j] === base[i]);
      if (twins.length < 2) return void out.set(p.id, base[i]);
      const apps = twins.map(app);
      const last = apps.every(Boolean) && new Set(apps).size === twins.length ? app(p) : `#${twins.indexOf(p) + 1}`;
      out.set(p.id, [base[i], last].filter(Boolean).join(' · '));
    });
  }
  return out;
}

/** A provider's name, with what tells it apart when another one has the same name. */
export function providerName(p: Pick<Provider, 'id' | 'name'>, hints: Map<string, string>): string {
  const hint = hints.get(p.id);
  const name = localName(p.name);
  return hint ? `${name} (${hint})` : name;
}

export function copyText(text: string): Promise<boolean> {
  // Where the async clipboard is refused (an embedding browser that denies the permission), the
  // old way still works while the click that asked is recent.
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(() => true, () => copyByTextarea(text));
  // Plain-HTTP origins (a phone on the LAN) have no async clipboard at all.
  return Promise.resolve(copyByTextarea(text));
}

/** Copy through a hidden textarea and `execCommand('copy')`. */
function copyByTextarea(text: string): boolean {
  const active = document.activeElement as HTMLElement | null;
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    active?.focus?.({ preventScroll: true });
    return ok;
  } catch {
    return false;
  }
}

export function uid(prefix = 'c'): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

export function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

export function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode or quota: preferences simply do not persist */
  }
}

/** Language id for syntax highlighting from a file name. */
export function langOf(file: string): string {
  const ext = extOf(file);
  const map: Record<string, string> = {
    ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript', js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript',
    py: 'python', rb: 'ruby', go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', swift: 'swift', c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', hpp: 'cpp', cs: 'csharp', php: 'php',
    sh: 'bash', bash: 'bash', zsh: 'bash', ps1: 'powershell', bat: 'dos', cmd: 'dos', json: 'json', jsonc: 'json', yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', xml: 'xml', html: 'xml', vue: 'xml', svg: 'xml',
    css: 'css', scss: 'scss', less: 'less', md: 'markdown', sql: 'sql', lua: 'lua', dart: 'dart', dockerfile: 'dockerfile', diff: 'diff', patch: 'diff', gradle: 'groovy',
  };
  if (/^dockerfile/i.test(basename(file))) return 'dockerfile';
  if (/^makefile$/i.test(basename(file))) return 'makefile';
  return map[ext] ?? '';
}
