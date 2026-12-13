import { execFile } from 'node:child_process';
import type { Settings } from '../shared/types.ts';
import { environmentProxies, maskProxy } from './proxy-url.ts';

// The operating system's proxy setting, for when the environment names none.
//
// A terminal usually has HTTPS_PROXY set by the user's shell profile; an app started from a
// desktop shortcut gets no such variables, and Node (unlike a browser) does not look at the
// system setting on its own. So with the proxy mode left on "follow the system", and only when
// the environment has no proxy variables of its own, the system setting is copied into this
// process's environment: our own requests and every official CLI we start then use it.

export interface SystemProxy {
  /** e.g. `http://127.0.0.1:7897` */
  url: string;
  /** Hosts to reach directly, in NO_PROXY form. */
  noProxy: string[];
}

const ALWAYS_DIRECT = ['localhost', '127.0.0.1', '::1'];

/** NO_PROXY understands host names and domain suffixes; wildcard address ranges (`192.168.*`) have no equivalent. */
function exceptions(list: string[]): string[] {
  const out = [...ALWAYS_DIRECT];
  for (const raw of list) {
    let e = raw.trim().toLowerCase();
    if (!e || e === '<local>') continue;
    if (e.startsWith('*.')) e = e.slice(1);
    if (e.includes('*') || e.includes('/')) continue;
    if (!out.includes(e)) out.push(e);
  }
  return out;
}

/** Windows keeps `host:port`, or one entry per scheme: `http=host:port;https=host:port;socks=host:port`. */
export function parseWindowsProxy(enable: unknown, server: unknown, override: unknown): SystemProxy | undefined {
  if (Number(enable) !== 1 || typeof server !== 'string' || !server.trim()) return undefined;
  const parts = server
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
  let target = parts.find((p) => !p.includes('='));
  if (!target) {
    const by = new Map(parts.map((p) => [p.slice(0, p.indexOf('=')).toLowerCase(), p.slice(p.indexOf('=') + 1)] as const));
    // A SOCKS-only setting cannot be used by an HTTP client.
    target = by.get('https') ?? by.get('http');
  }
  if (!target) return undefined;
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(target) ? target : `http://${target}`;
  if (!/^https?:\/\//i.test(url)) return undefined;
  return { url, noProxy: exceptions(typeof override === 'string' ? override.split(';') : []) };
}

/** The values of `reg query "<Internet Settings>"`: `    Name    REG_SZ    value`. */
export function parseRegQuery(out: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^\s+(\S+)\s+REG_(?:SZ|DWORD|EXPAND_SZ)\s*(.*)$/);
    if (m) values[m[1]] = m[2].trim();
  }
  return values;
}

/** macOS: the dictionary printed by `scutil --proxy`. */
export function parseScutilProxy(out: string): SystemProxy | undefined {
  const get = (k: string) => out.match(new RegExp(`^\\s*${k}\\s*:\\s*(.+)$`, 'm'))?.[1]?.trim();
  const pick = (p: 'HTTPS' | 'HTTP') => (get(`${p}Enable`) === '1' && get(`${p}Proxy`) ? `http://${get(`${p}Proxy`)}:${get(`${p}Port`) ?? (p === 'HTTPS' ? '443' : '80')}` : undefined);
  const url = pick('HTTPS') ?? pick('HTTP');
  if (!url) return undefined;
  const list = out.match(/ExceptionsList\s*:\s*<array>\s*\{([\s\S]*?)\}/)?.[1] ?? '';
  return { url, noProxy: exceptions([...list.matchAll(/^\s*\d+\s*:\s*(.+)$/gm)].map((m) => m[1])) };
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: 4000, windowsHide: true, encoding: 'utf8' }, (err, stdout) => err ? reject(err) : resolve(String(stdout)));
  });
}

