import { ChevronDown } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { Locale, PermissionMode, Settings } from '../../../../shared/types.ts';
import { permLabel } from '../../i18n/core.ts';
import { LOCALES, useT } from '../../i18n/index.ts';
import { http } from '../../api.ts';
import { actions, allModels, toast, useProviderHints, useStore } from '../../store.ts';
import { CODE_FONTS, UI_FONTS, choiceOf, fontAvailable, fontInstalled } from '../../fonts.ts';
import type { FontChoice } from '../../fonts.ts';
import { Button, Collapse, Dropdown, Segmented, Switch } from '../../ui.tsx';
import type { MenuEntry } from '../../ui.tsx';
import { cx, modelLabel, providerName } from '../../util.ts';
import { FontPicker, familiesOf } from './FontPicker.tsx';
import '../../i18n/worktree.ts';
import { CommitInput, CommitTextarea, Pane, Row, Section, Stepper, isApiType, runtimeOf } from './shared.tsx';
import { confirmOnTop } from './stack.ts';

const MODES: PermissionMode[] = ['readonly', 'ask', 'auto', 'full'];
const DEFAULT_UI_FONT = '"Segoe UI", "PingFang SC", "Microsoft YaHei UI", sans-serif';
const DEFAULT_CODE_FONT = '"Cascadia Code", Consolas, "Sarasa Mono SC", monospace';
/**
 * A font setting as Claude shows it: the chosen face, written in that face, and the others in a
 * menu. "Custom…" opens the font picker (installed fonts, in the order they are tried). A face
 * that is not installed says so, and the closest installed fonts stand in for it.
 */
function FontRow(props: { label: string; desc: string; value: string; choices: FontChoice[]; defaultLabel: string; defaultCss: string; generic: 'sans-serif' | 'monospace'; onChange: (css: string) => void }) {
  const t = useT();
  const { value, choices } = props;
  const chosen = choiceOf(value, choices);
  const custom = !!value.trim() && !chosen;
  const [picking, setPicking] = useState(false);
  const missing = chosen && !fontAvailable(chosen);
  const items: MenuEntry[] = [
    { label: <span style={{ fontFamily: props.defaultCss }}>{props.defaultLabel}</span>, checked: !value.trim(), onClick: () => props.onChange('') },
    ...choices.map(
      (c): MenuEntry => ({
        label: <span style={{ fontFamily: c.css }}>{c.name}</span>,
        hint: fontAvailable(c) ? undefined : t('settings.font.notInstalledShort'),
        checked: chosen?.id === c.id,
        onClick: () => props.onChange(c.css),
      }),
    ),
    { type: 'sep' },
    { label: t('settings.font.custom'), checked: custom, onClick: () => setPicking(true) },
  ];
  const families = custom ? familiesOf(value) : [];
  // A custom list whose first font the engine cannot find (a name picked from an older list).
  const lost = families[0] && !fontInstalled(families[0]) ? families[0] : undefined;
  const shown = chosen ? chosen.name : custom ? families[0] ?? t('settings.font.customShort') : props.defaultLabel;
  return (
    <>
      <Row label={props.label} desc={missing ? t('settings.font.notInstalled', { name: chosen.name }) : lost ? t('settings.font.customMissing', { name: lost }) : props.desc}>
        <Dropdown items={items} placement="bottom-end" width={280}>
          {({ ref, toggle, open }) => (
            <button ref={ref} type="button" className={cx('st-font-pick', open && 'open')} onClick={toggle} style={{ fontFamily: chosen?.css ?? (custom ? value : props.defaultCss) }}>
              <span className="ellipsis">{shown}</span>
              <ChevronDown size={14} strokeWidth={1.8} />
            </button>
          )}
        </Dropdown>
      </Row>
      {custom ? (
        <Row label={t('settings.font.customList')} desc={families.join(' · ')}>
          <Button size="sm" onClick={() => setPicking(true)}>
            {t('settings.font.edit')}
          </Button>
        </Row>
      ) : null}
      {picking ? <FontPicker title={props.label} value={value || props.defaultCss} generic={props.generic} onSave={props.onChange} onClose={() => setPicking(false)} /> : null}
    </>
  );
}

interface ProxyInUse {
  source: 'none' | 'custom' | 'env' | 'system';
  url?: string;
}

