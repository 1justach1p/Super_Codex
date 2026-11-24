import { BadgeCheck, Check, Cpu, ExternalLink, Globe, KeyRound, LogIn, LogOut, Plus, RefreshCw, Smartphone, Terminal, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { EngineStatus, RateLimitInfo } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { actions, resolveModel, run, toast, useStore } from '../../store.ts';
import { Button, Collapse, EmptyState, ModelGlyph, Switch, useNow } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { CopyButton, Meter, Pane, engineFamily, mergeEngine, openUrl, presetForEngine, providerForEngine, relative, runtimeOf, upsertProvider, usePresets, useRuntimesOn, windowLabel } from './shared.tsx';
import { confirmOnTop } from './stack.ts';

// Other vendors' own programs (Codex, Claude Code, Gemini CLI…). Conversations run in the
// built-in engine; these are bridges for accounts that only work inside their vendor's client.
// Each has a switch, and every switch starts off: while it is off, the app neither looks for
// the program nor starts it.

/** Switch one outside client on or off (`acp` stands for the agents the user configured by hand). */
async function setRuntime(id: string, next: boolean): Promise<void> {
  const cur = useStore.getState().settings?.externalRuntimes ?? [];
  await actions.updateSettings({ externalRuntimes: next ? [...cur.filter((x) => x !== id), id] : cur.filter((x) => x !== id) });
}

/** Is a conversation running through this client right now? */
function inUse(id: string): boolean {
  const s = useStore.getState();
  return Object.values(s.threads).some((th) => {
    if (th.status !== 'running' && th.status !== 'waiting') return false;
    const p = resolveModel(s.providers, th.model)?.provider;
    return !!p && runtimeOf(p) === id;
  });
}

export function RuntimesTab() {
  const t = useT();
  const engines = useStore((s) => s.engines);
  const local = useStore((s) => s.local);
  const on = useRuntimesOn();
  const [refreshing, setRefreshing] = useState(false);
  // Agents the user set up by hand have no entry of their own in the server's list.
  const custom = useStore((s) => s.providers.some((p) => p.type === 'acp' && runtimeOf(p) === 'acp'));
  const anyOn = engines.some((e) => on.includes(e.id)) || on.includes('acp');
  const refresh = async () => {
    setRefreshing(true);
    const list = await run(() => api.engines(true));
    if (list) useStore.setState({ engines: list });
    setRefreshing(false);
  };
  return (
    <Pane
      title={t('settings.tab.runtimes')}
      desc={t('runtime.desc')}
      actions={
        anyOn ? (
          <Button size="sm" icon={RefreshCw} busy={refreshing} onClick={() => void refresh()}>
            {t('common.refresh')}
          </Button>
        ) : null
      }
    >
      <div className={cx('st-note st-native-note', anyOn && 'some')} key={anyOn ? 'some' : 'none'}>
        <Cpu size={14} strokeWidth={1.8} />
        <span>{t(anyOn ? 'runtime.native.some' : 'runtime.native.none')}</span>
      </div>
      {!local && anyOn ? (
        <div className="st-note">
          <Smartphone size={14} strokeWidth={1.8} />
          <span>{t('runtime.remoteNote')}</span>
        </div>
      ) : null}
      {engines.length === 0 ? (
        <EmptyState icon={BadgeCheck} title={t('runtime.empty.title')} text={t('runtime.empty.text')} />
      ) : (
        <div className="st-cards">
          {engines.map((e, i) => (
            <EngineCard key={e.id} e={e} i={i} on={on.includes(e.id)} />
          ))}
          {custom || on.includes('acp') ? <CustomAgentsCard i={engines.length} on={on.includes('acp')} /> : null}
        </div>
      )}
    </Pane>
  );
}

function EngineCard({ e, i, on }: { e: EngineStatus; i: number; on: boolean }) {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const local = useStore((s) => s.local);
  const presets = usePresets();
  const [busy, setBusy] = useState<string | null>(null);
  const login = e.login ?? { state: 'unknown' as const };
  const entry = providerForEngine(providers, e.id);
  const presetId = presetForEngine(e.id);
  // What the server knows about a client only counts while that client is on.
  const live = on && !!e.enabled && !e.checking;
  const looking = on && !live;
  const installed = live && e.installed;
  const canAdd = installed && (!entry || !entry.enabled) && (!!entry || !!presets?.some((p) => p.id === presetId));
  /** Model-list entries that only work through this client. */
  const dependants = providers.filter((p) => p.enabled && runtimeOf(p) === e.id && (p.type === 'codex' || p.type === 'claude-code' || p.type === 'acp'));

  const act = async (key: string, fn: () => Promise<EngineStatus>) => {
    setBusy(key);
    const s = await run(fn);
    if (s) mergeEngine(s);
    setBusy(null);
  };
  const addToList = async () => {
    setBusy('add');
    const p = await run(() => (entry ? api.updateProvider(entry.id, { enabled: true }) : api.createProvider({ presetId })));
    setBusy(null);
    if (p) {
      upsertProvider(p);
      toast(t('runtime.added', { name: p.name }), 'success');
    }
  };
  const set = async (next: boolean) => {
    setBusy('switch');
    await setRuntime(e.id, next);
    setBusy(null);
  };
  const toggle = (next: boolean) => {
    if (next) return void set(true);
    // Switching off ends the client's processes: say so first when a conversation is using it right now.
    if (!inUse(e.id)) return void set(false);
    confirmOnTop({
      title: t('runtime.off.confirmTitle', { name: e.label }),
      message: t('runtime.off.confirmText', { name: e.label }),
      confirmLabel: t('runtime.off.confirm'),
      danger: true,
      onConfirm: () => set(false),
    });
  };

  const signIn =
    e.id === 'codex' ? (
      // From a phone the browser flow's callback cannot reach the host, so the device code comes first there.
      <span className={cx('st-btn-pair', !local && 'rev')}>
        <Button size="sm" variant="primary" icon={Globe} busy={busy === 'chatgpt'} disabled={!!busy} onClick={() => void act('chatgpt', () => api.engineLogin('codex', 'chatgpt'))}>
          {t('runtime.signIn.browser')}
        </Button>
        <Button size="sm" icon={KeyRound} busy={busy === 'device'} disabled={!!busy} onClick={() => void act('device', () => api.engineLogin('codex', 'device'))}>
          {t('runtime.signIn.device')}
        </Button>
      </span>
    ) : (
      <Button size="sm" variant="primary" icon={LogIn} busy={busy === 'login'} disabled={!!busy} onClick={() => void act('login', () => api.engineLogin(e.id))}>
        {t('runtime.signIn')}
      </Button>
    );

  return (
    <div className={cx('st-card st-engine', !on && 'off', live && !e.installed && 'missing', live && login.state === 'pending' && 'pending')} style={{ '--i': i } as CSSProperties}>
      <div className="st-engine-head">
        <span className="st-glyph lg">
          <ModelGlyph family={engineFamily(e.id)} size={19} />
        </span>
        <div className="grow st-engine-id">
          <div className="st-engine-name">
            <span className="ellipsis">{e.label}</span>
            {live ? e.installed ? e.version ? <span className="badge mono">{e.version.replace(/^v?/, 'v')}</span> : null : <span className="badge">{t('runtime.notInstalled')}</span> : null}
          </div>
          {installed && e.path ? (
            <div className="st-engine-path mono ellipsis" title={e.path}>
              {e.path}
            </div>
          ) : (
            <div className="st-engine-use">{t(`runtime.use.${e.id}`)}</div>
          )}
        </div>
        {installed ? <AccountPill login={login} /> : null}
        <Switch checked={on} onChange={toggle} disabled={busy === 'switch'} label={t('runtime.switch', { name: e.label })} />
      </div>

      {!on && dependants.length ? (
        <div className="st-engine-waiting">
          <span className="st-dot-off" />
          <span>{t('runtime.waiting', { names: dependants.map((p) => p.name).join(t('common.listSep')) })}</span>
        </div>
      ) : null}

      <Collapse open={on} className="st-engine-body">
        <div className="st-engine-details">
          {looking ? (
            <div className="st-account dimmer">
              <span className="spinner" />
              <span>{t('runtime.looking')}</span>
            </div>
          ) : !e.installed ? (
            e.installHint ? (
              <div className="st-install">
                <div className="hint">{t('runtime.installHint')}</div>
                <div className="st-code">
                  <code className="grow">{e.installHint}</code>
                  <CopyButton text={e.installHint} />
                </div>
              </div>
            ) : (
              <div className="hint">{t('runtime.notFound')}</div>
            )
          ) : (
            <>
              {login.state === 'signed_in' ? (
                <div className="st-account">
                  <span className="st-account-text">
                    {login.account ? (
                      <>
                        {t('runtime.signedInAs')} <b className="ellipsis">{login.account}</b>
                      </>
                    ) : (
                      t('runtime.signedIn')
                    )}
                  </span>
                  {login.plan ? <span className="badge blue">{login.plan}</span> : null}
                  {login.method ? <span className="dimmer st-method">{login.method}</span> : null}
                </div>
              ) : login.state === 'signed_out' ? (
                <div className="st-account dim">{t('runtime.signedOutText')}</div>
              ) : login.state === 'error' ? (
                <div className="st-error">
                  <TriangleAlert size={14} strokeWidth={1.9} />
                  <span>{login.error || t('runtime.loginError')}</span>
                </div>
              ) : login.state === 'unknown' ? (
                <div className="st-account dimmer">{t('runtime.unknownText')}</div>
              ) : null}

              {login.state === 'pending' ? <PendingLogin e={e} busy={busy} onCancel={() => void act('cancel', () => api.engineLoginCancel(e.id))} /> : null}

              {e.rateLimits?.length ? (
                <div className="st-limits">
                  {e.rateLimits.map((rl) => (
                    <LimitRow key={rl.window + (rl.label ?? '')} rl={rl} />
                  ))}
                </div>
              ) : null}

              {e.error ? (
                <div className="st-error">
                  <TriangleAlert size={14} strokeWidth={1.9} />
                  <span>{e.error}</span>
                </div>
              ) : null}

              <div className="st-engine-actions">
                {login.state === 'signed_out' || login.state === 'error' || login.state === 'unknown' ? signIn : null}
                {login.state === 'signed_in' ? (
                  <Button size="sm" variant="ghost" icon={LogOut} busy={busy === 'logout'} disabled={!!busy} onClick={() => void act('logout', () => api.engineLogout(e.id))}>
                    {t('runtime.signOut')}
                  </Button>
                ) : null}
                <span className="grow" />
                {canAdd ? (
                  <Button size="sm" icon={Plus} busy={busy === 'add'} disabled={!!busy} onClick={() => void addToList()}>
                    {t('runtime.addToList')}
                  </Button>
                ) : entry?.enabled ? (
                  <span className="st-inlist">
                    <Check size={13} strokeWidth={2.2} />
                    {t('runtime.inList')}
                  </span>
                ) : null}
              </div>
            </>
          )}
        </div>
      </Collapse>
    </div>
  );
}

/** Agents added by hand under Providers (any program that speaks ACP): one switch for all of them. */
function CustomAgentsCard({ i, on }: { i: number; on: boolean }) {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const [busy, setBusy] = useState(false);
  const mine = providers.filter((p) => p.type === 'acp' && runtimeOf(p) === 'acp');
  const name = t('runtime.custom.title');
  const set = async (next: boolean) => {
    setBusy(true);
    await setRuntime('acp', next);
    setBusy(false);
  };
  const toggle = (next: boolean) => {
    if (next || !inUse('acp')) return void set(next);
    confirmOnTop({ title: t('runtime.off.confirmTitle', { name }), message: t('runtime.off.confirmText', { name }), confirmLabel: t('runtime.off.confirm'), danger: true, onConfirm: () => set(false) });
  };
  return (
    <div className={cx('st-card st-engine', !on && 'off')} style={{ '--i': i } as CSSProperties}>
      <div className="st-engine-head">
        <span className="st-glyph lg">
          <Terminal size={18} strokeWidth={1.7} />
        </span>
        <div className="grow st-engine-id">
          <div className="st-engine-name">
            <span className="ellipsis">{name}</span>
          </div>
          <div className="st-engine-use">{t('runtime.custom.use')}</div>
        </div>
        <Switch checked={on} onChange={toggle} disabled={busy} label={t('runtime.switch', { name })} />
      </div>
      {mine.length ? (
        <div className="st-engine-waiting">
          <span className={cx('st-dot-off', on && 'on')} />
          <span>{t(on ? 'runtime.custom.list' : 'runtime.waiting', { names: mine.map((p) => p.name).join(t('common.listSep')) })}</span>
        </div>
      ) : null}
    </div>
  );
}

function AccountPill({ login }: { login: NonNullable<EngineStatus['login']> | { state: 'unknown' } }) {
  const t = useT();
  const s = login.state;
  return <span className={cx('st-pill', s)}>{t(`runtime.state.${s}`)}</span>;
}

function PendingLogin({ e, busy, onCancel }: { e: EngineStatus; busy: string | null; onCancel: () => void }) {
  const t = useT();
  const login = e.login!;
  return (
    <div className="st-pending">
      <div className="st-pending-head">
        <span className="spinner" />
        <span className="shimmer">{t('runtime.pending')}</span>
      </div>
      {login.userCode ? (
        <div className="st-usercode">
          <div className="hint">{t('runtime.userCodeHint')}</div>
          <div className="st-usercode-row">
            <span className="st-usercode-value mono" key={login.userCode}>
              {login.userCode}
            </span>
            <CopyButton text={login.userCode} withText />
          </div>
        </div>
      ) : null}
      <div className="st-engine-actions">
        {login.authUrl ? (
          <>
            <Button size="sm" variant="accent" icon={ExternalLink} onClick={() => openUrl(login.authUrl!)}>
              {t('runtime.openSignIn')}
            </Button>
            <CopyButton text={login.authUrl} label={t('runtime.copyLink')} />
          </>
        ) : null}
        <span className="grow" />
        <Button size="sm" variant="ghost" busy={busy === 'cancel'} onClick={onCancel}>
          {t('common.cancel')}
        </Button>
      </div>
    </div>
  );
}

export function LimitRow({ rl }: { rl: RateLimitInfo }) {
  const t = useT();
  const now = useNow(30_000);
  return (
    <div className="st-limit">
      <span className="st-limit-label ellipsis">{windowLabel(rl)}</span>
      <Meter percent={rl.usedPercent} />
      <span className="st-limit-pct tnum">{t('usage.pct', { n: Math.round(rl.usedPercent) })}</span>
      <span className="st-limit-reset dimmer ellipsis">{rl.resetsAt ? t('usage.resets', { when: relative(rl.resetsAt, now) }) : ''}</span>
    </div>
  );
}
