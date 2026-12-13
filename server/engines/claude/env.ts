import { createHash } from 'node:crypto';
import type { Provider, Settings } from '../../../shared/types.ts';
import { appVersion } from '../../paths.ts';
import { childEnv, providerProxyEnv } from '../proc.ts';

/**
 * Variables that redirect Claude Code to another endpoint, account or model. They are removed
 * before either kind of provider is started: the official provider must fall back to Claude
 * Code's own login, and a third-party provider gets exactly the values configured for it.
 */
const GATEWAY_VARS: RegExp[] = [
  /^ANTHROPIC_BASE_URL$/,
  /^ANTHROPIC_AUTH_TOKEN$/,
  /^ANTHROPIC_API_KEY$/,
  /^ANTHROPIC_MODEL$/,
  /^ANTHROPIC_DEFAULT_[A-Z0-9]+_MODEL(_[A-Z0-9_]+)?$/,
  /^ANTHROPIC_SMALL_FAST_MODEL(_[A-Z0-9_]+)?$/,
  /^ANTHROPIC_CUSTOM_HEADERS$/,
  /^ANTHROPIC_BEDROCK_BASE_URL$/,
  /^ANTHROPIC_VERTEX_(BASE_URL|PROJECT_ID)$/,
  /^ANTHROPIC_FOUNDRY_(BASE_URL|RESOURCE|API_KEY)$/,
  /^CLAUDE_CODE_SUBAGENT_MODEL$/,
  /^CLAUDE_CODE_USE_[A-Z0-9_]+$/,
];

/**
 * Claude Code's own long-lived login token (`claude setup-token`). It is the official login, so
 * the official provider keeps it; a third-party provider must not send it to its gateway.
 */
const OFFICIAL_LOGIN_VARS: RegExp[] = [/^CLAUDE_CODE_OAUTH_TOKEN$/];

/**
 * When Super Codex itself was started from inside a Claude Code session (its shell exports
 * CLAUDECODE=1), that session's private plumbing — messaging sockets, host session ids, minimal
 * mode switches — must not leak into the Claude Code processes we start. The user's own Git Bash
 * location stays: on Windows Claude Code cannot start without it.
 */
const HOST_SESSION_VARS: RegExp[] = [/^CLAUDECODE$/, /^CLAUDE_CODE_(?!(?:GIT_BASH_PATH|OAUTH_TOKEN)$)/, /^CLAUDE_AGENT_SDK_/, /^CLAUDE_PID$/, /^CLAUDE_EFFORT$/, /^CLAUDE_PREVIEW_/];

export function isOfficial(provider: Pick<Provider, 'type'>): boolean {
  return provider.type === 'claude-code';
}

/** Which inherited variables are dropped for a provider (`options.inheritEnv: 'on'` keeps the user's overrides). */
export function stripList(provider?: Pick<Provider, 'type' | 'options'>): RegExp[] {
  const nested = !!process.env.CLAUDECODE;
  const host = nested ? HOST_SESSION_VARS : [];
  const thirdParty = !!provider && !isOfficial(provider);
  // Even when the user's overrides are kept, the official login never goes to a third-party gateway.
  if (provider?.options?.inheritEnv === 'on') return thirdParty ? [...OFFICIAL_LOGIN_VARS, ...host] : host;
  return [...GATEWAY_VARS, ...(thirdParty ? OFFICIAL_LOGIN_VARS : []), ...host];
}

/**
 * Environment for a Claude Code process serving `provider`.
 *  - official: the user's environment without gateway overrides, so Claude Code uses its own login;
 *  - third-party (CC Switch style): the endpoint, token and model aliases of that provider, injected
 *    for this process only — `~/.claude/settings.json` is never modified.
 * With no provider, the environment of the official login is returned (used by the controller).
 */
export function claudeEnv(settings: Settings, provider?: Provider, modelId?: string): Record<string, string | undefined> {
  const extra: Record<string, string | undefined> = {
    // Documented way for SDK hosts to identify themselves in the User-Agent.
    CLAUDE_AGENT_SDK_CLIENT_APP: `super-codex/${appVersion()}`,
  };
  if (provider && !isOfficial(provider)) {
    extra.ANTHROPIC_BASE_URL = provider.baseUrl?.trim() || undefined;
    // Gateways differ in the header they read the key from (Bearer by default, like CC Switch).
    // Only the provider's own key is sent: a key of the other kind inherited from the user's
    // environment (`inheritEnv`) is dropped rather than handed to the gateway as well.
    const auth = provider.options?.anthropicAuth ?? 'bearer';
    extra.ANTHROPIC_AUTH_TOKEN = auth !== 'x-api-key' ? provider.apiKey || undefined : undefined;
    extra.ANTHROPIC_API_KEY = auth === 'x-api-key' || auth === 'both' ? provider.apiKey || undefined : undefined;
    // Telemetry, update checks and the like would otherwise go to Anthropic with a gateway token.
    extra.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
    for (const [k, v] of Object.entries(provider.env ?? {})) {
      // Secrets live on the provider itself, never in `env` (which the UI can display).
      if (/^(?:ANTHROPIC_(AUTH_TOKEN|API_KEY|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN)$/i.test(k) || typeof v !== 'string' || !v) continue;
      extra[k] = v;
    }
    Object.assign(extra, providerProxyEnv(provider.proxy));
    const headers = Object.entries(provider.headers ?? {});
    if (headers.length) {
      const names = new Set(headers.map(([k]) => k.toLowerCase()));
      const inherited = provider.options?.inheritEnv === 'on' ? process.env.ANTHROPIC_CUSTOM_HEADERS : undefined;
      const keep = (extra.ANTHROPIC_CUSTOM_HEADERS ?? inherited ?? '').split(/\r?\n/).filter((line) => line && !names.has(line.split(':', 1)[0].trim().toLowerCase()));
      extra.ANTHROPIC_CUSTOM_HEADERS = [...keep, ...headers.map(([k, v]) => `${k}: ${v}`)].join('\n');
    }
    // The model picked in the UI (also passed as --model) wins over a configured default.
    if (modelId && modelId !== 'default') extra.ANTHROPIC_MODEL = modelId;
    // Background work (titles, summaries) uses the "small fast" model. A gateway that serves no
    // Haiku-class model would fail those calls, so point it at a model the gateway does serve.
    const models = provider.models ?? [];
    const fallback = provider.defaultModel ?? models[0]?.id;
    if (fallback && fallback !== 'default' && !models.some((m) => /haiku/i.test(m.id))) {
      extra.ANTHROPIC_DEFAULT_HAIKU_MODEL ??= fallback;
      extra.ANTHROPIC_SMALL_FAST_MODEL ??= extra.ANTHROPIC_DEFAULT_HAIKU_MODEL;
    }
  }
  return childEnv(settings, extra, stripList(provider)) as Record<string, string | undefined>;
}

/** Identifies the endpoint + credentials a process was started with; a session is only resumed on the same one. */
export function providerKey(provider: Provider, executable: string | undefined): string {
  const h = createHash('sha256');
  h.update([provider.id, provider.type, provider.baseUrl ?? '', provider.apiKey ?? '', JSON.stringify(provider.env ?? {}), provider.options?.anthropicAuth ?? '', provider.options?.inheritEnv ?? '', executable ?? ''].join('\n'));
  return h.digest('hex').slice(0, 16);
}
