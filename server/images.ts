// Pictures sent to Claude. Claude 4.7 and later read an image at most CLAUDE_MAX_EDGE pixels on its
// long edge (earlier models 1,568) and scale anything bigger down themselves, so a bigger picture
// only costs bytes. It can also cost the whole conversation: once a request carries more than
// MANY_IMAGES pictures (and every request re-sends all of them), the API rejects any of them that
// is wider or taller than MANY_IMAGES_MAX_SIDE, so one 4K screenshot made every later request
// of its thread fail. Shrinking happens when a request is built, not when the picture is stored,
// so a thread that was stuck on a big picture goes on with the next message.
//
// The resizing is done by sharp, an optional dependency; without it pictures go as they are.

import type SharpFn from 'sharp';

export const CLAUDE_MAX_EDGE = 2576;
export const MANY_IMAGES = 20;
export const MANY_IMAGES_MAX_SIDE = 3000;

export type Picture = { data: Buffer; mediaType: string; width?: number; height?: number };

type Sharp = typeof SharpFn;
let sharpLoad: Promise<Sharp | null> | undefined;

function loadSharp(): Promise<Sharp | null> {
  return (sharpLoad ??= import('sharp').then(
    (m) => m.default,
    () => null,
  ));
}

/** For the tests: behave as if sharp were not installed (`false`), or load it again (`true`). */
export function useSharp(on: boolean): void {
  sharpLoad = on ? undefined : Promise.resolve(null);
}

/** Width and height from the header of a PNG, JPEG, GIF or WebP file; undefined for anything else. */
export function imageSize(buf: Buffer): { width: number; height: number } | undefined {
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString('latin1', 12, 16) === 'IHDR') {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length >= 10 && /^GIF8[79]a$/.test(buf.toString('latin1', 0, 6))) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  if (buf.length >= 30 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = buf.toString('latin1', 12, 16);
    if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') return { width: buf.readUIntLE(24, 3) + 1, height: buf.readUIntLE(27, 3) + 1 };
    return undefined;
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 <= buf.length) {
      if (buf[i] !== 0xff) return undefined;
      const marker = buf[i + 1];
      // Fill bytes, and markers that stand alone without a length.
      if (marker === 0xff) {
        i++;
        continue;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
        i += 2;
        continue;
      }
      // Start of frame (any kind but DHT, JPG and DAC, which share the range).
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  return undefined;
}

/** The types the Anthropic API takes, and what each is written back as once it is resized. */
const OUTPUT: Record<string, 'png' | 'jpeg' | 'webp'> = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp', 'image/gif': 'png' };

/**
 * The picture with its long edge brought down to `maxEdge`, in the same format (a GIF becomes a
 * PNG of its first frame). Returned as it is when it is small enough, when it is of a type the
 * API does not take, when sharp is not installed, or when it cannot be decoded.
 */
export async function shrinkImage(data: Buffer, mediaType: string, maxEdge: number): Promise<Picture> {
  const size = imageSize(data);
  const asIs: Picture = { data, mediaType, ...size };
  const format = OUTPUT[mediaType];
  if (!format || (size && Math.max(size.width, size.height) <= maxEdge)) return asIs;
  const sharp = await loadSharp();
  if (!sharp) return asIs;
  try {
    // Turned upright first: the copy keeps no EXIF orientation, so it must not need one.
    let img = sharp(data, { failOn: 'none' }).autoOrient().resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true });
    img = format === 'png' ? img.png() : format === 'jpeg' ? img.jpeg({ quality: 90 }) : img.webp({ quality: 90 });
    const { data: out, info } = await img.toBuffer({ resolveWithObject: true });
    return { data: out, mediaType: `image/${format}`, width: info.width, height: info.height };
  } catch {
    return asIs;
  }
}

/** What Claude is told in place of a picture the API would refuse in a request with this many. */
export function oversizedImageText(file: string, width: number, height: number): string {
  return `[image left out: ${file} is ${width}×${height} px, and in a request with more than ${MANY_IMAGES} images the API takes none wider or taller than ${MANY_IMAGES_MAX_SIDE} px]`;
}
