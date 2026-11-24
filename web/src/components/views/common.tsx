import '../../i18n/views.ts';
import '../../styles/views.css';
import { Menu, MessageSquare, PanelLeft, Rows2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode, RefObject } from 'react';
import type { ModelRef, Schedule, Session, SessionKind, Workspace } from '../../../../shared/types.ts';
import { CentredText } from '../../centred.tsx';
import { getLocale, intlLocale, t, useT } from '../../i18n/index.ts';
import { actions, reportError, resolveModel, useStore } from '../../store.ts';
import { IconButton, ModelGlyph, Spinner } from '../../ui.tsx';
import { cx, familyOf, initial, modelLabel } from '../../util.ts';

// ───────────────────────────── layout ─────────────────────────────

/**
 * Full-height view: a draggable header row (menu / sidebar button, title, extra controls)
 * above its own scrolling, centred column.
 */
export function ViewShell(props: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  scrollRef?: RefObject<HTMLDivElement | null>;
  onKeyDown?: (e: React.KeyboardEvent<HTMLElement>) => void;
}) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const loading = useStore((s) => s.phase === 'loading');
  const own = useRef<HTMLDivElement>(null);
  const ref = props.scrollRef ?? own;
  const [scrolled, setScrolled] = useState(false);
  const scrolledRef = useRef(false);
  const onScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    const s = e.currentTarget.scrollTop > 2;
    if (s !== scrolledRef.current) {
      scrolledRef.current = s;
      setScrolled(s);
    }
  }, []);
  return (
    <section className={cx('vw', props.className)} onKeyDown={props.onKeyDown}>
      <header className={cx('vw-head', scrolled && 'scrolled')}>
        {isMobile ? (
          <IconButton icon={Menu} size="lg" label={t('nav.toggleSidebar')} onClick={() => actions.toggleSidebar(true)} className="vw-head-btn" />
        ) : !sidebarOpen ? (
          <IconButton icon={PanelLeft} label={t('nav.toggleSidebar')} onClick={() => actions.toggleSidebar(true)} className="vw-head-btn" />
        ) : null}
        <h1 className="vw-title ellipsis">{props.title}</h1>
        {props.actions ? <div className="vw-head-end">{props.actions}</div> : null}
      </header>
      <div className="vw-scroll" ref={ref} onScroll={onScroll}>
        {loading ? (
          <div className="vw-loading">
            <Spinner size={18} />
          </div>
        ) : (
          <div className="vw-col">{props.children}</div>
        )}
      </div>
    </section>
  );
}

// ───────────────────────────── small pieces ─────────────────────────────

/** A workspace as in the sidebar: its coloured rounded square with the initial, then its name. */
export function WorkspaceChip({ ws, className }: { ws: Workspace | undefined; className?: string }) {
  if (!ws)
    return (
      <span className={cx('vw-ws missing', className)}>
        <span className="vw-ws-sq">
          <CentredText text="?" size={15} fontSize={8.5} />
        </span>
        <span className="vw-ws-name ellipsis">{t('history.missingWorkspace')}</span>
      </span>
    );
  return (
    <span className={cx('vw-ws', className)} title={ws.path}>
      <span className="vw-ws-sq" style={{ background: ws.color }}>
        <CentredText text={initial(ws.name)} size={15} fontSize={8.5} />
      </span>
      <span className="vw-ws-name ellipsis">{ws.name}</span>
    </span>
  );
}

export function KindLabel({ kind }: { kind: SessionKind }) {
  return kind === 'coding' ? (
    <span className="vw-kind coding">
      <Rows2 size={11} strokeWidth={2} />
      {t('kind.coding')}
    </span>
  ) : (
    <span className="vw-kind">
      <MessageSquare size={11} strokeWidth={2} />
      {t('kind.chat')}
    </span>
  );
}

export function ModelTag({ model, extra }: { model: ModelRef | null | undefined; extra?: ReactNode }) {
  const providers = useStore((s) => s.providers);
  if (!model) return null;
  const mc = resolveModel(providers, model);
  const label = modelLabel(mc?.model, model.modelId);
  return (
    <span className="vw-model" title={mc ? `${label} · ${mc.provider.name}` : model.modelId}>
      <ModelGlyph family={familyOf(mc?.model, mc?.provider)} size={12} />
      <span className="ellipsis">{label}</span>
      {extra}
    </span>
  );
}

export type DotState = 'running' | 'waiting' | 'error' | 'idle';

export function StatusDot({ state }: { state: DotState }) {
  return <span className={cx('vw-dot', state)} title={t(`history.status.${state}`)} aria-label={t(`history.status.${state}`)} />;
}

