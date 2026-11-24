import { Folder, GitBranch, Laptop, PanelLeft, PanelRight, SquareTerminal } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import type { Item, Workspace } from '../../../shared/types.ts';
import { api } from '../api.ts';
import { useT } from '../i18n/index.ts';
import { actions, run, topWorkspaces, useStore } from '../store.ts';
import { Dropdown, IconButton, Spinner } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { cx } from '../util.ts';
import { Composer } from './Composer.tsx';
import { TrafficLights } from './TitleBar.tsx';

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

  // The workspace's name sits inside the sentence, where each language puts it.
  const MARK = '\u0000';
  const [before, after = ''] = t('start.title', { ws: MARK }).split(MARK);
  const picker = (
    <Dropdown
      items={workspaces.map((w) => ({ label: w.name, checked: w.id === workspace.id, onClick: () => actions.showStart(w.id, kind) }))}
      placement="bottom-start"
      width={260}
    >
      {({ ref, toggle, open }) => (
        <button ref={ref} type="button" className={cx('start-ws', open && 'open')} title={t('start.pickWorkspace')} aria-label={t('start.pickWorkspace')} aria-expanded={open} onClick={toggle}>
          {workspace.name}
        </button>
      )}
    </Dropdown>
  );

  const strip = (
    <div className="start-strip">
      <span className="start-strip-folder ellipsis" title={workspace.path}>
        <Folder size={13} strokeWidth={1.7} />
        <span className="ellipsis">{workspace.name}</span>
      </span>
      <span className="grow" />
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
    </div>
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
        <header className="titlebar drag">
          {!sidebarOpen ? (
            <>
              <TrafficLights />
              <IconButton icon={PanelLeft} iconSize={14} label={t('nav.toggleSidebar')} className="no-drag" onClick={() => actions.toggleSidebar(true)} />
            </>
          ) : null}
          <span className="grow" />
          {!panelOpen && kind !== 'chat' ? <IconButton icon={PanelRight} iconSize={14} label={t('nav.togglePanel')} className="no-drag" onClick={() => actions.togglePanel(true)} /> : null}
        </header>
      )}
      <div className="start-body">
        <div className="start-hero">
          <SquareTerminal className="start-mark" size={isMobile ? 40 : 44} strokeWidth={1.15} aria-hidden />
          <h1 className="start-title">
            {before}
            {picker}
            {after}
          </h1>
        </div>
      </div>
      <Composer thread={draft} workspace={workspace} items={NO_ITEMS} git={git} chatOnly={kind === 'chat'} placeholder={t('start.placeholder')} header={strip} />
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
    <Dropdown items={items} placement="top-end" width={280}>
      {({ ref, toggle, open }) => (
        <button ref={ref} type="button" className={cx('start-strip-where', worktree && 'on', open && 'open')} aria-expanded={open} onClick={toggle} title={worktree ? t('wt.worktreeHint') : t('wt.localHint')}>
          {busy ? <Spinner size={12} /> : worktree ? <GitBranch size={13} strokeWidth={1.7} /> : <Laptop size={13} strokeWidth={1.7} />}
          <span className="ellipsis">{busy ? t('wt.creating') : worktree ? t('wt.worktreeFrom', { branch: base || t('wt.head') }) : current ? `${t('wt.local')} · ${current}` : t('wt.local')}</span>
        </button>
      )}
    </Dropdown>
  );
}
