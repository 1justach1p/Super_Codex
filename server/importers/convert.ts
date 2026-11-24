// The one converter from the neutral form to (a) transcript items and (b) model history.

import type { Attachment, ID, Item, ProviderType, ThreadStats, ToolItem, UsageInfo } from '../../shared/types.ts';
import type { AssistantMsg, AssistantPart, HistoryMsg, ToolMsg, UserMsg, UserPart } from '../engines/native/protocols/types.ts';
import { oneLine, truncateMiddle } from '../util.ts';
import { describeGeneric, statusOf } from './describe.ts';
import type { NImage, NRow, NTool, NTurn, ParsedConversation } from './types.ts';

export const UI_OUTPUT_CAP = 20_000;
export const HISTORY_OUTPUT_CAP = 6_000;
/** Total size above which the oldest exchanges are left out of the model history. */
export const HISTORY_CHAR_CAP = 1_500_000;
const INPUT_STRING_CAP = 20_000;
const FREEFORM_INPUT_CAP = 200_000;

export interface ConvertOptions {
  threadId: ID;
  newId(prefix: 'it' | 'tu'): ID;
  cwd?: string;
  /** Shown next to the model on turn ends (the source harness). */
  providerName?: string;
  /** Attachment for each user image (stored on disk, or a placeholder for previews). */
  attachments?: Map<NImage, Attachment>;
  /** Fallback timestamp for logs without any. */
  now?: number;
}

function clipValue(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return v.length > INPUT_STRING_CAP ? `${v.slice(0, INPUT_STRING_CAP)}… [${v.length - INPUT_STRING_CAP} more characters]` : v;
  if (depth > 8) return undefined;
  if (Array.isArray(v)) return v.slice(0, 200).map((x) => clipValue(x, depth + 1));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clipValue(x, depth + 1)]));
  return v;
}

function rowInput(row: NRow, custom: boolean): unknown {
  if (typeof row.input === 'string' && (custom || !row.args)) return row.input.length > FREEFORM_INPUT_CAP ? row.input.slice(0, FREEFORM_INPUT_CAP) : row.input;
  if (row.args) return clipValue(row.args);
  return typeof row.input === 'string' ? row.input.slice(0, FREEFORM_INPUT_CAP) : undefined;
}

function usageOrUndefined(u: UsageInfo | undefined): UsageInfo | undefined {
  if (!u || (!u.inputTokens && !u.outputTokens)) return undefined;
  return u;
}

