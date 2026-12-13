import { Lock, LogOut, Monitor, RefreshCw, ShieldAlert, Smartphone, Tablet, TriangleAlert, Wifi } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { PairedDevice, RemoteInfo, Settings } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { actions, run, useStore } from '../../store.ts';
import { hasUnsaved } from '../../unsaved.ts';
import { Button, Collapse, IconButton, Spinner, Switch, useNow } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { CommitInput, CopyButton, Pane, Row, Section, errText, relative } from './shared.tsx';
import { confirmOnTop } from './stack.ts';
import { listenerUrl } from './listener.ts';

/** Lifetime of a pairing code on the server; only used to draw the countdown bar. */
const CODE_TTL = 5 * 60_000;
/** A successful pairing consumes the token and changes the list on the host. */
const DEVICE_REFRESH = 4000;

export function RemoteTab() {
  const local = useStore((s) => s.local);
  return local ? <RemoteHost /> : <RemoteClient />;
}

function RemoteHost() {
  const t = useT();
  const settings = useStore((s) => s.settings);
  const platform = useStore((s) => s.platform);
  const [info, setInfo] = useState<RemoteInfo | null>(null);
  const [error, setError] = useState('');
  const [relistening, setRelistening] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const sequence = useRef(0);
  const enabled = settings?.lan.enabled;

  const load = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const r = await api.remote();
      if (request !== sequence.current) return;
      setInfo(r);
      setError('');
      return r;
    } catch (e) {
      if (request === sequence.current) setError(errText(e));
    }
  }, []);

  useEffect(() => {
    if (relistening) return;
    let stopped = false;
    let polling = false;
    let timer: number | undefined;
    const poll = async () => {
      if (document.hidden || stopped || polling) return;
      polling = true;
      const current = await load();
      polling = false;
      // A transient error (including during a rebind) must not leave the port field disabled.
      if (stopped || document.hidden || (!enabled && current)) return;
      // This is the next time the digits can change: code expiry or the end of a cooldown.
      const remaining = current?.enabled ? current.pairingCodeExpiresAt - Date.now() : 0;
      timer = window.setTimeout(poll, remaining > 0 ? Math.min(remaining, DEVICE_REFRESH) : DEVICE_REFRESH);
    };
    const visibility = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void poll();
    };
    void poll();
    document.addEventListener('visibilitychange', visibility);
    return () => {
      stopped = true;
      ++sequence.current;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibility);
    };
  }, [enabled, load, relistening]);

  const now = useNow(1000, !!info);

  if (!settings) return null;
  const lan = settings.lan;
  const relisten = async (p: Partial<Settings['lan']>) => {
    if (relistening) return;
    if (p.port !== undefined && hasUnsaved()) {
      setError(t('files.unsaved'));
      return;
    }
    setRelistening(true);
    try {
      await actions.updateSettings(
        { lan: { ...lan, ...p } },
        {
          onResponse: (response) => {
            // Only the original listener knows which port actually bound. A requested port
            // may already belong to another process, or be overridden by --port.
            const next = listenerUrl(location.href, info?.port, response.headers.get('x-super-codex-port'));
            if (next) location.replace(next);
          },
        },
      );
    } finally {
      setRelistening(false);
    }
  };
  const refresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };
  const revoke = (d: PairedDevice) =>
    confirmOnTop({
      title: t('remote.revoke.title', { name: d.name }),
      message: t('remote.revoke.message'),
      confirmLabel: t('remote.revoke'),
      danger: true,
      onConfirm: async () => {
        await run(() => api.revokeDevice(d.id));
        await load();
      },
    });

  const devices = [...(info?.devices ?? [])].sort((a, b) => b.lastSeenAt - a.lastSeenAt);

  return (
    <Pane title={t('settings.tab.remote')} desc={t('remote.desc')}>
      <div className="st-rows">
        <Row label={t('remote.enable')} desc={t('remote.enableDesc')}>
          <span className="row gap-8">
            {relistening ? <Spinner /> : null}
            <Switch checked={lan.enabled} disabled={relistening} onChange={(enabled) => void relisten({ enabled })} label={t('remote.enable')} />
          </span>
        </Row>
        <Row label={t('remote.port')} desc={t('remote.portDesc')}>
          <CommitInput
            value={String(lan.port)}
            disabled={relistening || !info}
            type="number"
            inputMode="numeric"
            className="st-port tnum"
            ariaLabel={t('remote.port')}
            onCommit={(v) => {
              const n = Number(v.trim());
              if (Number.isInteger(n) && n >= 1024 && n < 65536 && n !== lan.port) void relisten({ port: n });
            }}
          />
        </Row>
      </div>

      {error ? (
        <div className="st-error">
          <TriangleAlert size={14} strokeWidth={1.9} />
          <span>{error}</span>
        </div>
      ) : null}

      <Collapse open={lan.enabled}>
        <div className="st-pair-wrap">{info?.enabled ? <PairingCard info={info} now={now} refreshing={refreshing} onRefresh={() => void refresh()} /> : <div className="st-card st-pair st-skel-card" />}</div>
      </Collapse>

      <Section title={t('remote.devices')} hint={t('remote.devicesHint')}>
        {info === null ? (
          <div className="st-skel-line" />
        ) : devices.length === 0 ? (
          <div className="st-muted-box">{t('remote.noDevices')}</div>
        ) : (
          <div className="st-list">
            {devices.map((d, i) => (
              <DeviceRow key={d.id} d={d} i={i} now={now} onRevoke={() => revoke(d)} />
            ))}
          </div>
        )}
      </Section>

      <Section title={t('remote.notes')}>
        <ul className="st-notes">
          {info?.pinned ? (
            <li>
              <TriangleAlert size={14} strokeWidth={1.8} />
              <span>{t('remote.note.pinned')}</span>
            </li>
          ) : null}
          <li>
            <Wifi size={14} strokeWidth={1.8} />
            <span>{t('remote.note.network')}</span>
          </li>
          {platform === 'win32' ? (
            <li>
              <ShieldAlert size={14} strokeWidth={1.8} />
              <span>{t('remote.note.firewall')}</span>
            </li>
          ) : null}
          <li>
            <Lock size={14} strokeWidth={1.8} />
            <span>{info?.https ? t('remote.note.https') : t('remote.note.http')}</span>
          </li>
        </ul>
      </Section>
    </Pane>
  );
}

