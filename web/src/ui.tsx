import { Brain, Check, CircleAlert, CircleCheck, Info, TriangleAlert, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ModelFamily } from '../../shared/types.ts';
import { useT } from './i18n/index.ts';
import { actions, reportError, toast, useStore } from './store.ts';
import { copyText, cx } from './util.ts';

// ───────────────────────────── basics ─────────────────────────────

export const ICON = { size: 15, strokeWidth: 1.75 } as const;

export function IconButton(props: {
  icon: LucideIcon;
  label: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  active?: boolean;
  disabled?: boolean;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
  iconSize?: number;
  btnRef?: RefObject<HTMLButtonElement | null>;
  style?: CSSProperties;
}) {
  const { icon: I, size = 'md' } = props;
  return (
    <button
      ref={props.btnRef}
      type="button"
      className={cx('icon-btn', size !== 'md' && size, props.active && 'active', props.className)}
      title={props.label}
      aria-label={props.label}
      aria-pressed={props.active}
      disabled={props.disabled}
      onClick={props.onClick}
      style={props.style}
    >
      <I size={props.iconSize ?? (size === 'sm' ? 14 : size === 'lg' ? 18 : 15)} strokeWidth={1.75} />
    </button>
  );
}

export function Button(props: {
  children?: ReactNode;
  variant?: 'default' | 'primary' | 'accent' | 'ghost' | 'danger';
  size?: 'sm' | 'md' | 'lg';
  icon?: LucideIcon;
  onClick?: (e: React.MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  busy?: boolean;
  block?: boolean;
  type?: 'button' | 'submit';
  title?: string;
  className?: string;
  btnRef?: RefObject<HTMLButtonElement | null>;
}) {
  const I = props.icon;
  return (
    <button
      ref={props.btnRef}
      type={props.type ?? 'button'}
      className={cx('btn', props.variant && props.variant !== 'default' && props.variant, props.size && props.size !== 'md' && props.size, props.block && 'block', props.className)}
      disabled={props.disabled || props.busy}
      onClick={props.onClick}
      title={props.title}
    >
      {props.busy ? <span className="spinner" /> : I ? <I size={14} strokeWidth={1.9} /> : null}
      {props.children}
    </button>
  );
}

export function Spinner({ size = 14, className }: { size?: number; className?: string }) {
  return <span className={cx('spinner', className)} style={{ width: size, height: size }} />;
}

export function Switch({ checked, onChange, disabled, label }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; label?: string }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled} className="switch" onClick={() => onChange(!checked)} />;
}

export function Segmented<T extends string>({ value, options, onChange }: { value: T; options: { value: T; label: ReactNode }[]; onChange: (v: T) => void }) {
  return (
    <div className="seg" role="tablist">
      {options.map((o) => (
        <button key={o.value} type="button" role="tab" aria-selected={o.value === value} className={cx(o.value === value && 'on')} onClick={() => onChange(o.value)}>
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function Field({ label, hint, children }: { label?: ReactNode; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="field">
      {label ? <span className="field-label">{label}</span> : null}
      {children}
      {hint ? <span className="hint">{hint}</span> : null}
    </div>
  );
}

/** Animated show/hide that keeps its content measured (grid-rows technique, no JS height math). */
export function Collapse({ open, children, className }: { open: boolean; children: ReactNode; className?: string }) {
  // Keep closed content out of the DOM once the closing transition has finished.
  const [render, setRender] = useState(open);
  useEffect(() => {
    if (open) setRender(true);
  }, [open]);
  return (
    <div className={cx('collapse', open && render && 'open', className)} onTransitionEnd={(e) => e.target === e.currentTarget && !open && setRender(false)}>
      <div className="collapse-inner">{render ? children : null}</div>
    </div>
  );
}

export function EmptyState({ icon: I, title, text, children }: { icon?: LucideIcon; title?: ReactNode; text?: ReactNode; children?: ReactNode }) {
  return (
    <div className="empty">
      {I ? <I size={26} strokeWidth={1.4} /> : null}
      {title ? <div className="empty-title">{title}</div> : null}
      {text ? <div style={{ maxWidth: 340, lineHeight: 1.55 }}>{text}</div> : null}
      {children}
    </div>
  );
}

// ───────────────────────────── hooks ─────────────────────────────

/** Layers that close on Escape (menus, dialogs), latest on top: one press closes only the top one. */
const escapeLayers: object[] = [];

// WebKit sometimes sends the Enter that commits an IME candidate after compositionend.
export const isComposing = (event: KeyboardEvent): boolean => event.isComposing || event.keyCode === 229;

export function useEscape(active: boolean, onEscape: () => void): void {
  useEffect(() => {
    if (!active) return;
    const layer = {};
    escapeLayers.push(layer);
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || escapeLayers[escapeLayers.length - 1] !== layer) return;
      // Escape that cancels an input method's composition (Chinese, Japanese…) belongs to the field:
      // it must not close the box (and throw away what is written in it).
      if (isComposing(e)) return;
      e.stopPropagation();
      onEscape();
    };
    window.addEventListener('keydown', h, true);
    return () => {
      window.removeEventListener('keydown', h, true);
      const at = escapeLayers.lastIndexOf(layer);
      if (at >= 0) escapeLayers.splice(at, 1);
    };
  }, [active, onEscape]);
}

/** Re-render on an interval (relative timestamps, running timers). */
export function useNow(intervalMs: number, enabled = true): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!enabled) return;
    const id = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(id);
  }, [intervalMs, enabled]);
  return now;
}