// ───────────────────────────── text helpers ─────────────────────────────

/** Wrap every case-insensitive occurrence of `query` in `<mark>`. */
export function highlight(text: string, query: string): ReactNode {
  const needle = query.trim().replace(/\s+/g, ' ').toLowerCase();
  if (!needle) return text;
  const hay = text.toLowerCase();
  // Lower-casing can change the length of a few scripts; then offsets would not line up.
  if (hay.length !== text.length) return text;
  const out: ReactNode[] = [];
  let i = 0;
  for (let j = hay.indexOf(needle); j >= 0; j = hay.indexOf(needle, i)) {
    if (j > i) out.push(text.slice(i, j));
    out.push(<mark key={j}>{text.slice(j, j + needle.length)}</mark>);
    i = j + needle.length;
  }
  if (!out.length) return text;
  if (i < text.length) out.push(text.slice(i));
  return out;
}

/** `{base}.one` or `{base}.other`, chosen by the plural rules of the current language. */
export function plural(base: string, n: number, vars: Record<string, string | number> = {}): string {
  const cat = new Intl.PluralRules(intlLocale()).select(n) === 'one' ? 'one' : 'other';
  return t(`${base}.${cat}`, { n: new Intl.NumberFormat(intlLocale()).format(n), ...vars });
}

function capitalise(s: string): string {
  return s ? s.charAt(0).toLocaleUpperCase(intlLocale()) + s.slice(1) : s;
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function fmt(opts: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = `${intlLocale()}|${JSON.stringify(opts)}`;
  let f = fmtCache.get(key);
  if (!f) fmtCache.set(key, (f = new Intl.DateTimeFormat(intlLocale(), opts)));
  return f;
}

function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Whole calendar days from `a` to `b` (DST-safe). */
function dayDiff(a: number, b: number): number {
  return Math.round((startOfDay(b) - startOfDay(a)) / 86_400_000);
}

/** Section heading for a day: Today, Yesterday, a weekday within the last week, then a date. */
export function dayGroup(ts: number, now: number): { key: string; label: string } {
  const d = new Date(ts);
  const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const ago = dayDiff(ts, now);
  if (ago <= 0) return { key, label: t('history.today') };
  if (ago === 1) return { key, label: t('history.yesterday') };
  if (ago < 7) return { key, label: capitalise(fmt({ weekday: 'long' }).format(d)) };
  const sameYear = d.getFullYear() === new Date(now).getFullYear();
  return { key, label: capitalise(fmt(sameYear ? { weekday: 'short', month: 'long', day: 'numeric' } : { year: 'numeric', month: 'long', day: 'numeric' }).format(d)) };
}

/** Clock time in the conventions of the current language: `09:00`, `9:00 AM`, `9 h 30`. */
export function timeText(h: number, m: number): string {
  const loc = getLocale();
  const mm = String(m).padStart(2, '0');
  if (loc === 'fr') return m ? `${h} h ${mm}` : `${h} h`;
  if (loc === 'zh-CN') return `${String(h).padStart(2, '0')}:${mm}`;
  return fmt({ hour: 'numeric', minute: '2-digit' }).format(new Date(2000, 0, 1, h, m));
}

export function parseHHMM(s: string): [number, number] | null {
  const m = /^(\d{1,2}):(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  return h < 24 && mi < 60 ? [h, mi] : null;
}

/** Full date and time, for tooltips. */
export function absolute(ts: number): string {
  return fmt({ dateStyle: 'full', timeStyle: 'short' }).format(new Date(ts));
}

/** Short weekday, date and time: `Fri, Nov 21, 9:00 AM` (in time zone `tz`, else this device's). */
export function shortDateTime(ts: number, tz?: string): string {
  const d = new Date(ts);
  if (getLocale() === 'fr') {
    const p = zonedParts(ts, tz);
    return `${fmt({ weekday: 'short', day: 'numeric', month: 'short', timeZone: tz }).format(d)} à ${timeText(p.h, p.mi)}`;
  }
  return fmt({ weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: tz }).format(d);
}

// ───────────────────────────── time zones ─────────────────────────────

const tzKnown = new Map<string, boolean>();
/** `tz` when this browser knows the zone, else undefined (this device's zone). */
export function knownTz(tz: string | undefined): string | undefined {
  if (!tz) return undefined;
  let ok = tzKnown.get(tz);
  if (ok === undefined) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      ok = true;
    } catch {
      ok = false;
    }
    tzKnown.set(tz, ok);
  }
  return ok ? tz : undefined;
}

/** The zone the host runs timetables in; undefined (this device's) until the server says. */
export function useHostTimeZone(): string | undefined {
  return knownTz(useStore((s) => s.hostTimeZone));
}

