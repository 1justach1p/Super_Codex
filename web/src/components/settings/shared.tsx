import '../../i18n/settings.ts';
import '../../styles/settings.css';
import { Check, CircleAlert, CircleCheck, Copy, Minus, Plus, X } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode } from 'react';
import type { EngineStatus, ModelFamily, Provider, ProviderPreset, ProviderType } from '../../../../shared/types.ts';
import { ApiError, api } from '../../api.ts';
import { intlLocale, t as tr, useT } from '../../i18n/index.ts';
import { toast, useStore } from '../../store.ts';
import { cx, copyText, familyOf, uid } from '../../util.ts';
import { proxyField } from './proxy.ts';

// Small building blocks shared by the settings dialogs.

export const API_TYPES: ProviderType[] = ['openai-responses', 'openai-chat', 'anthropic', 'gemini'];
/** Value the server substitutes for secret-looking environment values. */
export const MASK = '••••••';

export function isApiType(t: ProviderType): boolean {
  return API_TYPES.includes(t);
}

/** Host part of a base URL, for compact display. */
export function hostOf(url?: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.host + (u.pathname && u.pathname !== '/' ? u.pathname.replace(/\/+$/, '') : '');
  } catch {
    return url;
  }
}

export function isLocalUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  } catch {
    return false;
  }
}

/** Message of a failed request, in the user's language when it is a network failure. */
export function errText(e: unknown): string {
  if (e instanceof ApiError) return e.message === 'NETWORK' ? tr('err.network') : e.code === 'RUNTIME_OFF' ? tr('err.runtimeOff') : e.message;
  return e instanceof Error ? e.message : String(e);
}

// ───────────────────────────── outside clients ─────────────────────────────

/** Agents the ACP bridge knows by name; any other ACP provider is one configured by hand. */
const NAMED_AGENTS = ['gemini', 'kimi', 'opencode', 'qwen'];

/**
 * The outside client a provider's conversations run through, if any (the id that has to be in
 * `Settings.externalRuntimes`). The same rule as the server's `externalRuntimeOf`.
 */
export function runtimeOf(p: Pick<Provider, 'type' | 'runner' | 'acp'>): string | undefined {
  if (p.type === 'codex') return 'codex';
  if (p.type === 'claude-code') return 'claude-code';
  if (p.type === 'acp') return p.acp?.agent && NAMED_AGENTS.includes(p.acp.agent) ? p.acp.agent : 'acp';
  if (p.runner === 'cli') return p.type === 'openai-responses' ? 'codex' : p.type === 'anthropic' ? 'claude-code' : undefined;
  return undefined;
}

const RUNTIME_NAMES: Record<string, string> = { codex: 'Codex CLI', 'claude-code': 'Claude Code', gemini: 'Gemini CLI', kimi: 'Kimi Code CLI', opencode: 'opencode', qwen: 'Qwen Code' };

/** Display name of an outside client. */
export function runtimeName(id: string | undefined): string {
  return (id && RUNTIME_NAMES[id]) || tr('runtime.customAgent');
}

/** The outside clients the user switched on. */
export function useRuntimesOn(): string[] {
  return useStore((s) => s.settings?.externalRuntimes) ?? NO_RUNTIMES;
}
const NO_RUNTIMES: string[] = [];

export function openUrl(url: string): void {
  window.open(url, '_blank', 'noopener,noreferrer');
}

/** Protocol / runtime badge shown next to a provider's name. */
export function TypeBadge({ type, runner }: { type: ProviderType; runner?: Provider['runner'] }) {
  const t = useT();
  const on = useRuntimesOn();
  const cli = type === 'codex' || type === 'claude-code' || type === 'acp';
  const via = runner === 'cli' && (type === 'openai-responses' || type === 'anthropic') ? (type === 'anthropic' ? 'claude-code' : 'codex') : undefined;
  return (
    <>
      <span className={cx('badge', cli && 'blue')}>{t(`provider.type.${type}`)}</span>
      {via ? (
        // Set to run through a client: only while that client is on. Otherwise the built-in engine speaks to the endpoint.
        on.includes(via) ? (
          <span className="badge blue">{t(type === 'anthropic' ? 'provider.via.claude' : 'provider.via.codex')}</span>
        ) : (
          <span className="badge" title={t('provider.via.offTitle', { client: runtimeName(via) })}>
            {t('provider.runner.builtin')}
          </span>
        )
      ) : null}
    </>
  );
}

