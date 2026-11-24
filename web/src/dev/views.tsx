// Private dev entry for the History / Search / Scheduled-tasks views (web/dev-views.html).
// `?view=history|search|plans&lang=zh-CN|fr|en` picks the starting view and language.
import '../styles/base.css';
import '../i18n/core.ts';
import { createRoot } from 'react-dom/client';
import { HistoryView, PlansView, ScheduleModal, SearchView } from '../components/Views.tsx';
import { LOCALES } from '../i18n/index.ts';
import type { Locale } from '../i18n/index.ts';
import { actions, useStore } from '../store.ts';
import type { View } from '../store.ts';
import { ConfirmModal, PromptModal, Toasts } from '../ui.tsx';

const params = new URLSearchParams(location.search);
const lang = params.get('lang') as Locale | null;
if (lang && LOCALES.some((l) => l.id === lang)) actions.setLocale(lang);
const start = params.get('view') as View | null;
if (start) actions.setView(start);
void actions.init();

function DevShell() {
  const view = useStore((s) => s.view);
  const sidebarOpen = useStore((s) => s.sidebarOpen);
  const isMobile = useStore((s) => s.isMobile);
  const locale = useStore((s) => s.locale);
  const active = useStore((s) => (s.activeSessionId ? s.sessions[s.activeSessionId] : undefined));
  const views: View[] = ['history', 'search', 'plans'];
  return (
    <div className="dev-app">
      {sidebarOpen ? (
        <>
          {isMobile ? <div className="dev-backdrop" onClick={() => actions.toggleSidebar(false)} /> : null}
          <aside className="dev-side">
            {views.map((v) => (
              <button key={v} className={view === v ? 'on' : ''} onClick={() => actions.setView(v)}>
                {v}
              </button>
            ))}
            <hr />
            {LOCALES.map((l) => (
              <button key={l.id} className={locale === l.id ? 'on' : ''} onClick={() => actions.setLocale(l.id)}>
                {l.label}
              </button>
            ))}
            <hr />
            <button onClick={() => actions.toggleSidebar(false)}>collapse sidebar</button>
          </aside>
        </>
      ) : null}
      <main className="dev-main">
        {view === 'history' ? (
          <HistoryView />
        ) : view === 'search' ? (
          <SearchView />
        ) : view === 'plans' ? (
          <PlansView />
        ) : (
          <div className="dev-chat">
            chat placeholder: {active?.title ?? '—'} / thread {active?.activeThreadId ?? '—'}
            <br />
            <button className="btn" style={{ marginTop: 12 }} onClick={() => actions.setView('history')}>
              back
            </button>
          </div>
        )}
      </main>
      <ScheduleModal />
      <ConfirmModal />
      <PromptModal />
      <Toasts />
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<DevShell />);
