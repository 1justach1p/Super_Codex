import { ChevronDown, ClipboardCopy, Copy, Download, Ellipsis, FileDiff, GitBranch, GitCommitHorizontal, GitFork, History, ListCollapse, MessageSquare, Minimize2, PanelLeft, PanelRight, Pencil, Plus, Server, Upload, X } from 'lucide-react';
import { memo, useEffect, useRef, useState } from 'react';
import type { GitStatus, Session, Thread, Workspace } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { copyMarkdown, downloadMarkdown } from '../commands.ts';
import { useT } from '../i18n/index.ts';
import { actions, openThreadIds, run, toast, usableModel, useStore } from '../store.ts';
import { Dropdown, IconButton, MenuList, ModelGlyph, Popover } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { cx, familyOf } from '../util.ts';
import { sessionMenu } from './Sidebar.tsx';
import { WorktreeChip, worktreeMenu } from './Worktree.tsx';

/** macOS-style window buttons, drawn by the page inside the frameless desktop window. */
export function TrafficLights() {
  const t = useT();
  const controls = useStore((s) => s.settings?.desktop?.controls ?? 'mac');
  const [max, setMax] = useState(false);
  const d = window.scDesktop;
  useEffect(() => {
    if (!d) return;
    void d.isMaximized().then(setMax);
    return d.onMaximizeChange(setMax);
  }, [d]);
  if (!d || controls !== 'mac') return null;
  return (
    <div className="traffic no-drag" data-max={max}>
      <button type="button" className="tl close" aria-label={t('window.close')} onClick={() => d.close()}>
        <svg viewBox="0 0 12 12">
          <path d="M3.5 3.5l5 5M8.5 3.5l-5 5" />
        </svg>
      </button>
      <button type="button" className="tl min" aria-label={t('window.minimize')} onClick={() => d.minimize()}>
        <svg viewBox="0 0 12 12">
          <path d="M2.8 6h6.4" />
        </svg>
      </button>
      <button type="button" className="tl max" aria-label={t(max ? 'window.restore' : 'window.maximize')} onClick={() => d.toggleMaximize()}>
        <svg viewBox="0 0 12 12">
          <path d="M3.4 8.6V4.6l4 4zM8.6 3.4v4l-4-4z" className="fill" />
        </svg>
      </button>
    </div>
  );
}

/** Tabs closed in this session, most recent first: their conversations are kept and can come back. */
function closedTabs(session: Session): Thread[] {
  const threads = useStore.getState().threads;
  return session.threadIds
    .map((id) => threads[id])
    .filter((th): th is Thread => !!th?.closed)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 8);
}

function threadMenu(thread: Thread, session: Session, t: ReturnType<typeof useT>): MenuEntry[] {
  const others = openThreadIds(useStore.getState(), session).filter((id) => id !== thread.id);
  const closed = closedTabs(session);
  return [
    { label: t('tab.rename'), icon: Pencil, onClick: () => actions.prompt({ title: t('tab.rename'), value: thread.title, onSubmit: (title) => actions.patchThread(thread.id, { title }) }) },
    {
      label: t('tab.fork'),
      icon: GitFork,
      onClick: async () => {
        const th = await run(() => api.fork(thread.id));
        if (th) {
          useStore.setState((s) => ({ threads: { ...s.threads, [th.id]: th } }));
          await actions.openSession(th.sessionId, th.id);
        }
      },
    },
    { label: t('tab.compact'), icon: Minimize2, disabled: thread.status !== 'idle' && thread.status !== 'error', onClick: () => void run(() => api.compact(thread.id)) },
    { type: 'sep' },
    // Codex's /export: the conversation as Markdown, to keep or to paste elsewhere.
    { label: t('tab.exportMarkdown'), icon: Download, onClick: () => downloadMarkdown(thread.id) },
    { label: t('tab.copyMarkdown'), icon: ClipboardCopy, onClick: () => void copyMarkdown(thread.id) },
    { type: 'sep' },
    { label: t('tab.expandTools'), icon: ListCollapse, checked: useStore.getState().expandTools, onClick: () => actions.setExpandTools(!useStore.getState().expandTools) },
    { type: 'sep' },
    // Closing keeps the conversation, so it needs no confirmation.
    { label: t('tab.closeOthers'), icon: X, disabled: others.length === 0, onClick: () => void Promise.all(others.map((id) => actions.closeTab(id))) },
    { label: t('tab.close'), icon: X, onClick: () => void actions.closeTab(thread.id) },
    ...(closed.length
      ? ([
          { type: 'sep' },
          { type: 'label', label: t('tab.recentlyClosed') },
          ...closed.map((th) => ({ label: th.title || t('tab.untitled'), icon: History, onClick: () => void actions.openSession(session.id, th.id) })),
        ] as MenuEntry[])
      : []),
  ];
}

