import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { McpCandidate, McpServerConfig } from '../../shared/mcp-types.ts';
import { errMessage } from '../util.ts';
import { maskArgs, maskUrl } from './manager.ts';

// Finds the MCP servers the user already configured in other harnesses, so they can be
// brought over with one click. Every reader is tolerant: a missing or malformed file simply
// contributes nothing. Configurations are read on this machine only and are never sent to a
// client with their secret values (see `McpManager.publicState`).

export interface FoundServer {
  key: string;
  source: string;
  sourceLabel: string;
  config: Omit<McpServerConfig, 'enabled'> & { enabled?: boolean };
}

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const strMap = (v: unknown): Record<string, string> | undefined => {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v)) if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') out[k] = String(val);
  return Object.keys(out).length ? out : undefined;
};
const strList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x) => typeof x === 'string' || typeof x === 'number').map(String) : []);

/** JSON with comments and trailing commas (opencode.jsonc, VS Code settings). */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else out += ch;
  }
  // Trailing commas, outside strings only (a value may well contain ", ]").
  let res = '';
  inStr = false;
  esc = false;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (inStr) {
      res += ch;
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === ',') {
      let j = i + 1;
      while (j < out.length && /\s/.test(out[j])) j++;
      if (out[j] === '}' || out[j] === ']') continue;
    }
    res += ch;
  }
  return JSON.parse(res);
}

function readJson(file: string): unknown {
  try {
    return parseJsonc(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return undefined;
  }
}

function safeName(name: string): string {
  return name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'server';
}

/** The `{ command, args, env } | { url, headers }` shape shared by Claude Code, Cursor, Gemini CLI… */
function fromStandard(name: string, raw: unknown): FoundServer['config'] | undefined {
  if (!isObj(raw)) return undefined;
  const url = typeof raw.url === 'string' ? raw.url : typeof raw.httpUrl === 'string' ? raw.httpUrl : typeof raw.serverUrl === 'string' ? raw.serverUrl : undefined;
  const enabled = raw.disabled === true || raw.enabled === false ? false : undefined;
  if (typeof raw.command === 'string' && raw.command.trim()) {
    return { name: safeName(name), type: 'stdio', command: raw.command, args: strList(raw.args), env: strMap(raw.env), cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined, enabled };
  }
  if (url) {
    // Gemini CLI: `url` is SSE and `httpUrl` streamable HTTP; elsewhere `type` / `transport` says which.
    const kind = String(raw.type ?? raw.transport ?? '').toLowerCase();
    const sse = kind === 'sse' || (typeof raw.httpUrl !== 'string' && kind === '' && /\/sse\/?$/.test(url));
    return { name: safeName(name), type: sse ? 'sse' : 'http', url, headers: strMap(raw.headers), enabled };
  }
  return undefined;
}

function fromStandardMap(source: string, label: string, map: unknown): FoundServer[] {
  if (!isObj(map)) return [];
  const out: FoundServer[] = [];
  for (const [name, raw] of Object.entries(map)) {
    const config = fromStandard(name, raw);
    if (config) out.push({ key: `${source}:${name}`, source, sourceLabel: label, config });
  }
  return out;
}

function codexServers(home: string): FoundServer[] {
  const dir = process.env.CODEX_HOME || path.join(home, '.codex');
  let doc: Obj;
  try {
    doc = parseToml(fs.readFileSync(path.join(dir, 'config.toml'), 'utf8')) as Obj;
  } catch {
    return [];
  }
  const out: FoundServer[] = [];
  for (const [name, raw] of Object.entries(isObj(doc.mcp_servers) ? doc.mcp_servers : {})) {
    if (!isObj(raw)) continue;
    const enabled = raw.enabled === false ? false : undefined;
    const timeout = Number(raw.tool_timeout_sec);
    let config: FoundServer['config'] | undefined;
    if (typeof raw.command === 'string') config = { name: safeName(name), type: 'stdio', command: raw.command, args: strList(raw.args), env: strMap(raw.env), cwd: typeof raw.cwd === 'string' ? raw.cwd : undefined, enabled };
    else if (typeof raw.url === 'string') {
      const headers = { ...(strMap(raw.http_headers) ?? {}) };
      // Codex keeps the token in an environment variable; refer to it the same way.
      if (typeof raw.bearer_token_env_var === 'string' && raw.bearer_token_env_var) headers.Authorization = `Bearer \${${raw.bearer_token_env_var}}`;
      for (const [h, envName] of Object.entries(strMap(raw.env_http_headers) ?? {})) headers[h] = `\${${envName}}`;
      config = { name: safeName(name), type: 'http', url: raw.url, headers: Object.keys(headers).length ? headers : undefined, enabled };
    }
    if (!config) continue;
    if (Number.isFinite(timeout) && timeout > 0) config.timeoutSecs = timeout;
    out.push({ key: `codex:${name}`, source: 'codex', sourceLabel: 'Codex', config });
  }
  return out;
}

function opencodeServers(home: string): FoundServer[] {
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  const out: FoundServer[] = [];
  for (const file of ['opencode.jsonc', 'opencode.json', 'config.json']) {
    const doc = readJson(path.join(dir, file));
    if (!isObj(doc) || !isObj(doc.mcp)) continue;
    for (const [name, raw] of Object.entries(doc.mcp)) {
      if (!isObj(raw)) continue;
      const enabled = raw.enabled === false ? false : undefined;
      const cmd = strList(raw.command);
      if (raw.type === 'remote' && typeof raw.url === 'string') out.push({ key: `opencode:${name}`, source: 'opencode', sourceLabel: 'opencode', config: { name: safeName(name), type: 'http', url: raw.url, headers: strMap(raw.headers), enabled } });
      else if (cmd.length) out.push({ key: `opencode:${name}`, source: 'opencode', sourceLabel: 'opencode', config: { name: safeName(name), type: 'stdio', command: cmd[0], args: cmd.slice(1), env: strMap(raw.environment), enabled } });
    }
    break;
  }
  return out;
}

function ccSwitchServers(home: string): FoundServer[] {
  const file = path.join(home, '.cc-switch', 'cc-switch.db');
  if (!fs.existsSync(file)) return [];
  try {
    const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
    if (!sqlite) return [];
    const db = new sqlite.DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare('SELECT id, name, server_config FROM mcp_servers').all() as { id: string; name: string; server_config: string }[];
      const out: FoundServer[] = [];
      for (const r of rows) {
        let raw: unknown;
        try {
          raw = JSON.parse(r.server_config);
        } catch {
          continue;
        }
        const config = fromStandard(r.name || r.id, raw);
        if (config) out.push({ key: `cc-switch:${r.id}`, source: 'cc-switch', sourceLabel: 'CC Switch', config });
      }
      return out;
    } finally {
      db.close();
    }
  } catch (e) {
    console.error('[mcp] could not read CC Switch servers:', errMessage(e));
    return [];
  }
}

