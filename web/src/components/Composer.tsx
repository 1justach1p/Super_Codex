import { ArrowUp, AtSign, AudioLines, Check, ChevronDown, CornerDownLeft, CornerDownRight, File as FileIcon, Folder, FoldVertical, ListChecks, ListEnd, Lock, MessagesSquare, Mic, Paperclip, Pause, Pencil, Play, Plus, Settings2, ShieldCheck, ShieldOff, ShieldQuestion, Slash, Sparkles, Target, TextQuote, X, Zap } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Attachment, CommandInfo, ContextParts, GitStatus, ID, Item, PermissionMode, Thread, ThreadGoal, Workspace } from '../../../shared/types.ts';
import { matchesModel } from '../modelPicker.ts';
import { runLocalCommand } from '../commands.ts';
import { ApiError, api } from '../api.ts';
import type { SendMode } from '../api.ts';
import { effortDesc, effortLabel, permLabel } from '../i18n/core.ts';
import { getLocale, t as translate, useT } from '../i18n/index.ts';
import { actions, isDraftId, reportError, toast, usableModel, useModels, useProviderHints, useStore } from '../store.ts';
import type { ModelChoice } from '../store.ts';
import '../i18n/mcp.ts';
import '../i18n/settings.ts';
import { Dropdown, IconButton, ModelGlyph, Popover, Spinner, useNow } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { compact, cx, duration, familyOf, modelLabel, providerName } from '../util.ts';
import { quotePreview, quotedMessage, splitQuoted } from '../quotes.ts';
import type { Quote } from '../quotes.ts';
import { ChatGptUsageLink } from './ChatGptUsageLink.tsx';
import { FileChip } from './FileRef.tsx';
import { ActivityPill, ChangesPill, activityOf } from './PillCards.tsx';
import { ReplyBox } from './SelectionReply.tsx';
import type { Anchor } from './SelectionReply.tsx';
import { WorktreeChip } from './Worktree.tsx';
import { StatusModal } from './StatusModal.tsx';
import { setProviderView } from './settings/provider/state.ts';

const PERM_ICON: Record<PermissionMode, LucideIcon> = { readonly: Lock, ask: ShieldQuestion, auto: ShieldCheck, full: ShieldOff };
const PERMS: PermissionMode[] = ['readonly', 'ask', 'auto', 'full'];
const NO_QUOTES: Quote[] = [];

/**
 * A passage quoted with Reply, waiting above the message field: its first line, "With reply" when
 * something was written about it (the tooltip shows both). Clicking it reopens the reply box to
 * change that; × drops it.
 */
function QuoteChip({ quote, editable, onEdit, onRemove }: { quote: Quote; editable: boolean; onEdit: (el: HTMLElement) => void; onRemove: () => void }) {
  const t = useT();
  const line = quote.text.split('\n').find((l) => l.trim())?.trim() ?? '';
  const tip = quote.reply ? `${quote.text}\n\n↳ ${quote.reply}` : quote.text;
  return (
    <div className={cx('quote-chip', quote.reply && 'with-reply')}>
      <button type="button" className="quote-chip-body" title={tip} disabled={!editable} onClick={(e) => onEdit(e.currentTarget)}>
        <TextQuote size={13} strokeWidth={1.8} />
        <span className="quote-chip-text">{line}</span>
        {quote.reply ? (
          <span className="quote-chip-badge">
            <CornerDownRight size={10} strokeWidth={2.2} />
            {t('reply.withReply')}
          </span>
        ) : null}
      </button>
      <button type="button" className="quote-chip-x" title={t('common.remove')} aria-label={t('common.remove')} onClick={onRemove}>
        <X size={12} strokeWidth={2.2} />
      </button>
    </div>
  );
}

function openProviderSettings(): void {
  setProviderView('list');
  actions.modal({ type: 'settings', tab: 'providers' });
}

// ───────────────────────────── pickers ─────────────────────────────

function ModelList({ thread, onPick, query }: { thread: Thread; onPick: () => void; query: string }) {
  const t = useT();
  const models = useModels();
  const isMobile = useStore((s) => s.isMobile);
  const hints = useProviderHints();
  const chatGptPlan = t('official.billing.chatgpt-plan');
  const [q, setQ] = useState(query);
  const [cursor, setCursor] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const groups = useMemo(() => {
    const needle = q.trim().toLowerCase();
    // One group per provider, never per name: two providers may be called the same.
    const map = new Map<string, { id: string; name: string; hint?: string; items: ModelChoice[] }>();
    for (const m of models) {
      const hint = [m.provider.officialAccount === 'chatgpt' ? chatGptPlan : undefined, hints.get(m.provider.id)].filter(Boolean).join(' · ');
      if (needle && !matchesModel(m, needle, hint)) continue;
      const g = map.get(m.provider.id) ?? { id: m.provider.id, name: m.provider.name, hint, items: [] };
      g.items.push(m);
      map.set(m.provider.id, g);
    }
    return [...map.values()];
  }, [models, q, hints, chatGptPlan]);
  const results = useMemo(() => groups.flatMap((g) => g.items), [groups]);
  const selected = results[cursor] ?? results[0];
  const pick = (m: ModelChoice) => {
    void actions.patchThread(thread.id, { model: m.ref });
    onPick();
  };
  useLayoutEffect(() => {
    list.current?.querySelector('.focus')?.scrollIntoView({ block: 'nearest' });
  }, [selected]);
  return (
    <>
      <div className="picker-search">
        <input
          className="input" autoFocus={!isMobile} placeholder={t('composer.searchModels')} aria-label={t('composer.searchModels')}
          value={q} onChange={(e) => { setQ(e.target.value); setCursor(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229 || !results.length) return;
            if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
              e.preventDefault();
              const d = e.key === 'ArrowDown' ? 1 : -1;
              setCursor((i) => (i + d + results.length) % results.length);
            } else if (e.key === 'Enter' && selected) {
              e.preventDefault();
              pick(selected);
            }
          }}
        />
      </div>
      <div ref={list} className="popover-scroll">
        {groups.length === 0 ? <div className="menu-label">{models.length ? t('composer.noMatch') : t('composer.noModelsTitle')}</div> : null}
        {groups.map((g) => (
          <div key={g.id}>
            <div className={cx('menu-label', g.hint && 'with-hint')}>
              <span>{g.name}</span>
              {g.hint ? <span className="menu-label-hint">{g.hint}</span> : null}
            </div>
            {g.items.map((m) => {
              const on = thread.model?.providerId === m.ref.providerId && thread.model?.modelId === m.ref.modelId;
              return (
                <button
                  key={`${m.ref.providerId}/${m.ref.modelId}`}
                  type="button"
                  className={cx('menu-item', selected === m && 'focus')}
                  onMouseMove={() => setCursor(results.indexOf(m))}
                  onClick={() => pick(m)}
                >
                  <ModelGlyph family={familyOf(m.model, m.provider)} size={15} />
                  <span className="grow ellipsis">{modelLabel(m.model)}</span>
                  {m.model.contextWindow ? <span className="menu-hint">{compact(m.model.contextWindow)}</span> : null}
                  {on ? <Check className="menu-check" size={15} strokeWidth={2} /> : null}
                </button>
              );
            })}
          </div>
        ))}
        <div className="menu-sep" />
        <button
          type="button"
          className="menu-item"
          onClick={() => {
            onPick();
            openProviderSettings();
          }}
        >
          <Settings2 size={15} strokeWidth={1.75} />
          <span>{t('composer.manageModels')}</span>
        </button>
      </div>
    </>
  );
}

function EffortList({ thread, efforts, onPick }: { thread: Thread; efforts: string[]; onPick: () => void }) {
  return (
    <div className="popover-scroll">
      {efforts.map((e) => (
        <button
          key={e}
          type="button"
          className="menu-item tall"
          onClick={() => {
            void actions.patchThread(thread.id, { effort: e });
            onPick();
          }}
        >
          <span className="col grow" style={{ minWidth: 0 }}>
            <span>{effortLabel(e)}</span>
            {effortDesc(e) ? <span className="menu-desc">{effortDesc(e)}</span> : null}
          </span>
          {thread.effort === e ? <Check className="menu-check" size={15} strokeWidth={2} /> : null}
        </button>
      ))}
    </div>
  );
}

function PermList({ thread, onPick }: { thread: Thread; onPick: () => void }) {
  const t = useT();
  return (
    <div className="popover-scroll">
      <button type="button" className="menu-item" aria-pressed={!!thread.planMode} onClick={() => {
        void actions.patchThread(thread.id, { planMode: !thread.planMode });
        onPick();
      }}>
        <ListChecks size={16} />
        <span>{t('composer.plan')}</span>
        <span className="menu-hint">Shift+Tab</span>
        {thread.planMode ? <Check className="menu-check" size={15} /> : null}
      </button>
      <div className="menu-sep" />
      {PERMS.map((p) => {
        const I = PERM_ICON[p];
        return (
          <button
            key={p}
            type="button"
            className={cx('menu-item tall', p === 'full' && 'warn')}
            onClick={() => {
              void actions.patchThread(thread.id, { permissionMode: p });
              onPick();
            }}
          >
            <I size={15} strokeWidth={1.75} />
            <span className="col grow" style={{ minWidth: 0 }}>
              <span>{permLabel(p)}</span>
              <span className="menu-desc">{t(`perm.desc.${p}`)}</span>
            </span>
            {thread.permissionMode === p ? <Check className="menu-check" size={15} strokeWidth={2} /> : null}
          </button>
        );
      })}
    </div>
  );
}

