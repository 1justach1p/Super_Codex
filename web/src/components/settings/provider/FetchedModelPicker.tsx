// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Model selection after "Fetch models" (port of FetchedModelPicker): checked = in the list.
// Models that are configured but not returned by the provider are listed first; "Apply"
// hands the additions and removals back, "Cancel" changes nothing.
import { RefreshCw, Search } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { ModelInfo } from '../../../../../shared/types.ts';
import { useT } from '../../../i18n/index.ts';
import { useStore } from '../../../store.ts';
import { Button, IconButton, Modal, Spinner } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import { Checkbox } from '../shared.tsx';

export interface ModelSelection {
  add: string[];
  remove: string[];
}

/** 262144 → 256K, 200000 → 200K, 1048576 → 1M. */
export function formatContext(tokens: number): string {
  const base = tokens % 1024 === 0 ? 1024 : 1000;
  if (tokens >= base * base) return `${Number((tokens / (base * base)).toPrecision(3))}M`;
  if (tokens >= base) return `${Number((tokens / base).toPrecision(3))}K`;
  return String(tokens);
}

export function FetchedModelPicker({ models, configured, fetching, onFetch, onApply, onClose }: { models: ModelInfo[]; configured: string[]; fetching: boolean; onFetch: () => void; onApply: (s: ModelSelection) => void; onClose: () => void }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const conf = useMemo(() => [...new Set(configured.map((x) => x.trim()).filter(Boolean))], [configured]);
  const [q, setQ] = useState('');
  const [onlySelected, setOnlySelected] = useState(false);
  const [draft, setDraft] = useState<Set<string>>(() => new Set(conf));
  const [limit, setLimit] = useState(120);
  useEffect(() => {
    if (limit < models.length + conf.length) {
      const id = window.setTimeout(() => setLimit((x) => x + 200), 16);
      return () => window.clearTimeout(id);
    }
  }, [limit, models.length, conf.length]);

  const fetchedIds = useMemo(() => new Set(models.map((m) => m.id)), [models]);
  const extra = conf.filter((id) => !fetchedIds.has(id));
  const needle = q.trim().toLowerCase();
  const matches = (m: { id: string; name?: string }) => (!onlySelected || draft.has(m.id)) && (!needle || m.id.toLowerCase().includes(needle) || !!m.name?.toLowerCase().includes(needle));
  const visibleExtra = extra.filter((id) => matches({ id }));
  const visibleFetched = models.filter(matches);
  const visibleIds = [...visibleExtra, ...visibleFetched.map((m) => m.id)];
  const allIds = [...extra, ...models.map((m) => m.id)];
  const selectedCount = allIds.filter((id) => draft.has(id)).length;

  const setChecked = (ids: string[], on: boolean) =>
    setDraft((prev) => {
      const next = new Set(prev);
      for (const id of ids) on ? next.add(id) : next.delete(id);
      return next;
    });

  const apply = () => {
    const confSet = new Set(conf);
    onApply({ add: models.map((m) => m.id).filter((id) => draft.has(id) && !confSet.has(id)), remove: conf.filter((id) => !draft.has(id)) });
  };

  const summary = (m: ModelInfo) => [m.contextWindow ? formatContext(m.contextWindow) : '', m.efforts?.length ? t('pv.m.reasoning') : '', m.vision ? t('pv.m.image') : ''].filter(Boolean).join(' · ');
  let budget = limit;
  const row = (id: string, m?: ModelInfo) => {
    if (budget-- <= 0) return null;
    const on = draft.has(id);
    return (
      <label key={id} className={cx('pv-mp-row', on && 'on')}>
        <Checkbox checked={on} onChange={(v) => setChecked([id], v)} label={id} />
        <span className="pv-mp-id mono ellipsis" title={id}>
          {id}
        </span>
        {m?.name && m.name !== id ? <span className="pv-mp-name ellipsis">{m.name}</span> : <span className="grow" />}
        {m && summary(m) ? <span className="pv-mp-sum tnum">{summary(m)}</span> : null}
      </label>
    );
  };

  return (
    <Modal
      title={t('pv.m.select')}
      onClose={onClose}
      width={600}
      className="st-sheet pv-mp"
      headerExtra={<IconButton icon={RefreshCw} label={t('pv.m.refresh')} onClick={onFetch} disabled={fetching} className={cx(fetching && 'pv-spin')} />}
      footer={
        <>
          <span className="pv-mp-count tnum grow" role="status">
            {t('pv.m.selectedCount', { selected: selectedCount, total: allIds.length })}
          </span>
          {isMobile ? null : <Button onClick={onClose}>{t('common.cancel')}</Button>}
          <Button variant="primary" disabled={fetching} onClick={apply}>
            {t('pv.m.apply')}
          </Button>
        </>
      }
    >
      <p className="st-lead">{t('pv.m.lead')}</p>
      <div className="pv-mp-tools">
        <div className="st-search pv-mp-search">
          <Search size={14} strokeWidth={1.8} />
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('pv.m.search')} aria-label={t('pv.m.search')} autoFocus={!isMobile} spellCheck={false} autoComplete="off" onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} />
        </div>
        <Button size="sm" variant="ghost" disabled={!visibleIds.length} onClick={() => setChecked(visibleIds, true)}>
          {t('pv.m.selectAll')}
        </Button>
        <Button size="sm" variant="ghost" disabled={!visibleIds.length} onClick={() => setChecked(visibleIds, false)}>
          {t('pv.m.selectNone')}
        </Button>
      </div>
      <label className="pv-check-label pv-mp-only">
        <Checkbox checked={onlySelected} onChange={setOnlySelected} label={t('pv.m.onlySelected')} />
        <span>{t('pv.m.onlySelected')}</span>
      </label>
      <div className="pv-mp-list">
        {fetching ? (
          <div className="pv-mp-empty">
            <Spinner />
            {t('pv.m.fetching')}
          </div>
        ) : visibleIds.length === 0 ? (
          <div className="pv-mp-empty">{t('pv.m.searchEmpty')}</div>
        ) : (
          <>
            {visibleExtra.length ? <div className="pv-mp-group">{t('pv.m.notInProvider')}</div> : null}
            {visibleExtra.map((id) => row(id))}
            {visibleExtra.length && visibleFetched.length ? <div className="pv-mp-group">{t('pv.m.fromProvider')}</div> : null}
            {visibleFetched.map((m) => row(m.id, m))}
          </>
        )}
      </div>
    </Modal>
  );
}
