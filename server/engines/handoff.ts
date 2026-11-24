import type { CompactionItem, ID, Item, ToolItem } from '../../shared/types.ts';
import { truncateMiddle } from '../util.ts';
import type { AssistantMsg, AssistantPart, HistoryMsg, ToolMsg, UserPart } from './native/protocols/types.ts';
import type { TurnContext } from './types.ts';

// Carrying a conversation across engines.
//
// A thread can change hands: it may have been imported from another harness, or the user may
// switch from an official CLI to an API model (or back) half-way through. The transcript items
// are the one record every engine shares, so each engine catches up from them:
//  - the built-in engine rebuilds real model history (`historyFromItems`);
//  - CLI engines, which own their context, receive the turns they missed as a text preamble
//    in front of the next user message (`handoffText`).

/** Items of earlier turns that come after everything belonging to `seenTurnId` (all of them when unknown). */
export async function unseenItems(ctx: TurnContext, seenTurnId: ID | undefined): Promise<Item[]> {
  const prior = await ctx.priorItems();
  if (!seenTurnId) return prior;
  let last = -1;
  for (let i = 0; i < prior.length; i++) if (prior[i].turnId === seenTurnId) last = i;
  return last < 0 ? prior : prior.slice(last + 1);
}

/**
 * The model-written summary a compaction left, if any. Older transcripts stored display text
 * (token figures, failure reasons) in `summary`; that is no summary and must not replace history.
 */
export function compactionSummary(it: CompactionItem): string | undefined {
  const s = it.summary?.trim();
  if (!s || /^(Context compacted:|Compaction failed)/.test(s)) return undefined;
  return s;
}

function toolStatusNote(t: ToolItem): string | undefined {
  switch (t.status) {
    case 'declined':
      return 'The user declined this action.';
    case 'cancelled':
      return 'Cancelled before it finished.';
    case 'pending':
    case 'running':
      return 'Did not finish.';
    default:
      return undefined;
  }
}

function toolResultText(t: ToolItem, cap: number): string {
  const parts: string[] = [];
  const note = toolStatusNote(t);
  if (note) parts.push(note);
  if (t.error) parts.push(t.error);
  if (t.output) parts.push(t.output);
  else if (t.diffs?.length) parts.push(t.diffs.map((d) => `${d.kind} ${d.path} (+${d.added} -${d.removed})`).join('\n'));
  if (typeof t.exitCode === 'number' && t.exitCode !== 0) parts.push(`Exit code: ${t.exitCode}`);
  const text = parts.join('\n').trim() || '(no output)';
  return text.length > cap ? truncateMiddle(text, cap).text : text;
}

/** Rebuild provider-neutral model history from transcript items. */
export function historyFromItems(items: Item[], opts: { toolOutputCap?: number } = {}): HistoryMsg[] {
  const cap = opts.toolOutputCap ?? 6000;
  const out: HistoryMsg[] = [];
  let cur: AssistantMsg | null = null;
  let results: ToolMsg[] = [];
  const origin = { protocol: 'openai-chat' as const, providerId: 'handoff', model: '' };

  const flush = (): void => {
    if (cur && cur.parts.length) out.push(cur, ...results);
    cur = null;
    results = [];
  };
  const assistant = (): AssistantMsg => (cur ??= { role: 'assistant', parts: [], origin });

  for (const it of items) {
    switch (it.type) {
      case 'user': {
        flush();
        const parts: UserPart[] = [];
        for (const a of it.attachments ?? []) if (a.kind === 'image' && a.path) parts.push({ t: 'image', mediaType: a.mediaType, path: a.path });
        const files = (it.attachments ?? []).filter((a) => a.kind === 'file' && a.path);
        let text = it.text;
        if (files.length) text += `\n\nAttached files:\n${files.map((f) => `- ${f.path}`).join('\n')}`;
        if (text.trim() || parts.length) {
          parts.push({ t: 'text', text: text || '(attachment)' });
          out.push({ role: 'user', parts });
        }
        break;
      }
      case 'assistant': {
        if (!it.text.trim()) break;
        // Text after tool results starts the next assistant message.
        if (results.length) flush();
        assistant().parts.push({ t: 'text', text: it.text });
        break;
      }
      case 'tool': {
        const id = `call_${it.id}`;
        const custom = typeof it.input === 'string';
        const part: AssistantPart = custom
          ? { t: 'tool_call', id, name: it.name || it.kind, args: {}, custom: true, input: it.input as string }
          : { t: 'tool_call', id, name: it.name || it.kind, args: it.input && typeof it.input === 'object' && !Array.isArray(it.input) ? (it.input as Record<string, unknown>) : it.input === undefined ? { summary: it.title } : { input: it.input } };
        assistant().parts.push(part);
        results.push({ role: 'tool', callId: id, name: it.name || it.kind, custom: custom || undefined, isError: it.status === 'failed' || it.status === 'declined' || it.status === 'cancelled' || undefined, output: toolResultText(it, cap) });
        break;
      }
      case 'compaction': {
        const summary = compactionSummary(it);
        if (!summary) break;
        // Everything before a compaction is represented by its summary.
        cur = null;
        results = [];
        out.length = 0;
        out.push({ role: 'user', parts: [{ t: 'text', text: `Summary of the conversation so far:\n\n${summary}` }] });
        break;
      }
      case 'turn_end':
        flush();
        break;
      default:
        break; // reasoning, todo, notice: not part of the model-visible history
    }
  }
  flush();

  // Histories must open with a user message and never contain two user messages' worth of
  // nothing in between an assistant's tool calls and their results (guaranteed by `flush`).
  while (out.length && out[0].role !== 'user') out.shift();
  return out;
}

