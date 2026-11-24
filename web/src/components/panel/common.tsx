import {
  File,
  FileArchive,
  FileBadge,
  FileBox,
  FileBraces,
  FileCode,
  FileCog,
  FileDatabase,
  FileImage,
  FileKey,
  FileLock,
  FileMusic,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  FileVideoCamera,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { GitStatus, Workspace } from '../../../../shared/types.ts';
import { intlLocale } from '../../i18n/index.ts';
import { cx, extOf } from '../../util.ts';

// ───────────────────────────── file type glyphs ─────────────────────────────

export type Tone = 'blue' | 'yellow' | 'orange' | 'red' | 'green' | 'purple' | 'cyan' | 'gray' | 'plain';

const LOCK_RE = /(^|\.)lock$|^package-lock\.json$|^npm-shrinkwrap\.json$|^pnpm-lock\.yaml$|^bun\.lockb?$|^go\.sum$/i;

/** What draws a file's mark: one of the stock icons, or one of the marks below. */
type Glyph = (props: { size?: number | string; strokeWidth?: number | string; className?: string }) => ReactNode;

// Marks of the reference's file tree that no stock icon stands for: Markdown's "M↓", Python's
// two snakes (in their own two colours), TOML's "[T]".
const MarkdownMark: Glyph = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.3} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    <path d="M2.5 17V7.5l4.25 5 4.25-5V17" />
    <path d="M18 7.5V16.2m-3.2-3.6 3.2 3.9 3.2-3.9" />
  </svg>
);
const PythonMark: Glyph = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" className={className} aria-hidden>
    <path fill="#4b8bbe" d="M11.9 2c-2.6 0-4.4.9-4.4 2.7V7h4.6v.8H5.3C3.4 7.8 2 9.3 2 12s1.3 4.2 3.2 4.2h1.6v-2.4c0-1.8 1.5-3.1 3.3-3.1h4.2c1.5 0 2.6-1.2 2.6-2.7V4.7C16.9 3 14.6 2 11.9 2ZM9.5 3.6a.9.9 0 1 1 0 1.8.9.9 0 0 1 0-1.8Z" />
    <path fill="#ffd43b" d="M12.1 22c2.6 0 4.4-.9 4.4-2.7V17h-4.6v-.8h6.8c1.9 0 3.3-1.5 3.3-4.2s-1.3-4.2-3.2-4.2h-1.6v2.4c0 1.8-1.5 3.1-3.3 3.1H9.7c-1.5 0-2.6 1.2-2.6 2.7v3.3C7.1 21 9.4 22 12.1 22Zm2.4-1.6a.9.9 0 1 1 0-1.8.9.9 0 0 1 0 1.8Z" />
  </svg>
);
const TomlMark: Glyph = ({ size = 15, className }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2.1} strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden>
    <path d="M7.5 4.5H4.5v15h3M16.5 4.5h3v15h-3" />
    <path d="M8.8 8.6h6.4M12 8.6v7.2" />
  </svg>
);

const BY_EXT: Record<string, [Glyph, Tone]> = {};
const reg = (exts: string, icon: Glyph, tone: Tone) => exts.split(' ').forEach((e) => (BY_EXT[e] = [icon, tone]));
reg('md mdx markdown', MarkdownMark, 'blue');
reg('rst adoc', FileText, 'blue');
reg('txt log text', FileText, 'gray');
reg('pdf', FileText, 'red');
reg('py pyi pyw pyx', PythonMark, 'plain');
reg('ipynb', FileCode, 'orange');
reg('ts tsx mts cts', FileCode, 'blue');
reg('js jsx mjs cjs', FileCode, 'yellow');
reg('json jsonc json5 jsonl ndjson', FileBraces, 'yellow');
reg('toml', TomlMark, 'red');
reg('ini cfg conf properties editorconfig', FileCog, 'red');
reg('yaml yml', FileCog, 'purple');
reg('env', FileKey, 'yellow');
reg('png jpg jpeg gif webp bmp ico avif tiff svg heic', FileImage, 'purple');
reg('html htm xml xhtml vue svelte astro', FileCode, 'orange');
reg('css scss sass less styl', FileCode, 'cyan');
reg('sh bash zsh fish ps1 psm1 bat cmd', FileTerminal, 'green');
reg('go', FileCode, 'cyan');
reg('rs', FileCode, 'orange');
reg('c h cpp cc cxx hpp hh m mm', FileCode, 'blue');
reg('cs fs vb', FileCode, 'purple');
reg('java kt kts scala groovy gradle', FileCode, 'red');
reg('rb erb', FileCode, 'red');
reg('php', FileCode, 'purple');
reg('swift dart lua r jl ex exs erl hs clj zig nim', FileCode, 'orange');
reg('sql prisma graphql gql', FileDatabase, 'purple');
reg('db sqlite sqlite3', FileDatabase, 'gray');
reg('csv tsv xls xlsx ods', FileSpreadsheet, 'green');
reg('zip tar gz tgz bz2 xz 7z rar zst whl jar', FileArchive, 'orange');
reg('mp3 wav flac ogg m4a aac', FileMusic, 'purple');
reg('mp4 mov webm mkv avi', FileVideoCamera, 'purple');
reg('ttf otf woff woff2', FileType, 'gray');
reg('pem key crt cer p12', FileKey, 'gray');