/** Which route requests take right now: with "follow the system" that is not visible from the setting itself. */
function ProxyInUseLine({ mode, url }: { mode: Settings['proxy']['mode']; url?: string }) {
  const t = useT();
  const [route, setRoute] = useState<ProxyInUse | null>(null);
  useEffect(() => {
    let live = true;
    // The server re-reads the system setting when the mode changes; ask once it has.
    const timer = setTimeout(() => {
      http
        .get<ProxyInUse>('/api/proxy')
        .then((r) => live && setRoute(r))
        .catch(() => live && setRoute(null));
    }, 250);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [mode, url]);
  if (!route || mode !== 'env') return null;
  return (
    <div className="hint st-proxy-inuse">
      {route.source === 'none' ? t('settings.proxy.inUse.none') : t(`settings.proxy.inUse.${route.source}`, { url: route.url ?? '' })}
    </div>
  );
}

export function GeneralTab() {
  const t = useT();
  const settings = useStore((s) => s.settings);
  const expandTools = useStore((s) => s.expandTools);
  const locale = useStore((s) => s.locale);
  const platform = useStore((s) => s.platform);
  const providers = useStore((s) => s.providers);
  const hints = useProviderHints();
  if (!settings) return null;
  const set = (p: Partial<Settings>) => void actions.updateSettings(p);
  const isMac = platform === 'darwin' || /Mac|iPhone|iPad/.test(navigator.userAgent);
  const mod = isMac ? '⌘' : 'Ctrl';
  const win = platform === 'win32';
  // Titles and commit messages are written by a model reached directly over an API.
  // (An endpoint set to run through an outside client still counts while that client is off: it is spoken to directly then.)
  const runtimesOn = settings.externalRuntimes ?? [];
  const utilityChoices = allModels(providers).filter((m) => isApiType(m.provider.type) && !runtimesOn.includes(runtimeOf(m.provider) ?? ''));
  const utilityValue = settings.utilityModel ? `${settings.utilityModel.providerId}\n${settings.utilityModel.modelId}` : '';
  const utilityMissing = !!settings.utilityModel && !utilityChoices.some((m) => `${m.provider.id}\n${m.model.id}` === utilityValue);
  const desktop = window.scDesktop;
  // Providers that expose the OpenAI-style `/audio/transcriptions` endpoint.
  const voice = settings.voice ?? { providerId: null, model: '' };
  const worktrees = settings.worktrees ?? { root: '', keep: 15, autoDelete: true };
  const voiceProviders = providers.filter((p) => p.enabled && (p.type === 'openai-responses' || p.type === 'openai-chat'));
  const voiceMissing = !!voice.providerId && !voiceProviders.some((p) => p.id === voice.providerId);

  return (
    <Pane title={t('settings.tab.general')}>
      <Section title={t('settings.appearance')} card>
        <Row label={t('settings.language')} desc={t('settings.language.desc')}>
          <select className="select" value={locale} onChange={(e) => actions.setLocale(e.target.value as Locale)} aria-label={t('settings.language')}>
            {LOCALES.map((l) => (
              <option key={l.id} value={l.id}>
                {l.label}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t('settings.theme')}>
          <Segmented
            value={settings.theme}
            onChange={(theme) => set({ theme })}
            options={[
              { value: 'dark', label: t('settings.theme.dark') },
              { value: 'light', label: t('settings.theme.light') },
              { value: 'system', label: t('settings.theme.system') },
            ]}
          />
        </Row>
        <Row label={t('settings.fontSize')} desc={t('settings.fontSize.desc')}>
          <Stepper value={settings.fontSize} min={12} max={20} onChange={(fontSize) => set({ fontSize })} suffix=" px" label={t('settings.fontSize')} />
        </Row>
        <Row label={t('settings.codeFontSize')}>
          <Stepper value={settings.codeFontSize} min={10} max={20} onChange={(codeFontSize) => set({ codeFontSize })} suffix=" px" label={t('settings.codeFontSize')} />
        </Row>
        <FontRow
          label={t('settings.fontFamily')}
          desc={t('settings.font.note')}
          value={settings.fontFamily}
          choices={UI_FONTS}
          defaultLabel={t('settings.font.default')}
          defaultCss={DEFAULT_UI_FONT}
          generic="sans-serif"
          onChange={(fontFamily) => set({ fontFamily })}
        />
        <FontRow
          label={t('settings.proseFont')}
          desc={t('settings.proseFont.desc')}
          value={settings.proseFontFamily ?? ''}
          choices={UI_FONTS}
          defaultLabel={t('settings.font.sameAsUi')}
          defaultCss={settings.fontFamily || DEFAULT_UI_FONT}
          generic="sans-serif"
          onChange={(proseFontFamily) => set({ proseFontFamily })}
        />
        <FontRow
          label={t('settings.codeFontFamily')}
          desc={t('settings.codeFontFamily.short')}
          value={settings.codeFontFamily}
          choices={CODE_FONTS}
          defaultLabel={t('settings.font.default')}
          defaultCss={DEFAULT_CODE_FONT}
          generic="monospace"
          onChange={(codeFontFamily) => set({ codeFontFamily })}
        />
      </Section>

      <Section title={t('settings.conversations')} card>
        <Row label={t('settings.defaultPermission')} desc={t(`perm.desc.${settings.defaultPermissionMode}`)}>
          <select className="select" value={settings.defaultPermissionMode} onChange={(e) => set({ defaultPermissionMode: e.target.value as PermissionMode })} aria-label={t('settings.defaultPermission')}>
            {MODES.map((m) => (
              <option key={m} value={m}>
                {permLabel(m)}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t('settings.sendKey')} desc={settings.sendKey === 'enter' ? t('settings.sendKey.enterDesc', { mod }) : t('settings.sendKey.modDesc', { mod })}>
          <Segmented
            value={settings.sendKey}
            onChange={(sendKey) => set({ sendKey })}
            options={[
              { value: 'enter', label: t('settings.key.enter') },
              { value: 'mod+enter', label: `${mod} + ${t('settings.key.enter')}` },
            ]}
          />
        </Row>
        <Row label={t('settings.autoCompact')} desc={t('settings.autoCompact.desc')}>
          <Switch checked={settings.autoCompact} onChange={(autoCompact) => set({ autoCompact })} label={t('settings.autoCompact')} />
        </Row>
        <Row label={t('tab.expandTools')} desc={t('settings.expandTools.desc')}>
          <Switch checked={expandTools} onChange={(on) => actions.setExpandTools(on)} label={t('tab.expandTools')} />
        </Row>
        <Row label={t('settings.checkpoints')} desc={t('settings.checkpoints.desc')}>
          <Switch checked={settings.checkpoints !== false} onChange={(checkpoints) => set({ checkpoints })} label={t('settings.checkpoints')} />
        </Row>
        <Row label={t('settings.showReasoning')} desc={t('settings.showReasoning.desc')}>
          <Switch checked={settings.showReasoning} onChange={(showReasoning) => set({ showReasoning })} label={t('settings.showReasoning')} />
        </Row>
        <Row label={t('settings.utilityModel')} desc={t('settings.utilityModel.desc')}>
          <select
            className="select"
            value={utilityValue}
            aria-label={t('settings.utilityModel')}
            onChange={(e) => {
              const [providerId, modelId] = e.target.value.split('\n');
              set({ utilityModel: providerId && modelId ? { providerId, modelId } : null });
            }}
          >
            <option value="">{t('settings.utilityModel.same')}</option>
            {utilityMissing ? <option value={utilityValue}>{settings.utilityModel?.modelId}</option> : null}
            {utilityChoices.map((m) => (
              <option key={`${m.provider.id}/${m.model.id}`} value={`${m.provider.id}\n${m.model.id}`}>
                {modelLabel(m.model)} · {providerName(m.provider, hints)}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t('settings.customInstructions')} desc={t('settings.customInstructions.desc')} wide>
          <CommitTextarea value={settings.customInstructions} onCommit={(customInstructions) => set({ customInstructions })} placeholder={t('settings.customInstructions.placeholder')} rows={4} />
        </Row>
      </Section>

      <Section title={t('settings.execution')} card>
        <Row label={t('settings.shell')} desc={win ? t('settings.shell.descWin') : t('settings.shell.desc')}>
          <select className="select" value={settings.shell} onChange={(e) => set({ shell: e.target.value as Settings['shell'] })} aria-label={t('settings.shell')}>
            <option value="auto">{t('settings.shell.auto')}</option>
            <option value="bash">{win ? 'Git Bash' : 'bash'}</option>
            {win || settings.shell === 'powershell' ? <option value="powershell">PowerShell</option> : null}
            {win || settings.shell === 'cmd' ? <option value="cmd">cmd.exe</option> : null}
          </select>
        </Row>
        <Row label={t('settings.proxy')} desc={t(`settings.proxy.${settings.proxy.mode}Desc`)}>
          <Segmented
            value={settings.proxy.mode}
            onChange={(mode) => set({ proxy: { ...settings.proxy, mode } })}
            options={[
              { value: 'env', label: t('settings.proxy.env') },
              { value: 'none', label: t('settings.proxy.none') },
              { value: 'custom', label: t('settings.proxy.custom') },
            ]}
          />
        </Row>
        <ProxyInUseLine mode={settings.proxy.mode} url={settings.proxy.url} />
        <Collapse open={settings.proxy.mode === 'custom'}>
          <Row label={t('settings.proxy.url')} desc={t('settings.proxy.urlDesc')} wide>
            <CommitInput value={settings.proxy.url ?? ''} placeholder="http://127.0.0.1:7890" mono type="url" inputMode="url" onCommit={(url) => set({ proxy: { mode: 'custom', url: url.trim() } })} ariaLabel={t('settings.proxy.url')} />
          </Row>
        </Collapse>
      </Section>

      <Section title={t('settings.worktrees')} card>
        <Row label={t('settings.worktrees.root')} desc={t('settings.worktrees.rootDesc')} wide>
          <CommitInput value={worktrees.root} placeholder={t('settings.worktrees.rootPlaceholder')} mono onCommit={(root) => set({ worktrees: { ...worktrees, root: root.trim() } })} ariaLabel={t('settings.worktrees.root')} />
        </Row>
        <Row label={t('settings.worktrees.autoDelete')} desc={t('settings.worktrees.autoDeleteDesc')}>
          <Switch checked={worktrees.autoDelete} onChange={(autoDelete) => set({ worktrees: { ...worktrees, autoDelete } })} label={t('settings.worktrees.autoDelete')} />
        </Row>
        <Collapse open={worktrees.autoDelete}>
          <Row label={t('settings.worktrees.keep')} desc={t('settings.worktrees.keepDesc')}>
            <Stepper value={worktrees.keep} min={1} max={100} onChange={(keep) => set({ worktrees: { ...worktrees, keep } })} label={t('settings.worktrees.keep')} />
          </Row>
        </Collapse>
      </Section>

      <Section title={t('settings.voice')} hint={t('settings.voice.desc')} card>
        <Row label={t('settings.voice.provider')} desc={t('settings.voice.providerDesc')}>
          <select
            className="select"
            value={voice.providerId ?? ''}
            aria-label={t('settings.voice.provider')}
            onChange={(e) => set({ voice: { ...voice, providerId: e.target.value || null } })}
          >
            <option value="">{t('settings.voice.auto')}</option>
            {voiceMissing ? <option value={voice.providerId ?? ''}>{t('settings.voice.missing')}</option> : null}
            {voiceProviders.map((p) => (
              <option key={p.id} value={p.id}>
                {providerName(p, hints)}
              </option>
            ))}
          </select>
        </Row>
        <Row label={t('settings.voice.model')} desc={t('settings.voice.modelDesc')}>
          <CommitInput value={voice.model} placeholder="gpt-transcribe" mono className="st-model-input" ariaLabel={t('settings.voice.model')} onCommit={(model) => set({ voice: { ...voice, model: model.trim() } })} />
        </Row>
      </Section>

      {desktop ? (
        <Section title={t('settings.desktop')} card>
          <Row label={t('settings.desktop.controls')} desc={t('settings.desktop.controls.desc')}>
            <Segmented
              value={settings.desktop.controls}
              onChange={(controls) => {
                set({ desktop: { ...settings.desktop, controls } });
                desktop.setControls(controls);
              }}
              options={[
                { value: 'mac', label: t('settings.desktop.controls.mac') },
                { value: 'native', label: t('settings.desktop.controls.native') },
              ]}
            />
          </Row>
          <Row label={t('settings.desktop.tray')} desc={t('settings.desktop.tray.desc')}>
            <Switch checked={settings.desktop.closeToTray} onChange={(closeToTray) => set({ desktop: { ...settings.desktop, closeToTray } })} label={t('settings.desktop.tray')} />
          </Row>
          {desktop.restartServer ? <RestartServerRow /> : null}
        </Section>
      ) : null}
    </Pane>
  );
}

/**
 * Restart the server the desktop app started (rebuilt first when its sources or the web UI's
 * changed). A server started elsewhere (a terminal) is not the app's to restart: the button is
 * off then, and the row says why.
 */
function RestartServerRow() {
  const t = useT();
  const desktop = window.scDesktop!;
  const running = useStore((s) => Object.values(s.threads).filter((th) => th.status === 'running' || th.status === 'waiting').length);
  const [owned, setOwned] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    void desktop.serverInfo?.().then((info) => alive && setOwned(!!info?.owned && !info.override), () => alive && setOwned(false));
    return () => {
      alive = false;
    };
  }, [desktop]);
  const restart = async () => {
    const r = await desktop.restartServer!();
    if (!r.ok && r.reason !== 'busy') toast(t('settings.desktop.restart.external'), 'warn');
  };
  const ask = () =>
    confirmOnTop({
      title: t('settings.desktop.restart.confirmTitle'),
      message: running ? t('settings.desktop.restart.confirmRunning', { n: running }) : t('settings.desktop.restart.confirm'),
      confirmLabel: t('settings.desktop.restart'),
      danger: running > 0,
      onConfirm: () => void restart(),
    });
  return (
    <Row label={t('settings.desktop.server')} desc={owned === false ? t('settings.desktop.restart.external') : t('settings.desktop.server.desc')}>
      <Button size="sm" onClick={ask} disabled={!owned}>
        {t('settings.desktop.restart')}
      </Button>
    </Row>
  );
}
