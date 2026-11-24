// Middle pane: search, folder filter, and a windowed list of the conversations found.
import { ArrowRight, Check, ChevronDown, Folder, FolderOpen, HardDrive, MessageSquare, RefreshCw, Search, TriangleAlert, X } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import type { ExternalSession } from '../../../../shared/import-types.ts';
import { useT } from '../../i18n/index.ts';
import { Button, Dropdown, Switch } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { absolute, plural, relative } from '../views/common.tsx';
import { CheckMark, LARGE_LOG, ModelChip, folderName, formatBytes, keyOf, num, titleOf } from './shared.tsx';

// ───────────────────────────── toolbar ─────────────────────────────

export function ListToolbar(props: {
  q: string;
  onQ: (q: string) => void;
  cwd: string;
  onCwd: (cwd: string) => void;
  folders: { cwd: string; count: number }[];
  searchRef: RefObject<HTMLInputElement | null>;
  onSearchKey: (e: React.KeyboardEvent<HTMLInputElement>) => void;
  disabled?: boolean;
}) {
  const t = useT();
  return (
    <div className="imp-toolbar">
      <label className="imp-search">
        <Search size={14} strokeWidth={1.9} />
        <input
          ref={props.searchRef}
          className="imp-search-input"
          type="search"
          value={props.q}
          placeholder={t('imp.search')}
          aria-label={t('imp.search')}
          spellCheck={false}
          autoComplete="off"
          disabled={props.disabled}
          onChange={(e) => props.onQ(e.target.value)}
          onKeyDown={props.onSearchKey}
        />
        <button
          type="button"
          className={cx('imp-search-clear', props.q && 'show')}
          aria-label={t('imp.clearSearch')}
          title={t('imp.clearSearch')}
          tabIndex={props.q ? 0 : -1}
          onClick={() => {
            props.onQ('');
            props.searchRef.current?.focus();
          }}
        >
          <X size={12} strokeWidth={2.4} />
        </button>
      </label>
      <FolderFilter value={props.cwd} folders={props.folders} onChange={props.onCwd} disabled={props.disabled} />
    </div>
  );
}

function FolderFilter({ value, folders, onChange, disabled }: { value: string; folders: { cwd: string; count: number }[]; onChange: (cwd: string) => void; disabled?: boolean }) {
  const t = useT();
  return (
    <Dropdown
      placement="bottom-end"
      width={360}
      className="imp-folders-pop"
      items={(close) => (
        <FolderMenu
          value={value}
          folders={folders}
          onPick={(cwd) => {
            close();
            onChange(cwd);
          }}
        />
      )}
    >
      {({ ref, open, toggle }) => (
        <button ref={ref} type="button" className={cx('imp-folder-btn', value && 'set', open && 'open')} onClick={toggle} disabled={disabled} title={value || t('imp.folder.filter')} aria-haspopup="listbox" aria-expanded={open} aria-label={t('imp.folder.filter')}>
          {value ? <FolderOpen size={14} strokeWidth={1.8} /> : <Folder size={14} strokeWidth={1.8} />}
          <span className="ellipsis">{value ? folderName(value) : t('imp.folder.all')}</span>
          <ChevronDown className="imp-caret" size={13} strokeWidth={2} />
        </button>
      )}
    </Dropdown>
  );
}