/** Transcript items, shaped like those the live engines write. */
export function toItems(conv: ParsedConversation, o: ConvertOptions): Item[] {
  const items: Item[] = [];
  let last = conv.session.createdAt ?? o.now ?? Date.now();
  const at = (ts?: number): number => {
    if (typeof ts === 'number' && Number.isFinite(ts)) last = ts;
    return last;
  };
  const cwd = o.cwd ?? conv.cwd;

  const makeTool = (base: { threadId: ID; turnId: ID }, row: NRow, tool: NTool | undefined): ToolItem => {
    const d = row.kind ? { kind: row.kind, title: row.title ?? '', source: row.source } : describeGeneric(row.name, row.args, cwd);
    const unresolved = !!tool?.unresolved && row === tool;
    const status = row.status ?? (unresolved ? 'cancelled' : statusOf(tool?.isError, row.exitCode));
    const full = row.display ?? (row === tool ? tool.output : undefined);
    const shown = full !== undefined ? truncateMiddle(full, UI_OUTPUT_CAP) : undefined;
    const item: ToolItem = {
      ...base,
      id: o.newId('it'),
      ts: at(row.ts),
      type: 'tool',
      kind: d.kind,
      name: row.name,
      title: row.title || d.title || row.name,
      status,
      input: rowInput(row, !!tool?.custom && row === tool) ?? {},
    };
    if (shown && shown.text) item.output = shown.text;
    if (shown?.truncated) item.outputTruncated = true;
    if (row.exitCode !== undefined) item.exitCode = row.exitCode;
    if (row.durationMs !== undefined && row.durationMs >= 0) item.durationMs = row.durationMs;
    if (row.diffs?.length) item.diffs = row.diffs;
    if (row.source ?? d.source) item.source = row.source ?? d.source;
    if (row.background) item.background = true;
    if (row.error) item.error = row.error;
    else if (status === 'failed' || status === 'declined') item.error = oneLine(full ?? '', 300) || (status === 'declined' ? 'Declined' : 'The tool failed.');
    return item;
  };

  for (const turn of conv.turns) {
    if (!turn.user && !turn.events.length) continue;
    const turnId = o.newId('tu');
    const base = { threadId: o.threadId, turnId };
    const startTs = turn.startTs ?? turn.user?.ts;
    if (turn.user) {
      const atts = (turn.user.images ?? []).map((img) => o.attachments?.get(img)).filter((a): a is Attachment => !!a);
      items.push({ ...base, id: o.newId('it'), ts: at(turn.user.ts ?? startTs), type: 'user', text: turn.user.text, attachments: atts.length ? atts : undefined });
    }
    let lastAssistant = -1;
    turn.events.forEach((e, i) => {
      if (e.t === 'assistant' && e.text.trim()) lastAssistant = i;
    });
    turn.events.forEach((e, i) => {
      switch (e.t) {
        case 'user': {
          const atts = (e.user.images ?? []).map((img) => o.attachments?.get(img)).filter((a): a is Attachment => !!a);
          items.push({ ...base, id: o.newId('it'), ts: at(e.user.ts), type: 'user', text: e.user.text, attachments: atts.length ? atts : undefined, steered: true });
          break;
        }
        case 'assistant':
          if (!e.text.trim()) break;
          items.push({ ...base, id: o.newId('it'), ts: at(e.ts), type: 'assistant', text: e.text, phase: i === lastAssistant ? 'final' : 'commentary' });
          break;
        case 'reasoning':
          if (!e.text.trim()) break;
          items.push({ ...base, id: o.newId('it'), ts: at(e.ts), type: 'reasoning', text: e.text, durationMs: e.durationMs });
          break;
        case 'tool': {
          const t = e.tool;
          if (!t.hidden) {
            if (t.rows?.length) for (const r of t.rows) items.push(makeTool(base, { ts: t.ts, ...r }, t));
            else items.push(makeTool(base, t, t));
          }
          if (t.todos?.length) items.push({ ...base, id: o.newId('it'), ts: at(t.ts), type: 'todo', todos: t.todos, explanation: t.explanation });
          break;
        }
        case 'todo':
          items.push({ ...base, id: o.newId('it'), ts: at(e.ts), type: 'todo', todos: e.todos, explanation: e.explanation });
          break;
        case 'notice':
          items.push({ ...base, id: o.newId('it'), ts: at(e.ts), type: 'notice', level: e.level, text: e.text, code: e.code });
          break;
        case 'compaction':
          items.push({ ...base, id: o.newId('it'), ts: at(e.ts), type: 'compaction', auto: e.auto ?? true, summary: e.summary });
          break;
      }
    });
    const endTs = at(turn.endTs);
    const durationMs = turn.durationMs ?? (startTs !== undefined ? Math.max(0, endTs - startTs) : 0);
    items.push({
      ...base,
      id: o.newId('it'),
      ts: endTs,
      type: 'turn_end',
      status: turn.status ?? 'completed',
      durationMs: Math.max(0, Math.round(durationMs)),
      usage: usageOrUndefined(turn.usage),
      error: turn.error,
      model: turn.model ?? conv.model,
      providerName: o.providerName,
    });
  }
  return items;
}

// ───────────── model history ─────────────

export interface HistoryOptions {
  protocol: ProviderType;
  providerId: string;
  attachments?: Map<NImage, Attachment>;
}

const summaryText = (summary: string): string =>
  `The earlier part of this conversation was summarised to free up context. Summary:\n\n<summary>\n${summary}\n</summary>\n\nContinue from here. Re-read files before editing them, since you no longer have their contents.`;

function safeName(s: string): string {
  const t = s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return t || 'tool';
}

function msgChars(m: HistoryMsg): number {
  if (m.role === 'user') return m.parts.reduce((n, p) => n + (p.t === 'text' ? p.text.length : 4000), 0);
  if (m.role === 'tool') return m.output.length + 50;
  return m.parts.reduce((n, p) => n + (p.t === 'text' ? p.text.length : p.t === 'tool_call' ? (p.input ?? JSON.stringify(p.args)).length + 50 : 0), 0);
}

