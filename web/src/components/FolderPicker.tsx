import '../i18n/panel.ts';
import '../styles/panel.css';
import { ArrowUp, ChevronRight, CornerDownLeft, Folder, FolderOpen, FolderPlus, HardDrive, House, Pencil, TriangleAlert, X } from 'lucide-react';
import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ApiError, api } from '../api.ts';
import type { BrowseResult } from '../api.ts';
import { useT } from '../i18n/index.ts';
import { actions, useStore } from '../store.ts';
import { Button, EmptyState, IconButton, Modal, Spinner, isComposing } from '../ui.tsx';
import { cx } from '../util.ts';
import { useEscapeFirst } from './panel/common.tsx';

const isWinPath = (p: string) => /^[A-Za-z]:/.test(p) || p.startsWith('\\\\');

/** Normalised key for comparing host paths (case-insensitive on Windows). */
function pathKey(p: string): string {
  let s = p.replace(/\\/g, '/');
  if (s.length > 1 && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, '');
  return isWinPath(p) ? s.toLowerCase() : s;
}

/** Parent folder of a host path, computed locally so "up" works even when a folder cannot be read. */
function parentOf(p: string): string | null {
  const win = isWinPath(p);
  const s = p.replace(/[\\/]+$/, '');
  if (!s || /^[A-Za-z]:$/.test(s)) return null;
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  if (i < 0) return null;
  const head = s.slice(0, i);
  if (/^[A-Za-z]:$/.test(head)) return `${head}\\`;
  if (win && /^\\\\[^\\]+$/.test(head)) return null;
  return head || '/';
}

function baseName(p: string): string {
  const s = p.replace(/[\\/]+$/, '');
  const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\'));
  return i >= 0 ? s.slice(i + 1) || s : s;
}

/** Breadcrumb segments, each with the full path it leads to. */
function crumbs(p: string): { name: string; path: string }[] {
  if (!p) return [];
  if (p.startsWith('\\\\')) {
    const parts = p.slice(2).split(/[\\/]+/).filter(Boolean);
    if (parts.length < 2) return [{ name: p, path: p }];
    let acc = `\\\\${parts[0]}\\${parts[1]}\\`;
    const out = [{ name: `\\\\${parts[0]}\\${parts[1]}`, path: acc }];
    for (const part of parts.slice(2)) {
      acc = acc.endsWith('\\') ? acc + part : `${acc}\\${part}`;
      out.push({ name: part, path: acc });
    }
    return out;
  }
  if (isWinPath(p)) {
    const parts = p.split(/[\\/]+/).filter(Boolean);
    const drive = parts[0].toUpperCase();
    let acc = `${drive}\\`;
    const out = [{ name: drive, path: acc }];
    for (const part of parts.slice(1)) {
      acc = acc.endsWith('\\') ? acc + part : `${acc}\\${part}`;
      out.push({ name: part, path: acc });
    }
    return out;
  }
  const out = [{ name: '/', path: '/' }];
  let acc = '';
  for (const part of p.split('/').filter(Boolean)) {
    acc += `/${part}`;
    out.push({ name: part, path: acc });
  }
  return out;
}

function Highlight({ text, q }: { text: string; q: string }) {
  if (!q) return <>{text}</>;
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, i)}
      <mark>{text.slice(i, i + q.length)}</mark>
      {text.slice(i + q.length)}
    </>
  );
}

