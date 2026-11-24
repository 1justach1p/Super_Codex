import { memo, useMemo } from 'react';
import { escapeHtml, highlightLines } from '../highlight.ts';
import { cx, langOf } from '../util.ts';

interface Row {
  kind: 'ctx' | 'add' | 'del' | 'hunk' | 'meta';
  oldNo?: number;
  newNo?: number;
  text: string;
  html?: string;
}

/** Parse unified diff text into display rows with old/new line numbers. */
export function parseDiff(diff: string): { rows: Row[]; file?: string; added: number; removed: number } {
  const rows: Row[] = [];
  let oldNo = 0;
  let newNo = 0;
  let file: string | undefined;
  let added = 0;
  let removed = 0;
  let inHunk = false;
  for (const line of diff.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('@@')) {
      const m = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/);
      if (m) {
        oldNo = Number(m[1]);
        newNo = Number(m[2]);
        inHunk = true;
        rows.push({ kind: 'hunk', text: m[3].trim() });
        continue;
      }
    }
    if (!inHunk) {
      if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
      continue; // file headers are shown by the caller
    }
    if (line.startsWith('+')) {
      rows.push({ kind: 'add', newNo: newNo++, text: line.slice(1) });
      added++;
    } else if (line.startsWith('-')) {
      rows.push({ kind: 'del', oldNo: oldNo++, text: line.slice(1) });
      removed++;
    } else if (line.startsWith('\\')) {
      rows.push({ kind: 'meta', text: line.slice(2) });
    } else if (line.startsWith(' ') || line === '') {
      if (line === '' && rows.length && rows[rows.length - 1].kind === 'meta') continue;
      rows.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
    } else if (line.startsWith('diff ') || line.startsWith('index ') || line.startsWith('--- ') || line.startsWith('+++ ')) {
      inHunk = false;
      if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '').replace(/\t.*$/, '');
    } else if (/^\(diff |^…\(diff/.test(line)) {
      rows.push({ kind: 'meta', text: line });
    }
  }
  // A trailing empty context row is an artefact of the final newline.
  while (rows.length && rows[rows.length - 1].kind === 'ctx' && rows[rows.length - 1].text === '') rows.pop();
  return { rows, file, added, removed };
}

function colorize(rows: Row[], lang: string): void {
  if (!lang || rows.length > 4000) {
    for (const r of rows) r.html = escapeHtml(r.text);
    return;
  }
  // Highlight the old and the new side as two coherent documents so multi-line tokens stay intact.
  const oldRows = rows.filter((r) => r.kind === 'ctx' || r.kind === 'del');
  const newRows = rows.filter((r) => r.kind === 'ctx' || r.kind === 'add');
  const oldHtml = highlightLines(oldRows.map((r) => r.text).join('\n'), lang);
  const newHtml = highlightLines(newRows.map((r) => r.text).join('\n'), lang);
  oldRows.forEach((r, i) => {
    if (r.kind === 'del') r.html = oldHtml[i];
  });
  newRows.forEach((r, i) => {
    r.html = newHtml[i];
  });
  for (const r of rows) r.html ??= escapeHtml(r.text);
}

/**
 * Unified diff renderer: line numbers, +/- gutters and syntax colours.
 * `file` picks the highlighting language when the diff text itself does not name one.
 */
export const DiffView = memo(function DiffView({ diff, file, maxHeight, className }: { diff: string; file?: string; maxHeight?: number | string; className?: string }) {
  const parsed = useMemo(() => {
    const p = parseDiff(diff);
    colorize(p.rows, langOf(file ?? p.file ?? ''));
    return p;
  }, [diff, file]);
  if (!parsed.rows.length) return <pre className={cx('diff diff-raw', className)} style={{ maxHeight }}>{diff.trim() || ' '}</pre>;
  // (A loop: spreading a huge diff's rows into Math.max overflows the call stack.)
  const width = String(parsed.rows.reduce((n, r) => Math.max(n, r.newNo ?? r.oldNo ?? 0), 0)).length;
  return (
    <div className={cx('diff', className)} style={{ maxHeight, ['--ln-w' as string]: `${width + 1}ch` }}>
      <table>
        <tbody>
          {parsed.rows.map((r, i) =>
            r.kind === 'hunk' ? (
              <tr key={i} className="diff-hunk">
                <td colSpan={3}>{i > 0 ? '⋯ ' : ''}{r.text}</td>
              </tr>
            ) : r.kind === 'meta' ? (
              <tr key={i} className="diff-meta">
                <td colSpan={3}>{r.text}</td>
              </tr>
            ) : (
              <tr key={i} className={`diff-${r.kind}`}>
                <td className="diff-ln">{r.kind === 'add' ? r.newNo : (r.oldNo ?? r.newNo)}</td>
                <td className="diff-sign">{r.kind === 'add' ? '+' : r.kind === 'del' ? '−' : ''}</td>
                <td className="diff-code" dangerouslySetInnerHTML={{ __html: r.html || '&nbsp;' }} />
              </tr>
            ),
          )}
        </tbody>
      </table>
    </div>
  );
});
