import '../../i18n/panel.ts';
import '../../styles/panel.css';
import { ArrowLeft, CircleCheck, FileDiff, FileX, FolderGit2, GitBranch, GitCommitHorizontal, RefreshCw, SquareArrowUpRight, Undo2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitFileStatus, Workspace } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { actions, run, toast, useStore } from '../../store.ts';
import { Button, EmptyState, IconButton, Spinner } from '../../ui.tsx';
import { compact, cx } from '../../util.ts';
import { DiffView, parseDiff } from '../DiffView.tsx';
import { FileGlyph, StatusLetter, repoPrefix, repoToWs, splitName, statusOf, usePresence } from './common.tsx';
import { discardDeletesFile } from './files.ts';

export function Counts({ added, removed, binary }: { added: number; removed: number; binary?: boolean }) {
  const t = useT();
  if (binary) return <span className="counts dimmer">{t('changes.binaryShort')}</span>;
  return (
    <span className="counts tnum">
      {added ? <span className="plus">+{compact(added)}</span> : null}
      {removed ? <span className="minus">−{compact(removed)}</span> : null}
    </span>
  );
}

// ───────────────────────────── diff pane ─────────────────────────────

function DiffPane({ ws, path, entry, prefix }: { ws: Workspace; path: string; entry?: GitFileStatus; prefix: string }) {
  const t = useT();
  const [diff, setDiff] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { name, dir } = splitName(path);
  const wsPath = repoToWs(path, prefix);
  const deleted = entry ? statusOf(entry.status).letter === 'D' : false;
  // A renamed file is diffed against its old path, so the diff shows the edit, not a whole new file.
  const from = entry?.renamedFrom;

  // Only the latest request may fill the pane: an older answer arriving late is dropped.
  const seq = useRef(0);
  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const r = await api.gitDiff(ws.id, path, false, from);
      if (my !== seq.current) return;
      setDiff(r.diff);
      setError(null);
    } catch (e) {
      if (my !== seq.current) return;
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [ws.id, path, from]);
  // Each refresh provides a new entry. The same line counts can describe different edits.
  useEffect(() => {
    const id = window.setTimeout(() => void load(), seq.current ? 150 : 0);
    return () => {
      seq.current++;
      window.clearTimeout(id);
    };
  }, [entry, load]);

  const parsed = useMemo(() => (diff ? parseDiff(diff) : null), [diff]);
  const binary = !!entry?.binary || (!!diff && /^Binary files .* differ$/m.test(diff) && !parsed?.rows.length);

  let body: React.ReactNode;
  if (error) body = <EmptyState icon={FileX} title={t('changes.diffError')} text={error} />;
  else if (diff === null)
    body = (
      <div className="fv-loading">
        <Spinner />
      </div>
    );
  else if (binary) body = <EmptyState icon={FileDiff} title={t('changes.binary')} text={t('changes.binaryText')} />;
  else if (!parsed?.rows.length) body = <EmptyState icon={FileDiff} title={t('changes.emptyDiff')} text={t('changes.emptyDiffText')} />;
  else body = <DiffView diff={diff} file={path} className="ch-diff" />;

  return (
    <div className="fv">
      <div className="fv-head">
        <IconButton icon={ArrowLeft} label={t('common.back')} onClick={() => actions.openDiff(null)} />
        <FileGlyph name={name} />
        <div className="fv-title grow" title={entry?.renamedFrom ? t('changes.renamedFrom', { path: entry.renamedFrom }) : path}>
          <span className="fv-name ellipsis">{name}</span>
          {dir ? <span className="fv-dir ellipsis">{dir}</span> : null}
        </div>
        {entry ? <Counts added={entry.added} removed={entry.removed} binary={entry.binary} /> : null}
        <div className="fv-actions">
          <IconButton size="sm" icon={RefreshCw} label={t('common.refresh')} onClick={() => void actions.refreshGit(ws.id)} />
          <IconButton size="sm" icon={SquareArrowUpRight} label={t('changes.openFile')} disabled={!wsPath || deleted} onClick={() => wsPath && actions.openFile(wsPath)} />
        </div>
      </div>
      {entry?.renamedFrom ? <div className="ch-renamed ellipsis">{t('changes.renamedFrom', { path: entry.renamedFrom })}</div> : null}
      <div className={cx('fv-body', diff !== null && 'ready')} key={diff === null ? 'loading' : 'ready'}>
        {body}
      </div>
    </div>
  );
}

// ───────────────────────────── tab ─────────────────────────────

