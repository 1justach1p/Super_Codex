import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import zlib from 'node:zlib';
import type { ID, PairedDevice, ServerEvent } from '../shared/types.ts';
import type { EventBus } from './store.ts';
import { HttpError, errMessage, newId } from './util.ts';

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  /** Request came from this machine. */
  local: boolean;
  device?: PairedDevice;
  ip: string;
}

export type Handler = (ctx: Ctx) => unknown | Promise<unknown>;

interface Route {
  method: string;
  parts: string[];
  handler: Handler;
  raw: boolean;
  open: boolean;
}

/** Marker a handler returns when it already wrote the response itself. */
export const HANDLED = Symbol('handled');

export class Router {
  private routes: Route[] = [];

  add(method: string, pattern: string, handler: Handler, opts: { raw?: boolean; open?: boolean } = {}): void {
    this.routes.push({ method, parts: pattern.split('/').filter(Boolean), handler, raw: !!opts.raw, open: !!opts.open });
  }
  get(p: string, h: Handler, o?: { open?: boolean }) {
    this.add('GET', p, h, o);
  }
  post(p: string, h: Handler, o?: { raw?: boolean; open?: boolean }) {
    this.add('POST', p, h, o);
  }
  put(p: string, h: Handler, o?: { raw?: boolean }) {
    this.add('PUT', p, h, o);
  }
  patch(p: string, h: Handler) {
    this.add('PATCH', p, h);
  }
  del(p: string, h: Handler) {
    this.add('DELETE', p, h);
  }

  match(method: string, pathname: string): { route: Route; params: Record<string, string> } | undefined {
    const segs = pathname.split('/').filter(Boolean);
    outer: for (const route of this.routes) {
      if (route.method !== method) continue;
      const params: Record<string, string> = {};
      for (let i = 0; i < route.parts.length; i++) {
        const p = route.parts[i];
        if (p === '*') {
          params['*'] = segs.slice(i).map(decodeURIComponent).join('/');
          return { route, params };
        }
        if (i >= segs.length) continue outer;
        if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(segs[i]);
        else if (p !== segs[i]) continue outer;
      }
      if (segs.length !== route.parts.length) continue;
      return { route, params };
    }
    return undefined;
  }
}

const MAX_JSON_BODY = 64 * 1024 * 1024;

export async function readBody(req: IncomingMessage, limit = MAX_JSON_BODY): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw new HttpError(413, 'Request body too large');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export function sendJson(req: IncomingMessage, res: ServerResponse, status: number, value: unknown): void {
  if (res.headersSent) return;
  const body = Buffer.from(JSON.stringify(value ?? null));
  const headers: Record<string, string | number> = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };
  if (body.length > 2048 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    zlib.gzip(body, { level: 5 }, (err, zipped) => {
      if (err) {
        res.writeHead(status, { ...headers, 'content-length': body.length });
        res.end(body);
        return;
      }
      res.writeHead(status, { ...headers, 'content-encoding': 'gzip', 'content-length': zipped.length, vary: 'accept-encoding' });
      res.end(zipped);
    });
    return;
  }
  res.writeHead(status, { ...headers, 'content-length': body.length });
  res.end(body);
}

export function sendError(req: IncomingMessage, res: ServerResponse, e: unknown): void {
  const status = e instanceof HttpError ? e.status : 500;
  if (status >= 500) console.error('[http]', req.method, req.url, e);
  sendJson(req, res, status, { error: errMessage(e), code: e instanceof HttpError ? e.code : undefined });
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.pdf': 'application/pdf',
};

export function mimeFor(file: string): string {
  return MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

/** Serve a file from `root`; falls back to index.html for client-side routes. */
export async function serveStatic(req: IncomingMessage, res: ServerResponse, root: string, pathname: string): Promise<boolean> {
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  let file = path.join(root, rel);
  if (!file.startsWith(path.resolve(root))) return false;
  let stat = await fsp.stat(file).catch(() => null);
  if (!stat || stat.isDirectory()) {
    // Unknown asset-looking paths are a real 404; everything else is an app route.
    if (path.extname(rel) && !rel.endsWith('.html')) return false;
    file = path.join(root, 'index.html');
    stat = await fsp.stat(file).catch(() => null);
    if (!stat) return false;
  }
  const hashed = /[\\/]assets[\\/]/.test(file);
  const headers: Record<string, string | number> = {
    'content-type': mimeFor(file),
    'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-cache',
    'x-content-type-options': 'nosniff',
  };
  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  headers.etag = etag;
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, { ...headers, 'content-length': stat.size });
    res.end();
    return true;
  }
  const compressible = /\.(html|js|mjs|css|json|svg|webmanifest|map|txt)$/i.test(file);
  if (compressible && stat.size > 1024 && /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))) {
    res.writeHead(200, { ...headers, 'content-encoding': 'gzip', vary: 'accept-encoding' });
    fs.createReadStream(file).pipe(zlib.createGzip({ level: 6 })).pipe(res);
  } else {
    res.writeHead(200, { ...headers, 'content-length': stat.size });
    fs.createReadStream(file).pipe(res);
  }
  return true;
}

