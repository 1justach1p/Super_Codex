// Private dev harness for the right panel and its dialogs (not part of the app bundle).
import '../styles/base.css';
import '../styles/chat.css';
import '../i18n/core.ts';
import { useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { CommitModal } from '../components/CommitDialog.tsx';
import { FolderPickerModal } from '../components/FolderPicker.tsx';
import { RightPanel } from '../components/RightPanel.tsx';
import { LOCALES } from '../i18n/index.ts';
import { actions, useActiveWorkspace, useStore } from '../store.ts';
import { ConfirmModal, PromptModal, Toasts } from '../ui.tsx';

function Dev() {
  const phase = useStore((s) => s.phase);
  const panelOpen = useStore((s) => s.panelOpen);
  const isMobile = useStore((s) => s.isMobile);
  const locale = useStore((s) => s.locale);
  const sessions = useStore((s) => s.sessions);
  const ws = useActiveWorkspace();
  useEffect(() => {
    void actions.init();
  }, []);
  return (
    <div style={{ display: 'flex', height: '100dvh', width: '100vw', overflow: 'hidden' }}>
      <main style={{ flex: 1, minWidth: 0, padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="dim">
          phase: {phase} · ws: {ws?.name ?? '—'} · mobile: {String(isMobile)}
        </div>
        <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
          <button className="btn" id="dev-toggle" onClick={() => actions.togglePanel()}>
            panel
          </button>
          <button className="btn" id="dev-commit" disabled={!ws} onClick={() => ws && actions.modal({ type: 'commit', workspaceId: ws.id })}>
            commit
          </button>
          <button className="btn" id="dev-folder" onClick={() => actions.modal({ type: 'folder' })}>
            folder
          </button>
          {LOCALES.map((l) => (
            <button key={l.id} className={`btn ${locale === l.id ? 'primary' : ''}`} onClick={() => actions.setLocale(l.id)}>
              {l.label}
            </button>
          ))}
        </div>
        <div className="row gap-8" style={{ flexWrap: 'wrap' }}>
          {Object.values(sessions).map((s) => (
            <button key={s.id} className="btn sm" onClick={() => void actions.openSession(s.id)}>
              {s.id.slice(0, 10)}
            </button>
          ))}
        </div>
      </main>
      {panelOpen ? (
        <div className="panel-slot" style={isMobile ? { display: 'contents' } : { width: 'var(--panel-w)', flex: 'none', minWidth: 0, borderLeft: '1px solid var(--border)' }}>
          <RightPanel />
        </div>
      ) : null}
      <CommitModal />
      <FolderPickerModal />
      <ConfirmModal />
      <PromptModal />
      <Toasts />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<Dev />);
