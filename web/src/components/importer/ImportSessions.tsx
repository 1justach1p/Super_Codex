/**
 * Dialog for importing conversations from other harnesses (Codex, Claude Code, Gemini CLI…).
 * Mounted once at the app root; shows itself for `modal: { type: 'import-sessions' }`.
 */
import '../../i18n/importer.ts';
import '../../styles/importer.css';
import { ChevronUp, FileUp, Import, Info, ShieldCheck, Upload, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { ExternalSession } from '../../../../shared/import-types.ts';
import type { ID } from '../../../../shared/types.ts';
import { useT } from '../../i18n/index.ts';
import { actions, activeWorkspaceId, projectOf, toast, topWorkspaces, useStore } from '../../store.ts';
import { Button, Dropdown, EmptyState, IconButton, Segmented } from '../../ui.tsx';
import { clamp, cx, load, save } from '../../util.ts';
import { plural } from '../views/common.tsx';
import type { Phase, RunResult } from './hooks.ts';
import { openWhenReady, useImportRun, useSessionList, useSources } from './hooks.ts';
import { PreviewPane } from './Preview.tsx';
import { ResultView } from './Result.tsx';
import { ListHeader, ListToolbar, SessionRows } from './SessionList.tsx';
import { SourceRail } from './SourceRail.tsx';
import { CheckMark, formatBytes, keyOf, num, titleOf, useDebounced } from './shared.tsx';

export function ImportSessionsModal() {
  const modal = useStore((s) => s.modal);
  if (modal?.type !== 'import-sessions') return null;
  return <ImportDialog initialSource={modal.source} />;
}

type Target = 'cwd' | 'workspace';

const MAX_FILE = 200 * 1024 * 1024;
const FILE_EXT = /\.(jsonl|jsonl\.zst|json)$/i;
const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const NARROW = 860;

function checkFile(files: FileList | File[], t: (k: string, v?: Record<string, string | number>) => string): File | string {
  const list = Array.from(files);
  if (list.length !== 1) return t('imp.file.tooMany');
  const f = list[0];
  if (!FILE_EXT.test(f.name)) return t('imp.file.badType', { name: f.name });
  if (f.size > MAX_FILE) return t('imp.file.tooLarge', { name: f.name });
  return f;
}

function ImportDialog({ initialSource }: { initialSource?: string }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const allWorkspaces = useStore((s) => s.workspaces);
  // Worktrees are not projects of their own.
  const workspaces = useMemo(() => topWorkspaces(allWorkspaces), [allWorkspaces]);
  const sources = useSources();

  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // ── layout ──
  const [narrow, setNarrow] = useState(false);
  useLayoutEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < NARROW));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const drill = isMobile || narrow;
  const rowH = isMobile ? 64 : 54;

  // ── source ──
  const [sourceId, setSourceId] = useState<string | null>(initialSource ?? null);
  useEffect(() => {
    if (initialSource) setSourceId(initialSource);
  }, [initialSource]);
  useEffect(() => {
    if (sources.status !== 'ready') return;
    const list = sources.list;
    setSourceId((cur) => {
      if (cur && list.some((s) => s.id === cur)) return cur;
      const saved = load<string | null>('sc.import.source', null);
      return (list.find((s) => s.id === saved) ?? list.find((s) => s.available && !s.error && (s.count ?? 1) > 0) ?? list.find((s) => s.available) ?? list[0])?.id ?? null;
    });
  }, [sources.status, sources.list]);
  const source = sources.list.find((s) => s.id === sourceId);
  const listSource = source && source.available && !source.error ? source.id : null;

  // ── filters ──
  const [q, setQ] = useState('');
  const dq = useDebounced(q.trim(), 250);
  const [cwd, setCwd] = useState('');
  const [hideImported, setHideImported] = useState(() => load('sc.import.hideImported', false));
  const list = useSessionList(listSource, dq, cwd);

  // Totals of unfiltered queries keep the rail's counts current.
  const [counts, setCounts] = useState<Record<string, number>>({});
  useEffect(() => {
    if (listSource && list.status === 'ready' && !list.stale && list.key === `${listSource}||`) setCounts((c) => (c[listSource] === list.total ? c : { ...c, [listSource]: list.total }));
  }, [listSource, list.status, list.stale, list.key, list.total]);

  // ── what is already imported (server's word, plus what this dialog just did) ──
  const [localImported, setLocalImported] = useState<Map<string, ID>>(() => new Map());
  const importedOf = useCallback((s: ExternalSession) => localImported.get(keyOf(s)) ?? s.importedAs, [localImported]);
  // Only rows imported before the dialog opened are hidden, so nothing vanishes mid-import.
  const rows = useMemo(() => (hideImported ? list.rows.filter((s) => !s.importedAs) : list.rows), [list.rows, hideImported]);
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  // ── selection ──
  const [selected, setSelected] = useState<Map<string, ExternalSession>>(() => new Map());
  const selRef = useRef(selected);
  selRef.current = selected;
  const anchor = useRef(-1);
  const [cursor, setCursor] = useState(-1);
  const setMany = useCallback((items: ExternalSession[], on: boolean) => {
    setSelected((prev) => {
      const next = new Map(prev);
      for (const s of items) {
        if (on) next.set(keyOf(s), s);
        else next.delete(keyOf(s));
      }
      return next;
    });
  }, []);
  const toggleOne = useCallback((s: ExternalSession) => setMany([s], !selRef.current.has(keyOf(s))), [setMany]);
  const checkedShown = useMemo(() => rows.reduce((n, s) => (selected.has(keyOf(s)) ? n + 1 : n), 0), [rows, selected]);
  const toggleAll = useCallback(() => {
    const r = rowsRef.current;
    setMany(r, !(r.length > 0 && r.every((s) => selRef.current.has(keyOf(s)))));
  }, [setMany]);
  const pickedBySource = useMemo(() => {
    const out: Record<string, number> = {};
    for (const s of selected.values()) out[s.source] = (out[s.source] ?? 0) + 1;
    return out;
  }, [selected]);
  const already = useMemo(() => {
    let n = 0;
    for (const s of selected.values()) if (importedOf(s)) n++;
    return n;
  }, [selected, importedOf]);

  // New results: the cursor starts over.
  useEffect(() => {
    setCursor(-1);
    anchor.current = -1;
  }, [list.gen]);
  // Fewer rows shown (imported ones hidden): keep the cursor and the anchor on a row that exists.
  useEffect(() => {
    setCursor((c) => Math.min(c, rows.length - 1));
    if (anchor.current >= rows.length) anchor.current = -1;
  }, [rows.length]);

  // ── preview ──
  const [preview, setPreview] = useState<ExternalSession | null>(null);
  const [leaving, setLeaving] = useState(false);
  const leaveTimer = useRef(0);
  const openPreview = useCallback((s: ExternalSession) => {
    window.clearTimeout(leaveTimer.current);
    setLeaving(false);
    setPreview(s);
  }, []);
  const closePreview = useCallback(() => {
    window.clearTimeout(leaveTimer.current);
    setLeaving(true);
    leaveTimer.current = window.setTimeout(() => {
      setPreview(null);
      setLeaving(false);
      listRef.current?.focus({ preventScroll: true });
    }, 170);
  }, []);
  useEffect(() => () => window.clearTimeout(leaveTimer.current), []);

  const pickSource = useCallback((id: string) => {
    setSourceId(id);
    save('sc.import.source', id);
    setCwd('');
    setPreview(null);
  }, []);

  // ── destination ──
  const [target, setTarget] = useState<Target>(() => load<Target>('sc.import.target', 'cwd'));
  const [workspaceId, setWorkspaceId] = useState<ID>(() => {
    const st = useStore.getState();
    return projectOf(st.workspaces, activeWorkspaceId(st))?.id ?? topWorkspaces(st.workspaces)[0]?.id ?? '';
  });
  useEffect(() => {
    if (workspaces.length && !workspaces.some((w) => w.id === workspaceId)) setWorkspaceId(workspaces[0].id);
  }, [workspaces, workspaceId]);
  const [duplicate, setDuplicate] = useState(false);

  // ── import run ──
  const run = useImportRun(
    useCallback((done: { key: string; sessionId: ID }[]) => {
      setLocalImported((m) => {
        const next = new Map(m);
        for (const d of done) next.set(d.key, d.sessionId);
        return next;
      });
    }, []),
  );
  const phase: Phase = run.phase;
  const busy = phase.kind === 'running' || phase.kind === 'file';
  const busyRef = useRef(busy);
  busyRef.current = busy;
  // Once a stop is asked for, the dialog may close: the chunk in flight still lands through the event stream.
  const locked = busy && !(phase.kind === 'running' && phase.stopping);
  const result: RunResult | null = phase.kind === 'result' ? phase.result : null;
  const options = () => ({ target, workspaceId: target === 'workspace' ? workspaceId || undefined : undefined, duplicate });
  // The Stop button takes the Import button's place: the second click of a double-click must not stop the run.
  const runStarted = useRef(0);
  const startRun = (items: ExternalSession[]) => {
    runStarted.current = performance.now();
    void run.start(items, options());
  };
  const stopRun = () => {
    if (performance.now() - runStarted.current < 600) return;
    run.stop();
  };
  const startImport = () => {
    const items = [...selected.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    if (items.length) startRun(items);
  };

  // Imported and skipped ones leave the selection; failed and unattempted ones stay for a retry.
  // Interrupted ones leave it too: the host may still import them, and a second run would copy them twice.
  useEffect(() => {
    if (!result || result.file) return;
    const gone = new Set([...result.imported, ...result.skipped, ...result.interrupted].map(keyOf));
    if (gone.size) setSelected((prev) => new Map([...prev].filter(([k]) => !gone.has(k))));
  }, [result]);

  const retryFailed = () => {
    if (!result) return;
    const items = result.failed.map((f) => selRef.current.get(keyOf(f))).filter((s): s is ExternalSession => !!s);
    if (items.length) startRun(items);
  };

  const acceptFiles = (files: FileList | File[]) => {
    if (busy) return;
    const f = checkFile(files, t);
    if (typeof f === 'string') {
      toast(f, 'warn', 5200);
      return;
    }
    void run.startFile(f, { workspaceId: target === 'workspace' ? workspaceId || undefined : undefined, duplicate });
  };

  // ── opening an imported copy ──
  const [opening, setOpening] = useState<ID | null>(null);
  // A copy still on its way must not take over the window once the dialog has closed.
  const openWait = useRef<AbortController | null>(null);
  useEffect(() => () => openWait.current?.abort(), []);
  const open = useCallback(
    async (sessionId: ID) => {
      // Opening closes the dialog: never in the middle of a run.
      if (busyRef.current) return;
      openWait.current?.abort();
      const wait = new AbortController();
      openWait.current = wait;
      setOpening(sessionId);
      const ok = await openWhenReady(sessionId, 4000, wait.signal);
      if (!ok && !wait.signal.aborted) {
        setOpening(null);
        toast(t('imp.openMissing'), 'warn', 5200);
      }
    },
    [t],
  );

  // ── closing, focus, Escape ──
  const close = useCallback(() => actions.modal(null), []);
  const live = useRef({ locked, drill, preview, dragging: false, close, closePreview });
  const [dragging, setDragging] = useState(false);
  live.current = { locked, drill, preview, dragging, close, closePreview };

  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // On phones, focusing the search box would pop the keyboard over the list.
    (useStore.getState().isMobile ? dialogRef.current : (searchRef.current ?? dialogRef.current))?.focus({ preventScroll: true });
    const onFocusIn = (e: FocusEvent) => {
      const el = e.target as HTMLElement;
      const root = dialogRef.current;
      if (!root || root.contains(el) || el.closest?.('.popover, .toasts')) return;
      root.focus({ preventScroll: true });
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // A menu opened from the dialog closes first (it listens for Escape itself).
      if (document.querySelector('.popover')) return;
      e.preventDefault();
      e.stopPropagation();
      const st = live.current;
      if (st.dragging) return setDragging(false);
      if (st.locked) return;
      const search = searchRef.current;
      if (search && document.activeElement === search && search.value) return setQ('');
      if (st.drill && st.preview) return st.closePreview();
      st.close();
    };
    document.addEventListener('focusin', onFocusIn);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('focusin', onFocusIn);
      window.removeEventListener('keydown', onKey, true);
      if (opener?.isConnected) opener.focus({ preventScroll: true });
    };
  }, []);

  const trapTab = (e: React.KeyboardEvent) => {
    if (e.key !== 'Tab') return;
    const root = dialogRef.current;
    if (!root) return;
    const f = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((el) => el.getClientRects().length > 0 && !el.closest('[aria-hidden="true"], [inert]'));
    if (!f.length) return;
    const a = document.activeElement;
    if (e.shiftKey && (a === f[0] || a === root)) {
      e.preventDefault();
      f[f.length - 1].focus();
    } else if (!e.shiftKey && a === f[f.length - 1]) {
      e.preventDefault();
      f[0].focus();
    }
  };

  // Phase changes move the focus to the control that now matters.
  const stopRef = useRef<HTMLButtonElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const lastPhase = useRef(phase.kind);
  useEffect(() => {
    const was = lastPhase.current;
    lastPhase.current = phase.kind;
    if (phase.kind === 'running') stopRef.current?.focus({ preventScroll: true });
    else if (phase.kind === 'result') doneRef.current?.focus({ preventScroll: true });
    else if (phase.kind === 'file') dialogRef.current?.focus({ preventScroll: true });
    else if (was !== 'browse') (listRef.current?.tabIndex === 0 ? listRef.current : dialogRef.current)?.focus({ preventScroll: true });
  }, [phase.kind]);

  // ── keyboard in the list ──
  const onListKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const r = rowsRef.current;
    const n = r.length;
    if (!n || busy) return;
    const mod = e.ctrlKey || e.metaKey;
    const page = Math.max(1, Math.floor((listRef.current?.clientHeight ?? 400) / rowH) - 1);
    const move = (to: number, extend = false) => {
      e.preventDefault();
      const next = clamp(to, 0, n - 1);
      const from = cursor >= 0 && cursor < n ? r[cursor] : undefined;
      if (extend) setMany(from ? [from, r[next]] : [r[next]], true);
      setCursor(next);
      if (!extend) anchor.current = next;
    };
    switch (e.key) {
      case 'ArrowDown':
        return move(cursor + 1, e.shiftKey);
      case 'ArrowUp':
        return move(cursor < 0 ? 0 : cursor - 1, e.shiftKey);
      case 'Home':
        return move(0);
      case 'End':
        return move(n - 1);
      case 'PageDown':
        return move(cursor + page);
      case 'PageUp':
        return move(cursor - page);
      case ' ':
        e.preventDefault();
        if (cursor >= 0 && r[cursor]) {
          toggleOne(r[cursor]);
          anchor.current = cursor;
        }
        return;
      case 'Enter':
        e.preventDefault();
        if (cursor >= 0 && r[cursor]) openPreview(r[cursor]);
        return;
      case '/':
        e.preventDefault();
        searchRef.current?.focus();
        return;
      default:
        if (mod && e.key.toLowerCase() === 'a' && !e.altKey) {
          e.preventDefault();
          setMany(r, true);
        }
    }
  };

  const onRow = useCallback(
    (index: number, how: 'preview' | 'toggle' | 'range') => {
      const r = rowsRef.current;
      const s = r[index];
      if (!s) return;
      setCursor(index);
      if (how === 'preview') openPreview(s);
      else if (how === 'toggle') toggleOne(s);
      else {
        const a = anchor.current >= 0 && anchor.current < r.length ? anchor.current : index;
        const [lo, hi] = a < index ? [a, index] : [index, a];
        setMany(r.slice(lo, hi + 1), !selRef.current.has(keyOf(s)));
      }
      anchor.current = index;
    },
    [openPreview, toggleOne, setMany],
  );

  const onSearchKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if ((e.key === 'ArrowDown' || e.key === 'Enter') && !e.nativeEvent.isComposing && rowsRef.current.length) {
      e.preventDefault();
      setCursor((c) => (c < 0 ? 0 : c));
      listRef.current?.focus({ preventScroll: true });
    }
  };

  // ── intro (phones / narrow windows, where the preview placeholder is not visible) ──
  const [introSeen, setIntroSeen] = useState(() => load('sc.import.introSeen', false));

  // ── drag & drop ──
  const depth = useRef(0);
  const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes('Files');
  const downOnBackdrop = useRef(false);

  // ── list pane body ──
  const clearFilters = () => {
    setQ('');
    setCwd('');
  };
  const fileButton = (
    <Button size="sm" icon={FileUp} onClick={() => fileRef.current?.click()} disabled={busy}>
      {t('imp.importFile')}
    </Button>
  );
  let listBody: React.ReactNode;
  if (sources.status === 'error') listBody = <EmptyState icon={Info} title={t('imp.sourcesError')} text={sources.error} />;
  else if (sources.status === 'ready' && !sources.list.length) listBody = <EmptyState icon={Import} title={t('imp.noSources')} text={t('imp.noSourcesText')}>{fileButton}</EmptyState>;
  else if (source && !source.available)
    listBody = (
      <EmptyState icon={Info} title={t('imp.missing.title', { source: source.label })} text={<PathText text={t('imp.missing.text', { path: '\u0000' })} path={source.location} />}>
        {fileButton}
      </EmptyState>
    );
  else if (source?.error)
    listBody = (
      <EmptyState icon={Info} title={t('imp.sourceError.title', { source: source.label })} text={<span className="imp-break">{source.error}</span>}>
        <Button size="sm" onClick={sources.reload}>
          {t('imp.retry')}
        </Button>
      </EmptyState>
    );
  else
    listBody = (
      <SessionRows
        rows={rows}
        rowH={rowH}
        status={sources.status === 'loading' && !listSource ? 'loading' : list.status}
        stale={list.stale}
        more={list.more}
        moreError={list.moreError}
        hasMore={list.rows.length < list.total}
        gen={list.gen}
        appendedFrom={list.appendedFrom}
        onLoadMore={list.loadMore}
        selected={selected}
        importedOf={importedOf}
        previewKey={preview ? keyOf(preview) : null}
        cursor={cursor}
        onCursor={setCursor}
        onRow={onRow}
        onKey={onListKey}
        onOpen={open}
        listRef={listRef}
        disabled={busy}
        error={
          <EmptyState icon={Info} title={t('imp.error.title')} text={list.error}>
            <Button size="sm" onClick={list.reload}>
              {t('imp.retry')}
            </Button>
          </EmptyState>
        }
        empty={
          dq || cwd ? (
            <EmptyState icon={Info} title={t('imp.noMatch.title')} text={t('imp.noMatch.text')}>
              <Button size="sm" onClick={clearFilters}>
                {t('imp.clearFilters')}
              </Button>
            </EmptyState>
          ) : hideImported && list.rows.length ? (
            <EmptyState icon={Info} title={t('imp.allImported.title')} text={t('imp.allImported.text')}>
              <Button size="sm" onClick={() => setHide(false)}>
                {t('imp.hideImported')}
              </Button>
            </EmptyState>
          ) : (
            <EmptyState icon={Info} title={t('imp.empty.title')} text={<PathText text={t('imp.empty.text', { path: '\u0000' })} path={source?.location ?? ''} />}>
              {fileButton}
            </EmptyState>
          )
        }
      />
    );

  function setHide(v: boolean) {
    setHideImported(v);
    save('sc.import.hideImported', v);
  }

  const showList = sources.status !== 'error' && !(source && (!source.available || source.error));
  const previewSource = preview ? sources.list.find((s) => s.id === preview.source) : undefined;
  const previewPane =
    !drill || preview ? (
      <PreviewPane
        key={drill ? 'drill' : 'pane'}
        session={preview}
        source={previewSource}
        checked={!!preview && selected.has(keyOf(preview))}
        imported={preview ? importedOf(preview) : undefined}
        onToggle={() => preview && toggleOne(preview)}
        onOpen={open}
        onBack={drill ? closePreview : undefined}
        leaving={leaving}
        disabled={busy}
      />
    ) : null;

  return createPortal(
    <div
      className={cx('modal-backdrop imp-backdrop', isMobile && 'mobile')}
      onPointerDown={(e) => (downOnBackdrop.current = e.target === e.currentTarget)}
      onClick={(e) => {
        // Outside clicks only dismiss while there is nothing to lose.
        if (e.target === e.currentTarget && downOnBackdrop.current && !locked && (!selected.size || !!result)) close();
      }}
      onDragEnter={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current++;
        if (!busy) setDragging(true);
      }}
      onDragOver={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = busy ? 'none' : 'copy';
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setDragging(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setDragging(false);
        acceptFiles(e.dataTransfer.files);
      }}
    >
      <div
        ref={dialogRef}
        className={cx('modal imp-modal', isMobile && 'mobile', narrow && !isMobile && 'narrow')}
        role="dialog"
        aria-modal="true"
        aria-labelledby="imp-title"
        tabIndex={-1}
        onKeyDown={trapTab}
      >
        <header className="imp-head">
          <span className="imp-head-icon" aria-hidden="true">
            <Import size={15} strokeWidth={1.9} />
          </span>
          <h1 id="imp-title" className="modal-title grow ellipsis">
            {t('imp.title')}
          </h1>
          {isMobile ? (
            <IconButton icon={FileUp} label={t('imp.importFile')} onClick={() => fileRef.current?.click()} disabled={busy} />
          ) : (
            <Button size="sm" variant="ghost" icon={FileUp} onClick={() => fileRef.current?.click()} disabled={busy}>
              {t('imp.importFile')}
            </Button>
          )}
          <span title={locked ? t('imp.busyClose') : undefined}>
            <IconButton icon={X} label={locked ? t('imp.busyClose') : t('imp.close')} onClick={close} disabled={locked} />
          </span>
          <input
            ref={fileRef}
            type="file"
            hidden
            accept=".jsonl,.json,.zst,application/json"
            onChange={(e) => {
              if (e.target.files?.length) acceptFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </header>

        <div className={cx('imp-body', busy && 'busy', !!result && 'covered')}>
          <div className="imp-panes" inert={!!result}>
          <SourceRail sources={sources} value={sourceId} onChange={pickSource} counts={counts} picked={pickedBySource} chips={isMobile} disabled={busy} />
          <div className="imp-listpane" inert={drill && !!preview && !leaving}>
            {drill && !introSeen ? (
              <div className="imp-intro-note">
                <ShieldCheck size={15} strokeWidth={1.7} />
                <span className="grow">{t('imp.intro')}</span>
                <button
                  type="button"
                  className="imp-link"
                  onClick={() => {
                    setIntroSeen(true);
                    save('sc.import.introSeen', true);
                  }}
                >
                  {t('imp.introDismiss')}
                </button>
              </div>
            ) : null}
            {showList ? (
              <>
                <ListToolbar q={q} onQ={setQ} cwd={cwd} onCwd={setCwd} folders={list.folders} searchRef={searchRef} onSearchKey={onSearchKey} disabled={busy} />
                <ListHeader shown={rows.length} checked={checkedShown} total={list.status === 'ready' ? list.total : 0} hideImported={hideImported} onHideImported={setHide} onToggleAll={toggleAll} disabled={busy || !listSource} />
              </>
            ) : null}
            {listBody}
          </div>
          {previewPane}
          </div>
          {result ? (
            <div className="imp-result-layer">
              <ResultView result={result} onOpen={open} opening={opening} onRetry={result.failed.some((f) => f.source) && !result.file ? retryFailed : undefined} />
            </div>
          ) : null}
        </div>

        <Footer
          phase={phase}
          isMobile={isMobile}
          target={target}
          onTarget={(v) => {
            setTarget(v);
            save('sc.import.target', v);
          }}
          workspaceId={workspaceId}
          onWorkspace={setWorkspaceId}
          duplicate={duplicate}
          onDuplicate={setDuplicate}
          count={selected.size}
          already={already}
          onClear={() => setSelected(new Map())}
          onImport={startImport}
          onStop={stopRun}
          onCancelFile={run.stop}
          onBack={run.reset}
          onDone={close}
          onOpen={open}
          opening={opening}
          stopRef={stopRef}
          doneRef={doneRef}
        />
        {dragging ? (
          <div className="imp-drop" aria-hidden="true">
            <div className="imp-drop-card">
              <Upload size={26} strokeWidth={1.6} />
              <div className="imp-drop-title">{t('imp.drop.title')}</div>
              <div className="imp-drop-text">{t('imp.drop.text')}</div>
            </div>
          </div>
        ) : null}
      </div>
    </div>,
    document.body,
  );
}

