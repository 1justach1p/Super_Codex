import { BookOpen, Code, Copy, Download, ExternalLink, Eye, FileX, FolderOpen, PanelRight } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Workspace } from '../../../shared/types.ts';
import '../i18n/fileref.ts';
import '../i18n/panel.ts';
import { ApiError, api } from '../api.ts';
import type { FileContent } from '../api.ts';
import { decodePath, isAbsolutePath, locate, stripLine } from '../filepath.ts';
import { useT } from '../i18n/index.ts';
import { actions, toast, useActiveWorkspace, useStore } from '../store.ts';
import { Button, EmptyState, IconButton, MenuList, Modal, Popover, Spinner } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { basename, copyText, cx, extOf, langOf } from '../util.ts';
import { Markdown } from './Markdown.tsx';
import { CodeView } from './panel/FileViewer.tsx';
import { FileGlyph, formatSize } from './panel/common.tsx';

// A file the conversation refers to — an attachment of a message, a link to a file in an answer —
// as Claude Code treats one: a click opens it (in the file panel when it is in the workspace,
// else in a preview over the conversation), and a right-click offers to open it with its app,
// show it in its folder or copy its path.

type T = ReturnType<typeof useT>;

export interface HostFile {
  /** As the conversation has it: absolute, `~/…`, `file://…`, or relative to the workspace. */
  path: string;
  /** Shown name (the path's last part by default). */
  name?: string;
  /** Where its bytes are served (an attachment's URL): for pictures and downloads. */
  url?: string;
  size?: number;
  /** An attachment: opened in the preview, never in the workspace's file panel. */
  attachment?: boolean;
}

const MD = new Set(['md', 'mdx', 'markdown']);

function copyPath(p: string, t: T): void {
  void copyText(p).then((ok) => ok && toast(t('fileref.pathCopied'), 'success', 1800));
}

async function openWithApp(p: string, t: T): Promise<void> {
  const why = await window.scDesktop?.openPath?.(p);
  if (!why) return;
  toast(why === 'missing' ? t('fileref.missing') : why === 'runnable' ? t('fileref.runnable') : t('fileref.cannotOpen', { reason: why }), 'warn', 5000);
}

function download(url: string, name: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/** What can be done with a file from here (the right-click menu, the preview's header). */
function fileActions(file: HostFile, ws: Workspace | undefined, t: T, preview: (() => void) | null) {
  // An attachment without a path on the host has nothing to copy, reveal or open with an app.
  const { abs, rel } = file.path ? locate(file.path, ws?.path) : { abs: '', rel: null };
  const name = file.name || basename(abs);
  // The shell opens and reveals files only on the computer the server runs on.
  const desk = useStore.getState().local ? window.scDesktop : undefined;
  const panel = !file.attachment && rel !== null && ws ? () => actions.openFile(rel) : null;
  return {
    abs,
    rel,
    name,
    panel,
    preview,
    openApp: desk?.openPath && isAbsolutePath(abs) ? () => void openWithApp(abs, t) : null,
    reveal: desk && isAbsolutePath(abs) ? () => desk.showInFolder(abs) : null,
    copy: abs ? () => copyPath(abs, t) : null,
    copyRel: rel && rel !== abs ? () => copyPath(rel, t) : null,
    download: file.url ? () => download(file.url!, name) : null,
  };
}

function menuOf(a: ReturnType<typeof fileActions>, t: T): MenuEntry[] {
  const out: MenuEntry[] = [];
  if (a.panel) out.push({ label: t('fileref.openPanel'), icon: PanelRight, onClick: a.panel });
  if (a.preview) out.push({ label: t('fileref.preview'), icon: Eye, onClick: a.preview });
  if (a.openApp) out.push({ label: t('fileref.openDefault'), icon: ExternalLink, onClick: a.openApp });
  if (a.reveal) out.push({ label: t('fileref.showInFolder'), icon: FolderOpen, onClick: a.reveal });
  if (out.length && (a.copy || a.download)) out.push({ type: 'sep' });
  if (a.copy) out.push({ label: t('fileref.copyPath'), icon: Copy, onClick: a.copy });
  if (a.copyRel) out.push({ label: t('fileref.copyRelPath'), icon: Copy, onClick: a.copyRel });
  if (a.download) out.push({ label: t('fileref.download'), icon: Download, onClick: a.download });
  return out;
}

/**
 * Click and right-click for something that stands for a file: the click opens it (the file panel
 * for a workspace file, else the preview), the right-click shows the menu at the element.
 */
export function useFileRef(file: HostFile) {
  const t = useT();
  const ws = useActiveWorkspace();
  const anchor = useRef<HTMLElement | null>(null);
  const [menu, setMenu] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const acts = fileActions(file, ws, t, () => setPreviewing(true));
  const open = () => (acts.panel ? acts.panel() : setPreviewing(true));
  const props = {
    title: acts.abs || acts.name,
    onClick: (e: React.MouseEvent) => {
      // Selecting the text of a link is not a click on it.
      if (window.getSelection()?.isCollapsed === false && (e.currentTarget as HTMLElement).contains(window.getSelection()!.anchorNode)) return;
      e.preventDefault();
      e.stopPropagation();
      open();
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      e.preventDefault();
      open();
    },
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setMenu(true);
    },
  };
  const layer = (
    <>
      <Popover open={menu} onClose={() => setMenu(false)} anchor={anchor} placement="bottom-start" noSheet>
        <MenuList items={menuOf(acts, t)} onClose={() => setMenu(false)} />
      </Popover>
      {previewing ? <FilePreview file={file} onClose={() => setPreviewing(false)} /> : null}
    </>
  );
  return { anchor, props, layer, name: acts.name };
}

