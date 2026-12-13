/** Follow a successful rebind only for a browser connected directly to the old listener.
 * A development server or reverse proxy keeps its own address. */
export function listenerUrl(href: string, before: number | undefined, bound: string | null): string | undefined {
  if (!before || !bound || !/^\d{1,5}$/.test(bound)) return;
  const port = Number(bound);
  if (port < 1 || port > 65535 || port === before) return;
  const url = new URL(href);
  if (Number(url.port || (url.protocol === 'https:' ? 443 : 80)) !== before) return;
  url.port = bound;
  if (url.hash.includes('pair=')) url.hash = '';
  return url.href;
}
