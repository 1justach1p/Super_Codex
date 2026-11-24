import '../../i18n/views.ts';
import '../../styles/views.css';
import { Archive, ArchiveRestore, ArrowUpRight, CalendarClock, ChevronDown, Ellipsis, FolderInput, FolderOpen, History, ListFilter, Pencil, Pin, PinOff, Search, Trash2, X } from 'lucide-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { ID, Session, SessionKind, Workspace } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { actions, run, useStore } from '../../store.ts';
import type { AppState } from '../../store.ts';
import { Button, Dropdown, EmptyState, IconButton, Segmented, useNow } from '../../ui.tsx';
import type { MenuEntry } from '../../ui.tsx';
import { compact, cx, relTime } from '../../util.ts';
import { KindLabel, ModelTag, STAGGER_CAP, StatusDot, ViewShell, WorkspaceChip, absolute, attempt, dayGroup, plural, putSessionLocal, useFirstPaint, useLeaving } from './common.tsx';
import type { DotState } from './common.tsx';

type KindFilter = 'all' | SessionKind;
type RowAction = 'open' | 'rename' | 'pin' | 'archive' | 'delete';

const PAGE = 60;

// Filters survive switching away from the view and back.
const kept = { ws: '', kind: 'all' as KindFilter, archived: false, text: '' };