/** An attached file in a message, as a chip: a click previews it, a right-click offers the rest. */
export function FileChip({ file, children, className }: { file: HostFile; children?: ReactNode; className?: string }) {
  const { anchor, props, layer, name } = useFileRef({ ...file, attachment: true });
  return (
    <>
      <span ref={anchor} role="button" tabIndex={0} className={cx('attach-chip file-chip', className)} {...props}>
        <FileGlyph name={name} size={13} />
        <span className="ellipsis">{name}</span>
        {children}
      </span>
      {layer}
    </>
  );
}

/** A link in an answer that points at a file on the host (`[a.ts](src/a.ts:12)`). */
export function FileLink({ href, children, code }: { href: string; children: ReactNode; code?: boolean }) {
  const path = stripLine(decodePath(href));
  const { anchor, props, layer } = useFileRef({ path });
  return (
    <>
      {code ? (
        <code ref={anchor} className="md-fileref" role="link" tabIndex={0} {...props}>
          {children}
        </code>
      ) : (
        <a ref={anchor as React.RefObject<HTMLAnchorElement | null>} className="md-filelink" role="link" tabIndex={0} {...props}>
          {children}
        </a>
      )}
      {layer}
    </>
  );
}

// ───────────────────────────── preview ─────────────────────────────

/** A file's content from a URL, judged as the server judges a file it reads (`fsapi.readFile`). */
async function fetchContent(url: string): Promise<FileContent> {
  const res = await fetch(url);
  if (!res.ok) throw new ApiError(res.status, res.statusText);
  const buf = new Uint8Array(await res.arrayBuffer());
  const base = { path: '', size: buf.length, mtime: 0 };
  if (/^image\//.test(res.headers.get('content-type') ?? '')) return { ...base, kind: 'image' };
  if (buf.length > 2_000_000) return { ...base, kind: 'too_large' };
  if (buf.subarray(0, 8192).includes(0)) return { ...base, kind: 'binary' };
  return { ...base, kind: 'text', content: new TextDecoder().decode(buf) };
}

function why(e: unknown, t: T): string {
  if (e instanceof ApiError) {
    if (e.status === 404) return t('fileref.missing');
    if (e.code === 'OUTSIDE_WORKSPACES') return t('fileref.outside');
  }
  return e instanceof Error ? e.message : String(e);
}

/**
 * A file looked at without leaving the conversation: a window over it, as Claude Code previews an
 * attachment — Markdown rendered (or its source), code highlighted, a picture shown; anything
 * else can be opened with its app or shown in its folder.
 */
export function FilePreview({ file, onClose }: { file: HostFile; onClose: () => void }) {
  const t = useT();
  const ws = useActiveWorkspace();
  const acts = fileActions(file, ws, t, null);
  const { abs, name } = acts;
  const ext = extOf(name);
  const [data, setData] = useState<FileContent | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rendered, setRendered] = useState(true);

  useEffect(() => {
    let alive = true;
    setData(null);
    setError(null);
    // An attachment without a path on the host is read from where it is served.
    const load = file.path ? api.hostFile(file.path, ws?.id) : file.url ? fetchContent(file.url) : Promise.reject(new ApiError(404, 'Not found'));
    load.then((d) => alive && setData(d)).catch((e) => alive && setError(why(e, t)));
    return () => {
      alive = false;
    };
  }, [file.path, file.url, ws?.id]);

  const isMd = MD.has(ext);
  const size = data?.size ?? file.size;
  const tools: { icon: LucideIcon; label: string; onClick: () => void; active?: boolean }[] = [
    ...(isMd && data?.kind === 'text' ? [{ icon: rendered ? Code : BookOpen, label: t(rendered ? 'files.source' : 'files.preview'), onClick: () => setRendered((r) => !r) }] : []),
    ...(acts.panel ? [{ icon: PanelRight, label: t('fileref.openPanel'), onClick: () => (onClose(), acts.panel!()) }] : []),
    ...(acts.openApp ? [{ icon: ExternalLink, label: t('fileref.openDefault'), onClick: acts.openApp }] : []),
    ...(acts.reveal ? [{ icon: FolderOpen, label: t('fileref.showInFolder'), onClick: acts.reveal }] : []),
    ...(acts.copy ? [{ icon: Copy, label: t('fileref.copyPath'), onClick: acts.copy }] : []),
    ...(acts.download ? [{ icon: Download, label: t('fileref.download'), onClick: acts.download }] : []),
  ];

  let body: ReactNode;
  if (error) body = <EmptyState icon={FileX} title={t('files.openError')} text={error} />;
  else if (!data)
    body = (
      <div className="fv-loading">
        <Spinner />
      </div>
    );
  else if (data.kind === 'image') {
    const src = file.url ?? `/api/media?${new URLSearchParams({ path: file.path, ...(ws ? { ws: ws.id } : {}) })}`;
    body = (
      <div className="fv-image">
        <img src={src} alt={name} />
      </div>
    );
  } else if (data.kind === 'binary' || data.kind === 'too_large')
    body = (
      <EmptyState icon={FileX} title={t('fileref.noPreview')} text={`${t(data.kind === 'binary' ? 'files.binaryText' : 'files.tooLargeText', { size: formatSize(data.size) })} ${acts.openApp || acts.reveal ? t('fileref.noPreviewText') : ''}`}>
        <div className="fp-actions">
          {acts.openApp ? (
            <Button size="sm" variant="primary" icon={ExternalLink} onClick={acts.openApp}>
              {t('fileref.openDefault')}
            </Button>
          ) : null}
          {acts.reveal ? (
            <Button size="sm" icon={FolderOpen} onClick={acts.reveal}>
              {t('fileref.showInFolder')}
            </Button>
          ) : null}
          {acts.download ? (
            <Button size="sm" icon={Download} onClick={acts.download}>
              {t('fileref.download')}
            </Button>
          ) : null}
        </div>
      </EmptyState>
    );
  else if (!data.content) body = <EmptyState title={t('files.emptyFile')} />;
  else if (isMd && rendered)
    body = (
      <div className="fv-md">
        <Markdown text={data.content} />
      </div>
    );
  else body = <CodeView text={data.content} lang={langOf(name)} />;

  return (
    <Modal
      className="fp-modal"
      onClose={onClose}
      title={
        <span className="fp-title" title={abs || name}>
          <FileGlyph name={name} size={15} />
          <span className="ellipsis">{name}</span>
          {size !== undefined ? <span className="fp-size tnum">{formatSize(size)}</span> : null}
        </span>
      }
      headerExtra={tools.map((x) => (
        <IconButton key={x.label} icon={x.icon} label={x.label} onClick={x.onClick} />
      ))}
      bare
    >
      <div className="fp-body">{body}</div>
    </Modal>
  );
}
