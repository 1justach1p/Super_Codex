import { randomUUID } from 'node:crypto';
import type { ID, OfficialAccountConnection, Provider, Settings } from '../../../shared/types.ts';
import type { OfficialAccess } from '../../engines/native/protocols/official.ts';
import { ProviderError } from '../../net.ts';
import { dataDir } from '../../paths.ts';
import { HttpError, readJsonSync, writeFileAtomic } from '../../util.ts';
import { ClaudeRefreshError, claudeOAuthConfig, refreshClaudeOAuth, revokeClaudeOAuth } from './claude.ts';
import { BrowserOAuth, OAuthTokenError } from './oauth.ts';
import type { AccountTokens, BrowserClient } from './oauth.ts';

type Registration = BrowserClient | { vendor: 'claude'; clientId: string; connectionId: string; userProfileId: string };

export interface AccountRegistration {
  providerId: ID;
  label: string;
  client: Registration;
  /** Verified OIDC subject, or the billing connection ID for Claude. */
  subject: string;
  tokens?: AccountTokens;
  signedOut?: boolean;
  needsConsent?: boolean;
  planWasAuthorized?: boolean;
  idTokenHint?: string;
  refreshRetryAt?: number;
  /** A single-use refresh may have reached the service before a crash. */
  refreshOnHold?: boolean;
}

interface SavedAccounts {
  hostId?: string;
  accounts: Record<ID, AccountRegistration>;
}

export class AccountCredentials {
  private saved?: { filename: string; data: SavedAccounts };
  private writing: Promise<unknown> = Promise.resolve();
  private readonly pending = new Map<ID, Promise<unknown>>();
  private readonly disconnecting = new Set<ID>();
  private readonly refreshingClaude = new Set<ID>();

  readonly oauth: BrowserOAuth;
  private readonly filename: () => string;

  constructor(oauth = new BrowserOAuth(), filename = () => dataDir('provider-accounts.json')) {
    this.oauth = oauth;
    this.filename = filename;
  }

  private read(): SavedAccounts {
    const filename = this.filename();
    if (this.saved?.filename !== filename) {
      const data = readJsonSync<SavedAccounts>(filename, { accounts: {} });
      this.saved = { filename, data: data?.accounts && typeof data.accounts === 'object' ? data : { accounts: {} } };
    }
    return this.saved.data;
  }

  private change(update: (current: SavedAccounts) => SavedAccounts): Promise<SavedAccounts> {
    const write = this.writing.catch(() => {}).then(async () => {
      const before = this.read();
      const data = update(before);
      if (data === before) return before;
      const filename = this.filename();
      await writeFileAtomic(filename, JSON.stringify(data), 0o600);
      this.saved = { filename, data };
      return data;
    });
    this.writing = write;
    return write;
  }

  async hostId(): Promise<string> {
    const data = await this.change((current) => current.hostId ? current : { ...current, hostId: `urn:uuid:${randomUUID()}` });
    return data.hostId!;
  }

  registration(id: ID): AccountRegistration | undefined {
    const accounts = this.read().accounts;
    return Object.hasOwn(accounts, id) ? accounts[id] : undefined;
  }

  registrations(): AccountRegistration[] {
    return Object.values(this.read().accounts);
  }

  status(account: AccountRegistration): OfficialAccountConnection['status'] {
    if (account.signedOut) return 'signed-out';
    if (account.needsConsent) return 'consent-required';
    return this.hasSession(account) ? 'connected' : 'expired';
  }

  usable(provider: Provider): boolean {
    const account = this.registration(provider.id);
    return !!account && account.client.vendor === provider.officialAccount && this.hasSession(account);
  }

  private hasSession(account: AccountRegistration): boolean {
    if (this.disconnecting.has(account.providerId) || !account.tokens || account.signedOut) return false;
    if (account.refreshOnHold && !this.refreshingClaude.has(account.providerId)) return false;
    const now = Date.now();
    return account.tokens.expiresAt > now || !!account.tokens.refreshToken && (account.tokens.refreshExpiresAt ?? Infinity) > now;
  }

  private save(account: AccountRegistration): Promise<unknown> {
    return this.change((current) => ({ ...current, accounts: { ...current.accounts, [account.providerId]: account } }));
  }