interface SseClient {
  id: string;
  res: ServerResponse;
  threads: Set<ID>;
  local: boolean;
  deviceId?: ID;
}

/** Fans bus events out to browsers over Server-Sent Events. */
export class SseHub {
  private clients = new Map<string, SseClient>();
  /** Subscriptions that arrived before their event stream finished connecting. */
  private pending = new Map<string, { threads: Set<ID>; at: number }>();
  readonly serverId = newId('srv');

  constructor(bus: EventBus) {
    bus.on((ev) => this.broadcast(ev));
    const beat = setInterval(() => {
      for (const c of this.clients.values()) this.raw(c, ': ping\n\n');
    }, 15000);
    beat.unref();
  }

  get size(): number {
    return this.clients.size;
  }

  open(req: IncomingMessage, res: ServerResponse, opts: { local: boolean; deviceId?: ID; clientId?: string }): string {
    const id = opts.clientId && /^[\w-]{6,64}$/.test(opts.clientId) ? opts.clientId : newId('cl');
    // A reconnect with the same id replaces the stale connection but keeps its subscriptions.
    const prev = this.clients.get(id);
    prev?.res.end();
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    req.socket.setNoDelay(true);
    const early = this.pending.get(id);
    this.pending.delete(id);
    const client: SseClient = { id, res, threads: early?.threads ?? prev?.threads ?? new Set(), local: opts.local, deviceId: opts.deviceId };
    this.clients.set(id, client);
    this.raw(client, 'retry: 1500\n\n');
    this.send(client, { t: 'hello', clientId: id, serverId: this.serverId });
    const close = () => {
      if (this.clients.get(id) === client) this.clients.delete(id);
    };
    req.on('close', close);
    res.on('error', close);
    return id;
  }

  subscribe(clientId: string, threadIds: ID[]): void {
    const c = this.clients.get(clientId);
    if (c) {
      c.threads = new Set(threadIds);
      return;
    }
    // The request can win the race against the EventSource connection; keep it for when that opens.
    if (!/^[\w-]{6,64}$/.test(clientId)) return;
    const now = Date.now();
    for (const [k, v] of this.pending) if (now - v.at > 60_000) this.pending.delete(k);
    if (this.pending.size < 500) this.pending.set(clientId, { threads: new Set(threadIds), at: now });
  }

  closeDevice(deviceId: ID): void {
    for (const c of this.clients.values()) if (c.deviceId === deviceId) c.res.end();
  }

  closeAll(): void {
    for (const c of this.clients.values()) c.res.end();
    this.clients.clear();
  }

  private broadcast(ev: ServerEvent): void {
    const scoped = ev.t === 'item' || ev.t === 'delta' || ev.t === 'item_del';
    let payload: string | undefined;
    for (const c of this.clients.values()) {
      if (scoped && !c.threads.has((ev as { threadId: ID }).threadId)) continue;
      payload ??= `data: ${JSON.stringify(ev)}\n\n`;
      this.raw(c, payload);
    }
  }

  private send(c: SseClient, ev: ServerEvent): void {
    this.raw(c, `data: ${JSON.stringify(ev)}\n\n`);
  }

  private raw(c: SseClient, chunk: string): void {
    if (c.res.writableEnded || c.res.destroyed) {
      this.clients.delete(c.id);
      return;
    }
    // A client that cannot keep up is dropped; it reconnects and resyncs from a snapshot.
    if (c.res.writableLength > 8 * 1024 * 1024) {
      c.res.destroy();
      this.clients.delete(c.id);
      return;
    }
    c.res.write(chunk);
  }
}
