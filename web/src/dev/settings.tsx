// Private playground for the settings dialogs (not part of the app bundle).
import '../styles/base.css';
import '../i18n/core.ts';
import { createRoot } from 'react-dom/client';
import { HelpModal, ImportModal, ProviderModal, SettingsModal } from '../components/Settings.tsx';
import { PairingScreen } from '../components/Pairing.tsx';
import { LOCALES } from '../i18n/index.ts';
import type { SettingsTab } from '../store.ts';
import { actions, useStore } from '../store.ts';
import { ConfirmModal, PromptModal, Toasts } from '../ui.tsx';
import { setProviderView } from '../components/settings/provider/state.ts';

const TABS: SettingsTab[] = ['general', 'providers', 'runtimes', 'remote', 'usage', 'about'];

function Dev() {
  const phase = useStore((s) => s.phase);
  const locale = useStore((s) => s.locale);
  if (phase === 'pairing')
    return (
      <>
        <PairingScreen />
        <Toasts />
      </>
    );
  return (
    <div style={{ padding: 20, display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        {TABS.map((tab) => (
          <button key={tab} className="btn sm" onClick={() => actions.modal({ type: 'settings', tab })}>
            settings:{tab}
          </button>
        ))}
      </div>
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
        <button className="btn sm" onClick={() => actions.modal({ type: 'provider' })}>
          provider:new
        </button>
        <button className="btn sm" onClick={() => actions.modal({ type: 'provider', presetId: 'deepseek' })}>
          provider:deepseek
        </button>
        <button className="btn sm" onClick={() => actions.modal({ type: 'import' })}>
          import
        </button>
        <button className="btn sm" onClick={() => (setProviderView('picker'), actions.modal({ type: 'settings', tab: 'providers' }))}>
          providers:picker
        </button>
        <button className="btn sm" onClick={() => (setProviderView('link'), actions.modal({ type: 'settings', tab: 'providers' }))}>
          providers:link
        </button>
        <button className="btn sm" onClick={() => actions.modal({ type: 'provider', presetId: 'ccs-claude-cloudflare-ai-gateway' })}>
          provider:template
        </button>
        <button className="btn sm" onClick={() => actions.modal({ type: 'help' })}>
          help
        </button>
        <button className="btn sm" onClick={() => useStore.setState({ phase: 'pairing' })}>
          pairing
        </button>
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        {(['dark', 'light'] as const).map((th) => (
          <button key={th} className="btn sm" onClick={() => void actions.updateSettings({ theme: th })}>
            theme:{th}
          </button>
        ))}
        {LOCALES.map((l) => (
          <button key={l.id} className={l.id === locale ? 'btn sm primary' : 'btn sm'} onClick={() => actions.setLocale(l.id)}>
            {l.label}
          </button>
        ))}
      </div>
      <SettingsModal />
      <ProviderModal />
      <ImportModal />
      <HelpModal />
      <ConfirmModal />
      <PromptModal />
      <Toasts />
    </div>
  );
}

(window as unknown as Record<string, unknown>).__sc = { actions, useStore };
void actions.init();
createRoot(document.getElementById('root')!).render(<Dev />);
