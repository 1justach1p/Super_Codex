import {
  Bot,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleDot,
  CircleHelp,
  Copy,
  Eye,
  FileSearch,
  FileText,
  FolderSearch,
  GitFork,
  Globe,
  Info,
  Layers,
  ListChecks,
  ListTree,
  MessagesSquare,
  LoaderCircle,
  Pencil,
  Plug,
  Search,
  Split,
  SquarePen,
  SquareTerminal,
  Target,
  Trash2,
  TriangleAlert,
  Undo2,
  Wrench,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ApprovalDecision, AssistantItem, CompactionItem, ID, Item, NoticeItem, ReasoningItem, Thread, TodoItem, ToolItem, ToolKind, TurnEndItem, UserItem } from '../../../shared/types.ts';
import '../i18n/mcp.ts';
import '../styles/mcp.css';
import { api } from '../api.ts';
import { getLocale, intlLocale, t as translate, useT } from '../i18n/index.ts';
import { messageSegments } from '../quotes.ts';
import { type Activity, segment } from '../segments.ts';
import { approvalReason, errorText, noticeText, refusalText, toolErrorText } from '../servertext.ts';
import { actions, reportError, run, toast, useStore } from '../store.ts';
import { Button, Collapse, Popover, Spinner, ThinkIcon, useCopy, useNow } from '../ui.tsx';
import { clockTime, compact, cx, duration } from '../util.ts';
import { DiffView } from './DiffView.tsx';
import { Markdown } from './Markdown.tsx';
import { ImageViewer } from './Media.tsx';
import { QuestionCard, QuestionSummary } from './Questions.tsx';
import { SelectionReply } from './SelectionReply.tsx';
import { FileChip } from './FileRef.tsx';
import { FindBar } from './FindBar.tsx';

const TOOL_ICON: Record<ToolKind, LucideIcon> = {
  shell: SquareTerminal,
  read: FileText,
  edit: Pencil,
  write: SquarePen,
  patch: Pencil,
  delete: Trash2,
  search: Search,
  glob: FolderSearch,
  list: ListTree,
  fetch: Globe,
  web_search: Globe,
  todo: ListChecks,
  task: Bot,
  mcp: Plug,
  think: Brain,
  image: Eye,
  question: CircleHelp,
  goal: Target,
  other: Wrench,
};

// ───────────────────────────── grouping ─────────────────────────────

interface Turn {
  id: ID;
  items: Item[];
  end?: TurnEndItem;
  /** The closing answer, shown after the divider. */
  final?: AssistantItem;
}

function groupTurns(items: Item[]): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | undefined;
  for (const it of items) {
    if (!cur || cur.id !== it.turnId) {
      cur = { id: it.turnId, items: [] };
      turns.push(cur);
    }
    if (it.type === 'turn_end') cur.end = it;
    else cur.items.push(it);
  }
  for (const t of turns) {
    if (!t.end || t.end.status === 'failed') continue;
    const last = t.items[t.items.length - 1];
    // The last thing said in a finished turn is its answer — unless it is the only thing said.
    if (last?.type === 'assistant' && t.items.some((x) => x !== last && (x.type === 'tool' || x.type === 'reasoning' || x.type === 'assistant'))) {
      t.final = last;
    }
  }
  return turns;
}

/**
 * The turns, each keeping its identity while it holds the same items: a delta changes one item,
 * and only the turn that has it renders again (the views of the others are memoised).
 */
function useTurns(items: Item[]): Turn[] {
  const last = useRef(new Map<ID, Turn>());
  return useMemo(() => {
    const kept = new Map<ID, Turn>();
    const turns = groupTurns(items).map((t) => {
      const old = last.current.get(t.id);
      const turn = old && old.end === t.end && old.final === t.final && old.items.length === t.items.length && old.items.every((x, i) => x === t.items[i]) ? old : t;
      kept.set(t.id, turn);
      return turn;
    });
    last.current = kept;
    return turns;
  }, [items]);
}

// ───────────────────────────── item views ─────────────────────────────

/**
 * Copy button: once the text is on the clipboard its icon springs to a green check, the button
 * tints green and a "Copied" label pops up over it for a moment — a click that obviously landed.
 */
function CopyButton({ text, label, size = 14 }: { text: string; label: string; size?: number }) {
  const t = useT();
  const [copied, copy] = useCopy();
  return (
    <button type="button" className={cx('icon-btn sm copy-btn', copied && 'copied')} title={copied ? undefined : label} aria-label={label} onClick={() => copy(text)}>
      <span className={cx('swap', copied && 'on')}>
        <Copy size={size} strokeWidth={1.7} />
        <Check size={size} strokeWidth={2.2} />
      </span>
      <span className="copy-tip" aria-hidden>
        {t('common.copied')}
      </span>
    </button>
  );
}

/**
 * Non-destructive rewind: a new tab holds the conversation up to just before this message,
 * with the message back in the composer so it can be edited and resent.
 */
async function rewindTo(thread: Thread, item: UserItem): Promise<void> {
  const list = useStore.getState().items[thread.id] ?? [];
  const at = list.findIndex((x) => x.id === item.id);
  let end: TurnEndItem | undefined;
  for (let i = at - 1; i >= 0; i--) {
    const x = list[i];
    if (x.type === 'turn_end') {
      end = x;
      break;
    }
  }
  if (!end) {
    // The very first message: nothing to keep, so start from an empty tab.
    await actions.newThread(item.text);
    return;
  }
  const th = await run(() => api.fork(thread.id, end.id));
  if (!th) return;
  useStore.setState((s) => ({ threads: { ...s.threads, [th.id]: th } }));
  // Quotes in the message come back as quote cards.
  actions.restoreDraft(th.id, item.text);
  await actions.openSession(th.sessionId, th.id);
}

/** `{base}.one` or `{base}.other` by the plural rules of the current language. */
function plural(base: string, n: number): string {
  const cat = new Intl.PluralRules(intlLocale()).select(n) === 'one' ? 'one' : 'other';
  return translate(`${base}.${cat}`, { n });
}

type Checkpoint = { available: boolean; reason?: string; files: { path: string; action: 'restore' | 'delete' }[] };

