import { AudioLines, Copy, Download, Ellipsis, FolderOpen, Pause, Play } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import '../i18n/media.ts';
import { useT } from '../i18n/index.ts';
import { toast, useActiveWorkspace, useStore } from '../store.ts';
import { Dropdown, IconButton, Modal } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { copyText, cx } from '../util.ts';

// Media a message points at — `![停顿衔接修订版](I:/…/window_light_complete.ogg)`, a clip, a
// chart the agent drew — shown in place, as Codex does: a player card for sound, a player for
// video, the picture itself. The files are on the host; /api/media streams them with byte ranges
// so a player can seek.

const AUDIO = new Set(['mp3', 'ogg', 'oga', 'opus', 'wav', 'flac', 'm4a', 'aac', 'weba']);
const VIDEO = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);
const IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp']);

export type MediaKind = 'audio' | 'video' | 'image';

/** A path on the host (absolute, `file://`, `~/…` or workspace-relative), not a web address. */
export function isHostPath(href: string): boolean {
  return !!href && !/^(?:https?:|mailto:|data:|blob:|#|\/\/)/i.test(href) && !otherMachine(href);
}

/**
 * A path that names another machine or a device namespace: `\\host\share`, `//host`, `\\?\…`,
 * `file://host/…`, `file:////host/…`. Never fetched by itself: opening it, Windows would sign
 * in to that host with the user's credentials.
 */
function otherMachine(href: string): boolean {
  const p = decodePath(href).trim().replace(/^file:/i, '');
  // Two separators lead a UNC path; `file:///C:/…` and `file:///home/…` are this machine.
  return /^[\\/]{2}/.test(p) && !/^\/\/\/(?![\\/])/.test(p);
}

function extOf(href: string): string {
  const clean = href.split(/[?#]/)[0];
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(clean);
  return m ? m[1].toLowerCase() : '';
}

export function mediaKind(href: string): MediaKind | undefined {
  if (!isHostPath(href)) return undefined;
  const ext = extOf(href);
  return AUDIO.has(ext) ? 'audio' : VIDEO.has(ext) ? 'video' : IMAGE.has(ext) ? 'image' : undefined;
}

function decodePath(href: string): string {
  try {
    return decodeURI(href);
  } catch {
    return href;
  }
}

/** The file's path on the host, as far as the page can tell (for "show in folder" and "copy path"). */
function hostPath(href: string, root: string | undefined): string {
  const p = decodePath(href).replace(/^file:\/\/\/?/i, '');
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('~') || !root) return p;
  return `${root.replace(/[\\/]+$/, '')}/${p.replace(/^\.\//, '')}`;
}

const nameOf = (p: string) => p.split(/[\\/]/).pop() || p;

function fmt(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '–:––';
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`;
}

/** Only one thing plays at a time, as in any player. */
let playing: HTMLMediaElement | null = null;
function claim(el: HTMLMediaElement): void {
  if (playing && playing !== el) playing.pause();
  playing = el;
}

/** Why the server would not hand the file over, in the reader's words. */
async function whyNot(url: string, t: ReturnType<typeof useT>, ext: string): Promise<string> {
  try {
    const res = await fetch(url, { headers: { range: 'bytes=0-0' } });
    if (res.ok) return t('media.unsupported', { ext: ext.toUpperCase() });
    const body = (await res.json().catch(() => ({}))) as { code?: string };
    if (res.status === 404) return t('media.missing');
    if (body.code === 'OUTSIDE_WORKSPACES') return t('media.outside');
    return t('media.cannotOpen');
  } catch {
    return t('media.cannotOpen');
  }
}

function useMediaSource(href: string) {
  const ws = useActiveWorkspace();
  const url = `/api/media?${new URLSearchParams({ path: decodePath(href), ...(ws ? { ws: ws.id } : {}) })}`;
  return { url, path: hostPath(href, ws?.path) };
}

function moreMenu(t: ReturnType<typeof useT>, url: string, path: string, name: string): MenuEntry[] {
  const local = useStore.getState().local;
  return [
    ...(window.scDesktop && local ? [{ label: t('media.showInFolder'), icon: FolderOpen, onClick: () => window.scDesktop?.showInFolder(path) }] : []),
    {
      label: t('media.download'),
      icon: Download,
      onClick: () => download(url, name),
    },
    { label: t('media.copyPath'), icon: Copy, onClick: () => void copyText(path).then((ok) => ok && toast(t('media.pathCopied'), 'success', 1800)) },
  ];
}

export function AudioCard({ href, alt }: { href: string; alt?: string }) {
  const t = useT();
  const { url, path } = useMediaSource(href);
  const name = nameOf(path);
  const ext = extOf(href);
  const el = useRef<HTMLAudioElement>(null);
  const [on, setOn] = useState(false);
  const [time, setTime] = useState(0);
  const [dur, setDur] = useState(Number.NaN);
  const [error, setError] = useState<string | null>(null);
  const [seeking, setSeeking] = useState<number | null>(null);

  useEffect(() => () => el.current?.pause(), []);

  const toggle = () => {
    const a = el.current;
    if (!a || error) return;
    if (a.paused) {
      claim(a);
      void a.play().catch(() => {});
    } else a.pause();
  };
  const shown = seeking ?? time;
  const pct = Number.isFinite(dur) && dur > 0 ? Math.min(100, (shown / dur) * 100) : 0;

  return (
    <span className={cx('md-media md-audio', on && 'playing', error && 'broken')} title={alt || undefined}>
      <span className="mda-head">
        <span className="mda-icon" aria-hidden>
          <AudioLines size={18} strokeWidth={1.8} />
        </span>
        <span className="mda-names">
          <span className="mda-name ellipsis">{name}</span>
          <span className="mda-sub ellipsis">{error ?? t('media.audio', { ext: ext.toUpperCase() })}</span>
        </span>
        <button type="button" className="mda-play" aria-label={on ? t('media.pause') : t('media.play')} title={on ? t('media.pause') : t('media.play')} disabled={!!error} onClick={toggle}>
          {on ? <Pause size={13} strokeWidth={2.4} fill="currentColor" /> : <Play size={13} strokeWidth={2.4} fill="currentColor" />}
        </button>
        <Dropdown items={moreMenu(t, url, path, name)} placement="bottom-end" width={210}>
          {({ ref, toggle: open, open: isOpen }) => <IconButton btnRef={ref} icon={Ellipsis} size="sm" label={t('common.more')} active={isOpen} onClick={open} />}
        </Dropdown>
      </span>
      <span className="mda-bar">
        <input
          type="range"
          className="mda-seek"
          min={0}
          max={Number.isFinite(dur) && dur > 0 ? dur : 1}
          step="any"
          value={Number.isFinite(dur) && dur > 0 ? shown : 0}
          disabled={!!error || !(dur > 0)}
          aria-label={t('media.seek')}
          style={{ '--p': `${pct}%` } as CSSProperties}
          onChange={(e) => setSeeking(Number(e.target.value))}
          onPointerUp={() => {
            if (seeking !== null && el.current) el.current.currentTime = seeking;
            setSeeking(null);
          }}
          onKeyUp={() => {
            if (seeking !== null && el.current) el.current.currentTime = seeking;
            setSeeking(null);
          }}
        />
        <span className="mda-time tnum">
          {fmt(shown)} / {fmt(dur)}
        </span>
      </span>
      <audio
        ref={el}
        src={url}
        preload="metadata"
        onLoadedMetadata={(e) => setDur(e.currentTarget.duration)}
        onDurationChange={(e) => setDur(e.currentTarget.duration)}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onPlay={() => setOn(true)}
        onPause={() => setOn(false)}
        onEnded={(e) => {
          setOn(false);
          e.currentTarget.currentTime = 0;
        }}
        onError={() => void whyNot(url, t, ext).then(setError)}
      />
    </span>
  );
}

function VideoView({ href, alt }: { href: string; alt?: string }) {
  const { url } = useMediaSource(href);
  return (
    <span className="md-media md-video">
      <video src={url} controls preload="metadata" playsInline title={alt || undefined} onPlay={(e) => claim(e.currentTarget)} />
    </span>
  );
}

function ImageView({ href, alt }: { href: string; alt?: string }) {
  const { url, path } = useMediaSource(href);
  const [broken, setBroken] = useState(false);
  const [open, setOpen] = useState(false);
  if (broken) return <span>{alt || nameOf(href)}</span>;
  return (
    <>
      <button type="button" className="md-media md-image" title={alt || nameOf(path)} onClick={() => setOpen(true)}>
        <img src={url} alt={alt ?? ''} loading="lazy" onError={() => setBroken(true)} />
      </button>
      {open ? <ImageViewer src={url} name={nameOf(path)} path={path} onClose={() => setOpen(false)} /> : null}
    </>
  );
}

function download(url: string, name: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

/**
 * A picture looked at more closely: a window over the conversation, as in Claude Code — not
 * full screen, and closed with its × button, a click beside it or Esc.
 */
export function ImageViewer({ src, name, path, onClose }: { src: string; name: string; path?: string; onClose: () => void }) {
  const t = useT();
  const local = useStore((s) => s.local);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const tools: { icon: LucideIcon; label: string; onClick: () => void }[] = [
    ...(path && window.scDesktop && local ? [{ icon: FolderOpen, label: t('media.showInFolder'), onClick: () => window.scDesktop?.showInFolder(path) }] : []),
    ...(path ? [{ icon: Copy, label: t('media.copyPath'), onClick: () => void copyText(path).then((ok) => ok && toast(t('media.pathCopied'), 'success', 1800)) }] : []),
    { icon: Download, label: t('media.download'), onClick: () => download(src, name) },
  ];
  return (
    <Modal
      className="iv-modal"
      onClose={onClose}
      title={
        <span className="iv-title">
          <span className="ellipsis">{name}</span>
          {dims ? <span className="iv-dims tnum">{`${dims.w} × ${dims.h}`}</span> : null}
        </span>
      }
      headerExtra={tools.map((x) => (
        <IconButton key={x.label} icon={x.icon} label={x.label} onClick={x.onClick} />
      ))}
      bare
    >
      <div className="iv-body">
        <img src={src} alt={name} draggable={false} onLoad={(e) => setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight })} />
      </div>
    </Modal>
  );
}

/** A file on the host that a message shows as media. */
export function MediaEmbed({ href, alt, kind }: { href: string; alt?: string; kind: MediaKind }) {
  return kind === 'audio' ? <AudioCard href={href} alt={alt} /> : kind === 'video' ? <VideoView href={href} alt={alt} /> : <ImageView href={href} alt={alt} />;
}
