import { ExternalLink, KeyRound, LogIn, LogOut, RefreshCw, TriangleAlert } from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import type { ID, OfficialAccountChannel, OfficialAccountConnection, OfficialAccountStart, OfficialAccountStatus, OfficialAccountVendor, ProviderPreset } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import '../../i18n/officialAccounts.ts';
import { useT } from '../../i18n/index.ts';
import { localName } from '../../presetNames.ts';
import { useStore } from '../../store.ts';
import { Button, Field, Spinner } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { CHATGPT_USAGE_URL, ChatGptUsageLink } from '../ChatGptUsageLink.tsx';
import { channelMatches } from './provider/listSearch.ts';
import { ProviderIcon, ProviderIconBox } from './provider/ProviderIcon.tsx';
import { httpsUrl, useOfficialAccountAttempt } from './provider/useOfficialAccountAttempt.ts';
import { Card, Section, isApiType, openUrl, upsertProvider } from './shared.tsx';
import { confirmOnTop, pushModal } from './stack.ts';

type Presets = ProviderPreset[] | null;
const statusColor: Record<OfficialAccountConnection['status'], string> = { connected: 'green', expired: 'orange', 'signed-out': '', 'consent-required': 'orange' };

function oauthVendor(channel: OfficialAccountChannel): OfficialAccountVendor | undefined {
  if (channel.mode !== 'oauth') return undefined;
  if (channel.id === 'chatgpt' || channel.id === 'gemini' || channel.id === 'claude') return channel.id;
}

/**
 * `terms` filters the channels (see listSearch.ts). Cards that do not match are hidden rather
 * than unmounted, so a sign-in in progress survives a search. `onHits` gets the number of
 * matching channels, or null while they are still loading.
 */
export function OfficialAccounts({ presets, terms = [], onHits }: { presets: Presets; terms?: string[]; onHits?: (n: number | null) => void }) {
  const t = useT();
  // Only the official-account entries change what this section shows: editing or testing any
  // other provider must not fetch it again.
  const accounts = useStore((s) => s.providers.filter((p) => p.officialAccount).map((p) => `${p.id}:${p.name}:${p.enabled ? 1 : 0}:${p.models.length}`).join('|'));
  const connected = useStore((s) => s.connected);
  const [status, setStatus] = useState<OfficialAccountStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision((n) => n + 1);
  const searching = terms.length > 0;
  const hits = status ? status.channels.filter((c) => channelMatches(terms, c)).length : null;
  useEffect(() => onHits?.(hits), [hits, onHits]);

  useEffect(() => {
    let alive = true;
    void api.officialAccounts().then(
      (result) => {
        if (!alive) return;
        setStatus(result);
        setFailed(false);
      },
      () => { if (alive) setFailed(true); },
    );
    return () => { alive = false; };
  }, [accounts, connected, revision]);

  return (
    <Section title={t('official.title')} style={searching && hits === 0 && !failed ? { display: 'none' } : undefined}>
      {failed ? (
        <div className="st-error pv-official-feedback" role="alert">
          <TriangleAlert size={14} aria-hidden />
          <span className="grow">{t('official.loadFailed')}</span>
          <Button size="sm" onClick={() => { setFailed(false); refresh(); }}>{t('common.retry')}</Button>
        </div>
      ) : !status ? (
        <div className="hint pv-official-progress" role="status"><Spinner />{t('common.loading')}</div>
      ) : null}
      {status && !status.local && status.channels.some(oauthVendor) ? <p className="hint pv-official-remote">{t('official.localOnly')}</p> : null}
      {status?.channels.length === 0 ? <div className="hint">{t('official.empty')}</div> : null}
      <div className="pv-official-list">
        {status?.channels.map((channel) => {
          const vendor = oauthVendor(channel);
          const keyDetail = channel.mode === 'api-key' ? t(channel.id === 'kimi-code' ? 'official.kimi.personal' : 'provider.apiKey') : undefined;
          return (
            <Card key={`${channel.id}/${channel.mode}`} className="pv-official-card" style={channelMatches(terms, channel) ? undefined : { display: 'none' }}>
              {vendor ? (
                <OAuthChannel channel={channel} vendor={vendor} local={status.local} presets={presets} refresh={refresh} />
              ) : (
                <ChannelHeading channel={channel} detail={keyDetail}>
                  {channel.mode === 'api-key' ? <PresetButtons channel={channel} presets={presets} /> : null}
                </ChannelHeading>
              )}
            </Card>
          );
        })}
      </div>
    </Section>
  );
}

function ChannelHeading({ channel, detail, children }: { channel: OfficialAccountChannel; detail?: string; children?: ReactNode }) {
  const t = useT();
  const website = httpsUrl(channel.website);
  return (
    <div className="pv-official-head">
      <div className="pv-official-brand">
        <ProviderIconBox name={channel.name} icon={channel.icon} />
        <div className="pv-official-identity">
          <div className="pv-official-name">
            <span>{channel.name}</span>
            {/* The badge and the link travel together: neither is left alone on a line of its own. */}
            <span className="pv-official-tags">
              {channel.billing ? <span className="badge">{t(`official.billing.${channel.billing}`)}</span> : null}
              {website && website !== CHATGPT_USAGE_URL ? (
                <a className="st-link" href={website} target="_blank" rel="noopener noreferrer" aria-label={t('official.website', { name: channel.name })} title={t('official.website', { name: channel.name })}>
                  <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
                </a>
              ) : null}
            </span>
          </div>
          {detail ? <div className="hint">{detail}</div> : null}
        </div>
      </div>
      {children}
    </div>
  );
}

