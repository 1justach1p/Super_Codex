import { BadgeCheck, ChevronRight, Download, FolderPlus, KeyRound, Plus, WifiOff } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import { api } from '../api.ts';
import { useT } from '../i18n/index.ts';
import { actions, activeThreadOf, activeWorkspaceId, useActiveSession, useActiveThread, useActiveWorkspace, useItems, useModels, useStore } from '../store.ts';
import { Button, ConfirmModal, EmptyState, PromptModal, Toasts } from '../ui.tsx';
import { cx } from '../util.ts';
import { CommitModal } from './CommitDialog.tsx';
import { Composer } from './Composer.tsx';
import { FolderPickerModal } from './FolderPicker.tsx';
import { ImportSessionsModal } from './importer/ImportSessions.tsx';
import { PairingScreen } from './Pairing.tsx';
import { RightPanel } from './RightPanel.tsx';
import { HelpModal, ImportModal, ProviderModal, SettingsModal } from './Settings.tsx';
import { setProviderView } from './settings/provider/state.ts';
import { Sidebar } from './Sidebar.tsx';
import { StartPage } from './StartPage.tsx';
import { MobileHeader, TabStrip, TitleBar, TrafficLights } from './TitleBar.tsx';
import { Transcript } from './Transcript.tsx';
import { HistoryView, PlansView, ScheduleModal, SearchView } from './Views.tsx';
import { WorktreeGone } from './Worktree.tsx';

/**
 * Nothing to talk to yet. Said where the user is looking, with the ways in: the providers
 * already set up in CC Switch on this computer, official account access, and API keys.
 */
/** What CC Switch offers, read at most once a minute (the welcome page comes back with every empty tab). */
let ccSwitchFound: { at: number; n: Promise<number> } | undefined;

