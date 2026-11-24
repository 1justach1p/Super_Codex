// Incremental construction of the neutral form, shared by every source parser.

import type { TodoEntry, UsageInfo } from '../../shared/types.ts';
import { truncateMiddle } from '../util.ts';
import type { NEvent, NTool, NTurn, NUser } from './types.ts';

/** Tool output kept per call while parsing (display and history are capped further on conversion). */
export const PARSE_OUTPUT_CAP = 40_000;

export function capOutput(s: string | undefined): string | undefined {
  if (s === undefined) return undefined;
  return s.length > PARSE_OUTPUT_CAP ? truncateMiddle(s, PARSE_OUTPUT_CAP).text : s;
}

export function addUsage(a: UsageInfo | undefined, b: Partial<UsageInfo>): UsageInfo {
  const out: UsageInfo = a ? { ...a } : { inputTokens: 0, outputTokens: 0 };
  out.inputTokens += b.inputTokens ?? 0;
  out.outputTokens += b.outputTokens ?? 0;
  if (b.cachedTokens) out.cachedTokens = (out.cachedTokens ?? 0) + b.cachedTokens;
  if (b.cacheWriteTokens) out.cacheWriteTokens = (out.cacheWriteTokens ?? 0) + b.cacheWriteTokens;
  if (b.reasoningTokens) out.reasoningTokens = (out.reasoningTokens ?? 0) + b.reasoningTokens;
  if (b.costUsd) out.costUsd = (out.costUsd ?? 0) + b.costUsd;
  return out;
}

export class ConvBuilder {
  readonly turns: NTurn[] = [];
  cur?: NTurn;
  /** Calls still waiting for their result, by call id. */
  readonly open = new Map<string, NTool>();
  /** Every call seen, by call id (late results and enrichment). */
  readonly calls = new Map<string, NTool>();
  model?: string;
  lastTs?: number;

  private touch(ts?: number): void {
    if (typeof ts === 'number' && Number.isFinite(ts)) {
      this.lastTs = ts;
      if (this.cur) {
        this.cur.startTs ??= ts;
        if (!this.cur.endTs || ts > this.cur.endTs) this.cur.endTs = ts;
      }
    }
  }

  /** The turn events go to; a turn without a user message is opened when needed. */
  turn(ts?: number): NTurn {
    if (!this.cur) {
      this.cur = { events: [], startTs: ts, model: this.model };
      this.turns.push(this.cur);
    }
    return this.cur;
  }

  /**
   * A user message. It starts a new turn unless `steer` is set and a turn is running, or `key`
   * names the running turn that already has its user message.
   */
  user(u: NUser, opts: { key?: string; steer?: boolean } = {}): void {
    if (!u.text.trim() && !u.images?.length) return;
    const cur = this.cur;
    if (cur && cur.user && ((opts.key !== undefined && cur.key === opts.key) || opts.steer)) {
      cur.events.push({ t: 'user', user: u });
      this.touch(u.ts);
      return;
    }
    if (cur && !cur.user && !cur.events.length && (opts.key === undefined || cur.key === undefined || cur.key === opts.key)) {
      cur.user = u;
      cur.key ??= opts.key;
      cur.startTs = u.ts ?? cur.startTs;
      this.touch(u.ts);
      return;
    }
    this.closeTurn();
    this.cur = { user: u, events: [], key: opts.key, startTs: u.ts, model: this.model };
    this.turns.push(this.cur);
    this.touch(u.ts);
  }

  push(ev: NEvent, ts?: number): void {
    this.turn(ts).events.push(ev);
    this.touch(ts);
  }

  assistant(text: string, ts?: number): void {
    if (!text.trim()) return;
    this.push({ t: 'assistant', ts, text }, ts);
  }

  reasoning(text: string, ts?: number, durationMs?: number): void {
    if (!text.trim()) return;
    this.push({ t: 'reasoning', ts, text, durationMs }, ts);
  }

  notice(level: 'info' | 'warn' | 'error', text: string, ts?: number, code?: string): void {
    if (!text.trim()) return;
    this.push({ t: 'notice', ts, level, text, code }, ts);
  }