/**
 * Copy to the clipboard with something to see: `copied` stays true for a moment once the text
 * is there (buttons show a check and "Copied"), and a failure says so instead of doing nothing.
 */
export function useCopy(ms = 1600): [boolean, (text: string) => void] {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const copy = useCallback(
    (text: string) => {
      void copyText(text).then((ok) => {
        window.clearTimeout(timer.current);
        if (!ok) {
          setCopied(false);
          toast(t('common.copyFailed'), 'warn', 3200);
          return;
        }
        setCopied(true);
        timer.current = window.setTimeout(() => setCopied(false), ms);
      });
    },
    [ms, t],
  );
  return [copied, copy];
}

// ───────────────────────────── popover / menu ─────────────────────────────

export type Placement = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end' | 'right-start' | 'left-start';

/**
 * Floating panel anchored to an element. On phones it becomes a bottom sheet.
 * Closes on outside press and on Escape.
 */
export function Popover(props: {
  open: boolean;
  onClose: () => void;
  anchor: RefObject<HTMLElement | null>;
  placement?: Placement;
  children: ReactNode;
  className?: string;
  width?: number | string;
  offset?: number;
  /** Keep the desktop style even on a phone (for small menus anchored to in-flow controls). */
  noSheet?: boolean;
}) {
  const { open, onClose, anchor, placement = 'bottom-start', offset = 6 } = props;
  const isMobile = useStore((s) => s.isMobile);
  const sheet = isMobile && !props.noSheet;
  const ref = useRef<HTMLDivElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  useEscape(open, onClose);

  const place = useCallback(() => {
    const a = anchor.current;
    const el = ref.current;
    if (!a || !el || sheet) return;
    const r = a.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let top: number;
    let left: number;
    let origin: string;
    let vertical = placement.startsWith('top') ? 'top' : 'bottom';
    if (placement === 'right-start' || placement === 'left-start') {
      left = placement === 'right-start' ? r.right + offset : r.left - w - offset;
      if (left + w > vw - 8) left = r.left - w - offset;
      if (left < 8) left = r.right + offset;
      top = Math.min(r.top, vh - h - 8);
      origin = `${left > r.left ? 'left' : 'right'} top`;
    } else {
      // Flip when there is not enough room on the preferred side.
      if (vertical === 'bottom' && r.bottom + offset + h > vh - 8 && r.top - offset - h > 8) vertical = 'top';
      else if (vertical === 'top' && r.top - offset - h < 8 && r.bottom + offset + h < vh - 8) vertical = 'bottom';
      top = vertical === 'bottom' ? r.bottom + offset : r.top - offset - h;
      const end = placement.endsWith('end');
      left = end ? r.right - w : r.left;
      origin = `${vertical === 'bottom' ? 'top' : 'bottom'} ${end ? 'right' : 'left'}`;
    }
    left = Math.max(8, Math.min(left, vw - w - 8));
    top = Math.max(8, Math.min(top, vh - h - 8));
    setStyle({ top, left, ['--origin' as string]: origin, ['--pop-shift' as string]: vertical === 'bottom' ? '-4px' : '4px' });
  }, [anchor, placement, offset, sheet]);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    const ro = new ResizeObserver(place);
    if (ref.current) ro.observe(ref.current);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const down = (e: PointerEvent) => {
      const t = e.target as Node;
      if (ref.current?.contains(t) || anchor.current?.contains(t)) return;
      // Nested popovers render in their own portal; a press inside one must not close its parent.
      if ((t as HTMLElement).closest?.('.popover')) return;
      onClose();
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [open, onClose, anchor]);

  if (!open) return null;
  return createPortal(
    <>
      {sheet ? <div className="sheet-backdrop" onClick={onClose} /> : null}
      <div ref={ref} className={cx('popover', sheet && 'sheet', props.className)} style={sheet ? undefined : { ...style, width: props.width }} role="dialog">
        {props.children}
      </div>
    </>,
    document.body,
  );
}