/** Every MCP server found in the other harnesses on this machine (and in the given workspaces). */
export function discoverServers(opts: { home?: string; workspaces?: string[]; platform?: NodeJS.Platform } = {}): FoundServer[] {
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const found: FoundServer[] = [];
  const std = (source: string, label: string, file: string, key = 'mcpServers') => {
    const doc = readJson(file);
    if (isObj(doc)) found.push(...fromStandardMap(source, label, doc[key]));
  };

  const claudeDir = process.env.CLAUDE_CONFIG_DIR;
  const claudeFile = claudeDir ? path.join(claudeDir, '.claude.json') : path.join(home, '.claude.json');
  std('claude-code', 'Claude Code', claudeFile);
  // `claude mcp add` keeps servers per project by default (the "local" scope).
  const claudeDoc = readJson(claudeFile);
  if (isObj(claudeDoc) && isObj(claudeDoc.projects)) for (const proj of Object.values(claudeDoc.projects)) if (isObj(proj)) found.push(...fromStandardMap('claude-code', 'Claude Code', proj.mcpServers));
  for (const ws of opts.workspaces ?? []) std('claude-code', 'Claude Code', path.join(ws, '.mcp.json'));
  std('claude-desktop', 'Claude Desktop', path.join(appData, 'Claude', 'claude_desktop_config.json'));
  if (platform === 'darwin') std('claude-desktop', 'Claude Desktop', path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  found.push(...codexServers(home));
  std('gemini-cli', 'Gemini CLI', path.join(home, '.gemini', 'settings.json'));
  std('qwen-code', 'Qwen Code', path.join(home, '.qwen', 'settings.json'));
  found.push(...opencodeServers(home));
  std('kimi-code', 'Kimi Code', path.join(home, '.kimi-code', 'mcp.json'));
  std('kimi-code', 'Kimi Code', path.join(home, '.kimi', 'mcp.json'));
  std('cursor', 'Cursor', path.join(home, '.cursor', 'mcp.json'));
  const configRoot = platform === 'darwin' ? path.join(home, 'Library', 'Application Support')
    : platform === 'win32' ? appData : process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  std('vscode', 'VS Code', path.join(configRoot, 'Code', 'User', 'mcp.json'), 'servers');
  std('copilot-cli', 'Copilot CLI', path.join(home, '.copilot', 'mcp-config.json'));
  found.push(...ccSwitchServers(home));

  // The same server is often registered in several harnesses: keep the first of each identity.
  const seen = new Set<string>();
  const out = found.filter((f) => {
    const id = f.config.type === 'stdio' ? `${f.config.command} ${(f.config.args ?? []).join(' ')}` : String(f.config.url);
    const k = `${f.config.name}|${id}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  // Different servers under one name in two files of the same harness (user and project
  // configuration): each keeps a key of its own, so importing one does not bring the other.
  const keys = new Map<string, number>();
  for (const f of out) {
    const n = (keys.get(f.key) ?? 0) + 1;
    keys.set(f.key, n);
    if (n > 1) f.key = `${f.key}#${n}`;
  }
  return out;
}

export function candidateOf(f: FoundServer, exists: (name: string) => boolean): McpCandidate {
  const c = f.config;
  const summary = c.type === 'stdio' ? [c.command, ...maskArgs(c.args ?? [])].join(' ') : maskUrl(String(c.url ?? ''));
  return { key: f.key, name: c.name, source: f.source, sourceLabel: f.sourceLabel, type: c.type, summary: summary.length > 200 ? `${summary.slice(0, 200)}…` : summary, exists: exists(c.name) };
}
