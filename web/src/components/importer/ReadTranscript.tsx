// Read-only rendering of an imported transcript, in the visual language of the live one
// (components/Transcript.tsx) but with no thread behind it: nothing here can act or stream.
import {
  Bot,
  Brain,
  ChevronRight,
  CircleAlert,
  CircleCheck,
  CircleDashed,
  CircleHelp,
  Eye,
  FileText,
  FolderSearch,
  Globe,
  Info,
  Layers,
  ListChecks,
  ListTree,
  LoaderCircle,
  Pencil,
  Plug,
  Search,
  SquarePen,
  SquareTerminal,
  Target,
  Trash2,
  TriangleAlert,
  Wrench,
} from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import type { CompactionItem, ID, Item, NoticeItem, ReasoningItem, TodoItem, ToolItem, ToolKind, TurnEndItem, UserItem } from '../../../../shared/types.ts';
import { useT } from '../../i18n/index.ts';
import { Collapse } from '../../ui.tsx';
import { clockTime, cx, duration } from '../../util.ts';
import { DiffView } from '../DiffView.tsx';
import { Markdown } from '../Markdown.tsx';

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

interface Turn {
  id: ID;
  items: Item[];
  end?: TurnEndItem;
}

function groupTurns(items: Item[]): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | undefined;
  for (const it of items) {
    if (!cur || cur.id !== it.turnId || cur.end) {
      cur = { id: `${it.turnId}:${turns.length}`, items: [] };
      turns.push(cur);
    }
    if (it.type === 'turn_end') cur.end = it;
    else cur.items.push(it);
  }
  return turns;
}

// ───────────────────────────── items ─────────────────────────────