function Chip({ icon, label, open, onClick, btnRef, title, className, caret = true, trailing }: { icon?: React.ReactNode; label: React.ReactNode; open: boolean; onClick: () => void; btnRef: React.RefObject<HTMLButtonElement | null>; title?: string; className?: string; caret?: boolean; trailing?: React.ReactNode }) {
  return (
    <button ref={btnRef} type="button" className={cx('chip', open && 'open', className)} onClick={onClick} title={title} aria-haspopup="menu" aria-expanded={open}>
      {icon}
      <span className="ellipsis">{label}</span>
      {trailing}
      {caret ? <ChevronDown className="chip-caret" size={12} strokeWidth={2} /> : null}
    </button>
  );
}

/** "12%", "<1%", "–" — a layer's share of what the context holds. */
function share(n: number, of: number): string {
  if (!of) return '–';
  const v = (n / of) * 100;
  return v > 0 && v < 1 ? '<1%' : `${Math.round(v)}%`;
}

/**
 * The context window by layer, as the built-in engine estimated it, scaled so the layers add up
 * to what the provider reports. Empty when the engine cannot tell (outside clients).
 */
function contextLayers(parts: ContextParts | undefined, used: number, t: ReturnType<typeof useT>): { key: string; label: string; tokens: number }[] {
  if (!parts) return [];
  const raw = [
    { key: 'system', label: t('ctx.system'), tokens: parts.system },
    { key: 'tools', label: t('ctx.tools'), tokens: parts.tools },
    { key: 'skills', label: parts.skillCount ? t('ctx.skillsN', { n: parts.skillCount }) : t('ctx.skills'), tokens: parts.skills },
    { key: 'messages', label: t('ctx.messages'), tokens: parts.messages },
    { key: 'other', label: t('ctx.other'), tokens: parts.other },
  ];
  const sum = raw.reduce((n, l) => n + l.tokens, 0);
  if (!sum) return [];
  const k = used > 0 ? used / sum : 1;
  return raw.filter((l) => l.tokens > 0).map((l) => ({ ...l, tokens: Math.round(l.tokens * k) }));
}

/**
 * Ring showing how full the model's context window is. Hovering it (or pressing it, on a
 * phone) opens a card with the figures, as in Codex.
 */
function ContextRing({ thread }: { thread: Thread }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState<false | 'hover' | 'pinned'>(false);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const st = thread.stats;
  const used = st.contextTokens;
  const total = st.contextWindow;
  const p = total > 0 ? Math.min(1, used / total) : 0;
  const pct = Math.round(p * 100);
  const r = 6;
  const c = 2 * Math.PI * r;
  const busy = thread.status === 'running';
  const label = total > 0 ? t('composer.context', { used: compact(used), total: compact(total), p: pct }) : t('composer.contextUnknown');
  const hoverIn = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen((o) => o || 'hover'), 140);
  };
  const hoverOut = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setOpen((o) => (o === 'hover' ? false : o)), 180);
  };
  const close = useCallback(() => setOpen(false), []);
  const canCompact = !isDraftId(thread.id) && !busy && used > 0;
  const totals = [
    { k: t('ctx.input'), v: st.inputTokens },
    { k: t('ctx.cached'), v: st.cachedTokens },
    { k: t('ctx.output'), v: st.outputTokens },
  ].filter((x) => x.v > 0);
  const layers = contextLayers(st.contextParts, used, t);
  const layerSum = layers.reduce((n, l) => n + l.tokens, 0);
  return (
    <>
      <button
        ref={ref}
        type="button"
        className={cx('ctx-ring', busy && 'busy', p > 0.8 && 'hot', open && 'open')}
        aria-label={label}
        aria-expanded={!!open}
        onPointerEnter={hoverIn}
        onPointerLeave={hoverOut}
        onClick={() => setOpen((o) => (o === 'pinned' ? false : 'pinned'))}
      >
        <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden>
          <circle cx="10" cy="10" r={r} fill="none" stroke="currentColor" strokeOpacity="0.22" strokeWidth="1.8" />
          <circle cx="10" cy="10" r={r} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeDasharray={`${Math.max(busy ? 0.18 : 0, p) * c} ${c}`} transform="rotate(-90 10 10)" className="ctx-arc" />
        </svg>
      </button>
      <Popover open={!!open} onClose={close} anchor={ref} placement="top-end" width={300} noSheet className="ctx-pop">
        <div className="ctx-card" onPointerEnter={(e) => e.pointerType === 'mouse' && window.clearTimeout(timer.current)} onPointerLeave={hoverOut}>
          <div className="ctx-card-head">
            <span className="ctx-card-title">{t('ctx.title')}</span>
            {total > 0 ? <span className={cx('ctx-card-pct tnum', p > 0.8 && 'hot')}>{pct}%</span> : null}
          </div>
          {total > 0 ? (
            <div className="ctx-card-tokens tnum">{t('ctx.tokensLeft', { used: compact(used), total: compact(total), p: 100 - pct })}</div>
          ) : used > 0 ? (
            <div className="ctx-card-tokens tnum">{t('ctx.tokensOnly', { used: compact(used) })}</div>
          ) : (
            <div className="ctx-card-empty">{t('ctx.unknown')}</div>
          )}
          {used > 0 ? <div className="ctx-card-desc">{t('ctx.desc')}</div> : null}
          {total > 0 ? (
            <div className={cx('ctx-bar', layers.length > 0 && 'layered', p > 0.8 && 'hot')}>
              {layers.length ? (
                layers.map((l) => <span key={l.key} className={cx('ctx-seg', l.key)} style={{ width: `${(l.tokens / total) * 100}%` }} />)
              ) : (
                <span style={{ width: `${Math.max(p > 0 ? 1.5 : 0, pct)}%` }} />
              )}
            </div>
          ) : null}
          {layers.length ? (
            <div className="ctx-layers">
              {layers.map((l) => (
                <div key={l.key} className="ctx-layer">
                  <span className={cx('ctx-dot', l.key)} />
                  <span className="ctx-layer-name ellipsis">{l.label}</span>
                  <span className="ctx-layer-tok tnum">{compact(l.tokens)}</span>
                  <span className="ctx-layer-pct tnum">{share(l.tokens, layerSum)}</span>
                </div>
              ))}
            </div>
          ) : null}
          {totals.length ? (
            <div className="ctx-card-totals tnum">
              <span>{t('ctx.totals')}</span>
              {totals.map((x) => (
                <span key={x.k}>
                  {x.k} <b>{compact(x.v)}</b>
                </span>
              ))}
            </div>
          ) : null}
          {canCompact ? (
            <button
              type="button"
              className="ctx-card-action"
              onClick={() => {
                setOpen(false);
                void actions.send(thread.id, '/compact');
              }}
            >
              <FoldVertical size={14} strokeWidth={1.9} />
              <span>{t('tab.compact')}</span>
            </button>
          ) : null}
        </div>
      </Popover>
    </>
  );
}

// ───────────────────────────── status pills ─────────────────────────────

/**
 * The pills float over the end of the transcript: their height (two rows when they wrap) goes
 * to the conversation as `--pills-h`, so the end of the transcript and the jump button clear them.
 */
function trackPillsHeight(el: HTMLDivElement | null) {
  const chat = el?.closest<HTMLElement>('.chat');
  if (!el || !chat) return;
  const set = () => chat.style.setProperty('--pills-h', `${el.getBoundingClientRect().height}px`);
  set();
  const ro = new ResizeObserver(set);
  ro.observe(el);
  return () => {
    ro.disconnect();
    chat.style.removeProperty('--pills-h');
  };
}

export function StatusPills({ thread, items, git, workspace }: { thread: Thread; items: Item[]; git?: GitStatus; workspace: Workspace }) {
  const activity = useMemo(() => activityOf(items), [items]);
  const added = git?.isRepo ? git.added : thread.stats.added;
  const removed = git?.isRepo ? git.removed : thread.stats.removed;
  const goal = thread.goal;
  if (!activity.length && !added && !removed && !goal) return null;
  // Counts share one pill ("● 1 failed  ◉ 1 running"); the change summary has its own. Both open
  // a list: the calls behind the counts, the files behind the change summary.
  return (
    <div className="pills" role="status" ref={trackPillsHeight}>
      {goal ? <GoalPill thread={thread} /> : null}
      {activity.length ? <ActivityPill list={activity} /> : null}
      {added || removed ? <ChangesPill added={added} removed={removed} git={git} items={items} workspace={workspace} /> : null}
    </div>
  );
}

/** What the pill says about the goal, as Codex's status line does ("Pursuing goal (12m · 45k tokens)"). */
function goalLabel(goal: ThreadGoal, t: ReturnType<typeof useT>, usage: string): string {
  switch (goal.status) {
    case 'active':
      return t('goal.pursuing', { usage });
    case 'complete':
      return t('goal.achieved', { usage });
    case 'blocked':
      return t('goal.blocked');
    case 'usageLimited':
      return t('goal.usageLimited');
    case 'budgetLimited':
      return t('goal.unmet', { usage });
    default:
      return goal.reason === 'stalled' ? t('goal.stalled') : t('goal.paused');
  }
}

/** Time worked on the goal, counting the turn under way. */
function useGoalSeconds(thread: Thread): number {
  const goal = thread.goal!;
  const running = goal.status === 'active' && thread.status !== 'idle' && thread.status !== 'error' && !!thread.runStartedAt;
  const now = useNow(1000, running);
  return goal.timeUsedSeconds + (running ? Math.max(0, Math.round((now - thread.runStartedAt!) / 1000)) : 0);
}

/**
 * The standing goal of the conversation (`/goal …`), as in Codex: a pill that says how it
 * stands and what it has cost; pressing it shows the objective, and pause / resume / edit / clear.
 */
