import '../../i18n/panel.ts';
import '../../styles/panel.css';
import { AtSign, ChevronDown, ChevronRight, Copy, Eye, EyeOff, FilePlus, FolderOpen, FolderPlus, Link, Pencil, RefreshCw, Trash } from 'lucide-react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { FsEntry, Workspace } from '../../../../shared/types.ts';
import { ApiError, api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { activeThreadOf, actions, run, toast, useStore } from '../../store.ts';
import { Collapse, IconButton, MenuList, Popover, Spinner } from '../../ui.tsx';
import type { MenuEntry } from '../../ui.tsx';
import { copyText, cx, dirname, load, save } from '../../util.ts';
import { FileViewer } from './FileViewer.tsx';
import { FileGlyph, StatusLetter, absPath, repoPrefix, repoToWs, statusOf, statusOfLetter, usePresence } from './common.tsx';
import type { StatusTone } from './common.tsx';

// ───────────────────────────── tree cache (per workspace, in memory) ─────────────────────────────

interface TreeCache {
  kids: Map<string, FsEntry[]>;
  open: Set<string>;
  errors: Map<string, string>;
  loading: Set<string>;
  seq: Map<string, number>;
  focus: string | null;
  scroll: number;
  /** Set by `revealPath`: scroll this row into view once it is rendered. */
  reveal: string | null;
}

const caches = new Map<string, TreeCache>();
const listeners = new Map<string, Set<() => void>>();

function cacheOf(id: string): TreeCache {
  let c = caches.get(id);
  if (!c) {
    c = { kids: new Map(), open: new Set(), errors: new Map(), loading: new Set(), seq: new Map(), focus: null, scroll: 0, reveal: null };
    caches.set(id, c);
  }
  return c;
}

function notify(id: string): void {
  for (const fn of listeners.get(id) ?? []) fn();
}

/** Open every folder above `path`, select it and scroll to it (used by quick open). */
export function revealPath(workspaceId: string, path: string): void {
  const c = cacheOf(workspaceId);
  const parts = path.split('/');
  for (let i = 1; i < parts.length; i++) c.open.add(parts.slice(0, i).join('/'));
  c.focus = path;
  c.reveal = path;
  notify(workspaceId);
}

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const parentOf = (p: string) => dirname(p);
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);
const under = (p: string, root: string) => p === root || p.startsWith(root + '/');

type Edit = { kind: 'create'; parent: string; dir: boolean } | { kind: 'rename'; path: string; dir: boolean; name: string };
type Status = { letter: string; tone: StatusTone } | null;

// ───────────────────────────── inline name input ─────────────────────────────