/**
 * Rewind asks first: it explains what happens and, when the host kept a snapshot of the
 * workspace from before this message, offers to put the changed files back too.
 */
function RewindButton({ thread, item }: { thread: Thread; item: UserItem }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [cp, setCp] = useState<Checkpoint | null>(null);
  const [restore, setRestore] = useState(true);
  const [busy, setBusy] = useState(false);
  const close = useCallback(() => {
    if (!busy) setOpen(false);
  }, [busy]);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setCp(null);
    setRestore(true);
    api
      .checkpoint(thread.id, item.id)
      .then((c) => alive && setCp(c))
      .catch(() => alive && setCp({ available: false, files: [] }));
    return () => {
      alive = false;
    };
  }, [open, thread.id, item.id]);

  const files = cp?.available ? cp.files : [];
  const go = async () => {
    setBusy(true);
    try {
      if (restore && files.length) {
        let out: { restored: string[]; removed: string[]; failed: string[] };
        try {
          out = await api.restoreCode(thread.id, item.id);
        } catch (e) {
          // 409: a turn is running. Nothing else happens.
          reportError(e);
          return;
        }
        const n = out.restored.length + out.removed.length;
        if (n) toast(plural('rewind.done', n), 'success', 2600);
        if (out.failed.length) toast(plural('rewind.failed', out.failed.length), 'warn', 7000);
      }
      setOpen(false);
      await rewindTo(thread, item);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button ref={ref} type="button" className={cx('icon-btn sm', open && 'active')} title={t('msg.rewind')} aria-label={t('msg.rewind')} aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Undo2 size={14} strokeWidth={1.7} />
      </button>
      <Popover open={open} onClose={close} anchor={ref} placement="top-end" noSheet>
        <div className="rw-pop">
          <div className="rw-title">{t('rewind.title')}</div>
          <div className="rw-text">{t('rewind.text')}</div>
          {!cp ? (
            <div className="rw-loading">
              <Spinner size={13} />
            </div>
          ) : !cp.available ? (
            // Why, as the host says it (no snapshot, handed off to another folder…), in the reader's language where known.
            <div className="rw-muted">{cp.reason ? refusalText(undefined, cp.reason, t) : t('rewind.restore.unavailable')}</div>
          ) : !files.length ? (
            <div className="rw-muted">{t('rewind.restore.none')}</div>
          ) : (
            <>
              <label className="rw-option">
                <input type="checkbox" checked={restore} onChange={(e) => setRestore(e.target.checked)} />
                <span>{plural('rewind.restore', files.length)}</span>
              </label>
              <div className={cx('rw-files', !restore && 'off')}>
                {files.map((f) => (
                  <div key={f.path} className="rw-file">
                    <span className="path" title={f.path}>
                      <bdi>{f.path}</bdi>
                    </span>
                    <span className={cx('act', f.action)}>{t(`rewind.files.${f.action}`)}</span>
                  </div>
                ))}
              </div>
            </>
          )}
          <div className="rw-foot">
            <Button size="sm" onClick={() => setOpen(false)} disabled={busy}>
              {t('common.cancel')}
            </Button>
            <Button size="sm" variant="primary" busy={busy} disabled={!cp} onClick={() => void go()}>
              {t('rewind.go')}
            </Button>
          </div>
        </div>
      </Popover>
    </>
  );
}

/** `@[title](thread:id)` in a message: the conversation it references, as a chip that opens it. */
const CHAT_REF = /@\[([^\]\n]*)\]\(thread:([\w-]+)\)/g;
function WithChatRefs({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(CHAT_REF)) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const id = m[2];
    parts.push(
      <button
        key={`${id}-${m.index}`}
        type="button"
        className="chat-ref"
        title={m[1]}
        onClick={() => {
          const th = useStore.getState().threads[id];
          if (th) void actions.openSession(th.sessionId, th.id);
          else toast(translate('chat.refGone'), 'info', 2000);
        }}
      >
        <MessagesSquare size={12} strokeWidth={2} />
        <span className="ellipsis">{m[1] || translate('tab.untitled')}</span>
      </button>,
    );
    last = m.index + m[0].length;
  }
  if (!parts.length) return <>{text}</>;
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}

/** A passage the message replies to (Reply on a selection): a quiet quote, a few lines; a click shows it all. */
function SentQuote({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div
      className={cx('bubble-quote', open && 'open')}
      title={open ? undefined : text}
      onClick={() => {
        // Selecting some of it is not a click on it.
        if (window.getSelection()?.isCollapsed !== false) setOpen((o) => !o);
      }}
    >
      {text}
    </div>
  );
}

/** A sent message: its quotes as quote blocks, the text around them as written. */
function MessageBody({ text }: { text: string }) {
  const segs = useMemo(() => messageSegments(text), [text]);
  if (segs.length === 1 && segs[0].kind === 'text') return <WithChatRefs text={text} />;
  return (
    <>
      {segs.map((s, i) =>
        s.kind === 'quote' ? (
          <SentQuote key={i} text={s.text} />
        ) : (
          <div key={i} className="bubble-text">
            <WithChatRefs text={s.text} />
          </div>
        ),
      )}
    </>
  );
}

/**
 * Whether a sent message is long enough to fold. A quote shows only a few lines of itself (a click
 * opens it), so it counts for those: a long passage with a short reply under it is not folded,
 * which would fade the reply out under the "…".
 */
function isLongMessage(text: string): boolean {
  let chars = 0;
  let lines = 0;
  for (const s of messageSegments(text)) {
    const shown = s.kind === 'quote' ? s.text.split('\n').slice(0, 4).join('\n').slice(0, 320) : s.text;
    chars += shown.length;
    lines += shown.split('\n').length;
  }
  return chars > 900 || lines > 14;
}