function GoalPill({ thread }: { thread: Thread }) {
  const t = useT();
  const goal = thread.goal!;
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = useCallback(() => setOpen(false), []);
  const seconds = useGoalSeconds(thread);
  const usage = goal.tokensUsed ? `${duration(seconds * 1000)} · ${t('goal.tokens', { n: compact(goal.tokensUsed) })}` : duration(seconds * 1000);
  const label = goalLabel(goal, t, usage);
  const send = (cmd: string) => {
    setOpen(false);
    void actions.send(thread.id, cmd);
  };
  const stopped = goal.status === 'paused' || goal.status === 'blocked' || goal.status === 'usageLimited';
  const budgetP = goal.tokenBudget ? Math.min(1, goal.tokensUsed / goal.tokenBudget) : 0;
  return (
    <>
      <button ref={ref} type="button" className={cx('pill clickable goal', goal.status, goal.reason === 'stalled' && 'stalled', open && 'open')} title={goal.objective} aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <Target size={12} strokeWidth={2} className={cx(goal.status === 'active' && thread.status === 'running' && 'goal-pulse')} />
        <span className="tnum ellipsis">{label}</span>
      </button>
      <Popover open={open} onClose={close} anchor={ref} placement="top-start" width={340} noSheet className="goal-pop">
        <div className="goal-card">
          <div className="goal-card-head">
            <span className={cx('goal-dot', goal.status, goal.reason === 'stalled' && 'stalled')} />
            <span className="goal-card-status">{goalLabel(goal, t, usage)}</span>
          </div>
          <div className="goal-card-objective">{goal.objective}</div>
          <div className="goal-card-meta">
            <span>{t('goal.time', { time: duration(seconds * 1000) })}</span>
            <span className="tnum">{goal.tokenBudget ? t('goal.tokensOf', { n: compact(goal.tokensUsed), budget: compact(goal.tokenBudget) }) : t('goal.tokens', { n: compact(goal.tokensUsed) })}</span>
          </div>
          {goal.tokenBudget ? (
            <div className={cx('ctx-bar', budgetP > 0.8 && 'hot')}>
              <span style={{ width: `${Math.max(budgetP > 0 ? 1.5 : 0, Math.round(budgetP * 100))}%` }} />
            </div>
          ) : null}
          {stopped || goal.status === 'budgetLimited' ? <div className="goal-card-hint">{t(goal.status === 'budgetLimited' ? 'goal.hintBudget' : goal.status === 'blocked' ? 'goal.hintBlocked' : 'goal.hintResume')}</div> : null}
          <div className="goal-card-actions">
            {goal.status === 'active' ? (
              <button type="button" className="goal-btn" onClick={() => send('/goal pause')}>
                <Pause size={13} strokeWidth={2} />
                {t('goal.pause')}
              </button>
            ) : null}
            {stopped ? (
              <button type="button" className="goal-btn primary" onClick={() => send('/goal resume')}>
                <Play size={13} strokeWidth={2} />
                {t('goal.resume')}
              </button>
            ) : null}
            <button
              type="button"
              className="goal-btn"
              onClick={() => {
                setOpen(false);
                actions.editGoal(thread.id);
              }}
            >
              <Pencil size={13} strokeWidth={2} />
              {t('goal.edit')}
            </button>
            <button type="button" className="goal-btn danger" onClick={() => send('/goal clear')}>
              <X size={13} strokeWidth={2} />
              {t('goal.clear')}
            </button>
          </div>
        </div>
      </Popover>
    </>
  );
}

// ───────────────────────────── suggestions (@files, /commands) ─────────────────────────────

interface Suggest {
  kind: 'file' | 'command';
  /** Opened from the menu over existing text. Choosing a command prefixes the draft. */
  prepend?: boolean;
  /** Start index of the token being completed. */
  from: number;
  query: string;
}

function detectSuggest(text: string, caret: number): Suggest | null {
  const before = text.slice(0, caret);
  // A slash command only makes sense as the first thing in the message.
  const cmd = before.match(/^\/([\w:.-]*)$/);
  if (cmd) return { kind: 'command', from: 0, query: cmd[1] };
  const at = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (at) return { kind: 'file', from: caret - at[1].length - 1, query: at[1] };
  return null;
}

interface SuggestRow {
  key: string;
  label: string;
  detail?: string;
  icon: LucideIcon;
  insert: string;
  group?: string;
  /** Enter runs it at once (a built-in command that needs no argument), rather than completing it. */
  run?: boolean;
}

/** Keep keyboard selection in the list and place the description by that row.
 * The description lives outside the scrolling box so long lists do not clip it. */
function SuggestionList({ id, rows, selected, commands, select, choose }: {
  id: string; rows: SuggestRow[]; selected: number; commands: boolean;
  select: (i: number) => void; choose: (row: SuggestRow) => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const hint = useRef<HTMLDivElement>(null);
  const position = useCallback(() => {
    const el = list.current;
    const help = hint.current;
    const row = el?.querySelector<HTMLElement>('.focus');
    if (!el || !row || !help) return;
    const y = row.offsetTop - el.scrollTop;
    help.hidden = y + row.offsetHeight <= 0 || y >= el.clientHeight;
    help.style.top = `${Math.max(0, Math.min(y, window.innerHeight - el.getBoundingClientRect().top - help.offsetHeight - 8))}px`;
  }, []);
  useLayoutEffect(() => {
    const el = list.current;
    const row = el?.querySelector<HTMLElement>('.focus');
    if (!el || !row) return;
    if (row.offsetTop < el.scrollTop) el.scrollTop = row.offsetTop - 5;
    else if (row.offsetTop + row.offsetHeight > el.scrollTop + el.clientHeight) el.scrollTop = row.offsetTop + row.offsetHeight - el.clientHeight + 5;
    // The parent positions its portal in a layout effect after its children.
    const frame = requestAnimationFrame(position);
    return () => cancelAnimationFrame(frame);
  }, [selected, rows, position]);
  return (
    <>
      <div ref={list} className="popover-scroll" id={id} role="listbox" onScroll={position}>
        {rows.map((r, i) => {
          const I = r.icon;
          return (
            <div key={r.key} role="presentation">
              {!commands && r.group && (i === 0 || rows[i - 1].group !== r.group) ? <div className="menu-label">{r.group}</div> : null}
              <button
                type="button" className={cx('menu-item', i === selected && 'focus')} id={`${id}-${i}`}
                role="option" aria-selected={i === selected} aria-label={r.detail ? `${r.label}: ${r.detail}` : r.label}
                onMouseMove={() => select(i)} onMouseDown={(e) => e.preventDefault()} onClick={() => choose(r)}
              >
                {!commands ? <I size={15} strokeWidth={1.75} /> : null}
                <span className="suggest-label">{commands ? r.label.slice(1) : r.label}</span>
                {!commands && r.detail ? <span className="suggest-detail ellipsis">{r.detail}</span> : null}
              </button>
            </div>
          );
        })}
      </div>
      {commands && rows[selected]?.detail ? <div className="suggest-help" ref={hint} aria-hidden>{rows[selected].detail}</div> : null}
    </>
  );
}

/** Conversations that match what follows `@`, newest first: referencing one lets the agent read it. */
function chatRows(current: ID, query: string, t: typeof translate): SuggestRow[] {
  const s = useStore.getState();
  const q = query.trim().toLowerCase();
  const titleOf = (th: Thread) => th.title || s.sessions[th.sessionId]?.title || '';
  const list = Object.values(s.threads)
    .filter((th) => th.id !== current && !isDraftId(th.id) && titleOf(th))
    .filter((th) => !q || titleOf(th).toLowerCase().includes(q))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, q ? 8 : 4);
  return list.map((th) => {
    const title = titleOf(th).replace(/[[\]\n]+/g, ' ').trim();
    const ws = s.workspaces.find((w) => w.id === th.workspaceId);
    return { key: `thread:${th.id}`, label: title, detail: ws?.name, icon: MessagesSquare, insert: `@[${title}](thread:${th.id}) `, group: t('composer.chats') };
  });
}

/** Built-in commands are described in the reader's language; the project's own commands and skills keep their authors' words. */
function commandText(c: CommandInfo, t: typeof translate): string {
  if (c.kind !== 'builtin') return c.description;
  const key = `help.cmd.${c.name}`;
  const text = t(key);
  return text === key ? c.description : text;
}

/** Built-in commands that act on the app and work on a start page too, before the conversation exists. */
const DRAFT_LOCAL = new Set(['model', 'autocompact', 'permissions', 'approvals', 'fast', 'plan', 'status', 'diff', 'settings', 'config', 'usage', 'mcp', 'import', 'resume', 'history', 'pwd', 'mention']);
/** Built-in commands about a conversation that exists: a start page neither offers nor sends them. */
const NEEDS_THREAD = new Set(['new', 'clear', 'compact', 'rename', 'fork', 'side', 'btw', 'delete', 'copy', 'export', 'recap']);

// ───────────────────────────── voice ─────────────────────────────

type SpeechRec = { lang: string; continuous: boolean; interimResults: boolean; start(): void; stop(): void; abort?(): void; onresult: ((e: any) => void) | null; onend: (() => void) | null; onerror: ((e: any) => void) | null };
type SpeechCtorT = new () => SpeechRec;

const SpeechCtor: SpeechCtorT | undefined = (window as unknown as { SpeechRecognition?: SpeechCtorT }).SpeechRecognition ?? (window as unknown as { webkitSpeechRecognition?: SpeechCtorT }).webkitSpeechRecognition;
/** Set once the browser's recognition service turns out to be unusable. */
let speechBroken = false;
const SILENCE_MS = 1600;
const CLIP_MAX_MS = 60_000;

const canSpeech = () => !!SpeechCtor && !speechBroken;
const canRecord = () => !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';
const voiceAvailable = () => window.isSecureContext && (canSpeech() || canRecord());
const speechLang = () => (getLocale() === 'zh-CN' ? 'zh-CN' : getLocale() === 'fr' ? 'fr-FR' : 'en-US');
const shortLang = () => (getLocale() === 'zh-CN' ? 'zh' : getLocale() === 'fr' ? 'fr' : 'en');

