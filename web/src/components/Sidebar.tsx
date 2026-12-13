import { Archive, CalendarClock, ChevronDown, ChevronLeft, ChevronRight, CircleGauge, CircleHelp, Copy, Ellipsis, FolderInput, FolderOpen, FolderPlus, GitBranch, GitBranchPlus, Globe, History, MessageSquare, PanelLeft, Pencil, Pin, Plus, Rows2, Search, Server, Settings, Settings2, SquarePen, Trash2 } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { memo, useMemo, useRef, useState } from 'react';
import type { ID, Session, Thread, Workspace } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { CentredText } from '../centred.tsx';
import '../i18n/settings.ts';
import { LOCALES, useT } from '../i18n/index.ts';
import { actions, activeWorkspaceId, projectOf, run, toast, topWorkspaces, useStore } from '../store.ts';
import type { View } from '../store.ts';
import { Collapse, Dropdown, IconButton, MenuList, ModelGlyph, Popover, useNow } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { compact, copyText, cx, initial, load, relTime, save } from '../util.ts';
import { worktreeName } from './Worktree.tsx';

type SessionState = 'running' | 'waiting' | 'error' | 'idle';

function sessionState(se: Session, threads: Record<ID, Thread>): SessionState {
  let state: SessionState = 'idle';
  for (const id of se.threadIds) {
    const st = threads[id]?.status;
    if (st === 'waiting') return 'waiting';
    if (st === 'running') state = 'running';
    else if (st === 'error' && state === 'idle') state = 'error';
  }
  return state;
}

export function sessionMenu(se: Session, t: ReturnType<typeof useT>): MenuEntry[] {
  return [
    {
      label: t('session.rename'),
      icon: Pencil,
      onClick: () => actions.prompt({ title: t('session.rename'), value: se.title, onSubmit: async (title) => void (await run(() => api.updateSession(se.id, { title }))) }),
    },
    { label: se.pinned ? t('session.unpin') : t('session.pin'), icon: Pin, onClick: () => void run(() => api.updateSession(se.id, { pinned: !se.pinned })) },
    { label: se.archived ? t('session.unarchive') : t('session.archive'), icon: Archive, onClick: () => void run(() => api.updateSession(se.id, { archived: !se.archived })) },
    { type: 'sep' },
    {
      label: t('session.delete'),
      icon: Trash2,
      danger: true,
      onClick: () =>
        actions.confirm({
          title: t('session.delete'),
          // Its worktree goes too (a branch made there stays in the repository).
          message: t('session.deleteConfirm', { name: se.title || t('session.untitled') }) + (se.worktreeId ? `\n\n${t('wt.deleteToo')}` : ''),
          confirmLabel: t('common.delete'),
          danger: true,
          onConfirm: async () => void (await run(() => api.deleteSession(se.id))),
        }),
    },
  ];
}

const SessionRow = memo(function SessionRow({ se, active, state, now, wt }: { se: Session; active: boolean; state: SessionState; now: number; wt?: Workspace }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  return (
    <div
      ref={ref}
      className={cx('side-session', active && 'active', menu && 'menu-open', se.archived && 'archived')}
      role="button"
      tabIndex={0}
      // The row's menu renders in a portal but its events still bubble here: only the row's own count.
      onClick={(e) => e.currentTarget.contains(e.target as Node) && void actions.openSession(se.id)}
      onKeyDown={(e) => e.target === e.currentTarget && e.key === 'Enter' && void actions.openSession(se.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(true);
      }}
    >
      <div className="side-session-line">
        <span className={cx('dot', state)} />
        <span className="side-session-title ellipsis">{se.title || t('session.untitled')}</span>
        {se.pinned ? <Pin className="side-pin" size={11} strokeWidth={2} /> : null}
        <span className="side-session-time tnum">{relTime(se.updatedAt, now)}</span>
        <button
          type="button"
          className="side-session-more"
          aria-label={t('session.menu')}
          onClick={(e) => {
            e.stopPropagation();
            setMenu((m) => !m);
          }}
        >
          <Ellipsis size={14} strokeWidth={2} />
        </button>
      </div>
      <div className="side-session-kind">
        {wt?.worktree ? (
          // A conversation in a worktree of the project: which one (its branch, or where it started).
          <>
            <GitBranch size={12} strokeWidth={1.7} />
            <span className={cx('ellipsis', !!wt.worktree.removedAt && 'side-wt-gone')} title={wt.path}>
              {t('wt.worktree')} · {wt.worktree.removedAt ? t('wt.gone') : worktreeName(wt, t)}
            </span>
          </>
        ) : (
          <>
            {se.kind === 'chat' ? <MessageSquare size={12} strokeWidth={1.7} /> : <Rows2 size={12} strokeWidth={1.7} />}
            <span>{t(`kind.${se.kind}`)}</span>
          </>
        )}
      </div>
      <Popover open={menu} onClose={() => setMenu(false)} anchor={ref} placement="bottom-end" width={200}>
        <MenuList items={sessionMenu(se, t)} onClose={() => setMenu(false)} />
      </Popover>
    </div>
  );
});