const UserBubble = memo(function UserBubble({ item, thread }: { item: UserItem; thread: Thread }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [viewing, setViewing] = useState<{ url: string; name: string; path?: string } | null>(null);
  const long = useMemo(() => isLongMessage(item.text), [item.text]);
  return (
    <div className="msg-user" data-item={item.id}>
      <div className="msg-user-col">
        {item.attachments?.length ? (
          <div className="attach-row end">
            {item.attachments.map((a) =>
              a.kind === 'image' && a.url ? (
                <button key={a.id} type="button" className="attach-thumb" title={a.path ?? a.name} onClick={() => setViewing({ url: a.url!, name: a.name, path: a.path })}>
                  <img src={a.url} alt={a.name} loading="lazy" />
                </button>
              ) : (
                <FileChip key={a.id} file={{ path: a.path ?? '', name: a.name, url: a.url, size: a.size }} />
              ),
            )}
          </div>
        ) : null}
        {viewing ? <ImageViewer src={viewing.url} name={viewing.name} path={viewing.path} onClose={() => setViewing(null)} /> : null}
        {item.text ? (
          <div className={cx('bubble', long && !open && 'clamped')}>
            <MessageBody text={item.text} />
            {long ? (
              <button type="button" className="bubble-more" onClick={() => setOpen((o) => !o)}>
                {open ? '−' : '…'}
              </button>
            ) : null}
          </div>
        ) : null}
        {item.steered ? <div className="msg-user-note">{t('turn.steered')}</div> : null}
        <div className="msg-user-foot">
          <span className="msg-user-time tnum">{clockTime(item.ts)}</span>
          {item.text ? <RewindButton thread={thread} item={item} /> : null}
          {item.text ? <CopyButton text={item.text} label={t('msg.copy')} /> : null}
        </div>
      </div>
    </div>
  );
});

const AssistantText = memo(function AssistantText({ item }: { item: AssistantItem }) {
  return (
    <div className="msg-assistant" data-item={item.id}>
      <Markdown text={item.text} streaming={item.streaming} />
    </div>
  );
});

const ReasoningRow = memo(function ReasoningRow({ item }: { item: ReasoningItem }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const [open, setOpen] = useState(false);
  const has = item.text.trim().length > 0;
  return (
    <div className="tool" data-item={item.id}>
      <button type="button" className={cx('tool-row', has && 'clickable')} onClick={() => has && setOpen((o) => !o)} aria-expanded={open}>
        {/* The phone app draws a brain here, the desktop app a bulb in a ring (references 4 and 5). */}
        {isMobile ? <Brain className="tool-icon" size={16} strokeWidth={1.6} /> : <ThinkIcon className="tool-icon" size={11} />}
        <span className={cx('tool-name', item.streaming && 'shimmer')}>{t('tool.thinking')}</span>
        {has ? <ChevronRight className={cx('tool-chevron', open && 'open')} size={13} strokeWidth={2} /> : null}
      </button>
      <Collapse open={open && has}>
        <div className="tool-body reasoning">
          <Markdown text={item.text} streaming={item.streaming} />
        </div>
      </Collapse>
    </div>
  );
});

/** Seconds left before the host skips an unanswered approval (its clock; a phone's may differ a little). */
function ApprovalCountdown({ expiresAt }: { expiresAt: number }) {
  const t = useT();
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);
  const s = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  return <div className="approval-reason">{s > 0 ? t('approval.autoSkip', { s }) : t('approval.autoSkipNow')}</div>;
}