function PresetButtons({ channel, presets, secondary }: { channel: OfficialAccountChannel; presets: Presets; secondary?: boolean }) {
  const t = useT();
  if (!presets && channel.presetIds.length) return <span className="hint pv-official-progress" role="status"><Spinner />{t('common.loading')}</span>;
  if (!presets || !channel.presetIds.length) return null;
  return (
    <div className="pv-official-actions">
      {channel.presetIds.map((id) => {
        const preset = presets.find((p) => p.id === id && isApiType(p.type));
        if (secondary && !preset) return null;
        const name = localName(preset?.name) ?? id;
        const label = channel.presetIds.length === 1 ? t('official.addKey') : name;
        return (
          <Button key={id} size="sm" variant={secondary ? 'ghost' : 'default'} icon={KeyRound} disabled={!preset}
            title={preset ? t('official.configure', { name }) : t('official.presetUnavailable')}
            onClick={() => pushModal({ type: 'provider', presetId: id })}>
            {label}
          </Button>
        );
      })}
    </div>
  );
}

function OAuthChannel({ channel, vendor, local, presets, refresh }: { channel: OfficialAccountChannel; vendor: OfficialAccountVendor; local: boolean; presets: Presets; refresh: () => void }) {
  const t = useT();
  const [googleForm, setGoogleForm] = useState(false);
  const [working, setWorking] = useState<{ providerId: ID; action: 'disconnect' | 'models' } | null>(null);
  const [notice, setNotice] = useState<{ key: string; error?: boolean; detail?: string } | null>(null);
  const login = useOfficialAccountAttempt((result) => {
    refresh();
    if (result?.warning) setNotice({ key: 'official.modelsFailed', detail: result.warning });
    if (result?.showPlanWelcome) confirmOnTop({
      title: t('official.chatgpt.welcomeTitle'),
      message: t('official.chatgpt.welcomeBody'),
      confirmLabel: t('official.chatgpt.welcomeDone'),
      onConfirm: () => {},
    });
  });
  const { progress } = login;
  const busy = !!progress || !!working || googleForm;

  const connect = (providerId?: ID) => {
    setNotice(null);
    login.clearError();
    if (vendor === 'gemini' && !providerId) {
      setGoogleForm(true);
    } else {
      setGoogleForm(false);
      void login.start({ vendor, providerId });
    }
  };

  const confirmDisconnect = (providerId: ID, label: string) =>
    confirmOnTop({
      title: t('official.disconnect.title', { name: label }),
      message: t('official.disconnect.text'),
      confirmLabel: t('official.disconnect'),
      danger: true,
      onConfirm: () => disconnect(providerId),
    });

  const disconnect = async (providerId: ID) => {
    setWorking({ providerId, action: 'disconnect' });
    setNotice(null);
    login.clearError();
    try {
      const { remoteRevoked } = await api.disconnectOfficialAccount(providerId);
      setNotice({ key: remoteRevoked ? 'official.disconnected' : 'official.revokeManually' });
      refresh();
    } catch {
      setNotice({ key: 'official.disconnectFailed', error: true });
    } finally {
      setWorking(null);
    }
  };

  const refreshModels = async (providerId: ID) => {
    setWorking({ providerId, action: 'models' });
    setNotice(null);
    login.clearError();
    try {
      const provider = await api.refreshModels(providerId);
      upsertProvider(provider);
      setNotice({ key: provider.models.length ? 'official.modelsRefreshed' : 'official.noModels' });
    } catch (error) {
      setNotice({ key: 'official.modelsFailed', error: true, detail: error instanceof Error ? error.message : undefined });
    } finally {
      setWorking(null);
    }
  };

  const browserUrl = progress?.url;
  const missingConsent = vendor === 'chatgpt' && channel.connections.some((a) => a.providerId === login.error?.providerId && a.status === 'consent-required');
  const messageKey = login.error?.key ?? notice?.key;
  const message = missingConsent ? t('official.chatgpt.consentNeeded') : login.error?.detail || notice?.detail || (messageKey ? t(messageKey) : null);
  const error = !missingConsent && (!!login.error || notice?.error);

  return (
    <>
      <ChannelHeading channel={channel} detail={vendor === 'claude' ? t('official.claude.detail') : undefined}>
        <div className="pv-official-actions">
          {local && !progress && !googleForm ? (
            <Button size="sm" variant="primary" className={vendor === 'chatgpt' ? 'pv-chatgpt-signin' : undefined} icon={vendor === 'chatgpt' ? undefined : LogIn} disabled={busy} onClick={() => connect()}>
              {vendor === 'chatgpt' ? <span aria-hidden="true"><ProviderIcon icon="openai" name="ChatGPT" size={14} /></span> : null}
              {t(`official.${vendor}.continue`)}
            </Button>
          ) : null}
          {vendor === 'chatgpt' ? <ChatGptUsageLink className="st-link sm" /> : null}
          {vendor === 'gemini' ? <PresetButtons channel={channel} presets={presets} secondary /> : null}
        </div>
      </ChannelHeading>
      {channel.connections.map((account) => {
        const { providerId, status, email } = account;
        const label = account.label || email || channel.name;
        const needsConsent = status === 'consent-required';
        return (
          <div className="pv-official-account" key={providerId}>
            <div className="pv-official-identity">
              <div className="pv-official-name">
                <span className="ellipsis" title={label}>{label}</span>
                <span className={cx('badge', statusColor[status])}>{t(`official.status.${status}`)}</span>
              </div>
              {email && email !== label ? <div className="hint ellipsis" title={email}>{email}</div> : null}
            </div>
            <div className="pv-official-actions">
              {status === 'connected' ? (
                <Button size="sm" variant="ghost" icon={RefreshCw} busy={working?.action === 'models' && working.providerId === providerId} disabled={busy} onClick={() => void refreshModels(providerId)}>
                  {t('provider.refreshModels')}
                </Button>
              ) : null}
              {local && status !== 'connected' ? (
                <Button size="sm" variant={needsConsent ? 'primary' : 'default'} icon={LogIn} disabled={busy} onClick={() => connect(providerId)}>
                  {t(needsConsent ? 'official.chatgpt.authorizePlan' : 'official.reconnect')}
                </Button>
              ) : null}
              {local && status !== 'signed-out' ? (
                <Button size="sm" variant="ghost" icon={LogOut} busy={working?.action === 'disconnect' && working.providerId === providerId} disabled={busy} onClick={() => confirmDisconnect(providerId, label)}>
                  {t('official.disconnect')}
                </Button>
              ) : null}
            </div>
          </div>
        );
      })}
      {local && googleForm ? (
        <GoogleForm onCancel={() => setGoogleForm(false)} onConnect={(google) => {
          setGoogleForm(false);
          void login.start({ vendor: 'gemini', google });
        }} />
      ) : null}
      {progress ? (
        <div className="pv-official-account">
          <div className="pv-official-progress hint" role="status">
            <Spinner />
            {t(progress.phase === 'waiting' && !progress.url ? 'official.starting' : `official.${progress.phase}`)}
          </div>
          <div className="pv-official-actions">
            {browserUrl ? <Button size="sm" icon={ExternalLink} onClick={() => openUrl(browserUrl)}>{t('official.openBrowser')}</Button> : null}
            <Button size="sm" variant="ghost" disabled={progress.phase === 'canceling'} onClick={() => void login.cancel()}>{t('common.cancel')}</Button>
          </div>
        </div>
      ) : null}
      {message ? (
        <div className={error ? 'st-error' : 'st-note'} role={error ? 'alert' : 'status'}>
          {error ? <TriangleAlert size={14} aria-hidden /> : null}
          <span>{message}</span>
        </div>
      ) : null}
    </>
  );
}

