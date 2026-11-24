import { useSyncExternalStore } from 'react';
import type { Locale } from '../../../shared/types.ts';

export type { Locale };
export const LOCALES: { id: Locale; label: string }[] = [
  { id: 'zh-CN', label: '简体中文' },
  { id: 'fr', label: 'Français' },
  { id: 'en', label: 'English' },
];

type Dict = Record<string, string>;
const dicts: Record<Locale, Dict> = { 'zh-CN': {}, fr: {}, en: {} };
let current: Locale = 'en';
const listeners = new Set<() => void>();

/**
 * Declare the strings of one area of the UI. English is the reference; the other two
 * languages must provide every key, which the compiler checks.
 */
export function defineStrings<const T extends Dict>(en: T, others: { 'zh-CN': { [K in keyof T]: string }; fr: { [K in keyof T]: string } }): void {
  Object.assign(dicts.en, en);
  Object.assign(dicts['zh-CN'], others['zh-CN']);
  Object.assign(dicts.fr, others.fr);
}

export function detectLocale(): Locale {
  for (const l of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const s = l.toLowerCase();
    if (s.startsWith('zh')) return 'zh-CN';
    if (s.startsWith('fr')) return 'fr';
    if (s.startsWith('en')) return 'en';
  }
  return 'en';
}

export function getLocale(): Locale {
  return current;
}

export function setLocale(l: Locale): void {
  if (l === current) return;
  current = l;
  document.documentElement.lang = l;
  for (const fn of listeners) fn();
}

/** Translate a key, substituting `{name}` placeholders. Falls back to English, then to the key. */
export function t(key: string, vars?: Record<string, string | number>): string {
  let s = dicts[current][key] ?? dicts.en[key] ?? key;
  if (vars) for (const [k, v] of Object.entries(vars)) s = s.split(`{${k}}`).join(String(v));
  return s;
}

/** Hook form: re-renders the component when the language changes. */
export function useT(): typeof t {
  useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => current,
  );
  return t;
}

/** BCP-47 tag for `Intl` and date formatting. */
export function intlLocale(): string {
  return current === 'zh-CN' ? 'zh-CN' : current === 'fr' ? 'fr-FR' : 'en-US';
}