/** Glyph for a provider entry: what the provider is, then what it serves. */
export function providerFamily(p: Pick<Provider, 'icon' | 'name' | 'type' | 'models' | 'defaultModel'>): ModelFamily {
  const own = familyOf(null, p as Provider);
  if (own !== 'other') return own;
  const m = p.models.find((x) => x.id === p.defaultModel) ?? p.models[0];
  return m ? familyOf(m) : 'other';
}

export function presetFamily(p: ProviderPreset): ModelFamily {
  return familyOf(null, { icon: p.icon, name: p.name, type: p.type } as Provider);
}

/** Which glyph an official CLI runtime gets. */
export function engineFamily(id: EngineStatus['id']): ModelFamily {
  switch (id) {
    case 'codex':
      return 'gpt';
    case 'claude-code':
      return 'claude';
    case 'gemini':
      return 'gemini';
    case 'kimi':
      return 'kimi';
    case 'qwen':
      return 'qwen';
    default:
      return 'other';
  }
}

/** The preset that creates the model-list entry for a runtime. */
export function presetForEngine(id: EngineStatus['id']): string {
  switch (id) {
    case 'gemini':
      return 'gemini-cli';
    case 'kimi':
      return 'kimi-cli';
    case 'qwen':
      return 'qwen-code';
    default:
      return id;
  }
}

export function providerForEngine(providers: Provider[], id: EngineStatus['id']): Provider | undefined {
  const list = id === 'codex' ? providers.filter((p) => p.type === 'codex') : id === 'claude-code' ? providers.filter((p) => p.type === 'claude-code') : providers.filter((p) => p.type === 'acp' && p.acp?.agent === id);
  return list.find((p) => p.enabled) ?? list[0];
}

// ───────────────────────────── store helpers ─────────────────────────────

export function upsertProvider(p: Provider): void {
  useStore.setState((s) => ({ providers: s.providers.some((x) => x.id === p.id) ? s.providers.map((x) => (x.id === p.id ? p : x)) : [...s.providers, p] }));
}

export function patchProviderLocal(id: string, patch: Partial<Provider>): void {
  useStore.setState((s) => ({ providers: s.providers.map((x) => (x.id === id ? { ...x, ...patch } : x)) }));
}

export function removeProviderLocal(id: string): void {
  useStore.setState((s) => ({ providers: s.providers.filter((x) => x.id !== id) }));
}

export function mergeEngine(e: EngineStatus): void {
  useStore.setState((s) => ({ engines: s.engines.some((x) => x.id === e.id) ? s.engines.map((x) => (x.id === e.id ? e : x)) : [...s.engines, e] }));
}

let presetsP: Promise<ProviderPreset[]> | null = null;
export function loadPresets(): Promise<ProviderPreset[]> {
  if (!presetsP)
    presetsP = api.presets().catch((e) => {
      presetsP = null;
      throw e;
    });
  return presetsP;
}

/** The provider templates, fetched once per page load. `null` while loading. */
export function usePresets(): ProviderPreset[] | null {
  const [list, setList] = useState<ProviderPreset[] | null>(null);
  useEffect(() => {
    let alive = true;
    loadPresets().then(
      (x) => alive && setList(x),
      () => alive && setList([]),
    );
    return () => {
      alive = false;
    };
  }, []);
  return list;
}

// ───────────────────────────── time ─────────────────────────────

/** "in 3 hr", "5 min ago", "tomorrow" in the current language. */
export function relative(ts: number, nowMs: number): string {
  const diff = ts - nowMs;
  const abs = Math.abs(diff) / 1000;
  const rtf = new Intl.RelativeTimeFormat(intlLocale(), { numeric: 'auto', style: 'short' });
  if (abs < 45) return rtf.format(0, 'second');
  if (abs < 90 * 60) return rtf.format(Math.round(diff / 60_000), 'minute');
  if (abs < 36 * 3600) return rtf.format(Math.round(diff / 3_600_000), 'hour');
  return rtf.format(Math.round(diff / 86_400_000), 'day');
}

