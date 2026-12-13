import assert from 'node:assert/strict';
import type { IncomingMessage } from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, mock, test } from 'node:test';
import { Auth } from '../server/auth.ts';
import { dataDir, ensureDataDirs, setDataHome } from '../server/paths.ts';
import { HttpError, localIPs } from '../server/util.ts';

let tmp: string;
let auth: Auth;
let n = 0;
let savedHosts: string | undefined;

before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-auth-'));
  savedHosts = process.env.SUPER_CODEX_ALLOWED_HOSTS;
});
after(() => {
  if (savedHosts === undefined) delete process.env.SUPER_CODEX_ALLOWED_HOSTS;
  else process.env.SUPER_CODEX_ALLOWED_HOSTS = savedHosts;
  fs.rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  delete process.env.SUPER_CODEX_ALLOWED_HOSTS;
  setDataHome(path.join(tmp, `home${++n}`));
  ensureDataDirs();
  auth = new Auth();
  auth.load();
});
afterEach(async () => {
  mock.restoreAll();
  await auth.flush();
});

interface FakeOpts {
  host?: string;
  cookie?: string;
  ip?: string;
  method?: string;
  origin?: string;
  site?: string;
}
function req(o: FakeOpts = {}): IncomingMessage {
  const headers: Record<string, string> = {};
  if (o.host !== undefined) headers.host = o.host;
  if (o.cookie !== undefined) headers.cookie = o.cookie;
  if (o.origin !== undefined) headers.origin = o.origin;
  if (o.site !== undefined) headers['sec-fetch-site'] = o.site;
  return { headers, socket: { remoteAddress: o.ip ?? '127.0.0.1' }, method: o.method ?? 'GET' } as unknown as IncomingMessage;
}
const REMOTE = '203.0.113.7';
const wrongCode = (real: string) => (real === '000000' ? '111111' : '000000');
/** The `name=value` part of a Set-Cookie string, usable as a Cookie header. */
const cookieHeader = (setCookie: string) => setCookie.split(';')[0];
const failsWith = (fn: () => unknown, status: number, code: string) => assert.throws(fn, (e) => e instanceof HttpError && e.status === status && e.code === code);

// ───────────── Host header / local detection ─────────────

test('check: loopback requests with a known Host are trusted', () => {
  for (const host of ['localhost:4680', 'localhost', '127.0.0.1:4680', '[::1]:4680', '[::1]', 'LocalHost:4680']) {
    const a = auth.check(req({ host }));
    assert.equal(a.hostOk, true, host);
    assert.equal(a.local, true, host);
    assert.equal(a.authorized, true, host);
  }
  const mapped = auth.check(req({ host: 'localhost', ip: '::ffff:127.0.0.1' }));
  assert.equal(mapped.local, true);
  assert.equal(mapped.ip, '127.0.0.1', 'IPv4-mapped prefix is stripped');
});

test('check: the machine name and LAN addresses are accepted Host values', () => {
  const host = os.hostname().toLowerCase();
  assert.equal(auth.check(req({ host: `${host}:4680` })).hostOk, true);
  assert.equal(auth.check(req({ host: `${host}.local` })).hostOk, true);
  for (const ip of localIPs()) assert.equal(auth.check(req({ host: `${ip}:4680` })).hostOk, true, ip);
});

test('check: an unknown Host header (DNS rebinding) is never authorized, even from loopback', () => {
  for (const host of ['evil.example', 'evil.example:4680', 'localhost.evil.com', '', '8.8.8.8:4680']) {
    const a = auth.check(req({ host }));
    assert.equal(a.hostOk, false, host);
    assert.equal(a.authorized, false, host);
  }
  assert.equal(auth.check(req({})).hostOk, false, 'missing Host header');
});

test('check: extra hosts can be allowed through SUPER_CODEX_ALLOWED_HOSTS', () => {
  process.env.SUPER_CODEX_ALLOWED_HOSTS = ' My.Dev.Box , other.example ';
  const a = new Auth();
  a.load();
  assert.equal(a.check(req({ host: 'my.dev.box:4680' })).hostOk, true);
  assert.equal(a.check(req({ host: 'other.example' })).hostOk, true);
  assert.equal(a.check(req({ host: 'third.example' })).hostOk, false);
});