export function ChangesTab({ ws }: { ws: Workspace }) {
  const t = useT();
  const git = useStore((s) => s.git[ws.id]);
  const fsVersion = useStore((s) => s.fsVersion[ws.id] ?? 0);
  const panelDiff = useStore((s) => s.panelDiff);
  const [refreshing, setRefreshing] = useState(false);
  const [initBusy, setInitBusy] = useState(false);
  const [shownDiff, leaving] = usePresence(panelDiff, 240);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void actions.refreshGit(ws.id);
  }, [ws.id]);
  const firstFs = useRef(fsVersion);
  useEffect(() => {
    if (fsVersion === firstFs.current) return;
    const id = window.setTimeout(() => void actions.refreshGit(ws.id), 300);
    return () => window.clearTimeout(id);
  }, [fsVersion, ws.id]);

  const prefix = useMemo(() => repoPrefix(ws, git), [ws, git]);
  const files = useMemo(() => (git?.files ?? []).slice().sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true })), [git]);
  const entryOf = (p: string | null) => (p ? files.find((f) => f.path === p) : undefined);

  const refresh = async () => {
    setRefreshing(true);
    await Promise.all([actions.refreshGit(ws.id), new Promise((r) => setTimeout(r, 450))]);
    setRefreshing(false);
  };

  const discard = (f: GitFileStatus) => {
    const deleting = discardDeletesFile(f.status);
    const rename = f.status[0] === 'R' && f.renamedFrom;
    actions.confirm({
      title: t(deleting ? 'files.deleteTitle' : 'changes.discardTitle', { name: f.path }),
      message: rename ? t('changes.discardRename', { path: rename }) : t(deleting ? 'changes.discardUntracked' : 'changes.discardText'),
      confirmLabel: t(deleting ? 'common.delete' : 'changes.discard'),
      danger: true,
      onConfirm: async () => {
        const ok = await run(() => api.gitDiscard(ws.id, f.path, f.status));
        if (ok === undefined) return;
        toast(t('changes.discarded'), 'success', 2000);
        if (useStore.getState().panelDiff === f.path) actions.openDiff(null);
        await actions.refreshGit(ws.id);
      },
    });
  };

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const rows = [...(listRef.current?.querySelectorAll<HTMLElement>('.ch-row') ?? [])];
    const i = rows.indexOf(document.activeElement as HTMLElement);
    const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
    next?.focus();
    next?.scrollIntoView({ block: 'nearest' });
    e.preventDefault();
  };

  let content: React.ReactNode;
  if (!git)
    content = (
      <div className="fv-loading">
        <Spinner />
      </div>
    );
  else if (!git.isRepo)
    content = (
      <EmptyState icon={FolderGit2} title={t('git.noRepo')} text={t('changes.noRepoText')}>
        <Button
          size="sm"
          icon={GitBranch}
          busy={initBusy}
          onClick={async () => {
            setInitBusy(true);
            const ok = await run(() => api.gitInit(ws.id));
            if (ok !== undefined) {
              toast(t('changes.initDone'), 'success');
              await actions.refreshGit(ws.id);
            }
            setInitBusy(false);
          }}
        >
          {t('git.init')}
        </Button>
      </EmptyState>
    );
  else
    content = (
      <>
        <div className="ch-head">
          <GitBranch size={13} strokeWidth={1.9} className="ch-branch-ic" />
          <span className="ch-branch ellipsis" title={git.upstream ? `${git.branch} → ${git.upstream}` : t('changes.noUpstream')}>
            {git.branch && git.branch !== '(detached)' ? git.branch : t('changes.detached')}
          </span>
          {git.ahead ? (
            <span className="ch-ab tnum" title={t('changes.ahead', { n: git.ahead, upstream: git.upstream ?? '' })}>
              ↑{git.ahead}
            </span>
          ) : null}
          {git.behind ? (
            <span className="ch-ab tnum" title={t('changes.behind', { n: git.behind, upstream: git.upstream ?? '' })}>
              ↓{git.behind}
            </span>
          ) : null}
          <span className="grow" />
          {files.length ? <Counts added={git.added} removed={git.removed} /> : null}
          <IconButton size="sm" icon={RefreshCw} className={cx(refreshing && 'spinning')} label={t('common.refresh')} onClick={() => void refresh()} />
          <Button size="sm" variant="primary" icon={GitCommitHorizontal} disabled={!files.length} className="ch-commit" onClick={() => actions.modal({ type: 'commit', workspaceId: ws.id })}>
            {t('git.commit')}
          </Button>
        </div>
        {files.length ? (
          <div className="ch-list" ref={listRef} onKeyDown={onListKey} role="list">
            <div className="ch-summary dimmer">{files.length === 1 ? t('changes.file') : t('changes.files', { n: files.length })}</div>
            {files.map((f) => {
              const st = statusOf(f.status);
              const { name, dir } = splitName(f.path);
              const wsPath = repoToWs(f.path, prefix);
              return (
                <div
                  key={f.path}
                  role="listitem"
                  tabIndex={0}
                  className={cx('ch-row', panelDiff === f.path && 'active', st.letter === 'D' && 'deleted')}
                  title={f.renamedFrom ? `${t('changes.renamedFrom', { path: f.renamedFrom })}\n${f.path}` : f.path}
                  onClick={() => actions.openDiff(f.path)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' && e.target === e.currentTarget) actions.openDiff(f.path);
                  }}
                >
                  <StatusLetter letter={st.letter} tone={st.tone} title={t(`changes.status.${st.letter}`)} />
                  <FileGlyph name={name} />
                  <span className="ch-name ellipsis">{name}</span>
                  {dir ? <span className="ch-dir ellipsis">{dir}</span> : <span className="grow" />}
                  <span className="ch-right">
                    <Counts added={f.added} removed={f.removed} binary={f.binary} />
                    <span className="ch-actions" onClick={(e) => e.stopPropagation()}>
                      <IconButton size="sm" icon={SquareArrowUpRight} label={t('changes.openFile')} disabled={!wsPath || st.letter === 'D'} onClick={() => wsPath && actions.openFile(wsPath)} />
                      <IconButton size="sm" icon={Undo2} label={t(discardDeletesFile(f.status) ? 'common.delete' : 'changes.discard')} onClick={() => discard(f)} />
                    </span>
                  </span>
                </div>
              );
            })}
          </div>
        ) : (
          <EmptyState icon={CircleCheck} title={t('changes.cleanTitle')} text={t('changes.cleanText')} />
        )}
      </>
    );

  const covered = !!shownDiff && !leaving;
  return (
    <div className="rp-stack">
      <div className={cx('rp-under', covered && 'covered')} inert={covered}>
        {content}
      </div>
      {shownDiff ? (
        <div className={cx('rp-over', leaving && 'leaving')}>
          <DiffPane key={shownDiff} ws={ws} path={shownDiff} entry={entryOf(shownDiff)} prefix={prefix} />
        </div>
      ) : null}
    </div>
  );
}
