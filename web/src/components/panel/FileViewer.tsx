import '../../i18n/panel.ts';
import '../../styles/panel.css';
import { ArrowLeft, BookOpen, Check, Code, Copy, ExternalLink, FileX, Pencil, RotateCw, Save, TriangleAlert } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Workspace } from '../../../../shared/types.ts';
import { ApiError, api } from '../../api.ts';
import type { FileContent } from '../../api.ts';
import { escapeHtml, highlightLines } from '../../highlight.ts';
import { intlLocale, useT } from '../../i18n/index.ts';
import { actions, reportError, toast, useStore } from '../../store.ts';
import { Button, EmptyState, IconButton, Spinner } from '../../ui.tsx';
import { registerUnsaved } from '../../unsaved.ts';
import { copyText, cx, extOf, langOf } from '../../util.ts';
import { Markdown } from '../Markdown.tsx';
import { FileGlyph, formatSize, modKey, splitName } from './common.tsx';
import { restoreLineEndings } from './files.ts';

const lf = (s: string) => s.replace(/\r\n?/g, '\n');

/** The server read the file as text but it is not valid UTF-8 (`lossy`). */
const isLossy = (f: FileContent | null) => f?.kind === 'text' && !!f.lossy;

/** Display width of a line in `ch`: tabs count 4, East-Asian wide characters 2. */
function widthOf(line: string): number {
  let w = 0;
  for (let i = 0; i < line.length; i++) {
    const code = line.charCodeAt(i);
    if (code === 9) w += 4 - (w % 4);
    else if (code >= 0x1100 && (code <= 0x115f || (code >= 0x2e80 && code <= 0xa4cf) || (code >= 0xac00 && code <= 0xd7a3) || (code >= 0xf900 && code <= 0xfaff) || (code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff60) || (code >= 0xffe0 && code <= 0xffe6))) w += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      w += 2;
      i++;
    } else w += 1;
  }
  return w;
}

function detectIndent(text: string): string {
  let tabs = 0;
  let two = 0;
  let four = 0;
  for (const l of text.split('\n', 3000)) {
    if (l.startsWith('\t')) tabs++;
    else {
      const m = /^( +)\S/.exec(l);
      if (m) {
        if (m[1].length % 4 === 0) four++;
        else if (m[1].length % 2 === 0) two++;
      }
    }
  }
  if (tabs > two + four) return '\t';
  return two > 0 || four === 0 ? '  ' : '    ';
}