test('check: a remote address without a cookie is not authorized; requireAuth removes the local trust', () => {
  const remote = auth.check(req({ host: 'localhost', ip: REMOTE }));
  assert.equal(remote.hostOk, true);
  assert.equal(remote.local, false);
  assert.equal(remote.authorized, false);
  assert.equal(remote.ip, REMOTE);
  auth.requireAuth = true;
  const strict = auth.check(req({ host: 'localhost' }));
  assert.equal(strict.local, false);
  assert.equal(strict.authorized, false);
  const own = localIPs()[0];
  if (own) {
    auth.requireAuth = false;
    assert.equal(auth.check(req({ host: 'localhost', ip: own })).local, true, 'connections from our own LAN address are local');
  }
});

// ───────────── pairing ─────────────

test('currentCode: six digits, stable, expires in about five minutes', () => {
  const a = auth.currentCode();
  assert.match(a.code, /^\d{6}$/);
  assert.equal(auth.currentCode().code, a.code);
  const left = a.expiresAt - Date.now();
  assert.ok(left > 4.9 * 60_000 && left <= 5 * 60_000, String(left));
});

test('pair with the current code issues a cookie that authorizes later requests', () => {
  const { code } = auth.currentCode();
  const { device, cookie } = auth.pair({ code, name: 'My Phone', userAgent: 'Mozilla/5.0 (iPhone) Safari/604', ip: REMOTE });
  assert.equal(device.name, 'My Phone');
  assert.ok(device.id.startsWith('dev_'));
  assert.ok(!('tokenHash' in device));
  assert.match(cookie, /^sc_device=[^;]+; Path=\/; Max-Age=\d+; HttpOnly; SameSite=Lax$/);

  const before = auth.check(req({ host: 'localhost', ip: REMOTE }));
  assert.equal(before.authorized, false);
  const a = auth.check(req({ host: 'localhost', ip: REMOTE, cookie: `theme=dark; ${cookieHeader(cookie)}; other=1` }));
  assert.equal(a.authorized, true);
  assert.equal(a.local, false);
  assert.equal(a.device?.id, device.id);
  // The Host check still applies on top of the cookie.
  assert.equal(auth.check(req({ host: 'evil.example', ip: REMOTE, cookie: cookieHeader(cookie) })).authorized, false);
});

test('pair: the code can be typed with spaces or dashes; an old code stops working after use', () => {
  const { code } = auth.currentCode();
  auth.pair({ code: `${code.slice(0, 3)} ${code.slice(3)}`, ip: REMOTE });
  const next = auth.currentCode().code;
  if (next !== code) failsWith(() => auth.pair({ code, ip: REMOTE }), 401, 'BAD_CODE');
  const { code: c2 } = auth.currentCode();
  auth.pair({ code: `${c2.slice(0, 3)}-${c2.slice(3)}`, ip: '203.0.113.8' });
});

test('pair: a wrong code is a 401, and repeated failures from one address are rate limited', () => {
  const { code } = auth.currentCode();
  const bad = wrongCode(code);
  for (let i = 0; i < 6; i++) failsWith(() => auth.pair({ code: bad, ip: REMOTE }), 401, 'BAD_CODE');
  // Even the right code is refused now.
  failsWith(() => auth.pair({ code, ip: REMOTE }), 429, 'RATE_LIMITED');
  failsWith(() => auth.pair({ code: bad, ip: REMOTE }), 429, 'RATE_LIMITED');
  // Other addresses are not affected.
  const ok = auth.pair({ code, ip: '203.0.113.99' });
  assert.ok(ok.device.id);
});

test('pair: empty input and a missing code are rejected', () => {
  failsWith(() => auth.pair({ ip: REMOTE }), 401, 'BAD_CODE');
  failsWith(() => auth.pair({ code: '', ip: REMOTE }), 401, 'BAD_CODE');
  failsWith(() => auth.pair({ code: 'abcdef', ip: REMOTE }), 401, 'BAD_CODE');
  failsWith(() => auth.pair({ token: 'nope', ip: REMOTE }), 401, 'BAD_CODE');
});

test('pair: the rate limit lifts after the five-minute window', () => {
  let t = 1_800_000_000_000;
  mock.method(Date, 'now', () => t);
  const { code } = auth.currentCode();
  const bad = wrongCode(code);
  for (let i = 0; i < 6; i++) failsWith(() => auth.pair({ code: bad, ip: REMOTE }), 401, 'BAD_CODE');
  failsWith(() => auth.pair({ code, ip: REMOTE }), 429, 'RATE_LIMITED');
  t += 4 * 60_000;
  failsWith(() => auth.pair({ code, ip: REMOTE }), 429, 'RATE_LIMITED');
  t += 61_000;
  // The first code expired meanwhile, so use the fresh one.
  const fresh = auth.currentCode().code;
  assert.ok(auth.pair({ code: fresh, ip: REMOTE }).device.id);
});

