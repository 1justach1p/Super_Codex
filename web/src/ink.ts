// Where to put a letter so that it sits in the middle of a small square — a workspace's
// initial, a provider's.
//
// Centring the line the letter is set on does not centre the letter: where its ink sits inside
// that line depends on the font, and a Chinese character comes from another font than a Latin
// one. In a 13 px square, half a pixel off is plain to see. So the letter is placed by where
// its ink really is (measured by the caller, see centred.tsx).

/** Where the ink of a piece of text is, in ems from its origin (start of the baseline); y grows downwards. */
export interface Ink {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Letters that stand on a baseline and rise to a common height. These are centred on that
 * height — the way type is centred by hand — so that the tail of a Q or the accent of an É
 * does not push the letter itself off the middle. Anything else (Chinese, kana, hangul, emoji)
 * is centred on its own ink.
 */
const ON_BASELINE = /^[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\x21-\x7e]+$/u;

export function standsOnBaseline(text: string): boolean {
  return ON_BASELINE.test(text);
}

/**
 * Where to put the text's origin so that it sits in the middle of a `size` px square.
 * `capHeight` (ems) is given for letters that stand on a baseline.
 */
export function originFor(ink: Ink, capHeight: number | null, fontSize: number, size: number): { x: number; y: number } {
  const cx = (ink.left + ink.right) / 2;
  const cy = capHeight !== null ? -capHeight / 2 : (ink.top + ink.bottom) / 2;
  return { x: size / 2 - cx * fontSize, y: size / 2 - cy * fontSize };
}