function insertText(ta: HTMLTextAreaElement, text: string): void {
  ta.focus();
  // execCommand keeps the native undo stack; fall back where it is gone.
  if (!document.execCommand('insertText', false, text)) {
    ta.setRangeText(text, ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

// ───────────────────────────── virtualised, highlighted code ─────────────────────────────

const OVERSCAN = 40;

export const CodeView = memo(function CodeView({ text, lang }: { text: string; lang: string }) {
  const { html, cols } = useMemo(() => {
    let src = lf(text);
    if (src.endsWith('\n')) src = src.slice(0, -1);
    const lines = src.split('\n');
    const out = lang ? highlightLines(src, lang) : lines.map(escapeHtml);
    let max = 0;
    for (const l of lines) {
      if (l.length * 2 < max) continue;
      const w = widthOf(l);
      if (w > max) max = w;
    }
    return { html: out, cols: max };
  }, [text, lang]);
  const n = html.length;
  const ref = useRef<HTMLDivElement>(null);
  const probe = useRef<HTMLSpanElement>(null);
  const [lh, setLh] = useState(20);
  const [win, setWin] = useState({ a: 0, b: Math.min(n, 120) });

  const update = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const first = Math.floor(el.scrollTop / lh);
    const a = Math.max(0, Math.floor((first - OVERSCAN / 2) / 20) * 20);
    const b = Math.min(n, first + Math.ceil(el.clientHeight / lh) + OVERSCAN);
    setWin((w) => (w.a === a && w.b === b ? w : { a, b }));
  }, [lh, n]);

  useLayoutEffect(() => {
    const h = probe.current?.getBoundingClientRect().height;
    if (h && Math.abs(h - lh) > 0.5) setLh(Math.round(h));
    update();
    const ro = new ResizeObserver(update);
    if (ref.current) ro.observe(ref.current);
    return () => ro.disconnect();
  }, [lh, update]);

  const rows = [];
  for (let i = win.a; i < win.b; i++)
    rows.push(
      <div key={i} className="fv-line" style={{ top: 6 + i * lh, height: lh }}>
        <span className="fv-ln">{i + 1}</span>
        <span className="fv-src" dangerouslySetInnerHTML={{ __html: html[i] || ' ' }} />
      </div>,
    );
  return (
    <div className="fv-code" ref={ref} onScroll={update} style={{ ['--gut' as string]: `${String(n).length + 3}ch` }}>
      <span className="fv-probe" ref={probe} aria-hidden>
        0
      </span>
      <div className="fv-sizer" style={{ height: n * lh + 30, width: `calc(${cols}ch + var(--gut) + 36px)` }}>
        {rows}
      </div>
    </div>
  );
});

// ───────────────────────────── viewer ─────────────────────────────

export function FileViewer({ ws, path }: { ws: Workspace; path: string }) {
  const t = useT();
  const { name, dir } = splitName(path);
  const ext = extOf(path);
  const isMd = ['md', 'mdx', 'markdown'].includes(ext);
  const isSvg = ext === 'svg';
  const fsVersion = useStore((s) => s.fsVersion[ws.id] ?? 0);

  const [file, setFile] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState<'changed' | 'missing' | 'unavailable' | null>(null);
  const [savedAt, setSavedAt] = useState(0);
  const [reloading, setReloading] = useState(false);
  const [preview, setPreview] = useState(isMd || isSvg);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);

  const text = file?.kind === 'text' ? lf(file.content ?? '') : '';
  // Not valid UTF-8: the text carries replacement characters, so saving it would destroy the file.
  const lossy = isLossy(file);
  const dirty = draft !== null && draft !== text;
  const fileRef = useRef(file);
  fileRef.current = file;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const readSeq = useRef(0);

  // Navigation that would unmount the viewer asks first while there are unsaved edits.
  useEffect(() => {
    if (!dirty) return;
    return registerUnsaved(() => dirtyRef.current);
  }, [dirty]);

  const fetchFile = useCallback(
    async (quiet: boolean, discardDraft?: string | null) => {
      const request = ++readSeq.current;
      try {
        const f = await api.file(ws.id, path);
        if (request !== readSeq.current) return;
        const cur = fileRef.current;
        if (quiet && cur && cur.mtime === f.mtime && cur.kind === f.kind && cur.content === f.content) {
          setError(null);
          setConflict(null);
          return;
        }
        // A reload may only discard the exact draft for which the user confirmed the action.
        if (dirtyRef.current && draftRef.current !== discardDraft) {
          setConflict('changed');
          return;
        }
        setFile(f);
        setError(null);
        setConflict(null);
        setDraft(null);
      } catch (e) {
        if (request !== readSeq.current) return;
        const missing = e instanceof ApiError && e.status === 404;
        if (dirtyRef.current) {
          // A failed reload must leave the editor, navigation guard and draft intact.
          setConflict(missing ? 'missing' : 'unavailable');
        } else if (!quiet || missing) setError(e instanceof Error ? e.message : String(e));
      }
    },
    [ws.id, path],
  );

  useEffect(() => {
    void fetchFile(false);
    return () => { readSeq.current++; };
  }, [fetchFile]);

  const firstFs = useRef(fsVersion);
  useEffect(() => {
    if (fsVersion === firstFs.current) return;
    const id = window.setTimeout(() => void fetchFile(true), 250);
    return () => window.clearTimeout(id);
  }, [fsVersion, fetchFile]);

  const indent = useMemo(() => detectIndent(text), [text]);

  const save = useCallback(
    async (force = false) => {
      const f = fileRef.current;
      if (!f || draft === null || saving || reloading || isLossy(f) || (conflict && !force)) return;
      setSaving(true);
      readSeq.current++;
      try {
        const content = restoreLineEndings(f.content ?? '', draft);
        const r = await api.saveFile(ws.id, path, content, force ? undefined : f.mtime);
        readSeq.current++;
        setFile({ ...f, content, mtime: r.mtime, size: new Blob([content]).size });
        // Keep what was typed while the request was out: only the saved text stops being a draft.
        setDraft((d) => (d === draft ? null : d));
        setConflict(null);
        setError(null);
        setSavedAt(Date.now());
      } catch (e) {
        if (e instanceof ApiError && e.code === 'NOT_UTF8') toast(t('files.notUtf8'), 'error', 6000);
        else if (e instanceof ApiError && e.status === 409) setConflict('changed');
        else reportError(e);
      } finally {
        setSaving(false);
      }
    },
    [draft, saving, reloading, conflict, ws.id, path, t],
  );

  const reload = () => {
    if (saving || reloading) return;
    const refresh = async () => {
      setReloading(true);
      await fetchFile(false, draft);
      setReloading(false);
    };
    if (!dirty) return void refresh();
    actions.confirm({ title: t('files.discardTitle'), message: t('files.discardText', { name }), confirmLabel: t('files.reloadShort'), danger: true, onConfirm: refresh });
  };

  // Ctrl/⌘+S while this file has edits.
  useEffect(() => {
    if (!editing && !dirty) return;
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void save();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [editing, dirty, save]);

  // The "Saved" note fades by itself.
  useEffect(() => {
    if (!savedAt) return;
    const id = window.setTimeout(() => setSavedAt(0), 1800);
    return () => window.clearTimeout(id);
  }, [savedAt]);

  const guard = (fn: () => void) => {
    if (!dirtyRef.current) return fn();
    const discard = () => {
      // Discarded here: the navigation that follows must not ask a second time.
      dirtyRef.current = false;
      setDraft(null);
      fn();
    };
    actions.confirm({ title: t('files.discardTitle'), message: t('files.discardText', { name }), confirmLabel: t('files.discard'), danger: true, onConfirm: discard });
  };

  const onEditorKey = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      setEditing(false);
      return;
    }
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return;
    e.preventDefault();
    const ta = e.currentTarget;
    const { selectionStart: s, selectionEnd: en, value } = ta;
    if (!e.shiftKey && s === en) {
      insertText(ta, indent);
      return;
    }
    // Indent / outdent every line touched by the selection.
    const start = value.lastIndexOf('\n', s - 1) + 1;
    const end = en > s && value[en - 1] === '\n' ? en - 1 : en;
    const lines = value.slice(start, end).split('\n');
    const strip = new RegExp(`^(\\t| {1,${indent === '\t' ? 4 : indent.length}})`);
    const next = lines.map((l) => (e.shiftKey ? l.replace(strip, '') : indent + l)).join('\n');
    ta.setSelectionRange(start, end);
    insertText(ta, next);
    if (s !== en) ta.setSelectionRange(start, start + next.length);
  };

  const kind = file?.kind;
  const canEdit = kind === 'text' && !lossy;
  const lang = langOf(path);
  const shownText = draft ?? text;
  const lineCount = shownText ? shownText.split('\n').length - (shownText.endsWith('\n') ? 1 : 0) : 0;
  const raw = api.rawUrl(ws.id, path);

  let body: React.ReactNode;
  if (error && !dirty)
    body = (
      <EmptyState icon={FileX} title={t('files.openError')} text={error}>
        <Button size="sm" icon={RotateCw} onClick={reload}>
          {t('common.retry')}
        </Button>
      </EmptyState>
    );
  else if (!file)
    body = (
      <div className="fv-loading">
        <Spinner />
      </div>
    );
  else if (kind === 'image')
    body = (
      <div className="fv-image">
        <img src={`${raw}&v=${Math.round(file.mtime)}`} alt={name} onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
      </div>
    );
  else if (kind === 'binary' || kind === 'too_large')
    body = (
      <EmptyState icon={FileX} title={t(kind === 'binary' ? 'files.binary' : 'files.tooLarge')} text={t(kind === 'binary' ? 'files.binaryText' : 'files.tooLargeText', { size: formatSize(file.size) })}>
        <a className="btn sm" href={raw} target="_blank" rel="noreferrer">
          <ExternalLink size={14} strokeWidth={1.9} />
          {t('files.openRaw')}
        </a>
      </EmptyState>
    );
  else if (editing && canEdit)
    body = (
      <textarea
        ref={taRef}
        className="fv-edit"
        value={shownText}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={onEditorKey}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        wrap="off"
        autoFocus
        aria-label={name}
      />
    );
  else if (!shownText)
    body = (
      <EmptyState title={t('files.emptyFile')}>
        <Button size="sm" icon={Pencil} onClick={() => setEditing(true)}>
          {t('files.edit')}
        </Button>
      </EmptyState>
    );
  else if (preview && isMd)
    body = (
      <div className="fv-md">
        <Markdown text={shownText} />
      </div>
    );
  else if (preview && isSvg)
    body = (
      <div className="fv-image">
        <img src={`${raw}&v=${Math.round(file.mtime)}`} alt={name} />
      </div>
    );
  else body = <CodeView text={shownText} lang={lang} />;

  return (
    <div className="fv">
      <div className="fv-head">
        <IconButton icon={ArrowLeft} label={t('common.back')} onClick={() => guard(() => actions.openFile(null))} />
        <FileGlyph name={name} />
        <div className="fv-title grow" title={path}>
          <span className="fv-name ellipsis">{name}</span>
          {dir ? <span className="fv-dir ellipsis">{dir}</span> : null}
        </div>
        {dirty ? <span className="fv-dirty" title={t('files.unsaved')} aria-label={t('files.unsaved')} /> : null}
        {savedAt ? (
          <span className="fv-saved">
            <Check size={13} strokeWidth={2.2} />
            {t('files.saved')}
          </span>
        ) : null}
        <div className="fv-actions">
          <IconButton
            size="sm"
            icon={Copy}
            label={t('files.copyPath')}
            onClick={async () => {
              if (await copyText(path)) toast(t('files.pathCopied'), 'success', 1800);
            }}
          />
          {(isMd || isSvg) && kind === 'text' && !(editing && canEdit) ? <IconButton size="sm" icon={preview ? Code : BookOpen} label={t(preview ? 'files.source' : 'files.preview')} onClick={() => setPreview(!preview)} /> : null}
          {canEdit ? <IconButton size="sm" icon={Pencil} active={editing} label={t(editing ? 'files.stopEdit' : 'files.edit')} onClick={() => setEditing(!editing)} /> : null}
          {dirty ? <IconButton size="sm" icon={Save} className="fv-save" label={t('files.save', { key: `${modKey}+S` })} disabled={saving || reloading || !!conflict} onClick={() => void save()} /> : null}
          <IconButton size="sm" icon={RotateCw} className={cx(reloading && 'spinning')} label={t('files.reload')} disabled={saving || reloading} onClick={reload} />
        </div>
      </div>
      {conflict ? (
        <div className="fv-conflict" role="alert">
          <TriangleAlert size={14} strokeWidth={1.9} />
          <span className="grow">{t(conflict === 'missing' ? 'files.missingDraft' : conflict === 'unavailable' ? 'files.unavailableDraft' : 'files.conflict')}</span>
          <Button size="sm" variant="ghost" disabled={saving || reloading} onClick={reload}>
            {t('files.reloadShort')}
          </Button>
          {conflict !== 'unavailable' && dirty ? (
            <Button size="sm" variant="danger" busy={saving} disabled={reloading} onClick={() => void save(true)}>
              {t(conflict === 'missing' ? 'files.recreate' : 'files.overwrite')}
            </Button>
          ) : null}
        </div>
      ) : null}
      {lossy ? (
        <div className="fv-conflict" role="note">
          <TriangleAlert size={14} strokeWidth={1.9} />
          <span className="grow">{t('files.notUtf8')}</span>
        </div>
      ) : null}
      <div className={cx('fv-body', file && 'ready')} key={`${editing}-${preview}-${!!file}`}>
        {body}
      </div>
      {file ? (
        <div className="fv-foot tnum">
          {kind === 'text' ? <span>{lineCount === 1 ? t('files.line') : t('files.lines', { n: lineCount.toLocaleString(intlLocale()) })}</span> : null}
          {kind === 'image' && dims ? <span>{t('files.imageInfo', { w: dims.w, h: dims.h, size: formatSize(file.size) })}</span> : <span>{formatSize(file.size)}</span>}
          {kind === 'text' && lang ? <span className="fv-lang">{lang}</span> : null}
          {editing && canEdit ? <span className="fv-indent">{indent === '\t' ? 'Tab' : `${indent.length} sp`}</span> : null}
        </div>
      ) : null}
    </div>
  );
}