test('pair: a request cannot create or re-arm its own code; only an authorised display can', () => {
  const display = mock.method(auth, 'currentCode');
  failsWith(() => auth.pair({ code: 'invalid', ip: REMOTE }), 401, 'BAD_CODE');
  assert.equal(display.mock.callCount(), 0);
  const { code } = auth.currentCode();
  const qr = auth.newQrToken();
  auth.pair({ code, ip: REMOTE });
  failsWith(() => auth.pair({ code, ip: REMOTE }), 401, 'BAD_CODE');
  failsWith(() => auth.pair({ token: qr, ip: REMOTE }), 401, 'BAD_CODE');
  assert.equal(display.mock.callCount(), 1);
});

test('pair: the global cooldown survives polling, permits a QR and ends after five minutes', () => {
  let t = 1_800_000_000_000;
  mock.method(Date, 'now', () => t);
  const { code } = auth.currentCode();
  const token = auth.newQrToken();
  const bad = wrongCode(code);
  for (let i = 0; i < 10; i++) failsWith(() => auth.pair({ code: bad, ip: `203.0.113.${100 + i}` }), 401, 'BAD_CODE');
  const until = t + 5 * 60_000;
  assert.deepEqual(auth.currentCode(), { code: '', expiresAt: until });
  assert.ok(auth.pair({ token, ip: REMOTE }).device.id);
  t = until - 1;
  assert.deepEqual(auth.currentCode(), { code: '', expiresAt: until });
  failsWith(() => auth.pair({ code, ip: '203.0.113.200' }), 429, 'RATE_LIMITED');
  failsWith(() => auth.pair({ token: 'expired', ip: REMOTE }), 429, 'RATE_LIMITED');
  t = until;
  const fresh = auth.currentCode();
  assert.match(fresh.code, /^\d{6}$/);
  assert.ok(auth.pair({ code: fresh.code, ip: REMOTE }).device.id);
});

test('pair: expiry does not reset the recent failure budget, and old attempts age out', () => {
  let t = 1_800_000_000_000;
  mock.method(Date, 'now', () => t);
  const first = auth.currentCode();
  t = first.expiresAt - 1;
  for (let i = 0; i < 9; i++) failsWith(() => auth.pair({ code: wrongCode(first.code), ip: `ip${i}` }), 401, 'BAD_CODE');
  t++;
  const next = auth.currentCode();
  assert.equal(next.expiresAt, t + 5 * 60_000);
  failsWith(() => auth.pair({ code: wrongCode(next.code), ip: REMOTE }), 401, 'BAD_CODE');
  failsWith(() => auth.pair({ code: next.code, ip: REMOTE }), 429, 'RATE_LIMITED');
});

test('pair: codes expire after five minutes', () => {
  let t = 1_800_000_000_000;
  mock.method(Date, 'now', () => t);
  const { code } = auth.currentCode();
  t += 5 * 60_000 + 1;
  const next = auth.currentCode().code;
  if (next !== code) failsWith(() => auth.pair({ code, ip: REMOTE }), 401, 'BAD_CODE');
  assert.ok(auth.pair({ code: next, ip: REMOTE }).device.id);
});

test('QR token: single use, replaced by a newer token, wrong tokens rejected', () => {
  const token = auth.newQrToken();
  assert.ok(token.length >= 20);
  failsWith(() => auth.pair({ token: token + 'x', ip: REMOTE }), 401, 'BAD_CODE');
  const first = auth.pair({ token, name: 'Tablet', ip: REMOTE });
  assert.equal(first.device.name, 'Tablet');
  failsWith(() => auth.pair({ token, ip: REMOTE }), 401, 'BAD_CODE');

  // Asking again (the Remote page polling, a second Remote page) keeps the code on screen valid.
  const again = auth.newQrToken();
  assert.equal(auth.newQrToken(), again);
  assert.ok(auth.pair({ token: again, ip: '203.0.113.50' }).device.id);
  failsWith(() => auth.pair({ token: again, ip: '203.0.113.51' }), 401, 'BAD_CODE');
});

test('QR token: a newer one is issued past half its life; the older stays valid until a pairing uses either', () => {
  let t = 1_800_000_000_000;
  mock.method(Date, 'now', () => t);
  const older = auth.newQrToken();
  t += 6 * 60_000;
  const newer = auth.newQrToken();
  assert.notEqual(older, newer);
  assert.ok(auth.pair({ token: older, ip: REMOTE }).device.id);
  failsWith(() => auth.pair({ token: newer, ip: '203.0.113.50' }), 401, 'BAD_CODE');
});

