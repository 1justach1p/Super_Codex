// Shared helpers for importers: line readers (plain, zstd single- and multi-frame), timestamps,
// text clean-up and small JSON utilities.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import type { NImage } from './types.ts';

export const ZSTD_MAGIC = 0xfd2fb528;

export function isZstd(buf: Buffer): boolean {
  return buf.length >= 4 && buf.readUInt32LE(0) === ZSTD_MAGIC;
}

/** End offset of the zstd frame (or skippable frame) at `off`; -1 when truncated or invalid. */
export function zstdFrameEnd(buf: Buffer, off: number): number {
  if (off + 8 > buf.length) return -1;
  const magic = buf.readUInt32LE(off);
  if ((magic & 0xfffffff0) >>> 0 === 0x184d2a50) {
    const end = off + 8 + buf.readUInt32LE(off + 4);
    return end <= buf.length ? end : -1;
  }
  if (magic !== ZSTD_MAGIC) return -1;
  let p = off + 4;
  const fhd = buf[p++];
  const fcs = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const checksum = (fhd >> 2) & 1;
  const dict = fhd & 3;
  if (!single) p += 1;
  p += [0, 1, 2, 4][dict];
  p += fcs === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcs];
  for (;;) {
    if (p + 3 > buf.length) return -1;
    const bh = buf[p] | (buf[p + 1] << 8) | (buf[p + 2] << 16);
    p += 3;
    const last = bh & 1;
    const type = (bh >> 1) & 3;
    const size = bh >>> 3;
    if (type === 3) return -1;
    p += type === 1 ? 1 : size;
    if (p > buf.length) return -1;
    if (last) break;
  }
  if (checksum) p += 4;
  return p <= buf.length ? p : -1;
}

/** Complete data frames of a zstd buffer (a partially written last frame is left out). */
export function zstdFrames(buf: Buffer): Buffer[] {
  const out: Buffer[] = [];
  let off = 0;
  while (off < buf.length) {
    const end = zstdFrameEnd(buf, off);
    if (end < 0) break;
    if (buf.readUInt32LE(off) === ZSTD_MAGIC) out.push(buf.subarray(off, end));
    off = end;
  }
  return out;
}

/** Content size recorded in a zstd frame header; undefined when the frame does not record it. */
export function zstdContentSize(frame: Buffer): number | undefined {
  if (frame.length < 6 || frame.readUInt32LE(0) !== ZSTD_MAGIC) return undefined;
  const fhd = frame[4];
  const fcs = fhd >> 6;
  const single = (fhd >> 5) & 1;
  const at = 5 + (single ? 0 : 1) + [0, 1, 2, 4][fhd & 3];
  const size = fcs === 0 ? (single ? 1 : 0) : [0, 2, 4, 8][fcs];
  if (!size || at + size > frame.length) return undefined;
  if (fcs === 3) return Number(frame.readBigUInt64LE(at));
  if (fcs === 2) return frame.readUInt32LE(at);
  if (fcs === 1) return frame.readUInt16LE(at) + 256;
  return frame[at];
}

/** Largest decompressed upload: below V8's maximum string length, so the text can still be decoded. */
export const MAX_DECOMPRESSED = 400 * 1024 * 1024;

/** Decompressed data would be larger than allowed (a zstd bomb, or simply too big). */
export class DecompressedTooLargeError extends Error {}

/** Decompress every complete frame (Node's zstd functions stop after the first one), never producing more than `maxBytes`. */
export function zstdDecompressAll(buf: Buffer, maxBytes = MAX_DECOMPRESSED): Buffer {
  const parts: Buffer[] = [];
  let total = 0;
  for (const frame of zstdFrames(buf)) {
    let d: Buffer;
    try {
      // The limit applies while decompressing, so a tiny frame cannot expand into gigabytes first.
      d = zlib.zstdDecompressSync(frame, { maxOutputLength: Math.max(1, maxBytes - total) });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new DecompressedTooLargeError(`The decompressed file is larger than ${Math.round(maxBytes / (1024 * 1024))} MB.`);
      throw e;
    }
    total += d.length;
    if (total > maxBytes) throw new DecompressedTooLargeError('The decompressed file is too large.');
    parts.push(d);
  }
  return Buffer.concat(parts);
}

/** Output allowed for one synchronously decompressed frame; larger frames are streamed instead. */
const SYNC_FRAME_OUTPUT = 64 * 1024 * 1024;

