import { Check, Copy, Reply, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { createPortal } from 'react-dom';
import type { ID } from '../../../shared/types.ts';
import { useT } from '../i18n/index.ts';
import { actions, useStore } from '../store.ts';
import { useCopy, useEscape } from '../ui.tsx';
import { clamp, cx } from '../util.ts';

// Reply to a passage, as in Claude Code's desktop app. Select some of the conversation and a small
// bar offers Reply and Copy. Reply opens a box beside the passage: the passage, a field to say
// something about it, "Add to prompt" (Enter: the passage — with what was written — waits above the
// message field as a quote card, so several can be gathered) and "Send" (Ctrl/⌘+Enter: sends at once,
// with the cards already there and the text in the field). On a phone Reply puts the card straight in.

/** Where something is on screen; the reply box opens next to it. */
export interface Anchor {
  top: number;
  bottom: number;
  left: number;
}

interface Spot {
  text: string;
  top: number;
  left: number;
  below: boolean;
  /** The whole selection, for the reply box. */
  anchor: Anchor;
}

const MOD = /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+';

/** The selected text, when it lies in the conversation's messages (not in a field or a button). */
function selectionIn(root: HTMLElement): { text: string; first: DOMRect; anchor: Anchor } | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const range = sel.getRangeAt(0);
  // Firefox cuts a selection into several ranges around what cannot be selected (a code block's
  // header): the selection ends where the last one does.
  const end = sel.getRangeAt(sel.rangeCount - 1);
  const inside = (n: Node | null) => !!n && root.contains(n) && !(n instanceof HTMLElement ? n : n.parentElement)?.closest('input, textarea, button, [contenteditable="true"]');
  if (!inside(range.startContainer) || !inside(end.endContainer)) return null;
  const text = sel.toString().trim();
  if (!text) return null;
  const shown = (r: Range) => [...r.getClientRects()].filter((x) => x.width > 0 && x.height > 0);
  const rects = shown(range);
  const tail = end === range ? rects : shown(end);
  if (!rects.length || !tail.length) return null;
  // The bar sits over the selection's first line (under it when that line is near the top); the
  // reply box opens under its last line, from where it starts.
  const first = rects[0];
  const last = tail[tail.length - 1];
  return { text, first, anchor: { top: first.top, bottom: last.bottom, left: Math.min(first.left, last.left) } };
}

/** Put the caret at the end of the message field. */
export function focusComposer(): void {
  requestAnimationFrame(() => {
    const ta = document.querySelector<HTMLTextAreaElement>('textarea.composer-input');
    if (!ta) return;
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  });
}

/**
 * The reply box: the passage, a field, "Add to prompt" (Enter) and "Send" (Ctrl/⌘+Enter); Escape or
 * × closes it without adding. A click elsewhere closes it too — unless something is written in it.
 * `editing`: it is a quote card's reply being changed ("Done" instead of "Add to prompt").
 */
export function ReplyBox({
  quote,
  anchor,
  prefer,
  initial = '',
  editing = false,
  onAdd,
  onSend,
  onClose,
}: {
  quote: string;
  anchor: Anchor;
  prefer: 'below' | 'above';
  initial?: string;
  editing?: boolean;
  onAdd: (reply: string) => void;
  onSend: (reply: string) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [reply, setReply] = useState(initial);
  const replyRef = useRef(reply);
  replyRef.current = reply;
  const ref = useRef<HTMLDivElement>(null);
  const ta = useRef<HTMLTextAreaElement>(null);
  const [style, setStyle] = useState<CSSProperties>({ visibility: 'hidden' });
  useEscape(true, onClose);

  // Beside the passage: under it when there is room (or above, for a card at the bottom), always on screen.
  const place = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const roomBelow = anchor.bottom + 8 + h <= vh - 8;
    const roomAbove = anchor.top - 8 - h >= 8;
    const below = prefer === 'below' ? roomBelow || !roomAbove : !roomAbove && roomBelow;
    const top = clamp(below ? anchor.bottom + 8 : anchor.top - 8 - h, 8, Math.max(8, vh - h - 8));
    const left = clamp(anchor.left - 4, 8, Math.max(8, vw - w - 8));
    setStyle({ top, left, ['--pop-shift' as string]: below ? '-4px' : '4px', ['--origin' as string]: below ? 'top left' : 'bottom left' });
  }, [anchor, prefer]);

  useLayoutEffect(() => {
    place();
    const ro = new ResizeObserver(place);
    if (ref.current) ro.observe(ref.current);
    window.addEventListener('resize', place);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [place]);

  // Focus once the box is placed: it is hidden until then, and a hidden field takes no focus.
  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const el = ta.current;
      el?.focus({ preventScroll: true });
      el?.setSelectionRange(el.value.length, el.value.length);
    });
    return () => cancelAnimationFrame(id);
  }, []);

  // The field grows with what is written, up to about six lines.
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  }, [reply]);

  useEffect(() => {
    const down = (e: PointerEvent) => {
      if (ref.current?.contains(e.target as Node)) return;
      // A stray click does not throw away a reply being written (Escape or × does).
      if (replyRef.current.trim()) return;
      onClose();
    };
    document.addEventListener('pointerdown', down, true);
    return () => document.removeEventListener('pointerdown', down, true);
  }, [onClose]);

  return createPortal(
    <div ref={ref} className="reply-box" style={style} role="dialog" aria-label={t('reply.title')}>
      <div className="reply-box-head">
        <div className="reply-box-quote" title={quote}>
          {quote}
        </div>
        <button type="button" className="icon-btn sm" title={t('common.close')} aria-label={t('common.close')} onClick={onClose}>
          <X size={14} strokeWidth={1.9} />
        </button>
      </div>
      <textarea
        ref={ta}
        className="reply-box-input"
        rows={1}
        value={reply}
        placeholder={t('reply.placeholder')}
        spellCheck={false}
        onChange={(e) => setReply(e.target.value)}
        onKeyDown={(e) => {
          // Never act on keys that belong to an input method's composition (Chinese, Japanese…).
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Enter' && !e.shiftKey && !e.altKey) {
            e.preventDefault();
            if (e.ctrlKey || e.metaKey) onSend(reply);
            else onAdd(reply);
          }
        }}
      />
      <div className="reply-box-foot">
        <button type="button" className="btn sm" title={editing ? t('reply.doneHint') : t('reply.addHint')} onClick={() => onAdd(reply)}>
          {editing ? t('reply.done') : t('reply.add')}
          <span className="reply-key">⏎</span>
        </button>
        <button type="button" className="btn sm primary" title={t('reply.sendHint')} onClick={() => onSend(reply)}>
          {t('reply.send')}
          <span className="reply-key">{MOD}⏎</span>
        </button>
      </div>
    </div>,
    document.body,
  );
}

