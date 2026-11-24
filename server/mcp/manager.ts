import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { MCP_MASK } from '../../shared/mcp-types.ts';
import type { McpServerConfig, McpServerState, McpTool } from '../../shared/mcp-types.ts';
import type { ToolSpec } from '../engines/native/protocols/types.ts';
import type { ToolEnv, ToolResult } from '../engines/native/tools/core.ts';
import type { ToolBinding } from '../engines/native/tools/profiles.ts';
import { dispatcherFor, fetchWith } from '../net.ts';
import { appVersion, dataDir } from '../paths.ts';
import type { Store } from '../store.ts';
import { HttpError, debounce, errMessage, expandHome, oneLine, readJsonSync, truncateMiddle, writeFileAtomic } from '../util.ts';

// Model Context Protocol client: connects to the servers the user configured and offers their
// tools to the built-in engine as `mcp__<server>__<tool>` (the naming Codex and Claude Code use).

/**
 * The protocol library, loaded when the first server is connected: someone who configured no
 * MCP server never pays for it.
 */
async function loadSdk() {
  const [client, stdio, http, sse, types] = await Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
    import('@modelcontextprotocol/sdk/client/sse.js'),
    import('@modelcontextprotocol/sdk/types.js'),
  ]);
  return {
    Client: client.Client,
    StdioClientTransport: stdio.StdioClientTransport,
    getDefaultEnvironment: stdio.getDefaultEnvironment,
    StreamableHTTPClientTransport: http.StreamableHTTPClientTransport,
    SSEClientTransport: sse.SSEClientTransport,
    ToolListChangedNotificationSchema: types.ToolListChangedNotificationSchema,
  };
}
let sdkLoading: ReturnType<typeof loadSdk> | undefined;
const mcpSdk = (): ReturnType<typeof loadSdk> => (sdkLoading ??= loadSdk().catch((e) => {
  sdkLoading = undefined;
  throw e;
}));

const CONNECT_TIMEOUT_MS = 30_000;
const DEFAULT_CALL_TIMEOUT_S = 120;
const MAX_OUTPUT = 60_000;
const NAME_RE = /^[A-Za-z0-9_-]{1,48}$/;
const SECRET_KEY_RE = /key|token|secret|passw|auth|cookie|credential/i;

interface RawTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  readOnly: boolean;
}

interface Conn {
  cfg: McpServerConfig;
  state: McpServerState['state'];
  error?: string;
  client?: Client;
  tools: RawTool[];
  connecting?: Promise<void>;
  serverName?: string;
  serverVersion?: string;
  instructions?: string;
  stderr: string;
  /** Bumped on every reconfiguration so late results of an old connection are ignored. */
  generation: number;
}

/** A tool binding that belongs to an MCP server (the engine applies MCP permission rules to it). */
export interface McpBinding extends ToolBinding {
  mcp: { server: string; tool: string; readOnly: boolean };
}

export function isMcpBinding(b: ToolBinding | undefined): b is McpBinding {
  return !!b && typeof (b as McpBinding).mcp === 'object';
}

/** `mcp__<server>__<tool>`, kept within the 64 characters function names may have. */
export function mcpToolName(server: string, tool: string): string {
  const clean = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_');
  const full = `mcp__${clean(server)}__${clean(tool)}`;
  if (full.length <= 64) return full;
  let h = 0;
  for (const ch of full) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return `${full.slice(0, 55)}_${h.toString(36).padStart(7, '0').slice(-8)}`;
}

function maskSecrets(map: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!map) return undefined;
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, v && SECRET_KEY_RE.test(k) ? MCP_MASK : v]));
}

/** Masked values coming back from a client mean "keep what is stored". */
function unmask(next: Record<string, string> | undefined, prev: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!next) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(next)) {
    if (typeof v !== 'string') continue;
    if (v === MCP_MASK) {
      if (prev?.[k] !== undefined) out[k] = prev[k];
    } else out[k] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `${VAR}` / `$VAR` / `%VAR%` in configured values are taken from this process's environment. */
function expandVars(value: string): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_]*)%/g, (m, a, b, c) => process.env[a ?? b ?? c] ?? m);
}

