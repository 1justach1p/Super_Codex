import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import type { ID, PairedDevice } from '../shared/types.ts';
import { dataDir } from './paths.ts';
import { HttpError, debounce, isLoopbackAddress, localIPs, newId, now, readJsonSync, writeFileAtomic } from './util.ts';

interface DeviceRecord extends PairedDevice {
  tokenHash: string;
}

const COOKIE = 'sc_device';
const CODE_TTL = 5 * 60_000;
const QR_TTL = 10 * 60_000;
const COOKIE_MAX_AGE = 180 * 24 * 3600;

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

export interface Access {
  /** Host header is one we answer to (defeats DNS rebinding). */
  hostOk: boolean;
  /** Connection originates from this machine. */
  local: boolean;
  device?: DeviceRecord;
  authorized: boolean;
  ip: string;
}

/**
 * Access control for the web UI.
 *
 *  - Requests from this machine are trusted (unless `requireAuth` is set).
 *  - Other devices must pair once, with the rotating 6-digit code or the one-time QR
 *    token shown on an already-authorised screen; they then hold a long-lived cookie.
 */
export class Auth {
  private devices: DeviceRecord[] = [];
  private code = '';
  private codeExpires = 0;
  private qrs: { token: string; expires: number }[] = [];
  // The global budget also bounds the number of source addresses kept in memory.
  private failures: { ip: string; at: number }[] = [];
  private blockedUntil = 0;
  private extraHosts = new Set<string>();
  requireAuth = false;
  private save = debounce(() => writeFileAtomic(dataDir('auth.json'), JSON.stringify({ devices: this.devices }, null, 1), 0o600), 200);

  flush(): Promise<void> {
    return this.save.flush();
  }

  load(): void {
    this.devices = readJsonSync<{ devices: DeviceRecord[] }>(dataDir('auth.json'), { devices: [] }).devices ?? [];
    for (const h of (process.env.SUPER_CODEX_ALLOWED_HOSTS || '').split(',')) if (h.trim()) this.extraHosts.add(h.trim().toLowerCase());
  }

  private allowedHosts(): Set<string> {
    const host = os.hostname().toLowerCase();
    return new Set(['localhost', '127.0.0.1', '[::1]', '::1', host, `${host}.local`, `${host}.lan`, ...localIPs(), ...this.extraHosts]);
  }

  check(req: IncomingMessage): Access {
    const remote = req.socket.remoteAddress || '';
    const ip = remote.replace(/^::ffff:/, '');
    const hostHeader = String(req.headers.host || '').toLowerCase();
    const hostName = hostHeader.startsWith('[') ? hostHeader.slice(0, hostHeader.indexOf(']') + 1) : hostHeader.split(':')[0];
    const hostOk = this.allowedHosts().has(hostName);
    // A connection whose source address is one of our own addresses can only come from this machine,
    // unless a proxy or tunnel on this machine relays it: whoever is behind that has to pair.
    const relayed = !!req.headers.forwarded || !!req.headers['x-forwarded-for'] || !!req.headers['x-real-ip'];
    const local = !this.requireAuth && !relayed && (isLoopbackAddress(remote) || localIPs().includes(ip));
    const device = this.deviceFromCookie(String(req.headers.cookie || ''));
    if (device) {
      device.lastSeenAt = now();
      device.ip = ip;
    }
    return { hostOk, local, device, authorized: hostOk && (local || !!device), ip };
  }

  /**
   * Reject cross-site requests (CSRF) for both trusted-local and cookie auth. Some GET routes
   * have side effects too (refreshing engines, rotating the QR token), so a GET that a browser
   * marks as coming from another site is refused as well; typing the URL ("none") still works.
   */
  assertSameOrigin(req: IncomingMessage): void {
    if (req.method === 'GET' || req.method === 'HEAD') {
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site request blocked', 'CSRF');
      return;
    }
    const origin = req.headers.origin;
    if (origin && origin !== 'null') {
      let originHost = '';
      try {
        originHost = new URL(String(origin)).host.toLowerCase();
      } catch {
        /* malformed */
      }
      if (originHost !== String(req.headers.host || '').toLowerCase()) throw new HttpError(403, 'Cross-origin request blocked', 'CSRF');
    } else if (origin === 'null') {
      throw new HttpError(403, 'Cross-origin request blocked', 'CSRF');
    }
    const site = req.headers['sec-fetch-site'];
    if (site && site !== 'same-origin' && site !== 'none') throw new HttpError(403, 'Cross-site request blocked', 'CSRF');
  }

