import { HttpError } from './util.ts';

const MASK = '••••••';

/** The route shown in Settings and the one used by the HTTP client must agree. */
export function environmentProxies(env: NodeJS.ProcessEnv): { httpProxy?: string; httpsProxy?: string } {
  const fallback = env.all_proxy || env.ALL_PROXY;
  return {
    httpProxy: env.http_proxy || env.HTTP_PROXY || fallback,
    httpsProxy: env.https_proxy || env.HTTPS_PROXY || fallback,
  };
}

export function maskProxy(proxy?: string): string | undefined {
  if (typeof proxy !== 'string') return undefined;
  if (!proxy.includes('@')) return proxy;
  try {
    const u = new URL(proxy);
    // A missing scheme or an unescaped delimiter in the credentials can make URL
    // interpret the apparent password as a path, query or fragment. Don't echo it.
    if (!u.host || (!u.username && !u.password) || /@/.test(u.pathname + u.search + u.hash)) return MASK;
    if (!u.password) return proxy;
    return `${u.protocol}//${u.username}:${MASK}@${u.host}${u.pathname === '/' ? '' : u.pathname}${u.search}`;
  } catch { return MASK; }
}

export function unmaskProxy(next?: string, stored?: string): string | undefined {
  if (next === undefined) return next;
  if (typeof next !== 'string') throw new HttpError(400, 'Invalid proxy URL');
  // A URL input may have percent-encoded the placeholder. Never save either form as a password.
  if (!next.replace(/%e2%80%a2/gi, '•').includes(MASK)) return next;
  if (stored && maskProxy(stored) === next && next !== MASK) return stored;
  throw new HttpError(400, 'Enter the proxy password again after changing the address or user.', 'PROXY_PASSWORD_REQUIRED');
}
