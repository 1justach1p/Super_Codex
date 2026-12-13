import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { HttpError } from '../util.ts';
import { isZstd, MAX_DECOMPRESSED, zstdFrameEnd } from './util.ts';

export const MAX_UPLOAD = 200 * 1024 * 1024;

/** The parent owns the whole scratch directory, including any files left by an interrupted worker. */
export async function withUpload<T>(body: Buffer | AsyncIterable<Buffer>, signal: AbortSignal | undefined, use: (file: string) => Promise<T>): Promise<T> {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sc-upload-'));
  const file = path.join(dir, 'input'); // never use a client-supplied name on disk
  async function* chunks() {
    let size = 0;
    for await (const chunk of Buffer.isBuffer(body) ? [body] : body) {
      if (signal?.aborted) return;
      size += chunk.length;
      if (size > MAX_UPLOAD) throw new HttpError(413, 'Request body too large');
      yield chunk;
    }
    if (!size && !signal?.aborted) throw new HttpError(400, 'The file is empty');
  }
  try {
    await fsp.writeFile(file, chunks(), { flag: 'wx', mode: 0o600 });
    return await use(file);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Node's zstd decoder can stop at the first frame. Decode small appended records from a
 * bounded window, and stream larger frames from disk, resuming at the first unconsumed byte. */
async function* decompress(file: string, size: number, limit: number): AsyncGenerator<Buffer> {
  const handle = await fsp.open(file, 'r');
  const window = Buffer.allocUnsafe(256 * 1024);
  let offset = 0;
  let total = 0;
  function checked(chunk: Buffer) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, 'The decompressed conversation file is too large.');
    return chunk;
  }
  try {
    while (offset < size) {
      const { bytesRead } = await handle.read(window, 0, window.length, offset);
      const bytes = window.subarray(0, bytesRead);
      let start = 0;
      while (start < bytesRead) {
        const end = zstdFrameEnd(bytes, start);
        if (end < 0) break;
        if (isZstd(bytes.subarray(start))) {
          try {
            yield checked(zlib.zstdDecompressSync(bytes.subarray(start, end), { maxOutputLength: 1024 * 1024 }));
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE') throw e;
            break; // use the streaming decoder instead
          }
        }
        start = end;
      }
      offset += start;
      if (start) continue;
      const input = fs.createReadStream(file, { start: offset });
      const decoder = zlib.createZstdDecompress();
      input.on('error', (e) => decoder.destroy(e)).pipe(decoder);
      try {
        for await (const chunk of decoder) yield checked(chunk);
        if (!decoder.bytesWritten) throw new HttpError(400, 'Invalid zstd frame.');
        offset += decoder.bytesWritten;
      } finally {
        input.destroy();
        decoder.destroy();
      }
    }
  } finally {
    await handle.close();
  }
}

/** Worker only. Stage decompressed bytes once so detection and parsing can read independently. */
export async function unpackUpload(file: string, limit = MAX_DECOMPRESSED): Promise<string> {
  const input = await fsp.open(file, 'r');
  let size: number;
  try {
    const head = Buffer.alloc(4);
    await input.read(head);
    if (!isZstd(head)) return file;
    size = (await input.stat()).size;
  } finally {
    await input.close();
  }
  const out = `${file}.raw`;
  await fsp.writeFile(out, decompress(file, size, limit), { flag: 'wx', mode: 0o600 });
  return out;
}