function toolOutput(t: NTool): { output: string; isError: boolean } {
  if (t.unresolved) return { output: 'The tool did not return a result (the turn was interrupted).', isError: true };
  const raw = t.output ?? t.display ?? '';
  const declined = t.status === 'declined';
  const isError = !!t.isError || t.status === 'failed' || declined || t.status === 'cancelled';
  let text = raw.trim() ? raw : declined ? 'The user declined this action.' : t.status === 'cancelled' ? 'Cancelled before it finished.' : '(no output)';
  if (text.length > HISTORY_OUTPUT_CAP) text = truncateMiddle(text, HISTORY_OUTPUT_CAP).text;
  return { output: text, isError };
}

/** Provider-neutral model history: user, assistant (text + tool calls) and paired tool results. */
export function toHistory(conv: ParsedConversation, o: HistoryOptions): HistoryMsg[] {
  let out: HistoryMsg[] = [];
  let cur: AssistantMsg | null = null;
  let results: ToolMsg[] = [];
  const used = new Set<string>();
  /** Ids every protocol accepts, unique within the history. */
  const callId = (raw: string): string => {
    const base = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60) || 'call';
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base}_${n}`;
    used.add(id);
    return id;
  };
  let model = conv.model ?? '';

  const flush = (): void => {
    if (cur && cur.parts.length) out.push(cur, ...results);
    cur = null;
    results = [];
  };
  const assistant = (): AssistantMsg => {
    cur ??= { role: 'assistant', parts: [], origin: { protocol: o.protocol, providerId: o.providerId, model } };
    return cur;
  };
  const user = (text: string, images: NImage[] | undefined): void => {
    flush();
    const parts: UserPart[] = [];
    for (const img of images ?? []) {
      const a = o.attachments?.get(img);
      if (a?.path) parts.push({ t: 'image', mediaType: a.mediaType, path: a.path });
    }
    if (text.trim()) parts.push({ t: 'text', text });
    if (parts.length) out.push({ role: 'user', parts });
  };

  for (const turn of conv.turns) {
    model = turn.model ?? conv.model ?? model;
    if (turn.user) {
      const u = turn.user;
      const answered = turn.events.some((e) => e.t === 'assistant' || (e.t === 'tool' && !e.tool.visibleOnly));
      user(u.local && !answered ? '' : (u.historyText ?? u.text), u.images);
    }
    for (const e of turn.events) {
      switch (e.t) {
        case 'user':
          user(e.user.historyText ?? e.user.text, e.user.images);
          break;
        case 'assistant':
          if (!e.text.trim()) break;
          if (results.length) flush();
          assistant().parts.push({ t: 'text', text: e.text });
          break;
        case 'tool': {
          const t = e.tool;
          if (t.visibleOnly) break;
          const id = callId(t.callId);
          const name = safeName(t.name);
          const part: AssistantPart = t.custom ? { t: 'tool_call', id, name, args: {}, custom: true, input: t.input ?? '' } : { t: 'tool_call', id, name, args: (t.args ?? {}) as Record<string, unknown> };
          assistant().parts.push(part);
          const r = toolOutput(t);
          results.push({ role: 'tool', callId: id, name, output: r.output, isError: r.isError || undefined, custom: t.custom || undefined });
          break;
        }
        case 'compaction':
          if (e.summary?.trim()) {
            flush();
            out = [{ role: 'user', parts: [{ t: 'text', text: summaryText(e.summary.trim()) }] }];
          }
          break;
        default:
          break;
      }
    }
  }
  flush();
  return normalizeHistory(out);
}

/** Merge same-role neighbours, start with a user message and keep the total size bounded. */
export function normalizeHistory(input: HistoryMsg[]): HistoryMsg[] {
  const merged: HistoryMsg[] = [];
  for (const m of input) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === 'user' && m.role === 'user') {
      prev.parts.push(...m.parts);
      continue;
    }
    if (prev && prev.role === 'assistant' && m.role === 'assistant' && !prev.parts.some((p) => p.t === 'tool_call')) {
      prev.parts.push(...m.parts);
      continue;
    }
    merged.push(m.role === 'user' ? { role: 'user', parts: [...m.parts] } : m.role === 'assistant' ? { ...m, parts: [...m.parts] } : m);
  }
  const start = merged.findIndex((m) => m.role === 'user');
  if (start < 0) return [];
  let out = merged.slice(start);
  let total = out.reduce((n, m) => n + msgChars(m), 0);
  if (total > HISTORY_CHAR_CAP) {
    let i = 0;
    while (i < out.length && total > HISTORY_CHAR_CAP) {
      total -= msgChars(out[i]);
      i++;
      while (i < out.length && out[i].role !== 'user') {
        total -= msgChars(out[i]);
        i++;
      }
    }
    if (i < out.length) {
      out = out.slice(i);
      const first = out[0] as UserMsg;
      out[0] = { role: 'user', parts: [{ t: 'text', text: '[Earlier parts of this imported conversation were left out to fit the context window.]' }, ...first.parts] };
    } else {
      // A single exchange larger than the cap: keep the last user message only.
      const lastUser = [...merged].reverse().find((m) => m.role === 'user') as UserMsg | undefined;
      out = lastUser ? [lastUser] : [];
    }
  }
  return out;
}

/** Problems with a history (empty when it satisfies the pairing invariants). */
export function checkHistory(h: HistoryMsg[]): string[] {
  const errs: string[] = [];
  if (h.length && h[0].role !== 'user') errs.push('first message is not a user message');
  const seen = new Set<string>();
  for (let i = 0; i < h.length; i++) {
    const m = h[i];
    if (m.role === 'user' && !m.parts.length) errs.push(`empty user message at ${i}`);
    if (m.role === 'assistant') {
      if (!m.parts.length) errs.push(`empty assistant message at ${i}`);
      if (m.parts.some((p) => p.t === 'reasoning')) errs.push(`reasoning part at ${i}`);
      const calls = m.parts.filter((p) => p.t === 'tool_call').map((p) => (p as { id: string }).id);
      const answers: string[] = [];
      let j = i + 1;
      while (j < h.length && h[j].role === 'tool') answers.push((h[j] as ToolMsg).callId), j++;
      for (const c of calls) {
        if (seen.has(c)) errs.push(`duplicate call id ${c}`);
        seen.add(c);
        if (answers.filter((a) => a === c).length !== 1) errs.push(`call ${c} at ${i} has ${answers.filter((a) => a === c).length} results`);
      }
      for (const a of answers) if (!calls.includes(a)) errs.push(`result ${a} after ${i} has no call`);
    }
    if (m.role === 'tool') {
      let k = i - 1;
      while (k >= 0 && h[k].role === 'tool') k--;
      if (k < 0 || h[k].role !== 'assistant') errs.push(`tool result at ${i} does not follow an assistant message`);
      if (m.output.length > HISTORY_OUTPUT_CAP + 100) errs.push(`tool output at ${i} too long`);
    }
  }
  return errs;
}

/** Thread statistics from what was parsed. */
export function statsFrom(items: Item[], turns: NTurn[]): Partial<ThreadStats> {
  const s = { added: 0, removed: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, costUsd: 0, turns: 0, contextTokens: 0 };
  for (const it of items) {
    if (it.type === 'tool' && it.status === 'completed') for (const d of it.diffs ?? []) (s.added += d.added), (s.removed += d.removed);
    if (it.type === 'turn_end') s.turns++;
  }
  for (const t of turns) {
    const u = t.usage;
    if (u) {
      s.inputTokens += u.inputTokens;
      s.outputTokens += u.outputTokens;
      s.cachedTokens += u.cachedTokens ?? 0;
      s.reasoningTokens += u.reasoningTokens ?? 0;
      s.costUsd += u.costUsd ?? 0;
    }
    if (t.contextTokens) s.contextTokens = t.contextTokens;
  }
  return s;
}

export function estimateHistoryTokens(h: HistoryMsg[]): number {
  return Math.ceil(h.reduce((n, m) => n + msgChars(m), 0) / 3.2);
}