export function fileKind(name: string): { icon: Glyph; tone: Tone } {
  const lower = name.toLowerCase();
  if (LOCK_RE.test(lower)) return { icon: FileLock, tone: 'gray' };
  if (/^(dockerfile|containerfile)|\.dockerfile$|^docker-compose|^compose\.ya?ml$/.test(lower)) return { icon: FileBox, tone: 'blue' };
  // Dot-files that only configure a tool are plain grey sheets in the reference's tree.
  if (/^\.env(\.|$)/.test(lower)) return { icon: File, tone: 'gray' };
  if (/^(license|licence|copying|notice)(\.|$)/.test(lower)) return { icon: FileBadge, tone: 'orange' };
  if (/^(makefile|justfile|rakefile|procfile)$/.test(lower)) return { icon: FileTerminal, tone: 'green' };
  if (/^\.(git|npm|docker|prettier|eslint|vscode)?(ignore|attributes|modules|keep|rc)$/.test(lower) || /^\.[\w-]+rc$/.test(lower)) return { icon: File, tone: 'gray' };
  const hit = BY_EXT[extOf(name)];
  return hit ? { icon: hit[0], tone: hit[1] } : { icon: File, tone: 'plain' };
}

export function FileGlyph({ name, size = 15, className }: { name: string; size?: number; className?: string }) {
  const { icon: I, tone } = fileKind(name);
  return <I size={size} strokeWidth={1.7} className={cx('fglyph', `tone-${tone}`, className)} aria-hidden />;
}

// ───────────────────────────── git status ─────────────────────────────

export type StatusTone = 'mod' | 'add' | 'del' | 'ren' | 'untracked' | 'conflict' | 'dot';

/** Letter and colour for a porcelain XY code (` M`, `??`, `A `, `R `…). */
export function statusOf(xy: string): { letter: string; tone: StatusTone } {
  if (xy === '??') return { letter: 'U', tone: 'untracked' };
  if (xy.includes('U') || xy === 'AA' || xy === 'DD') return { letter: '!', tone: 'conflict' };
  if (xy.includes('D')) return { letter: 'D', tone: 'del' };
  if (xy.includes('R') || xy.includes('C')) return { letter: 'R', tone: 'ren' };
  if (xy.includes('A')) return { letter: 'A', tone: 'add' };
  return { letter: 'M', tone: 'mod' };
}

/** Same, from the single letter the tree endpoint reports. */
export function statusOfLetter(letter: string): { letter: string; tone: StatusTone } {
  switch (letter) {
    case '•':
      return { letter: '•', tone: 'dot' };
    case 'U':
    case '?':
      return { letter: 'U', tone: 'untracked' };
    case 'A':
      return { letter: 'A', tone: 'add' };
    case 'D':
      return { letter: 'D', tone: 'del' };
    case 'R':
    case 'C':
      return { letter: 'R', tone: 'ren' };
    default:
      return { letter: 'M', tone: 'mod' };
  }
}

export function StatusLetter({ letter, tone, title }: { letter: string; tone: StatusTone; title?: string }) {
  if (tone === 'dot') return <span className="st-dot" title={title} aria-label={title} />;
  return (
    <span className={cx('st-letter', `st-${tone}`)} title={title}>
      {letter}
    </span>
  );
}