function PairingCard({ info, now, refreshing, onRefresh }: { info: RemoteInfo; now: number; refreshing: boolean; onRefresh: () => void }) {
  const t = useT();
  const left = Math.max(0, info.pairingCodeExpiresAt - now);
  const mm = Math.floor(left / 60_000);
  const ss = String(Math.floor((left % 60_000) / 1000)).padStart(2, '0');
  const code = info.pairingCode;
  return (
    <div className="st-card st-pair">
      <div className="st-qr-col">
        {info.qrSvg ? <div key={info.qrUrl} className="st-qr" role="img" aria-label={t('remote.qr')} dangerouslySetInnerHTML={{ __html: info.qrSvg }} /> : <div className="st-qr empty">{t('remote.noAddress')}</div>}
        <button type="button" className={cx('st-qr-refresh', refreshing && 'spin')} onClick={onRefresh} disabled={refreshing}>
          <RefreshCw size={12} strokeWidth={2} />
          {t('remote.qrRefresh')}
        </button>
      </div>
      <ol className="st-steps">
        <li>
          <span className="st-step-n">1</span>
          <div className="grow">
            <div className="st-step-title">{t('remote.step.scan')}</div>
            <div className="hint">{t('remote.step.scanDesc')}</div>
          </div>
        </li>
        <li>
          <span className="st-step-n">2</span>
          <div className="grow">
            <div className="st-step-title">{t('remote.step.open')}</div>
            {info.urls.length ? (
              <div className="st-urls">
                {info.urls.map((u) => (
                  <div key={u} className="st-url">
                    <span className="mono ellipsis grow">{u}</span>
                    <CopyButton text={u} />
                  </div>
                ))}
              </div>
            ) : (
              <div className="hint">{t('remote.noAddress')}</div>
            )}
          </div>
        </li>
        <li>
          <span className="st-step-n">3</span>
          {!code ? (
            <div className="grow st-step-title" role="status">{t('pair.tooMany')}</div>
          ) : left === 0 ? (
            <Spinner />
          ) : (
            <div className="grow">
              <div className="st-step-title">{t('remote.step.code')}</div>
              <div className="st-code-box">
                <span key={code} className="st-bigcode mono" aria-label={code.split('').join(' ')}>
                  {code.split('').map((c, i) => (
                    <span key={i} className={cx('st-digit', i === 3 && 'gap')} style={{ '--i': i } as CSSProperties}>
                      {c}
                    </span>
                  ))}
                </span>
                <div className="st-countdown">
                  <div className="st-countdown-bar">
                    <span style={{ transform: `scaleX(${Math.min(1, left / CODE_TTL)})` }} />
                  </div>
                  <span className="tnum dimmer">{t('remote.expires', { time: `${mm}:${ss}` })}</span>
                </div>
              </div>
            </div>
          )}
        </li>
      </ol>
    </div>
  );
}