function WorkspaceGroup({ ws, sessions, activeId, threads, now, byId }: { ws: Workspace; sessions: Session[]; activeId: ID | null; threads: Record<ID, Thread>; now: number; byId: Map<ID, Workspace> }) {
  const t = useT();
  const open = !ws.collapsed;
  const menu: MenuEntry[] = [
    { label: t('ws.newSession'), icon: Plus, onClick: () => void actions.newSession(ws.id) },
    { label: t('wt.newChat'), icon: GitBranchPlus, onClick: () => void actions.newSession(ws.id, 'coding', { base: '' }) },
    { label: t('ws.newChat'), icon: MessageSquare, onClick: () => void actions.newSession(ws.id, 'chat') },
    { type: 'sep' },
    { label: t('ws.rename'), icon: Pencil, onClick: () => actions.prompt({ title: t('ws.rename'), value: ws.name, onSubmit: async (name) => void (await run(() => api.updateWorkspace(ws.id, { name }))) }) },
    {
      label: t('ws.copyPath'),
      icon: Copy,
      onClick: () => void copyText(ws.path).then((ok) => ok && toast(t('common.copied'), 'success', 1500)),
    },
    { type: 'sep' },
    {
      label: t('ws.remove'),
      icon: Trash2,
      danger: true,
      onClick: () => actions.confirm({ title: t('ws.remove'), message: t('ws.removeConfirm', { name: ws.name }), confirmLabel: t('common.remove'), danger: true, onConfirm: async () => void (await run(() => api.deleteWorkspace(ws.id))) }),
    },
  ];
  return (
    <div className="side-ws">
      <div className="side-ws-head" title={ws.path}>
        <button type="button" className="side-ws-toggle" aria-expanded={open} onClick={() => void run(() => api.updateWorkspace(ws.id, { collapsed: open }))}>
          <span className="ws-avatar" style={{ background: ws.color }}>
            <CentredText text={initial(ws.name)} size={14} fontSize={8} />
          </span>
          <span className="side-ws-name ellipsis">{ws.name}</span>
          <ChevronRight className={cx('side-ws-chevron', open && 'open')} size={12} strokeWidth={2.2} />
        </button>
        <IconButton icon={Plus} size="sm" label={t('ws.newSession')} className="side-ws-action" onClick={() => void actions.newSession(ws.id)} />
        <Dropdown items={menu} placement="bottom-end" width={230}>
          {({ ref, toggle, open: o }) => <IconButton btnRef={ref} icon={Ellipsis} size="sm" label={t('common.more')} className={cx('side-ws-action', o && 'show')} onClick={toggle} />}
        </Dropdown>
      </div>
      <Collapse open={open}>
        <div className="side-ws-list">
          {sessions.length === 0 ? (
            <button type="button" className="side-empty" onClick={() => void actions.newSession(ws.id)}>
              <Plus size={12} strokeWidth={2} />
              {t('ws.newSession')}
            </button>
          ) : (
            sessions.map((se) => <SessionRow key={se.id} se={se} active={se.id === activeId} state={sessionState(se, threads)} now={now} wt={byId.get(se.workspaceId)} />)
          )}
        </div>
      </Collapse>
    </div>
  );
}

function NavItem({ icon: I, label, active, onClick }: { icon: LucideIcon; label: string; active?: boolean; onClick: () => void }) {
  return (
    <button type="button" className={cx('side-nav', active && 'active')} onClick={onClick}>
      <I size={17} strokeWidth={1.75} />
      <span className="ellipsis">{label}</span>
    </button>
  );
}