function ApprovalCard({ item, thread }: { item: ToolItem; thread: Thread }) {
  const t = useT();
  const a = item.approval!;
  const [busy, setBusy] = useState<string | null>(null);
  const [answers, setAnswers] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const decide = async (decision: ApprovalDecision, extra: { optionId?: string; answers?: Record<string, string[]> } = {}) => {
    setBusy(extra.optionId ?? decision);
    await run(() => api.approve(thread.id, a.id, decision, extra));
    setBusy(null);
  };

  if (a.kind === 'question' && a.questions?.length) return <QuestionCard questions={a.questions} busy={busy} decide={decide} />;

  const title = a.kind === 'command' ? t('approval.command') : a.kind === 'edit' ? t('approval.edit') : a.kind === 'network' ? t('approval.network') : t('approval.tool');
  return (
    <div className="approval">
      <div className="approval-title">{title}</div>
      {a.reason ? <div className="approval-reason">{t('approval.reason', { reason: approvalReason(a.reason, t) })}</div> : null}
      {a.expiresAt ? <ApprovalCountdown expiresAt={a.expiresAt} /> : null}
      <div className="approval-actions">
        {a.options?.length ? (
          a.options.map((o) => (
            <Button key={o.id} size="sm" variant={o.kind === 'deny' ? 'ghost' : o.kind === 'allow' ? 'primary' : 'default'} busy={busy === o.id} onClick={() => void decide(o.kind, { optionId: o.id })}>
              {o.label}
            </Button>
          ))
        ) : (
          <>
            <Button size="sm" variant="primary" busy={busy === 'allow'} onClick={() => void decide('allow')}>
              {t('approval.allow')}
            </Button>
            <Button size="sm" busy={busy === 'allow_session'} onClick={() => void decide('allow_session')}>
              {t('approval.allowSession')}
            </Button>
            {a.kind === 'command' ? (
              <Button size="sm" busy={busy === 'allow_always'} onClick={() => void decide('allow_always')}>
                {t('approval.allowAlways')}
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" busy={busy === 'deny'} onClick={() => void decide('deny')}>
              {t('approval.deny')}
            </Button>
          </>
        )}
      </div>
    </div>
  );
}

function inputPreview(item: ToolItem): string | undefined {
  const inp = item.input as Record<string, unknown> | undefined;
  if (!inp) return undefined;
  if (item.kind === 'shell') return typeof inp.command === 'string' ? inp.command : undefined;
  if (item.kind === 'patch') return typeof inp.input === 'string' ? inp.input : undefined;
  if (item.kind === 'write') return typeof inp.content === 'string' ? inp.content : undefined;
  return undefined;
}

/** What a call is, as its row names it: a command left running in a persistent terminal reads "Terminal", one-shot commands "Shell". */
export function toolLabel(item: ToolItem, t: ReturnType<typeof useT>): string {
  return item.kind === 'mcp' && item.source ? item.source : item.kind === 'shell' && item.background ? t('tool.terminal') : t(`tool.${item.kind}`);
}

/** Scroll the conversation to a call it was asked to show (the status pills' lists), and flash it. */
function revealIn(el: HTMLElement): void {
  const scroller = el.closest<HTMLElement>('.chat-scroll');
  if (scroller) {
    // Following new content at the end would pull the view straight back down.
    scroller.dispatchEvent(new Event('sc:hold'));
    // Put the row a third of the way down, unless it already sits in the upper half. Once more
    // after the call (and its folded step) have opened: near the end there is no room to scroll
    // into before then.
    const go = () => {
      const y = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      if (y >= 8 && y <= scroller.clientHeight * 0.5) return;
      scroller.scrollTo({ top: Math.max(0, scroller.scrollTop + y - scroller.clientHeight * 0.3), behavior: 'smooth' });
    };
    requestAnimationFrame(go);
    window.setTimeout(go, 340);
  }
  el.classList.remove('revealed');
  void el.offsetWidth;
  el.classList.add('revealed');
  window.setTimeout(() => el.classList.remove('revealed'), 1900);
}

const ToolRow = memo(function ToolRow({ item, thread, onOpen }: { item: ToolItem; thread: Thread; onOpen?: (id: ID, open: boolean) => void }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const pending = item.status === 'pending' && item.approval?.state === 'pending';
  const [open, setOpenState] = useState(false);
  const toggle = () => {
    setOpenState(!open);
    onOpen?.(item.id, !open);
  };
  const expanded = open || pending;
  const failed = item.status === 'failed';
  const running = item.status === 'running';
  const Icon = failed ? TriangleAlert : TOOL_ICON[item.kind] ?? Wrench;
  const label = toolLabel(item, t);
  const title = item.kind === 'goal' ? goalToolTitle(item, t) : item.title || (item.kind === 'mcp' || item.kind === 'other' ? item.name : '');
  const preview = inputPreview(item);
  const error = unsaidError(item);
  const answered = item.kind === 'question' && item.status === 'completed' && !!item.approval?.questions?.length && !!item.output;
  const hasBody = !answered && (pending || !!item.output || !!item.diffs?.length || !!preview || !!error);
  const stats = item.diffs?.length ? item.diffs.reduce((n, d) => ({ a: n.a + d.added, r: n.r + d.removed }), { a: 0, r: 0 }) : undefined;

  // Asked to show this call (from the pills above the message box): open it and bring it into view.
  const box = useRef<HTMLDivElement>(null);
  const revealN = useStore((s) => (s.reveal?.id === item.id ? s.reveal.n : 0));
  useEffect(() => {
    if (!revealN) return;
    useStore.setState({ reveal: null });
    if (hasBody && !open) {
      setOpenState(true);
      onOpen?.(item.id, true);
    }
    if (box.current) revealIn(box.current);
  }, [revealN]);

  return (
    <div ref={box} className={cx('tool', failed && 'failed', (item.status === 'declined' || item.status === 'cancelled') && 'muted')} data-item={item.id}>
      <button type="button" className={cx('tool-row', hasBody && 'clickable')} onClick={() => hasBody && !pending && toggle()} aria-expanded={expanded}>
        <Icon className="tool-icon" size={isMobile ? 16 : 11} strokeWidth={1.6} />
        <span className={cx('tool-name', running && 'shimmer')}>{label}</span>
        <span className="tool-title ellipsis">{title}</span>
        {stats && (stats.a || stats.r) ? (
          <span className="tool-meta tnum">
            <span className="plus">+{stats.a}</span> <span className="minus">−{stats.r}</span>
          </span>
        ) : null}
        {item.status === 'declined' ? <span className="badge">{item.approval?.decidedBy === 'timeout' ? t('tool.skippedTimeout') : t('tool.declined')}</span> : null}
        {item.status === 'cancelled' ? <span className="badge">{t('tool.cancelled')}</span> : null}
        {pending ? <span className="badge orange">{t('approval.waiting')}</span> : null}
        {failed && typeof item.exitCode === 'number' ? <span className="tool-meta">{t('tool.exit', { code: item.exitCode })}</span> : null}
        {hasBody && !pending ? <ChevronRight className={cx('tool-chevron', expanded && 'open')} size={13} strokeWidth={2} /> : null}
      </button>
      <Collapse open={expanded && hasBody}>
        <div className="tool-body">
          {item.kind === 'shell' && preview ? <pre className="tool-cmd">{preview}</pre> : null}
          {item.diffs?.length
            ? item.diffs.map((d, i) => (
                <div key={i} className="tool-diff">
                  <button type="button" className="tool-diff-head" onClick={() => actions.openFile(relPath(d.path))} title={d.path}>
                    <span className="ellipsis">{shortPath(d.path)}</span>
                    <span className="tnum">
                      <span className="plus">+{d.added}</span> <span className="minus">−{d.removed}</span>
                    </span>
                  </button>
                  <DiffView diff={d.diff} file={d.path} maxHeight={340} />
                </div>
              ))
            : null}
          {!item.diffs?.length && (item.kind === 'patch' || item.kind === 'write') && preview && pending ? <pre className="tool-out">{preview}</pre> : null}
          {item.output && !(item.diffs?.length && item.status === 'completed') ? (
            <pre className={cx('tool-out', failed && 'err')}>{item.output}</pre>
          ) : !item.output && item.kind === 'shell' && item.status === 'completed' ? (
            <div className="tool-empty">{t('tool.noOutput')}</div>
          ) : null}
          {item.outputTruncated ? <div className="tool-empty">{t('tool.truncated')}</div> : null}
          {error ? <pre className="tool-out err">{toolErrorText(error, t)}</pre> : null}
          {pending ? <ApprovalCard item={item} thread={thread} /> : null}
        </div>
      </Collapse>
      {answered ? <QuestionSummary item={item} /> : null}
    </div>
  );
});

/** The reason a tool call failed, unless its output already says it (a failed tool's output usually is the reason). */
function unsaidError(item: ToolItem): string | undefined {
  const e = item.error?.trim();
  if (!e) return undefined;
  if (!item.output) return e;
  return item.output.replace(/\s+/g, ' ').includes(e.replace(/…$/, '')) ? undefined : e;
}

function shortPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : parts.join('/');
}

/** Make an absolute path workspace-relative when it lies inside the active workspace. */
function relPath(p: string): string {
  const s = useStore.getState();
  const se = s.activeSessionId ? s.sessions[s.activeSessionId] : undefined;
  const ws = se ? s.workspaces.find((w) => w.id === se.workspaceId) : undefined;
  const norm = p.replace(/\\/g, '/');
  if (ws) {
    const root = ws.path.replace(/\\/g, '/').replace(/\/$/, '');
    if (norm.toLowerCase().startsWith(root.toLowerCase() + '/')) return norm.slice(root.length + 1);
  }
  return norm;
}

/**
 * The turn's plan, as Claude Code shows it: one card under the latest thing in the turn, not
 * where the plan was first written. When the turn ends normally the step still in progress is
 * checked off; a stopped or failed turn leaves it unchecked and no longer spinning.
 */
const TodoCard = memo(function TodoCard({ item, end }: { item: TodoItem; end?: TurnEndItem }) {
  const todos = item.todos.map((x) => (x.status === 'in_progress' && end?.status === 'completed' ? { ...x, status: 'completed' as const } : x));
  const done = todos.filter((x) => x.status === 'completed').length;
  return (
    <div className={cx('todo', end && 'ended')} data-item={item.id}>
      <div className="todo-head">
        <ListChecks size={14} strokeWidth={1.7} />
        <span className="tnum">
          {done}/{todos.length}
        </span>
        {item.explanation ? <span className="dim ellipsis">{item.explanation}</span> : null}
      </div>
      {todos.map((x, i) => (
        <div key={i} className={cx('todo-row', x.status)}>
          {x.status === 'completed' ? (
            <CircleCheck size={14} strokeWidth={1.8} />
          ) : x.status === 'in_progress' ? (
            end ? <CircleDot size={14} strokeWidth={1.8} /> : <LoaderCircle className="spin" size={14} strokeWidth={1.8} />
          ) : (
            <CircleDashed size={14} strokeWidth={1.6} />
          )}
          <span>{x.text}</span>
        </div>
      ))}
    </div>
  );
});

/** "12 min · 45.2k tokens" for a goal notice. */
function goalUsage(d: NoticeItem['data'], t: ReturnType<typeof useT>): string {
  const seconds = Number(d?.seconds ?? 0);
  const tokens = Number(d?.tokens ?? 0);
  const budget = Number(d?.budget ?? 0);
  const time = duration(seconds * 1000);
  if (!tokens && !budget) return time;
  return `${time} · ${budget ? t('goal.tokensOf', { n: compact(tokens), budget: compact(budget) }) : t('goal.tokens', { n: compact(tokens) })}`;
}

/** What the server says about the standing goal (`/goal`), in the interface's language. */
function goalNoticeText(item: NoticeItem, t: ReturnType<typeof useT>): string | undefined {
  const d = item.data;
  const usage = goalUsage(d, t);
  switch (item.code) {
    case 'GOAL_CONTINUE':
      return t('notice.goalContinue');
    case 'GOAL_DONE':
      return d ? t('notice.goalDoneUsage', { usage }) : t('notice.goalDone');
    case 'GOAL_BLOCKED':
      return t('notice.goalBlocked');
    case 'GOAL_PAUSED': {
      const why = d?.reason ?? (/stopped/.test(item.text) ? 'interrupted' : /failed/.test(item.text) ? 'error' : /checks/.test(item.text) ? 'budget' : 'user');
      return why === 'interrupted' ? t('notice.goalPausedStopped') : why === 'error' ? t('notice.goalPausedFailed') : why === 'budget' ? t('notice.goalPausedBudget') : t('notice.goalPaused');
    }
    case 'GOAL_STALLED':
      return t('notice.goalStalled');
    case 'GOAL_USAGE':
      return t('notice.goalUsage');
    case 'GOAL_BUDGET':
      return t('notice.goalBudget', { usage });
    case 'GOAL_UNMET':
      return t('notice.goalUnmet', { usage });
    case 'GOAL_BUDGET_SPENT':
      return t('notice.goalBudgetSpent');
    case 'GOAL_CLEARED':
      return t('notice.goalCleared');
    case 'GOAL_NONE':
      return /no goal to clear/i.test(item.text) ? t('notice.goalNoneToClear') : t('notice.goalNone');
    case 'GOAL_RESUMED':
      return t('notice.goalResumed');
    case 'GOAL_UPDATED':
      return t('notice.goalUpdated', { objective: String(d?.objective ?? '') });
    case 'GOAL_CREATED':
      return t('notice.goalCreated', { objective: String(d?.objective ?? '') });
    case 'GOAL_STATUS':
      if (!d) return undefined;
      return d.status === 'complete' && /already achieved/.test(item.text) ? t('notice.goalAlreadyDone') : t('notice.goalStatus', { status: t(`goal.status.${d.status}`), usage, objective: String(d.objective ?? '') });
    default:
      return undefined;
  }
}

/** A goal tool call, by what it did: "Complete", "Read", or the objective it set. */
function goalToolTitle(item: ToolItem, t: ReturnType<typeof useT>): string {
  if (item.name === 'update_goal' && item.title) return t(`goal.status.${item.title}`);
  if (item.name === 'get_goal') return t('goal.toolRead');
  return item.title;
}

const NoticeRow = memo(function NoticeRow({ item }: { item: NoticeItem }) {
  const t = useT();
  const I = item.level === 'error' ? CircleAlert : item.level === 'warn' ? TriangleAlert : Info;
  // The server's English, in the interface's language where it is a sentence we know.
  let text = noticeText(item.code, item.text, t);
  if (item.code === 'WAKE') {
    // The turn below was started by the app, not typed: a background command of the agent's ended.
    const m = /^Background command finished \(exit code ([^)]*)\): ([\s\S]*)$/.exec(item.text);
    if (m) text = t('notice.wake', { code: m[1], command: m[2] });
  } else if (item.code === 'GOAL_CHECK') {
    const m = /(\d+)\/(\d+)/.exec(item.text);
    if (m) text = t('notice.goalCheck', { n: m[1], max: m[2] });
  } else if (item.code === 'EMPTY_ANSWER') text = t('notice.emptyAnswer');
  else if (item.code === 'WORKTREE_HANDOFF' && item.data?.path) text = t(item.data.to === 'local' ? 'notice.worktreeHandoff.local' : 'notice.worktreeHandoff.worktree', { path: String(item.data.path) });
  else if (item.code === 'RUNTIME_OFF_SWITCHED') {
    // The conversation left an outside client that is switched off and goes on in the built-in engine.
    const m = /^This conversation ran through ([\s\S]*), an outside client that is switched off\. It continues with ([\s\S]*) in the built-in engine\.$/.exec(item.text);
    if (m) text = t('notice.runtimeOffSwitched', { client: m[1], model: m[2] });
  } else if (item.code?.startsWith('GOAL_')) text = goalNoticeText(item, t) ?? text;
  return (
    <div className={cx('notice', item.level)} data-item={item.id}>
      <I size={14} strokeWidth={1.8} />
      <span>{text}</span>
    </div>
  );
});

