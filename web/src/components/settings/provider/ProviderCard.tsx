// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// One provider in the list (port of ProviderCard / ProviderCardActions presentation): icon,
// name, protocol badge, host, model count, key state, the last connectivity check, the
// enabled switch and quick actions (test, edit, duplicate, delete).
import { CopyPlus, Ellipsis, Gauge, Pencil, RefreshCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { Provider } from '../../../../../shared/types.ts';
import { api } from '../../../api.ts';
import { useT } from '../../../i18n/index.ts';
import { MASKED_VALUE, providerTools } from '../../../providerTools.ts';
import { run, toast, useStore } from '../../../store.ts';
import { Dropdown, IconButton, Spinner, Switch, useNow } from '../../../ui.tsx';
import type { MenuEntry } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import { TypeBadge, hostOf, isApiType, isLocalUrl, patchProviderLocal, removeProviderLocal, runtimeName, runtimeOf, upsertProvider } from '../shared.tsx';
import { confirmOnTop, pushModal, replaceModal } from '../stack.ts';
import { CheckChip, checkSentence, runCheck } from './CheckStatus.tsx';
import { ProviderIconBox } from './ProviderIcon.tsx';
import { useProviderUi } from './state.ts';
import { localName } from '../../../presetNames.ts';

const unmasked = (o?: Record<string, string>) => (o ? Object.fromEntries(Object.entries(o).filter(([, v]) => v !== MASKED_VALUE)) : undefined);

export function testProvider(p: Provider, t: (k: string, v?: Record<string, string | number>) => string, quiet = false) {
  return runCheck({ providerId: p.id }, p.id).then((c) => {
    if (!quiet) toast(checkSentence(c, p.name, t), c.state === 'done' && c.result.status === 'operational' ? 'success' : c.state === 'done' && c.result.status === 'degraded' ? 'warn' : 'error');
    return c;
  });
}

export function ProviderCard({ p, i }: { p: Provider; i: number }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const check = useProviderUi((s) => s.checks[p.id]);
  const now = useNow(30_000, !!check);
  const [busy, setBusy] = useState(false);
  const apiType = isApiType(p.type);
  const host = apiType ? hostOf(p.baseUrl) : p.type === 'acp' ? [p.acp?.command, ...(p.acp?.args ?? [])].filter(Boolean).join(' ') : '';
  const count = p.models.filter((m) => !m.hidden).length;
  const key = apiType ? (p.hasKey ? { cls: 'ok', text: t('provider.keySaved') } : isLocalUrl(p.baseUrl) ? { cls: '', text: t('provider.localNoKey') } : { cls: 'warn', text: t('provider.noKey') }) : p.type === 'acp' ? { cls: '', text: t('provider.acpLogin') } : { cls: 'ok', text: t('provider.officialLogin') };
  const open = () => pushModal({ type: 'provider', providerId: p.id });

  const toggle = async (enabled: boolean) => {
    patchProviderLocal(p.id, { enabled });
    const r = await run(() => api.updateProvider(p.id, { enabled }));
    if (r) upsertProvider(r);
    else patchProviderLocal(p.id, { enabled: !enabled });
  };
  const refresh = async () => {
    setBusy(true);
    const r = await run(() => api.refreshModels(p.id));
    setBusy(false);
    if (r) {
      upsertProvider(r);
      toast(t('provider.fetch.ok', { n: r.models.length }), 'success');
    }
  };
  const duplicate = async () => {
    const { id: _id, hasKey, createdAt: _c, order: _o, modelsFetchedAt: _m, apiKey: _k, source: _s, sourceRef: _r, dormant: _d, env, headers, acp, ...rest } = p;
    // Masked values are never sent as values: the server copies the secrets (key, secret headers and
    // environment, the proxy password behind the mask) from the original.
    setBusy(true);
    const r = await run(() =>
      providerTools.createProvider({
        ...rest,
        env: unmasked(env),
        headers: unmasked(headers),
        ...(acp ? { acp: { ...acp, env: unmasked(acp.env) } } : {}),
        name: t('provider.copyName', { name: p.name }),
        source: 'user',
        copySecretsFrom: p.id,
      }),
    );
    setBusy(false);
    if (!r) return;
    upsertProvider(r);
    if (hasKey && !r.hasKey) toast(t('provider.dupNoKey'), 'info');
    pushModal({ type: 'provider', providerId: r.id });
  };
  const remove = () =>
    confirmOnTop({
      title: t('provider.delete.title', { name: p.name }),
      message: t('provider.delete.message'),
      confirmLabel: t('common.delete'),
      danger: true,
      onConfirm: async () => {
        const ok = await run(() => api.deleteProvider(p.id));
        if (ok) removeProviderLocal(p.id);
      },
    });

  const menu: MenuEntry[] = [
    { label: t('common.edit'), icon: Pencil, onClick: open },
    ...(apiType ? [{ label: t('pv.list.test'), icon: Gauge, onClick: () => void testProvider(p, t) }, { label: t('provider.refreshModels'), icon: RefreshCw, onClick: () => void refresh() }] : []),
    { label: t('provider.duplicate'), icon: CopyPlus, onClick: () => void duplicate() },
    { type: 'sep' },
    { label: t('common.delete'), icon: Trash2, danger: true, onClick: remove },
  ];

  return (
    <div
      className={cx('st-prow pv-card', (!p.enabled || p.dormant) && 'off')}
      style={{ '--i': i } as CSSProperties}
      role="button"
      tabIndex={0}
      aria-label={t('pv.list.edit', { name: p.name })}
      onClick={open}
      onKeyDown={(e) => {
        if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
          e.preventDefault();
          open();
        }
      }}
    >
      <ProviderIconBox icon={p.icon} name={localName(p.name)} color={p.color} className="pv-card-icon" />
      <div className="grow st-prow-main">
        <div className="st-prow-top">
          <span className="st-prow-name ellipsis">{localName(p.name)}</span>
          <TypeBadge type={p.type} runner={p.runner} />
          {p.dormant ? (
            <button
              type="button"
              className="badge pv-dormant"
              title={t('provider.dormant.title', { client: runtimeName(runtimeOf(p)) })}
              onClick={(e) => {
                e.stopPropagation();
                replaceModal({ type: 'settings', tab: 'runtimes' });
              }}
            >
              {t('provider.dormant')}
            </button>
          ) : null}
          {p.notes ? <span className="pv-card-notes ellipsis">{p.notes}</span> : null}
        </div>
        <div className="st-prow-meta">
          {host ? <span className="mono ellipsis st-prow-host">{host}</span> : null}
          <span className="st-dot-sep">{t('provider.modelCount', { n: count })}</span>
          <span className={cx('st-key', key.cls)}>{key.text}</span>
          {check ? <CheckChip c={check} now={now} /> : null}
        </div>
      </div>
      {busy ? <Spinner /> : null}
      <span className="st-stop" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
        {apiType && !isMobile ? <IconButton icon={Gauge} label={t('pv.list.test')} onClick={() => void testProvider(p, t)} disabled={check?.state === 'busy'} className="pv-card-test" /> : null}
        <Switch checked={p.enabled} onChange={(v) => void toggle(v)} label={t('provider.enabled')} />
        <Dropdown items={menu} placement="bottom-end" width={210}>
          {({ ref, toggle: tg, open: o }) => <IconButton btnRef={ref} icon={Ellipsis} label={t('pv.list.more', { name: p.name })} active={o} onClick={tg} />}
        </Dropdown>
      </span>
    </div>
  );
}