export function fullNumber(n: number): string {
  return new Intl.NumberFormat(intlLocale()).format(n);
}

// ───────────────────────────── layout ─────────────────────────────

/** One settings page: a fixed header (title, explanation, actions) over a scrolling body. */
export function Pane({ title, desc, actions, back, children, className }: { title: ReactNode; desc?: ReactNode; actions?: ReactNode; back?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <div className={cx('st-pane', className)}>
      <div className="st-pane-head">
        <div className="st-pane-head-row">
          {back}
          <h2 className="st-pane-title grow ellipsis">{title}</h2>
          {actions ? <div className="st-pane-actions">{actions}</div> : null}
        </div>
        {desc ? <div className="st-pane-desc">{desc}</div> : null}
      </div>
      <div className="st-pane-body">{children}</div>
    </div>
  );
}

/** A titled block; with `card`, its rows sit in one rounded group separated by hairlines. */
export function Section({ title, hint, actions, children, className, style, card }: { title?: ReactNode; hint?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; style?: CSSProperties; card?: boolean }) {
  return (
    <section className={cx('st-section', className)} style={style}>
      {title || actions ? (
        <div className="st-section-head">
          <div className="grow">
            {title ? <h3 className="st-section-title">{title}</h3> : null}
            {hint ? <div className="hint">{hint}</div> : null}
          </div>
          {actions}
        </div>
      ) : null}
      {card ? <div className="st-rows">{children}</div> : children}
    </section>
  );
}

/** One setting: label and explanation on the left, control on the right (stacked on phones or with `wide`). */
export function Row({ label, desc, children, wide }: { label: ReactNode; desc?: ReactNode; children?: ReactNode; wide?: boolean }) {
  return (
    <div className={cx('st-row', wide && 'wide')}>
      <div className="st-row-text">
        <div className="st-row-label">{label}</div>
        {desc ? <div className="hint">{desc}</div> : null}
      </div>
      {children ? <div className="st-row-ctl">{children}</div> : null}
    </div>
  );
}

export function Card({ children, className, style }: { children: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <div className={cx('st-card', className)} style={style}>
      {children}
    </div>
  );
}

/** Small status mark that pops when it changes: spinner → check or cross. */
export function StatusIcon({ state, size = 14 }: { state: 'idle' | 'busy' | 'ok' | 'fail'; size?: number }) {
  if (state === 'idle') return null;
  return (
    <span key={state} className={cx('st-status', state)} aria-hidden>
      {state === 'busy' ? <span className="spinner" style={{ width: size - 1, height: size - 1 }} /> : state === 'ok' ? <CircleCheck size={size} strokeWidth={2} /> : <CircleAlert size={size} strokeWidth={2} />}
    </span>
  );
}

// ───────────────────────────── controls ─────────────────────────────

export function Checkbox({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className="st-check"
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
    >
      <Check size={12} strokeWidth={3} />
    </button>
  );
}

/** Copy-to-clipboard button whose icon flips to a check mark for a moment. */
export function CopyButton({ text, label, className, withText }: { text: string; label?: string; className?: string; withText?: boolean }) {
  const t = useT();
  const [done, setDone] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    const ok = await copyText(text);
    if (!ok) {
      toast(t('settings.copyFailed'), 'warn');
      return;
    }
    setDone(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setDone(false), 1400);
  };
  const title = done ? t('common.copied') : (label ?? t('common.copy'));
  return (
    <button type="button" className={cx(withText ? 'btn sm ghost' : 'icon-btn sm', 'st-copy', done && 'done', className)} title={title} aria-label={title} onClick={copy}>
      <span className="st-swap">
        <Copy size={13} strokeWidth={1.8} className="st-swap-a" />
        <Check size={13} strokeWidth={2.2} className="st-swap-b" />
      </span>
      {withText ? <span>{title}</span> : null}
    </button>
  );
}

