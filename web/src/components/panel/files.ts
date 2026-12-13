import { diffArrays } from 'diff';
import type { GitStatus, Workspace } from '../../../../shared/types.ts';

/** A textarea always uses LF. Match unchanged lines to their original separators on save. */
export function restoreLineEndings(original: string, edited: string): string {
  if (!original.includes('\r')) return edited;
  const endings = original.match(/\r\n?|\n/g) ?? [];
  const fallback = endings[0] ?? '\n';
  if (endings.every((e) => e === fallback)) return edited.replace(/\n/g, fallback);

  const lines = edited.split('\n');
  const mapped: string[] = [];
  // Bound the work for large rewrites. In that case retain the per-line separators by position.
  const parts = diffArrays(original.split(/\r\n?|\n/), lines, { timeout: 60, maxEditLength: 1500 });
  let old = 0;
  let removed = 0;
  for (const part of parts ?? []) {
    if (part.removed) {
      removed = part.count;
      old += removed;
      continue;
    }
    for (let i = 0; i < part.count; i++) {
      const source = part.added ? old - removed + Math.min(i, Math.max(removed - 1, 0)) : old + i;
      mapped.push(endings[source] ?? endings[source - 1] ?? fallback);
    }
    if (!part.added) old += part.count;
    removed = 0;
  }
  return lines.map((line, i) => (i === lines.length - 1 ? line : line + (mapped[i] ?? endings[i] ?? fallback))).join('');
}

/** Expanding an ancestor also reveals all descendants whose open state was preserved. */
export function visibleDirs(open: Set<string>, root = ''): string[] {
  const visible = [root];
  for (const dir of open) {
    if (!dir || dir === root || (root && !dir.startsWith(root + '/'))) continue;
    const parts = dir.split('/');
    if (parts.every((_, i) => !i || open.has(parts.slice(0, i).join('/')))) visible.push(dir);
  }
  return visible;
}

/** Match the deletion cases in server/git.ts discard(), including intent-to-add and renames. */
export function discardDeletesFile(status: string): boolean {
  return status === '??' || ['R', 'A', 'C'].includes(status[0]) || status[1] === 'A';
}

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '');

/** The server knows the physical location even when a junction hides the repository root. */
export function repoPrefix(ws: Workspace | undefined, git: GitStatus | undefined): string {
  if (!ws || !git?.root) return '';
  if (git.workspacePrefix !== undefined) return git.workspacePrefix ? norm(git.workspacePrefix) + '/' : '';
  // Older servers only supply the two paths.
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