interface Block {
  text: string;
}

function clipText(s: string, max: number): string {
  const t = s.trim();
  return t.length > max ? truncateMiddle(t, max).text : t;
}

/**
 * Earlier turns rendered as plain text for an engine that keeps its own context and has not
 * seen them. Recent turns are kept whole; when the budget runs out the oldest are dropped.
 */
export function handoffText(items: Item[], opts: { maxChars?: number } = {}): string | undefined {
  const budget = opts.maxChars ?? 60_000;
  const blocks: Block[] = [];
  for (const it of items) {
    switch (it.type) {
      case 'user': {
        const files = (it.attachments ?? []).map((a) => a.path ?? a.name).filter(Boolean);
        blocks.push({ text: `[User]\n${clipText(it.text, 6000)}${files.length ? `\n(attachments: ${files.join(', ')})` : ''}` });
        break;
      }
      case 'assistant':
        if (it.text.trim()) blocks.push({ text: `[Assistant]\n${clipText(it.text, it.phase === 'commentary' ? 1200 : 6000)}` });
        break;
      case 'tool': {
        const head = `[Tool: ${it.name || it.kind}] ${clipText(it.title ?? '', 300)}`.trimEnd();
        const diff = it.diffs?.length ? it.diffs.map((d) => `${d.kind} ${d.path} (+${d.added} -${d.removed})`).join('; ') : '';
        const note = toolStatusNote(it) ?? (it.status === 'failed' ? `Failed${it.error ? `: ${clipText(it.error, 200)}` : ''}` : '');
        const outText = it.output ? clipText(it.output, 500) : '';
        blocks.push({ text: [head, diff && `changed: ${diff}`, note, outText && `output:\n${outText}`].filter(Boolean).join('\n') });
        break;
      }
      case 'compaction': {
        const summary = compactionSummary(it);
        if (summary) {
          blocks.length = 0;
          blocks.push({ text: `[Summary of the earlier conversation]\n${clipText(summary, 12_000)}` });
        }
        break;
      }
      default:
        break;
    }
  }
  if (!blocks.some((b) => b.text.startsWith('[User]') || b.text.startsWith('[Summary'))) return undefined;

  // Keep entries from the end until the budget is used up (always at least the last one).
  let used = 0;
  let firstKept = blocks.length;
  for (let i = blocks.length - 1; i >= 0; i--) {
    used += blocks[i].text.length + 2;
    if (used > budget && firstKept < blocks.length) break;
    firstKept = i;
  }
  const kept = blocks.slice(firstKept);
  const lines = [
    '<earlier_conversation>',
    'What follows is the earlier part of this same conversation. It took place in another agent session (possibly with a different model), so it is not in your own context: it is given here as a record. Treat it as background, do not answer it again and do not redo work it shows as done. Tool calls are abbreviated.',
  ];
  if (firstKept > 0) lines.push(`[${firstKept} older entries were left out for length.]`);
  lines.push('', kept.map((b) => b.text).join('\n\n'), '</earlier_conversation>');
  return lines.join('\n');
}

/** Put the catch-up preamble in front of what the user just typed. */
export function withHandoff(preamble: string | undefined, text: string): string {
  return preamble ? `${preamble}\n\n${text}` : text;
}