function pickMime(): string | undefined {
  for (const m of ['audio/webm;codecs=opus', 'audio/mp4']) {
    try {
      if (MediaRecorder.isTypeSupported(m)) return m;
    } catch {
      /* older engines throw on unknown types */
    }
  }
  return undefined;
}

type VoiceMode = 'off' | 'dictate' | 'voice';
type VoicePhase = 'idle' | 'listening' | 'hearing' | 'transcribing' | 'paused';

interface VoiceHooks {
  getText: () => string;
  setText: (s: string) => void;
  /** Put dictated text at the caret (or at the end). */
  insert: (s: string) => void;
  /** Send a finished utterance (voice mode). */
  send: (s: string) => void;
}

/**
 * Dictation (mic) and hands-free voice mode. Uses the browser's speech recognition where it
 * works, otherwise records audio and asks the host to transcribe it (`/api/transcribe`).
 */
function useVoice(hooks: VoiceHooks, running: boolean, threadId: string) {
  const h = useRef(hooks);
  h.current = hooks;
  const [mode, setModeState] = useState<VoiceMode>('off');
  const [phase, setPhase] = useState<VoicePhase>('idle');
  const modeRef = useRef<VoiceMode>('off');
  const runningRef = useRef(running);
  runningRef.current = running;
  const rec = useRef<SpeechRec | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const discard = useRef(false);
  const stream = useRef<MediaStream | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const timers = useRef<number[]>([]);
  /** Bumped whenever capture is turned off: work started before (a permission prompt, a transcription) is then dropped. */
  const epoch = useRef(0);
  const setMode = (m: VoiceMode) => {
    modeRef.current = m;
    setModeState(m);
  };
  const clearTimers = () => {
    for (const id of timers.current) window.clearTimeout(id);
    timers.current = [];
  };
  const later = (fn: () => void, ms: number) => {
    const id = window.setTimeout(fn, ms);
    timers.current.push(id);
    return id;
  };

  const releaseStream = () => {
    stream.current?.getTracks().forEach((tr) => tr.stop());
    stream.current = null;
    void audio.current?.close().catch(() => {});
    audio.current = null;
  };

  const stopEngines = (opts: { keepStream?: boolean } = {}) => {
    clearTimers();
    const r = rec.current;
    rec.current = null;
    if (r) {
      r.onend = null;
      r.onresult = null;
      r.onerror = null;
      try {
        (r.abort ?? r.stop).call(r);
      } catch {
        /* already stopped */
      }
    }
    const mr = recorder.current;
    recorder.current = null;
    if (mr && mr.state !== 'inactive') {
      discard.current = true;
      mr.stop();
    }
    if (!opts.keepStream) releaseStream();
  };

  const off = () => {
    epoch.current++;
    stopEngines();
    setMode('off');
    setPhase('idle');
  };

  const getStream = async (): Promise<MediaStream | null> => {
    if (stream.current) return stream.current;
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      // Two requests raced (capture restarted while the browser asked): keep one microphone stream.
      if (stream.current) {
        s.getTracks().forEach((tr) => tr.stop());
        return stream.current;
      }
      stream.current = s;
      return s;
    } catch (e) {
      toast(e instanceof DOMException && e.name === 'NotAllowedError' ? translate('composer.micDenied') : e instanceof Error ? e.message : String(e), 'error');
      return null;
    }
  };

  const transcribe = async (blob: Blob): Promise<string | null> => {
    try {
      const out = await api.transcribe(blob, shortLang());
      return out.text.trim();
    } catch (e) {
      if (e instanceof ApiError && e.code === 'NO_VOICE_PROVIDER') {
        toast(translate('composer.noVoiceProvider'), 'warn', 8000);
        return null;
      }
      reportError(e);
      return null;
    }
  };

  /** Record one clip. In dictation it runs until stopped; in voice mode until a pause after speech. */
  const recordClip = async (kind: 'dictate' | 'voice') => {
    const my = epoch.current;
    const s = await getStream();
    if (!s || epoch.current !== my || modeRef.current !== kind) {
      if (!s) off();
      // Capture was turned off while the browser asked for the microphone: let it go.
      else if (modeRef.current === 'off') releaseStream();
      return;
    }
    const mime = pickMime();
    const mr = new MediaRecorder(s, mime ? { mimeType: mime } : undefined);
    const chunks: Blob[] = [];
    let heard = kind === 'dictate';
    mr.ondataavailable = (e) => {
      if (e.data.size) chunks.push(e.data);
    };
    mr.onstop = async () => {
      if (discard.current) {
        discard.current = false;
        return;
      }
      if (recorder.current === mr) recorder.current = null;
      if (!heard || !chunks.length) {
        if (modeRef.current === 'voice' && !runningRef.current) void recordClip('voice');
        return;
      }
      setPhase('transcribing');
      const text = await transcribe(new Blob(chunks, { type: mr.mimeType || mime || 'audio/webm' }));
      // Turned off, or another conversation shown, while it was transcribed: the words are not for it.
      if (epoch.current !== my) return;
      if (text === null) {
        off();
        return;
      }
      if (kind === 'dictate') {
        if (text) h.current.insert(text);
        off();
        return;
      }
      if (text) h.current.send(text);
      if (modeRef.current !== 'voice') return;
      // Sending starts a turn; listening resumes once the agent is idle again.
      if (!text) {
        if (!runningRef.current) void recordClip('voice');
        return;
      }
      setPhase('paused');
      // If no turn starts (the send failed), do not stay paused forever.
      later(() => {
        if (modeRef.current === 'voice' && !runningRef.current && !recorder.current) void recordClip('voice');
      }, 3000);
    };
    discard.current = false;
    recorder.current = mr;
    mr.start(250);
    setPhase('listening');
    if (kind === 'voice') {
      // Watch the level: speech starts the clip, ~1.6 s of quiet after it ends the clip.
      try {
        audio.current ??= new AudioContext();
        void audio.current.resume().catch(() => {});
        const src = audio.current.createMediaStreamSource(s);
        const an = audio.current.createAnalyser();
        an.fftSize = 1024;
        src.connect(an);
        const buf = new Float32Array(an.fftSize);
        const t0 = performance.now();
        let floor = 0.01;
        let lastLoud = 0;
        const tick = () => {
          if (recorder.current !== mr) {
            src.disconnect();
            return;
          }
          an.getFloatTimeDomainData(buf);
          let sum = 0;
          for (const v of buf) sum += v * v;
          const rms = Math.sqrt(sum / buf.length);
          const now = performance.now();
          if (now - t0 < 400) floor = Math.max(floor, rms);
          if (rms > Math.max(0.02, floor * 2.5)) {
            if (!heard) setPhase('hearing');
            heard = true;
            lastLoud = now;
          }
          if ((heard && now - lastLoud > SILENCE_MS) || now - t0 > CLIP_MAX_MS) {
            src.disconnect();
            mr.stop();
            return;
          }
          later(tick, 80);
        };
        later(tick, 80);
      } catch {
        // No level meter: fall back to fixed-length clips.
        heard = true;
        later(() => recorder.current === mr && mr.stop(), 8000);
      }
    }
  };

  const speech = (kind: 'dictate' | 'voice') => {
    const r = new SpeechCtor!();
    r.lang = speechLang();
    r.continuous = true;
    r.interimResults = true;
    const base = (() => {
      const cur = h.current.getText();
      return cur ? `${cur.replace(/\s+$/, '')} ` : '';
    })();
    let sentUpTo = 0;
    let pending: number | undefined;
    r.onresult = (e) => {
      let s = '';
      let allFinal = true;
      for (let i = sentUpTo; i < e.results.length; i++) {
        s += e.results[i][0].transcript;
        if (!e.results[i].isFinal) allFinal = false;
      }
      if (kind === 'dictate') {
        h.current.setText(base + s);
        return;
      }
      setPhase('hearing');
      h.current.setText(s);
      if (pending) window.clearTimeout(pending);
      pending = undefined;
      if (allFinal && s.trim()) {
        const upTo = e.results.length;
        pending = later(() => {
          sentUpTo = upTo;
          h.current.setText('');
          h.current.send(s.trim());
          setPhase('listening');
        }, SILENCE_MS);
      }
    };
    r.onerror = (e) => {
      const err = String(e?.error ?? '');
      if (err === 'network' || err === 'service-not-allowed' || err === 'language-not-supported') {
        // The browser has the API but no working service: record and transcribe on the host.
        speechBroken = true;
        rec.current = null;
        r.onend = null;
        if (canRecord()) void recordClip(kind);
        else off();
      } else if (err === 'not-allowed') {
        toast(translate('composer.micDenied'), 'error');
        off();
      }
    };
    r.onend = () => {
      if (rec.current !== r) return;
      rec.current = null;
      // Recognition ends on its own after a while; voice mode keeps going until turned off.
      if (modeRef.current === 'voice' && !runningRef.current) speech('voice');
      else if (modeRef.current === 'dictate') off();
    };
    rec.current = r;
    try {
      r.start();
      setPhase('listening');
    } catch {
      off();
    }
  };

  const start = (kind: 'dictate' | 'voice') => {
    setMode(kind);
    if (canSpeech()) speech(kind);
    else void recordClip(kind);
  };

  const toggleDictate = () => {
    if (modeRef.current === 'dictate') {
      // A second press ends the clip; a recording is then transcribed.
      clearTimers();
      if (recorder.current && recorder.current.state !== 'inactive') recorder.current.stop();
      else off();
      return;
    }
    if (modeRef.current === 'voice') off();
    start('dictate');
  };

  const toggleVoice = () => {
    if (modeRef.current === 'voice') {
      off();
      return;
    }
    if (modeRef.current === 'dictate') off();
    start('voice');
  };

  // Voice mode pauses while the agent works and listens again once it is idle.
  useEffect(() => {
    if (modeRef.current !== 'voice') return;
    if (running) {
      stopEngines({ keepStream: true });
      setPhase('paused');
    } else if (!rec.current && !recorder.current) {
      if (canSpeech()) speech('voice');
      else void recordClip('voice');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running]);

  // A different conversation, or leaving the page, ends any capture.
  useEffect(() => off, [threadId]); // eslint-disable-line react-hooks/exhaustive-deps

  return { mode, phase, available: voiceAvailable(), toggleDictate, toggleVoice };
}