async function* zstdChunks(buf: Buffer): AsyncGenerator<Buffer> {
  for (const frame of zstdFrames(buf)) {
    // Small frames (logs appended one record at a time) decompress faster synchronously.
    if (frame.length < 1 << 20) {
      let d: Buffer | undefined;
      try {
        d = zlib.zstdDecompressSync(frame, { maxOutputLength: SYNC_FRAME_OUTPUT });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') return;
      }
      if (d) {
        yield d;
        continue;
      }
      // Expands to more than the synchronous limit: stream it so memory stays bounded.
    }
    const ds = zlib.createZstdDecompress();
    ds.end(frame);
    try {
      for await (const c of ds) yield c as Buffer;
    } catch {
      return;
    } finally {
      ds.destroy();
    }
  }
}

async function* bufferChunks(buf: Buffer): AsyncGenerator<Buffer> {
  yield buf;
}

/** Split a byte stream into UTF-8 lines without building one huge string. */
export async function* splitLines(chunks: AsyncIterable<Buffer>, maxBytes = Infinity): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let total = 0;
  let first = true;
  const decode = (b: Buffer): string => {
    let s = b.toString('utf8');
    if (s.endsWith('\r')) s = s.slice(0, -1);
    if (first) {
      first = false;
      if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
    }
    return s;
  };
  for await (const chunk of chunks) {
    total += chunk.length;
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(10, start);
      if (nl < 0) {
        if (start < chunk.length) parts.push(chunk.subarray(start));
        break;
      }
      const piece = chunk.subarray(start, nl);
      const line = parts.length ? Buffer.concat([...parts, piece]) : piece;
      parts = [];
      yield decode(line);
      start = nl + 1;
    }
    if (total > maxBytes) return;
  }
  if (parts.length) yield decode(Buffer.concat(parts));
}

export function isCompressedName(file: string): boolean {
  return /\.(zst|zstd)$/i.test(file);
}

/** Lines of a log file: plain text or zstd-compressed (one or several frames). */
export async function* readLines(file: string, opts: { maxBytes?: number } = {}): AsyncGenerator<string> {
  if (isCompressedName(file)) {
    const buf = await fsp.readFile(file);
    yield* splitLines(zstdChunks(buf), opts.maxBytes);
    return;
  }
  const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  try {
    yield* splitLines(stream as AsyncIterable<Buffer>, opts.maxBytes);
  } finally {
    stream.destroy();
  }
}

/** Lines of an in-memory file (uploads); zstd is detected from the content. */
export async function* bufferLines(buf: Buffer): AsyncGenerator<string> {
  yield* splitLines(isZstd(buf) ? zstdChunks(buf) : bufferChunks(buf));
}

/** The first lines of a file, stopping after `maxLines` lines or `maxBytes` bytes. */
export async function headLines(file: string, maxLines: number, maxBytes = 4 * 1024 * 1024): Promise<string[]> {
  const out: string[] = [];
  let bytes = 0;
  for await (const line of readLines(file, { maxBytes })) {
    out.push(line);
    bytes += line.length;
    if (out.length >= maxLines || bytes > maxBytes) break;
  }
  return out;
}

/** The last `bytes` of a plain file, split into complete lines. */
export async function tailLines(file: string, bytes = 64 * 1024): Promise<string[]> {
  const fh = await fsp.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();
    return lines.map((l) => l.replace(/\r$/, '')).filter((l) => l.trim());
  } finally {
    await fh.close();
  }
}

/** Cheap `"type":"…"` sniff on the start of a JSONL record, to skip bulky records unparsed. */
export function sniffType(line: string): string | undefined {
  const m = line.slice(0, 240).match(/"type"\s*:\s*"([^"]{1,60})"/);
  return m?.[1];
}

export function parseJson<T = any>(s: string): T | undefined {
  if (!s) return undefined;
  try {
    return JSON.parse(s) as T;
  } catch {
    return undefined;
  }
}

/** ISO strings, epoch seconds or epoch milliseconds → ms. */
export function toMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return v < 1e12 ? Math.round(v * 1000) : Math.round(v);
  if (typeof v === 'string' && v.trim()) {
    if (/^\d+(\.\d+)?$/.test(v.trim())) return toMs(Number(v));
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  if (v instanceof Date) return v.getTime();
  return undefined;
}

export function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v : undefined;
}

export function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

