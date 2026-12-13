import { MASKED_VALUE } from '../../providerTools.ts';

export const hasProxyMask = (s: string) => s.replace(/%e2%80%a2/gi, '•').includes(MASKED_VALUE);

/** An unchanged mask is a reference to one stored URL, never part of a new password. */
export function proxyProblem(value: string, stored?: string): string | undefined {
  const s = value.trim();
  if (hasProxyMask(s)) return s === stored ? undefined : 'mcp.err.restoreUrl';
  if (/^(?:https?|socks5?):\/\/\S+$/i.test(s)) {
    try {
      if (new URL(s).hostname) return;
    } catch { /* malformed address or port */ }
  }
  return 'provider.err.proxy';
}

/** Keep the URL's original spelling so a JSON round trip never rewrites the address. */
export function proxyPreview(value: string): string {
  const at = value.lastIndexOf('@');
  if (at < 0) return value;
  const scheme = value.indexOf('://');
  if (scheme < 0) return MASKED_VALUE;
  const colon = value.indexOf(':', scheme + 3);
  if (colon < 0 || colon >= at) return value;
  return value.slice(0, colon + 1) + MASKED_VALUE + value.slice(at);
}

/** A stored password is a hint, not editable text. Also hide a newly pasted credential. */
export function proxyField(value: string) {
  const masked = hasProxyMask(value);
  return {
    value: masked ? '' : value,
    placeholder: masked ? proxyPreview(value) : 'http://127.0.0.1:7890',
    type: masked || value.includes('@') || /:\/\/[^/?#@:]+:[^\d]/.test(value) ? 'password' : 'text',
    inputMode: 'url' as const,
    autoComplete: 'new-password',
  };
}