  private serial<T>(id: ID, work: () => Promise<T>): Promise<T> {
    const next = (this.pending.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    this.pending.set(id, next);
    const clear = () => { if (this.pending.get(id) === next) this.pending.delete(id); };
    void next.then(clear, clear);
    return next;
  }

  connect(account: AccountRegistration, signal: AbortSignal): Promise<unknown> {
    return this.serial(account.providerId, () => {
      signal.throwIfAborted();
      return this.save(account);
    });
  }

  access(provider: Provider, settings: Settings, signal?: AbortSignal): Promise<OfficialAccess> {
    return this.serial(provider.id, async () => {
      signal?.throwIfAborted();
      const account = this.registration(provider.id);
      const authError = () => new ProviderError('AUTH', 'The official account needs to be reconnected in Settings → Providers.');
      if (!account || account.client.vendor !== provider.officialAccount || !this.hasSession(account)) throw authError();
      let tokens = account.tokens!;
      const client = account.client;
      const config = client.vendor === 'claude' ? claudeOAuthConfig() : undefined;
      if (client.vendor === 'claude' && (!config || config.clientId !== client.clientId || config.userProfileId !== client.userProfileId)) {
        throw new ProviderError('AUTH', 'Restore the Claude Console OAuth configuration to use this connected organization.');
      }
      const now = Date.now();
      const wait = (account.refreshRetryAt ?? 0) - now;
      if (tokens.expiresAt <= now && wait > 0) throw new ProviderError('RATE_LIMIT', 'The authorization service asked Super Codex to wait before renewing this session.', { retryable: false, retryAfterMs: wait });
      const canRefresh = wait <= 0 && (tokens.refreshExpiresAt ?? Infinity) > now;
      if (tokens.expiresAt <= Date.now() + 60_000 && canRefresh) {
        // Anthropic invalidates a reused refresh token. Persist the hold before sending it.
        if (config) {
          this.refreshingClaude.add(provider.id);
          try {
            await this.save({ ...account, refreshOnHold: true });
          } catch (error) {
            this.refreshingClaude.delete(provider.id);
            throw error;
          }
        }
        try {
          try {
            tokens = client.vendor === 'claude'
              ? await refreshClaudeOAuth(config!, tokens.refreshToken, settings)
              : await this.oauth.refresh(client, tokens, settings);
          } catch (error) {
            const needsConsent = client.vendor === 'chatgpt' && error instanceof HttpError && error.code === 'OAUTH_SCOPE';
            const relink = (error instanceof OAuthTokenError || error instanceof ClaudeRefreshError) && error.requiresRelink;
            if (relink || needsConsent) {
              await this.save({ ...account, tokens: undefined, needsConsent, refreshOnHold: undefined });
              throw authError();
            }
            // A generic failure after a Claude request may have consumed its token.
            if (config && !(error instanceof ClaudeRefreshError)) throw authError();
            const delay = error instanceof ClaudeRefreshError ? error.retryAfterMs : undefined;
            if (config) await this.save({ ...account, refreshRetryAt: delay ? Date.now() + delay : undefined });
            if (tokens.expiresAt <= Date.now()) {
              if (delay) throw new ProviderError('RATE_LIMIT', 'The authorization service asked Super Codex to wait before renewing this session.', { retryable: false, retryAfterMs: delay });
              throw new ProviderError('SERVER', 'Could not renew the official account session. Try again shortly.');
            }
          }
          if (tokens !== account.tokens) await this.save({ ...account, tokens, refreshOnHold: undefined, refreshRetryAt: undefined });
        } finally {
          // Only once the outcome is stored: until then the saved record still says "on hold",
          // which would read as a dead session to every other caller.
          this.refreshingClaude.delete(provider.id);
        }
      }
      signal?.throwIfAborted();
      if (this.disconnecting.has(provider.id) || tokens.expiresAt <= Date.now()) throw authError();
      return {
        accessToken: tokens.accessToken,
        ...(client.vendor === 'gemini' ? { project: client.project } : {}),
      };
    });
  }

  async disconnect(id: ID, settings: Settings): Promise<boolean> {
    this.disconnecting.add(id);
    try {
      return await this.serial(id, async () => {
        const account = this.registration(id);
        if (!account) throw new HttpError(404, 'Official account not found');
        const { client, tokens } = account;
        let remoteRevoked = account.signedOut === true;
        if (client.vendor === 'claude') {
          const config = claudeOAuthConfig();
          if (config?.clientId === client.clientId && config.userProfileId === client.userProfileId) {
            remoteRevoked = await revokeClaudeOAuth(config, client.connectionId, settings).catch(() => false);
          }
        } else if (tokens) {
          remoteRevoked = await this.oauth.revoke(client, tokens.refreshToken, settings);
        }
        await this.save({ ...account, tokens: undefined, signedOut: true, needsConsent: undefined, refreshOnHold: undefined, refreshRetryAt: undefined, idTokenHint: undefined });
        return remoteRevoked;
      });
    } finally {
      this.disconnecting.delete(id);
    }
  }
}

export const accountCredentials = new AccountCredentials();

/** Used by the native adapters. Never attach the access token to a Provider. */
export function getOfficialAccess(provider: Provider, settings: Settings, signal?: AbortSignal): Promise<OfficialAccess> {
  return accountCredentials.access(provider, settings, signal);
}
