import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { Item } from '../../../shared/types.ts';
import { useT } from '../i18n/index.ts';
import { isComposing } from '../ui.tsx';
import { cx } from '../util.ts';

// Find in the conversation (Codex: "Find text in the full transcript"): Ctrl/⌘+F opens a bar
// over the conversation; matches are highlighted in place with the CSS Custom Highlight API —
// nothing in the page is rewritten, so selections and rendering are left alone — and Enter /
// Shift+Enter step through them.

type HighlightRegistry = Map<string, unknown>;
declare const Highlight: { new (...ranges: Range[]): unknown } | undefined;

function registry(): HighlightRegistry | undefined {
  const css = (globalThis as { CSS?: { highlights?: HighlightRegistry } }).CSS;
  return typeof Highlight === 'function' ? css?.highlights : undefined;
}

/** Every visible occurrence of `query` in the conversation, in reading order. */
function findRanges(root: HTMLElement, query: string): Range[] {
  if (!query) return [];
  // Match against the original UTF-16 string: lowercasing can change its length and
  // make a Range point past the end of a text node.
  const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  const out: Range[] = [];
  const max = 2000;
  const pieces: { node: Text; start: number }[] = [];
  let text = '';
  const flush = () => {
    let i = 0;
    const locate = (offset: number) => {
      while (i + 1 < pieces.length && pieces[i + 1].start <= offset) i++;
      return pieces[i];
    };
    for (const match of text.matchAll(re)) {
      if (out.length >= max) break;
      const last = match.index + match[0].length - 1;
      const a = locate(match.index);
      const b = locate(last);
      const r = document.createRange();
      r.setStart(a.node, match.index - a.start);
      r.setEnd(b.node, last + 1 - b.start);
      if (r.getClientRects().length) out.push(r);
    }
    pieces.length = 0;
    text = '';
  };

  // Inline emphasis, links and syntax spans are one run. Never join two
  // paragraphs, controls, code lines separated by a <br>, or conversation turns.
  const walk = (parent: Element) => {
    for (const node of parent.childNodes) {
      if (out.length >= max) return;
      if (node instanceof Text && node.length) {
        pieces.push({ node, start: text.length });
        text += node.data;
      } else if (node instanceof HTMLElement) {
        if (node.matches('[hidden], [aria-hidden="true"], .find-bar, .sel-reply, .copy-tip, button.tool-row, script, style')) continue;
        if (node.checkVisibility?.({ checkVisibilityCSS: true }) === false) continue;
        const boundary = !node.matches('a, b, i, em, strong, code, del, mark, span, small, s, kbd, u, sub, sup');
        if (boundary) flush();
        walk(node);
        if (boundary) flush();
      }
    }
  };
  walk(root);
  flush();
  return out;
}

export function FindBar({ scroller, items }: { scroller: RefObject<HTMLDivElement | null>; items: Item[] }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [ranges, setRanges] = useState<Range[]>([]);
  const [at, setAt] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  // Ctrl/⌘+F opens it (or selects its text again); Esc closes it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'f') {
        if (!scroller.current?.isConnected) return;
        e.preventDefault();
        setOpen(true);
        // What is selected in the conversation becomes the search, as in a browser.
        const sel = window.getSelection()?.toString().trim();
        if (sel && sel.length < 120 && !sel.includes('\n')) setQuery(sel);
        requestAnimationFrame(() => {
          input.current?.focus();
          input.current?.select();
        });
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [scroller]);

  const search = useCallback(() => {
    const root = scroller.current?.querySelector<HTMLElement>('.chat-col');
    const found = open && root ? findRanges(root, query.trim()) : [];
    setRanges(found);
    setAt((i) => (found.length ? Math.min(i, found.length - 1) : 0));
  }, [open, query, scroller]);

  // Search again when the query or the conversation changes (debounced: answers stream in).
  useEffect(() => {
    const id = window.setTimeout(search, 120);
    return () => window.clearTimeout(id);
  }, [search, items]);

  // Paint the matches, the current one apart.
  useLayoutEffect(() => {
    const reg = registry();
    if (!reg || typeof Highlight !== 'function') return;
    if (!open || !ranges.length) {
      reg.delete('sc-find');
      reg.delete('sc-find-current');
      return;
    }
    reg.set('sc-find', new Highlight(...ranges));
    reg.set('sc-find-current', new Highlight(ranges[at]));
    return () => {
      reg.delete('sc-find');
      reg.delete('sc-find-current');
    };
  }, [open, ranges, at]);

  // Bring the current match into view — when it is another one (stepped to, or a new search):
  // the matches being found again while an answer streams in must not pull the view back.
  const shown = useRef<{ node: Node; offset: number } | null>(null);
  useEffect(() => {
    const r = ranges[at];
    const el = scroller.current;
    if (!open) shown.current = null;
    if (!open || !r || !el) return;
    if (shown.current?.node === r.startContainer && shown.current.offset === r.startOffset) return;
    shown.current = { node: r.startContainer, offset: r.startOffset };
    const box = r.getBoundingClientRect();
    const view = el.getBoundingClientRect();
    if (box.top < view.top + 60 || box.bottom > view.bottom - 60) el.scrollBy({ top: box.top - view.top - view.height / 3, behavior: 'smooth' });
  }, [open, ranges, at, scroller]);

  const step = (d: 1 | -1) => {
    if (!ranges.length) return;
    setAt((i) => (i + d + ranges.length) % ranges.length);
  };
  const close = () => {
    setOpen(false);
    setRanges([]);
  };

  if (!open) return null;
  return (
    <div className="find-bar" role="search">
      <Search size={14} strokeWidth={1.9} />
      <input
        ref={input}
        value={query}
        placeholder={t('find.placeholder')}
        aria-label={t('find.placeholder')}
        onChange={(e) => {
          setQuery(e.target.value);
          setAt(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !isComposing(e.nativeEvent)) {
            e.preventDefault();
            step(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
      />
      <span className={cx('find-count tnum', query.trim() && !ranges.length && 'none')}>{query.trim() ? (ranges.length ? t('find.count', { n: at + 1, total: ranges.length }) : t('find.none')) : ''}</span>
      <button type="button" className="icon-btn sm" title={t('find.prev')} aria-label={t('find.prev')} disabled={!ranges.length} onClick={() => step(-1)}>
        <ChevronUp size={15} strokeWidth={2} />
      </button>
      <button type="button" className="icon-btn sm" title={t('find.next')} aria-label={t('find.next')} disabled={!ranges.length} onClick={() => step(1)}>
        <ChevronDown size={15} strokeWidth={2} />
      </button>
      <button type="button" className="icon-btn sm" title={t('common.close')} aria-label={t('common.close')} onClick={close}>
        <X size={14} strokeWidth={2} />
      </button>
    </div>
  );
}
