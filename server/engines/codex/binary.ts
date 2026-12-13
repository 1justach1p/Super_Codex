import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { ModelInfo, Settings } from '../../../shared/types.ts';
import { APP_ROOT, dataDir } from '../../paths.ts';
import { errMessage, expandHome, writeFileAtomic } from '../../util.ts';
import { resolveCli, runCli } from '../proc.ts';
import type { ResolvedCli } from '../proc.ts';

/** Environment override used by the test-suite to point the engine at a scripted app-server. */
export const CODEX_BIN_ENV = 'SUPER_CODEX_CODEX_BIN';

export const INSTALL_HINT = 'npm i -g @openai/codex';

const TRIPLES: Record<string, string> = {
  'win32-x64': 'x86_64-pc-windows-msvc',
  'win32-arm64': 'aarch64-pc-windows-msvc',
  'darwin-x64': 'x86_64-apple-darwin',
  'darwin-arm64': 'aarch64-apple-darwin',
  'linux-x64': 'x86_64-unknown-linux-musl',
  'linux-arm64': 'aarch64-unknown-linux-musl',
};

function asCli(file: string): ResolvedCli | undefined {
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return undefined;
  // Scripts run through our own Node on every platform (no reliance on shebangs or shims).
  if (/\.(mjs|cjs|js)$/i.test(file)) return { file: process.execPath, prefix: [file], resolved: file };
  return resolveCli(file) ?? { file, prefix: [], resolved: file };
}

export interface LocatedCodex {
  cli?: ResolvedCli;
  error?: string;
}

/**
 * Find the Codex CLI: an explicit setting, then the copy installed with this app
 * (the native executable, so there is no wrapper process in between), then PATH.
 */
