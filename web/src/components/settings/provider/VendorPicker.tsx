// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Step 1 of "Add provider" (port of ProviderPresetSelector's PresetPicker): a search field,
// the pinned "Custom configuration" row, then one row per vendor grouped by category.
// Hundreds of rows stay smooth: the query is deferred, rows are memoised, later rows mount
// over a few frames and off-screen sections skip layout and paint (content-visibility).
import '../../../i18n/providers.ts';
import { ArrowLeft, Search, SlidersHorizontal, X } from 'lucide-react';
import { memo, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { ProviderPreset } from '../../../../../shared/types.ts';
import { useT } from '../../../i18n/index.ts';
import { useStore } from '../../../store.ts';
import { Button, EmptyState, IconButton } from '../../../ui.tsx';
import { cx, presetIdOf } from '../../../util.ts';
import { Pane } from '../shared.tsx';
import { ProviderIconBox } from './ProviderIcon.tsx';
import type { PickCategory, VendorRow } from './presetGroups.ts';
import { CATEGORY_ORDER, buildRows, matchRow, sortByName } from './presetGroups.ts';
import { localName } from '../../../presetNames.ts';

type Visible = { row: VendorRow; hits: number[] };

/** Grows from `first` to `total` over successive frames, so a long list does not block the opening animation. */
function useProgressive(total: number, first = 40, step = 80): number {
  const [n, setN] = useState(first);
  useEffect(() => {
    if (n >= total) return;
    // A timer rather than requestAnimationFrame, so a page in a background tab still finishes the list.
    const id = window.setTimeout(() => setN((x) => Math.min(total, x + step)), 16);
    return () => window.clearTimeout(id);
  }, [n, total, step]);
  return Math.min(n, total);
}

export function VendorPicker({ presets, onBack, onPick }: { presets: ProviderPreset[] | null; onBack: () => void; onPick: (presetId: string | null) => void }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const locale = useStore((s) => s.locale);
  const providers = useStore((s) => s.providers);
  const [q, setQ] = useState('');
  const query = useDeferredValue(q);
  const searchRef = useRef<HTMLInputElement>(null);
  const added = useMemo(() => new Set(providers.map(presetIdOf).filter(Boolean) as string[]), [providers]);

  // ⌘F / Ctrl+F goes back to the search field — only while Settings itself is on top (not under the editor or a confirmation).
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && useStore.getState().modal?.type === 'settings') {
        e.preventDefault();
        e.stopPropagation();
        searchRef.current?.focus();
      }
    };
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, []);

  const rows = useMemo(() => buildRows(presets ?? []), [presets]);
  const visible = useMemo<Visible[]>(() => {
    const found = rows.flatMap((row) => {
      const m = matchRow(row, query, t);
      return m ? [{ row, hits: m.hits }] : [];
    });
    return sortByName(found, (x) => x.row.name);
    // `locale` changes edition labels used by the search.
  }, [rows, query, t, locale]);
  const sections = useMemo(() => CATEGORY_ORDER.map((c) => ({ c, items: visible.filter((v) => v.row.category === c) })).filter((s) => s.items.length), [visible]);
  const shown = useProgressive(visible.length);

  const searching = query.trim().length > 0;
  const pickRow = (v: Visible) => onPick(v.row.editions[v.hits[0] ?? 0].id);
  let budget = shown;
  let n = 0;

  return (
    <Pane title={t('pv.pick.title')} desc={t('pv.pick.desc')} back={<IconButton icon={ArrowLeft} label={t('common.back')} onClick={onBack} className="st-back" />} className="pv-picker">
      <div className="st-search pv-search">
        <Search size={14} strokeWidth={1.8} />
        <input
          ref={searchRef}
          className="input"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder={t('pv.pick.search')}
          aria-label={t('pv.pick.searchLabel')}
          autoFocus={!isMobile}
          spellCheck={false}
          autoComplete="off"
          enterKeyHint="search"
          onKeyDown={(e) => {
            if (e.key === 'Escape' && q) {
              e.stopPropagation();
              e.preventDefault();
              setQ('');
            } else if (e.key === 'Enter' && !e.nativeEvent.isComposing && searching && visible.length) {
              e.preventDefault();
              pickRow(visible[0]);
            }
          }}
        />
        {q ? (
          <button
            type="button"
            className="icon-btn sm pv-search-clear"
            aria-label={t('pv.pick.clear')}
            title={t('pv.pick.clear')}
            onClick={() => {
              setQ('');
              searchRef.current?.focus();
            }}
          >
            <X size={13} strokeWidth={2} />
          </button>
        ) : null}
      </div>

      {presets === null ? (
        <div className="pv-rows">
          {Array.from({ length: 8 }, (_, i) => (
            <div key={i} className="pv-row st-skel" />
          ))}
        </div>
      ) : (
        <>
          <div className="pv-rows pv-pinned">
            <PickRow icon={<span className="pv-ibox"><SlidersHorizontal size={15} strokeWidth={1.7} /></span>} name={t('pv.pick.custom')} detail={t('pv.pick.customDetail')} onClick={() => onPick(null)} i={0} />
          </div>
          {searching && visible.length === 0 ? (
            <EmptyState icon={Search} title={t('pv.pick.noResults', { query: query.trim() })} text={t('pv.pick.noResultsHint')}>
              <Button size="sm" onClick={() => onPick(null)}>
                {t('pv.pick.useCustom')}
              </Button>
            </EmptyState>
          ) : (
            sections.map((s) => {
              if (budget <= 0) return null;
              const items = s.items.slice(0, budget);
              budget -= items.length;
              return (
                <section key={s.c} className="pv-section" aria-labelledby={`pv-sec-${s.c}`} style={{ containIntrinsicSize: `auto ${Math.ceil(s.items.length / (isMobile ? 1 : 2)) * 60 + 30}px` } as CSSProperties}>
                  <h3 id={`pv-sec-${s.c}`} className="st-group-title">
                    {sectionTitle(s.c, t)}
                    <span className="pv-count tnum">{s.items.length}</span>
                  </h3>
                  <div className="pv-rows">
                    {items.map((v) => (
                      <VendorRowButton key={v.row.key} v={v} i={n++} added={v.row.editions.some((e) => added.has(e.id))} detail={rowDetail(v, t, locale)} onPick={pickRow} />
                    ))}
                  </div>
                </section>
              );
            })
          )}
        </>
      )}
    </Pane>
  );
}