export function Stepper({ value, min, max, step = 1, onChange, suffix, label }: { value: number; min: number; max: number; step?: number; onChange: (v: number) => void; suffix?: string; label?: string }) {
  const set = (v: number) => onChange(Math.max(min, Math.min(max, v)));
  return (
    <div className="st-stepper" role="group" aria-label={label}>
      <button type="button" className="icon-btn sm" disabled={value <= min} onClick={() => set(value - step)} aria-label="−">
        <Minus size={13} strokeWidth={2} />
      </button>
      <span key={value} className="st-stepper-value tnum">
        {value}
        {suffix}
      </span>
      <button type="button" className="icon-btn sm" disabled={value >= max} onClick={() => set(value + step)} aria-label="+">
        <Plus size={13} strokeWidth={2} />
      </button>
    </div>
  );
}

/**
 * Text input that keeps its own draft and reports the value when the user leaves the
 * field or presses Enter, so a setting is not saved on every keystroke.
 */
export function CommitInput(props: {
  value: string;
  onCommit: (v: string) => void;
  placeholder?: string;
  mono?: boolean;
  type?: 'text' | 'url' | 'number' | 'proxy';
  inputMode?: 'text' | 'numeric' | 'decimal' | 'url';
  className?: string;
  style?: CSSProperties;
  disabled?: boolean;
  ariaLabel?: string;
  spellCheck?: boolean;
}) {
  const [local, setLocal] = useState(props.value);
  const focused = useRef(false);
  // Before paint, so a committed value never flashes back to the previous one.
  useLayoutEffect(() => {
    if (!focused.current) setLocal(props.value);
  }, [props.value]);
  return (
    <input
      className={cx('input', props.mono && 'mono', props.className)}
      style={props.style}
      {...(props.type === 'proxy' ? proxyField(local) : {
        type: props.type === 'number' ? 'text' : (props.type ?? 'text'),
        inputMode: props.inputMode ?? (props.type === 'number' ? 'decimal' : undefined),
        value: local,
        placeholder: props.placeholder,
      })}
      disabled={props.disabled}
      aria-label={props.ariaLabel}
      spellCheck={props.spellCheck ?? false}
      autoCapitalize="off"
      autoCorrect="off"
      onChange={(e) => setLocal(e.target.value)}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        if (local === props.value) return;
        props.onCommit(local);
        // Show what the setting is now: a rejected entry goes back, a normalised one follows `value`.
        setLocal(props.value);
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) e.currentTarget.blur();
      }}
    />
  );
}

export function CommitTextarea({ value, onCommit, placeholder, rows = 4 }: { value: string; onCommit: (v: string) => void; placeholder?: string; rows?: number }) {
  const [local, setLocal] = useState(value);
  const focused = useRef(false);
  useEffect(() => {
    if (!focused.current) setLocal(value);
  }, [value]);
  return (
    <textarea
      className="textarea"
      rows={rows}
      value={local}
      placeholder={placeholder}
      onChange={(e) => setLocal(e.target.value)}
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        if (local !== value) onCommit(local);
      }}
    />
  );
}

/** Tokens typed as chips: comma, space or Enter adds one; Backspace on an empty field removes the last. */
export function ChipsInput({ value, onChange, placeholder, ariaLabel }: { value: string[]; onChange: (v: string[]) => void; placeholder?: string; ariaLabel?: string }) {
  const t = useT();
  const [text, setText] = useState('');
  const ref = useRef<HTMLInputElement>(null);
  const add = (parts: string[]) => {
    const next = [...value];
    for (const p of parts.map((s) => s.trim()).filter(Boolean)) if (!next.includes(p)) next.push(p);
    if (next.length !== value.length) onChange(next);
  };
  return (
    <div className="st-chips" onClick={() => ref.current?.focus()}>
      {value.map((v) => (
        <span key={v} className="st-chip">
          {v}
          <button
            type="button"
            aria-label={t('common.remove')}
            onClick={(e) => {
              e.stopPropagation();
              onChange(value.filter((x) => x !== v));
            }}
          >
            <X size={11} strokeWidth={2.2} />
          </button>
        </span>
      ))}
      <input
        ref={ref}
        value={text}
        aria-label={ariaLabel}
        placeholder={value.length ? '' : placeholder}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        onChange={(e) => {
          const v = e.target.value;
          if (/[,\s]/.test(v)) {
            const parts = v.split(/[,\s]+/);
            const last = /[,\s]$/.test(v) ? '' : (parts.pop() ?? '');
            add(parts);
            setText(last);
          } else setText(v);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
            e.preventDefault();
            add([text]);
            setText('');
          } else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
        }}
        onBlur={() => {
          if (text) {
            add([text]);
            setText('');
          }
        }}
      />
    </div>
  );
}