function UsageMeter() {
  const t = useT();
  const usage = useStore((s) => s.usage);
  if (!usage) return null;
  const p = usage.weekPercent;
  const tip = [t('nav.usageHint'), usage.windows?.map((w) => `${w.window}: ${Math.round(w.usedPercent)}%`).join('  ·  '), usage.resetsAt ? t('nav.usageResets', { when: new Date(usage.resetsAt).toLocaleString() }) : ''].filter(Boolean).join('\n');
  // Official subscriptions show their vendor mark; a budget or plain token count shows a gauge.
  const glyph = usage.source === 'codex' ? <ModelGlyph family="gpt" size={13} mono /> : usage.source === 'claude' ? <ModelGlyph family="claude" size={13} mono /> : <CircleGauge size={13} strokeWidth={1.7} />;
  return (
    <button type="button" className="side-usage" title={tip} onClick={() => actions.modal({ type: 'settings', tab: 'usage' })}>
      {glyph}
      <span className="side-usage-bar">
        <span className={cx('side-usage-fill', p !== null && p >= 90 && 'hot')} style={{ width: `${p ?? 0}%` }} />
      </span>
      {p !== null ? (
        <span className="side-usage-text tnum">
          {p}%<span className="side-usage-unit"> {t('nav.usageUnit')}</span>
        </span>
      ) : (
        <span className="side-usage-text tnum side-usage-unit">{t('nav.usageTokens', { n: compact(usage.weekTokens) })}</span>
      )}
    </button>
  );
}

/** The app menu also puts language selection one click away from the shell. */
function AppMenu() {
  const t = useT();
  const locale = useStore((s) => s.locale);
  const [languages, setLanguages] = useState(false);
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLButtonElement>(null);
  const close = () => { setOpen(false); setLanguages(false); };
  const items: MenuEntry[] = [
    { icon: Settings, label: t('nav.settings'), hint: /Mac/.test(navigator.userAgent) ? '⌘,' : 'Ctrl+,', onClick: () => actions.modal({ type: 'settings' }) },
    { icon: CircleGauge, label: t('nav.usage'), onClick: () => actions.modal({ type: 'settings', tab: 'usage' }) },
    { icon: Globe, label: t('settings.language'), hint: <ChevronRight size={15} />, onClick: () => { setOpen(true); setLanguages(true); } },
    { icon: CircleHelp, label: t('nav.help'), onClick: () => actions.modal({ type: 'help' }) },
    { type: 'sep' },
    { icon: Server, label: t('nav.remote'), onClick: () => actions.modal({ type: 'settings', tab: 'remote' }) },
    { icon: FolderInput, label: t('imp.entry'), onClick: () => actions.modal({ type: 'import-sessions' }) },
  ];
  const choices: MenuEntry[] = [
    { icon: ChevronLeft, label: t('settings.language'), onClick: () => setOpen(true) },
    { type: 'sep' },
    ...LOCALES.map(({ id, label }) => ({ label, checked: id === locale, onClick: () => actions.setLocale(id) })),
  ];
  return (
    <>
      <button type="button" ref={ref} className={cx('app-menu-trigger', open && 'open')} aria-haspopup="menu" aria-expanded={open} onClick={() => open ? close() : setOpen(true)}>
        <img src="/icon.svg" alt="" width={24} height={24} />Super Codex<ChevronDown size={14} />
      </button>
      <Popover open={open} onClose={close} anchor={ref} width={264} className="app-menu">
        <MenuList items={languages ? choices : items} onClose={close} />
      </Popover>
    </>
  );
}