// ───────────────────────────── paths ─────────────────────────────

export function hostSep(p: string): '\\' | '/' {
  return /^[A-Za-z]:|\\/.test(p) ? '\\' : '/';
}

/** Workspace path + separator + relative path, in the host's own notation. */
export function absPath(root: string, rel: string): string {
  const sep = hostSep(root);
  const base = root.length > 1 ? root.replace(/[\\/]+$/, '') : root;
  if (!rel) return base;
  return (base.endsWith(sep) ? base : base + sep) + rel.split('/').join(sep);
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/**
 * Git reports paths relative to the repository root; when the workspace is a sub-folder of
 * the repository this is the prefix to strip (with a trailing slash), else ''.
 */
export function repoPrefix(ws: Workspace | undefined, git: GitStatus | undefined): string {
  if (!ws || !git?.root) return '';
  const a = norm(git.root);
  const b = norm(ws.path);
  const win = /^[a-z]:/i.test(b);
  const A = win ? a.toLowerCase() : a;
  const B = win ? b.toLowerCase() : b;
  if (A === B || !B.startsWith(A + '/')) return '';
  return b.slice(a.length + 1) + '/';
}

/** Repository-relative → workspace-relative (null when outside the workspace). */
export function repoToWs(p: string, prefix: string): string | null {
  if (!prefix) return p;
  return p.startsWith(prefix) ? p.slice(prefix.length) : null;
}

export function splitName(p: string): { name: string; dir: string } {
  const i = p.lastIndexOf('/');
  return i >= 0 ? { name: p.slice(i + 1), dir: p.slice(0, i) } : { name: p, dir: '' };
}

// ───────────────────────────── formatting ─────────────────────────────

export function formatSize(bytes: number): string {
  const fr = intlLocale().startsWith('fr');
  const units = fr ? ['o', 'Ko', 'Mo', 'Go'] : ['B', 'KB', 'MB', 'GB'];
  let n = bytes;
  let u = 0;
  while (n >= 1024 && u < units.length - 1) {
    n /= 1024;
    u++;
  }
  const num = new Intl.NumberFormat(intlLocale(), { maximumFractionDigits: u === 0 ? 0 : 1 }).format(n);
  return `${num}${fr ? ' ' : ' '}${units[u]}`;
}

export const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);
export const modKey = isMac ? '⌘' : 'Ctrl';

// ───────────────────────────── hooks ─────────────────────────────

/**
 * Keep the last non-null value on screen for `ms` after it becomes null, so an overlay can
 * play its exit animation. Returns [value to render, leaving].
 */
export function usePresence<T>(value: T | null, ms = 220): [T | null, boolean] {
  const [shown, setShown] = useState<T | null>(value);
  const [leaving, setLeaving] = useState(false);
  useEffect(() => {
    if (value !== null) {
      setShown(value);
      setLeaving(false);
      return;
    }
    setLeaving(true);
    const id = window.setTimeout(() => {
      setShown(null);
      setLeaving(false);
    }, ms);
    return () => window.clearTimeout(id);
  }, [value, ms]);
  if (value !== null) return [value, false];
  return [shown, shown !== null && leaving];
}

/**
 * Escape handler that runs before the modal's own (which closes the dialog). Return true
 * to consume the key. Registered once, in the capture phase on window.
 */
export function useEscapeFirst(handler: () => boolean): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      if (ref.current()) {
        e.stopImmediatePropagation();
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, []);
}

/** Animated checkbox (box springs, tick draws in). */
export function CheckBox({ checked, mixed, onChange, label, className }: { checked: boolean; mixed?: boolean; onChange: (v: boolean) => void; label?: string; className?: string }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={mixed ? 'mixed' : checked}
      aria-label={label}
      title={label}
      className={cx('pcheck', (checked || mixed) && 'on', mixed && 'mixed', className)}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!(checked || mixed));
      }}
    >
      <svg viewBox="0 0 16 16" aria-hidden>
        <path className="pcheck-tick" d="M3.6 8.4 6.7 11.3 12.4 4.9" />
        <path className="pcheck-dash" d="M4.5 8h7" />
      </svg>
    </button>
  );
}
