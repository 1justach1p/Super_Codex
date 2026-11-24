import type { Provider, ProviderPreset } from '../../shared/types.ts';
import { describeError } from '../engines/native/engine.ts';
import { USER_AGENT } from '../engines/native/protocols/common.ts';
import type { Router } from '../http.ts';
import { appVersion } from '../paths.ts';
import type { Runtime } from '../runtime.ts';
import { HttpError } from '../util.ts';
import { enrichModel } from './models.ts';
import { lookupModelMetadata } from './modelsdev.ts';
import { PRESETS } from './presets.ts';
import { unmaskProxy } from './registry.ts';
import { checkProvider } from './tools/check.ts';
import { deepLinkProviderInput, previewDeepLink } from './tools/deeplink.ts';
import { draftProvider, redactSecrets } from './tools/draft.ts';
import type { DraftInput } from './tools/draft.ts';
import { listProviderModels } from './tools/modelFetch.ts';
import { testEndpoints } from './tools/speedtest.ts';

export interface UserAgentPreset {
  label: string;
  value: string;
  description?: string;
}

/**
 * Honest User-Agent values only. CC Switch's own list poses as official first-party clients
 * (`claude-cli`, `claude-code`…) to get past subscription whitelists; it is deliberately not offered.
 */
export function userAgentPresets(): UserAgentPreset[] {
  return [
    { label: 'Super Codex (default)', value: USER_AGENT, description: 'What the built-in engine sends when nothing is set.' },
    { label: 'Super Codex (short)', value: `SuperCodex/${appVersion()}`, description: 'For gateways that reject long or unusual User-Agent strings.' },
  ];
}

export interface PresetGroup {
  vendor: string;
  name: string;
  icon?: string;
  iconColor?: string;
  category: ProviderPreset['category'];
  presetIds: string[];
  aliases?: string[];
  website?: string;
}

/** One row per vendor: its editions (protocol / plan / region) in the order `PRESETS` lists them. */
export function presetGroups(presets: readonly ProviderPreset[] = PRESETS): PresetGroup[] {
  const groups = new Map<string, PresetGroup>();
  for (const p of presets) {
    const key = p.vendor ?? p.id;
    let g = groups.get(key);
    if (!g) {
      g = { vendor: key, name: p.vendorName ?? p.name, category: p.category, presetIds: [] };
      groups.set(key, g);
    }
    g.presetIds.push(p.id);
    g.icon ??= p.icon;
    g.iconColor ??= p.iconColor;
    g.website ??= p.website;
    if (p.aliases?.length) g.aliases = [...new Set([...(g.aliases ?? []), ...p.aliases])];
  }
  return [...groups.values()].map((g) => Object.fromEntries(Object.entries(g).filter(([, v]) => v !== undefined)) as unknown as PresetGroup);
}

/** Tool failures that come from the provider are a 502 with a readable message (secrets scrubbed). */
async function upstream<T>(p: Provider, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(502, redactSecrets(describeError(e), p));
  }
}

function draftInput(body: any): DraftInput {
  const b = body && typeof body === 'object' ? body : {};
  return { providerId: b.providerId, type: b.type, baseUrl: b.baseUrl, apiKey: b.apiKey, headers: b.headers, options: b.options, proxy: b.proxy, modelsUrl: b.modelsUrl };
}

/** Provider tooling routes under /api/provider-tools/* (speed test, draft model listing, checks…). */
export function registerProviderToolRoutes(r: Router, deps: { runtime: Runtime }): void {
  const { runtime } = deps;
  const registry = runtime.registry;
  const settings = () => runtime.store.settings;

  r.post('/api/provider-tools/speedtest', async (c) => {
    const urls = c.body?.urls;
    if (!Array.isArray(urls)) throw new HttpError(400, 'urls must be a list');
    const stored = c.body?.providerId ? registry.get(String(c.body.providerId)) : undefined;
    if (c.body?.providerId && !stored) throw new HttpError(404, 'Provider not found');
    // A masked proxy password from the form stands for the stored one (same proxy only).
    const proxy = typeof c.body?.proxy === 'string' && c.body.proxy.trim() ? (unmaskProxy(c.body.proxy.trim(), stored?.proxy) ?? 'auto') : (stored?.proxy ?? 'auto');
    return testEndpoints(urls, { settings: settings(), proxy, timeoutSecs: c.body?.timeoutSecs, userAgent: stored?.options?.userAgent });
  });

  r.post('/api/provider-tools/models', async (c) => {
    const p = draftProvider(registry, draftInput(c.body));
    return upstream(p, async () => (await listProviderModels(p, settings())).map(enrichModel));
  });

  r.post('/api/provider-tools/check', async (c) => {
    const b = c.body ?? {};
    if (!b.providerId && !b.draft) throw new HttpError(400, 'providerId or draft is required');
    const p = draftProvider(registry, { ...draftInput(b.draft ?? {}), providerId: b.providerId });
    const result = await checkProvider(p, settings(), typeof b.model === 'string' ? b.model : undefined);
    if (result.message) result.message = redactSecrets(result.message, p);
    return result;
  });

  r.post('/api/provider-tools/deeplink/parse', (c) => previewDeepLink(c.body?.url));
  r.post('/api/provider-tools/deeplink/import', (c) => registry.view(registry.create(deepLinkProviderInput(c.body?.url))));

  r.post('/api/provider-tools/endpoints/add', (c) => registry.view(registry.addEndpoint(String(c.body?.providerId ?? ''), c.body?.url)));
  r.post('/api/provider-tools/endpoints/remove', (c) => registry.view(registry.removeEndpoint(String(c.body?.providerId ?? ''), c.body?.url)));

  r.get('/api/provider-tools/user-agents', () => userAgentPresets());
  r.get('/api/provider-tools/preset-groups', () => presetGroups());

  r.get('/api/provider-tools/model-metadata', async (c) => {
    const ids = [...new Set((c.query.get('ids') ?? '').split(',').map((s) => s.trim()).filter(Boolean))].slice(0, 500);
    if (!ids.length) return {};
    const baseUrl = c.query.get('baseUrl') ?? undefined;
    return lookupModelMetadata(ids, settings(), baseUrl || undefined);
  });
}
