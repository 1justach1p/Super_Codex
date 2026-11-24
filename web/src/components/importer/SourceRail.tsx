// Left rail (a scrolling chip row on phones): one entry per harness the server can read.
import { RefreshCw, TriangleAlert } from 'lucide-react';
import { memo, useEffect, useRef } from 'react';
import type { CSSProperties } from 'react';
import type { ImportSource } from '../../../../shared/import-types.ts';
import { useT } from '../../i18n/index.ts';
import { Button } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { plural } from '../views/common.tsx';
import type { SourcesState } from './hooks.ts';
import { SourceGlyph, num } from './shared.tsx';

export const SourceRail = memo(function SourceRail(props: {
  sources: SourcesState & { reload: () => void };
  value: string | null;
  onChange: (id: string) => void;
  /** Totals learnt from unfiltered list queries, fresher than the sources' own counts. */
  counts: Record<string, number>;
  /** Selected conversations per source. */
  picked: Record<string, number>;
  chips: boolean;
  disabled?: boolean;
}) {
  const t = useT();
  const { sources, value, chips } = props;
  const ref = useRef<HTMLDivElement>(null);

  // Keep the active chip in view on phones (it may start off-screen when remembered).
  useEffect(() => {
    if (!chips) return;
    const el = ref.current?.querySelector<HTMLElement>('.imp-src.on');
    el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [chips, value, sources.status]);

  if (sources.status === 'loading' && !sources.list.length)
    return (
      <div className={cx('imp-rail', chips && 'chips')} aria-busy="true">
        {[0, 1, 2, 3, 4, 5].map((i) => (
          <div key={i} className="imp-src imp-src-skel" style={{ '--i': i } as CSSProperties}>
            <span className="imp-skel imp-skel-dot" />
            <span className="imp-skel imp-skel-line" style={{ width: `${48 + ((i * 37) % 40)}%` }} />
          </div>
        ))}
      </div>
    );

  if (sources.status === 'error')
    return (
      <div className={cx('imp-rail', chips && 'chips')}>
        <div className="imp-rail-error" role="alert">
          <TriangleAlert size={14} strokeWidth={1.9} />
          <span className="grow">{t('imp.sourcesError')}</span>
          <Button size="sm" icon={RefreshCw} onClick={sources.reload}>
            {t('imp.retry')}
          </Button>
        </div>
      </div>
    );

  const move = (e: React.KeyboardEvent, dir: 1 | -1) => {
    const list = sources.list;
    const i = list.findIndex((s) => s.id === value);
    const next = list[(i + dir + list.length) % list.length];
    if (next) {
      e.preventDefault();
      props.onChange(next.id);
      ref.current?.querySelector<HTMLElement>(`[data-src="${CSS.escape(next.id)}"]`)?.focus();
    }
  };

  return (
    <div
      ref={ref}
      className={cx('imp-rail', chips && 'chips')}
      role="tablist"
      aria-label={t('imp.sources')}
      aria-orientation={chips ? 'horizontal' : 'vertical'}
      onKeyDown={(e) => {
        if (e.key === (chips ? 'ArrowRight' : 'ArrowDown')) move(e, 1);
        else if (e.key === (chips ? 'ArrowLeft' : 'ArrowUp')) move(e, -1);
      }}
    >
      {!chips ? <div className="imp-rail-head">{t('imp.sources')}</div> : null}
      {sources.list.map((s, i) => (
        <SourceEntry key={s.id} source={s} index={i} on={s.id === value} count={props.counts[s.id] ?? s.count} picked={props.picked[s.id] ?? 0} chip={chips} disabled={props.disabled} onPick={props.onChange} />
      ))}
    </div>
  );
});

function SourceEntry({ source: s, index, on, count, picked, chip, disabled, onPick }: { source: ImportSource; index: number; on: boolean; count?: number; picked: number; chip: boolean; disabled?: boolean; onPick: (id: string) => void }) {
  const t = useT();
  const missing = !s.available;
  const broken = !missing && !!s.error;
  const hint = missing ? `${t('imp.source.missing')}\n${t('imp.source.lookedIn', { path: s.location })}` : broken ? `${t('imp.source.errorDetail', { error: s.error ?? '' })}\n${s.location}` : s.location;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={on}
      tabIndex={on ? 0 : -1}
      data-src={s.id}
      disabled={disabled}
      className={cx('imp-src', on && 'on', missing && 'missing', broken && 'broken')}
      style={{ '--i': index } as CSSProperties}
      title={hint}
      onClick={() => onPick(s.id)}
    >
      <span className="imp-src-glyph">
        <SourceGlyph source={s} size={chip ? 14 : 16} mono={missing} />
      </span>
      <span className="imp-src-text">
        <span className="imp-src-label ellipsis">{s.label}</span>
        {!chip && (missing || broken) ? <span className="imp-src-sub ellipsis">{missing ? t('imp.source.missing') : t('imp.source.error')}</span> : null}
      </span>
      {picked > 0 ? (
        <span className="imp-src-picked tnum" title={plural('imp.source.selected', picked)}>
          {num(picked)}
        </span>
      ) : broken ? (
        <TriangleAlert className="imp-src-warn" size={13} strokeWidth={1.9} />
      ) : !missing && count !== undefined ? (
        <span className="imp-src-count tnum">{num(count)}</span>
      ) : null}
    </button>
  );
}