export function obj(v: unknown): Record<string, any> | undefined {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : undefined;
}

/** Parse tool arguments that may be an object or a JSON string. */
export function parseArgs(v: unknown): Record<string, unknown> {
  if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === 'string') {
    const o = parseJson(v);
    if (o && typeof o === 'object' && !Array.isArray(o)) return o as Record<string, unknown>;
    return v.trim() ? { input: v } : {};
  }
  return {};
}

/** Stable, opaque id for a conversation of a source (never derived back into a path). */
export function opaqueId(source: string, ref: string): string {
  return createHash('sha256').update(`${source}\0${ref}`).digest('base64url').slice(0, 24);
}

export function hashText(s: string | Buffer): string {
  return createHash('sha256').update(s).digest('base64url').slice(0, 24);
}

const REMINDER = /<system-reminder>[\s\S]*?(<\/system-reminder>|$)/g;

/** Drop harness plumbing embedded in user-visible text. */
export function stripReminders(text: string): string {
  return text.replace(REMINDER, '').trim();
}

/**
 * Text wholly wrapped in one XML-style tag with a compound name (`<environment_context>…</environment_context>`,
 * `<system-reminder>…`): injected context. One-word tags (`<task>…</task>`) are what users type themselves.
 */
export function isWrappedInTag(text: string): boolean {
  const t = text.trim();
  const m = t.match(/^<([A-Za-z][\w-]*)(\s[^>]*)?>/);
  return !!m && /[_-]/.test(m[1]) && t.endsWith(`</${m[1]}>`);
}

/** Title-sized first line. */
export function titleLine(text: string | undefined, max = 80): string {
  if (!text) return '';
  const line = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l.length > 0) ?? '';
  const t = line.replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

export function clipText(text: string | undefined, max: number): string | undefined {
  if (text === undefined) return undefined;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** `data:image/png;base64,…` → image; other URLs are ignored. */
export function imageFromDataUrl(url: unknown, name?: string): NImage | undefined {
  if (typeof url !== 'string') return undefined;
  const m = url.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (!m || !m[2]) return undefined;
  return { mediaType: m[1] || 'image/png', data: m[3], name };
}

/** Recursively list files under `root` accepted by `accept` (name, depth). */
export async function walkFiles(root: string, accept: (name: string, depth: number) => boolean, opts: { maxDepth?: number; skipDir?: (name: string, depth: number) => boolean } = {}): Promise<{ path: string; size: number; mtimeMs: number }[]> {
  const out: { path: string; size: number; mtimeMs: number }[] = [];
  const maxDepth = opts.maxDepth ?? 8;
  const walk = async (dir: string, depth: number): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const files: string[] = [];
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !opts.skipDir?.(e.name, depth)) await walk(p, depth + 1);
      } else if (e.isFile() && accept(e.name, depth)) files.push(p);
    }
    const stats = await Promise.all(files.map((f) => fsp.stat(f).catch(() => null)));
    stats.forEach((st, i) => {
      if (st?.isFile()) out.push({ path: files[i], size: st.size, mtimeMs: st.mtimeMs });
    });
  };
  await walk(root, 0);
  return out;
}

export async function statOrNull(p: string): Promise<fs.Stats | null> {
  return fsp.stat(p).catch(() => null);
}

export function existsSync(p: string): boolean {
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

export const homePath = (env: { home: string }, ...parts: string[]): string => path.join(env.home, ...parts);

/** An env var that names a folder, else undefined. Names are case-insensitive on Windows (as for the tools themselves). */
export function envDir(env: Record<string, string | undefined>, name: string, windows = process.platform === 'win32'): string | undefined {
  let v = env[name];
  if (v === undefined && windows) {
    const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
    if (key) v = env[key];
  }
  return v && v.trim() ? v.trim() : undefined;
}

/** Join text pieces of a content value (string, `[{text}]`, `[{type:'text', text}]`). */
export function contentText(c: unknown, sep = '\n'): string {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .map((p) => (typeof p === 'string' ? p : p && typeof p === 'object' && typeof (p as any).text === 'string' && (p as any).type !== 'thinking' ? (p as any).text : ''))
      .filter(Boolean)
      .join(sep);
  }
  if (c && typeof c === 'object' && typeof (c as any).text === 'string') return (c as any).text;
  return '';
}

export const yieldToLoop = (): Promise<void> => new Promise((r) => setImmediate(r));