function GoogleForm({ onCancel, onConnect }: { onCancel: () => void; onConnect: (google: NonNullable<OfficialAccountStart['google']>) => void }) {
  const t = useT();
  const id = useId();
  const [invalid, setInvalid] = useState(false);
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    const data = new FormData(form);
    const clientId = String(data.get('clientId') ?? '').trim();
    const clientSecret = String(data.get('clientSecret') ?? '').trim();
    const project = String(data.get('project') ?? '').trim();
    if (!clientId || !clientSecret || !project) return setInvalid(true);
    form.reset();
    onConnect({ clientId, clientSecret, project });
  };
  return (
    <form className="pv-official-google" autoComplete="off" onSubmit={submit}>
      <p className="hint">{t('official.gemini.fields')}</p>
      <Field label={<label htmlFor={`${id}-client`}>{t('official.gemini.clientId')}</label>}>
        <input id={`${id}-client`} name="clientId" className="input mono" spellCheck={false} autoCapitalize="off" autoComplete="off" required />
      </Field>
      <Field label={<label htmlFor={`${id}-secret`}>{t('official.gemini.clientSecret')}</label>}>
        <input id={`${id}-secret`} name="clientSecret" type="password" className="input mono" autoComplete="new-password" required />
      </Field>
      <Field label={<label htmlFor={`${id}-project`}>{t('official.gemini.project')}</label>}>
        <input id={`${id}-project`} name="project" className="input mono" spellCheck={false} autoCapitalize="off" autoComplete="off" required />
      </Field>
      {invalid ? <p role="alert" className="hint st-err">{t('official.gemini.required')}</p> : null}
      <div className="pv-official-actions">
        <Button size="sm" variant="primary" type="submit" icon={LogIn}>{t('official.gemini.continue')}</Button>
        <Button size="sm" variant="ghost" onClick={onCancel}>{t('common.cancel')}</Button>
      </div>
    </form>
  );
}