const partsFmt = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** Wall-clock reading of `ts` in `tz` (this device's when undefined). Month 0-based, weekday 0 = Sunday. */
export function zonedParts(ts: number, tz?: string): { y: number; mo: number; d: number; h: number; mi: number; wd: number } {
  if (!tz) {
    const x = new Date(ts);
    return { y: x.getFullYear(), mo: x.getMonth(), d: x.getDate(), h: x.getHours(), mi: x.getMinutes(), wd: x.getDay() };
  }
  let f = partsFmt.get(tz);
  if (!f) partsFmt.set(tz, (f = new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short' })));
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(ts)) p[x.type] = x.value;
  return { y: Number(p.year), mo: Number(p.month) - 1, d: Number(p.day), h: Number(p.hour) % 24, mi: Number(p.minute), wd: WEEKDAYS.indexOf(p.weekday) };
}

/** The instant at which the clock in `tz` reads y-mo-d h:mi (out-of-range days roll over, as with `Date`). */
export function zonedTime(y: number, mo: number, d: number, h: number, mi: number, tz?: string): number {
  if (!tz) return new Date(y, mo, d, h, mi, 0, 0).getTime();
  const want = Date.UTC(y, mo, d, h, mi);
  let ts = want;
  // Correct by the zone's offset at the guess; a second pass settles daylight-saving edges.
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(ts, tz);
    const off = want - Date.UTC(p.y, p.mo, p.d, p.h, p.mi);
    if (!off) break;
    ts += off;
  }
  return ts;
}

const rtfCache = new Map<string, Intl.RelativeTimeFormat>();

/**
 * `in 25 minutes`, `2 hours ago`, `tomorrow`… in the current language. `dir` pins the sense
 * for times known to be past (a last run) or future (a next run) despite small clock skews.
 */
export function relative(when: number, now = Date.now(), dir?: 'past' | 'future'): string {
  let diff = when - now;
  if (dir === 'past') diff = Math.min(diff, 0);
  else if (dir === 'future') diff = Math.max(diff, 0);
  const ts = now + diff;
  if (Math.abs(diff) < 45_000) return t(dir === 'future' || (!dir && diff >= 0) ? 'plans.soon' : 'plans.justNow');
  const loc = intlLocale();
  let rtf = rtfCache.get(loc);
  if (!rtf) rtfCache.set(loc, (rtf = new Intl.RelativeTimeFormat(loc, { numeric: 'auto' })));
  const min = Math.round(diff / 60_000);
  if (Math.abs(min) < 60) return rtf.format(min, 'minute');
  const h = Math.round(diff / 3_600_000);
  if (Math.abs(h) < 24) return rtf.format(h, 'hour');
  const d = dayDiff(now, ts);
  if (Math.abs(d) < 31) return rtf.format(d, 'day');
  return fmt({ year: 'numeric', month: 'short', day: 'numeric' }).format(new Date(ts));
}

// ───────────────────────────── weekdays / triggers ─────────────────────────────

/** Display order of the week: Sunday first in English (US), Monday first otherwise. */
export function weekOrder(): number[] {
  return getLocale() === 'en' ? [0, 1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5, 6, 0];
}

/** Name of a weekday given in `getDay()` numbering (0 = Sunday). 2023-01-01 was a Sunday. */
export function weekdayName(day: number, style: 'long' | 'short'): string {
  return fmt({ weekday: style }).format(new Date(2023, 0, 1 + day));
}

function weekdayList(days: number[]): string {
  const order = weekOrder().filter((d) => days.includes(d));
  const loc = getLocale();
  if (loc === 'zh-CN') return order.map((d) => `周${'日一二三四五六'[d]}`).join('、');
  // French takes the plural after « tous les » (lundis, mardis… all simply add an s).
  const names = order.map((d) => (loc === 'fr' ? `${weekdayName(d, 'long')}s` : weekdayName(d, 'long')));
  return new Intl.ListFormat(intlLocale(), { type: 'conjunction' }).format(names);
}

/** One line describing a timetable in the current language (a one-off's date in `tz`, else this device's zone). */
export function describeTrigger(tr: Schedule['trigger'], tz?: string): string {
  switch (tr.type) {
    case 'interval': {
      const m = Math.max(1, Math.round(tr.minutes));
      if (m % 60 === 0) return m === 60 ? t('plans.every.hour') : t('plans.every.hours', { n: m / 60 });
      return m === 1 ? t('plans.every.minute') : t('plans.every.minutes', { n: m });
    }
    case 'daily': {
      const hm = parseHHMM(tr.time) ?? [0, 0];
      return t('plans.daily', { time: timeText(hm[0], hm[1]) });
    }
    case 'weekly': {
      const hm = parseHHMM(tr.time) ?? [0, 0];
      const time = timeText(hm[0], hm[1]);
      const days = [...new Set(tr.days)].filter((d) => d >= 0 && d <= 6).sort();
      if (!days.length) return t('plans.noDays');
      if (days.length === 7) return t('plans.daily', { time });
      if (days.join() === '1,2,3,4,5') return t('plans.weekdays', { time });
      if (days.join() === '0,6') return t('plans.weekends', { time });
      return t('plans.weekly', { days: weekdayList(days), time });
    }
    case 'once': {
      const p = zonedParts(tr.at, tz);
      const sameYear = p.y === zonedParts(Date.now(), tz).y;
      const date = fmt({ ...(sameYear ? { month: 'long', day: 'numeric' } : { year: 'numeric', month: 'long', day: 'numeric' }), timeZone: tz }).format(new Date(tr.at));
      return t('plans.once', { date, time: timeText(p.h, p.mi) });
    }
  }
}

/** `hhmm` on the calendar day `days` after the one `from` falls on, in `tz`; with that day's weekday. */
function atTime(from: number, days: number, hhmm: string, tz?: string): { ts: number; wd: number } {
  const [h, m] = parseHHMM(hhmm) ?? [0, 0];
  const p = zonedParts(from, tz);
  const day = new Date(Date.UTC(p.y, p.mo, p.d + days));
  return { ts: zonedTime(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate(), h, m, tz), wd: day.getUTCDay() };
}

/**
 * Same rule as the server's scheduler: next firing strictly after `from`, if any. Daily and
 * weekly times are wall-clock times in `tz` (the host's), else in this device's zone.
 */
export function nextRunOf(tr: Schedule['trigger'], lastRunAt: number | undefined, from = Date.now(), tz?: string): number | undefined {
  switch (tr.type) {
    case 'interval': {
      const step = Math.max(1, tr.minutes) * 60_000;
      const base = lastRunAt ?? from;
      return base + step > from ? base + step : from + step;
    }
    case 'daily': {
      const d = atTime(from, 0, tr.time, tz).ts;
      return d > from ? d : atTime(from, 1, tr.time, tz).ts;
    }
    case 'weekly': {
      if (!tr.days.length) return undefined;
      for (let i = 0; i < 8; i++) {
        const d = atTime(from, i, tr.time, tz);
        if (tr.days.includes(d.wd) && d.ts > from) return d.ts;
      }
      return undefined;
    }
    case 'once':
      return tr.at > from && !lastRunAt ? tr.at : undefined;
  }
}

// ───────────────────────────── behaviour ─────────────────────────────

/** Run a request; report a failure as a toast and tell the caller whether it worked. */
export async function attempt(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return true;
  } catch (e) {
    reportError(e);
    return false;
  }
}

