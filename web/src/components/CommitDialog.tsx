import '../i18n/panel.ts';
import '../styles/panel.css';
import { ChevronDown, CircleCheck, CloudUpload, FileDiff, GitBranch, GitCommitHorizontal, Settings2, Sparkles, TriangleAlert } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { GitFileStatus, GitStatus } from '../../../shared/types.ts';
import { ApiError, api } from '../api.ts';
import { useT } from '../i18n/index.ts';
import { actions, toast, useActiveThread, useStore } from '../store.ts';
import { Button, Dropdown, EmptyState, Modal, Spinner } from '../ui.tsx';
import { cx } from '../util.ts';
import { DiffView, parseDiff } from './DiffView.tsx';
import { Counts } from './panel/ChangesTab.tsx';
import { CheckBox, FileGlyph, StatusLetter, modKey, splitName, statusOf } from './panel/common.tsx';

const errText = (e: unknown) => (e instanceof ApiError ? (e.message === 'NETWORK' ? 'NETWORK' : e.message) : e instanceof Error ? e.message : String(e));

function DiffPreview({ workspaceId, file, cache }: { workspaceId: string; file: GitFileStatus | undefined; cache: Map<string, string> }) {
  const t = useT();
  const key = file ? `${file.path}|${file.renamedFrom ?? ''}|${file.status}|${file.added}|${file.removed}` : '';
  const [diff, setDiff] = useState<string | null>(() => (key ? (cache.get(key) ?? null) : null));
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!file) return;
    const hit = cache.get(key);
    setError(null);
    if (hit !== undefined) {
      setDiff(hit);
      return;
    }
    setDiff(null);
    let live = true;
    // A renamed file is diffed against its old path, so the diff shows the edit, not a whole new file.
    api.gitDiff(workspaceId, file.path, false, file.renamedFrom).then(
      (r) => {
        cache.set(key, r.diff);
        if (live) setDiff(r.diff);
      },
      (e) => live && setError(errText(e)),
    );
    return () => {
      live = false;
    };
  }, [key, file, workspaceId, cache]);

  if (!file) return <EmptyState icon={FileDiff} text={t('commit.selectFile')} />;
  if (error) return <EmptyState icon={FileDiff} title={t('changes.diffError')} text={error} />;
  if (diff === null)
    return (
      <div className="fv-loading">
        <Spinner />
      </div>
    );
  const rows = parseDiff(diff).rows.length;
  if (file.binary || (!rows && /^Binary files /m.test(diff))) return <EmptyState icon={FileDiff} title={t('changes.binary')} text={t('changes.binaryText')} />;
  if (!rows) return <EmptyState icon={FileDiff} title={t('changes.emptyDiff')} text={t('changes.emptyDiffText')} />;
  return <DiffView key={key} diff={diff} file={file.path} className="cm-diffview" />;
}