export function SelectionReply({ threadId, scroller }: { threadId: ID; scroller: RefObject<HTMLDivElement | null> }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const [spot, setSpot] = useState<Spot | null>(null);
  const [box, setBox] = useState<{ text: string; anchor: Anchor } | null>(null);
  const [copied, copy] = useCopy(1400);
  const holding = useRef(false);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => {
    const root = scroller.current;
    if (!root) return;
    const place = () => {
      const found = holding.current ? null : selectionIn(root);
      if (!found) return setSpot(null);
      const box = root.getBoundingClientRect();
      const r = found.first;
      // Off the visible part of the conversation: no bar.
      if (r.bottom < box.top || r.top > box.bottom) return setSpot(null);
      const below = r.top - 44 < box.top;
      setSpot({ text: found.text, top: below ? r.bottom + 8 : r.top - 8, left: Math.min(Math.max(r.left + 4, box.left + 8), box.right - 8), below, anchor: found.anchor });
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

  // Another conversation: a box left open for the last one goes, and so does a bar over its
  // passage (its Reply would put that passage into this conversation's message).
  useEffect(() => {
    setBox(null);
    setSpot(null);
  }, [threadId]);

  const closeBox = useCallback(() => setBox(null), []);

  const reply = () => {
    if (!spot) return;
    setSpot(null);
    if (isMobile) {
      // A phone has no room for a box beside the passage: the card goes straight above the field.
      actions.addQuote(threadId, { text: spot.text });
      window.getSelection()?.removeAllRanges();
      focusComposer();
      return;
    }
    setBox({ text: spot.text, anchor: spot.anchor });
  };

  return (
    <>
      {/* Not over an open reply box: where a field keeps its own selection (Firefox), typing in the
          box would bring the bar back over the passage. */}
      {spot && !box
        ? createPortal(
            <div className={`sel-reply${spot.below ? ' below' : ''}`} style={{ top: spot.top, left: spot.left }} role="toolbar" aria-label={t('chat.selection')}>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={reply}>
                <Reply size={14} strokeWidth={1.9} />
                {t('chat.selReply')}
              </button>
              <span className="sel-reply-sep" aria-hidden />
              <button type="button" className={cx(copied && 'copied')} onMouseDown={(e) => e.preventDefault()} onClick={() => copy(spot.text)}>
                {copied ? <Check size={14} strokeWidth={2.2} /> : <Copy size={13} strokeWidth={1.9} />}
                {copied ? t('chat.selCopied') : t('chat.selCopy')}
              </button>
            </div>,
            document.body,
          )
        : null}
      {box ? (
        <ReplyBox
          quote={box.text}
          anchor={box.anchor}
          prefer="below"
          onClose={closeBox}
          onAdd={(r) => {
            actions.addQuote(threadId, { text: box.text, reply: r });
            setBox(null);
            focusComposer();
          }}
          onSend={(r) => {
            actions.addQuote(threadId, { text: box.text, reply: r }, true);
            setBox(null);
          }}
        />
      ) : null}
    </>
  );
}