function FolderMenu({ value, folders, onPick }: { value: string; folders: { cwd: string; count: number }[]; onPick: (cwd: string) => void }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Start on the current choice so arrows and Enter work straight away.
    const el = ref.current?.querySelector<HTMLElement>('.imp-fm-item.on') ?? ref.current?.querySelector<HTMLElement>('.imp-fm-item');
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: 'nearest' });
  }, []);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const items = Array.from(ref.current?.querySelectorAll<HTMLElement>('.imp-fm-item') ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : Math.max(0, Math.min(items.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
    items[next]?.focus();
  };
  return (
    <div ref={ref} className="popover-scroll imp-fm" role="listbox" aria-label={t('imp.folder.filter')} onKeyDown={onKey}>
      <button type="button" role="option" aria-selected={!value} className={cx('imp-fm-item', !value && 'on')} onClick={() => onPick('')}>
        <Folder size={15} strokeWidth={1.75} />
        <span className="imp-fm-text">
          <span className="imp-fm-name">{t('imp.folder.all')}</span>
        </span>
        {!value ? <Check className="imp-fm-check" size={14} strokeWidth={2.2} /> : null}
      </button>
      {folders.length ? <div className="menu-sep" /> : null}
      {folders.map((f) => (
        <button key={f.cwd} type="button" role="option" aria-selected={value === f.cwd} className={cx('imp-fm-item', value === f.cwd && 'on')} title={f.cwd} onClick={() => onPick(f.cwd)}>
          <Folder size={15} strokeWidth={1.75} />
          <span className="imp-fm-text">
            <span className="imp-fm-name ellipsis">{folderName(f.cwd)}</span>
            {/* Left-to-right marks keep a path's punctuation in place inside the rtl box. */}
            <span className="imp-fm-path">{'\u200e' + f.cwd + '\u200e'}</span>
          </span>
          <span className="imp-fm-count tnum">{num(f.count)}</span>
          {value === f.cwd ? <Check className="imp-fm-check" size={14} strokeWidth={2.2} /> : null}
        </button>
      ))}
    </div>
  );
}

// ───────────────────────────── list header ─────────────────────────────

export function ListHeader(props: { shown: number; checked: number; total: number; hideImported: boolean; onHideImported: (v: boolean) => void; onToggleAll: () => void; disabled?: boolean }) {
  const t = useT();
  const all = props.shown > 0 && props.checked === props.shown;
  const some = props.checked > 0 && !all;
  return (
    <div className="imp-listhead">
      <button type="button" className="imp-all" role="checkbox" aria-checked={all ? true : some ? 'mixed' : false} disabled={!props.shown || props.disabled} onClick={props.onToggleAll} title={all ? t('imp.selectNone') : undefined}>
        <CheckMark checked={all} mixed={some} />
        <span className="ellipsis">{all ? t('imp.selectNone') : t('imp.selectShown', { n: num(props.shown) })}</span>
      </button>
      <span className="imp-listhead-count tnum ellipsis">{props.total ? plural('imp.count', props.total) : ''}</span>
      <label className="imp-hide">
        <span className="ellipsis">{t('imp.hideImported')}</span>
        <Switch checked={props.hideImported} onChange={props.onHideImported} label={t('imp.hideImported')} disabled={props.disabled} />
      </label>
    </div>
  );
}

// ───────────────────────────── rows ─────────────────────────────

interface RowProps {
  s: ExternalSession;
  index: number;
  top: number;
  checked: boolean;
  cursor: boolean;
  previewing: boolean;
  imported?: string;
  enter: 'none' | 'stagger' | 'fade';
  now: number;
  onRow: (index: number, e: React.MouseEvent) => void;
  onOpen: (sessionId: string) => void;
}

const Row = memo(function Row({ s, index, top, checked, cursor, previewing, imported, enter, now, onRow, onOpen }: RowProps) {
  const t = useT();
  const title = titleOf(s);
  const n = s.messages;
  return (
    <div
      id={`imp-row-${index}`}
      role="option"
      aria-selected={checked}
      aria-label={title}
      className={cx('imp-row', checked && 'checked', cursor && 'cursor', previewing && 'previewing', imported && 'imported', enter !== 'none' && `in-${enter}`)}
      style={{ top, '--i': Math.min(index, 14) } as CSSProperties}
      onMouseDown={(e) => {
        // Shift-click selects a range; it must not also select the text in between.
        if (e.shiftKey) e.preventDefault();
      }}
      onClick={(e) => onRow(index, e)}
    >
      <span className="imp-row-check" title={t('imp.row.select')}>
        <CheckMark checked={checked} />
      </span>
      <div className="imp-row-main">
        <div className="imp-row-top">
          <span className="imp-row-title ellipsis">{title}</span>
          <span className="imp-row-time tnum" title={absolute(s.updatedAt)}>
            {relative(s.updatedAt, now, 'past')}
          </span>
        </div>
        <div className="imp-row-meta">
          {s.cwd ? (
            <span className="imp-folder" title={s.cwd}>
              <Folder size={11} strokeWidth={2} />
              <span className="ellipsis">{folderName(s.cwd)}</span>
            </span>
          ) : null}
          {typeof n === 'number' ? (
            <span className="imp-meta-n tnum" title={plural('imp.row.messages', n)}>
              <MessageSquare size={11} strokeWidth={2} />
              {num(n)}
            </span>
          ) : null}
          {s.model ? <ModelChip model={s.model} /> : null}
          {s.sizeBytes && s.sizeBytes >= LARGE_LOG ? (
            <span className="imp-meta-n imp-size tnum" title={t('imp.row.large', { size: formatBytes(s.sizeBytes) })}>
              <HardDrive size={11} strokeWidth={2} />
              {formatBytes(s.sizeBytes)}
            </span>
          ) : null}
          {s.archived ? <span className="imp-tag">{t('imp.row.archived')}</span> : null}
          <span className="grow" />
          {imported ? (
            <button
              type="button"
              className="imp-imported"
              tabIndex={-1}
              title={t('imp.row.openTitle')}
              onClick={(e) => {
                e.stopPropagation();
                onOpen(imported);
              }}
            >
              <span className="imp-imported-a">
                <Check size={11} strokeWidth={2.6} />
                {t('imp.row.imported')}
              </span>
              <span className="imp-imported-b" aria-hidden="true">
                {t('imp.row.open')}
                <ArrowRight size={11} strokeWidth={2.4} />
              </span>
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
});

function SkeletonRow({ top, i }: { top: number; i: number }) {
  return (
    <div className="imp-row imp-row-skel" style={{ top, '--i': i } as CSSProperties} aria-hidden="true">
      <span className="imp-row-check">
        <span className="imp-skel imp-skel-box" />
      </span>
      <div className="imp-row-main">
        <div className="imp-row-top">
          <span className="imp-skel imp-skel-line" style={{ width: `${46 + ((i * 29) % 38)}%` }} />
          <span className="imp-skel imp-skel-line" style={{ width: 42 }} />
        </div>
        <div className="imp-row-meta">
          <span className="imp-skel imp-skel-line sm" style={{ width: `${18 + ((i * 17) % 20)}%` }} />
          <span className="imp-skel imp-skel-line sm" style={{ width: 28 }} />
        </div>
      </div>
    </div>
  );
}

// ───────────────────────────── windowed list ─────────────────────────────

const OVERSCAN = 8;

export function SessionRows(props: {
  rows: ExternalSession[];
  rowH: number;
  status: 'idle' | 'loading' | 'ready' | 'error';
  stale: boolean;
  more: 'idle' | 'loading' | 'error';
  moreError?: string;
  hasMore: boolean;
  gen: number;
  appendedFrom: number;
  onLoadMore: () => void;
  selected: Map<string, ExternalSession>;
  importedOf: (s: ExternalSession) => string | undefined;
  previewKey: string | null;
  cursor: number;
  onCursor: (i: number) => void;
  /** Row click: `range` with Shift, `toggle` on the box or with Ctrl/⌘, otherwise `preview`. */
  onRow: (index: number, how: 'preview' | 'toggle' | 'range') => void;
  onKey: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  onOpen: (sessionId: string) => void;
  listRef: RefObject<HTMLDivElement | null>;
  empty: ReactNode;
  error: ReactNode;
  disabled?: boolean;
}) {
  const t = useT();
  const { rows, rowH, cursor } = props;
  const el = props.listRef;
  const [view, setView] = useState({ top: 0, h: 600 });
  const [kbd, setKbd] = useState(false);
  const raf = useRef(0);

  useLayoutEffect(() => {
    const node = el.current;
    if (!node) return;
    const measure = () => setView({ top: node.scrollTop, h: node.clientHeight });
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(node);
    return () => {
      ro.disconnect();
      cancelAnimationFrame(raf.current);
    };
  }, [el]);

  // New results start at the top.
  useLayoutEffect(() => {
    const node = el.current;
    if (node && node.scrollTop) {
      node.scrollTop = 0;
      setView((v) => ({ ...v, top: 0 }));
    }
  }, [props.gen, el]);

  const onScroll = useCallback(() => {
    if (raf.current) return;
    raf.current = requestAnimationFrame(() => {
      raf.current = 0;
      const node = el.current;
      if (node) setView({ top: node.scrollTop, h: node.clientHeight });
    });
  }, [el]);

  // Keep the cursor row in view when it moves by keyboard.
  useLayoutEffect(() => {
    const node = el.current;
    if (!node || cursor < 0 || !kbd) return;
    const top = cursor * rowH;
    const pad = 4;
    if (top < node.scrollTop + pad) node.scrollTop = Math.max(0, top - pad);
    else if (top + rowH > node.scrollTop + node.clientHeight - pad) node.scrollTop = top + rowH - node.clientHeight + pad;
  }, [cursor, rowH, el, kbd]);

  const tail = props.more === 'loading' ? 2 : props.more === 'error' ? 1 : 0;
  const count = rows.length;
  const first = Math.max(0, Math.floor(view.top / rowH) - OVERSCAN);
  const last = Math.min(count, Math.ceil((view.top + view.h) / rowH) + OVERSCAN);

  // Fetch the next page before the reader reaches the end (also refills a heavily filtered list).
  const { hasMore, more, status, stale, onLoadMore } = props;
  useEffect(() => {
    if (status === 'ready' && !stale && hasMore && more === 'idle' && last >= count - 12) onLoadMore();
  }, [status, stale, hasMore, more, last, count, onLoadMore]);

  // Rows from a fresh result set come in with a short stagger, appended pages with a fade; rows
  // that merely scroll into view do not animate.
  const enterRef = useRef({ gen: -1, from: 0, until: 0, mode: 'none' as 'stagger' | 'fade' | 'none' });
  const now = Date.now();
  if (enterRef.current.gen !== props.gen) enterRef.current = { gen: props.gen, from: 0, until: now + 450, mode: 'stagger' };
  else if (props.appendedFrom > enterRef.current.from) enterRef.current = { gen: props.gen, from: props.appendedFrom, until: now + 450, mode: 'fade' };
  const enter = enterRef.current;
  const minuteNow = Math.floor(now / 60_000) * 60_000;

  const { disabled, onRow: onRowProp, selected, previewKey, importedOf, onOpen } = props;
  const onRow = useCallback(
    (index: number, e: React.MouseEvent) => {
      if (disabled) return;
      const onBox = !!(e.target as HTMLElement).closest('.imp-row-check');
      onRowProp(index, e.shiftKey ? 'range' : onBox || e.ctrlKey || e.metaKey ? 'toggle' : 'preview');
    },
    [disabled, onRowProp],
  );

  const body = useMemo(() => {
    const out: ReactNode[] = [];
    for (let i = first; i < last; i++) {
      const s = rows[i];
      const k = keyOf(s);
      const animate = enter.mode !== 'none' && now < enter.until && i >= enter.from && (enter.mode === 'fade' || i < 16);
      out.push(
        <Row
          key={k}
          s={s}
          index={i}
          top={i * rowH}
          checked={selected.has(k)}
          cursor={i === cursor}
          previewing={previewKey === k}
          imported={importedOf(s)}
          enter={animate ? enter.mode : 'none'}
          now={minuteNow}
          onRow={onRow}
          onOpen={onOpen}
        />,
      );
    }
    return out;
    // `now` only matters together with `enter`, which changes when rows arrive.
  }, [first, last, rows, rowH, selected, cursor, previewKey, importedOf, onRow, onOpen, minuteNow, enter]);

  const loading = status === 'loading' || (status === 'idle' && !count);
  return (
    <div
      ref={el}
      className={cx('imp-list', kbd && 'kb-nav', stale && 'stale', disabled && 'disabled')}
      role="listbox"
      aria-multiselectable="true"
      aria-busy={loading || stale || more === 'loading'}
      aria-activedescendant={count && cursor >= 0 && cursor < count ? `imp-row-${cursor}` : undefined}
      tabIndex={count ? 0 : -1}
      onScroll={onScroll}
      onPointerDown={() => setKbd(false)}
      onKeyDown={(e) => {
        if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key !== 'Tab' && e.key !== 'Shift') setKbd(true);
        props.onKey(e);
      }}
      onFocus={(e) => {
        if (e.target === e.currentTarget && cursor < 0 && count) props.onCursor(0);
      }}
    >
      {loading ? (
        <div className="imp-list-inner" style={{ height: 9 * rowH }}>
          {Array.from({ length: 9 }, (_, i) => (
            <SkeletonRow key={i} top={i * rowH} i={i} />
          ))}
        </div>
      ) : status === 'error' ? (
        props.error
      ) : !count && !hasMore ? (
        props.empty
      ) : (
        <div className="imp-list-inner" style={{ height: (count + tail) * rowH + 6 }}>
          {body}
          {more === 'loading' ? [0, 1].map((i) => <SkeletonRow key={`more${i}`} top={(count + i) * rowH} i={i} />) : null}
          {more === 'error' ? (
            <div className="imp-row imp-row-error" style={{ top: count * rowH }} role="alert">
              <TriangleAlert size={14} strokeWidth={1.9} />
              <span className="grow ellipsis" title={props.moreError}>
                {props.moreError || ''}
              </span>
              <Button size="sm" icon={RefreshCw} onClick={onLoadMore}>
                {t('imp.retry')}
              </Button>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