export function locateCodex(settings: Settings, override = process.env[CODEX_BIN_ENV]): LocatedCodex {
  if (override) {
    const cli = asCli(path.resolve(override));
    return cli ? { cli } : { error: `The Codex binary override points to a missing file: ${override}` };
  }
  const configured = settings.codex.path?.trim();
  if (configured) {
    const cli = asCli(path.resolve(expandHome(configured))) ?? resolveCli(configured);
    return cli ? { cli } : { error: `The configured Codex path was not found: ${configured}` };
  }
  const key = `${process.platform}-${process.arch}`;
  const triple = TRIPLES[key];
  const exe = process.platform === 'win32' ? 'codex.exe' : 'codex';
  if (triple) {
    for (const base of [path.join(APP_ROOT, 'node_modules'), path.join(APP_ROOT, 'node_modules', '@openai', 'codex', 'node_modules')]) {
      const native = path.join(base, '@openai', `codex-${key}`, 'vendor', triple, 'bin', exe);
      if (fs.existsSync(native)) return { cli: { file: native, prefix: [], resolved: native } };
    }
  }
  const launcher = path.join(APP_ROOT, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (fs.existsSync(launcher)) return { cli: { file: process.execPath, prefix: [launcher], resolved: launcher } };
  const onPath = resolveCli('codex');
  return onPath ? { cli: onPath } : {};
}

const versions = new Map<string, Promise<string | undefined>>();

export async function codexVersion(cli: ResolvedCli, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  let stamp = '';
  try {
    stamp = String(fs.statSync(cli.resolved).mtimeMs);
  } catch {
    /* not a plain file (cmd shim…) */
  }
  const key = `${cli.resolved}|${stamp}`;
  const cached = versions.get(key);
  if (cached) return cached;
  // Share concurrent probes, including a completed probe with unrecognised output. Do
  // retry a failed spawn or timeout: it need not mean the binary has no version.
  const probe = runCli(cli, ['--version'], { timeoutMs: 20_000, env }).then((r) => {
    if (r.code === null) versions.delete(key);
    return `${r.out}\n${r.err}`.match(/(\d+\.\d+\.\d+[\w.+-]*)/)?.[1];
  });
  versions.set(key, probe);
  return probe;
}

/** The directory Codex keeps its login, config and sessions in. */
export function codexHome(settings: Settings): string {
  const configured = settings.codex.home?.trim();
  if (configured) return path.resolve(expandHome(configured));
  if (process.env.CODEX_HOME) return path.resolve(process.env.CODEX_HOME);
  return path.join(os.homedir(), '.codex');
}

/**
 * Settings in the user's own `config.toml` that would leak into our sessions.
 * The file is only inspected for these keys; nothing in it is modified or logged.
 */
export interface UserConfigFacts {
  profile?: string;
  profileKeys?: string[];
  shellExclude?: string[];
  modelProvider?: string;
  model?: string;
  hasCatalog: boolean;
  hasContextWindow: boolean;
  hasAutoCompactLimit: boolean;
  hasNotify: boolean;
}

export function inspectUserConfig(home: string): UserConfigFacts {
  const facts: UserConfigFacts = { hasCatalog: false, hasContextWindow: false, hasAutoCompactLimit: false, hasNotify: false };
  try {
    const cfg = parseToml(fs.readFileSync(path.join(home, 'config.toml'), 'utf8')) as Record<string, unknown>;
    // A selected profile overrides the top-level keys.
    const profiles = cfg.profiles && typeof cfg.profiles === 'object' ? (cfg.profiles as Record<string, Record<string, unknown>>) : {};
    const prof = typeof cfg.profile === 'string' && profiles[cfg.profile] && typeof profiles[cfg.profile] === 'object' ? profiles[cfg.profile] : {};
    const get = (k: string): unknown => (prof[k] !== undefined ? prof[k] : cfg[k]);
    if (typeof cfg.profile === 'string' && Object.keys(prof).length) {
      facts.profile = cfg.profile;
      facts.profileKeys = Object.keys(prof);
    }
    const exclude = (policy: unknown): string[] => {
      const value = (policy as { exclude?: unknown })?.exclude;
      return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
    };
    facts.shellExclude = [...exclude(cfg.shell_environment_policy), ...exclude(prof.shell_environment_policy)];
    const catalog = get('model_catalog_json');
    facts.hasCatalog = typeof catalog === 'string' && catalog.length > 0;
    facts.hasContextWindow = get('model_context_window') !== undefined;
    facts.hasAutoCompactLimit = get('model_auto_compact_token_limit') !== undefined;
    const notify = get('notify');
    facts.hasNotify = Array.isArray(notify) && notify.length > 0;
    const provider = get('model_provider');
    if (typeof provider === 'string') facts.modelProvider = provider;
    const model = get('model');
    if (typeof model === 'string') facts.model = model;
  } catch {
    /* no config file, or one Codex itself will complain about */
  }
  return facts;
}

/** One entry of Codex's model catalog file (only the fields we read or write). */
export interface CatalogModel {
  slug: string;
  display_name?: string;
  description?: string;
  context_window?: number;
  max_context_window?: number;
  default_reasoning_level?: string | null;
  supported_reasoning_levels?: { effort: string; description?: string }[];
  input_modalities?: string[];
  visibility?: string;
  priority?: number;
  [key: string]: unknown;
}

const catalogs = new Map<string, Promise<CatalogModel[]>>();

/**
 * The model catalog shipped inside the Codex binary (`codex debug models --bundled`),
 * cached on disk per CLI version.
 */
export function bundledCatalog(cli: ResolvedCli, version: string | undefined, env?: NodeJS.ProcessEnv): Promise<CatalogModel[]> {
  const key = `${cli.resolved}|${version ?? ''}|${bundledCatalogFile(version)}`;
  let p = catalogs.get(key);
  if (!p) {
    p = loadBundledCatalog(cli, version, env).catch((e) => {
      catalogs.delete(key);
      console.error('[codex] could not read the bundled model catalog:', errMessage(e));
      return [] as CatalogModel[];
    });
    catalogs.set(key, p);
  }
  return p;
}

export function bundledCatalogFile(version: string | undefined): string {
  return dataDir('runtime', `codex-catalog-${(version ?? 'unknown').replace(/[^\w.-]/g, '_')}.json`);
}

async function loadBundledCatalog(cli: ResolvedCli, version: string | undefined, env?: NodeJS.ProcessEnv): Promise<CatalogModel[]> {
  const file = bundledCatalogFile(version);
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8')) as { models?: CatalogModel[] };
    if (Array.isArray(cached.models) && cached.models.length) return cached.models;
  } catch {
    /* not cached yet */
  }
  const r = await runCli(cli, ['debug', 'models', '--bundled'], { timeoutMs: 60_000, env });
  const start = r.out.indexOf('{');
  if (r.code !== 0 || start < 0) throw new Error((r.err || r.out).trim().split('\n').pop() || `codex debug models exited with ${r.code}`);
  const parsed = JSON.parse(r.out.slice(start)) as { models?: CatalogModel[] };
  const models = Array.isArray(parsed.models) ? parsed.models : [];
  if (models.length) await writeFileAtomic(file, JSON.stringify({ models }));
  return models;
}

/**
 * The catalog for the official login when config.toml points Codex at another catalog.
 * A configured catalog stops Codex from fetching the account's own model list, so the best
 * account-specific source is Codex's last fetched list (`models_cache.json` in CODEX_HOME);
 * entries borrow any field they lack from the bundled catalog. Without a cache, the bundled
 * catalog is used as is.
 */
