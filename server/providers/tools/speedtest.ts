// Endpoint latency test, ported from CC Switch `src-tauri/src/services/speedtest.rs`:
// every URL in parallel, one warm-up request (result ignored, it pays for DNS / TLS / connection
// setup), then one timed GET whose time to response headers is the latency. Any HTTP status
// counts as reachable. Timeout per request: 8 s by default, clamped to 2–30 s.

import { fetch as undiciFetch } from 'undici';
import type { Provider, Settings } from '../../../shared/types.ts';
import { dispatcherFor } from '../../net.ts';
import { USER_AGENT } from '../../engines/native/protocols/common.ts';
import { errMessage } from '../../util.ts';
import { isLocalUrl } from '../registry.ts';

export interface SpeedTestResult {
  url: string;
  latencyMs: number | null;
  status?: number;
  error?: string;
}

export const DEFAULT_TIMEOUT_SECS = 8;
export const MIN_TIMEOUT_SECS = 2;
export const MAX_TIMEOUT_SECS = 30;
export const MAX_URLS = 32;

export function sanitizeTimeout(secs: unknown): number {
  const n = typeof secs === 'number' && Number.isFinite(secs) ? Math.round(secs) : DEFAULT_TIMEOUT_SECS;
  return Math.min(MAX_TIMEOUT_SECS, Math.max(MIN_TIMEOUT_SECS, n));
}

function describe(e: unknown, timedOut: boolean): string {
  if (timedOut) return 'Request timed out';
  const cause = (e as { cause?: { code?: string; message?: string } }).cause;
  const code = cause?.code ?? '';
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|EHOSTUNREACH|ENETUNREACH|UND_ERR_CONNECT|UND_ERR_SOCKET/.test(code)) return `Connection failed (${code})`;
  return cause?.message ? `${errMessage(e)}: ${cause.message}` : errMessage(e);
}

/** Read at most `limit` bytes so the connection can be reused, then let go of the body. */
async function drain(res: Response, limit = 64 * 1024): Promise<void> {
  const reader = res.body?.getReader();
  if (!reader) return;
  let size = 0;
  try {
    while (size < limit) {
      const { done, value } = await reader.read();
      if (done) return;
      size += value?.byteLength ?? 0;
    }
  } catch {
    /* ignore */
  } finally {
    reader.cancel().catch(() => {});
  }
}

async function probe(url: string, settings: Settings, proxy: Pick<Provider, 'proxy'>, headers: Record<string, string>, timeoutMs: number, warmUp: boolean): Promise<SpeedTestResult> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const start = performance.now();
  try {
    // Loopback addresses are always reached directly (as CC Switch does).
    const dispatcher = dispatcherFor(settings, isLocalUrl(url) ? { proxy: 'direct' } : proxy);
    const res = (await undiciFetch(url, { method: 'GET', headers, signal: ctl.signal, dispatcher })) as unknown as Response;
    const latencyMs = Math.round(performance.now() - start);
    await drain(res, warmUp ? 64 * 1024 : 0);
    return { url, latencyMs, status: res.status };
  } catch (e) {
    return { url, latencyMs: null, error: describe(e, timedOut) };
  } finally {
    clearTimeout(timer);
  }
}

function validate(raw: unknown): { url?: string; error?: string; shown: string } {
  const shown = typeof raw === 'string' ? raw.trim() : String(raw ?? '');
  if (!shown) return { shown, error: 'URL cannot be empty' };
  let u: URL;
  try {
    u = new URL(shown);
  } catch {
    return { shown, error: 'Invalid URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return { shown, error: 'Only http and https URLs can be tested' };
  return { shown, url: shown };
}

/** Test a list of URLs in parallel; results keep the input order. */
export async function testEndpoints(urls: unknown[], opts: { settings: Settings; proxy?: Provider['proxy']; timeoutSecs?: unknown; userAgent?: string; headers?: Record<string, string> }): Promise<SpeedTestResult[]> {
  const timeoutMs = sanitizeTimeout(opts.timeoutSecs) * 1000;
  const headers: Record<string, string> = { accept: '*/*', 'user-agent': opts.userAgent?.trim() || USER_AGENT, ...(opts.headers ?? {}) };
  const proxy = { proxy: opts.proxy ?? 'auto' };
  return Promise.all(
    urls.slice(0, MAX_URLS).map(async (raw) => {
      const v = validate(raw);
      if (!v.url) return { url: v.shown, latencyMs: null, error: v.error };
      await probe(v.url, opts.settings, proxy, headers, timeoutMs, true);
      return probe(v.url, opts.settings, proxy, headers, timeoutMs, false);
    }),
  );
}
