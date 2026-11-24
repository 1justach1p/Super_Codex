import type { ID, Item, ReasoningItem, ToolItem } from '../../shared/types.ts';

// How a turn is laid out: what the agent says, the steps in between, and the thin rules that
// separate them. Kept free of React so it can be tested on its own.

export type Activity = ToolItem | ReasoningItem;
export type Segment = { kind: 'item'; item: Item } | { kind: 'group'; id: ID; items: Activity[]; done: boolean } | { kind: 'rule'; id: ID };

/**
 * Split a turn into steps: runs of tool calls and thinking between two things the agent said.
 * A step is over once the agent speaks again or the turn has ended.
 *
 * A rule is drawn above everything the agent says after the turn's first words or first step —
 * after a step, and also between two messages with nothing in between (the reference pictures
 * show both).
 */
export function segment(seq: Item[], ended: boolean): Segment[] {
  const out: Segment[] = [];
  let run: Activity[] = [];
  const flush = () => {
    if (!run.length) return;
    out.push({ kind: 'group', id: run[0].id, items: run, done: false });
    run = [];
  };
  for (const it of seq) {
    if (it.type === 'tool' || it.type === 'reasoning') {
      run.push(it);
      continue;
    }
    flush();
    const prev = out[out.length - 1];
    const follows = prev?.kind === 'group' || (prev?.kind === 'item' && prev.item.type === 'assistant');
    if (it.type === 'assistant' && follows) out.push({ kind: 'rule', id: `r_${it.id}` });
    out.push({ kind: 'item', item: it });
  }
  flush();
  let spokeLater = ended;
  for (let i = out.length - 1; i >= 0; i--) {
    const s = out[i];
    if (s.kind === 'group') s.done = spokeLater;
    else if (s.kind === 'item' && s.item.type === 'assistant' && !s.item.streaming) spokeLater = true;
  }
  return out;
}
