import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { originFor, standsOnBaseline } from './ink.ts';
import type { Ink } from './ink.ts';
import { useStore } from './store.ts';

// A letter in the middle of a small square, placed by where its ink is (see ink.ts for why).

const measured = new Map<string, Ink | null>();
let pen: CanvasRenderingContext2D | null | undefined;

/** The ink of `text` in the font really used for it (fallback fonts included), or null if it cannot be measured. */
function inkOf(text: string, family: string, weight: number): Ink | null {
  const key = `${weight}\n${family}\n${text}`;
  const hit = measured.get(key);
  if (hit !== undefined) return hit;
  if (pen === undefined) pen = document.createElement('canvas').getContext('2d');
  let ink: Ink | null = null;
  if (pen) {
    // Measured large: the offsets wanted are fractions of a pixel at the size shown.
    const S = 100;
    pen.font = `${weight} ${S}px ${family}`;
    pen.textAlign = 'left';
    pen.textBaseline = 'alphabetic';
    const m = pen.measureText(text);
    if (m.actualBoundingBoxLeft + m.actualBoundingBoxRight > 0 && m.actualBoundingBoxAscent + m.actualBoundingBoxDescent > 0) {
      ink = { left: -m.actualBoundingBoxLeft / S, right: m.actualBoundingBoxRight / S, top: -m.actualBoundingBoxAscent / S, bottom: m.actualBoundingBoxDescent / S };
    }
  }
  measured.set(key, ink);
  return ink;
}

/** `text` (a letter or two) in the middle of a `size` px square, in the surrounding font and colour. */
export function CentredText({ text, size, fontSize, weight = 700, className, style }: { text: string; size: number; fontSize: number; weight?: number; className?: string; style?: CSSProperties }) {
  const ref = useRef<SVGSVGElement>(null);
  const [at, setAt] = useState<{ x: number; y: number } | null>(null);
  // The interface font can be changed in the settings: measure again when it is.
  const font = useStore((s) => s.settings?.fontFamily ?? '');
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const family = getComputedStyle(el).fontFamily;
    const ink = inkOf(text, family, weight);
    const cap = ink && standsOnBaseline(text) ? inkOf('H', family, weight) : null;
    setAt(ink ? originFor(ink, cap ? -cap.top : null, fontSize, size) : null);
  }, [text, size, fontSize, weight, font]);
  return (
    <svg ref={ref} className={className} style={style} width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden focusable="false">
      {at ? (
        <text x={at.x} y={at.y} fontSize={fontSize} fontWeight={weight} fill="currentColor">
          {text}
        </text>
      ) : (
        // Not measured (yet): the middle of the line, as close as the font's own figures get.
        <text x={size / 2} y={size / 2} fontSize={fontSize} fontWeight={weight} fill="currentColor" textAnchor="middle" dominantBaseline="central">
          {text}
        </text>
      )}
    </svg>
  );
}