const CompactionRow = memo(function CompactionRow({ item }: { item: CompactionItem }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  // `summary` is the model-written summary; `note` is a status line (token figures, failure reason).
  const body = [item.summary, item.note].filter((s) => s?.trim()).join('\n\n');
  return (
    <div className="compaction" data-item={item.id}>
      <button type="button" className="compaction-line" onClick={() => body && setOpen((o) => !o)}>
        <span className="rule" />
        <Layers size={13} strokeWidth={1.7} />
        <span className={cx(item.streaming && 'shimmer')}>{item.streaming ? t('notice.compacting') : item.auto ? t('notice.compactedAuto') : t('notice.compacted')}</span>
        {body && !item.streaming ? <ChevronRight className={cx('tool-chevron', open && 'open')} size={13} strokeWidth={2} /> : null}
        <span className="rule" />
      </button>
      <Collapse open={open && !!body}>
        <div className="tool-body reasoning">
          <Markdown text={body} />
        </div>
      </Collapse>
    </div>
  );
});

function TurnFooter({ turn, thread }: { turn: Turn; thread: Thread }) {
  const t = useT();
  const end = turn.end!;
  const answer = turn.final ?? ([...turn.items].reverse().find((x) => x.type === 'assistant') as AssistantItem | undefined);
  // Under the answer: how long the turn took. When it finished is in the tooltip.
  const isMobile = useStore((st) => st.isMobile);
  const when = clockTime(end.ts);
  const label = end.status === 'interrupted' ? t('turn.interrupted') : isMobile ? duration(end.durationMs) : t('turn.worked', { d: duration(end.durationMs) });
  const tip = [t('turn.worked', { d: duration(end.durationMs) }), when, end.model ? `${end.model}${end.providerName ? ` · ${end.providerName}` : ''}` : '', end.usage && (end.usage.inputTokens || end.usage.outputTokens) ? t('turn.tokens', { in: compact(end.usage.inputTokens), out: compact(end.usage.outputTokens) }) : '']
    .filter(Boolean)
    .join('\n');
  return (
    <div className="turn-foot">
      {answer ? <CopyButton text={answer.text} label={t('turn.copy')} /> : null}
      <button
        type="button"
        className="icon-btn sm"
        title={t('turn.fork')}
        aria-label={t('turn.fork')}
        onClick={async () => {
          const th = await run(() => api.fork(thread.id, end.id));
          if (th) {
            useStore.setState((s) => ({ threads: { ...s.threads, [th.id]: th } }));
            await actions.openSession(th.sessionId, th.id);
            toast(t('tab.fork'), 'success', 1800);
          }
        }}
      >
        <Split size={14} strokeWidth={1.7} />
      </button>
      <span className="turn-time" title={tip}>
        {label}
      </span>
    </div>
  );
}