function WelcomeSetup() {
  const t = useT();
  const [found, setFound] = useState(0);
  useEffect(() => {
    let alive = true;
    if (!ccSwitchFound || Date.now() - ccSwitchFound.at > 60_000) {
      ccSwitchFound = { at: Date.now(), n: api.importPreview().then((r) => r.candidates.filter((c) => !c.exists && c.hasKey).length) };
      ccSwitchFound.n.catch(() => (ccSwitchFound = undefined));
    }
    ccSwitchFound.n.then(
      (n) => alive && setFound(n),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);
  const ways = [
    ...(found ? [{ key: 'import', icon: Download, title: t('setup.import'), desc: t('setup.importDesc', { n: found }), primary: true, open: () => actions.modal({ type: 'import' }) }] : []),
    { key: 'account', icon: BadgeCheck, title: t('setup.account'), desc: t('setup.accountDesc'), primary: !found, open: () => { setProviderView('list'); actions.modal({ type: 'settings', tab: 'providers' }); } },
    { key: 'api', icon: KeyRound, title: t('setup.api'), desc: t('setup.apiDesc'), primary: false, open: () => { setProviderView('picker'); actions.modal({ type: 'settings', tab: 'providers' }); } },
  ];
  return (
    <div className="welcome">
      <img className="welcome-logo" src="/icon.svg" alt="" width={44} height={44} />
      <h1>{t('setup.title')}</h1>
      <p className="welcome-path">{t('setup.text')}</p>
      <div className="setup-ways">
        {ways.map((w, i) => (
          <button key={w.key} type="button" className={cx('setup-way', w.primary && 'primary')} style={{ '--i': i } as CSSProperties} onClick={w.open}>
            <span className="setup-way-icon">
              <w.icon size={17} strokeWidth={1.7} />
            </span>
            <span className="grow">
              <span className="setup-way-title">{w.title}</span>
              <span className="setup-way-desc">{w.desc}</span>
            </span>
            <ChevronRight size={15} className="setup-way-chev" />
          </button>
        ))}
      </div>
    </div>
  );
}

function Welcome({ threadId, path }: { threadId: string; path: string }) {
  const t = useT();
  const models = useModels();
  const booted = useStore((s) => !!s.settings);
  const suggestions = [t('chat.suggest1'), t('chat.suggest2'), t('chat.suggest3'), t('chat.suggest4')];
  if (booted && models.length === 0) return <WelcomeSetup />;
  return (
    <div className="welcome">
      <img className="welcome-logo" src="/icon.svg" alt="" width={44} height={44} />
      <h1>{t('chat.emptyTitle')}</h1>
      <p className="welcome-path">{t('chat.emptyText', { path })}</p>
      <div className="welcome-chips">
        {suggestions.map((s, i) => (
          <button key={s} type="button" className="welcome-chip" style={{ animationDelay: `${60 + i * 45}ms` }} onClick={() => actions.setDraft(threadId, s)}>
            {s}
          </button>
        ))}
      </div>
    </div>
  );
}

function ChatView() {
  const t = useT();
  const session = useActiveSession();
  const workspace = useActiveWorkspace();
  const thread = useActiveThread();
  const items = useItems(thread?.id);
  const isMobile = useStore((s) => s.isMobile);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const git = useStore((s) => (workspace ? s.git[workspace.id] : undefined));
  const hasWorkspaces = useStore((s) => s.workspaces.some((w) => !w.worktree));
  const noModel = useModels().length === 0;
  const booted = useStore((s) => !!s.settings);
  const draftWs = useStore((s) => s.startDraft?.workspaceId);

  useEffect(() => {
    document.title = session?.title ? `${session.title} — Super Codex` : 'Super Codex';
  }, [session?.title]);

  // No open tab (all closed, here or on another device): the workspace's start page, as in Codex.
  const startWs = !thread ? workspace : undefined;
  useEffect(() => {
    if (startWs && (draftWs !== startWs.id || useStore.getState().activeSessionId)) actions.showStart(startWs.id, session?.kind ?? useStore.getState().startKind);
  }, [startWs, draftWs, session?.kind]);

  if (booted && !noModel && startWs && draftWs === startWs.id && !session) return <StartPage workspace={startWs} />;

  if (!session || !workspace || !thread) {
    return (
      <div className="chat">
        {isMobile ? (
          <header className="mobile-head">
            <Button variant="ghost" onClick={() => actions.toggleSidebar(true)}>
              Super Codex
            </Button>
          </header>
        ) : (
          <header className="titlebar drag">{!sidebarOpen ? <TrafficLights /> : null}</header>
        )}
        {booted && noModel ? (
          // Nothing set up at all: the model comes first (there is nothing to talk to without
          // one), the project folder right under it.
          <div className="first-run">
            <WelcomeSetup />
            <div className="first-run-next">
              <span>{hasWorkspaces ? t('nav.noSessions') : t('chat.emptyNoWorkspace')}</span>
              <Button icon={Plus} onClick={() => void actions.pickWorkspace()}>
                {t('nav.newWorkspace')}
              </Button>
            </div>
          </div>
        ) : (
          <EmptyState icon={FolderPlus} title="Super Codex" text={hasWorkspaces ? t('nav.noSessions') : t('chat.emptyNoWorkspace')}>
            <Button variant="primary" icon={Plus} onClick={() => void actions.pickWorkspace()}>
              {t('nav.newWorkspace')}
            </Button>
          </EmptyState>
        )}
      </div>
    );
  }
  const chatOnly = session.kind === 'chat';
  return (
    <div className="chat">
      {isMobile ? <MobileHeader session={session} workspace={workspace} active={thread} /> : <TitleBar session={session} workspace={workspace} git={git} />}
      {!isMobile ? <TabStrip session={session} active={thread} /> : null}
      <Transcript thread={thread} items={items} empty={<Welcome threadId={thread.id} path={workspace.path} />} />
      <Composer thread={thread} workspace={workspace} items={items} git={git} chatOnly={chatOnly} header={workspace.worktree?.removedAt ? <WorktreeGone workspace={workspace} /> : undefined} />
    </div>
  );
}

function useGlobalShortcuts(): void {
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod || e.altKey) return;
      const s = useStore.getState();
      if (s.modal) return;
      const key = e.key.toLowerCase();
      if (key === 'b') {
        e.preventDefault();
        actions.toggleSidebar();
      } else if (key === 'j') {
        e.preventDefault();
        actions.togglePanel();
      } else if (key === ',') {
        e.preventDefault();
        actions.modal({ type: 'settings' });
      } else if (key === 'k') {
        e.preventDefault();
        actions.setView('search');
      } else if (key === 'n' && e.shiftKey) {
        e.preventDefault();
        const ws = activeWorkspaceId(s);
        if (ws) void actions.newSession(ws);
      } else if (key === 't' && e.shiftKey) {
        e.preventDefault();
        void actions.newThread();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
}

/** Tell the user when a turn finishes while they are looking elsewhere. */
function useTurnNotifications(): void {
  // Browsers only show notifications once allowed, and only ask on a user gesture: ask on the
  // first click or key press while the setting is on and nothing has been decided yet.
  useEffect(() => {
    if (!('Notification' in window)) return;
    const ask = () => {
      if (Notification.permission !== 'default') return stop();
      if (!useStore.getState().settings?.notifications) return;
      stop();
      void Notification.requestPermission().catch(() => {});
    };
    const stop = () => {
      window.removeEventListener('pointerdown', ask, true);
      window.removeEventListener('keydown', ask, true);
    };
    window.addEventListener('pointerdown', ask, true);
    window.addEventListener('keydown', ask, true);
    return stop;
  }, []);
  useEffect(
    () =>
      useStore.subscribe((s, prev) => {
        // "Elsewhere": another tab, or another app in front of this window.
        const away = document.hidden || !document.hasFocus();
        if (!s.settings?.notifications || !away || !('Notification' in window) || Notification.permission !== 'granted') return;
        for (const th of Object.values(s.threads)) {
          const before = prev.threads[th.id];
          if (before && (before.status === 'running' || before.status === 'waiting') && before.status !== th.status && th.status !== 'running') {
            const title = s.sessions[th.sessionId]?.title || 'Super Codex';
            try {
              new Notification(title, { body: th.status === 'waiting' ? '⏳' : th.status === 'error' ? `✕ ${th.lastError ?? ''}` : '✓', tag: th.id });
            } catch {
              /* notifications are best-effort */
            }
          }
        }
      }),
    [],
  );
}

export function App() {
  const t = useT();
  const phase = useStore((s) => s.phase);
  const view = useStore((s) => s.view);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const panelOpen = useStore((s) => s.panelOpen);
  const isMobile = useStore((s) => s.isMobile);
  const connected = useStore((s) => s.connected);
  const controls = useStore((s) => s.settings?.desktop?.controls ?? 'mac');
  // The panel goes with a coding conversation, or a coding start page.
  const hasSession = useStore((s) => {
    const se = s.activeSessionId ? s.sessions[s.activeSessionId] : undefined;
    return se ? se.kind !== 'chat' && !!activeThreadOf(s) : !!s.startWorkspaceId && s.startKind !== 'chat';
  });
  useGlobalShortcuts();
  useTurnNotifications();

  useEffect(() => {
    void actions.init();
  }, []);

  useEffect(() => {
    const d = window.scDesktop;
    document.body.classList.toggle('desktop', !!d);
    document.body.classList.toggle('controls-mac', !!d && controls === 'mac');
    document.body.classList.toggle('controls-native', !!d && controls === 'native');
    if (d) document.body.dataset.platform = d.platform;
  }, [controls]);

  if (phase === 'loading') {
    return (
      <div className="splash drag">
        <img src="/icon.svg" alt="" width={56} height={56} />
        <span className="spinner" />
      </div>
    );
  }
  if (phase === 'pairing') return <PairingScreen />;

  const showPanel = panelOpen && hasSession && view === 'chat';
  return (
    <div className={cx('app', sidebarOpen && 'sidebar-open', showPanel && 'panel-open', isMobile && 'mobile')}>
      {isMobile ? <div className={cx('drawer-backdrop', sidebarOpen && 'show')} onClick={() => actions.toggleSidebar(false)} /> : null}
      <div className="sidebar-slot">
        <Sidebar />
      </div>
      <main className="main">
        <div className="view" key={view}>
          {view === 'chat' ? <ChatView /> : view === 'history' ? <HistoryView /> : view === 'search' ? <SearchView /> : <PlansView />}
        </div>
        {!connected ? (
          <div className="offline" role="status">
            <WifiOff size={13} strokeWidth={1.9} />
            {t('conn.offline')}
          </div>
        ) : null}
      </main>
      {showPanel ? (
        <div className="panel-slot">
          <RightPanel />
        </div>
      ) : null}

      <SettingsModal />
      <ProviderModal />
      <ImportModal />
      <HelpModal />
      <CommitModal />
      <FolderPickerModal />
      <ScheduleModal />
      <ImportSessionsModal />
      <ConfirmModal />
      <PromptModal />
      <Toasts />
    </div>
  );
}