function CommitButton({ workspace, git }: { workspace: Workspace; git?: GitStatus }) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const isRepo = git?.isRepo ?? true;
  const commit = () => actions.modal({ type: 'commit', workspaceId: workspace.id });
  const items: MenuEntry[] = isRepo
    ? [
        { label: t('git.commit'), icon: GitCommitHorizontal, onClick: commit },
        { label: t('git.commitPush'), icon: Upload, onClick: commit },
        { type: 'sep' },
        { label: t('git.viewChanges'), icon: FileDiff, onClick: () => actions.togglePanel(true, 'changes') },
        ...(git?.branch ? [{ type: 'label', label: `${t('git.branch')}: ${git.branch}` } as MenuEntry] : []),
      ]
    : [
        {
          label: t('git.init'),
          icon: GitBranch,
          onClick: async () => {
            await run(() => api.gitInit(workspace.id));
            await actions.refreshGit(workspace.id);
          },
        },
      ];
  return (
    <div ref={ref} className={cx('commit-btn no-drag', open && 'open')}>
      <button type="button" className="commit-main" onClick={isRepo ? commit : () => setOpen(true)} title={isRepo ? (git?.branch ?? t('git.commit')) : t('git.noRepo')}>
        <GitCommitHorizontal size={14} strokeWidth={1.8} />
        <span>{t('git.commit')}</span>
      </button>
      <button type="button" className="commit-caret" aria-label={t('common.more')} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <ChevronDown size={12} strokeWidth={2} />
      </button>
      <Popover open={open} onClose={() => setOpen(false)} anchor={ref} placement="bottom-end" width={220}>
        <MenuList items={items} onClose={() => setOpen(false)} />
      </Popover>
    </div>
  );
}

export function TitleBar({ session, workspace, git }: { session: Session; workspace: Workspace; git?: GitStatus }) {
  const t = useT();
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const panelOpen = useStore((s) => s.panelOpen);
  return (
    <header className="titlebar drag">
      {!sidebarOpen ? (
        <>
          <TrafficLights />
          <IconButton icon={PanelLeft} iconSize={14} label={t('nav.toggleSidebar')} className="no-drag" onClick={() => actions.toggleSidebar(true)} />
        </>
      ) : null}
      <div className="titlebar-title ellipsis">{session.title || t('session.untitled')}</div>
      <div className="titlebar-ws ellipsis">{workspace.name}</div>
      <WorktreeChip session={session} workspace={workspace} />
      <Dropdown items={sessionMenu(session, t)} placement="bottom-start" width={200}>
        {({ ref, toggle, open }) => <IconButton btnRef={ref} icon={Ellipsis} iconSize={14} label={t('session.menu')} active={open} className="no-drag" onClick={toggle} />}
      </Dropdown>
      <span className="grow" />
      {session.kind !== 'chat' ? <CommitButton workspace={workspace} git={git} /> : null}
      {!panelOpen && session.kind !== 'chat' ? <IconButton icon={PanelRight} iconSize={14} label={t('nav.togglePanel')} className="no-drag" onClick={() => actions.togglePanel(true)} /> : null}
    </header>
  );
}

const Tab = memo(function Tab({ thread, active, session }: { thread: Thread; active: boolean; session: Session }) {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const preferred = useStore((s) => s.settings?.defaultModel);
  const choice = usableModel(providers, thread.model, preferred);
  const ref = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState(false);
  const busy = thread.status === 'running' || thread.status === 'waiting';
  useEffect(() => {
    if (active) ref.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active]);
  return (
    <div
      ref={ref}
      role="tab"
      aria-selected={active}
      tabIndex={0}
      className={cx('tab', active && 'active', thread.status)}
      title={thread.title || t('tab.untitled')}
      // The tab's menu renders in a portal but its events still bubble here: only the tab's own count.
      onClick={(e) => e.currentTarget.contains(e.target as Node) && void actions.openSession(session.id, thread.id)}
      onKeyDown={(e) => e.target === e.currentTarget && e.key === 'Enter' && void actions.openSession(session.id, thread.id)}
      onAuxClick={(e) => e.currentTarget.contains(e.target as Node) && e.button === 1 && void actions.closeTab(thread.id)}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenu(true);
      }}
    >
      <span className={cx('tab-glyph', busy && 'busy', thread.status === 'waiting' && 'waiting', thread.status === 'error' && 'error')}>
        <ModelGlyph family={familyOf(choice?.model, choice?.provider)} size={12} mono />
      </span>
      <span className="tab-title ellipsis">{thread.title || t('tab.untitled')}</span>
      <button
        type="button"
        className="tab-close"
        aria-label={t('tab.close')}
        onClick={(e) => {
          e.stopPropagation();
          void actions.closeTab(thread.id);
        }}
      >
        <X size={11} strokeWidth={2.2} />
      </button>
      <Popover open={menu} onClose={() => setMenu(false)} anchor={ref} placement="bottom-start" width={220}>
        <MenuList items={threadMenu(thread, session, t)} onClose={() => setMenu(false)} />
      </Popover>
    </div>
  );
});