function DeviceRow({ d, i, now, onRevoke }: { d: PairedDevice; i: number; now: number; onRevoke: () => void }) {
  const t = useT();
  const ua = d.userAgent ?? '';
  const Icon = /iPad|Tablet/i.test(ua) ? Tablet : /iPhone|Android|Mobile/i.test(ua) ? Smartphone : Monitor;
  return (
    <div className="st-device" style={{ '--i': i } as CSSProperties}>
      <span className="st-glyph">
        <Icon size={15} strokeWidth={1.7} />
      </span>
      <div className="grow st-device-main">
        <div className="st-device-name">
          <span className="ellipsis">{d.name}</span>
          {d.current ? <span className="badge blue">{t('remote.thisDevice')}</span> : null}
        </div>
        <div className="st-device-meta">
          {t('remote.lastSeen', { when: relative(d.lastSeenAt, now) })}
          {d.ip ? <span className="mono"> · {d.ip}</span> : null}
        </div>
      </div>
      <Button size="sm" variant="ghost" className="st-danger-ghost" onClick={onRevoke}>
        {t('remote.revoke')}
      </Button>
    </div>
  );
}

// ───────────────────────────── opened from a paired phone ─────────────────────────────

function RemoteClient() {
  const t = useT();
  const hostname = useStore((s) => s.hostname);
  const deviceName = useStore((s) => s.deviceName);
  const signOut = () =>
    confirmOnTop({
      title: t('remote.client.signOutTitle'),
      message: t('remote.client.signOutMessage'),
      confirmLabel: t('remote.client.signOut'),
      danger: true,
      onConfirm: async () => {
        await api.logout().catch(() => {});
        location.reload();
      },
    });
  return (
    <Pane title={t('settings.tab.remote')} desc={t('remote.client.desc')}>
      <div className="st-card st-client">
        <span className="st-glyph lg">
          <Smartphone size={18} strokeWidth={1.7} />
        </span>
        <div className="grow">
          <div className="st-client-title">{t('remote.client.connected', { host: hostname })}</div>
          {deviceName ? <div className="hint">{t('remote.client.device', { name: deviceName })}</div> : null}
        </div>
        <IconButton icon={RefreshCw} label={t('common.refresh')} onClick={() => location.reload()} />
      </div>
      <div className="st-note">
        <Lock size={14} strokeWidth={1.8} />
        <span>{t('remote.client.hidden')}</span>
      </div>
      <div className="st-actions-row">
        <Button variant="danger" icon={LogOut} onClick={signOut}>
          {t('remote.client.signOut')}
        </Button>
      </div>
    </Pane>
  );
}