function sectionTitle(c: PickCategory, t: (k: string) => string): string {
  return t(`pv.cat.${c}`);
}

/** Second line: the edition a search matched, the number of editions, or the domain. */
function rowDetail({ row, hits }: Visible, t: (k: string, v?: Record<string, string | number>) => string, locale: string): string {
  if (hits.length) {
    const name = localName(row.editions[hits[0]].name);
    return hits.length > 1 ? t('pv.pick.matchedMore', { name, n: hits.length, more: hits.length - 1 }) : t('pv.pick.matched', { name });
  }
  const first = row.editions[0];
  if (row.category === 'cli') return first.description?.[locale as 'en'] ?? row.domain;
  if (row.editions.length > 1) return t('pv.pick.versions', { domain: row.domain, n: row.editions.length });
  return row.domain || (first.description?.[locale as 'en'] ?? '');
}

const VendorRowButton = memo(function VendorRowButton({ v, i, added, detail, onPick }: { v: Visible; i: number; added: boolean; detail: string; onPick: (v: Visible) => void }) {
  const t = useT();
  return (
    <PickRow
      icon={<ProviderIconBox icon={v.row.icon} name={localName(v.row.name)} color={v.row.iconColor} />}
      name={localName(v.row.name)}
      detail={detail}
      badge={added ? <span className="badge green">{t('provider.added')}</span> : null}
      onClick={() => onPick(v)}
      i={i}
    />
  );
});

function PickRow({ icon, name, detail, badge, onClick, i }: { icon: React.ReactNode; name: string; detail?: string; badge?: React.ReactNode; onClick: () => void; i: number }) {
  return (
    <button type="button" className={cx('pv-row')} style={{ '--i': Math.min(i, 14) } as CSSProperties} onClick={onClick}>
      {icon}
      <span className="pv-row-main">
        <span className="pv-row-name ellipsis" title={name}>
          {name}
        </span>
        {detail ? (
          <span className="pv-row-detail ellipsis" title={detail}>
            {detail}
          </span>
        ) : null}
      </span>
      {badge}
    </button>
  );
}
