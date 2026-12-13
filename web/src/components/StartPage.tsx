import { BookOpen, Bug, ChevronDown, FileCode2, GitBranch, Laptop, PanelLeft, PanelRight, TestTubeDiagonal } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { Item, Workspace } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { useT } from '../i18n/index.ts';
import { actions, run, topWorkspaces, useStore } from '../store.ts';
import { Dropdown, IconButton } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { cx } from '../util.ts';
import { Composer } from './Composer.tsx';
import { WorktreeToggle } from './Worktree.tsx';

const NO_ITEMS: Item[] = [];

/**
 * What shows when no conversation is open — after the last tab is closed, or for a new session —
 * as in Codex: the question, the workspace it is about (a menu to pick another), and the message
 * box. Nothing exists on the server until the first message is sent from here.
 */
export function StartPage({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const draft = useStore((s) => s.startDraft);
  const kind = useStore((s) => s.startKind);
  const isMobile = useStore((s) => s.isMobile);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const panelOpen = useStore((s) => s.panelOpen);
  const all = useStore((s) => s.workspaces);
  const workspaces = useMemo(() => topWorkspaces(all), [all]);
  const git = useStore((s) => s.git[workspace.id]);
  const worktree = useStore((s) => s.startWorktree);
  const busy = useStore((s) => s.startBusy);
  // The branches a worktree can start from (Codex picks the base branch under the composer).
  const [branches, setBranches] = useState<{ current: string; branches: string[]; hasCommits: boolean } | null>(null);
  useEffect(() => {
    setBranches(null);
    if (kind === 'chat' || !git?.isRepo) return;
    let live = true;
    api
      .gitBranches(workspace.id)
      .then((b) => live && setBranches(b))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [workspace.id, kind, git?.isRepo, git?.branch]);
  // A folder that is not under Git (or a repository without a commit) has no worktree to offer.
  useEffect(() => {
    if (worktree && ((git && !git.isRepo) || branches?.hasCommits === false)) actions.setStartWorktree(null);
  }, [worktree, git, branches]);
  if (!draft || draft.workspaceId !== workspace.id) return null;

  const starters = [
    { icon: BookOpen, text: t('chat.suggest1') },
    { icon: Bug, text: t('chat.suggest2') },
    { icon: TestTubeDiagonal, text: t('chat.suggest3') },
    { icon: FileCode2, text: t('chat.suggest4') },
  ];
  const picker = (
    <Dropdown
      items={workspaces.map((w) => ({ label: w.name, checked: w.id === workspace.id, onClick: () => actions.showStart(w.id, kind) }))}
      placement="top-start"
      width={260}
    >
      {({ ref, toggle, open }) => (
        <button ref={ref} type="button" className={cx('start-ws', open && 'open')} title={workspace.path} aria-label={`${t('start.pickWorkspace')}: ${workspace.name}`} aria-expanded={open} onClick={toggle}>
          <Laptop size={16} strokeWidth={1.8} />
          <span className="ellipsis">{workspace.name}</span>
          <ChevronDown size={13} strokeWidth={2} />
        </button>
      )}
    </Dropdown>
  );

  const strip = (
    <>
      {picker}
      {kind !== 'chat' && git && !git.isRepo ? (
        <button
          type="button"
          className="start-strip-git"
          onClick={async () => {
            await run(() => api.gitInit(workspace.id));
            await actions.refreshGit(workspace.id);
          }}
        >
          <GitBranch size={13} strokeWidth={1.7} />
          <span>{t('git.init')}</span>
        </button>
      ) : kind !== 'chat' && git?.isRepo ? (
        <WhereMenu worktree={worktree} busy={busy} current={branches?.current || git.branch || ''} branches={branches?.branches ?? []} hasCommits={branches?.hasCommits ?? true} />
      ) : null}
    </>
  );

  return (
    <div className="chat start">
      {isMobile ? (
        <header className="mobile-head">
          <button type="button" className="icon-btn lg" title={t('nav.toggleSidebar')} aria-label={t('nav.toggleSidebar')} onClick={() => actions.toggleSidebar(true)}>
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7} strokeLinecap="round" aria-hidden="true">
              <path d="M3.5 6h17M3.5 12h17M3.5 18h8" />
            </svg>
          </button>
          <div className="mobile-head-titles">
            <div className="mobile-head-title ellipsis">{workspace.name}</div>
          </div>
          {kind !== 'chat' ? <IconButton icon={PanelRight} size="lg" label={t('nav.togglePanel')} onClick={() => actions.togglePanel(true)} /> : null}
        </header>
      ) : (
        <header className="titlebar">
          {!sidebarOpen ? (
            <>
              <IconButton icon={PanelLeft} iconSize={14} label={t('nav.toggleSidebar')} onClick={() => actions.toggleSidebar(true)} />
            </>
          ) : null}
          <span className="grow" />
          {!panelOpen && kind !== 'chat' ? <IconButton icon={PanelRight} iconSize={14} label={t('nav.togglePanel')} onClick={() => actions.togglePanel(true)} /> : null}
        </header>
      )}
      <div className="start-body">
        <div className="start-hero">
          <img src="/icon.svg" width={46} height={46} alt="" />
          <h1 className="start-title">{t('chat.emptyTitle')}</h1>
        </div>
        <Composer thread={draft} workspace={workspace} items={NO_ITEMS} git={git} chatOnly={kind === 'chat'} placeholder={t('start.placeholder')} workspaceTools={strip} />
        {kind !== 'chat' ? (
          <div className="welcome-chips">
            {starters.map(({ icon: Icon, text }) => (
              <button key={text} type="button" className="welcome-chip" onClick={() => {
                window.dispatchEvent(new CustomEvent('sc:append-draft', { detail: { threadId: draft.id, text } }));
              }}>
                <Icon size={15} strokeWidth={1.75} />{text}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * Where the new conversation works (Codex's choice under the composer): the local checkout, or a
 * new Git worktree of it — from the current branch (bringing its uncommitted changes along) or
 * from another branch.
 */
function WhereMenu({ worktree, busy, current, branches, hasCommits }: { worktree: { base: string } | null; busy: boolean; current: string; branches: string[]; hasCommits: boolean }) {
  const t = useT();
  const base = worktree ? worktree.base || current : '';
  const others = branches.filter((b) => b !== current).slice(0, 12);
  const items: MenuEntry[] = [
    { label: t('wt.local'), icon: Laptop, checked: !worktree, onClick: () => actions.setStartWorktree(null) },
    { label: t('wt.worktree'), icon: GitBranch, checked: !!worktree, disabled: !hasCommits, hint: hasCommits ? undefined : t('wt.noCommitsShort'), onClick: () => actions.setStartWorktree({ base: '' }) },
    ...(hasCommits && others.length
      ? ([
          { type: 'sep' },
          { type: 'label', label: t('wt.fromBranch') },
          ...(current ? [{ key: `b:${current}`, label: current, icon: GitBranch, checked: !!worktree && base === current, hint: t('wt.currentBranch'), onClick: () => actions.setStartWorktree({ base: '' }) } as MenuEntry] : []),
          ...others.map((b) => ({ key: `b:${b}`, label: b, icon: GitBranch, checked: !!worktree && base === b, onClick: () => actions.setStartWorktree({ base: b }) }) as MenuEntry),
        ] as MenuEntry[])
      : []),
  ];
  return (
    <div className="start-where">
      <WorktreeToggle checked={!!worktree} disabled={!hasCommits} busy={busy} title={hasCommits ? t('wt.worktreeHint') : t('wt.noCommitsShort')}
        onClick={() => actions.setStartWorktree(worktree ? null : { base: '' })} />
      <Dropdown items={items} placement="top-start" width={280}>
        {({ ref, toggle, open }) => (
          <button ref={ref} type="button" disabled={busy} className={cx('start-branch', open && 'open')} aria-expanded={open} onClick={toggle} title={t('wt.fromBranch')}>
            {worktree ? <span className="ellipsis">{base || t('wt.head')}</span> : null}
            <ChevronDown size={13} strokeWidth={2} />
          </button>
        )}
      </Dropdown>
    </div>
  );
}
