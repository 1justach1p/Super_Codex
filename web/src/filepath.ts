// Paths the conversation refers to files by — `src/a.ts:12`, `I:/x/y.md`, `file:///home/x`,
// `~/notes.txt` — and where they lead. Kept free of React so it can be tested on its own.

/** `src/a.ts:12`, `src/a.ts:12:3`, `src/a.ts:12-20`, `src/a.ts#L12` → `src/a.ts`. */
export function stripLine(p: string): string {
  return p.replace(/#L\d+(?:-L?\d+)?$/i, '').replace(/:\d+(?:[-:]\d+)?$/, '');
}

/** Percent-escapes undone (a link's address may carry them); left as written when they are not valid. */
export function decodePath(p: string): string {
  try {
    return decodeURIComponent(p);
  } catch {
    return p;
  }
}

/** `file:///C:/x` → `C:/x`, `file:///home/x` → `/home/x`; anything else as it is. */
export function fromFileUrl(p: string): string {
  if (!/^file:/i.test(p)) return p;
  const rest = p.replace(/^file:\/*/i, '');
  return /^[A-Za-z]:/.test(rest) ? rest : `/${rest}`;
}

/** Use the same decoded spelling for link checks, preview and download. */
export function isHostPath(href: string): boolean {
  const p = decodePath(href).trim();
  if (!p || /^(?:https?:|mailto:|data:|blob:|#)/i.test(p)) return false;
  // Only file:/// has a local three-slash form. Other double or mixed separators
  // indicate a network location or a device namespace, even when percent-encoded.
  if (/^file:\/\/\/(?![\\/])/i.test(p)) return true;
  return !/^(?:file:)?[\\/]{2}/i.test(p);
}

/** Keep literal '#' in host folders (e.g. C#/chart.png). Strip a trailing media
 * fragment or query before decoding so an escaped '#' stays part of the filename. */
export function mediaPath(href: string): string | null {
  if (!isFileHref(href)) return null;
  const clean = href.trim().replace(/([.][a-z\d]{2,5})[?#][^/\\]*$/i, '$1');
  return fromFileUrl(decodePath(clean).trim());
}

export const isAbsolutePath = (p: string) => /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\');

/**
 * Whether a link's address names a file rather than another app's scheme (`vscode:`, `thread:`).
 * Web addresses are told apart before this (`isHostPath`). `a.ts:12` is a file and a line.
 */
export function isFileHref(href: string): boolean {
  if (!isHostPath(href)) return false;
  const p = decodePath(href).trim();
  if (/^file:/i.test(p) || /^[A-Za-z]:[\\/]/.test(p)) return true;
  return !/^[a-z][\w+.-]*:(?!\d)/i.test(p);
}

/**
 * The file's absolute path as far as the page can tell (in the host's notation), and its path
 * inside the workspace — null when it is outside, or there is no workspace to go by.
 */
export function locate(raw: string, root: string | undefined): { abs: string; rel: string | null } {
  if (!isHostPath(raw)) return { abs: raw.trim(), rel: null };
  const p = fromFileUrl(raw.trim());
  if (!isAbsolutePath(p)) {
    if (p.startsWith('~') || !root) return { abs: p, rel: null };
    const rel = p.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
    const sep = /^[A-Za-z]:|\\/.test(root) ? '\\' : '/';
    const base = root.length > 1 ? root.replace(/[\\/]+$/, '') : root;
    const abs = (base.endsWith(sep) ? base : base + sep) + rel.split('/').join(sep);
    // `../x` leaves the workspace.
    return { abs, rel: rel.split('/').includes('..') ? null : rel };
  }
  if (!root || p.split(/[\\/]/).includes('..')) return { abs: p, rel: null };
  const norm = p.replace(/\\/g, '/');
  const top = root.replace(/\\/g, '/').replace(/\/+$/, '');
  const inside = /^[A-Za-z]:/.test(top) ? norm.toLowerCase().startsWith(`${top.toLowerCase()}/`) : norm.startsWith(`${top}/`);
  return { abs: p, rel: inside ? norm.slice(top.length + 1) : null };
}