function Wave() {
  return (
    <span className="wave" aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

/** The send position: voice mode (empty, idle) ↔ send (text) ↔ stop (running), morphing in place. */
function ActionSlot({ face, voice, isMobile, onStop, onSend }: { face: 'voice' | 'send' | 'stop'; voice: ReturnType<typeof useVoice>; isMobile: boolean; onStop: () => void; onSend: () => void }) {
  const t = useT();
  const live = voice.mode === 'voice';
  const voiceTitle = !voice.available ? t('composer.voiceUnavailable') : live ? t('composer.voiceModeStop') : t('composer.voiceMode');
  return (
    <span className="action-slot">
      <button
        type="button"
        className={cx('icon-btn voice-btn', face === 'voice' && 'on', live && 'live', live && voice.phase === 'hearing' && 'hearing', live && voice.phase === 'transcribing' && 'busy')}
        title={voiceTitle}
        aria-label={voiceTitle}
        aria-pressed={live}
        aria-hidden={face !== 'voice'}
        tabIndex={face === 'voice' ? 0 : -1}
        disabled={!voice.available || voice.mode === 'dictate'}
        onClick={voice.toggleVoice}
      >
        {live ? voice.phase === 'transcribing' ? <Spinner size={13} /> : <Wave /> : <AudioLines size={isMobile ? 21 : 15} strokeWidth={1.75} />}
      </button>
      <button type="button" className={cx('send-btn', face === 'send' && 'on')} title={t('composer.send')} aria-label={t('composer.send')} aria-hidden={face !== 'send'} tabIndex={face === 'send' ? 0 : -1} onClick={onSend}>
        {isMobile ? <ArrowUp size={20} strokeWidth={2.2} /> : <CornerDownLeft size={18} strokeWidth={1.8} />}
      </button>
      <button type="button" className={cx('send-btn stop', face === 'stop' && 'on')} title={t('composer.stop')} aria-label={t('composer.stop')} aria-hidden={face !== 'stop'} tabIndex={face === 'stop' ? 0 : -1} onClick={onStop}>
        <span className="stop-square" />
      </button>
    </span>
  );
}

// ───────────────────────────── composer ─────────────────────────────

/**
 * The message box. On a workspace's start page `thread` is a draft (see `isDraftId`): the choices
 * made in it wait in the store, and sending creates the conversation. The workspace
 * controls sit under the field, while notices like a removed worktree stay above it.
 */
export function Composer({ thread, workspace, items, git, chatOnly, header, workspaceTools, placeholder }: { thread: Thread; workspace: Workspace; items: Item[]; git?: GitStatus; chatOnly: boolean; header?: React.ReactNode; workspaceTools?: React.ReactNode; placeholder?: string }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const providers = useStore((s) => s.providers);
  const sendKey = useStore((s) => s.settings?.sendKey ?? 'enter');
  const draft = useStore((s) => s.drafts[thread.id] ?? '');
  const [text, setText] = useState(draft);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  /** Passages quoted with Reply (in the store: the reply box adds them from the transcript). */
  const quotes = useStore((s) => s.quotes[thread.id]) ?? NO_QUOTES;
  /** A quote card whose reply is being changed, and where the card is. */
  const [editingQuote, setEditingQuote] = useState<{ id: string; anchor: Anchor } | null>(null);
  const editedQuote = editingQuote ? quotes.find((q) => q.id === editingQuote.id) : undefined;
  const closeQuoteBox = useCallback(() => setEditingQuote(null), []);
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);
  const [menu, setMenu] = useState<'model' | 'effort' | 'perm' | 'plus' | null>(null);
  const [modelQuery, setModelQuery] = useState('');
  const [suggest, setSuggest] = useState<Suggest | null>(null);
  const [rows, setRows] = useState<SuggestRow[]>([]);
  const [sel, setSel] = useState(0);
  const ta = useRef<HTMLTextAreaElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const listId = useId();
  const session = useStore((s) => s.sessions[thread.sessionId]);
  const hasSuggestions = !!suggest && rows.length > 0;
  const commandMenu = suggest?.kind === 'command';
  const modelRef = useRef<HTMLButtonElement>(null);
  const effortRef = useRef<HTMLButtonElement>(null);
  const permRef = useRef<HTMLButtonElement>(null);
  const plusRef = useRef<HTMLButtonElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const commands = useRef<{ thread: string; list: CommandInfo[] } | null>(null);
  const [statusOpen, setStatusOpen] = useState(false);
  /** Recalling earlier messages with ↑ / ↓: which one is shown, and the draft to come back to. */
  const recall = useRef<{ index: number; saved: string } | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const attachRef = useRef(attachments);
  attachRef.current = attachments;
  /** The conversation the field shows now, and whether it is still on screen: async work checks both before touching the field. */
  const liveThread = useRef(thread.id);
  liveThread.current = thread.id;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const showing = (id: ID) => mounted.current && liveThread.current === id;
  /** Attachments waiting in the fields of the other conversations (they come back with their tab). */
  const parked = useRef(new Map<ID, Attachment[]>());
  const park = (id: ID, list: Attachment[]) => {
    const all = [...(parked.current.get(id) ?? []), ...list];
    if (all.length) parked.current.set(id, all);
  };
  /** The conversation whose attachments the field holds (see the switch below). */
  const shownId = useRef(thread.id);
  /** Text typed but not saved to the draft yet (saving waits for a pause in typing). */
  const pendingDraft = useRef<{ id: ID; text: string } | null>(null);

  const preferred = useStore((s) => s.settings?.defaultModel);
  const choice = usableModel(providers, thread.model, preferred);
  const unavailableAccount = choice ? undefined : providers.find((p) => p.id === thread.model?.providerId && p.officialAccount);
  const providerHintsNow = useProviderHints();
  const efforts = choice?.model.efforts ?? [];
  const running = thread.status === 'running' || thread.status === 'waiting';
  // A queued message the transcript already shows (typed in during a turn that ended before it got
  // to it, so it appears there as a steered message) is not listed again — nor taken back with ↑.
  const queued = thread.queued.filter((q) => !q.recorded);
  // While the agent works a message goes into its turn (Enter) or waits for the turn to end (Tab), as
  // in Codex. An ACP agent takes nothing mid-turn: everything waits.
  const canSteer = choice?.provider.type !== 'acp';
  const steerKey = sendKey === 'enter' ? t('common.key.enter') : `${/Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl+'}${t('common.key.enter')}`;
  const canSend = (text.trim().length > 0 || attachments.length > 0 || quotes.length > 0) && uploading === 0;
  const closeMenu = useCallback(() => {
    setMenu(null);
    setModelQuery('');
  }, []);
  const finishPick = () => {
    closeMenu();
    if (!isMobile) ta.current?.focus();
  };

  const voice = useVoice(
    {
      getText: () => textRef.current,
      setText,
      insert: (s) => {
        const el = ta.current;
        const cur = textRef.current;
        const at = el && document.activeElement === el ? el.selectionStart : cur.length;
        const before = cur.slice(0, at);
        const after = cur.slice(at);
        const pre = before && !/\s$/.test(before) ? ' ' : '';
        const post = after && !/^\s/.test(after) ? ' ' : '';
        const next = before + pre + s + post + after;
        setText(next);
        const pos = (before + pre + s).length;
        requestAnimationFrame(() => {
          el?.focus();
          el?.setSelectionRange(pos, pos);
        });
      },
      send: (s) => void submit(s),
    },
    running,
    thread.id,
  );

  // Each conversation keeps its own unsent text and attachments.
  useEffect(() => {
    if (shownId.current !== thread.id) park(shownId.current, attachRef.current);
    shownId.current = thread.id;
    setText(useStore.getState().drafts[thread.id] ?? '');
    setAttachments(parked.current.get(thread.id) ?? []);
    parked.current.delete(thread.id);
    setSuggest(null);
    setEditingQuote(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [thread.id]);

  // Text inserted from elsewhere (e.g. "mention in chat" from the file tree) lands in the draft.
  useEffect(() => {
    // (An empty field takes it even while focused: a new tab can open before its draft is set.)
    if (draft !== text && (document.activeElement !== ta.current || !text)) setText(draft);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft]);

  useEffect(() => {
    pendingDraft.current = { id: thread.id, text };
    const id = window.setTimeout(() => {
      pendingDraft.current = null;
      actions.setDraft(thread.id, text);
    }, 300);
    return () => window.clearTimeout(id);
  }, [text, thread.id]);
  // Leaving the conversation (another tab, another view) saves what is typed at once: the timer above is dropped then.
  useEffect(
    () => () => {
      const p = pendingDraft.current;
      pendingDraft.current = null;
      if (p) actions.setDraft(p.id, p.text);
    },
    [thread.id],
  );
  /** Change the field and its saved draft together (for commands that may leave the conversation right away). */
  const setField = useCallback((s: string) => {
    textRef.current = s;
    setText(s);
    pendingDraft.current = { id: thread.id, text: s };
  }, [thread.id]);

  // A starter can arrive before the debounced draft has reached the store.
  useEffect(() => {
    const append = (event: Event) => {
      const detail = (event as CustomEvent<{ threadId: ID; text: string }>).detail;
      if (detail?.threadId !== thread.id || typeof detail.text !== 'string') return;
      event.preventDefault();
      const current = textRef.current;
      const next = current ? `${current}\n\n${detail.text}` : detail.text;
      setField(next);
      actions.setDraft(thread.id, next);
      setSuggest(null);
      ta.current?.focus();
      requestAnimationFrame(() => {
        if (liveThread.current === thread.id) ta.current?.setSelectionRange(next.length, next.length);
      });
    };
    window.addEventListener('sc:append-draft', append);
    return () => window.removeEventListener('sc:append-draft', append);
  }, [thread.id, setField]);

  // Grow with the content, up to a share of the viewport.
  useLayoutEffect(() => {
    const el = ta.current;
    if (!el) return;
    el.style.height = '0px';
    el.style.height = `${Math.min(el.scrollHeight, Math.max(120, window.innerHeight * 0.38))}px`;
  }, [text, isMobile, running, canSteer]);

  useEffect(() => {
    if (!isMobile) ta.current?.focus();
  }, [thread.id, isMobile]);

  // ── suggestions ──
  useEffect(() => {
    if (!suggest) {
      setRows([]);
      return;
    }
    let alive = true;
    if (suggest.kind === 'file') {
      // Other conversations can be referenced too (Codex's referenced chats): the agent reads them.
      const chats = chatRows(thread.id, suggest.query, t);
      const id = window.setTimeout(() => {
        api
          .findFiles(workspace.id, suggest.query)
          .then((list) => {
            if (!alive) return;
            const files = list.slice(0, 30).map((f) => ({ key: f.path, label: f.path.split('/').pop() || f.path, detail: f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : undefined, icon: f.dir ? Folder : FileIcon, insert: `@${f.path}${f.dir ? '/' : ''} `, group: chats.length ? t('composer.files') : undefined }));
            setRows([...files, ...chats]);
            setSel(0);
          })
          .catch(() => {
            if (!alive) return;
            setRows(chats);
            setSel(0);
          });
      }, 90);
      return () => {
        alive = false;
        window.clearTimeout(id);
      };
    }
    const fill = (list: CommandInfo[]) => {
      const q = suggest.query.toLowerCase();
      // A start page does not offer the built-ins that are about a conversation that exists.
      const offered = isDraftId(thread.id) ? list.filter((c) => !(c.kind === 'builtin' && NEEDS_THREAD.has(c.name))) : list;
      const hit = offered.filter((c) => c.name.toLowerCase().includes(q)).sort((a, b) => Number(b.name.toLowerCase().startsWith(q)) - Number(a.name.toLowerCase().startsWith(q)));
      setRows(hit.slice(0, 40).map((c) => ({ key: `${c.kind}:${c.name}`, label: `/${c.name}`, detail: commandText(c, t), icon: c.kind === 'skill' ? Sparkles : Slash, insert: `/${c.name} `, group: c.kind === 'skill' ? t('composer.skills') : t('composer.commands'), run: c.kind === 'builtin' && (!c.argumentHint || c.argumentHint.startsWith('[')) })));
      setSel(0);
    };
    if (commands.current?.thread === thread.id) fill(commands.current.list);
    else {
      (isDraftId(thread.id) ? api.workspaceCommands(workspace.id) : api.commands(thread.id))
        .then((list) => {
          commands.current = { thread: thread.id, list };
          if (alive) fill(list);
        })
        .catch(() => alive && setRows([]));
    }
    return () => {
      alive = false;
    };
  }, [suggest, workspace.id, thread.id, t]);

  const refreshSuggest = (value: string, caret: number) => setSuggest(chatOnly ? null : detectSuggest(value, caret));

  const applySuggest = (row: SuggestRow) => {
    if (!suggest) return;
    const el = ta.current;
    const caret = suggest.prepend ? 0 : el?.selectionStart ?? text.length;
    const next = text.slice(0, suggest.from) + row.insert + text.slice(caret);
    setText(next);
    setSuggest(null);
    const pos = suggest.from + row.insert.length;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(pos, pos);
    });
  };

  // ── attachments ──
  const upload = async (files: File[]) => {
    const id = thread.id;
    for (const f of files) {
      if (f.size > 40 * 1024 * 1024) {
        reportError(new Error(t('composer.fileTooLarge', { name: f.name })));
        continue;
      }
      setUploading((n) => n + 1);
      try {
        const a = await api.upload(f);
        // The field may show another conversation by now: the file waits with the one it was added to.
        if (showing(id)) setAttachments((list) => [...list, a]);
        else park(id, [a]);
      } catch (e) {
        reportError(e);
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };

  // ── sending ──
  /** Send the draft, or `spoken` text from voice mode; `mode`: into the running turn or after it. */
  const submit = async (spoken?: string, mode?: SendMode) => {
    if (spoken === undefined && !canSend) return;
    // Quote cards go first in the message, each with its reply; with any, the text is never a command.
    const quoted = quotes;
    let body = (spoken ?? text).trim();
    if (!body && !attachments.length && !quoted.length) return;
    // On a start page /worktree picks a new worktree for the conversation (the rest, if any, is sent).
    const wt = isDraftId(thread.id) && !chatOnly && !quoted.length ? /^\/worktree(?:\s+([\s\S]*))?$/i.exec(body) : null;
    if (wt) {
      actions.setStartWorktree({ base: useStore.getState().startWorktree?.base ?? '' });
      body = (wt[1] ?? '').trim();
      if (!body && !attachments.length) {
        setField('');
        setSuggest(null);
        return;
      }
    }
    const id = thread.id;
    const onStart = isDraftId(id);
    const cmd = quoted.length ? undefined : /^\/([\w-]+)(?:\s|$)/.exec(body)?.[1].toLowerCase();
    // Commands that act on the app (Codex's /rename, /fork, /copy, /export, /status…) are not sent.
    // A start page runs those that make sense before its conversation exists.
    // (The suggestion list closes first, so a command may open it again — /mention does.)
    const local = !attachments.length && !quoted.length && (!onStart || (!!cmd && DRAFT_LOCAL.has(cmd)));
    if (local) setSuggest(null);
    if (local && runLocalCommand(body, {
        thread,
        workspace,
        items,
        chatOnly,
        setText: setField,
        openMenu: (m, query) => {
          setModelQuery(query ?? '');
          setMenu(m === 'perm' && isMobile ? 'model' : m);
        },
        showStatus: () => setStatusOpen(true),
        fastAvailable: fastOk,
        startMention: () => {
          setField('@');
          setSuggest({ kind: 'file', from: 0, query: '' });
          requestAnimationFrame(() => {
            ta.current?.focus();
            ta.current?.setSelectionRange(1, 1);
          });
        },
      })) {
      // The field's text (usually cleared, "@" after /mention) is saved with it, even when the command leaves the conversation.
      return;
    }
    // The others are about a conversation that exists: from a start page they would only start one with the command as its message.
    if (onStart && !attachments.length && cmd && NEEDS_THREAD.has(cmd)) {
      setSuggest(null);
      if (cmd === 'new' || cmd === 'clear') setField('');
      else toast(t('composer.needsConversation', { cmd: `/${cmd}` }), 'info', 2600);
      return;
    }
    const typed = body;
    const unsent = spoken ?? text;
    if (quoted.length) body = quotedMessage(quoted, typed);
    const sent = attachments;
    setField('');
    setAttachments([]);
    setSuggest(null);
    setEditingQuote(null);
    actions.setDraft(id, '');
    if (quoted.length) actions.setQuotes(id, []);
    const ok = await actions.send(id, body, sent, mode);
    if (!ok) {
      // Not sent: the quote cards come back (before any added since), and the text and files.
      if (quoted.length) actions.setQuotes(id, [...quoted, ...(useStore.getState().quotes[id] ?? [])]);
      if (showing(id)) {
        // A following message or upload may already be in progress.
        setText((cur) => unsent && cur ? `${unsent}\n\n${cur}` : unsent || cur);
        setAttachments((cur) => [...sent, ...cur]);
      } else {
        // The field shows another conversation by now (or none): the message goes back to its own draft.
        const cur = useStore.getState().drafts[id];
        actions.setDraft(id, unsent && cur ? `${unsent}\n\n${cur}` : unsent || cur || '');
        park(id, sent);
      }
    }
  };

  // "Send" in the reply box: the card it added is here now; send the message as the send button would.
  const sendNow = useStore((s) => s.sendNow);
  const submitRef = useRef(submit);
  submitRef.current = submit;
  useEffect(() => {
    if (sendNow && actions.takeSendNow(thread.id)) void submitRef.current();
  }, [sendNow, thread.id]);

  // Send, recall and dismiss compete for the same queue entry. Only restore after
  // an acknowledged removal. A stale entry already consumed on the server returns 409.
  const queuePending = useRef(new Set<ID>());
  const withQueued = (id: ID, work: () => Promise<unknown>) => {
    if (queuePending.current.has(id)) return;
    queuePending.current.add(id);
    void work().catch(reportError).finally(() => queuePending.current.delete(id));
  };

  /** Send a queued message now: into the running turn, or (none running) as the next one. */
  const sendQueuedNow = (q: Thread['queued'][number]) => {
    withQueued(q.id, async () => {
      const r = await api.sendQueued(thread.id, q.id);
      if (r.queued) toast(t('composer.cannotSteer'), 'info', 3000);
    });
  };

  /** Take a queued message back into the field to change it (it leaves the queue). */
  const editQueued = (q: Thread['queued'][number]) => {
    const id = thread.id;
    withQueued(q.id, async () => {
      await api.removeQueued(id, q.id);
      // Its quotes come back as quote cards, the rest into the field.
      const back = splitQuoted(q.text);
      for (const x of back.quotes) actions.addQuote(id, x);
      if (!showing(id)) {
        // The field shows another conversation by now (or none): the text and files go back to
        // their own conversation, with its quotes, not into the one on screen.
        const cur = useStore.getState().drafts[id];
        if (back.text) actions.setDraft(id, cur?.trim() ? `${cur.replace(/\s+$/, '')}\n\n${back.text}` : back.text);
        if (q.attachments?.length) park(id, q.attachments);
        return;
      }
      // (What is in the field now: something may have been typed while the request was out.)
      if (back.text) setText((cur) => cur ? `${cur}\n\n${back.text}` : back.text);
      if (q.attachments?.length) setAttachments((l) => [...l, ...q.attachments!]);
      requestAnimationFrame(() => {
        const el = ta.current;
        el?.focus();
        el?.setSelectionRange(el.value.length, el.value.length);
      });
    });
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Never act on keys that belong to an input method's composition (Chinese, Japanese…).
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.altKey && e.key.toLowerCase() === 'm' && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      setSuggest(null);
      setModelQuery('');
      setMenu('model');
      return;
    }
    // Toggle planning only. A keyboard shortcut must never grant broader permissions.
    if (!chatOnly && e.key === 'Tab' && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      if (!e.repeat) void actions.patchThread(thread.id, { planMode: !thread.planMode });
      return;
    }
    if (suggest && rows.length) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setSel((i) => (i + 1) % rows.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setSel((i) => (i - 1 + rows.length) % rows.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        const row = rows[Math.min(sel, rows.length - 1)];
        // As in Codex, Enter on a command that needs nothing more runs it; Tab only completes.
        // (Not with files or quote cards waiting: sent with them it would only be text.)
        if (e.key === 'Enter' && row.run && suggest.kind === 'command' && !suggest.prepend && e.currentTarget.selectionStart === text.length && !attachments.length && !quotes.length) {
          setSuggest(null);
          void submit(row.insert.trim());
          return;
        }
        applySuggest(row);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setSuggest(null);
        return;
      }
    }
    // Earlier messages come back with the arrow keys, as in a terminal (Codex's history recall):
    // ↑ from an empty field (or while recalling), ↓ back down to the draft.
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      const el = e.currentTarget;
      const before = el.value.slice(0, el.selectionStart);
      const after = el.value.slice(el.selectionEnd);
      const sent = items.filter((i): i is Extract<Item, { type: 'user' }> => i.type === 'user' && !!i.text.trim()).map((i) => i.text);
      const h = recall.current;
      const recalling = !!h && el.value === sent[h.index];
      // While the agent works, ↑ in an empty field takes back the last queued message to edit (Codex).
      if (e.key === 'ArrowUp' && !el.value.trim() && !recalling && queued.length) {
        e.preventDefault();
        editQueued(queued[queued.length - 1]);
        return;
      }
      if (e.key === 'ArrowUp' && sent.length && !before.includes('\n') && (recalling || !el.value.trim())) {
        e.preventDefault();
        const index = recalling ? Math.max(0, h.index - 1) : sent.length - 1;
        recall.current = { index, saved: recalling ? h.saved : el.value };
        setText(sent[index]);
        requestAnimationFrame(() => el.setSelectionRange(0, 0));
        return;
      }
      if (e.key === 'ArrowDown' && recalling && !after.includes('\n')) {
        e.preventDefault();
        const index = h.index + 1;
        const next = index < sent.length ? sent[index] : h.saved;
        recall.current = index < sent.length ? { index, saved: h.saved } : null;
        setText(next);
        requestAnimationFrame(() => el.setSelectionRange(next.length, next.length));
        return;
      }
    }
    // While the agent works, Tab keeps the message for after its turn (Enter puts it into the turn).
    if (e.key === 'Tab' && running && canSend && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      void submit(undefined, 'queue');
      return;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      const mod = e.ctrlKey || e.metaKey;
      const wants = isMobile ? mod : sendKey === 'enter' ? !e.altKey : mod;
      if (wants) {
        e.preventDefault();
        void submit();
      }
      return;
    }
    if (e.key === 'Escape' && running && !text) {
      e.preventDefault();
      actions.interrupt(thread.id);
    }
  };

  const PermIcon = PERM_ICON[thread.permissionMode];
  const modelText = choice ? modelLabel(choice.model) : t('composer.noModel');
  const fastOk = !!choice?.model.fast;

  return (
    <div className="composer-wrap">
      <div className="composer-col">
        {isDraftId(thread.id) ? null : <StatusPills thread={thread} items={items} git={git} workspace={workspace} />}
        {queued.length ? (
          <div className="queued">
            {queued.map((q) => (
              <div key={q.id} className="queued-item">
                <span className="badge">{t('composer.queued')}</span>
                <span className="grow ellipsis">{quotePreview(q.text)}</span>
                {!running || canSteer ? <IconButton icon={CornerDownLeft} size="sm" label={running ? t('composer.sendQueuedNow') : t('composer.sendQueuedIdle')} onClick={() => sendQueuedNow(q)} /> : null}
                <IconButton icon={Pencil} size="sm" label={t('composer.editQueued')} onClick={() => editQueued(q)} />
                <IconButton icon={X} size="sm" label={t('composer.removeQueued')} onClick={() => withQueued(q.id, () => api.removeQueued(thread.id, q.id))} />
              </div>
            ))}
          </div>
        ) : null}

        {header}
        <div
          ref={box}
          className={cx('composer', dragging && 'dragging', thread.planMode && 'plan')}
          onDragOver={(e) => {
            if (e.dataTransfer.types.includes('Files')) {
              e.preventDefault();
              setDragging(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragging(false);
          }}
          onDrop={(e) => {
            setDragging(false);
            // Text dropped on the field goes in as text; only files become attachments.
            if (!e.dataTransfer.types.includes('Files')) return;
            e.preventDefault();
            void upload([...e.dataTransfer.files]);
          }}
        >
          {dragging ? <div className="composer-drop">{t('composer.dropHere')}</div> : null}

          <Popover open={hasSuggestions} onClose={() => setSuggest(null)} anchor={box} placement="top-start" offset={commandMenu ? 0 : 6} width={commandMenu ? 254 : 420} noSheet className={cx('suggest', commandMenu && 'commands')}>
            <SuggestionList id={listId} rows={rows} selected={sel} commands={commandMenu} select={setSel} choose={applySuggest} />
          </Popover>

          {quotes.length ? (
            <div className="quote-chips">
              {quotes.map((q) => (
                <QuoteChip
                  key={q.id}
                  quote={q}
                  editable={!isMobile}
                  onEdit={(el) => {
                    // Above all the cards, not over the ones before this one.
                    const r = el.getBoundingClientRect();
                    const top = el.closest('.quote-chips')?.getBoundingClientRect().top ?? r.top;
                    setEditingQuote({ id: q.id, anchor: { top, bottom: r.bottom, left: r.left } });
                  }}
                  onRemove={() => {
                    if (editingQuote?.id === q.id) setEditingQuote(null);
                    actions.removeQuote(thread.id, q.id);
                  }}
                />
              ))}
            </div>
          ) : null}
          {editingQuote && editedQuote ? (
            <ReplyBox
              key={editedQuote.id}
              quote={editedQuote.text}
              initial={editedQuote.reply ?? ''}
              anchor={editingQuote.anchor}
              prefer="above"
              editing
              onClose={closeQuoteBox}
              onAdd={(r) => {
                actions.updateQuote(thread.id, editedQuote.id, r);
                setEditingQuote(null);
                ta.current?.focus();
              }}
              onSend={(r) => {
                setEditingQuote(null);
                actions.updateQuote(thread.id, editedQuote.id, r, true);
              }}
            />
          ) : null}

          {attachments.length || uploading ? (
            <div className="attach-row">
              {attachments.map((a) => {
                const remove = (
                  <button
                    type="button"
                    className="attach-x"
                    aria-label={t('common.remove')}
                    // Not a click on the file chip it sits in (that opens the file).
                    onKeyDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      setAttachments((l) => l.filter((x) => x.id !== a.id));
                    }}
                  >
                    <X size={11} strokeWidth={2.4} />
                  </button>
                );
                return a.kind === 'image' && a.url ? (
                  <span key={a.id} className="attach-thumb removable">
                    <img src={a.url} alt={a.name} />
                    {remove}
                  </span>
                ) : (
                  <FileChip key={a.id} className="removable" file={{ path: a.path ?? '', name: a.name, url: a.url, size: a.size }}>
                    {remove}
                  </FileChip>
                );
              })}
              {uploading ? (
                <span className="attach-chip">
                  <Spinner size={12} />
                  {t('composer.uploading')}
                </span>
              ) : null}
            </div>
          ) : null}

          <div className="composer-line">
            <IconButton icon={Plus} iconSize={isMobile ? 22 : 19} label={t('composer.attach')} btnRef={plusRef} active={menu === 'plus'} onClick={() => setMenu(menu === 'plus' ? null : 'plus')} className="round composer-plus" />
            <textarea
              ref={ta}
              className={cx('composer-input', commandMenu && !suggest.prepend && 'command')}
              aria-label={placeholder ?? t('composer.placeholder')}
              aria-autocomplete="list"
              aria-controls={hasSuggestions ? listId : undefined}
              aria-activedescendant={hasSuggestions ? `${listId}-${sel}` : undefined}
              rows={1}
              value={text}
              placeholder={placeholder ?? (running && !isMobile ? (canSteer ? t('composer.placeholderRunning', { key: steerKey }) : t('composer.placeholderRunningQueue')) : quotes.length ? t('composer.placeholderQuoted') : chatOnly ? t('composer.placeholderChat') : isMobile ? t('composer.placeholderMobile') : t('composer.placeholder'))}
              onChange={(e) => {
                setText(e.target.value);
                refreshSuggest(e.target.value, e.target.selectionStart);
              }}
              onKeyDown={onKeyDown}
              onKeyUp={(e) => {
                if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) refreshSuggest(e.currentTarget.value, e.currentTarget.selectionStart);
              }}
              onClick={(e) => refreshSuggest(e.currentTarget.value, e.currentTarget.selectionStart)}
              onPaste={(e) => {
                const cd = e.clipboardData;
                const files = [...cd.files];
                // Office apps put a picture of the selection next to its text and HTML: that is a text paste.
                const textWithPicture = files.every((f) => f.type.startsWith('image/')) && !!cd.getData('text/plain').trim() && cd.types.includes('text/html');
                if (files.length && !textWithPicture) {
                  e.preventDefault();
                  void upload(files);
                }
              }}
              enterKeyHint={isMobile ? 'enter' : 'send'}
              spellCheck={false}
              autoCapitalize="sentences"
            />
            {running && canSend ? (
              <button type="button" className="send-btn queue-btn later" title={isMobile ? t('composer.queueMobile') : t('composer.queue')} aria-label={t('composer.queueMobile')} onClick={() => void submit(undefined, 'queue')}>
                <ListEnd size={isMobile ? 19 : 14} strokeWidth={2.2} />
              </button>
            ) : null}
            {running && canSend && canSteer ? (
              <button type="button" className="send-btn queue-btn" title={isMobile ? t('composer.steerMobile') : t('composer.steer', { key: steerKey })} aria-label={t('composer.steerMobile')} onClick={() => void submit(undefined, 'steer')}>
                <ArrowUp size={isMobile ? 20 : 15} strokeWidth={2.4} />
              </button>
            ) : null}
            {running && voice.mode === 'voice' ? (
              <button type="button" className="icon-btn voice-btn live paused" title={t('composer.voiceModeStop')} aria-label={t('composer.voiceModeStop')} onClick={voice.toggleVoice}>
                <Wave />
              </button>
            ) : null}
            <ActionSlot
              face={running ? 'stop' : voice.mode === 'voice' ? 'voice' : canSend ? 'send' : 'voice'}
              voice={voice}
              isMobile={isMobile}
              onStop={() => actions.interrupt(thread.id)}
              onSend={() => void submit()}
            />
            <button
              type="button"
              className={cx('icon-btn mic-btn', voice.mode === 'dictate' && voice.phase !== 'transcribing' && 'listening')}
              title={!voice.available ? t('composer.voiceUnavailable') : voice.mode === 'dictate' ? (voice.phase === 'transcribing' ? t('composer.transcribing') : t('composer.recording')) : t('composer.voice')}
              aria-label={t('composer.voice')}
              aria-pressed={voice.mode === 'dictate'}
              disabled={!voice.available || voice.mode === 'voice' || (voice.mode === 'dictate' && voice.phase === 'transcribing')}
              onClick={voice.toggleDictate}
            >
              {voice.mode === 'dictate' && voice.phase === 'transcribing' ? <Spinner size={13} /> : <Mic size={isMobile ? 21 : 18} strokeWidth={isMobile ? 1.6 : 1.75} />}
            </button>
          </div>
        </div>
        <div className="composer-bar">
          <div className="composer-location">
            {workspaceTools ?? (session ? <WorktreeChip session={session} workspace={workspace} /> : null)}
          </div>
          <span className="grow" />
          {thread.fast || thread.planMode ? (
            <button type="button" className="mode-indicator" onClick={() => setMenu('plus')} title={[thread.fast && t('composer.fastOn'), thread.planMode && t('composer.planOn')].filter(Boolean).join(' · ')}>
              {thread.fast ? <Zap size={14} /> : null}
              {thread.planMode ? <ListChecks size={16} /> : null}
            </button>
          ) : null}
          <Chip
            btnRef={modelRef} open={menu === 'model'} onClick={() => { setModelQuery(''); setMenu(menu === 'model' ? null : 'model'); }}
            className="chip-model" caret={isMobile}
            title={choice ? `${modelText} · ${providerName(choice.provider, providerHintsNow)} (Alt+M)` : t('status.model')}
            label={modelText}
            trailing={isMobile && thread.effort ? <span className="chip-effort">{effortLabel(thread.effort)}</span> : null}
          />
          {!isMobile && efforts.length ? <Chip btnRef={effortRef} open={menu === 'effort'} onClick={() => setMenu(menu === 'effort' ? null : 'effort')} caret={false} label={effortLabel(thread.effort) || t('composer.effort')} title={t('composer.effort')} className="chip-fixed chip-effort" /> : null}
          {!isMobile && !chatOnly ? <Chip btnRef={permRef} open={menu === 'perm'} onClick={() => setMenu(menu === 'perm' ? null : 'perm')} caret={false} icon={<PermIcon size={15} strokeWidth={1.75} />} label={permLabel(thread.permissionMode)} title={t('composer.permission')} className="chip-fixed chip-perm" /> : null}
          <ContextRing thread={thread} />
        </div>
        {choice?.provider.officialAccount === 'chatgpt' ? (
          <div className="composer-account">
            <span>{t('official.chatgpt.usingPlan')}</span>
            <ChatGptUsageLink />
          </div>
        ) : null}
        {unavailableAccount ? (
          <div className="composer-account" role="status">
            <span>{t(unavailableAccount.dormant ? 'official.composer.reconnect' : 'official.composer.modelUnavailable', { name: unavailableAccount.name })}</span>
            <button type="button" onClick={openProviderSettings}>{t('official.composer.providerSettings')}</button>
          </div>
        ) : null}

        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          onChange={(e) => {
            void upload([...(e.target.files ?? [])]);
            e.target.value = '';
          }}
        />

        <Popover open={menu === 'plus'} onClose={closeMenu} anchor={plusRef} placement="top-start" width={isMobile ? undefined : 250}>
          <div className="popover-scroll">
            <button
              type="button"
              className="menu-item"
              onClick={() => {
                closeMenu();
                fileInput.current?.click();
              }}
            >
              <Paperclip size={15} strokeWidth={1.75} />
              <span>{t('composer.attachFile')}</span>
            </button>
            {!chatOnly ? (
              <>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    closeMenu();
                    const next = `${text}${text && !/\s$/.test(text) ? ' ' : ''}@`;
                    setText(next);
                    requestAnimationFrame(() => {
                      ta.current?.focus();
                      ta.current?.setSelectionRange(next.length, next.length);
                      refreshSuggest(next, next.length);
                    });
                  }}
                >
                  <AtSign size={15} strokeWidth={1.75} />
                  <span>{t('composer.mention')}</span>
                </button>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => {
                    closeMenu();
                    if (text) {
                      setSuggest({ kind: 'command', from: 0, query: '', prepend: true });
                      ta.current?.focus();
                      return;
                    }
                    setText('/');
                    requestAnimationFrame(() => {
                      ta.current?.focus();
                      ta.current?.setSelectionRange(1, 1);
                      refreshSuggest('/', 1);
                    });
                  }}
                >
                  <Slash size={15} strokeWidth={1.75} />
                  <span>{t('composer.command')}</span>
                </button>
              </>
            ) : null}
            {fastOk || !chatOnly ? (
              <>
                <div className="menu-sep" />
                <button type="button" className="menu-item" disabled={!fastOk} onClick={() => void actions.patchThread(thread.id, { fast: !thread.fast })}>
                  <Zap size={14} strokeWidth={1.75} />
                  <span className="grow">{t('composer.fast')}</span>
                  {thread.fast ? <Check className="menu-check" size={15} strokeWidth={2} /> : null}
                </button>
                {!chatOnly ? (
                  <button type="button" className="menu-item" onClick={() => void actions.patchThread(thread.id, { planMode: !thread.planMode })}>
                    <ListChecks size={15} strokeWidth={1.75} />
                    <span className="grow">{t('composer.plan')}</span>
                    {thread.planMode ? <Check className="menu-check" size={15} strokeWidth={2} /> : null}
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        </Popover>

        <Popover open={menu === 'model'} onClose={closeMenu} anchor={modelRef} placement="top-start" width={isMobile ? undefined : 330} className="picker">
          {isMobile ? (
            <div className="picker-mobile-top">
              {efforts.length ? (
                <div className="picker-section">
                  <div className="menu-label">{t('composer.effort')}</div>
                  <div className="picker-chips">
                    {efforts.map((e) => (
                      <button key={e} type="button" className={cx('option small', thread.effort === e && 'on')} onClick={() => void actions.patchThread(thread.id, { effort: e })}>
                        {effortLabel(e)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
              {!chatOnly ? (
                <div className="picker-section">
                  <div className="menu-label">{t('composer.permission')}</div>
                  <div className="picker-chips">
                    {PERMS.map((p) => (
                      <button key={p} type="button" className={cx('option small', thread.permissionMode === p && 'on')} onClick={() => void actions.patchThread(thread.id, { permissionMode: p })}>
                        {permLabel(p)}
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          ) : null}
          <ModelList thread={thread} query={modelQuery} onPick={finishPick} />
        </Popover>
        <Popover open={menu === 'effort'} onClose={closeMenu} anchor={effortRef} placement="top-start" width={270}>
          <EffortList thread={thread} efforts={efforts} onPick={finishPick} />
        </Popover>
        {statusOpen ? <StatusModal thread={thread} workspace={workspace} onClose={() => setStatusOpen(false)} /> : null}
        <Popover open={menu === 'perm'} onClose={closeMenu} anchor={permRef} placement="top-start" width={330}>
          <PermList thread={thread} onPick={finishPick} />
        </Popover>
      </div>
    </div>
  );
}