function FolderPicker() {
  const t = useT();
  const home = useStore((s) => s.home);
  const hostname = useStore((s) => s.hostname);
  const workspaces = useStore((s) => s.workspaces);
  const isMobile = useStore((s) => s.isMobile);
  const [data, setData] = useState<BrowseResult | null>(null);
  const [path, setPath] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const [creating, setCreating] = useState(false);
  const [newName, setNewName] = useState('');
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const seq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const crumbsRef = useRef<HTMLDivElement>(null);
  const close = () => actions.modal(null);

  const go = async (target?: string, select?: string) => {
    const my = ++seq.current;
    setLoading(true);
    setError(null);
    setFilter('');
    setEditing(false);
    setCreating(false);
    if (target) setPath(target);
    try {
      const r = await api.browse(target);
      if (my !== seq.current) return;
      setData(r);
      setPath(r.path);
      setSel(select ?? null);
    } catch (e) {
      if (my !== seq.current) return;
      setError(e instanceof ApiError && e.message === 'NETWORK' ? t('err.network') : e instanceof Error ? e.message : String(e));
      setSel(null);
    } finally {
      if (my === seq.current) setLoading(false);
    }
    requestAnimationFrame(() => listRef.current?.focus({ preventScroll: true }));
  };

  useEffect(() => {
    void go(undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep the end of a long breadcrumb in view.
  useLayoutEffect(() => {
    const el = crumbsRef.current;
    if (el) el.scrollLeft = el.scrollWidth;
  }, [path, editing]);

  const showing = !error && data && pathKey(data.path) === pathKey(path) ? data : null;
  const up = showing ? showing.parent : parentOf(path);
  const wsKeys = useMemo(() => new Map(workspaces.map((w) => [pathKey(w.path), w])), [workspaces]);
  // While the next folder loads, the previous listing stays on screen (dimmed).
  const listed = error ? null : data;
  const entries = useMemo(() => {
    const list = listed?.entries ?? [];
    const q = filter.trim().toLowerCase();
    return q ? list.filter((e) => e.name.toLowerCase().includes(q)) : list;
  }, [listed, filter]);
  const target = sel ?? (showing ? showing.path : null);
  const targetWs = target ? wsKeys.get(pathKey(target)) : undefined;

  const shortcuts = useMemo(() => {
    const h = home || data?.home || '';
    const locations: { name: string; path: string; icon: typeof House }[] = [];
    if (h) locations.push({ name: t('folder.home'), path: h, icon: House });
    for (const r of data?.roots ?? []) locations.push({ name: r.name.replace(/\\$/, ''), path: r.path, icon: HardDrive });
    const seen = new Set(locations.map((l) => pathKey(l.path)));
    const near: { name: string; path: string; icon: typeof House }[] = [];
    for (const w of workspaces) {
      const p = parentOf(w.path);
      if (!p || seen.has(pathKey(p))) continue;
      seen.add(pathKey(p));
      near.push({ name: baseName(p) || p, path: p, icon: Folder });
    }
    return { locations, near: near.slice(0, 8) };
  }, [home, data, workspaces, t]);

  const submitPath = () => {
    let p = draft.trim().replace(/^"(.*)"$/, '$1');
    if (!p) return;
    if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = (home || data?.home || '') + p.slice(1);
    void go(p);
  };

  const createFolder = async () => {
    const name = newName.trim();
    if (!name || !showing) return;
    try {
      const r = await api.mkdir(showing.path, name);
      setCreating(false);
      setNewName('');
      await go(showing.path, r.path);
    } catch (e) {
      setCreateErr(e instanceof Error ? e.message : String(e));
    }
  };

  const open = async () => {
    if (!target || opening) return;
    setOpening(true);
    const w = await actions.addWorkspace(target);
    setOpening(false);
    if (w) actions.modal(null);
  };

  // Escape backs out of the innermost state before the dialog closes.
  useEscapeFirst(() => {
    if (editing) {
      setEditing(false);
      listRef.current?.focus();
      return true;
    }
    if (creating) {
      setCreating(false);
      setCreateErr(null);
      listRef.current?.focus();
      return true;
    }
    if (filter) {
      setFilter('');
      return true;
    }
    return false;
  });

  // Typing filters the list and selects the first match.
  useEffect(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return;
    const first = (listed?.entries ?? []).find((x) => x.name.toLowerCase().includes(q));
    setSel(first?.path ?? null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filter]);

  useEffect(() => {
    if (sel) listRef.current?.querySelector(`[data-path="${CSS.escape(sel)}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const onListKey = (e: React.KeyboardEvent) => {
    if (e.target !== e.currentTarget || isComposing(e.nativeEvent)) return;
    const i = sel ? entries.findIndex((x) => x.path === sel) : -1;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const n = entries.length;
      if (!n) return;
      const j = e.key === 'ArrowDown' ? (i < 0 ? 0 : Math.min(n - 1, i + 1)) : i <= 0 ? 0 : i - 1;
      setSel(entries[j].path);
    } else if (e.key === 'Home' && entries.length) setSel(entries[0].path);
    else if (e.key === 'End' && entries.length) setSel(entries[entries.length - 1].path);
    else if (e.key === 'Enter') {
      if (e.ctrlKey || e.metaKey) void open();
      else if (sel) void go(sel);
      else void open();
    } else if (e.key === 'ArrowRight' && sel) void go(sel);
    else if (e.key === 'Backspace' || (e.key === 'ArrowLeft' && !filter)) {
      if (filter) setFilter((f) => f.slice(0, -1));
      else if (up) void go(up, showing?.path);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && (e.key !== ' ' || filter)) {
      const key = e.key;
      setFilter((f) => f + key);
    } else return;
    e.preventDefault();
  };

  const section = (title: string, items: { name: string; path: string; icon: typeof House }[]) =>
    items.length ? (
      <div className="fp-sec">
        {!isMobile ? <div className="fp-sec-title">{title}</div> : null}
        {items.map((s) => {
          const I = s.icon;
          const on = !!showing && pathKey(showing.path) === pathKey(s.path);
          return (
            <button key={s.path} type="button" className={cx('fp-short', on && 'on')} title={s.path} onClick={() => void go(s.path)}>
              <I size={14} strokeWidth={1.8} />
              <span className="ellipsis">{s.name}</span>
            </button>
          );
        })}
      </div>
    ) : null;

  const segs = crumbs(path);
  let list: React.ReactNode;
  if (error)
    list = (
      <EmptyState icon={TriangleAlert} title={t('folder.error')} text={<>{t('folder.errorHint')}<span className="fp-err mono">{error}</span></>}>
        <div className="row gap-8">
          {up ? (
            <Button size="sm" icon={ArrowUp} onClick={() => void go(up)}>
              {t('folder.up')}
            </Button>
          ) : null}
          <Button size="sm" icon={House} onClick={() => void go(home || undefined)}>
            {t('folder.home')}
          </Button>
        </div>
      </EmptyState>
    );
  else if (!data)
    list = (
      <div className="fp-center">
        <Spinner />
      </div>
    );
  else
    list = (
      <>
        {creating ? (
          <div className="fp-row fp-new">
            <FolderPlus size={15} strokeWidth={1.8} className="fp-ic" />
            <input
              className="input fp-new-input"
              autoFocus
              value={newName}
              placeholder={t('files.nameFolder')}
              spellCheck={false}
              onChange={(e) => {
                setNewName(e.target.value);
                setCreateErr(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !isComposing(e.nativeEvent)) {
                  e.preventDefault();
                  void createFolder();
                }
              }}
            />
            {createErr ? <span className="fp-new-err">{createErr}</span> : null}
          </div>
        ) : null}
        {!entries.length && !creating ? <div className="fp-center dimmer">{filter ? t('folder.noMatch', { q: filter }) : t('folder.empty')}</div> : null}
        {entries.map((e) => {
          const w = wsKeys.get(pathKey(e.path));
          return (
            <div
              key={e.path}
              role="option"
              aria-selected={sel === e.path}
              data-path={e.path}
              className={cx('fp-row', sel === e.path && 'sel', e.name.startsWith('.') && 'hidden-dir')}
              onClick={() => (isMobile ? void go(e.path) : setSel(e.path))}
              onDoubleClick={() => void go(e.path)}
            >
              {w ? <FolderOpen size={15} strokeWidth={1.8} className="fp-ic ws" style={{ color: w.color }} /> : <Folder size={15} strokeWidth={1.8} className="fp-ic" />}
              <span className="fp-name ellipsis">
                <Highlight text={e.name} q={filter.trim()} />
              </span>
              {w ? <span className="badge blue fp-badge">{t('folder.isWorkspace')}</span> : null}
              <button
                type="button"
                className="fp-descend"
                title={t('folder.descend')}
                aria-label={t('folder.descend')}
                onClick={(ev) => {
                  ev.stopPropagation();
                  void go(e.path);
                }}
              >
                <ChevronRight size={14} strokeWidth={1.9} />
              </button>
            </div>
          );
        })}
      </>
    );

  return (
    <Modal
      title={
        <span className="fp-title">
          {t('folder.title')}
          {hostname ? <span className="fp-host">{t('folder.host', { host: hostname })}</span> : null}
        </span>
      }
      onClose={close}
      width={720}
      className={cx('fp', isMobile && 'fp-mobile')}
      bare
      footer={
        <>
          <div className="fp-target" title={target ?? ''}>
            <span className="fp-target-label">{sel ? null : t('folder.current')}</span>
            <span className="fp-target-path mono">
              <bdi>{target ?? '—'}</bdi>
            </span>
          </div>
          <Button onClick={close}>{t('common.cancel')}</Button>
          <Button variant="primary" busy={opening} disabled={!target || loading || !!error} onClick={() => void open()}>
            {t('common.open')}
          </Button>
        </>
      }
    >
      <div className="fp-body">
        <div className="fp-bar">
          <IconButton icon={ArrowUp} label={t('folder.up')} disabled={!up} onClick={() => up && void go(up, showing?.path)} />
          {editing ? (
            <form
              className="fp-path-form"
              onSubmit={(e) => {
                e.preventDefault();
                submitPath();
              }}
            >
              <input
                className="input mono fp-path-input"
                autoFocus
                value={draft}
                placeholder={t('folder.pathPlaceholder')}
                spellCheck={false}
                autoCapitalize="off"
                autoCorrect="off"
                onChange={(e) => setDraft(e.target.value)}
                onFocus={(e) => e.currentTarget.select()}
              />
              <IconButton icon={CornerDownLeft} label={t('folder.go')} onClick={submitPath} />
            </form>
          ) : (
            <div
              className="fp-crumbs"
              ref={crumbsRef}
              onClick={(e) => {
                if (e.target === e.currentTarget) {
                  setDraft(path);
                  setEditing(true);
                }
              }}
            >
              {segs.map((s, i) => (
                <Fragment key={s.path}>
                  {i > 0 ? <ChevronRight size={12} strokeWidth={2} className="fp-crumb-sep" /> : null}
                  <button type="button" className={cx('fp-crumb', i === segs.length - 1 && 'last')} onClick={() => void go(s.path)} title={s.path}>
                    {s.name}
                  </button>
                </Fragment>
              ))}
              {loading ? <Spinner size={12} className="fp-crumb-spin" /> : null}
            </div>
          )}
          {!editing ? (
            <IconButton
              icon={Pencil}
              label={t('folder.editPath')}
              onClick={() => {
                setDraft(path);
                setEditing(true);
              }}
            />
          ) : null}
          <IconButton
            icon={FolderPlus}
            label={t('folder.newFolder')}
            disabled={!showing}
            onClick={() => {
              setCreating(true);
              setNewName('');
              setCreateErr(null);
              listRef.current?.scrollTo({ top: 0 });
            }}
          />
        </div>
        <div className="fp-main">
          <nav className="fp-side">
            {section(t('folder.locations'), shortcuts.locations)}
            {section(t('folder.nearWorkspaces'), shortcuts.near)}
          </nav>
          <div className="fp-list-wrap">
            {filter ? (
              <div className="fp-filter">
                <span>{t('folder.filter', { q: filter })}</span>
                <button type="button" className="fp-filter-x" aria-label={t('folder.clearFilter')} title={t('folder.clearFilter')} onClick={() => setFilter('')}>
                  <X size={12} strokeWidth={2.2} />
                </button>
              </div>
            ) : null}
            {loading && data ? <div className="fp-progress" /> : null}
            <div ref={listRef} className={cx('fp-list', loading && data && 'stale')} role="listbox" tabIndex={0} aria-label={path} onKeyDown={onListKey} key={listed?.path ?? 'none'}>
              {list}
            </div>
          </div>
        </div>
        {targetWs ? (
          <div className="fp-note">
            <FolderOpen size={14} strokeWidth={1.8} style={{ color: targetWs.color }} />
            <span>{t('folder.isWorkspaceNote', { name: targetWs.name })}</span>
          </div>
        ) : null}
      </div>
    </Modal>
  );
}

export function FolderPickerModal() {
  const modal = useStore((s) => s.modal);
  if (modal?.type !== 'folder') return null;
  return <FolderPicker />;
}
