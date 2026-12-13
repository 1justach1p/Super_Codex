import { ArrowRightLeft, Check, ChevronDown, Copy, GitBranch, GitBranchPlus, Laptop, RotateCcw, SquarePlus, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import type { Session, Workspace } from '../../../shared/types.ts';
import { api } from '../api.ts';
import '../i18n/worktree.ts';
import { t as tr, useT } from '../i18n/index.ts';
import { actions, projectOf, run, toast, useStore } from '../store.ts';
import { MenuList, Popover, Spinner } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { copyText, cx } from '../util.ts';

// Local / Worktree, beneath the composer: where the conversation works, and
// what can be done about it — hand it off between the local checkout and its worktree, name the
// worktree's branch ("Create branch here"), open its folder, delete it, bring it back.

type T = typeof tr;

/** A worktree's name: its branch, else the branch it started from. */
export function worktreeName(ws: Workspace, t: T): string {
  const w = ws.worktree!;
  if (w.branch) return w.branch;
  return w.baseBranch ? t('wt.from', { branch: w.baseBranch }) : t('wt.detached', { sha: w.baseCommit.slice(0, 7) });
}

/** Nothing has been said in the conversation yet. */
function untouched(se: Session): boolean {
  const { threads } = useStore.getState();
  return se.threadIds.every((id) => (threads[id]?.stats.turns ?? 0) === 0);
}

/** "Hand off": the conversation and its code move between the local checkout and the worktree. */
export function handOff(se: Session, to: 'worktree' | 'local'): void {
  // Copy when starting fresh. Even an empty conversation can have edits made in
  // another editor: handing back must always confirm and preserve those edits.
  const fresh = to === 'worktree' && untouched(se);
  const go = async () => {
    toast(tr(to === 'worktree' ? 'wt.handingOff' : 'wt.handingBack'), 'info', 2400);
    const out = await run(() => api.handOff(se.id, to, fresh ? { carry: 'copy' } : {}));
    if (!out) return;
    useStore.setState((s) => ({ sessions: { ...s.sessions, [out.id]: out } }));
    void actions.refreshGit(out.workspaceId);
    const ws = useStore.getState().workspaces.find((w) => w.id === out.workspaceId);
    if (ws?.worktree) void actions.refreshGit(ws.worktree.parentId);
    toast(tr(to === 'worktree' ? 'wt.handedOff' : 'wt.handedBack'), 'success', 2200);
  };
  if (fresh) return void go();
  actions.confirm({
    title: tr(to === 'worktree' ? 'wt.toWorktree' : 'wt.toLocal'),
    message: tr(to === 'worktree' ? 'wt.toWorktreeConfirm' : 'wt.toLocalConfirm'),
    confirmLabel: tr('wt.handOff'),
    onConfirm: go,
  });
}

/** A branch name from the conversation's title: `sc/fix-login-redirect`. */
function suggestBranch(title: string | undefined): string {
  const slug = (title ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `sc/${slug || `worktree-${Math.random().toString(16).slice(2, 6)}`}`;
}

/** "Create branch here": the worktree leaves its detached HEAD for a branch of its own. */
export function createBranch(ws: Workspace, se?: Session): void {
  actions.prompt({
    title: tr('wt.branchTitle'),
    label: tr('wt.branchLabel'),
    value: suggestBranch(se?.title),
    confirmLabel: tr('wt.branchCreate'),
    onSubmit: async (name) => {
      const out = await run(() => api.worktreeBranch(ws.id, name));
      if (!out) return;
      void actions.refreshGit(ws.id);
      toast(tr('wt.branched', { name: out.worktree?.branch ?? name }), 'success', 2200);
    },
  });
}

export function removeWorktree(ws: Workspace): void {
  actions.confirm({
    title: tr('wt.remove'),
    message: tr('wt.removeConfirm'),
    confirmLabel: tr('wt.removeShort'),
    danger: true,
    onConfirm: async () => {
      const out = await run(() => api.worktreeRemove(ws.id));
      if (out) toast(tr('wt.removed'), 'success', 2200);
    },
  });
}

export async function restoreWorktree(ws: Workspace): Promise<void> {
  toast(tr('wt.restoring'), 'info', 2000);
  const out = await run(() => api.worktreeRestore(ws.id));
  if (!out) return;
  void actions.refreshGit(ws.id);
  toast(tr('wt.restored'), 'success', 2200);
}

/** What can be done about where the conversation works. */
export function worktreeMenu(se: Session, ws: Workspace, t: T, opts: { isRepo: boolean; local: boolean }): MenuEntry[] {
  if (ws.worktree) {
    const w = ws.worktree;
    if (w.removedAt) return [{ type: 'label', label: t('wt.goneLabel') }, { label: t('wt.restore'), icon: RotateCcw, onClick: () => void restoreWorktree(ws) }];
    return [
      { type: 'label', label: w.branch ? t('wt.onBranch', { branch: w.branch }) : t('wt.detachedHint') },
      { label: t('wt.toLocal'), icon: ArrowRightLeft, onClick: () => handOff(se, 'local') },
      ...(!w.branch ? [{ label: t('wt.branchTitle'), icon: GitBranchPlus, onClick: () => createBranch(ws, se) } as MenuEntry] : []),
      { label: t('ws.copyPath'), icon: Copy, onClick: () => void copyText(ws.path).then((ok) => ok && toast(t('common.copied'), 'success', 1500)) },
      { type: 'sep' },
      { label: t('wt.remove'), icon: Trash2, danger: true, onClick: () => removeWorktree(ws) },
    ];
  }
  if (!opts.isRepo) return [{ type: 'label', label: t('wt.needsGit') }];
  return [
    { label: t('wt.toWorktree'), icon: ArrowRightLeft, onClick: () => handOff(se, 'worktree') },
    { label: t('wt.newChat'), icon: SquarePlus, onClick: () => void actions.newSession(ws.id, 'coding', { base: '' }) },
  ];
}

export function WorktreeToggle({ checked, disabled, busy, title, onClick }: {
  checked: boolean; disabled?: boolean; busy?: boolean; title: string; onClick: () => void;
}) {
  const t = useT();
  return (
    <button type="button" role="checkbox" aria-checked={checked} disabled={disabled || busy} className="start-toggle" title={title} onClick={onClick}>
      {busy ? <Spinner size={15} /> : <span className="start-check">{checked ? <Check size={12} strokeWidth={2.5} /> : null}</span>}
      {busy ? t('wt.creating') : t('wt.worktree')}
    </button>
  );
}

/** The workspace selector and hand-off actions beneath the composer. */
export function WorktreeChip({ session, workspace }: { session: Session; workspace: Workspace }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const local = useStore((s) => s.local);
  const git = useStore((s) => s.git[workspace.id]);
  const project = useStore((s) => projectOf(s.workspaces, workspace.id));
  const busy = useStore((s) => session.threadIds.some((id) => ['running', 'waiting'].includes(s.threads[id]?.status)));
  const wt = workspace.worktree;
  if (session.kind === 'chat' || (!wt && !git?.isRepo)) {
    return <span className="workspace-caption" title={workspace.path}><Laptop size={16} /><span className="ellipsis">{workspace.name}</span></span>;
  }
  const gone = !!wt?.removedAt;
  const I = wt ? GitBranch : Laptop;
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={cx('wt-chip', wt && 'on', gone && 'gone', open && 'open')}
        title={wt ? `${t('wt.worktree')} · ${workspace.path}` : `${t('wt.local')} · ${project?.path ?? workspace.path}`}
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <I size={16} strokeWidth={1.8} />
        <span className="ellipsis">{project?.name ?? workspace.name}</span>
        {wt && !gone ? <span className="wt-chip-sub ellipsis">{worktreeName(workspace, t)}</span> : null}
        {gone ? <span className="wt-chip-sub">{t('wt.gone')}</span> : null}
        <ChevronDown size={13} strokeWidth={2} />
      </button>
      {!gone ? (
        <div className="start-where">
          <WorktreeToggle checked={!!wt} disabled={busy} title={t(wt ? 'wt.toLocalHint' : 'wt.toWorktreeHint')} onClick={() => handOff(session, wt ? 'local' : 'worktree')} />
        </div>
      ) : null}
      <Popover open={open} onClose={() => setOpen(false)} anchor={ref} placement="top-start" width={270}>
        <MenuList items={worktreeMenu(session, workspace, t, { isRepo: git?.isRepo ?? true, local })} onClose={() => setOpen(false)} />
      </Popover>
    </>
  );
}

/** Above the message box of a conversation whose worktree was deleted: bring it back. */
export function WorktreeGone({ workspace }: { workspace: Workspace }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const w = workspace.worktree;
  if (!w?.removedAt) return null;
  return (
    <div className="start-strip wt-gone" role="status">
      <GitBranch size={13} strokeWidth={1.7} />
      <span className="ellipsis">{t(`wt.goneWhy.${w.removedWhy ?? 'user'}`)}</span>
      <span className="grow" />
      <button
        type="button"
        className="start-strip-git"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await restoreWorktree(workspace);
          setBusy(false);
        }}
      >
        <RotateCcw size={12} strokeWidth={1.9} />
        <span>{t('wt.restore')}</span>
      </button>
    </div>
  );
}