function TurnError({ end }: { end: TurnEndItem }) {
  const t = useT();
  if (end.error === 'NO_MODEL') {
    return (
      <div className="turn-error">
        <CircleAlert size={15} strokeWidth={1.8} />
        <div className="grow">{t('notice.noModel')}</div>
        <Button size="sm" onClick={() => actions.modal({ type: 'settings', tab: 'providers' })}>
          {t('composer.setupModels')}
        </Button>
      </div>
    );
  }
  if (end.error === 'RUNTIME_OFF') {
    return (
      <div className="turn-error">
        <CircleAlert size={15} strokeWidth={1.8} />
        <div className="grow">{t('notice.runtimeOff')}</div>
        <Button size="sm" onClick={() => actions.modal({ type: 'settings', tab: 'providers' })}>
          {t('composer.setupModels')}
        </Button>
      </div>
    );
  }
  return (
    <div className="turn-error">
      <CircleAlert size={15} strokeWidth={1.8} />
      <div className="grow" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
        {end.error ? errorText(end.error, t) : t('turn.failed')}
      </div>
    </div>
  );
}

function renderItem(it: Item, thread: Thread) {
  switch (it.type) {
    case 'user':
      return <UserBubble key={it.id} item={it} thread={thread} />;
    case 'assistant':
      return <AssistantText key={it.id} item={it} />;
    case 'reasoning':
      return <ReasoningRow key={it.id} item={it} />;
    case 'tool':
      return <ToolRow key={it.id} item={it} thread={thread} />;
    case 'notice':
      return <NoticeRow key={it.id} item={it} />;
    case 'compaction':
      return <CompactionRow key={it.id} item={it} />;
    default:
      return null;
  }
}

// ───────────────────────────── steps and tool groups ─────────────────────────────


type Category = 'cmd' | 'edit' | 'read' | 'search' | 'web' | 'other';
const CATEGORY: Partial<Record<ToolKind, Category>> = { shell: 'cmd', edit: 'edit', write: 'edit', patch: 'edit', delete: 'edit', read: 'read', search: 'search', glob: 'search', list: 'search', fetch: 'web', web_search: 'web' };
const CATEGORY_ORDER: Category[] = ['cmd', 'edit', 'read', 'search', 'web', 'other'];