export async function writeOfficialCatalog(home: string, bundled: CatalogModel[]): Promise<{ file: string; models: CatalogModel[]; source: 'cache' | 'bundled' } | undefined> {
  let cached: CatalogModel[] = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8')) as { models?: CatalogModel[] };
    cached = Array.isArray(raw.models) ? raw.models.filter((m) => m && typeof m.slug === 'string') : [];
  } catch {
    /* Codex never fetched a list here */
  }
  const known = new Map(bundled.map((m) => [m.slug, m]));
  const template = bundled[0];
  const models = cached.length && template ? cached.map((m) => ({ ...(known.get(m.slug) ?? template), ...m })) : bundled;
  if (!models.length) return undefined;
  const file = dataDir('runtime', 'codex-catalog-official.json');
  await writeFileAtomic(file, JSON.stringify({ models }));
  return { file, models, source: cached.length && template ? 'cache' : 'bundled' };
}

/** The model Codex would pick by itself from a catalog: the first listed one by priority. */
export function catalogDefault(models: CatalogModel[]): string | undefined {
  const listed = models.filter((m) => m.visibility === undefined || m.visibility === 'list');
  return [...listed].sort((a, b) => (a.priority ?? 1e9) - (b.priority ?? 1e9))[0]?.slug;
}

const EFFORT_DESCRIPTIONS: Record<string, string> = {
  none: 'No reasoning',
  minimal: 'Minimal reasoning',
  low: 'Fast responses with lighter reasoning',
  medium: 'Balances speed and reasoning depth',
  high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra high reasoning depth for complex problems',
  max: 'Maximum reasoning depth for the hardest problems',
  ultra: 'The deepest reasoning available',
};

/** A catalog entry for a model Codex does not ship metadata for (third-party gateways). */
function synthesize(m: ModelInfo, priority: number): CatalogModel {
  const ctx = m.contextWindow ?? 272_000;
  const efforts = (m.efforts ?? []).filter((e) => e !== 'off');
  return {
    slug: m.id,
    display_name: m.name ?? m.id,
    description: m.description ?? m.name ?? m.id,
    context_window: ctx,
    max_context_window: ctx,
    auto_compact_token_limit: Math.floor(ctx * 0.9),
    effective_context_window_percent: 95,
    default_reasoning_level: efforts.length ? (m.defaultEffort && efforts.includes(m.defaultEffort) ? m.defaultEffort : efforts[Math.floor(efforts.length / 2)]) : null,
    default_reasoning_summary: 'none',
    supported_reasoning_levels: efforts.map((effort) => ({ effort, description: EFFORT_DESCRIPTIONS[effort] ?? effort })),
    supports_reasoning_summaries: efforts.length > 0,
    input_modalities: m.vision === false ? ['text'] : ['text', 'image'],
    shell_type: 'shell_command',
    visibility: 'list',
    supported_in_api: true,
    priority,
    additional_speed_tiers: [],
    service_tiers: [],
    availability_nux: null,
    upgrade: null,
    base_instructions: "You are Codex, a coding agent. You and the user share the same workspace and collaborate to achieve the user's goals.",
    experimental_supported_tools: [],
    support_verbosity: false,
    supports_image_detail_original: false,
    supports_parallel_tool_calls: false,
    supports_search_tool: false,
    truncation_policy: { mode: 'bytes', limit: 10_000 },
  };
}

/**
 * Write a catalog describing a third-party provider's models: Codex's own entry when it
 * knows the model, otherwise one synthesised from what the provider configuration says.
 */
export async function writeProviderCatalog(providerId: string, models: ModelInfo[], bundled: CatalogModel[]): Promise<{ file: string; models: CatalogModel[] }> {
  const known = new Map(bundled.map((m) => [m.slug, m]));
  const out: CatalogModel[] = models.map((m, i) => {
    const base = known.get(m.id);
    if (!base) return synthesize(m, i + 1);
    const entry: CatalogModel = { ...base, visibility: 'list', priority: i + 1, service_tiers: [], additional_speed_tiers: [] };
    // The gateway's limits win over the first-party ones when the user configured them.
    if (m.custom && m.contextWindow) {
      entry.context_window = m.contextWindow;
      entry.max_context_window = Math.max(m.contextWindow, Number(base.max_context_window ?? 0));
    }
    return entry;
  });
  const file = dataDir('runtime', `codex-catalog-${providerId.replace(/[^\w.-]/g, '_')}.json`);
  await writeFileAtomic(file, JSON.stringify({ models: out }));
  return { file, models: out };
}

/** Render a value as a TOML literal for `-c key=value`. JSON string escapes are valid TOML. */
export function toml(value: string | number | boolean | string[] | Record<string, string>): string {
  if (Array.isArray(value)) return `[${value.map((v) => JSON.stringify(v)).join(', ')}]`;
  if (value && typeof value === 'object') return `{ ${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)} = ${JSON.stringify(v)}`).join(', ')} }`;
  return typeof value === 'string' ? JSON.stringify(value) : String(value);
}
