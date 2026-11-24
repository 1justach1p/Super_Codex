// Small pieces shared by the importer's panes.
import { Bot, Check, MessagesSquare, Minus, Pi, SquareTerminal } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { ExternalSession, ImportSource } from '../../../../shared/import-types.ts';
import type { ModelFamily } from '../../../../shared/types.ts';
import { intlLocale, t } from '../../i18n/index.ts';
import { ModelGlyph } from '../../ui.tsx';
import { basename, cx, familyOf } from '../../util.ts';

/** Selection / bookkeeping key of a conversation: unique across sources. */
export const keyOf = (s: { source: string; id: string }) => `${s.source}\u0000${s.id}`;

export const titleOf = (s: ExternalSession) => s.title.trim() || s.preview?.trim().split('\n')[0] || t('imp.row.untitled');

/** Last path segment of a working folder (`C:\Users\me\proj` → `proj`). */
export function folderName(cwd: string): string {
  return basename(cwd) || cwd;
}

const SOURCE_FAMILY: [RegExp, ModelFamily][] = [
  [/openai|gpt|codex/, 'gpt'],
  [/anthropic|claude/, 'claude'],
  [/gemini|google/, 'gemini'],
  [/kimi|moonshot/, 'kimi'],
  [/deepseek|\bdsh\b/, 'deepseek'],
  [/qwen|tongyi/, 'qwen'],
  [/glm|zhipu/, 'glm'],
  [/grok|xai/, 'grok'],
  [/minimax/, 'minimax'],
  [/mistral/, 'mistral'],
  [/llama|meta/, 'llama'],
];

function sourceFamily(src: Pick<ImportSource, 'id' | 'icon'>): ModelFamily | null {
  const hay = `${src.icon ?? ''} ${src.id}`.toLowerCase();
  for (const [re, fam] of SOURCE_FAMILY) if (re.test(hay)) return fam;
  return null;
}

/** Model-family mark where one fits, otherwise a neutral icon. */
export function SourceGlyph({ source, size = 16, mono }: { source: Pick<ImportSource, 'id' | 'icon'>; size?: number; mono?: boolean }) {
  const fam = sourceFamily(source);
  if (fam) return <ModelGlyph family={fam} size={size} mono={mono} />;
  const id = `${source.icon ?? ''} ${source.id}`.toLowerCase();
  const I = /opencode|terminal|cli/.test(id) && !/copilot/.test(id) ? SquareTerminal : /copilot|github/.test(id) ? Bot : /\bpi\b/.test(id) ? Pi : MessagesSquare;
  return <I size={size} strokeWidth={1.75} />;
}

/** A model name as recorded in a log: glyph + name. */
export function ModelChip({ model }: { model: string }) {
  return (
    <span className="imp-model" title={model}>
      <ModelGlyph family={familyOf({ id: model })} size={11} />
      <span className="ellipsis">{model}</span>
    </span>
  );
}

/**
 * Visual check box (the row or button around it handles the click). `mixed` draws the
 * indeterminate dash.
 */
export function CheckMark({ checked, mixed, className }: { checked: boolean; mixed?: boolean; className?: string }) {
  return (
    <span className={cx('imp-check', checked && 'on', mixed && !checked && 'mixed', className)} aria-hidden="true">
      {mixed && !checked ? <Minus size={11} strokeWidth={3} /> : <Check size={11} strokeWidth={3} />}
    </span>
  );
}

/** `48 MB`, `1.2 GB`, `640 KB`, with the unit spelled for the current language. */
export function formatBytes(n: number): string {
  const nf = (v: number, d: number) => new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: d }).format(v);
  if (n >= 1024 ** 3) return t('imp.size.gb', { n: nf(n / 1024 ** 3, 1) });
  if (n >= 1024 ** 2) return t('imp.size.mb', { n: nf(n / 1024 ** 2, n < 10 * 1024 ** 2 ? 1 : 0) });
  return t('imp.size.kb', { n: nf(Math.max(1, n / 1024), 0) });
}

/** Logs above this are flagged in the list (importing them takes a moment). */
export const LARGE_LOG = 8 * 1024 * 1024;

export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const id = window.setTimeout(() => setV(value), ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  return v;
}

/** Number in the current language (`1 234`, `1,234`). */
export function num(n: number): string {
  return new Intl.NumberFormat(intlLocale()).format(n);
}