export function HistoryView() {
  const t = useT();
  const sessions = useStore((s) => s.sessions);
  const workspaces = useStore((s) => s.workspaces);
  const now = useNow(60_000);
  const first = useFirstPaint();
  const scrollRef = useRef<HTMLDivElement>(null);
  const leave = useLeaving<Session>();

  const [wsFilter, setWsFilter] = useState(kept.ws);
  const [kind, setKind] = useState<KindFilter>(kept.kind);
  const [archived, setArchived] = useState(kept.archived);
  const [text, setText] = useState(kept.text);
  const [limit, setLimit] = useState(PAGE);
  Object.assign(kept, { ws: wsFilter, kind, archived, text });

  const wsById = useMemo(() => new Map(workspaces.map((w) => [w.id, w])), [workspaces]);
  const activeWs = wsFilter && wsById.has(wsFilter) ? wsFilter : '';
  const needle = text.trim().toLowerCase();
  const filtered = !!(activeWs || kind !== 'all' || archived || needle);
  const untitled = t('session.untitled');

  const ordered = useMemo(() => {
    const out: Session[] = [];
    const seen = new Set<ID>();
    for (const se of Object.values(sessions)) {
      if (se.archived && !archived) continue;
      // A project's filter takes in the conversations in its worktrees.
      if (activeWs && se.workspaceId !== activeWs && wsById.get(se.workspaceId)?.worktree?.parentId !== activeWs) continue;
      if (kind !== 'all' && se.kind !== kind) continue;
      if (needle && !(se.title || untitled).toLowerCase().includes(needle)) continue;
      out.push(leave.leaving[se.id] ?? se);
      seen.add(se.id);
    }
    // Rows on their way out stay in place (from their last snapshot) until they have collapsed.
    for (const ghost of Object.values(leave.leaving)) if (!seen.has(ghost.id)) out.push(ghost);
    // `pinned` is absent on sessions never pinned and false on unpinned ones: compare as booleans.
    out.sort((a, b) => (!!a.pinned === !!b.pinned ? b.updatedAt - a.updatedAt : a.pinned ? -1 : 1));
    return out;
  }, [sessions, archived, activeWs, kind, needle, untitled, leave.leaving, wsById]);

  const total = ordered.length - Object.keys(leave.leaving).length;
  const visible = ordered.slice(0, limit);
  const hasMore = ordered.length > limit;

  // Render in pages: the next one is added when the end of the list comes near.
  useEffect(() => setLimit(PAGE), [activeWs, kind, archived, needle]);
  useEffect(() => {
    const root = scrollRef.current;
    if (!root || !hasMore) return;
    const check = () => {
      if (root.scrollHeight - root.scrollTop - root.clientHeight < 1200) setLimit((l) => l + PAGE);
    };
    // Also right away: the page just added may still not fill the screen.
    check();
    root.addEventListener('scroll', check, { passive: true });
    return () => root.removeEventListener('scroll', check);
  }, [hasMore, limit]);

  const groups: { key: string; label: string; rows: Session[] }[] = [];
  for (const se of visible) {
    const g = se.pinned ? { key: 'pinned', label: t('history.pinned') } : dayGroup(se.updatedAt, now);
    const last = groups[groups.length - 1];
    if (last?.key === g.key) last.rows.push(se);
    else groups.push({ ...g, rows: [se] });
  }

  const onAction = useCallback(
    (action: RowAction, se: Session) => {
      switch (action) {
        case 'open':
          void actions.openSession(se.id);
          break;
        case 'rename':
          actions.prompt({
            title: t('history.renameTitle'),
            label: t('history.renameLabel'),
            value: se.title,
            confirmLabel: t('common.save'),
            onSubmit: async (title) => {
              const out = await run(() => api.updateSession(se.id, { title }));
              if (out) putSessionLocal(out);
            },
          });
          break;
        case 'pin':
          void run(() => api.updateSession(se.id, { pinned: !se.pinned })).then((out) => out && putSessionLocal(out));
          break;
        case 'archive': {
          const next = !se.archived;
          // Archiving hides the row unless archived sessions are shown: let it collapse first.
          const disappears = next && !archived;
          if (disappears) leave.begin(se);
          void run(() => api.updateSession(se.id, { archived: next })).then((out) => {
            if (out) putSessionLocal(out);
            if (disappears) (out ? leave.end : leave.cancel)(se.id);
          });
          break;
        }
        case 'delete':
          actions.confirm({
            title: t('session.delete'),
            message: t('session.deleteConfirm', { name: se.title || untitled }),
            confirmLabel: t('common.delete'),
            danger: true,
            onConfirm: () => {
              leave.begin(se);
              void attempt(() => api.deleteSession(se.id)).then((ok) => (ok ? leave.end(se.id) : leave.cancel(se.id)));
            },
          });
          break;
      }
    },
    [t, untitled, archived, leave.begin, leave.end, leave.cancel],
  );

  const clear = () => {
    setWsFilter('');
    setKind('all');
    setArchived(false);
    setText('');
  };

  const wsItems: MenuEntry[] = [
    { label: t('history.allWorkspaces'), icon: FolderOpen, checked: !activeWs, onClick: () => setWsFilter('') },
    ...(workspaces.length ? [{ type: 'sep' } as const] : []),
    ...workspaces.filter((w) => !w.worktree).map((w) => ({ key: w.id, label: <WorkspaceChip ws={w} />, checked: activeWs === w.id, onClick: () => setWsFilter(w.id) })),
  ];

  let rowIndex = 0;
  const empty = Object.keys(sessions).length === 0;

  return (
    <ViewShell
      title={t('history.title')}
      scrollRef={scrollRef}
      actions={
        <>
          {!empty ? <span className="vw-count tnum">{plural('history.count', total)}</span> : null}
          <Button size="sm" icon={FolderInput} title={t('history.importHint')} onClick={() => actions.modal({ type: 'import-sessions' })}>
            {t('history.import')}
          </Button>
        </>
      }
    >
      {empty ? (
        <EmptyState icon={History} title={t('history.emptyTitle')} text={t('history.emptyText')}>
          <Button icon={FolderInput} onClick={() => actions.modal({ type: 'import-sessions' })}>
            {t('history.import')}
          </Button>
        </EmptyState>
      ) : (
        <>
          <div className="vw-toolbar">
            <label className="vw-filter">
              <Search size={14} strokeWidth={1.9} />
              <input className="input" value={text} placeholder={t('history.filter')} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && text && (e.stopPropagation(), setText(''))} />
              {text ? <IconButton icon={X} size="sm" label={t('search.clear')} onClick={() => setText('')} className="vw-filter-clear" /> : null}
            </label>
            <div className="vw-chips">
              <Dropdown items={wsItems} placement="bottom-start" width={260}>
                {({ ref, open, toggle }) => (
                  <button ref={ref} type="button" className={cx('vw-chip', activeWs && 'on', open && 'open')} onClick={toggle} aria-expanded={open} aria-label={t('history.workspaceFilter')}>
                    {activeWs ? (
                      <WorkspaceChip ws={wsById.get(activeWs)} />
                    ) : (
                      <>
                        <FolderOpen size={13} strokeWidth={1.9} />
                        <span>{t('history.allWorkspaces')}</span>
                      </>
                    )}
                    <ChevronDown size={13} strokeWidth={2} className="vw-chip-caret" />
                  </button>
                )}
              </Dropdown>
              <Segmented<KindFilter>
                value={kind}
                onChange={setKind}
                options={[
                  { value: 'all', label: t('history.kindAll') },
                  { value: 'coding', label: t('kind.coding') },
                  { value: 'chat', label: t('kind.chat') },
                ]}
              />
              <button type="button" className={cx('vw-chip', archived && 'on')} aria-pressed={archived} onClick={() => setArchived((v) => !v)}>
                <Archive size={13} strokeWidth={1.9} />
                <span>{t('history.includeArchived')}</span>
              </button>
            </div>
          </div>

          {groups.length === 0 ? (
            <EmptyState icon={ListFilter} title={t('history.noMatchTitle')} text={t('history.noMatchText')}>
              {filtered ? (
                <Button size="sm" onClick={clear} className="vw-empty-btn">
                  {t('history.clearFilters')}
                </Button>
              ) : null}
            </EmptyState>
          ) : (
            groups.map((g) => (
              <section key={g.key} className="hv-group">
                <h2 className="vw-group-head">
                  {g.key === 'pinned' ? <Pin size={11} strokeWidth={2.2} /> : null}
                  {g.label}
                </h2>
                {g.rows.map((se) => {
                  const i = rowIndex++;
                  return <HistoryRow key={se.id} se={se} ws={wsById.get(se.workspaceId)} now={now} leaving={!!leave.leaving[se.id]} stagger={first && i < 40 ? Math.min(i, STAGGER_CAP) : -1} onAction={onAction} />;
                })}
              </section>
            ))
          )}
        </>
      )}
    </ViewShell>
  );
}