export function Sidebar() {
  const t = useT();
  const all = useStore((s) => s.workspaces);
  const workspaces = useMemo(() => topWorkspaces(all), [all]);
  const byId = useMemo(() => new Map(all.map((w) => [w.id, w])), [all]);
  const sessions = useStore((s) => s.sessions);
  const threads = useStore((s) => s.threads);
  const activeId = useStore((s) => s.activeSessionId);
  const activeWorkspace = useStore(activeWorkspaceId) ?? workspaces[0]?.id;
  const view = useStore((s) => s.view);
  const isMobile = useStore((s) => s.isMobile);
  const now = useNow(30_000);
  const [sort, setSort] = useState<'recent' | 'created'>(() => load('sc.side.sort', 'recent'));
  const [archived, setArchived] = useState<boolean>(() => load('sc.side.archived', false));

  const byWs = useMemo(() => {
    const map = new Map<ID, Session[]>();
    for (const se of Object.values(sessions)) {
      if (se.archived && !archived) continue;
      // Conversations in a worktree show under the project it was made from.
      const key = projectOf(all, se.workspaceId)?.id ?? se.workspaceId;
      const list = map.get(key) ?? [];
      list.push(se);
      map.set(key, list);
    }
    for (const list of map.values()) {
      list.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (sort === 'recent' ? b.updatedAt - a.updatedAt : a.createdAt - b.createdAt));
    }
    return map;
  }, [sessions, sort, archived, all]);

  const go = (v: View) => () => actions.setView(v);
  const sortMenu: MenuEntry[] = [
    { label: t('nav.sortRecent'), checked: sort === 'recent', onClick: () => (setSort('recent'), save('sc.side.sort', 'recent')) },
    { label: t('nav.sortCreated'), checked: sort === 'created', onClick: () => (setSort('created'), save('sc.side.sort', 'created')) },
    { type: 'sep' },
    { label: t('nav.showArchived'), checked: archived, onClick: () => (setArchived(!archived), save('sc.side.archived', !archived)) },
    { type: 'sep' },
    // Bring in conversations from Codex, Claude Code and other harnesses.
    { label: t('imp.entry'), icon: FolderInput, onClick: () => actions.modal({ type: 'import-sessions' }) },
  ];

  return (
    <aside className="sidebar" aria-label={t('nav.sidebar')}>
      <div className="side-top">
        <AppMenu />
        <span className="grow" />
        {!isMobile ? <IconButton icon={PanelLeft} iconSize={17} label={t('nav.toggleSidebar')} onClick={() => actions.toggleSidebar(false)} /> : null}
      </div>

      <nav className="side-navs">
        {activeWorkspace ? <NavItem icon={SquarePen} label={t('ws.newSession')} onClick={() => void actions.newSession(activeWorkspace)} /> : null}
        <NavItem icon={FolderPlus} label={t('nav.openFolder')} onClick={() => void actions.pickWorkspace()} />
        <NavItem icon={History} label={t('nav.history')} active={view === 'history'} onClick={go('history')} />
        <NavItem icon={Search} label={t('nav.search')} active={view === 'search'} onClick={go('search')} />
        <NavItem icon={CalendarClock} label={t('nav.plans')} active={view === 'plans'} onClick={go('plans')} />
      </nav>

      <div className="side-section">
        <span>{t('nav.workspaces')}</span>
        <Dropdown items={sortMenu} placement="bottom-end" width={210}>
          {({ ref, toggle, open }) => <IconButton btnRef={ref} icon={Settings2} size="sm" iconSize={13} label={t('nav.sort')} active={open} onClick={toggle} />}
        </Dropdown>
      </div>

      <div className="side-scroll">
        {workspaces.length === 0 ? (
          <button type="button" className="side-empty big" onClick={() => void actions.pickWorkspace()}>
            <FolderPlus size={18} strokeWidth={1.5} />
            <span>{t('nav.noWorkspaces')}</span>
          </button>
        ) : (
          workspaces.map((ws) => <WorkspaceGroup key={ws.id} ws={ws} sessions={byWs.get(ws.id) ?? []} activeId={view === 'chat' ? activeId : null} threads={threads} now={now} byId={byId} />)
        )}
      </div>

      <div className="side-bottom">
        <UsageMeter />
        <div className="side-tools">
          <IconButton icon={FolderPlus} iconSize={16} label={t('nav.openFolder')} onClick={() => void actions.pickWorkspace()} />
          <IconButton icon={CircleGauge} iconSize={16} label={t('nav.usage')} onClick={() => actions.modal({ type: 'settings', tab: 'usage' })} />
          <IconButton icon={Server} iconSize={16} label={t('nav.remote')} onClick={() => actions.modal({ type: 'settings', tab: 'remote' })} />
          <span className="grow" />
          <IconButton icon={CircleHelp} iconSize={16} label={t('nav.help')} onClick={() => actions.modal({ type: 'help' })} />
          <IconButton icon={Settings} iconSize={16} label={t('nav.settings')} onClick={() => actions.modal({ type: 'settings' })} />
        </div>
      </div>
    </aside>
  );
}