export type MenuEntry =
  | { type?: 'item'; label: ReactNode; icon?: LucideIcon; onClick: () => void; danger?: boolean; disabled?: boolean; checked?: boolean; hint?: ReactNode; key?: string }
  | { type: 'sep' }
  | { type: 'label'; label: ReactNode };

export function MenuList({ items, onClose }: { items: MenuEntry[]; onClose: () => void }) {
  return (
    <div className="popover-scroll" role="menu">
      {items.map((it, i) => {
        if (it.type === 'sep') return <div key={i} className="menu-sep" />;
        if (it.type === 'label')
          return (
            <div key={i} className="menu-label">
              {it.label}
            </div>
          );
        const I = it.icon;
        return (
          <button
            key={it.key ?? i}
            type="button"
            role="menuitem"
            className={cx('menu-item', it.danger && 'danger')}
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onClick();
            }}
          >
            {I ? <I size={15} strokeWidth={1.75} /> : null}
            <span className="grow ellipsis">{it.label}</span>
            {it.hint ? <span className="menu-hint">{it.hint}</span> : null}
            {it.checked ? <Check className="menu-check" size={15} strokeWidth={2} /> : null}
          </button>
        );
      })}
    </div>
  );
}

/** A button that opens a menu. `trigger` receives the ref and toggle to attach. */
export function Dropdown(props: {
  items: MenuEntry[] | ((close: () => void) => ReactNode);
  placement?: Placement;
  width?: number | string;
  className?: string;
  children: (p: { ref: RefObject<HTMLButtonElement | null>; open: boolean; toggle: () => void }) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const close = useCallback(() => setOpen(false), []);
  return (
    <>
      {props.children({ ref, open, toggle: () => setOpen((o) => !o) })}
      <Popover open={open} onClose={close} anchor={ref} placement={props.placement} width={props.width} className={props.className}>
        {typeof props.items === 'function' ? props.items(close) : <MenuList items={props.items} onClose={close} />}
      </Popover>
    </>
  );
}

// ───────────────────────────── modal ─────────────────────────────

export function Modal(props: {
  title?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  width?: number;
  className?: string;
  /** Extra controls in the header, before the close button. */
  headerExtra?: ReactNode;
  /** Render children without the padded body wrapper (for custom layouts). */
  bare?: boolean;
  dismissable?: boolean;
}) {
  const t = useT();
  const dismissable = props.dismissable ?? true;
  useEscape(dismissable, props.onClose);
  const downOnBackdrop = useRef(false);
  return createPortal(
    <div
      className="modal-backdrop"
      onPointerDown={(e) => (downOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => {
        // Only a press that both started and ended on the backdrop dismisses (not a text-selection drag).
        if (dismissable && e.target === e.currentTarget && downOnBackdrop.current) props.onClose();
      }}
    >
      <div className={cx('modal', props.className)} style={{ ['--modal-w' as string]: props.width ? `${props.width}px` : undefined }} role="dialog" aria-modal="true">
        {props.title !== undefined ? (
          <div className="modal-head">
            <div className="modal-title grow ellipsis">{props.title}</div>
            {props.headerExtra}
            <IconButton icon={X} label={t('common.close')} onClick={props.onClose} />
          </div>
        ) : null}
        {props.bare ? props.children : <div className="modal-body">{props.children}</div>}
        {props.footer ? <div className="modal-foot">{props.footer}</div> : null}
      </div>
    </div>,
    document.body,
  );
}

export function ConfirmModal() {
  const t = useT();
  const modal = useStore((s) => s.modal);
  const [busy, setBusy] = useState(false);
  if (modal?.type !== 'confirm') return null;
  const close = () => {
    if (useStore.getState().modal === modal) actions.modal(null);
  };
  const cancel = () => {
    if (busy || useStore.getState().modal !== modal) return;
    modal.onCancel?.();
    close();
  };
  return (
    <Modal
      title={modal.title}
      onClose={cancel}
      width={modal.cancelLabel ? 460 : 420}
      footer={
        <>
          <Button disabled={busy} onClick={cancel}>{modal.cancelLabel ?? t('common.cancel')}</Button>
          <Button
            variant={modal.danger ? 'danger' : 'primary'}
            busy={busy}
            onClick={async () => {
              if (busy) return;
              setBusy(true);
              try {
                await modal.onConfirm();
              } catch (e) {
                // A failed action says why, rather than the dialog just closing.
                reportError(e);
              } finally {
                setBusy(false);
                close();
              }
            }}
          >
            {modal.confirmLabel ?? t('common.confirm')}
          </Button>
        </>
      }
    >
      {modal.message ? <div className="dim" style={{ lineHeight: 1.6, whiteSpace: 'pre-wrap' }}>{modal.message}</div> : null}
    </Modal>
  );
}

export function PromptModal() {
  const t = useT();
  const modal = useStore((s) => s.modal);
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const active = modal?.type === 'prompt' ? modal : null;
  useEffect(() => {
    if (active) setValue(active.value ?? '');
  }, [active]);
  if (!active) return null;
  const close = () => {
    if (useStore.getState().modal === active) actions.modal(null);
  };
  const submit = async () => {
    // (Enter can be pressed again while the first submission is under way.)
    if (!value.trim() || busy) return;
    setBusy(true);
    try {
      await active.onSubmit(value.trim());
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
      close();
    }
  };
  return (
    <Modal
      title={active.title}
      onClose={() => !busy && close()}
      width={active.multiline ? 520 : 420}
      footer={
        <>
          <Button disabled={busy} onClick={close}>{t('common.cancel')}</Button>
          <Button variant="primary" busy={busy} disabled={!value.trim()} onClick={submit}>
            {active.confirmLabel ?? t('common.ok')}
          </Button>
        </>
      }
    >
      <Field label={active.label}>
        {active.multiline ? (
          <textarea
            className="input prompt-area"
            autoFocus
            rows={5}
            value={value}
            placeholder={active.placeholder}
            onChange={(e) => setValue(e.target.value)}
            // Enter starts a new line; Ctrl/⌘+Enter saves.
            onKeyDown={(e) => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !isComposing(e.nativeEvent) && void submit()}
          />
        ) : (
          <input className="input" autoFocus value={value} placeholder={active.placeholder} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && !isComposing(e.nativeEvent) && void submit()} />
        )}
      </Field>
    </Modal>
  );
}

// ───────────────────────────── toasts ─────────────────────────────

const TOAST_ICON = { info: Info, warn: TriangleAlert, error: CircleAlert, success: CircleCheck } as const;

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  if (!toasts.length) return null;
  return createPortal(
    <div className="toasts" role="status" aria-live="polite">
      {toasts.map((x) => {
        const I = TOAST_ICON[x.level];
        return (
          <div key={x.id} className={cx('toast', x.level)}>
            <I size={15} strokeWidth={1.9} style={{ marginTop: 1 }} />
            <span style={{ lineHeight: 1.45 }}>{x.text}</span>
          </div>
        );
      })}
    </div>,
    document.body,
  );
}

