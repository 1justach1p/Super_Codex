import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { HttpError } from './util.ts';

// Media the agent made or points at (a song it rendered, a clip, a chart) is played in the
// conversation, as in Codex: the transcript asks for it by path and the file is streamed with
// byte ranges, so a player can seek. Only these types are served, never text or code.

export const MEDIA_TYPES: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.weba': 'audio/webm',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

export function mediaType(file: string): string | undefined {
  return MEDIA_TYPES[path.extname(file).toLowerCase()];
}

/** A path as a message writes it: `C:/x.ogg`, `C:\x.ogg`, `file:///C:/x.ogg`, `~/x.ogg` or relative to the workspace. */
export function resolveMediaPath(raw: string, workspaceRoot: string | undefined, home: string): string {
  let p = raw.trim();
  if (/^file:\/\//i.test(p)) {
    let url: URL;
    try {
      url = new URL(p);
      p = decodeURIComponent(url.pathname);
    } catch {
      throw new HttpError(400, 'Invalid URL');
    }
    // file://server/share/x: a network share.
    if (url.hostname && url.hostname !== 'localhost') throw new HttpError(400, 'Network paths are not served');
    // file:///C:/x → /C:/x
    if (/^\/[A-Za-z]:/.test(p)) p = p.slice(1);
  }
  // UNC and device paths (\\server\share, //server/share, \\?\…, \\.\…): opening one can reach
  // another machine (and hand it this user's credentials), so none is served.
  if (/^[\\/]{2}/.test(p)) throw new HttpError(400, 'Network paths are not served');
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) p = path.join(home, p.slice(1));
  if (path.isAbsolute(p)) return path.resolve(p);
  if (!workspaceRoot) throw new HttpError(400, 'A folder path is required');
  return path.resolve(workspaceRoot, p);
}

/** Stream a file, honouring a single `Range: bytes=a-b` request (what audio and video players send to seek). */
export async function sendMedia(req: IncomingMessage, res: ServerResponse, file: string, type: string): Promise<void> {
  const st = await fsp.stat(file).catch(() => null);
  if (!st?.isFile()) throw new HttpError(404, 'File not found');
  const size = st.size;
  const base = {
    'content-type': type,
    'accept-ranges': 'bytes',
    'cache-control': 'private, no-cache',
    'last-modified': st.mtime.toUTCString(),
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'none'; sandbox",
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? '').trim());
  if (m && (m[1] || m[2])) {
    let start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    let end = m[1] && m[2] ? Number(m[2]) : size - 1;
    end = Math.min(end, size - 1);
    if (!Number.isFinite(start) || start > end || start >= size) {
      res.writeHead(416, { ...base, 'content-range': `bytes */${size}` });
      res.end();
      return;
    }
    start = Math.max(0, start);
    res.writeHead(206, { ...base, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    if (req.method === 'HEAD') return void res.end();
    stream(fs.createReadStream(file, { start, end }), res);
    return;
  }
  res.writeHead(200, { ...base, 'content-length': size });
  if (req.method === 'HEAD') return void res.end();
  stream(fs.createReadStream(file), res);
}

/**
 * With `pipeline`, not `pipe`: a player that lets go of a request (it does on every seek) closes
 * the file, and a read that fails ends the response instead of leaving it hanging.
 */
function stream(from: fs.ReadStream, res: ServerResponse): void {
  pipeline(from, res, () => {});
}