interface Pair {
  id: string;
  k: string;
  v: string;
  maskedName?: string;
}

const pairsOf = (value: Record<string, string>): Pair[] => Object.entries(value).map(([k, v]) => ({ id: uid('kv'), k, v, maskedName: v === MASK ? k : undefined }));

function recordOf(rows: Pair[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.k.trim()) out[r.k.trim()] = r.v;
  return out;
}

const sameRecord = (a: Record<string, string>, b: Record<string, string>) => JSON.stringify(Object.entries(a).sort()) === JSON.stringify(Object.entries(b).sort());

/**
 * Editable list of name/value pairs (HTTP headers, environment variables). A row still holding
 * the server's mask keeps its name: renamed, it would no longer match the stored secret.
 */
export function KeyValueRows({ value, onChange, keyPlaceholder, valuePlaceholder, addLabel, readOnly }: { value: Record<string, string>; onChange: (v: Record<string, string>) => void; keyPlaceholder?: string; valuePlaceholder?: string; addLabel: string; readOnly?: boolean }) {
  const t = useT();
  const [rows, setRows] = useState<Pair[]>(() => pairsOf(value));
  // Follow a value replaced from outside (e.g. the JSON view); our own changes come back equal.
  useEffect(() => {
    setRows((cur) => (sameRecord(recordOf(cur), value) ? cur : pairsOf(value)));
  }, [value]);
  const commit = (next: Pair[]) => {
    setRows(next);
    onChange(recordOf(next));
  };
  return (
    <div className="st-kv">
      {rows.map((r) => (
        <div key={r.id} className="st-kv-row">
          <input className="input mono" value={r.k} placeholder={keyPlaceholder} disabled={readOnly} readOnly={r.v === MASK} spellCheck={false} autoCapitalize="off" aria-label={keyPlaceholder} onChange={(e) => commit(rows.map((x) => (x.id === r.id ? { ...x, k: e.target.value } : x)))} />
          <input
            className="input mono"
            type={r.maskedName ? 'password' : 'text'}
            value={r.v === MASK ? '' : r.v}
            placeholder={r.v === MASK ? MASK : valuePlaceholder}
            disabled={readOnly}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
            aria-label={valuePlaceholder}
            onChange={(e) => {
              const v = e.currentTarget.value || (r.maskedName === r.k ? MASK : '');
              commit(rows.map((x) => (x.id === r.id ? { ...x, v } : x)));
            }}
          />
          {readOnly ? null : (
            <button type="button" className="icon-btn sm" title={t('common.remove')} aria-label={t('common.remove')} onClick={() => commit(rows.filter((x) => x.id !== r.id))}>
              <X size={13} strokeWidth={1.9} />
            </button>
          )}
        </div>
      ))}
      {readOnly ? null : (
        <button type="button" className="btn sm ghost st-kv-add" onClick={() => setRows([...rows, { id: uid('kv'), k: '', v: '' }])}>
          <Plus size={13} strokeWidth={2} />
          {addLabel}
        </button>
      )}
    </div>
  );
}

/** Horizontal usage bar. */
export function Meter({ percent, className }: { percent: number; className?: string }) {
  const p = Math.max(0, Math.min(100, percent));
  return (
    <div className={cx('st-meter', p >= 90 ? 'hot' : p >= 70 ? 'warm' : '', className)} role="progressbar" aria-valuenow={Math.round(p)} aria-valuemin={0} aria-valuemax={100}>
      <span style={{ width: `${p}%` }} />
    </div>
  );
}

/** Display name of a rate-limit window (`5h`, `wk`…). */
export function windowLabel(w: { window: string; label?: string }): string {
  if (w.label) return w.label;
  if (w.window === '5h') return tr('usage.window.5h');
  if (w.window === 'wk' || w.window === 'week' || w.window === '7d') return tr('usage.window.week');
  if (w.window === 'day' || w.window === '1d' || w.window === '24h') return tr('usage.window.day');
  return w.window;
}