// ───────────────────────────── row ─────────────────────────────

interface RowInfo {
  state: DotState;
  added: number;
  removed: number;
  providerId: string;
  modelId: string;
}

function rowInfo(s: AppState, se: Session): RowInfo {
  let running = false;
  let waiting = false;
  let error = false;
  let added = 0;
  let removed = 0;
  for (const id of se.threadIds) {
    const th = s.threads[id];
    if (!th) continue;
    if (th.status === 'running') running = true;
    else if (th.status === 'waiting') waiting = true;
    else if (th.status === 'error') error = true;
    added += th.stats?.added ?? 0;
    removed += th.stats?.removed ?? 0;
  }
  const active = s.threads[se.activeThreadId ?? se.threadIds[0]] ?? s.threads[se.threadIds[0]];
  // A thread waiting for approval needs the user, so it wins over one that is merely running.
  const state: DotState = waiting ? 'waiting' : running ? 'running' : error ? 'error' : 'idle';
  return { state, added, removed, providerId: active?.model?.providerId ?? '', modelId: active?.model?.modelId ?? '' };
}

const HistoryRow = memo(function HistoryRow(props: { se: Session; ws: Workspace | undefined; now: number; leaving: boolean; stagger: number; onAction: (a: RowAction, se: Session) => void }) {
  const t = useT();
  const { se, onAction } = props;
  const info = useStore(useShallow((s: AppState) => rowInfo(s, se)));
  const tabs = se.threadIds.length;
  const menu: MenuEntry[] = [
    { label: t('common.open'), icon: ArrowUpRight, onClick: () => onAction('open', se) },
    { label: t('session.rename'), icon: Pencil, onClick: () => onAction('rename', se) },
    { label: se.pinned ? t('session.unpin') : t('session.pin'), icon: se.pinned ? PinOff : Pin, onClick: () => onAction('pin', se) },
    { label: se.archived ? t('session.unarchive') : t('session.archive'), icon: se.archived ? ArchiveRestore : Archive, onClick: () => onAction('archive', se) },
    { type: 'sep' },
    { label: t('session.delete'), icon: Trash2, danger: true, onClick: () => onAction('delete', se) },
  ];
  return (
    <div className={cx('vw-collapse', props.leaving && 'leaving')} aria-hidden={props.leaving || undefined}>
      <div className={cx('hv-row vw-stagger', se.archived && 'archived')} style={props.stagger >= 0 ? ({ '--i': props.stagger } as React.CSSProperties) : undefined}>
        <button type="button" className="hv-row-main" onClick={() => onAction('open', se)}>
          <StatusDot state={info.state} />
          <span className="hv-row-text">
            <span className="hv-row-title">
              <span className="ellipsis">{se.title || t('session.untitled')}</span>
              {se.scheduleId ? (
                <span className="hv-sched" title={t('history.fromSchedule')}>
                  <CalendarClock size={12} strokeWidth={1.9} />
                </span>
              ) : null}
              {se.archived ? <span className="badge hv-badge">{t('history.archivedBadge')}</span> : null}
              {se.origin ? (
                <span className="badge hv-badge" title={t('history.importedFrom', { source: se.origin.label ?? se.origin.source })}>
                  {se.origin.label ?? se.origin.source}
                </span>
              ) : null}
            </span>
            <span className="hv-row-meta">
              <WorkspaceChip ws={props.ws} />
              <KindLabel kind={se.kind} />
              {tabs > 1 ? <span className="hv-tabs">{t('tab.count', { n: tabs })}</span> : null}
              {info.modelId ? <ModelTag model={{ providerId: info.providerId, modelId: info.modelId }} /> : null}
            </span>
          </span>
          <span className="hv-row-end tnum">
            <span className="hv-time" title={absolute(se.updatedAt)}>
              {relTime(se.updatedAt, props.now)}
            </span>
            {info.added || info.removed ? (
              <span className="hv-diff" title={t('history.lines', { added: info.added, removed: info.removed })}>
                <span className="plus">+{compact(info.added)}</span>
                <span className="minus">−{compact(info.removed)}</span>
              </span>
            ) : null}
          </span>
        </button>
        <Dropdown items={menu} placement="bottom-end" width={210}>
          {({ ref, open, toggle }) => <IconButton btnRef={ref} icon={Ellipsis} label={t('session.menu')} active={open} className="hv-menu-btn" onClick={toggle} />}
        </Dropdown>
      </div>
    </div>
  );
});