export function TabStrip({ session, active }: { session: Session; active: Thread }) {
  const t = useT();
  const threads = useStore((s) => s.threads);
  useStore((s) => s.expandTools); // keeps the menu's check mark current
  const scroller = useRef<HTMLDivElement>(null);
  return (
    <div className="tabstrip">
      <div
        className="tabs"
        role="tablist"
        ref={scroller}
        onWheel={(e) => {
          // A vertical wheel scrolls the strip sideways, as tab bars usually do.
          if (scroller.current && Math.abs(e.deltaY) > Math.abs(e.deltaX)) scroller.current.scrollLeft += e.deltaY;
        }}
      >
        {openThreadIds({ threads }, session).map((id) => (
          <Tab key={id} thread={threads[id]} session={session} active={id === active.id} />
        ))}
      </div>
      <IconButton icon={Plus} iconSize={14} label={t('tab.new')} onClick={() => void actions.newThread()} />
      <Dropdown items={threadMenu(active, session, t)} placement="bottom-end" width={220}>
        {({ ref, toggle, open }) => <IconButton btnRef={ref} icon={Ellipsis} iconSize={14} label={t('tab.menu')} active={open} onClick={toggle} />}
      </Dropdown>
    </div>
  );
}

/** Phone header: menu, title with workspace · kind, tab switcher, session menu, panel toggle. */
export function MobileHeader({ session, workspace, active }: { session: Session; workspace: Workspace; active: Thread }) {
  const t = useT();
  const threads = useStore((s) => s.threads);
  useStore((s) => s.expandTools); // keeps the menu's check mark current
  const tabsRef = useRef<HTMLButtonElement>(null);
  const [tabs, setTabs] = useState(false);
  const open = openThreadIds({ threads }, session);
  const count = open.length;
  const local = useStore((s) => s.local);
  const git = useStore((s) => s.git[workspace.id]);
  // Local / Worktree, as the desktop header's chip offers it.
  const where: MenuEntry[] = session.kind !== 'chat' && (workspace.worktree || git?.isRepo) ? [{ type: 'sep' }, ...worktreeMenu(session, workspace, t, { isRepo: true, local })] : [];
  return (
    <header className="mobile-head">
      <button type="button" className="icon-btn lg" title={t('nav.toggleSidebar')} aria-label={t('nav.toggleSidebar')} onClick={() => actions.toggleSidebar(true)}>
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" aria-hidden="true">
          <path d="M3.5 6h17M3.5 12h17M3.5 18h8" />
        </svg>
      </button>
      <div className="mobile-head-titles">
        <div className="mobile-head-title ellipsis">{session.title || t('session.untitled')}</div>
        <div className="mobile-head-sub ellipsis">
          <span>{workspace.name}</span>
          <span className="sep">·</span>
          {workspace.worktree ? (
            <>
              <GitBranch size={14} strokeWidth={1.7} />
              <span>{t('wt.worktree').toLowerCase()}</span>
            </>
          ) : (
            <>
              {session.kind === 'chat' ? <MessageSquare size={14} strokeWidth={1.7} /> : <Server size={15} strokeWidth={1.7} />}
              <span>{t(`kind.${session.kind}`).toLowerCase()}</span>
            </>
          )}
        </div>
      </div>
      <button ref={tabsRef} type="button" className={cx('tab-count', active.status === 'running' && 'busy')} aria-label={t('tab.count', { n: count })} onClick={() => setTabs((o) => !o)}>
        {count}
      </button>
      <Dropdown items={[...threadMenu(active, session, t), { type: 'sep' }, ...sessionMenu(session, t), ...(session.kind !== 'chat' ? ([{ type: 'sep' }, { label: t('git.commit'), icon: GitCommitHorizontal, onClick: () => actions.modal({ type: 'commit', workspaceId: workspace.id }) }] as MenuEntry[]) : []), ...where]} placement="bottom-end">
        {({ ref, toggle }) => <IconButton btnRef={ref} icon={Ellipsis} size="lg" label={t('common.more')} onClick={toggle} />}
      </Dropdown>
      {session.kind !== 'chat' ? <IconButton icon={PanelRight} size="lg" label={t('nav.togglePanel')} onClick={() => actions.togglePanel(true)} /> : null}
      <Popover open={tabs} onClose={() => setTabs(false)} anchor={tabsRef} placement="bottom-end">
        <div className="popover-scroll">
          <div className="menu-label">{t('tab.all')}</div>
          {open.map((id) => {
            const th = threads[id];
            return (
              <button
                key={id}
                type="button"
                className={cx('menu-item', id === active.id && 'focus')}
                onClick={() => {
                  setTabs(false);
                  void actions.openSession(session.id, id);
                }}
              >
                <span className={cx('dot', th.status === 'running' ? 'running' : th.status === 'waiting' ? 'waiting' : th.status === 'error' ? 'error' : 'idle')} />
                <span className="grow ellipsis">{th.title || t('tab.untitled')}</span>
              </button>
            );
          })}
          <div className="menu-sep" />
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              setTabs(false);
              void actions.newThread();
            }}
          >
            <Plus size={15} strokeWidth={1.75} />
            <span>{t('tab.new')}</span>
          </button>
        </div>
      </Popover>
    </header>
  );
}

export { Copy, toast };
