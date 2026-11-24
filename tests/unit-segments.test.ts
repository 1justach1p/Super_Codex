import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Item } from '../shared/types.ts';
import { segment } from '../web/src/segments.ts';

// How a turn is laid out in the transcript: steps (tool calls and thinking) between the things
// the agent says, and the thin rules the reference pictures draw between them.

let n = 0;
const base = () => ({ id: `it_${++n}`, threadId: 'th', turnId: 'tu', ts: n });
const say = (text: string, streaming = false): Item => ({ ...base(), type: 'assistant', text, ...(streaming ? { streaming: true } : {}) });
const tool = (title: string): Item => ({ ...base(), type: 'tool', kind: 'shell', name: 'Bash', title, status: 'completed' });
const think = (text: string): Item => ({ ...base(), type: 'reasoning', text });
const notice = (text: string): Item => ({ ...base(), type: 'notice', level: 'info', text });

const shape = (seq: Item[], ended: boolean) =>
  segment(seq, ended).map((s) => (s.kind === 'item' ? s.item.type : s.kind === 'group' ? `group(${s.items.length})${s.done ? '' : '…'}` : 'rule'));

test('a plain answer: no step, no rule', () => {
  assert.deepEqual(shape([say('hello')], true), ['assistant']);
  assert.deepEqual(shape([], true), []);
});

test('steps are grouped between two things the agent said; a rule is drawn after each step', () => {
  const seq = [say('I will look.'), tool('ls'), think('hm'), tool('cat a'), say('Found it.'), tool('edit'), say('Done.')];
  assert.deepEqual(shape(seq, true), ['assistant', 'group(3)', 'rule', 'assistant', 'group(1)', 'rule', 'assistant']);
});

test('a turn that opens with a step: the rule comes before the first words', () => {
  assert.deepEqual(shape([think('plan'), tool('ls'), say('Here.')], true), ['group(2)', 'rule', 'assistant']);
});

test('two messages with nothing in between are separated by a rule as well', () => {
  assert.deepEqual(shape([say('First part.'), say('Second part.')], true), ['assistant', 'rule', 'assistant']);
  assert.deepEqual(shape([say('a'), say('b'), say('c')], true), ['assistant', 'rule', 'assistant', 'rule', 'assistant']);
});

test('nothing but the agent’s own words gets a rule', () => {
  // A notice after a step is not something the agent said.
  assert.deepEqual(shape([tool('ls'), notice('retrying'), say('ok')], true), ['group(1)', 'notice', 'assistant']);
  assert.deepEqual(shape([say('a'), notice('n'), say('b')], true), ['assistant', 'notice', 'assistant']);
});

test('a step is over once the agent speaks again or the turn has ended', () => {
  // Still working: the last step is open.
  assert.deepEqual(shape([say('Looking.'), tool('ls')], false), ['assistant', 'group(1)…']);
  // The turn ended (stopped, failed…): nothing stays open.
  assert.deepEqual(shape([say('Looking.'), tool('ls')], true), ['assistant', 'group(1)']);
  // The agent spoke after it: closed even though the turn goes on.
  assert.deepEqual(shape([tool('ls'), say('Found.'), tool('edit')], false), ['group(1)', 'rule', 'assistant', 'group(1)…']);
  // Words that are still being written do not close the step before them.
  assert.deepEqual(shape([tool('ls'), say('Fou', true)], false), ['group(1)…', 'rule', 'assistant']);
});

test('rules and groups have stable ids, so rows are not re-created while a turn streams', () => {
  const a = say('a');
  const t1 = tool('ls');
  const b = say('b');
  const first = segment([a, t1, b], false);
  const second = segment([a, t1, b, tool('more')], false);
  const ids = (list: ReturnType<typeof segment>) => list.map((s) => (s.kind === 'item' ? s.item.id : s.id));
  assert.deepEqual(ids(second).slice(0, 4), ids(first));
  assert.equal(ids(first)[1], t1.id, 'a group is named after its first step');
  assert.equal(ids(first)[2], `r_${b.id}`, 'a rule is named after the message under it');
});