// ───────────────────────────── glyphs ─────────────────────────────

/** A bulb inside a ring: the "thinking" mark of reasoning rows and the effort chip. */
/** The mark of thinking, on the effort chip and on Thinking rows: a brain, as in the reference. */
export function ThinkIcon({ size = 13, className }: { size?: number; className?: string }) {
  return <Brain className={className} size={size} strokeWidth={1.8} aria-hidden="true" />;
}

const FAMILY_COLOR: Record<ModelFamily, string> = {
  gpt: 'currentColor',
  claude: '#d97757',
  gemini: '#6b9bf8',
  kimi: '#8f8bf5',
  deepseek: '#5b7df5',
  qwen: '#7b6cf6',
  glm: '#4c8df6',
  grok: 'currentColor',
  minimax: '#ef5d8f',
  mistral: '#f28c38',
  llama: '#5aa2f5',
  mimo: '#ff7a2f',
  hunyuan: '#3f7cf6',
  doubao: '#4a8cf5',
  stepfun: '#2bb5a3',
  ernie: '#3c74f2',
  spark: '#4f86f7',
  other: 'currentColor',
};

/** File name (without extension) in `/provider-icons/` of each family's vendor mark. */
const FAMILY_LOGO: Partial<Record<ModelFamily, string>> = {
  gpt: 'openai',
  claude: 'claude',
  gemini: 'gemini',
  kimi: 'kimi',
  deepseek: 'deepseek',
  qwen: 'qwen',
  glm: 'zhipu',
  grok: 'grok',
  minimax: 'minimax',
  mistral: 'mistral',
  llama: 'meta',
  mimo: 'xiaomimimo',
  hunyuan: 'hunyuan',
  doubao: 'doubao',
  stepfun: 'stepfun',
  ernie: 'wenxin',
};