export async function readSystemProxy(): Promise<SystemProxy | undefined> {
  if (process.platform === 'win32') {
    const v = parseRegQuery(await run('reg', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings']));
    return parseWindowsProxy(v.ProxyEnable ? Number.parseInt(v.ProxyEnable, 16) : 0, v.ProxyServer, v.ProxyOverride);
  }
  if (process.platform === 'darwin') return parseScutilProxy(await run('scutil', ['--proxy']));
  return undefined;
}

export interface ProxyInUse {
  /** Where the route comes from: the settings, the environment's variables, or the system setting. */
  source: 'none' | 'custom' | 'env' | 'system';
  url?: string;
}

export class SystemProxyFollower {
  /** Proxy variables that were set before we touched anything: those are the user's, and they win. */
  private readonly fromEnv: string | undefined;
  private applied: SystemProxy | undefined;
  private hadNoProxy = false;
  private timer: NodeJS.Timeout | undefined;
  private lastRead = 0;
  private reading: Promise<void> | undefined;
  private readonly settings: () => Settings;
  private readonly read: () => Promise<SystemProxy | undefined>;
  private readonly env: NodeJS.ProcessEnv;
  /** Called when the route changed, so cached connections are not reused. */
  onChange: () => void = () => {};

  constructor(settings: () => Settings, opts: { read?: () => Promise<SystemProxy | undefined>; env?: NodeJS.ProcessEnv } = {}) {
    this.settings = settings;
    this.read = opts.read ?? readSystemProxy;
    this.env = opts.env ?? process.env;
    const { httpProxy, httpsProxy } = environmentProxies(this.env);
    this.fromEnv = httpsProxy || httpProxy;
  }

  /** Bring the environment in line with the system setting (or undo it when the mode no longer asks for it). */
  async sync(): Promise<void> {
    if (this.fromEnv) return;
    if (this.settings().proxy.mode !== 'env') {
      this.apply(undefined);
      this.lastRead = 0;
      return;
    }
    this.reading ??= this.refresh().finally(() => { this.reading = undefined; });
    return this.reading;
  }

  private async refresh(): Promise<void> {
    let want: SystemProxy | undefined;
    try { want = await this.read(); }
    catch { console.warn('[proxy] System settings unavailable. Keeping the last known route.'); return; }
    if (this.settings().proxy.mode !== 'env') return; // switched while the system query was in flight
    this.lastRead = Date.now();
    this.apply(want);
  }

  private apply(want: SystemProxy | undefined): void {
    if (want?.url === this.applied?.url && want?.noProxy.join() === this.applied?.noProxy.join()) return;
    if (want) {
      if (!this.applied) this.hadNoProxy = !!(this.env.NO_PROXY || this.env.no_proxy);
      this.env.HTTP_PROXY = want.url;
      this.env.HTTPS_PROXY = want.url;
      if (!this.hadNoProxy) this.env.NO_PROXY = want.noProxy.join(',');
    } else {
      delete this.env.HTTP_PROXY;
      delete this.env.HTTPS_PROXY;
      if (!this.hadNoProxy) delete this.env.NO_PROXY;
    }
    this.applied = want;
    this.onChange();
  }

  /**
   * Look again if the last look is older than `maxAgeMs`. Called when a conversation is about to
   * go out: people switch their proxy on and off while the app runs, but an app that is doing
   * nothing has no reason to start a program every minute to find out.
   */
  fresh(maxAgeMs = 30_000): Promise<void> {
    if (this.fromEnv || this.settings().proxy.mode !== 'env') return Promise.resolve();
    if (this.reading) return this.reading;
    if (Date.now() - this.lastRead < maxAgeMs) return Promise.resolve();
    return this.sync();
  }

  /** Check on a timer as well (not used by the app itself any more; kept for callers that want it). */
  watch(everyMs = 60_000): void {
    if (this.timer || this.fromEnv) return;
    this.timer = setInterval(() => void this.sync(), everyMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  inUse(): ProxyInUse {
    const s = this.settings().proxy;
    if (s.mode === 'none') return { source: 'none' };
    if (s.mode === 'custom' && s.url) return { source: 'custom', url: maskProxy(s.url) };
    if (this.fromEnv) return { source: 'env', url: maskProxy(this.fromEnv) };
    if (this.applied) return { source: 'system', url: maskProxy(this.applied.url) };
    return { source: 'none' };
  }
}