const UserBubble = memo(function UserBubble({ item }: { item: UserItem }) {
  const [open, setOpen] = useState(false);
  const long = item.text.length > 700 || item.text.split('\n').length > 12;
  return (
    <div className="imp-user">
      <div className="imp-user-col">
        {item.attachments?.length ? (
          <div className="imp-attach">
            {item.attachments.map((a) => (
              <span key={a.id} className="imp-attach-chip" title={a.path ?? a.name}>
                <FileText size={12} strokeWidth={1.8} />
                <span className="ellipsis">{a.name}</span>
              </span>
            ))}
          </div>
        ) : null}
        {item.text ? (
          <div className={cx('imp-bubble', long && !open && 'clamped')}>
            {item.text}
            {long ? (
              <button type="button" className="imp-bubble-more" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
                {open ? '−' : '…'}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
});

const Reasoning = memo(function Reasoning({ item }: { item: ReasoningItem }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const has = item.text.trim().length > 0;
  return (
    <div className="imp-tool">
      <button type="button" className={cx('imp-tool-row', has && 'clickable')} onClick={() => has && setOpen((o) => !o)} aria-expanded={has ? open : undefined} disabled={!has}>
        <Brain className="imp-tool-icon" size={14} strokeWidth={1.7} />
        <span className="imp-tool-name">{t('imp.tool.thinking')}</span>
        {item.durationMs && item.durationMs >= 1000 ? <span className="imp-tool-meta">{duration(item.durationMs)}</span> : null}
        {has ? <ChevronRight className={cx('imp-tool-chev', open && 'open')} size={13} strokeWidth={2} /> : null}
      </button>
      <Collapse open={open && has}>
        <div className="imp-tool-body reasoning">
          <Markdown text={item.text} />
        </div>
      </Collapse>
    </div>
  );
});

function commandOf(item: ToolItem): string | undefined {
  const inp = item.input as Record<string, unknown> | undefined;
  if (!inp || item.kind !== 'shell') return undefined;
  const c = inp.command;
  return typeof c === 'string' ? c : Array.isArray(c) ? c.join(' ') : undefined;
}

function shortPath(p: string): string {
  const parts = p.replace(/\\/g, '/').split('/');
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : parts.join('/');
}

const Tool = memo(function Tool({ item }: { item: ToolItem }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const failed = item.status === 'failed';
  const muted = item.status === 'declined' || item.status === 'cancelled';
  const Icon = failed ? TriangleAlert : (TOOL_ICON[item.kind] ?? Wrench);
  const label = item.kind === 'mcp' && item.source ? item.source : t(`imp.tool.${item.kind in TOOL_ICON ? item.kind : 'other'}`);
  const title = item.title || (item.kind === 'mcp' || item.kind === 'other' ? item.name : '');
  const cmd = commandOf(item);
  const hasBody = !!item.output || !!item.diffs?.length || !!item.error || (!!cmd && cmd !== title);
  const stats = item.diffs?.length ? item.diffs.reduce((n, d) => ({ a: n.a + d.added, r: n.r + d.removed }), { a: 0, r: 0 }) : undefined;
  return (
    <div className={cx('imp-tool', failed && 'failed', muted && 'muted')}>
      <button type="button" className={cx('imp-tool-row', hasBody && 'clickable')} onClick={() => hasBody && setOpen((o) => !o)} aria-expanded={hasBody ? open : undefined} disabled={!hasBody}>
        <Icon className="imp-tool-icon" size={14} strokeWidth={1.7} />
        <span className="imp-tool-name">{label}</span>
        <span className="imp-tool-title ellipsis">{title}</span>
        {stats && (stats.a || stats.r) ? (
          <span className="imp-tool-meta tnum">
            <span className="plus">+{stats.a}</span> <span className="minus">−{stats.r}</span>
          </span>
        ) : null}
        {item.status === 'declined' ? <span className="badge">{t('imp.tool.declined')}</span> : null}
        {item.status === 'cancelled' ? <span className="badge">{t('imp.tool.cancelled')}</span> : null}
        {failed && typeof item.exitCode === 'number' ? <span className="imp-tool-meta">{t('imp.tool.exit', { code: item.exitCode })}</span> : null}
        {hasBody ? <ChevronRight className={cx('imp-tool-chev', open && 'open')} size={13} strokeWidth={2} /> : null}
      </button>
      <Collapse open={open && hasBody}>
        <div className="imp-tool-body">
          {cmd ? <pre className="imp-cmd">{cmd}</pre> : null}
          {item.diffs?.map((d, i) => (
            <div key={i} className="imp-diff">
              <div className="imp-diff-head" title={d.path}>
                <span className="ellipsis">{shortPath(d.path)}</span>
                <span className="tnum">
                  <span className="plus">+{d.added}</span> <span className="minus">−{d.removed}</span>
                </span>
              </div>
              <DiffView diff={d.diff} file={d.path} maxHeight={300} />
            </div>
          ))}
          {item.output && !(item.diffs?.length && item.status === 'completed') ? <pre className={cx('imp-out', failed && 'err')}>{item.output}</pre> : null}
          {!item.output && item.kind === 'shell' && item.status === 'completed' ? <div className="imp-tool-empty">{t('imp.tool.noOutput')}</div> : null}
          {item.error && item.error !== item.output ? <pre className="imp-out err">{item.error}</pre> : null}
          {item.outputTruncated ? <div className="imp-tool-empty">{t('imp.tool.truncated')}</div> : null}
        </div>
      </Collapse>
    </div>
  );
});

const Todo = memo(function Todo({ item }: { item: TodoItem }) {
  const done = item.todos.filter((x) => x.status === 'completed').length;
  return (
    <div className="imp-todo">
      <div className="imp-todo-head">
        <ListChecks size={14} strokeWidth={1.7} />
        <span className="tnum">
          {done}/{item.todos.length}
        </span>
        {item.explanation ? <span className="ellipsis">{item.explanation}</span> : null}
      </div>
      {item.todos.map((x, i) => (
        <div key={i} className={cx('imp-todo-row', x.status)}>
          {x.status === 'completed' ? <CircleCheck size={14} strokeWidth={1.8} /> : x.status === 'in_progress' ? <LoaderCircle size={14} strokeWidth={1.8} /> : <CircleDashed size={14} strokeWidth={1.6} />}
          <span>{x.text}</span>
        </div>
      ))}
    </div>
  );
});

function Notice({ item }: { item: NoticeItem }) {
  const I = item.level === 'error' ? CircleAlert : item.level === 'warn' ? TriangleAlert : Info;
  return (
    <div className={cx('imp-notice', item.level)}>
      <I size={14} strokeWidth={1.8} />
      <span>{item.text}</span>
    </div>
  );
}

const Compaction = memo(function Compaction({ item }: { item: CompactionItem }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const has = !!item.summary?.trim();
  return (
    <div className="imp-compaction">
      <button type="button" className="imp-rule-line" onClick={() => has && setOpen((o) => !o)} disabled={!has} aria-expanded={has ? open : undefined}>
        <span className="rule" />
        <Layers size={13} strokeWidth={1.7} />
        <span>{item.auto ? t('imp.compactedAuto') : t('imp.compacted')}</span>
        {has ? <ChevronRight className={cx('imp-tool-chev', open && 'open')} size={13} strokeWidth={2} /> : null}
        <span className="rule" />
      </button>
      <Collapse open={open && has}>
        <div className="imp-tool-body reasoning">
          <Markdown text={item.summary ?? ''} />
        </div>
      </Collapse>
    </div>
  );
});

function TurnEnd({ end }: { end: TurnEndItem }) {
  const t = useT();
  const label = end.status === 'interrupted' ? t('imp.turn.interrupted') : end.status === 'failed' ? t('imp.turn.failed') : t('imp.turn.worked', { d: duration(end.durationMs) });
  const tip = [clockTime(end.ts), end.model ? `${end.model}${end.providerName ? ` · ${end.providerName}` : ''}` : ''].filter(Boolean).join(' · ');
  return (
    <>
      {end.status === 'failed' && end.error ? (
        <div className="imp-turn-error">
          <CircleAlert size={14} strokeWidth={1.8} />
          <span>{end.error}</span>
        </div>
      ) : null}
      <div className={cx('imp-turn-end', end.status)} title={tip}>
        <span className="rule" />
        <span className="imp-turn-end-label tnum">{label}</span>
        <span className="rule" />
      </div>
    </>
  );
}

function renderItem(it: Item) {
  switch (it.type) {
    case 'user':
      return <UserBubble key={it.id} item={it} />;
    case 'assistant':
      return it.text.trim() ? (
        <div key={it.id} className="imp-assistant">
          <Markdown text={it.text} />
        </div>
      ) : null;
    case 'reasoning':
      return <Reasoning key={it.id} item={it} />;
    case 'tool':
      return <Tool key={it.id} item={it} />;
    case 'todo':
      return <Todo key={it.id} item={it} />;
    case 'notice':
      return <Notice key={it.id} item={it} />;
    case 'compaction':
      return <Compaction key={it.id} item={it} />;
    default:
      return null;
  }
}

// ───────────────────────────── transcript ─────────────────────────────

/** Items rendered at first and per step as the reader scrolls (Markdown is not free). */
const STEP = 50;

export function ReadTranscript({ items, scroller }: { items: Item[]; scroller: React.RefObject<HTMLDivElement | null> }) {
  const turns = useMemo(() => groupTurns(items), [items]);
  const [limit, setLimit] = useState(STEP);
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => setLimit(STEP), [items]);

  // Turns are cut at whole-turn boundaries once `limit` items are on screen.
  let shown = 0;
  let n = 0;
  while (shown < turns.length && n < limit) n += turns[shown++].items.length + 1;
  const more = shown < turns.length;

  useEffect(() => {
    const el = sentinel.current;
    if (!more || !el) return;
    const io = new IntersectionObserver((es) => es.some((e) => e.isIntersecting) && setLimit((l) => l + STEP), { root: scroller.current, rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [more, limit, scroller]);

  return (
    <div
      className="imp-transcript"
      // File references in Markdown open the live workspace's file viewer; nothing to open here.
      onClickCapture={(e) => {
        if ((e.target as HTMLElement).closest('.md-fileref')) e.stopPropagation();
      }}
      onKeyDownCapture={(e) => {
        if (e.key === 'Enter' && (e.target as HTMLElement).closest('.md-fileref')) e.stopPropagation();
      }}
    >
      {turns.slice(0, shown).map((turn) => (
        <div key={turn.id} className="imp-turn">
          {turn.items.map(renderItem)}
          {turn.end ? <TurnEnd end={turn.end} /> : null}
        </div>
      ))}
      {more ? <div ref={sentinel} className="imp-transcript-more" aria-hidden="true" /> : null}
    </div>
  );
}