function expandMap(map: Record<string, string> | undefined): Record<string, string> {
  return Object.fromEntries(Object.entries(map ?? {}).map(([k, v]) => [k, expandVars(v)]));
}

function cleanSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return { type: 'object', properties: {} };
  const { $schema: _drop, ...rest } = schema as Record<string, unknown>;
  if (rest.type !== 'object') rest.type = 'object';
  if (!rest.properties || typeof rest.properties !== 'object') rest.properties = {};
  return rest;
}

export function normalizeConfig(input: Partial<McpServerConfig>, name: string, prev?: McpServerConfig): McpServerConfig {
  if (!NAME_RE.test(name)) throw new HttpError(400, 'The server name may only contain letters, digits, “_” and “-” (at most 48 characters).');
  const type = input.type === 'http' || input.type === 'sse' ? input.type : input.type === 'stdio' || input.command ? 'stdio' : input.url ? 'http' : undefined;
  if (!type) throw new HttpError(400, 'Give either a command (local server) or a URL (remote server).');
  const cfg: McpServerConfig = { name, type, enabled: input.enabled ?? prev?.enabled ?? true };
  if (type === 'stdio') {
    const command = String(input.command ?? '').trim();
    if (!command) throw new HttpError(400, 'A command is required for a local server.');
    cfg.command = command;
    cfg.args = Array.isArray(input.args) ? input.args.map(String) : [];
    cfg.env = unmask(input.env, prev?.env);
    if (input.cwd?.trim()) cfg.cwd = input.cwd.trim();
  } else {
    const url = String(input.url ?? '').trim();
    try {
      const u = new URL(url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('scheme');
    } catch {
      throw new HttpError(400, 'The server URL must start with http:// or https://.');
    }
    cfg.url = url;
    cfg.headers = unmask(input.headers, prev?.headers);
  }
  if (Array.isArray(input.disabledTools) && input.disabledTools.length) cfg.disabledTools = [...new Set(input.disabledTools.map(String))];
  const t = Number(input.timeoutSecs);
  if (Number.isFinite(t) && t > 0) cfg.timeoutSecs = Math.min(3600, Math.max(5, Math.round(t)));
  if (input.source ?? prev?.source) cfg.source = input.source ?? prev?.source;
  return cfg;
}

export class McpManager {
  private conns = new Map<string, Conn>();
  private readonly store: Store;
  private readonly file: string;
  private save = debounce(() => writeFileAtomic(this.file, JSON.stringify({ servers: [...this.conns.values()].map((c) => c.cfg) }, null, 1)), 150);

  constructor(store: Store, file = dataDir('mcp.json')) {
    this.store = store;
    this.file = file;
  }

  load(): void {
    const data = readJsonSync<{ servers?: McpServerConfig[] }>(this.file, {});
    for (const raw of data.servers ?? []) {
      try {
        const cfg = normalizeConfig(raw, raw.name);
        this.conns.set(cfg.name, { cfg, state: cfg.enabled ? 'idle' : 'disabled', tools: [], stderr: '', generation: 0 });
      } catch (e) {
        console.error('[mcp] ignoring an invalid server entry:', errMessage(e));
      }
    }
  }

  flush(): Promise<void> {
    return this.save.flush();
  }

  // ───────────── configuration ─────────────

  private publicState(c: Conn): McpServerState {
    const off = new Set(c.cfg.disabledTools ?? []);
    const tools: McpTool[] = c.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, readOnly: t.readOnly || undefined, enabled: !off.has(t.name) }));
    return { ...c.cfg, env: maskSecrets(c.cfg.env), headers: maskSecrets(c.cfg.headers), state: c.state, error: c.error, serverName: c.serverName, serverVersion: c.serverVersion, tools };
  }

  list(): McpServerState[] {
    return [...this.conns.values()].map((c) => this.publicState(c)).sort((a, b) => a.name.localeCompare(b.name));
  }

  has(name: string): boolean {
    return this.conns.has(name);
  }

  private changed(persist = true): void {
    if (persist) this.save();
    this.store.bus.emit({ t: 'mcp', servers: this.list() });
  }

  /** Create or replace a server; connection settings changes reconnect it. */
  upsert(name: string, input: Partial<McpServerConfig>): McpServerState {
    const prev = this.conns.get(name);
    const cfg = normalizeConfig(input, name, prev?.cfg);
    if (prev) {
      const same = JSON.stringify({ ...prev.cfg, disabledTools: undefined, enabled: true }) === JSON.stringify({ ...cfg, disabledTools: undefined, enabled: true });
      prev.cfg = cfg;
      if (!cfg.enabled) {
        void this.disconnect(prev);
        prev.state = 'disabled';
      } else if (!same || prev.state === 'disabled' || prev.state === 'error') {
        void this.disconnect(prev).then(() => this.ensure(prev));
        prev.state = 'idle';
        prev.error = undefined;
      }
      this.changed();
      return this.publicState(prev);
    }
    const conn: Conn = { cfg, state: cfg.enabled ? 'idle' : 'disabled', tools: [], stderr: '', generation: 0 };
    this.conns.set(name, conn);
    if (cfg.enabled) void this.ensure(conn);
    this.changed();
    return this.publicState(conn);
  }

  async remove(name: string): Promise<void> {
    const c = this.conns.get(name);
    if (!c) return;
    this.conns.delete(name);
    await this.disconnect(c);
    this.changed();
  }

  async restart(name: string): Promise<McpServerState> {
    const c = this.conns.get(name);
    if (!c) throw new HttpError(404, 'MCP server not found');
    await this.disconnect(c);
    if (c.cfg.enabled) {
      c.state = 'idle';
      c.error = undefined;
      await this.ensure(c);
    }
    return this.publicState(c);
  }

  // ───────────── connections ─────────────

  private async disconnect(c: Conn): Promise<void> {
    c.generation++;
    const client = c.client;
    c.client = undefined;
    c.connecting = undefined;
    c.tools = [];
    if (client) await client.close().catch(() => {});
  }

  private ensure(c: Conn): Promise<void> {
    if (!c.cfg.enabled || c.state === 'ready') return Promise.resolve();
    if (c.connecting) return c.connecting;
    const gen = ++c.generation;
    c.state = 'connecting';
    c.error = undefined;
    c.stderr = '';
    this.changed(false);
    const run = this.connect(c, gen)
      .then(() => {
        if (c.generation !== gen) return;
        c.state = 'ready';
      })
      .catch((e) => {
        if (c.generation !== gen) return;
        c.state = 'error';
        const tail = oneLine(c.stderr.trim().split('\n').slice(-3).join(' '), 300);
        c.error = `${oneLine(errMessage(e), 300)}${tail ? ` (${tail})` : ''}`;
        c.client = undefined;
      })
      .finally(() => {
        if (c.generation !== gen) return;
        c.connecting = undefined;
        this.changed(false);
      });
    c.connecting = run;
    return run;
  }

  private async open(c: Conn, kind: McpServerConfig['type']): Promise<Client> {
    const { cfg } = c;
    const { Client, StdioClientTransport, getDefaultEnvironment, SSEClientTransport, StreamableHTTPClientTransport } = await mcpSdk();
    const client = new Client({ name: 'super-codex', version: appVersion() }, { capabilities: {} });
    if (kind === 'stdio') {
      const transport = new StdioClientTransport({
        command: expandHome(expandVars(cfg.command!)),
        args: (cfg.args ?? []).map(expandVars),
        env: { ...getDefaultEnvironment(), ...expandMap(cfg.env) },
        cwd: cfg.cwd ? expandHome(cfg.cwd) : os.homedir(),
        stderr: 'pipe',
      });
      transport.stderr?.on('data', (d: Buffer) => {
        c.stderr = (c.stderr + d.toString('utf8')).slice(-4000);
      });
      await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
      return client;
    }
    const fetchImpl = fetchWith(dispatcherFor(this.store.settings));
    const init = { headers: expandMap(cfg.headers) };
    const url = new URL(cfg.url!);
    const transport = kind === 'sse' ? new SSEClientTransport(url, { requestInit: init, fetch: fetchImpl }) : new StreamableHTTPClientTransport(url, { requestInit: init, fetch: fetchImpl });
    await client.connect(transport, { timeout: CONNECT_TIMEOUT_MS });
    return client;
  }

  private async connect(c: Conn, gen: number): Promise<void> {
    let client: Client;
    try {
      client = await this.open(c, c.cfg.type);
    } catch (e) {
      // Servers that predate streamable HTTP only speak SSE on the same URL.
      if (c.cfg.type !== 'http' || /401|403|unauthor/i.test(errMessage(e))) throw e;
      client = await this.open(c, 'sse');
    }
    if (c.generation !== gen) {
      await client.close().catch(() => {});
      return;
    }
    c.client = client;
    const info = client.getServerVersion();
    c.serverName = info?.name;
    c.serverVersion = info?.version;
    c.instructions = client.getInstructions();
    client.onclose = () => {
      if (c.client !== client) return;
      c.client = undefined;
      c.tools = [];
      c.state = c.cfg.enabled ? 'idle' : 'disabled';
      this.changed(false);
    };
    client.onerror = (e) => {
      c.stderr = (c.stderr + `\n${errMessage(e)}`).slice(-4000);
    };
    const { ToolListChangedNotificationSchema } = await mcpSdk();
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => {
      void this.readTools(c, client)
        .then(() => this.changed(false))
        .catch(() => {});
    });
    await this.readTools(c, client);
  }

  private async readTools(c: Conn, client: Client): Promise<void> {
    const tools: RawTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_TIMEOUT_MS });
      for (const t of r.tools) {
        tools.push({ name: t.name, title: t.title ?? t.annotations?.title, description: t.description, inputSchema: cleanSchema(t.inputSchema), readOnly: t.annotations?.readOnlyHint === true });
      }
      cursor = r.nextCursor;
      if (!cursor) break;
    }
    if (c.client === client) c.tools = tools;
  }

  /** Start connecting every enabled server and wait (briefly) for them, so a turn sees their tools. */
  async ready(timeoutMs = 8000): Promise<void> {
    const pending = [...this.conns.values()].filter((c) => c.cfg.enabled && c.state !== 'ready' && c.state !== 'error').map((c) => this.ensure(c));
    if (!pending.length) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(pending), new Promise((r) => (timer = setTimeout(r, timeoutMs)))]);
    if (timer) clearTimeout(timer);
  }

  /**
   * Enabled servers with their real values, for engines that run their own MCP client
   * (Claude Code, ACP agents). `except` leaves out the servers imported from that harness,
   * which already loads them from its own configuration.
   */
  exportConfigs(except?: string): McpServerConfig[] {
    return [...this.conns.values()]
      .filter((c) => c.cfg.enabled && (!except || c.cfg.source !== except))
      .map((c) => ({ ...c.cfg, command: c.cfg.command ? expandHome(expandVars(c.cfg.command)) : undefined, args: c.cfg.args?.map(expandVars), env: c.cfg.env ? expandMap(c.cfg.env) : undefined, headers: c.cfg.headers ? expandMap(c.cfg.headers) : undefined }));
  }

  /** Guidance each connected server gave about how to use it. */
  instructions(): { server: string; text: string }[] {
    return [...this.conns.values()].filter((c) => c.state === 'ready' && c.instructions?.trim()).map((c) => ({ server: c.cfg.name, text: c.instructions!.trim() }));
  }

  // ───────────── tools for the built-in engine ─────────────

  bindings(): McpBinding[] {
    const out: McpBinding[] = [];
    const taken = new Set<string>();
    for (const c of this.conns.values()) {
      if (c.state !== 'ready') continue;
      const off = new Set(c.cfg.disabledTools ?? []);
      for (const t of c.tools) {
        if (off.has(t.name)) continue;
        const name = mcpToolName(c.cfg.name, t.name);
        if (taken.has(name)) continue;
        taken.add(name);
        const server = c.cfg.name;
        const spec: ToolSpec = { name, description: truncateMiddle(`${t.description?.trim() || t.title || t.name} (tool \`${t.name}\` of the MCP server "${server}")`, 1500).text, parameters: t.inputSchema };
        out.push({
          spec,
          kind: 'mcp',
          access: 'network',
          parallel: t.readOnly,
          title: (args: unknown) => {
            const brief = args && typeof args === 'object' ? oneLine(Object.values(args as Record<string, unknown>).filter((v) => typeof v === 'string' || typeof v === 'number').join(' '), 160) : '';
            return `${server} · ${t.title ?? t.name}${brief ? `  ${brief}` : ''}`;
          },
          run: (env: ToolEnv, args: unknown) => this.call(server, t.name, (args ?? {}) as Record<string, unknown>, env.signal),
          mcp: { server, tool: t.name, readOnly: t.readOnly },
        });
      }
    }
    return out;
  }

  async call(server: string, tool: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const c = this.conns.get(server);
    if (!c || !c.cfg.enabled) return { output: `The MCP server "${server}" is not available.`, isError: true };
    if (c.state !== 'ready') await this.ensure(c);
    const client = c.client;
    if (!client) return { output: `The MCP server "${server}" is not connected${c.error ? `: ${c.error}` : '.'}`, isError: true };
    let res: Awaited<ReturnType<Client['callTool']>>;
    try {
      res = await client.callTool({ name: tool, arguments: args }, undefined, { signal, timeout: (c.cfg.timeoutSecs ?? DEFAULT_CALL_TIMEOUT_S) * 1000, resetTimeoutOnProgress: true });
    } catch (e) {
      if (signal?.aborted) throw e;
      return { output: `The MCP tool call failed: ${errMessage(e)}`, isError: true };
    }
    const texts: string[] = [];
    const images: NonNullable<ToolResult['images']> = [];
    const content = Array.isArray(res.content) ? (res.content as Record<string, unknown>[]) : [];
    for (const block of content) {
      if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
      else if (block.type === 'image' && typeof block.data === 'string') {
        const mediaType = typeof block.mimeType === 'string' ? block.mimeType : 'image/png';
        try {
          const dir = dataDir('tmp', 'mcp');
          fs.mkdirSync(dir, { recursive: true });
          const file = path.join(dir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${mediaType.split('/')[1]?.replace('jpeg', 'jpg') || 'png'}`);
          fs.writeFileSync(file, Buffer.from(block.data, 'base64'));
          images.push({ mediaType, path: file });
        } catch {
          texts.push('[image could not be stored]');
        }
      } else if (block.type === 'resource' && block.resource && typeof block.resource === 'object') {
        const r = block.resource as { uri?: string; text?: string; mimeType?: string };
        texts.push(typeof r.text === 'string' ? `[${r.uri ?? 'resource'}]\n${r.text}` : `[resource ${r.uri ?? ''}${r.mimeType ? ` (${r.mimeType})` : ''}]`);
      } else if (block.type === 'resource_link') texts.push(`[resource link] ${String(block.uri ?? '')}${block.name ? ` (${String(block.name)})` : ''}`);
      else if (typeof block.type === 'string') texts.push(`[${block.type}]`);
    }
    if (!texts.length && res.structuredContent !== undefined) texts.push(JSON.stringify(res.structuredContent, null, 2));
    const text = texts.join('\n').trim() || (images.length ? `${images.length} image(s) returned.` : '(no output)');
    return { output: truncateMiddle(text, MAX_OUTPUT).text, isError: res.isError === true || undefined, images: images.length ? images : undefined };
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.conns.values()].map((c) => this.disconnect(c)));
    await this.save.flush();
  }
}