function CommitDialog({ workspaceId, pushFirst }: { workspaceId: string; pushFirst: boolean }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const ws = useStore((s) => s.workspaces.find((w) => w.id === workspaceId));
  const live = useStore((s) => s.git[workspaceId]);
  const thread = useActiveThread();
  const [status, setStatus] = useState<GitStatus | null>(live ?? null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [unchecked, setUnchecked] = useState<Set<string>>(() => new Set());
  const [sel, setSel] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [generating, setGenerating] = useState(false);
  const [genErr, setGenErr] = useState<{ noModel?: boolean; text?: string } | null>(null);
  const [busy, setBusy] = useState<false | 'commit' | 'push'>(false);
  const [gitErr, setGitErr] = useState<string | null>(null);
  const diffCache = useRef(new Map<string, string>()).current;
  const taRef = useRef<HTMLTextAreaElement>(null);
  const errRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => actions.modal(null), []);
  /** After the commit: close only this dialog, never one opened meanwhile. */
  const closeDone = () => {
    if (useStore.getState().modal?.type === 'commit') close();
  };

  useEffect(() => {
    let alive = true;
    api.gitStatus(workspaceId).then(
      (s) => alive && setStatus(s),
      (e) => alive && setLoadErr(errText(e)),
    );
    return () => {
      alive = false;
    };
  }, [workspaceId]);
  useEffect(() => {
    if (gitErr) errRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [gitErr]);
  // Live updates pushed by the server while the dialog is open.
  useEffect(() => {
    if (live) setStatus(live);
  }, [live]);

  const files = useMemo(() => (status?.files ?? []).slice().sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true })), [status]);
  const checked = files.filter((f) => !unchecked.has(f.path));
  const allChecked = checked.length === files.length;
  const selFile = files.find((f) => f.path === sel) ?? files[0];
  const summary = message.split('\n')[0] ?? '';
  const canCommit = !!message.trim() && checked.length > 0 && !busy && !generating;

  const scope = (): string[] => {
    const out: string[] = [];
    for (const f of checked) {
      out.push(f.path);
      if (f.renamedFrom) out.push(f.renamedFrom);
    }
    return out;
  };

  const generate = async () => {
    if (generating || !checked.length) return;
    setGenerating(true);
    setGenErr(null);
    try {
      const r = await api.gitMessage(workspaceId, thread?.model ?? null, scope());
      setMessage(r.message.trim());
      requestAnimationFrame(() => taRef.current?.focus());
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NO_MODEL') setGenErr({ noModel: true });
      else setGenErr({ text: errText(e) === 'NETWORK' ? t('err.network') : errText(e) });
    } finally {
      setGenerating(false);
    }
  };

  const commit = async (push: boolean) => {
    if (!canCommit) return;
    setBusy(push ? 'push' : 'commit');
    setGitErr(null);
    try {
      const r = await api.gitCommit(workspaceId, message.trim(), { files: scope(), push });
      toast(t(r.pushed ? 'commit.donePushed' : 'commit.done', { hash: r.hash }), 'success');
      void actions.refreshGit(workspaceId);
      closeDone();
    } catch (e) {
      const text = errText(e);
      setGitErr(text === 'NETWORK' ? t('err.network') : text);
      // A commit may have gone through before the push failed.
      void actions.refreshGit(workspaceId);
      api.gitStatus(workspaceId).then(setStatus, () => {});
    } finally {
      setBusy(false);
    }
  };

  // Ctrl/⌘+Enter commits from anywhere in the dialog.
  const commitRef = useRef(commit);
  commitRef.current = commit;
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        void commitRef.current(pushFirst);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  const toggle = (path: string, on: boolean) =>
    setUnchecked((s) => {
      const n = new Set(s);
      if (on) n.delete(path);
      else n.add(path);
      return n;
    });

  const loading = !status && !loadErr;
  const empty = status && (!status.isRepo || !files.length);
  const errorBox = gitErr ? (
    <div className="cm-error" role="alert" ref={errRef}>
      <div className="cm-error-title">
        <TriangleAlert size={13} strokeWidth={2} />
        {t('commit.failed')}
      </div>
      <pre className="mono">{gitErr}</pre>
    </div>
  ) : null;

  let body: React.ReactNode;
  if (loading)
    body = (
      <div className="cm-loading">
        <Spinner />
      </div>
    );
  else if (loadErr && !status) body = <EmptyState icon={TriangleAlert} title={t('commit.loadError')} text={loadErr} />;
  else if (empty)
    body = (
      <>
        <EmptyState icon={CircleCheck} title={status?.isRepo ? t('commit.cleanTitle') : t('git.noRepo')} text={status?.isRepo ? t('commit.cleanText') : t('changes.noRepoText')} />
        {/* A commit that went through before its push failed leaves the tree clean: the failure must stay in view. */}
        {errorBox ? <div className="cm-msg">{errorBox}</div> : null}
      </>
    );
  else
    body = (
      <>
        <div className="cm-grid">
          <div className="cm-files">
            <div className="cm-files-head">
              <CheckBox checked={allChecked} mixed={!allChecked && checked.length > 0} label={allChecked ? t('commit.selectNone') : t('commit.selectAll')} onChange={(v) => setUnchecked(v ? new Set() : new Set(files.map((f) => f.path)))} />
              <span className="grow dim">{t('commit.selected', { n: checked.length, total: files.length })}</span>
              <Counts added={checked.reduce((n, f) => n + f.added, 0)} removed={checked.reduce((n, f) => n + f.removed, 0)} />
            </div>
            <div className="cm-file-list" role="listbox" aria-multiselectable>
              {files.map((f) => {
                const st = statusOf(f.status);
                const { name, dir } = splitName(f.path);
                const on = !unchecked.has(f.path);
                return (
                  <div
                    key={f.path}
                    role="option"
                    aria-selected={selFile?.path === f.path}
                    tabIndex={0}
                    className={cx('cm-file', on ? 'on' : 'off', selFile?.path === f.path && 'sel')}
                    title={f.renamedFrom ? t('changes.renamedFrom', { path: f.renamedFrom }) : f.path}
                    onClick={() => setSel(f.path)}
                    onKeyDown={(e) => {
                      if (e.key === ' ' && e.target === e.currentTarget) {
                        e.preventDefault();
                        toggle(f.path, !on);
                      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                        e.preventDefault();
                        const el = (e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.currentTarget.previousElementSibling) as HTMLElement | null;
                        el?.focus();
                        el?.click();
                      }
                    }}
                  >
                    <CheckBox checked={on} onChange={(v) => toggle(f.path, v)} label={f.path} />
                    <StatusLetter letter={st.letter} tone={st.tone} title={t(`changes.status.${st.letter}`)} />
                    <FileGlyph name={name} />
                    <span className="cm-file-name ellipsis">{name}</span>
                    {dir ? <span className="cm-file-dir ellipsis">{dir}</span> : <span className="grow" />}
                    <Counts added={f.added} removed={f.removed} binary={f.binary} />
                  </div>
                );
              })}
            </div>
          </div>
          <div className="cm-diff">
            {selFile ? (
              <div className="cm-diff-head ellipsis" title={selFile.path}>
                <FileGlyph name={splitName(selFile.path).name} size={14} />
                <span className="ellipsis">{selFile.path}</span>
              </div>
            ) : null}
            <div className="cm-diff-body">
              <DiffPreview workspaceId={workspaceId} file={selFile} cache={diffCache} />
            </div>
          </div>
        </div>

        <div className="cm-msg">
          <div className="cm-msg-head">
            <span className="field-label">{t('commit.message')}</span>
            <span className={cx('cm-counter tnum', summary.length > 72 && 'over')} title={t('commit.summaryHint')}>
              {summary.length}/72
            </span>
            <span className="grow" />
            <Button size="sm" variant="ghost" icon={Sparkles} busy={generating} disabled={!checked.length} title={t('commit.generateHint')} onClick={() => void generate()} className="cm-gen">
              {t('commit.generate')}
            </Button>
          </div>
          <div className={cx('cm-ta-wrap', generating && 'generating')}>
            <textarea
              ref={taRef}
              className="textarea cm-ta"
              value={message}
              placeholder={generating ? '' : t('commit.placeholder')}
              readOnly={generating}
              spellCheck
              autoFocus={!isMobile}
              onChange={(e) => {
                setMessage(e.target.value);
                setGitErr(null);
              }}
            />
            {generating ? (
              <div className="cm-ta-shimmer" aria-live="polite">
                <span className="shimmer">{t('commit.generating')}</span>
              </div>
            ) : null}
          </div>
          {genErr ? (
            <div className="cm-note warn">
              <TriangleAlert size={14} strokeWidth={1.9} />
              {genErr.noModel ? (
                <span>
                  {t('commit.noModel')}{' '}
                  <button type="button" className="cm-link" onClick={() => actions.modal({ type: 'settings', tab: 'providers' })}>
                    <Settings2 size={12} strokeWidth={2} />
                    {t('commit.openProviders')}
                  </button>
                </span>
              ) : (
                <span className="cm-note-text">{genErr.text}</span>
              )}
            </div>
          ) : null}
          {errorBox}
        </div>
      </>
    );

  const footer = (
    <>
      {status?.branch ? (
        <span className="cm-branch ellipsis" title={status.upstream ? `${status.branch} → ${status.upstream}` : status.branch}>
          <GitBranch size={13} strokeWidth={1.9} />
          <span className="ellipsis">{status.branch}</span>
        </span>
      ) : null}
      <span className="grow" />
      {!isMobile && !empty && status ? <span className="cm-hint dimmer">{t('commit.shortcut', { key: modKey })}</span> : null}
      <Button onClick={close} disabled={!!busy}>
        {t('common.cancel')}
      </Button>
      {!empty && status ? (
        <div className="cm-split">
          <Button variant="primary" icon={GitCommitHorizontal} busy={!!busy} disabled={!canCommit} onClick={() => void commit(pushFirst)}>
            {(busy ? busy === 'push' : pushFirst) ? t('git.commitPush') : t('git.commit')}
          </Button>
          <Dropdown placement="top-end" width={220} items={[{ label: t(pushFirst ? 'git.commit' : 'git.commitPush'), icon: pushFirst ? GitCommitHorizontal : CloudUpload, onClick: () => void commit(!pushFirst), disabled: !canCommit }]}>
            {({ ref, open, toggle }) => (
              <button ref={ref} type="button" className={cx('btn primary cm-caret', open && 'open')} disabled={!canCommit} onClick={toggle} aria-label={t('commit.moreOptions')} title={t('commit.moreOptions')}>
                <ChevronDown size={14} strokeWidth={2} />
              </button>
            )}
          </Dropdown>
        </div>
      ) : null}
    </>
  );

  return (
    <Modal
      title={
        <span className="cm-title">
          {t('commit.title')}
          {ws ? <span className="cm-title-ws">{ws.name}</span> : null}
        </span>
      }
      // While git works the dialog stays: its outcome (a failed push especially) is shown here.
      onClose={busy ? () => {} : close}
      width={920}
      className={cx('cm', isMobile && 'cm-mobile')}
      bare
      footer={footer}
      dismissable={!busy}
    >
      <div className="cm-body">{body}</div>
    </Modal>
  );
}

export function CommitModal() {
  const modal = useStore((s) => s.modal);
  if (modal?.type !== 'commit') return null;
  return <CommitDialog key={modal.workspaceId} workspaceId={modal.workspaceId} pushFirst={!!modal.push} />;
}
