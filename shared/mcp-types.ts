// Contract for Model Context Protocol servers. Type-only, shared by the server and the web client.
//
// REST surface:
//   GET    /api/mcp                    → McpServerState[]
//   PUT    /api/mcp/:name              McpServerConfig → McpServerState   (create or replace; masked values are kept)
//   DELETE /api/mcp/:name              → { ok: true }
//   POST   /api/mcp/:name/restart      → McpServerState                   (reconnect and list tools again)
//   GET    /api/mcp/discover           → McpCandidate[]                   (servers configured in other harnesses)
//   POST   /api/mcp/import             { keys: string[] } → McpImportResult  (added servers, and the ones that failed)
// Live updates arrive as the `mcp` server event.

/**
 * Shown instead of secret values: environment and header values, credentials in the URL (password,
 * `?api_key=…`), and secret-looking arguments (`--token …`, `KEY=…`). Sending it back means "unchanged".
 */
export const MCP_MASK = '••••••';

export interface McpServerConfig {
  /** Unique key (letters, digits, `_`, `-`); also the prefix of its tools: `mcp__<name>__<tool>`. */
  name: string;
  /** `stdio`: a local command · `http`: streamable HTTP (falls back to SSE) · `sse`: legacy SSE endpoint. */
  type: 'stdio' | 'http' | 'sse';
  enabled: boolean;
  command?: string;
  args?: string[];
  /** Extra environment for a stdio server. */
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  /** Tools the user switched off. */
  disabledTools?: string[];
  /** Per-call timeout in seconds (default 120). */
  timeoutSecs?: number;
  /** Harness this entry was imported from (`claude-code`, `codex`, `opencode`…). */
  source?: string;
}

export interface McpTool {
  name: string;
  title?: string;
  description?: string;
  /** The server marks it as not changing anything (`readOnlyHint`). */
  readOnly?: boolean;
  enabled: boolean;
}

export interface McpServerState extends McpServerConfig {
  state: 'disabled' | 'idle' | 'connecting' | 'ready' | 'error';
  error?: string;
  serverName?: string;
  serverVersion?: string;
  tools: McpTool[];
}

/** A server found in another harness's configuration. */
export interface McpCandidate {
  key: string;
  name: string;
  /** `claude-code`, `claude-desktop`, `codex`, `gemini-cli`, `qwen-code`, `opencode`, `cursor`, `vscode`, `cc-switch`… */
  source: string;
  sourceLabel: string;
  type: McpServerConfig['type'];
  /** The command line or URL, without secrets. */
  summary: string;
  /** A server with this name is already configured here. */
  exists: boolean;
}

/** A candidate that `POST /api/mcp/import` could not bring in, and why. */
export interface McpImportFailure {
  key: string;
  name: string;
  /** Label of the tool it was found in. */
  source: string;
  error: string;
}

/** `POST /api/mcp/import`: the servers that were added, and the ones that were not. */
export interface McpImportResult {
  servers: McpServerState[];
  failed: McpImportFailure[];
}