/** A sentence with a path in the middle (`\u0000` marks where), the path set in mono and allowed to break. */
function PathText({ text, path }: { text: string; path: string }) {
  const [a, b = ''] = text.split('\u0000');
  return (
    <>
      {a}
      <code className="imp-path">{path}</code>
      {b}
    </>
  );
}

// ───────────────────────────── footer ─────────────────────────────

function Footer(props: {
  phase: Phase;
  isMobile: boolean;
  target: Target;
  onTarget: (v: Target) => void;
  workspaceId: ID;
  onWorkspace: (id: ID) => void;
  duplicate: boolean;
  onDuplicate: (v: boolean) => void;
  count: number;
  already: number;
  onClear: () => void;
  onImport: () => void;
  onStop: () => void;
  onCancelFile: () => void;
  onBack: () => void;
  onDone: () => void;
  onOpen: (id: ID) => void;
  opening: ID | null;
  stopRef: React.RefObject<HTMLButtonElement | null>;
  doneRef: React.RefObject<HTMLButtonElement | null>;
}) {
  const t = useT();
  const allWorkspaces = useStore((s) => s.workspaces);
  // Worktrees are not projects of their own.
  const workspaces = useMemo(() => topWorkspaces(allWorkspaces), [allWorkspaces]);
  const { phase } = props;

  if (phase.kind === 'running') {
    const { done, total, current, stopping } = phase;
    const head = current[0];
    return (
      <footer className="imp-foot" key="running">
        <div className="imp-progress" role="progressbar" aria-valuemin={0} aria-valuemax={total} aria-valuenow={done} aria-label={t('imp.progress.title')}>
          <div className="imp-progress-top">
            <span className="imp-progress-label">{t('imp.progress.title')}</span>
            <span className="imp-progress-count tnum">{t('imp.progress.count', { done: num(done), total: num(total) })}</span>
          </div>
          <div className="imp-bar">
            <span className="imp-bar-next" style={{ transform: `scaleX(${Math.min(1, (done + current.length) / total)})` }} />
            <span className="imp-bar-fill" style={{ transform: `scaleX(${done / total})` }} />
          </div>
          <div className="imp-progress-current ellipsis">
            {stopping ? t('imp.progress.stopping') : head ? `${t('imp.progress.current', { title: titleOf(head) })}${current.length > 1 ? ` +${current.length - 1}` : ''}` : ''}
          </div>
        </div>
        <Button btnRef={props.stopRef} onClick={props.onStop} disabled={stopping}>
          {t('imp.progress.stop')}
        </Button>
      </footer>
    );
  }

  if (phase.kind === 'file')
    return (
      <footer className="imp-foot" key="file">
        <div className="imp-progress" role="progressbar" aria-label={t('imp.progress.file', { name: phase.name })}>
          <div className="imp-progress-top">
            <span className="imp-progress-label ellipsis">{t('imp.progress.file', { name: phase.name })}</span>
            <span className="imp-progress-count tnum">{formatBytes(phase.size)}</span>
          </div>
          <div className="imp-bar indeterminate">
            <span className="imp-bar-fill" />
          </div>
        </div>
        <Button onClick={props.onCancelFile}>{t('common.cancel')}</Button>
      </footer>
    );

  if (phase.kind === 'result') {
    const first = phase.result.imported[0]?.sessionId;
    return (
      <footer className="imp-foot" key="result">
        <Button variant="ghost" onClick={props.onBack}>
          {t('imp.result.back')}
        </Button>
        <span className="grow" />
        {first ? (
          <Button onClick={() => props.onOpen(first)} busy={props.opening === first}>
            {t('imp.result.openFirst')}
          </Button>
        ) : null}
        <Button variant="primary" btnRef={props.doneRef} onClick={props.onDone}>
          {t('imp.result.finish')}
        </Button>
      </footer>
    );
  }

  const n = props.count;
  const noWs = props.target === 'workspace' && !workspaces.some((w) => w.id === props.workspaceId);
  const summary = n ? `${plural('imp.summary.selected', n)}${props.already ? ` · ${plural('imp.summary.already', props.already)}` : ''}` : t('imp.summary.none');
  const summaryTip = props.already ? (props.duplicate ? t('imp.summary.againHint') : t('imp.summary.skipHint')) : undefined;
  return (
    <footer className="imp-foot" key="browse">
      <div className="imp-target">
        {!props.isMobile ? <span className="imp-target-label">{t('imp.target.label')}</span> : null}
        <Segmented<Target>
          value={props.target}
          onChange={props.onTarget}
          options={[
            { value: 'cwd', label: t('imp.target.cwd') },
            { value: 'workspace', label: t('imp.target.workspace') },
          ]}
        />
        {props.target === 'workspace' ? (
          <select className="select imp-ws" value={workspaces.some((w) => w.id === props.workspaceId) ? props.workspaceId : ''} onChange={(e) => props.onWorkspace(e.target.value)} aria-label={t('imp.target.pick')} disabled={!workspaces.length}>
            {!workspaces.length ? <option value="">{t('imp.target.noWorkspaces')}</option> : null}
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        ) : !props.isMobile ? (
          <span className="imp-target-hint" title={t('imp.target.cwdHint')} aria-label={t('imp.target.cwdHint')} tabIndex={0} role="note">
            <Info size={14} strokeWidth={1.8} />
          </span>
        ) : null}
      </div>
      <div className="imp-foot-end">
        <MoreMenu duplicate={props.duplicate} onDuplicate={props.onDuplicate} />
        <div className={cx('imp-summary', !n && 'none')} title={summaryTip} aria-live="polite">
          <span className="ellipsis">{summary}</span>
          {n ? <IconButton icon={X} size="sm" label={t('imp.selectNone')} onClick={props.onClear} className="imp-summary-clear" /> : null}
        </div>
        <Button variant="primary" onClick={props.onImport} disabled={!n || noWs} className="imp-go">
          {n ? t('imp.importN', { n: num(n) }) : t('imp.import')}
        </Button>
      </div>
    </footer>
  );
}

function MoreMenu({ duplicate, onDuplicate }: { duplicate: boolean; onDuplicate: (v: boolean) => void }) {
  const t = useT();
  return (
    <Dropdown
      placement="top-start"
      width={320}
      className="imp-more-pop"
      items={() => (
        <div className="popover-scroll imp-more">
          <button type="button" role="checkbox" aria-checked={duplicate} className="imp-more-opt" onClick={() => onDuplicate(!duplicate)} autoFocus>
            <CheckMark checked={duplicate} />
            <span className="imp-more-text">
              <span>{t('imp.duplicate')}</span>
              <span className="hint">{t('imp.duplicateHint')}</span>
            </span>
          </button>
        </div>
      )}
    >
      {({ ref, open, toggle }) => (
        <button ref={ref} type="button" className={cx('btn ghost sm imp-more-btn', duplicate && 'on', open && 'open')} onClick={toggle} aria-expanded={open} aria-haspopup="dialog" title={t('imp.moreOptions')}>
          {duplicate ? <span className="imp-more-dot" aria-hidden="true" /> : null}
          {t('imp.more')}
          <ChevronUp className="imp-caret" size={13} strokeWidth={2} />
        </button>
      )}
    </Dropdown>
  );
}