/** "Ran 3 commands, edited 2 files and used 1 other tool" in the reader's language. */
function summarize(tools: ToolItem[], t: ReturnType<typeof useT>): string {
  const counts = new Map<Category, number>();
  for (const x of tools) {
    const c = CATEGORY[x.kind] ?? 'other';
    counts.set(c, (counts.get(c) ?? 0) + 1);
  }
  const parts = CATEGORY_ORDER.filter((c) => counts.get(c)).map((c) => {
    const n = counts.get(c)!;
    return t(`group.${c}.${n === 1 ? 'one' : 'many'}`, { n });
  });
  let s = parts.length <= 1 ? (parts[0] ?? '') : parts.length === 2 ? parts.join(t('group.and')) : parts.slice(0, -1).join(t('group.comma')) + t('group.lastComma') + parts[parts.length - 1];
  if (getLocale() !== 'zh-CN') s = s.charAt(0).toUpperCase() + s.slice(1);
  return s;
}

/**
 * Calls that must stay visible on their own row even when their step is folded: what went
 * wrong, what waits for the user, what the user answered, and the goal changing hands.
 */
const sticky = (x: Activity) =>
  x.type === 'tool' && (x.status === 'failed' || x.status === 'declined' || (x.status === 'pending' && x.approval?.state === 'pending') || x.kind === 'question' || (x.kind === 'goal' && x.name !== 'get_goal'));

function renderActivity(x: Activity, thread: Thread, onOpen?: (id: ID, open: boolean) => void) {
  return x.type === 'tool' ? <ToolRow key={x.id} item={x} thread={thread} onOpen={onOpen} /> : <ReasoningRow key={x.id} item={x} />;
}

/**
 * One step's tool calls. While the step runs every call has its own row; once it is over the
 * calls fold into a single summary row that expands in place.
 */
const ToolGroup = memo(function ToolGroup({ items, done, thread }: { items: Activity[]; done: boolean; thread: Thread }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const expandAll = useStore((s) => s.expandTools);
  const [expanded, setExpanded] = useState(false);
  const opened = useRef(new Set<ID>());
  const [forced, setForced] = useState(false);
  const onOpen = useCallback((id: ID, open: boolean) => {
    if (open) opened.current.add(id);
    else opened.current.delete(id);
  }, []);
  const keep = items.filter(sticky);
  const folded = items.filter((x) => !sticky(x));
  const tools = folded.filter((x): x is ToolItem => x.type === 'tool');
  const foldable = done && !expandAll && tools.length > 0;
  // A call asked for from the pills above the message box may sit in a folded step: open it.
  const revealId = useStore((s) => s.reveal?.id);
  useEffect(() => {
    if (revealId && foldable && folded.some((x) => x.id === revealId)) setExpanded(true);
  }, [revealId, foldable]);
  // A row the reader opened while the step ran stays in view when the step folds.
  useLayoutEffect(() => {
    if (foldable && opened.current.size) setForced(true);
  }, [foldable]);
  const open = !foldable || expanded || forced;
  return (
    <div className={cx('tool-group', foldable && 'folded', open && 'open')}>
      {foldable ? (
        <button
          type="button"
          className="tool-row clickable tool-summary"
          aria-expanded={open}
          onClick={() => {
            if (forced) {
              setForced(false);
              setExpanded(false);
            } else setExpanded((o) => !o);
          }}
        >
          <Wrench className="tool-icon" size={isMobile ? 15 : 11} strokeWidth={1.7} />
          <span className="tool-summary-text ellipsis">{summarize(tools, t)}</span>
          <ChevronRight className={cx('tool-chevron', open && 'open')} size={13} strokeWidth={2} />
        </button>
      ) : null}
      <Collapse open={open}>{(foldable ? folded : items).map((x) => renderActivity(x, thread, onOpen))}</Collapse>
      {foldable ? keep.map((x) => renderActivity(x, thread)) : null}
    </div>
  );
});

const TurnView = memo(function TurnView({ turn, thread, showReasoning }: { turn: Turn; thread: Thread; showReasoning: boolean }) {
  // Only the newest plan of a turn is shown (earlier snapshots would just repeat it), and it sits
  // under the latest thing in the turn — the reader follows it there, not back where it began.
  const lastTodo = [...turn.items].reverse().find((x): x is TodoItem => x.type === 'todo');
  const seq = turn.items.filter((x) => x.type !== 'todo' && (showReasoning || x.type !== 'reasoning'));
  const segs = segment(seq, !!turn.end);
  return (
    <div className="turn">
      {segs.map((s) => (s.kind === 'rule' ? <div key={s.id} className="turn-rule" /> : s.kind === 'group' ? <ToolGroup key={s.id} items={s.items} done={s.done} thread={thread} /> : renderItem(s.item, thread)))}
      {lastTodo ? <TodoCard item={lastTodo} end={turn.end} /> : null}
      {turn.end?.status === 'failed' ? <TurnError end={turn.end} /> : null}
      {turn.end ? <TurnFooter turn={turn} thread={thread} /> : null}
    </div>
  );
});

/** Braille-dot spinner, as in the phone app's footer while a turn runs. */
function DotSpinner() {
  return (
    <span className="dot-spin" aria-hidden="true">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <i key={i} />
      ))}
    </span>
  );
}

/** Footer of the turn in progress: activity dots, fork from the last finished turn, elapsed time. */
function RunningRow({ thread, items }: { thread: Thread; items: Item[] }) {
  const now = useNow(1000);
  const t = useT();
  const start = thread.runStartedAt ?? now;
  const lastEnd = useMemo(() => [...items].reverse().find((x): x is TurnEndItem => x.type === 'turn_end'), [items]);
  const waiting = thread.status === 'waiting';
  return (
    <div className="turn-foot running-foot" role="status">
      <span className="icon-btn sm static">
        <DotSpinner />
      </span>
      {lastEnd ? (
        <button
          type="button"
          className="icon-btn sm"
          title={t('turn.fork')}
          aria-label={t('turn.fork')}
          onClick={async () => {
            const th = await run(() => api.fork(thread.id, lastEnd.id));
            if (th) {
              useStore.setState((s) => ({ threads: { ...s.threads, [th.id]: th } }));
              await actions.openSession(th.sessionId, th.id);
            }
          }}
        >
          <Split size={14} strokeWidth={1.7} />
        </button>
      ) : null}
      <span className={cx('turn-time tnum', !waiting && 'shimmer')}>{waiting ? t('approval.waiting') : duration(now - start)}</span>
    </div>
  );
}