export function putSessionLocal(se: Session): void {
  useStore.setState((s) => ({ sessions: { ...s.sessions, [se.id]: se } }));
}

export function putScheduleLocal(sc: Schedule): void {
  useStore.setState((s) => ({ schedules: s.schedules.some((x) => x.id === sc.id) ? s.schedules.map((x) => (x.id === sc.id ? sc : x)) : [...s.schedules, sc] }));
}

/**
 * Rows that are animating out. A row that is deleted (or archived away) keeps rendering from
 * its last snapshot while it collapses, even after the live store has dropped it.
 */
export function useLeaving<T extends { id: string }>() {
  const [leaving, setLeaving] = useState<Record<string, T>>({});
  const timers = useRef<number[]>([]);
  useEffect(() => () => timers.current.forEach((x) => window.clearTimeout(x)), []);
  const drop = useCallback((id: string) => {
    setLeaving((m) => {
      if (!m[id]) return m;
      const n = { ...m };
      delete n[id];
      return n;
    });
  }, []);
  const begin = useCallback((item: T) => setLeaving((m) => ({ ...m, [item.id]: item })), []);
  const end = useCallback(
    (id: string) => {
      timers.current.push(window.setTimeout(() => drop(id), 340));
    },
    [drop],
  );
  return { leaving, begin, end, cancel: drop };
}

/** True for the first moments after mount: rows rendered then get the entrance stagger. */
export function useFirstPaint(ms = 600): boolean {
  const [first, setFirst] = useState(true);
  useEffect(() => {
    const id = window.setTimeout(() => setFirst(false), ms);
    return () => window.clearTimeout(id);
  }, [ms]);
  return first;
}

export const STAGGER_CAP = 12;