test('QR token: expires after ten minutes', () => {
  let t = 1_800_000_000_000;
  mock.method(Date, 'now', () => t);
  const token = auth.newQrToken();
  t += 10 * 60_000 + 1;
  failsWith(() => auth.pair({ token, ip: REMOTE }), 401, 'BAD_CODE');
  t += 1;
  const fresh = auth.newQrToken();
  assert.ok(auth.pair({ token: fresh, ip: REMOTE }).device.id);
});

test('QR pairing does not consume or reveal the typed code', () => {
  const { code } = auth.currentCode();
  auth.pair({ token: auth.newQrToken(), ip: REMOTE });
  assert.equal(auth.currentCode().code, code);
});

// ───────────── cookies ─────────────

test('cookie round trip: tampered, unknown and malformed cookies are ignored', () => {
  const { code } = auth.currentCode();
  const { device, cookie } = auth.pair({ code, ip: REMOTE });
  const header = cookieHeader(cookie);
  const value = decodeURIComponent(header.slice('sc_device='.length));
  const [id, token] = value.split('.');
  assert.equal(id, device.id);
  const check = (cookieValue: string) => auth.check(req({ host: 'localhost', ip: REMOTE, cookie: cookieValue })).authorized;
  assert.equal(check(header), true);
  assert.equal(check(`sc_device=${encodeURIComponent(`${id}.${token}x`)}`), false, 'wrong token');
  assert.equal(check(`sc_device=${encodeURIComponent(`dev_unknown.${token}`)}`), false, 'unknown id');
  assert.equal(check(`sc_device=${encodeURIComponent(id)}`), false, 'no token');
  assert.equal(check('sc_device='), false);
  assert.equal(check('xsc_device=' + header.slice('sc_device='.length)), false, 'cookie names must match exactly');
  assert.equal(check('garbage'), false);
});

test('check records the last-seen time and address of a paired device', () => {
  let t = 1_800_000_000_000;
  mock.method(Date, 'now', () => t);
  const { cookie, device } = auth.pair({ code: auth.currentCode().code, ip: REMOTE });
  t += 60_000;
  const a = auth.check(req({ host: 'localhost', ip: '198.51.100.4', cookie: cookieHeader(cookie) }));
  assert.equal(a.device?.lastSeenAt, t);
  assert.equal(a.device?.ip, '198.51.100.4');
  const listed = auth.listDevices(device.id);
  assert.equal(listed[0].lastSeenAt, t);
  assert.equal(listed[0].current, true);
  assert.ok(!('tokenHash' in listed[0]));
});

test('device names: explicit names are clipped, otherwise guessed from the user agent', () => {
  const long = 'x'.repeat(100);
  assert.equal(auth.pair({ code: auth.currentCode().code, name: long, ip: REMOTE }).device.name.length, 60);
  const ua = (s: string) => auth.pair({ code: auth.currentCode().code, userAgent: s, ip: REMOTE }).device.name;
  assert.equal(ua('Mozilla/5.0 (iPhone; CPU iPhone OS 17) AppleWebKit Safari/604.1'), 'iPhone · Safari');
  assert.equal(ua('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Safari/537'), 'Windows · Chrome');
  assert.equal(ua('Mozilla/5.0 (Windows NT 10.0) Chrome/120 Edg/120'), 'Windows · Edge');
  assert.equal(ua('Mozilla/5.0 (Linux; Android 14) Firefox/120'), 'Android · Firefox');
  assert.equal(ua('curl/8'), 'Device');
  assert.equal(auth.pair({ code: auth.currentCode().code, ip: REMOTE }).device.name, 'Device');
});

test('revoke removes the device so its cookie stops working', () => {
  const a = auth.pair({ code: auth.currentCode().code, ip: REMOTE });
  const b = auth.pair({ code: auth.currentCode().code, ip: REMOTE });
  const ok = (c: string) => auth.check(req({ host: 'localhost', ip: REMOTE, cookie: cookieHeader(c) })).authorized;
  assert.equal(ok(a.cookie), true);
  assert.equal(auth.revoke(a.device.id), true);
  assert.equal(ok(a.cookie), false);
  assert.equal(ok(b.cookie), true);
  assert.equal(auth.revoke(a.device.id), false, 'already gone');
  assert.equal(auth.revoke('dev_unknown'), false);
  assert.deepEqual(
    auth.listDevices().map((d) => d.id),
    [b.device.id],
  );
});

