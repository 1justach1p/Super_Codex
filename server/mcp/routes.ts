import type { McpCandidate, McpImportFailure, McpImportResult, McpServerState } from '../../shared/mcp-types.ts';
import type { Router } from '../http.ts';
import type { Runtime } from '../runtime.ts';
import { HttpError, errMessage } from '../util.ts';
import { candidateOf, discoverServers } from './discover.ts';
import type { McpManager } from './manager.ts';

/** `base`, or `base_2`, `base_3`… cut so the suffix always fits the 48 characters a name may have. */
export function freeName(base: string, taken: (name: string) => boolean): string | undefined {
  if (!taken(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const suffix = `_${i}`;
    const name = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!taken(name)) return name;
  }
  return undefined;
}

/** REST surface for MCP servers (contract: shared/mcp-types.ts). */
export function registerMcpRoutes(r: Router, deps: { runtime: Runtime; mcp: McpManager }): void {
  const { mcp, runtime } = deps;
  const found = () => discoverServers({ workspaces: [...runtime.store.workspaces.values()].map((w) => w.path) });

  r.get('/api/mcp', (): McpServerState[] => mcp.list());

  // Static paths first: `discover` and `import` must not be taken for server names.
  r.get('/api/mcp/discover', (): McpCandidate[] => found().map((f) => candidateOf(f, (name) => mcp.has(name))));

  r.post('/api/mcp/import', (c): McpImportResult => {
    const keys = new Set(Array.isArray(c.body?.keys) ? c.body.keys.map(String) : []);
    const out: McpServerState[] = [];
    const failed: McpImportFailure[] = [];
    for (const f of found()) {
      if (!keys.has(f.key)) continue;
      // Never overwrite a server the user already has under that name.
      const name = freeName(f.config.name, (n) => mcp.has(n));
      try {
        if (!name) throw new HttpError(409, 'too many servers with this name');
        out.push(mcp.upsert(name, { ...f.config, name, enabled: f.config.enabled ?? true, source: f.source }));
      } catch (e) {
        // One entry that cannot be used does not stop the others; the client lists it.
        failed.push({ key: f.key, name: f.config.name, source: f.sourceLabel, error: errMessage(e) });
      }
    }
    if (failed.length) console.warn('[mcp] some servers were not imported:', failed.map((x) => `${x.name} (${x.source}): ${x.error}`).join('; '));
    return { servers: out, failed };
  });

  r.put('/api/mcp/:name', (c): McpServerState => {
    if (!c.body || typeof c.body !== 'object') throw new HttpError(400, 'A server configuration is required');
    return mcp.upsert(c.params.name, c.body);
  });

  r.del('/api/mcp/:name', async (c) => {
    await mcp.remove(c.params.name);
    return { ok: true };
  });

  r.post('/api/mcp/:name/restart', (c) => mcp.restart(c.params.name));
}