/**
 * Small mark per model family, used in tabs, the composer and the model picker so threads
 * can be told apart at a glance.
 */
export function ModelGlyph({ family = 'other', size = 14, mono, className }: { family?: ModelFamily; size?: number; mono?: boolean; className?: string }) {
  const color = mono ? 'currentColor' : FAMILY_COLOR[family];
  // The vendor's own mark when the icon set has one (drawn as a mask, so it takes the text or
  // family colour and follows the theme); the abstract shapes below are the fallback.
  const logo = FAMILY_LOGO[family];
  if (logo) {
    return <span className={cx('model-logo', className)} aria-hidden="true" style={{ width: size, height: size, color, ['--logo' as string]: `url("${import.meta.env.BASE_URL ?? '/'}provider-icons/${logo}.svg")` }} />;
  }
  const p = { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: color, strokeWidth: 1.9, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, className };
  switch (family) {
    case 'gpt':
      // six-petal knot
      return (
        <svg {...p}>
          {[0, 60, 120].map((a) => (
            <ellipse key={a} cx="12" cy="12" rx="4.2" ry="9" transform={`rotate(${a} 12 12)`} />
          ))}
        </svg>
      );
    case 'claude':
      // sunburst
      return (
        <svg {...p} strokeWidth={2.1}>
          {[0, 30, 60, 90, 120, 150].map((a) => (
            <path key={a} d="M12 3v18" transform={`rotate(${a} 12 12)`} />
          ))}
        </svg>
      );
    case 'gemini':
      // four-point star
      return (
        <svg {...p} fill={color} stroke="none">
          <path d="M12 2c.6 5.6 4.4 9.4 10 10-5.6.6-9.4 4.4-10 10-.6-5.6-4.4-9.4-10-10 5.6-.6 9.4-4.4 10-10Z" />
        </svg>
      );
    case 'kimi':
      // crescent with a spark
      return (
        <svg {...p}>
          <path d="M19 14.5A8 8 0 1 1 9.5 5a6.2 6.2 0 0 0 9.5 9.5Z" />
          <path d="M18 3v4M16 5h4" />
        </svg>
      );
    case 'deepseek':
      // wave
      return (
        <svg {...p}>
          <path d="M3 9c2.5-3 5.5-3 8 0s5.5 3 8 0" />
          <path d="M3 15c2.5-3 5.5-3 8 0s5.5 3 8 0" />
        </svg>
      );
    case 'qwen':
    case 'glm':
    case 'minimax':
    case 'mistral':
    case 'llama':
      // hexagon
      return (
        <svg {...p}>
          <path d="M12 2.5 20.2 7v10L12 21.5 3.8 17V7L12 2.5Z" />
          <circle cx="12" cy="12" r="2.6" />
        </svg>
      );
    case 'grok':
      return (
        <svg {...p}>
          <path d="M5 19 19 5M9 5h10v10" />
        </svg>
      );
    default:
      // orbit
      return (
        <svg {...p}>
          <circle cx="12" cy="12" r="8.5" />
          <circle cx="12" cy="12" r="3" />
        </svg>
      );
  }
}
