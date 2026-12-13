#!/usr/bin/env node
// Generates the web icons from web/public/icon.svg and the desktop mark from UI.cs, with no
// dependencies: shapes are evaluated as signed distance fields and anti-aliased analytically.
//
//   web/public/icon-192.png, icon-512.png   PWA icons (rounded square on transparent)
//   web/public/icon-180.png                 apple-touch-icon (full-bleed, iOS adds its own mask)
//   web/public/icon-maskable.png            maskable PWA icon (glyph inside the safe zone)
//   desktop/icon.png                        256 px, app icon
//   desktop/icon.ico                        16–256 px, for the window and the desktop shortcut

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Geometry in the SVG's 512-unit space.
const BG = [0x1b, 0x1b, 0x1b];
const WHITE = [0xf2, 0xf2, 0xf2];
const BLUE = [0x5a, 0xa2, 0xf5];
const STROKES = [
  { color: WHITE, pts: [[176, 196], [104, 256], [176, 316]] },
  { color: WHITE, pts: [[336, 196], [408, 256], [336, 316]] },
  { color: BLUE, pts: [[286, 132], [226, 380]] },
];

// Two folded chevrons. Use the same 40-unit view box and warm colors as U.Mark.
const FOLD = [[4, 15], [14, 4], [15.8, 2.5], [18, 2], [34, 2], [35.8, 2.65], [35, 4.7], [29.5, 11], [27.7, 12.6], [25.7, 13], [17.5, 13], [24, 20], [12, 20], [10, 19.5], [8.5, 18.5]];
function insideFold(x, y) {
  let inside = false;
  for (let i = 0, j = FOLD.length - 1; i < FOLD.length; j = i++) {
    const [ax, ay] = FOLD[i], [bx, by] = FOLD[j];
    if ((ay > y) !== (by > y) && x < ax + (y - ay) * (bx - ax) / (by - ay)) inside = !inside;
  }
  return inside;
}

function distToSegment(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function roundedBoxSdf(px, py, half, radius) {
  const qx = Math.abs(px - 256) - (half - radius);
  const qy = Math.abs(py - 256) - (half - radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

/**
 * @param {number} size   output edge in pixels
 * @param {object} o
 * @param {number} o.radius      corner radius in 512-space (0 = square, full bleed)
 * @param {number} o.glyphScale  scale of the glyph around the centre
 * @param {number} o.stroke      stroke width in 512-space
 * @returns {Buffer} RGBA pixels
 */
function render(size, { radius = 112, glyphScale = 1, stroke = 34, desktop = false } = {}) {
  const out = Buffer.alloc(size * size * 4);
  const unit = 512 / size; // 512-space units per output pixel
  const cover = (sdf) => Math.max(0, Math.min(1, 0.5 - sdf / unit));
  // 3x3 supersampling on top of the analytic edge keeps thin strokes even at 16 px.
  const taps = [-1 / 3, 0, 1 / 3];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (const oy of taps) {
        for (const ox of taps) {
          const px = (x + 0.5 + ox) * unit;
          const py = (y + 0.5 + oy) * unit;
          const bgA = radius > 0 ? cover(roundedBoxSdf(px, py, 256, radius)) : 1;
          let cr = BG[0];
          let cg = BG[1];
          let cb = BG[2];
          // Glyph coordinates: undo the scale around the centre.
          const gx = 256 + (px - 256) / glyphScale;
          const gy = 256 + (py - 256) / glyphScale;
          if (desktop) {
            const k = size <= 24 ? 10.8 : 9.75;
            const dx = 20 + (px - 256) / k, dy = 20 + (py - 256) / k;
            if (insideFold(dx, dy)) [cr, cg, cb] = [228, 152, 121];
            else if (insideFold(40 - dx, 40 - dy)) [cr, cg, cb] = [215, 123, 89];
          } else for (const s of STROKES) {
            let d = Infinity;
            for (let i = 0; i + 1 < s.pts.length; i++) d = Math.min(d, distToSegment(gx, gy, s.pts[i][0], s.pts[i][1], s.pts[i + 1][0], s.pts[i + 1][1]));
            const sa = Math.max(0, Math.min(1, 0.5 - ((d - stroke / 2) * glyphScale) / unit));
            cr = cr * (1 - sa) + s.color[0] * sa;
            cg = cg * (1 - sa) + s.color[1] * sa;
            cb = cb * (1 - sa) + s.color[2] * sa;
          }
          r += cr * bgA;
          g += cg * bgA;
          b += cb * bgA;
          a += bgA;
        }
      }
      const n = taps.length * taps.length;
      const i = (y * size + x) * 4;
      const alpha = a / n;
      // Stored colour is un-premultiplied.
      out[i] = alpha ? Math.round(r / a) : 0;
      out[i + 1] = alpha ? Math.round(g / a) : 0;
      out[i + 2] = alpha ? Math.round(b / a) : 0;
      out[i + 3] = Math.round(alpha * 255);
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // filter: none
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

/** Classic 32-bit DIB icon image (BGRA, bottom-up) followed by its 1-bit AND mask. */
function dib(size, rgba) {
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8); // colour + mask
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = ((size - 1 - y) * size + x) * 4;
      const d = (y * size + x) * 4;
      pixels[d] = rgba[s + 2];
      pixels[d + 1] = rgba[s + 1];
      pixels[d + 2] = rgba[s];
      pixels[d + 3] = rgba[s + 3];
    }
  }
  const rowBytes = Math.ceil(size / 32) * 4;
  const mask = Buffer.alloc(rowBytes * size); // all zero: the alpha channel decides
  header.writeUInt32LE(pixels.length + mask.length, 20);
  return Buffer.concat([header, pixels, mask]);
}

function ico(entries) {
  const dir = Buffer.alloc(6 + entries.length * 16);
  dir.writeUInt16LE(0, 0);
  dir.writeUInt16LE(1, 2);
  dir.writeUInt16LE(entries.length, 4);
  let offset = dir.length;
  entries.forEach((e, i) => {
    const o = 6 + i * 16;
    dir[o] = e.size >= 256 ? 0 : e.size;
    dir[o + 1] = e.size >= 256 ? 0 : e.size;
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(e.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += e.data.length;
  });
  return Buffer.concat([dir, ...entries.map((e) => e.data)]);
}

/** Small sizes get a bolder, slightly larger glyph so it stays legible in lists and the taskbar. */
function appStyle(size) {
  if (size <= 20) return { radius: 104, glyphScale: 1.26, stroke: 52 };
  if (size <= 32) return { radius: 108, glyphScale: 1.18, stroke: 44 };
  if (size <= 64) return { radius: 112, glyphScale: 1.08, stroke: 38 };
  return { radius: 112, glyphScale: 1, stroke: 34 };
}

function write(rel, data) {
  const file = path.join(ROOT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  console.log(`${rel}  ${data.length} bytes`);
}

write('web/public/icon-192.png', png(192, render(192, appStyle(192))));
write('web/public/icon-512.png', png(512, render(512, appStyle(512))));
write('web/public/icon-180.png', png(180, render(180, { radius: 0, glyphScale: 0.92, stroke: 34 })));
write('web/public/icon-maskable.png', png(512, render(512, { radius: 0, glyphScale: 0.68, stroke: 36 })));
const desktopIcon = (size) => render(size, { ...appStyle(size), desktop: true });
write('desktop/icon.png', png(256, desktopIcon(256)));
write(
  'desktop/icon.ico',
  ico([16, 24, 32, 48, 64, 128, 256].map((size) => ({ size, data: size >= 256 ? png(size, desktopIcon(size)) : dib(size, desktopIcon(size)) }))),
);