// ───────────────────────────── message rail ─────────────────────────────

function Rail({ items, scroller }: { items: Item[]; scroller: React.RefObject<HTMLDivElement | null> }) {
  // The same list while only other items change (a streamed answer), so the scroll listener and
  // its measuring are not redone on every delta.
  const lastUsers = useRef<UserItem[]>([]);
  const users = useMemo(() => {
    const next = items.filter((i): i is UserItem => i.type === 'user' && !!i.text).slice(-24);
    const prev = lastUsers.current;
    if (next.length === prev.length && next.every((u, i) => u === prev[i])) return prev;
    return (lastUsers.current = next);
  }, [items]);
  const [current, setCurrent] = useState<ID | null>(null);
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const mid = el.getBoundingClientRect().top + el.clientHeight * 0.4;
      let cur: ID | null = null;
      for (const u of users) {
        const node = el.querySelector<HTMLElement>(`[data-item="${u.id}"]`);
        if (node && node.getBoundingClientRect().top <= mid) cur = u.id;
      }
      setCurrent(cur ?? users[0]?.id ?? null);
    };
    onScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [users, scroller]);
  if (users.length < 2) return null;
  return (
    <div className="rail">
      {users.map((u) => (
        <button
          key={u.id}
          type="button"
          className={cx('rail-tick', current === u.id && 'on')}
          title={u.text.slice(0, 120)}
          onClick={() => scroller.current?.querySelector(`[data-item="${u.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
        />
      ))}
    </div>
  );
}

// ───────────────────────────── transcript ─────────────────────────────

export function Transcript({ thread, items, empty }: { thread: Thread; items: Item[]; empty: React.ReactNode }) {
  const t = useT();
  const showReasoning = useStore((s) => s.settings?.showReasoning ?? true);
  const loaded = useStore((s) => !!s.loaded[thread.id]);
  const scroller = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [away, setAway] = useState(false);
  const turns = useTurns(items);

  const toBottom = useCallback((smooth = false) => {
    const el = scroller.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  /**
   * The reader is selecting text: a button is held down in the conversation, or some of it is
   * selected. Following new content then would slide the text under the pointer and wreck the
   * selection, so the view holds still until the selection is let go.
   */
  const holding = useRef(false);
  const selecting = useCallback(() => {
    if (holding.current) return true;
    const sel = window.getSelection();
    return !!sel && !sel.isCollapsed && !!sel.anchorNode && !!scroller.current?.contains(sel.anchorNode);
  }, []);
  // Showing a call further up (the pills' lists) holds the view for a moment, while it scrolls there.
  const holdUntil = useRef(0);
  const follow = useCallback(() => {
    if (stick.current && !selecting() && Date.now() > holdUntil.current) toBottom();
  }, [selecting, toBottom]);

  // Follow new content only while the reader is already at the bottom (and not selecting).
  useLayoutEffect(() => {
    follow();
  }, [items, follow]);

  // Opening another conversation starts at its end.
  useLayoutEffect(() => {
    stick.current = true;
    setAway(false);
    toBottom();
  }, [thread.id, loaded, toBottom]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      // Only allow rounding error between CSS pixels and scrollTop. Even a short
      // deliberate scroll up must pause the next streaming update.
      stick.current = gap <= 1;
      setAway(gap > 280);
    };
    const onWheel = (e: WheelEvent) => {
      if (e.deltaY < 0 && el.scrollHeight > el.clientHeight) stick.current = false;
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('scroll', onScroll, { passive: true });
    let holdTimer: number | undefined;
    const onHold = () => {
      stick.current = false;
      holdUntil.current = Date.now() + 1200;
      // Still at the end once there (the call was already in view): keep following.
      window.clearTimeout(holdTimer);
      holdTimer = window.setTimeout(onScroll, 1250);
    };
    el.addEventListener('sc:hold', onHold);
    // Content can grow without a scroll event (images, expanding rows).
    const ro = new ResizeObserver(follow);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    // A mouse or pen held down in the conversation is (or may become) a text selection; a finger
    // scrolls instead. Once the selection is let go, the view catches up with what came meanwhile.
    const down = (e: PointerEvent) => {
      if (e.button === 0 && e.pointerType !== 'touch') holding.current = true;
    };
    const up = () => {
      if (!holding.current) return;
      holding.current = false;
      follow();
    };
    const selChange = () => {
      if (!holding.current) follow();
    };
    el.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    document.addEventListener('selectionchange', selChange);
    return () => {
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
      window.clearTimeout(holdTimer);
      el.removeEventListener('sc:hold', onHold);
      ro.disconnect();
      el.removeEventListener('pointerdown', down);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.removeEventListener('selectionchange', selChange);
    };
  }, [follow]);

  const active = thread.status === 'running' || thread.status === 'waiting';
  return (
    <div className="chat-scroll-wrap">
      <div className="chat-scroll" ref={scroller}>
        <div className="chat-col">
          {!loaded ? (
            <div className="chat-loading">
              <span className="spinner" />
            </div>
          ) : turns.length === 0 ? (
            empty
          ) : (
            turns.map((turn) => <TurnView key={turn.id} turn={turn} thread={thread} showReasoning={showReasoning} />)
          )}
          {active && loaded ? <RunningRow thread={thread} items={items} /> : null}
          <div className="chat-pad" />
        </div>
      </div>
      <Rail items={items} scroller={scroller} />
      <SelectionReply threadId={thread.id} scroller={scroller} />
      <FindBar scroller={scroller} items={items} />
      <button
        type="button"
        className={cx('jump-bottom', away && 'show', active && 'busy')}
        title={t('chat.jumpBottom')}
        aria-hidden={!away}
        tabIndex={away ? 0 : -1}
        onClick={() => {
          stick.current = true;
          toBottom(true);
        }}
      >
        <ChevronDown size={18} strokeWidth={2} />
      </button>
    </div>
  );
}

export { FileSearch };
