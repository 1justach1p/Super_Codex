import assert from 'node:assert/strict';
import { test } from 'node:test';
import { originFor, standsOnBaseline } from '../web/src/ink.ts';
import type { Ink } from '../web/src/ink.ts';

// The letter in a workspace's coloured square (and in a provider's) has to sit in the middle
// of it — whatever the script. The figures below are what this machine's fonts give at 8 px
// (Segoe UI for Latin, a Chinese font behind it), in ems: with the old way of centring the
// line, every one of these sat a quarter to half a pixel low and to the right.

const em = (px: number) => px / 8;
const star: Ink = { left: em(0.44), right: em(7.69), top: em(-6.37), bottom: em(0.69) }; // 星
const one: Ink = { left: em(0.25), right: em(7.69), top: em(-3.38), bottom: em(-2.5) }; // 一
const Q: Ink = { left: em(0.25), right: em(6.38), top: em(-5.75), bottom: em(0.75) };
const E_ACUTE: Ink = { left: em(0.56), right: em(4.06), top: em(-7.44), bottom: 0 }; // É
const CAP = em(5.63); // the height of an H

const middle = (ink: Ink, cap: number | null, fontSize: number, size: number) => {
  const o = originFor(ink, cap, fontSize, size);
  return {
    x: o.x + ((ink.left + ink.right) / 2) * fontSize,
    inkY: o.y + ((ink.top + ink.bottom) / 2) * fontSize,
    capY: cap === null ? NaN : o.y - (cap / 2) * fontSize,
  };
};

test('a Chinese character: its ink is in the middle of the square, both ways', () => {
  for (const [size, fontSize] of [[13, 7.5], [15, 8.5], [32, 15]]) {
    const m = middle(star, null, fontSize, size);
    assert.ok(Math.abs(m.x - size / 2) < 1e-9 && Math.abs(m.inkY - size / 2) < 1e-9, `${size}px`);
  }
  // A character that is a single stroke stays where the others have their middle, not at the top or bottom.
  const m = middle(one, null, 7.5, 13);
  assert.ok(Math.abs(m.inkY - 6.5) < 1e-9);
});

test('a Latin letter: centred sideways by its ink, upwards by the height of the capitals', () => {
  const q = middle(Q, CAP, 7.5, 13);
  assert.ok(Math.abs(q.x - 6.5) < 1e-9);
  assert.ok(Math.abs(q.capY - 6.5) < 1e-9, 'the bowl of the Q is in the middle');
  assert.ok(q.inkY > 6.5, 'its tail hangs below, as it does in a line of text');
  const e = middle(E_ACUTE, CAP, 7.5, 13);
  assert.ok(Math.abs(e.capY - 6.5) < 1e-9 && e.inkY < 6.5, 'an accent rises above; the letter does not sink');
  // Two letters with different shapes stand on the same line.
  assert.equal(originFor(Q, CAP, 7.5, 13).y, originFor(E_ACUTE, CAP, 7.5, 13).y);
});

test('which letters stand on a baseline', () => {
  for (const s of ['W', 'É', 'Å', 'Q', '9', '_', 'Мир'.slice(0, 1), 'Ω', 'OR']) assert.equal(standsOnBaseline(s), true, s);
  for (const s of ['星', '一', 'あ', '한', '🚀', '战A']) assert.equal(standsOnBaseline(s), false, s);
});