  private deviceFromCookie(cookie: string): DeviceRecord | undefined {
    const m = cookie.match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
    if (!m) return undefined;
    let value: string;
    try {
      value = decodeURIComponent(m[1]);
    } catch {
      return undefined; // malformed (another app on this host may set cookies too)
    }
    const [id, token] = value.split('.');
    if (!id || !token) return undefined;
    const dev = this.devices.find((d) => d.id === id);
    if (!dev || !safeEqual(dev.tokenHash, sha256(token))) return undefined;
    return dev;
  }

  currentCode(): { code: string; expiresAt: number } {
    const t = now();
    if (t < this.blockedUntil) return { code: '', expiresAt: this.blockedUntil };
    if (!this.code || t >= this.codeExpires) {
      this.code = String(randomInt(0, 1_000_000)).padStart(6, '0');
      this.codeExpires = t + CODE_TTL;
    }
    return { code: this.code, expiresAt: this.codeExpires };
  }

  /**
   * The token for the pairing QR code. Reused while it has more than half its life left, so the
   * Remote page's polling (or two open Remote pages) does not keep invalidating the code on screen;
   * the few most recent ones stay valid until they expire or one of them is used.
   */
  newQrToken(): string {
    const t = now();
    this.qrs = this.qrs.filter((q) => q.expires > t);
    const last = this.qrs.at(-1);
    if (last && last.expires - t > QR_TTL / 2) return last.token;
    const token = randomBytes(18).toString('base64url');
    this.qrs.push({ token, expires: t + QR_TTL });
    if (this.qrs.length > 4) this.qrs.shift();
    return token;
  }

  /** Exchange a pairing code or QR token for a device cookie. */
  pair(input: { code?: string; token?: string; name?: string; userAgent?: string; ip: string }): { device: PairedDevice; cookie: string } {
    const t = now();
    const qrToken = input.token;
    const byQr = typeof qrToken === 'string' && this.qrs.some((q) => t < q.expires && safeEqual(q.token, qrToken));
    if (!byQr) {
      this.failures = this.failures.filter((f) => t - f.at < CODE_TTL);
      if (t < this.blockedUntil || this.failures.filter((f) => f.ip === input.ip).length >= 6) {
        throw new HttpError(429, 'Too many attempts. Try again in a few minutes.', 'RATE_LIMITED');
      }
      // Only the authorised Remote page (or --require-auth banner) can arm a code.
      // Polling, expiry and a successful exchange never replenish the global budget.
      const active = !!this.code && t < this.codeExpires;
      if (!active || typeof input.code !== 'string' || !safeEqual(this.code, input.code.replace(/[\s-]/g, ''))) {
        if (active) this.failures.push({ ip: input.ip, at: t });
        if (this.failures.length >= 10) {
          this.code = '';
          this.blockedUntil = t + CODE_TTL;
        }
        throw new HttpError(401, 'Invalid or expired pairing code', 'BAD_CODE');
      }
      this.code = '';
    }
    this.qrs = []; // one use, including codes on other open Remote pages
    const token = randomBytes(32).toString('base64url');
    const dev: DeviceRecord = {
      id: newId('dev'),
      name: (typeof input.name === 'string' && input.name ? input.name : guessDeviceName(input.userAgent)).slice(0, 60),
      createdAt: t,
      lastSeenAt: t,
      userAgent: input.userAgent?.slice(0, 300),
      ip: input.ip,
      tokenHash: sha256(token),
    };
    this.devices.push(dev);
    this.save();
    const cookie = `${COOKIE}=${encodeURIComponent(`${dev.id}.${token}`)}; Path=/; Max-Age=${COOKIE_MAX_AGE}; HttpOnly; SameSite=Lax`;
    return { device: publicDevice(dev), cookie };
  }

  listDevices(currentId?: ID): PairedDevice[] {
    return this.devices.map((d) => ({ ...publicDevice(d), current: d.id === currentId }));
  }

  revoke(id: ID): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    this.save();
    return this.devices.length !== before;
  }

  renameDevice(id: ID, name: string): void {
    const d = this.devices.find((x) => x.id === id);
    if (d) {
      d.name = name.slice(0, 60);
      this.save();
    }
  }

  clearCookie(): string {
    return `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
  }

  touch(): void {
    this.save();
  }
}

function publicDevice(d: DeviceRecord): PairedDevice {
  return { id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, userAgent: d.userAgent, ip: d.ip };
}

function guessDeviceName(ua = ''): string {
  const os_ = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : '';
  return br ? `${os_} · ${br}` : os_;
}
