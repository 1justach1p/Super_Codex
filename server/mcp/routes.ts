import type { McpCandidate, McpServerState } from '../../shared/mcp-types.ts';
import type { Router } from '../http.ts';
import type { Runtime } from '../runtime.ts';
import { HttpError } from '../util.ts';
import { candidateOf, discoverServers } from './discover.ts';
import type { McpManager } from './manager.ts';

/** REST surface for MCP servers (contract: shared/mcp-types.ts). */
export function registerMcpRoutes(r: Router, deps: { runtime: Runtime; mcp: McpManager }): void {
  const { mcp, runtime } = deps;
  const found = () => discoverServers({ workspaces: [...runtime.store.workspaces.values()].map((w) => w.path) });

  r.get('/api/mcp', (): McpServerState[] => mcp.list());

  // Static paths first: `discover` and `import` must not be taken for server names.
  r.get('/api/mcp/discover', (): McpCandidate[] => found().map((f) => candidateOf(f, (name) => mcp.has(name))));

  r.post('/api/mcp/import', (c): McpServerState[] => {
    const keys = new Set(Array.isArray(c.body?.keys) ? c.body.keys.map(String) : []);
    const out: McpServerState[] = [];
    for (const f of found()) {
      if (!keys.has(f.key)) continue;
      // Never overwrite a server the user already has under that name.
      let name = f.config.name;
      for (let i = 2; mcp.has(name) && i < 50; i++) name = `${f.config.name}_${i}`.slice(0, 48);
      out.push(mcp.upsert(name, { ...f.config, name, enabled: f.config.enabled ?? true, source: f.source }));
    }
    return out;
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