function NameInput(props: { depth: number; dir: boolean; initial?: string; placeholder: string; onSubmit: (name: string) => Promise<string | null>; onCancel: () => void }) {
  const t = useT();
  const ref = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState(props.initial ?? '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const settled = useRef(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus({ preventScroll: false });
    if (props.initial) {
      const dot = props.dir ? -1 : props.initial.lastIndexOf('.');
      el.setSelectionRange(0, dot > 0 ? dot : props.initial.length);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const submit = async (fromBlur: boolean) => {
    if (settled.current || busy) return;
    const name = value.trim().replace(/^\/+|\/+$/g, '');
    if (!name || name === props.initial) {
      settled.current = true;
      props.onCancel();
      return;
    }
    if (name.split('/').some((s) => s === '' || s === '.' || s === '..') || name.includes('\\')) {
      if (fromBlur) {
        settled.current = true;
        props.onCancel();
      } else setError(t('files.invalidName'));
      return;
    }
    setBusy(true);
    const err = await props.onSubmit(name);
    setBusy(false);
    if (err === null) settled.current = true;
    else if (fromBlur) {
      settled.current = true;
      props.onCancel();
      toast(err, 'error');
    } else {
      setError(err);
      ref.current?.focus();
    }
  };

  return (
    <div className="ft-row ft-editing" style={{ ['--d' as string]: props.depth }}>
      <span className="ft-lead">{props.dir ? <ChevronRight size={14} strokeWidth={1.8} className="ft-chev" /> : <FileGlyph name={value || 'file'} />}</span>
      <div className="ft-input-wrap">
        <input
          ref={ref}
          className={cx('ft-input', error && 'invalid')}
          value={value}
          placeholder={props.placeholder}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          readOnly={busy}
          onChange={(e) => {
            setValue(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.nativeEvent.isComposing) return;
            if (e.key === 'Enter') {
              e.preventDefault();
              void submit(false);
            } else if (e.key === 'Escape') {
              e.preventDefault();
              settled.current = true;
              props.onCancel();
            }
          }}
          onBlur={() => void submit(true)}
        />
        {error ? <div className="ft-input-err">{error}</div> : null}
      </div>
    </div>
  );
}

// ───────────────────────────── tab ─────────────────────────────

export function FilesTab({ ws }: { ws: Workspace }) {
  const t = useT();
  const c = cacheOf(ws.id);
  const [version, force] = useReducer((x: number) => x + 1, 0);
  const fsVersion = useStore((s) => s.fsVersion[ws.id] ?? 0);
  const git = useStore((s) => s.git[ws.id]);
  const panelFile = useStore((s) => s.panelFile);
  const isMobile = useStore((s) => s.isMobile);
  const hasThread = useStore((s) => !!activeThreadOf(s));
  const [showHidden, setShowHidden] = useState(() => load('sc.panel.hidden', true));
  const [desc, setDesc] = useState(() => load('sc.panel.sortDesc', false));
  const [edit, setEdit] = useState<Edit | null>(null);
  const [menu, setMenu] = useState<{ entry: FsEntry; x: number; y: number } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const treeRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLDivElement>(null);
  const [shownFile, leaving] = usePresence(panelFile, 240);

  // ── loading ──
  const fetchDir = useCallback(
    async (dir: string, quiet = false): Promise<void> => {
      const my = (c.seq.get(dir) ?? 0) + 1;
      c.seq.set(dir, my);
      if (!quiet) {
        c.loading.add(dir);
        force();
      }
      try {
        const list = await api.tree(ws.id, dir);
        if (c.seq.get(dir) !== my) return;
        c.kids.set(dir, list);
        c.errors.delete(dir);
      } catch (e) {
        if (c.seq.get(dir) !== my) return;
        if (quiet && dir && e instanceof ApiError && e.status === 404) {
          // The folder disappeared: forget it.
          for (const d of [...c.open]) if (under(d, dir)) c.open.delete(d);
          for (const k of [...c.kids.keys()]) if (under(k, dir)) c.kids.delete(k);
        } else if (!quiet || !c.kids.has(dir)) c.errors.set(dir, e instanceof Error ? e.message : String(e));
      } finally {
        if (c.seq.get(dir) === my) c.loading.delete(dir);
        force();
      }
    },
    [c, ws.id],
  );

  /** Refetch the root and every open folder that is currently visible, without collapsing anything. */
  const refreshAll = useCallback(async () => {
    const visible = [...c.open].filter((d) => {
      const parts = d.split('/');
      for (let i = 1; i < parts.length; i++) if (!c.open.has(parts.slice(0, i).join('/'))) return false;
      return true;
    });
    await Promise.all(['', ...visible].map((d) => fetchDir(d, c.kids.has(d))));
  }, [c, fetchDir]);

  useEffect(() => {
    if (!c.kids.has('')) void fetchDir('');
    else void refreshAll();
    const set = listeners.get(ws.id) ?? new Set();
    listeners.set(ws.id, set);
    const onNotify = () => {
      for (const d of c.open) if (!c.kids.has(d) && !c.loading.has(d)) void fetchDir(d);
      force();
    };
    set.add(onNotify);
    return () => {
      set.delete(onNotify);
    };
  }, [c, ws.id, fetchDir, refreshAll]);

  // Files changed on disk: refetch what is open (debounced, events come in bursts).
  const firstFs = useRef(fsVersion);
  useEffect(() => {
    if (fsVersion === firstFs.current) return;
    const id = window.setTimeout(() => void refreshAll(), 180);
    return () => window.clearTimeout(id);
  }, [fsVersion, refreshAll]);

  // Restore the scroll position when the tab is mounted again.
  useLayoutEffect(() => {
    if (treeRef.current) treeRef.current.scrollTop = c.scroll;
  }, [c]);

  // The file in the viewer is the selected row.
  useEffect(() => {
    if (panelFile) {
      c.focus = panelFile;
      force();
    }
  }, [panelFile, c]);

  // ── derived ──
  const prefix = useMemo(() => repoPrefix(ws, git), [ws, git]);
  const deco = useMemo(() => {
    if (!git?.isRepo) return null;
    const files = new Map<string, { letter: string; tone: StatusTone }>();
    const dirs = new Set<string>();
    for (const f of git.files) {
      const p = repoToWs(f.path, prefix);
      if (p === null) continue;
      files.set(p, statusOf(f.status));
      let i = p.lastIndexOf('/');
      while (i > 0) {
        const d = p.slice(0, i);
        if (dirs.has(d)) break;
        dirs.add(d);
        i = d.lastIndexOf('/');
      }
    }
    return { files, dirs };
  }, [git, prefix]);

  const statusFor = (e: FsEntry): Status => {
    if (deco) {
      if (e.dir) return deco.dirs.has(e.path) ? { letter: '•', tone: 'dot' } : null;
      return deco.files.get(e.path) ?? null;
    }
    return e.git ? statusOfLetter(e.git) : null;
  };

  const sorted = useCallback(
    (list: FsEntry[] | undefined): FsEntry[] => {
      if (!list) return [];
      const l = showHidden ? list.slice() : list.filter((e) => !e.name.startsWith('.') && !e.ignored);
      return l.sort((a, b) => Number(b.dir) - Number(a.dir) || (desc ? -1 : 1) * collator.compare(a.name, b.name));
    },
    [showHidden, desc],
  );

  const flat = useMemo(() => {
    const out: { entry: FsEntry; depth: number }[] = [];
    const walk = (dir: string, depth: number) => {
      for (const e of sorted(c.kids.get(dir))) {
        out.push({ entry: e, depth });
        if (e.dir && c.open.has(e.path)) walk(e.path, depth + 1);
      }
    };
    walk('', 0);
    return out;
    // `version` stands for the mutable cache.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [c, sorted, version]);

  const byPath = useMemo(() => new Map(flat.map((x) => [x.entry.path, x.entry])), [flat]);

  // Bring the focused row into view after keyboard moves and reveals.
  const scrollTo = useCallback((path: string) => {
    requestAnimationFrame(() => {
      const el = treeRef.current?.querySelector(`[data-path="${CSS.escape(path)}"]`);
      el?.scrollIntoView({ block: 'nearest' });
    });
  }, []);
  useEffect(() => {
    if (c.reveal && byPath.has(c.reveal)) {
      const p = c.reveal;
      c.reveal = null;
      // Wait for the folders' open animation to place the row.
      window.setTimeout(() => scrollTo(p), 60);
    }
  }, [byPath, c, scrollTo]);

  // ── actions ──
  const setFocus = (path: string | null, scroll = false) => {
    c.focus = path;
    force();
    if (scroll && path) scrollTo(path);
  };

  const toggle = (e: FsEntry, open?: boolean) => {
    const next = open ?? !c.open.has(e.path);
    if (next) {
      c.open.add(e.path);
      void fetchDir(e.path, c.kids.has(e.path));
    } else c.open.delete(e.path);
    force();
  };

  const openEntry = (e: FsEntry) => {
    if (e.dir) toggle(e);
    else actions.openFile(e.path);
  };

  /** Folder that "new file" targets: the selected folder, or the selected file's folder. */
  const targetDir = (): string => {
    const f = c.focus ? byPath.get(c.focus) : undefined;
    if (!f) return '';
    return f.dir ? f.path : parentOf(f.path);
  };

  const startCreate = (dir: boolean, parent = targetDir()) => {
    if (parent && !c.open.has(parent)) {
      c.open.add(parent);
      void fetchDir(parent, c.kids.has(parent));
    }
    setEdit({ kind: 'create', parent, dir });
    if (!parent) treeRef.current?.scrollTo({ top: 0 });
  };

  const create = async (parent: string, dir: boolean, name: string): Promise<string | null> => {
    const path = join(parent, name);
    try {
      await api.fsOp(ws.id, { op: 'create', path, dir });
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    setEdit(null);
    // Intermediate folders typed as `a/b/file.ts` are created too: open them.
    const parts = path.split('/');
    for (let i = parent ? parent.split('/').length + 1 : 1; i < parts.length; i++) c.open.add(parts.slice(0, i).join('/'));
    if (dir) c.open.add(path);
    await refreshAll();
    setFocus(path, true);
    if (!dir) actions.openFile(path);
    else treeRef.current?.focus({ preventScroll: true });
    return null;
  };

  const rename = async (from: string, name: string): Promise<string | null> => {
    const to = join(parentOf(from), name);
    try {
      await api.fsOp(ws.id, { op: 'rename', from, to });
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
    setEdit(null);
    for (const d of [...c.open])
      if (under(d, from)) {
        c.open.delete(d);
        c.open.add(to + d.slice(from.length));
      }
    for (const k of [...c.kids.keys()]) if (under(k, from)) c.kids.delete(k);
    const toParts = to.split('/');
    for (let i = 1; i < toParts.length; i++) c.open.add(toParts.slice(0, i).join('/'));
    await refreshAll();
    setFocus(to, true);
    treeRef.current?.focus({ preventScroll: true });
    const pf = useStore.getState().panelFile;
    if (pf && under(pf, from)) actions.openFile(to + pf.slice(from.length));
    return null;
  };

  const remove = (e: FsEntry) => {
    actions.confirm({
      title: t('files.deleteTitle', { name: e.name }),
      message: t(e.dir ? 'files.deleteFolder' : 'files.deleteFile'),
      confirmLabel: t('common.delete'),
      danger: true,
      onConfirm: async () => {
        const i = flat.findIndex((x) => x.entry.path === e.path);
        const ok = await run(() => api.fsOp(ws.id, { op: 'delete', path: e.path }));
        if (ok === undefined) return;
        for (const d of [...c.open]) if (under(d, e.path)) c.open.delete(d);
        for (const k of [...c.kids.keys()]) if (under(k, e.path)) c.kids.delete(k);
        const pf = useStore.getState().panelFile;
        if (pf && under(pf, e.path)) actions.openFile(null);
        // Keep the keyboard position: select the row that takes its place.
        const next = flat.slice(i + 1).find((x) => !under(x.entry.path, e.path)) ?? flat[i - 1];
        c.focus = next?.entry.path ?? null;
        await fetchDir(parentOf(e.path), true);
        treeRef.current?.focus();
      },
    });
  };

  const copyPath = async (text: string) => {
    if (await copyText(text)) toast(t('files.pathCopied'), 'success', 1800);
  };

  const mention = (e: FsEntry) => {
    const s = useStore.getState();
    const th = activeThreadOf(s);
    if (!th) return;
    const draft = s.drafts[th.id] ?? '';
    const token = `@${e.path}${e.dir ? '/' : ''} `;
    actions.setDraft(th.id, draft + (draft && !/\s$/.test(draft) ? ' ' : '') + token);
    toast(t('files.mentioned', { path: e.path + (e.dir ? '/' : '') }), 'success', 2200);
    if (s.isMobile) actions.togglePanel(false);
  };

  const menuItems = (e: FsEntry): MenuEntry[] => [
    e.dir
      ? { label: c.open.has(e.path) ? t('files.collapse') : t('files.expand'), icon: FolderOpen, onClick: () => toggle(e) }
      : { label: t('common.open'), icon: FolderOpen, onClick: () => actions.openFile(e.path), hint: t('common.key.enter') },
    ...(e.dir
      ? ([
          { label: t('files.newFile'), icon: FilePlus, onClick: () => startCreate(false, e.path) },
          { label: t('files.newFolder'), icon: FolderPlus, onClick: () => startCreate(true, e.path) },
        ] as MenuEntry[])
      : []),
    { type: 'sep' },
    { label: t('common.rename'), icon: Pencil, onClick: () => setEdit({ kind: 'rename', path: e.path, dir: e.dir, name: e.name }), hint: isMobile ? undefined : 'F2' },
    { label: t('common.delete'), icon: Trash, danger: true, onClick: () => remove(e), hint: isMobile ? undefined : t('common.key.delete') },
    { type: 'sep' },
    { label: t('files.copyRel'), icon: Copy, onClick: () => void copyPath(e.path) },
    { label: t('files.copyAbs'), icon: Link, onClick: () => void copyPath(absPath(ws.path, e.path)) },
    { label: t('files.mention'), icon: AtSign, onClick: () => mention(e), disabled: !hasThread },
  ];

  const openMenu = (entry: FsEntry, x: number, y: number) => {
    setFocus(entry.path);
    setMenu({ entry, x, y });
  };
  const closeMenu = useCallback(() => setMenu(null), []);

  // ── keyboard ──
  const onKeyDown = (ev: React.KeyboardEvent) => {
    if (edit || ev.target !== ev.currentTarget) return;
    const idx = flat.findIndex((x) => x.entry.path === c.focus);
    const cur = idx >= 0 ? flat[idx] : undefined;
    const move = (i: number) => {
      const x = flat[Math.max(0, Math.min(flat.length - 1, i))];
      if (x) setFocus(x.entry.path, true);
    };
    switch (ev.key) {
      case 'ArrowDown':
        move(idx + 1);
        break;
      case 'ArrowUp':
        move(idx < 0 ? 0 : idx - 1);
        break;
      case 'Home':
        move(0);
        break;
      case 'End':
        move(flat.length - 1);
        break;
      case 'PageDown':
        move(idx + 15);
        break;
      case 'PageUp':
        move(idx - 15);
        break;
      case 'ArrowRight':
        if (!cur) move(0);
        else if (cur.entry.dir && !c.open.has(cur.entry.path)) toggle(cur.entry, true);
        else if (cur.entry.dir && flat[idx + 1]?.depth === cur.depth + 1) move(idx + 1);
        break;
      case 'ArrowLeft':
        if (cur?.entry.dir && c.open.has(cur.entry.path)) toggle(cur.entry, false);
        else if (cur && cur.depth > 0) setFocus(parentOf(cur.entry.path), true);
        break;
      case 'Enter':
      case ' ':
        if (cur) openEntry(cur.entry);
        break;
      case 'F2':
        if (cur) setEdit({ kind: 'rename', path: cur.entry.path, dir: cur.entry.dir, name: cur.entry.name });
        break;
      case 'Delete':
        if (cur) remove(cur.entry);
        break;
      case 'Backspace':
        if (cur && ev.metaKey) remove(cur.entry);
        else return;
        break;
      case 'ContextMenu':
        if (cur) {
          const r = treeRef.current?.querySelector(`[data-path="${CSS.escape(cur.entry.path)}"]`)?.getBoundingClientRect();
          if (r) openMenu(cur.entry, r.left + 24, r.bottom);
        }
        break;
      default:
        return;
    }
    ev.preventDefault();
  };

  // ── long press (touch) opens the row menu ──
  const press = useRef<{ timer: number; x: number; y: number; fired: boolean } | null>(null);
  const onPointerDown = (e: React.PointerEvent, entry: FsEntry) => {
    if (e.pointerType !== 'touch') return;
    const p = { timer: 0, x: e.clientX, y: e.clientY, fired: false };
    p.timer = window.setTimeout(() => {
      p.fired = true;
      openMenu(entry, p.x, p.y);
      navigator.vibrate?.(8);
    }, 480);
    press.current = p;
  };
  const cancelPress = (e?: React.PointerEvent) => {
    const p = press.current;
    if (!p) return;
    if (e && e.type === 'pointermove' && Math.hypot(e.clientX - p.x, e.clientY - p.y) < 8) return;
    window.clearTimeout(p.timer);
    if (!p.fired) press.current = null;
  };

  // ── render ──
  const rootLoaded = c.kids.has('');
  const renderDir = (dir: string, depth: number): ReactNode => {
    const list = sorted(c.kids.get(dir));
    const creating = edit?.kind === 'create' && edit.parent === dir ? edit : null;
    const err = c.errors.get(dir);
    return (
      <>
        {creating ? (
          <NameInput
            key={`new-${creating.dir}`}
            depth={depth}
            dir={creating.dir}
            placeholder={t(creating.dir ? 'files.nameFolder' : 'files.nameFile')}
            onSubmit={(name) => create(dir, creating.dir, name)}
            onCancel={() => {
              setEdit(null);
              treeRef.current?.focus();
            }}
          />
        ) : null}
        {err && !c.kids.has(dir) ? (
          <div className="ft-note err" style={{ ['--d' as string]: depth }} title={err}>
            {t('files.loadError')}
          </div>
        ) : null}
        {dir && c.kids.has(dir) && !list.length && !creating ? (
          <div className="ft-note" style={{ ['--d' as string]: depth }}>
            {t('files.empty')}
          </div>
        ) : null}
        {list.map((e) => {
          if (edit?.kind === 'rename' && edit.path === e.path)
            return (
              <Fragment key={e.path}>
                <NameInput
                  depth={depth}
                  dir={e.dir}
                  initial={e.name}
                  placeholder={t(e.dir ? 'files.nameFolder' : 'files.nameFile')}
                  onSubmit={(name) => rename(e.path, name)}
                  onCancel={() => {
                    setEdit(null);
                    treeRef.current?.focus();
                  }}
                />
                {e.dir ? (
                  <Collapse open={c.open.has(e.path) && (c.kids.has(e.path) || c.errors.has(e.path))}>
                    <div className="ft-kids" style={{ ['--d' as string]: depth }}>
                      {renderDir(e.path, depth + 1)}
                    </div>
                  </Collapse>
                ) : null}
              </Fragment>
            );
          // An open folder's children slide in once loaded, or once loading failed so its error shows.
          const isOpen = e.dir && c.open.has(e.path);
          const st = statusFor(e);
          return (
            <Fragment key={e.path}>
              <div
                role="treeitem"
                aria-level={depth + 1}
                aria-expanded={e.dir ? isOpen : undefined}
                aria-selected={c.focus === e.path}
                data-path={e.path}
                className={cx('ft-row', c.focus === e.path && 'focus', !e.dir && panelFile === e.path && 'active', (e.ignored || e.name.startsWith('.')) && 'dimmed', e.ignored && 'ignored')}
                style={{ ['--d' as string]: depth }}
                title={e.path}
                onClick={() => {
                  if (press.current?.fired) {
                    press.current = null;
                    return;
                  }
                  setFocus(e.path);
                  openEntry(e);
                }}
                onContextMenu={(ev) => {
                  ev.preventDefault();
                  openMenu(e, ev.clientX, ev.clientY);
                }}
                onPointerDown={(ev) => onPointerDown(ev, e)}
                onPointerUp={() => cancelPress()}
                onPointerCancel={() => cancelPress()}
                onPointerMove={(ev) => press.current && !press.current.fired && cancelPress(ev)}
              >
                <span className="ft-lead">
                  {e.dir ? (
                    c.loading.has(e.path) && !c.kids.has(e.path) ? (
                      <Spinner size={11} />
                    ) : (
                      <ChevronRight size={14} strokeWidth={1.8} className={cx('ft-chev', isOpen && 'open')} />
                    )
                  ) : (
                    <FileGlyph name={e.name} />
                  )}
                </span>
                <span className={cx('ft-name ellipsis', st && st.tone !== 'dot' && `st-name-${st.tone}`)}>{e.name}</span>
                {st ? <StatusLetter letter={st.letter} tone={st.tone} title={t(`changes.status.${st.letter}`)} /> : null}
              </div>
              {e.dir ? (
                <Collapse open={!!isOpen && (c.kids.has(e.path) || c.errors.has(e.path))}>
                  <div className="ft-kids" style={{ ['--d' as string]: depth }}>
                    {renderDir(e.path, depth + 1)}
                  </div>
                </Collapse>
              ) : null}
            </Fragment>
          );
        })}
      </>
    );
  };

  const covered = !!shownFile && !leaving;
  return (
    <div className="rp-stack">
      <div className={cx('rp-under', covered && 'covered')} inert={covered}>
        <div className="ft-head">
          <button
            type="button"
            className="ft-sort"
            title={t(desc ? 'files.sortDesc' : 'files.sortAsc')}
            onClick={() => {
              setDesc(!desc);
              save('sc.panel.sortDesc', !desc);
            }}
          >
            <span>{t('files.sortName')}</span>
            <ChevronDown size={12} strokeWidth={2} className={cx('ft-sort-chev', desc && 'flip')} />
          </button>
          <span className="grow" />
          <IconButton size="sm" icon={FilePlus} label={t('files.newFile')} onClick={() => startCreate(false)} />
          <IconButton size="sm" icon={FolderPlus} label={t('files.newFolder')} onClick={() => startCreate(true)} />
          <IconButton
            size="sm"
            icon={showHidden ? Eye : EyeOff}
            label={t(showHidden ? 'files.hideHidden' : 'files.showHidden')}
            onClick={() => {
              setShowHidden(!showHidden);
              save('sc.panel.hidden', !showHidden);
            }}
          />
          <IconButton
            size="sm"
            icon={RefreshCw}
            className={cx(refreshing && 'spinning')}
            label={t('common.refresh')}
            onClick={async () => {
              setRefreshing(true);
              await Promise.all([refreshAll(), actions.refreshGit(ws.id), new Promise((r) => setTimeout(r, 450))]);
              setRefreshing(false);
            }}
          />
        </div>
        <div
          ref={treeRef}
          className="ft-tree"
          role="tree"
          tabIndex={0}
          aria-label={t('panel.files')}
          onKeyDown={onKeyDown}
          onScroll={(e) => (c.scroll = e.currentTarget.scrollTop)}
          onFocus={(e) => {
            if (e.target === e.currentTarget && !c.focus && flat[0]) setFocus(flat[0].entry.path);
          }}
        >
          {!rootLoaded ? (
            c.errors.has('') ? (
              <div className="ft-root-msg err">
                <span>{t('files.loadError')}</span>
                <span className="dimmer">{c.errors.get('')}</span>
              </div>
            ) : (
              <div className="ft-root-msg">
                <Spinner />
              </div>
            )
          ) : (
            <div className="ft-list">
              {renderDir('', 0)}
              {!flat.length && !edit ? <div className="ft-root-msg dimmer">{t('files.rootEmpty')}</div> : null}
            </div>
          )}
        </div>
      </div>
      {shownFile ? (
        <div className={cx('rp-over', leaving && 'leaving')}>
          <FileViewer key={shownFile} ws={ws} path={shownFile} />
        </div>
      ) : null}
      <div ref={anchorRef} className="ft-menu-anchor" style={menu ? { left: menu.x, top: menu.y } : undefined} />
      <Popover open={!!menu} onClose={closeMenu} anchor={anchorRef} placement="bottom-start" offset={2} width={232}>
        {menu ? <MenuList items={menuItems(menu.entry)} onClose={closeMenu} /> : null}
      </Popover>
    </div>
  );
}
