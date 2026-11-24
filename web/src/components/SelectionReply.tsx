import { Copy, MessageSquareQuote } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ID } from '../../../shared/types.ts';
import { useT } from '../i18n/index.ts';
import { actions, toast, useStore } from '../store.ts';
import { copyText } from '../util.ts';

// Select some of a reply and a small bar offers to reply to it — as in Claude: "Reply" quotes
// the passage into the message being written (a Markdown quote, the caret after it), "Copy"
// copies it. It appears once the mouse is let go, beside the selection, and goes with it.

interface Spot {
  text: string;
  top: number;
  left: number;
  below: boolean;
}

/** The selected text, when it lies in the conversation's messages (not in a field or a button). */
function selectionIn(root: HTMLElement): { text: string; rect: DOMRect } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  const inside = (n: Node | null) => !!n && root.contains(n) && !(n instanceof HTMLElement ? n : n.parentElement)?.closest('input, textarea, button, [contenteditable="true"]');
  if (!inside(range.startContainer) || !inside(range.endContainer)) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const rects = [...range.getClientRects()].filter((r) => r.width > 0 && r.height > 0);
  if (!rects.length) return null;
  // The bar sits over the selection's first line (under it when that line is near the top).
  const first = rects[0];
  return { text, rect: first };
}

/** Put a passage into the message being written as a quote, and the caret after it. */
export function quoteIntoComposer(threadId: ID, text: string): void {
  const quote = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => (l.trim() ? `> ${l}` : '>'))
    .join('\n');
  const draft = useStore.getState().drafts[threadId] ?? '';
  const next = `${draft.trim() ? `${draft.replace(/\s+$/, '')}\n\n` : ''}${quote}\n\n`;
  actions.setDraft(threadId, next);
  window.getSelection()?.removeAllRanges();
  requestAnimationFrame(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('textarea.composer-input');
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
    ta.scrollTop = ta.scrollHeight;
  });
}

export function SelectionReply({ threadId, scroller }: { threadId: ID; scroller: RefObject<HTMLDivElement | null> }) {
  const t = useT();
  const [spot, setSpot] = useState<Spot | null>(null);
  const holding = useRef(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const place = () => {
      const found = holding.current ? null : selectionIn(root);
      if (!found) return setSpot(null);
      const box = root.getBoundingClientRect();
      const r = found.rect;
      // Off the visible part of the conversation: no bar.
      if (r.bottom < box.top || r.top > box.bottom) return setSpot(null);
      const below = r.top - 44 < box.top;
      setSpot({ text: found.text, top: below ? r.bottom + 8 : r.top - 8, left: Math.min(Math.max(r.left + 4, box.left + 8), box.right - 8), below });
    };
    const later = (ms = 0) => {
      window.clearTimeout(timer.current);
      timer.current = window.setTimeout(place, ms);
    };
    const down = (e: PointerEvent) => {
      // Pressing the bar itself must not take it away before its click lands.
      if ((e.target as HTMLElement | null)?.closest?.('.sel-reply')) return;
      if (e.button === 0) holding.current = true;
      setSpot(null);
    };
    const up = () => {
      if (!holding.current) return;
      holding.current = false;
      later(10);
    };
    // Keyboard selections (Shift+arrows) and a finger's handles settle a moment after the last change.
    const change = () => {
      if (!holding.current) later(250);
    };
    const scroll = () => later(0);
    root.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    document.addEventListener('selectionchange', change);
    root.addEventListener('scroll', scroll, { passive: true });
    window.addEventListener('resize', scroll);
    return () => {
      window.clearTimeout(timer.current);
      root.removeEventListener('pointerdown', down);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.removeEventListener('selectionchange', change);
      root.removeEventListener('scroll', scroll);
      window.removeEventListener('resize', scroll);
    };
  }, [scroller, threadId]);

  if (!spot) return null;
  return createPortal(
    <div className={`sel-reply${spot.below ? ' below' : ''}`} style={{ top: spot.top, left: spot.left }} role="toolbar" aria-label={t('chat.selection')}>
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          quoteIntoComposer(threadId, spot.text);
          setSpot(null);
        }}
      >
        <MessageSquareQuote size={14} strokeWidth={1.9} />
        {t('chat.selReply')}
      </button>
      <span className="sel-reply-sep" aria-hidden />
      <button
        type="button"
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => void copyText(spot.text).then((ok) => ok && toast(t('chat.selCopied'), 'success', 1600))}
      >
        <Copy size={13} strokeWidth={1.9} />
        {t('chat.selCopy')}
      </button>
    </div>,
    document.body,
  );
}