test('renameDevice and clearCookie', () => {
  const a = auth.pair({ code: auth.currentCode().code, ip: REMOTE });
  auth.renameDevice(a.device.id, 'Renamed ' + 'y'.repeat(100));
  assert.equal(auth.listDevices()[0].name.length, 60);
  assert.ok(auth.listDevices()[0].name.startsWith('Renamed'));
  auth.renameDevice('dev_unknown', 'nothing');
  assert.match(auth.clearCookie(), /^sc_device=; Path=\/; Max-Age=0;/);
});

test('devices persist as token hashes and survive a restart', async () => {
  const { cookie, device } = auth.pair({ code: auth.currentCode().code, ip: REMOTE });
  await auth.flush();
  const file = dataDir('auth.json');
  const raw = fs.readFileSync(file, 'utf8');
  const token = decodeURIComponent(cookieHeader(cookie).slice('sc_device='.length)).split('.')[1];
  assert.ok(raw.includes(device.id));
  assert.ok(raw.includes('tokenHash'));
  assert.ok(!raw.includes(token), 'the raw token is never stored');
  const again = new Auth();
  again.load();
  assert.equal(again.check(req({ host: 'localhost', ip: REMOTE, cookie: cookieHeader(cookie) })).authorized, true);
});

// ───────────── CSRF ─────────────

test('assertSameOrigin: GET and HEAD pass unless the browser marks them as coming from another site', () => {
  for (const method of ['GET', 'HEAD']) {
    assert.doesNotThrow(() => auth.assertSameOrigin(req({ method, host: 'localhost:4680', origin: 'http://evil.example' })), 'non-browser clients');
    assert.doesNotThrow(() => auth.assertSameOrigin(req({ method, host: 'localhost:4680', site: 'same-origin' })));
    assert.doesNotThrow(() => auth.assertSameOrigin(req({ method, host: 'localhost:4680', site: 'none' })), 'a typed URL');
    // Some GET routes have side effects (refreshing engines, rotating the QR code).
    failsWith(() => auth.assertSameOrigin(req({ method, host: 'localhost:4680', origin: 'null', site: 'cross-site' })), 403, 'CSRF');
    failsWith(() => auth.assertSameOrigin(req({ method, host: 'localhost:4680', site: 'same-site' })), 403, 'CSRF');
  }
});

test('assertSameOrigin: same-origin state-changing requests pass', () => {
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.doesNotThrow(() => auth.assertSameOrigin(req({ method, host: 'localhost:4680', origin: 'http://localhost:4680' })), method);
  }
  assert.doesNotThrow(() => auth.assertSameOrigin(req({ method: 'POST', host: 'localhost:4680', origin: 'http://LOCALHOST:4680', site: 'same-origin' })));
  assert.doesNotThrow(() => auth.assertSameOrigin(req({ method: 'POST', host: 'localhost:4680', site: 'none' })));
  assert.doesNotThrow(() => auth.assertSameOrigin(req({ method: 'POST', host: 'localhost:4680' })), 'non-browser clients send neither header');
  assert.doesNotThrow(() => auth.assertSameOrigin(req({ method: 'POST', host: '192.168.1.5:4680', origin: 'https://192.168.1.5:4680' })));
});

test('assertSameOrigin: cross-origin, null and malformed origins are rejected with 403 CSRF', () => {
  const blocked = (o: FakeOpts) => failsWith(() => auth.assertSameOrigin(req({ method: 'POST', host: 'localhost:4680', ...o })), 403, 'CSRF');
  blocked({ origin: 'http://evil.example' });
  blocked({ origin: 'http://localhost:9999' });
  blocked({ origin: 'http://localhost' });
  blocked({ origin: 'http://localhost:4680.evil.example' });
  blocked({ origin: 'null' });
  blocked({ origin: 'not a url' });
  blocked({ origin: 'http://localhost:4680', site: 'cross-site' });
  blocked({ origin: 'http://localhost:4680', site: 'same-site' });
  blocked({ site: 'cross-site' });
  failsWith(() => auth.assertSameOrigin(req({ method: 'DELETE', host: 'localhost:4680', origin: 'http://evil.example' })), 403, 'CSRF');
  failsWith(() => auth.assertSameOrigin(req({ method: 'POST', origin: 'http://localhost:4680' })), 403, 'CSRF');
});
