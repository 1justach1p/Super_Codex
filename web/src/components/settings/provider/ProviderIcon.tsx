// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Provider logos from CC Switch's icon set (copied to web/public/provider-icons/). Single-ink
// logos are drawn as a CSS mask filled with the text colour (or the chosen colour), so they
// follow the light / dark theme; multi-colour and raster logos are plain <img>s. Unknown icons
// fall back to the coloured initials of the name. Nothing is injected as HTML.
import '../../../styles/providers.css';
import { useMemo, useState } from 'react';
import type { CSSProperties } from 'react';
import { CentredText } from '../../../centred.tsx';
import { cx } from '../../../util.ts';
import type { IconEntry } from './iconManifest.ts';
import { ICONS } from './iconManifest.ts';

const BY_NAME = new Map(ICONS.map((e) => [e.n, e]));
const BY_LABEL = new Map<string, IconEntry>();
for (const e of ICONS) {
  BY_LABEL.set(e.d.toLowerCase(), e);
  BY_LABEL.set(e.d.toLowerCase().replace(/[\s._-]+/g, ''), e);
}

export const ICON_BASE = `${import.meta.env.BASE_URL ?? '/'}provider-icons/`;

/** Icon names used by Super Codex's own presets and imports that the set spells differently. */
const ALIASES: Record<string, string> = { glm: 'zhipu', zai: 'zhipu', 'z.ai': 'zhipu', bigmodel: 'zhipu', moonshot: 'kimi', chatgpt: 'openai', gpt: 'openai', codex: 'openai', 'claude-code': 'claude', bard: 'gemini', dashscope: 'bailian', tongyi: 'qwen', volcengine: 'huoshan', ark: 'huoshan' };

export function iconEntry(icon?: string): IconEntry | undefined {
  if (!icon) return undefined;
  const k = icon.trim().toLowerCase();
  return BY_NAME.get(k) ?? BY_NAME.get(ALIASES[k] ?? '');
}

export function iconUrl(e: IconEntry): string {
  return ICON_BASE + (e.f ?? `${e.n}.svg`);
}

/** Best icon for an entry without one: its name ("OpenRouter", "DeepSeek (copy)") matched against the set. */
export function guessIcon(name?: string): IconEntry | undefined {
  if (!name) return undefined;
  const base = name.toLowerCase().replace(/\(.*?\)/g, '').trim();
  if (!base) return undefined;
  const direct = BY_NAME.get(base) ?? BY_LABEL.get(base) ?? BY_LABEL.get(base.replace(/[\s._-]+/g, ''));
  if (direct) return direct;
  const first = base.split(/[\s·/|:,-]+/)[0];
  return first && first.length > 2 ? (BY_NAME.get(first) ?? BY_LABEL.get(first)) : undefined;
}

function hexChannels(hex: string): [number, number, number] | null {
  let h = hex.slice(1);
  if (h.length === 3 || h.length === 4) h = [...h.slice(0, 3)].map((c) => c + c).join('');
  if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(h)) return null;
  const n = parseInt(h.slice(0, 6), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}

/** Near-black colour (all three channels low): left to the text colour so it shows on dark themes. */
export function isDarkInk(color?: string): boolean {
  const c = color?.trim().toLowerCase();
  if (!c) return false;
  if (c === 'black') return true;
  if (!c.startsWith('#')) return false;
  const rgb = hexChannels(c);
  return rgb !== null && Math.max(...rgb) <= 0x50;
}

/** Up to two initials, split on code points so emoji and surrogate pairs stay whole. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words.map((w) => Array.from(w)[0]).filter(Boolean);
  // A single CJK word reads better as its first character only.
  const take = words.length === 1 ? 1 : 2;
  return Array.from(first.join('')).slice(0, take).join('').toUpperCase();
}

export interface ProviderIconProps {
  /** Icon name from the set (`openai`, `deepseek`…). */
  icon?: string;
  /** Used for the tooltip, the fallback initials and, without `icon`, to guess one. */
  name: string;
  /** Tint for single-ink logos and the fallback; ignored by multi-colour logos. */
  color?: string;
  size?: number;
  className?: string;
  /** Do not guess an icon from the name. */
  exact?: boolean;
}

/** A provider's logo at `size` px, without any frame. */
export function ProviderIcon({ icon, name, color, size = 20, className, exact }: ProviderIconProps) {
  const entry = useMemo(() => iconEntry(icon) ?? (exact || icon ? undefined : guessIcon(name)), [icon, name, exact]);
  const [broken, setBroken] = useState<string | null>(null);
  const box: CSSProperties = { width: size, height: size };
  if (entry && broken !== entry.n) {
    const url = iconUrl(entry);
    if (entry.m) {
      const tint = color && !isDarkInk(color) ? color : entry.m === 2 && entry.c && !isDarkInk(entry.c) ? entry.c : 'currentColor';
      const mask = `url("${url}") center / contain no-repeat`;
      return <span className={cx('pv-ico mask', className)} role="img" aria-label={name} title={name} style={{ ...box, backgroundColor: tint, WebkitMask: mask, mask }} />;
    }
    return <img className={cx('pv-ico', className)} src={url} alt={name} title={name} width={size} height={size} loading="lazy" decoding="async" draggable={false} onError={() => setBroken(entry.n)} style={box} />;
  }
  const tint = color && !isDarkInk(color) ? color : undefined;
  return (
    <span className={cx('pv-ico initials', className)} role="img" aria-label={name} title={name} style={{ ...box, ...(tint ? { color: tint, background: `color-mix(in srgb, ${tint} 16%, transparent)` } : {}) }}>
      <CentredText text={initialsOf(name) || '?'} size={size} fontSize={Math.max(10, Math.round(size * 0.46))} weight={600} />
    </span>
  );
}

/**
 * The 32 px rounded frame used in lists and pickers: transparent logos sit centred at 22 px
 * inside a hairline frame; tile logos (with their own background) fill it.
 */
export function ProviderIconBox({ icon, name, color, size = 32, className, exact }: ProviderIconProps) {
  const entry = useMemo(() => iconEntry(icon) ?? (exact || icon ? undefined : guessIcon(name)), [icon, name, exact]);
  const tile = !!entry?.t;
  const inner = tile ? size : Math.round(size * 0.66);
  return (
    <span className={cx('pv-ibox', tile && 'tile', entry?.b && 'lb', !entry && 'none', className)} style={{ width: size, height: size, borderRadius: Math.round(size * 0.28) }} aria-hidden>
      <ProviderIcon icon={entry?.n ?? icon} name={name} color={color} size={entry ? inner : size} exact />
    </span>
  );
}