  todo(todos: TodoEntry[], ts?: number, explanation?: string): void {
    if (!todos.length) return;
    this.push({ t: 'todo', ts, todos, explanation }, ts);
  }

  /** A compaction marker; a following summary for the same compaction is merged in. */
  compaction(summary: string | undefined, ts?: number, auto = true): void {
    const last = this.cur?.events[this.cur.events.length - 1];
    if (last?.t === 'compaction') {
      if (summary && !last.summary) last.summary = summary;
      return;
    }
    this.push({ t: 'compaction', ts, summary, auto }, ts);
  }

  /** Register a tool call; its result arrives through `result`. */
  call(tool: NTool): NTool {
    let id = tool.callId || `call_${this.calls.size + 1}`;
    while (this.calls.has(id)) id = `${id}_`;
    tool.callId = id;
    this.calls.set(id, tool);
    if (!tool.visibleOnly) this.open.set(id, tool);
    this.push({ t: 'tool', tool }, tool.ts);
    return tool;
  }

  /** A row that is only shown (no model-visible call). */
  row(tool: Omit<NTool, 'callId'> & { callId?: string }): NTool {
    return this.call({ ...tool, callId: tool.callId ?? `row_${this.calls.size + 1}`, visibleOnly: true });
  }

  /**
   * The call a result with this id belongs to. A log may reuse an id (repeated ids are registered
   * as `id_`, `id__`…): the oldest call of that id still waiting wins, else the latest one.
   */
  resolveId(callId: string): string | undefined {
    let last: string | undefined;
    for (let id = callId; this.calls.has(id); id = `${id}_`) {
      if (this.open.has(id)) return id;
      last = id;
    }
    return last;
  }

  /** The result of a call; unknown ids are ignored. */
  result(callId: string, r: Partial<NTool>, ts?: number): NTool | undefined {
    const id = this.resolveId(callId);
    const tool = id === undefined ? undefined : this.calls.get(id);
    if (!tool || id === undefined) return undefined;
    this.open.delete(id);
    Object.assign(tool, r);
    tool.unresolved = false;
    if (r.output !== undefined) tool.output = capOutput(r.output);
    if (r.display !== undefined) tool.display = capOutput(r.display);
    if (ts !== undefined && tool.ts !== undefined && tool.durationMs === undefined && ts >= tool.ts) tool.durationMs = ts - tool.ts;
    this.touch(ts);
    return tool;
  }

  addUsage(u: Partial<UsageInfo>): void {
    const t = this.turn();
    t.usage = addUsage(t.usage, u);
  }

  noteModel(model: string | undefined): void {
    if (!model) return;
    this.model = model;
    if (this.cur) this.cur.model = model;
  }

  /** End the running turn with what the log says about it. */
  endTurn(info: { status?: NTurn['status']; error?: string; durationMs?: number; ts?: number; key?: string } = {}): void {
    const cur = this.cur;
    if (!cur) return;
    if (info.key !== undefined && cur.key !== undefined && cur.key !== info.key) return;
    this.touch(info.ts);
    if (info.status) cur.status = info.status;
    if (info.error) cur.error = info.error;
    if (info.durationMs !== undefined) cur.durationMs = info.durationMs;
    this.closeTurn(info.status === 'interrupted' ? 'cancelled' : undefined);
  }

  /** Mark the running turn's state without closing it. */
  mark(status: NTurn['status'], error?: string): void {
    const t = this.turn();
    t.status = status;
    if (error) t.error = error;
  }

  private closeTurn(openStatus?: 'cancelled'): void {
    const cur = this.cur;
    if (!cur) return;
    for (const ev of cur.events) {
      if (ev.t !== 'tool') continue;
      const tool = ev.tool;
      if (this.open.has(tool.callId)) {
        this.open.delete(tool.callId);
        tool.unresolved = true;
        tool.status ??= openStatus ?? 'cancelled';
      }
    }
    this.cur = undefined;
  }

  finish(): NTurn[] {
    const cur = this.cur;
    if (cur) {
      const pending = cur.events.some((e) => e.t === 'tool' && this.open.has(e.tool.callId));
      if (pending && !cur.status) cur.status = 'interrupted';
      this.closeTurn();
    }
    return this.turns.filter((t) => t.user || t.events.length);
  }
}
