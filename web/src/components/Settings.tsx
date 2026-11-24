import '../i18n/settings.ts';
import '../i18n/mcp.ts';
import '../styles/settings.css';
import { ArrowLeft, BadgeCheck, Boxes, Gauge, Info, Plug, SlidersHorizontal, Smartphone, X } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { t as tr, useT } from '../i18n/index.ts';
import type { SettingsTab } from '../store.ts';
import { useStore } from '../store.ts';
import { IconButton, Modal } from '../ui.tsx';
import { cx } from '../util.ts';
import { AboutTab } from './settings/About.tsx';
import { GeneralTab } from './settings/General.tsx';
import { McpTab } from './settings/Mcp.tsx';
import { ProvidersTab } from './settings/Providers.tsx';
import { RemoteTab } from './settings/Remote.tsx';
import { RuntimesTab } from './settings/Runtimes.tsx';
import { UsageTab } from './settings/Usage.tsx';
import { beneath, closeAll, confirmOnTop, dropHeldEdits, editsHeld, patchBeneath, replaceModal } from './settings/stack.ts';

export { HelpModal } from './settings/Help.tsx';
export { ImportModal } from './settings/Import.tsx';
export { ProviderModal } from './settings/ProviderEditor.tsx';

const TABS: { id: SettingsTab; icon: LucideIcon }[] = [
  { id: 'general', icon: SlidersHorizontal },
  { id: 'providers', icon: Boxes },
  { id: 'runtimes', icon: BadgeCheck },
  { id: 'mcp', icon: Plug },
  { id: 'remote', icon: Smartphone },
  { id: 'usage', icon: Gauge },
  { id: 'about', icon: Info },
];
const indexOf = (tab: SettingsTab) => Math.max(0, TABS.findIndex((x) => x.id === tab));

/** Ask before a page's unsaved changes are dropped; `then` runs (inside the confirmation) once the user agreed. */
function askDiscard(then: () => void): void {
  confirmOnTop({
    title: tr('settings.discard.title'),
    message: tr('settings.discard.text'),
    confirmLabel: tr('settings.discard.confirm'),
    danger: true,
    onConfirm: () => {
      dropHeldEdits();
      then();
    },
  });
}

/** Close Settings, asking first when a page holds unsaved changes. Module-level: the Escape layer keeps its place. */
function closeSettings(): void {
  if (editsHeld()) askDiscard(closeAll);
  else closeAll();
}

export function SettingsModal() {
  const modal = useStore((s) => s.modal);
  const top = modal?.type === 'settings' ? modal : undefined;
  // Still mounted (and visible, set back) while a provider editor or a confirmation sits on top.
  const st = top ?? beneath('settings');
  if (!st) return null;
  return <SettingsDialog tab={st.tab ?? 'general'} under={!top} />;
}

function SettingsDialog({ tab, under }: { tab: SettingsTab; under: boolean }) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const version = useStore((s) => s.version);
  // Which way the content slides depends on where the new tab sits in the list.
  const [shown, setShown] = useState({ tab, dir: 1 });
  if (shown.tab !== tab) setShown({ tab, dir: indexOf(tab) >= indexOf(shown.tab) ? 1 : -1 });
  const go = (id: SettingsTab) => {
    if (id === tab) return;
    if (!editsHeld()) return replaceModal({ type: 'settings', tab: id });
    // Settings sits under the confirmation now: it comes back on the new tab when that closes.
    askDiscard(() => patchBeneath('settings', { tab: id }));
  };

  let pane;
  switch (tab) {
    case 'providers':
      pane = <ProvidersTab />;
      break;
    case 'runtimes':
      pane = <RuntimesTab />;
      break;
    case 'mcp':
      pane = <McpTab />;
      break;
    case 'remote':
      pane = <RemoteTab />;
      break;
    case 'usage':
      pane = <UsageTab />;
      break;
    case 'about':
      pane = <AboutTab />;
      break;
    default:
      pane = <GeneralTab />;
  }

  return (
    <Modal onClose={closeSettings} bare width={880} className={cx('st-modal', under && 'st-under')} dismissable={!under}>
      <div className="st-layout">
        {isMobile ? (
          <div className="st-topbar">
            <IconButton icon={ArrowLeft} label={t('common.close')} onClick={closeSettings} size="lg" />
            <div className="st-topbar-title">{t('settings.title')}</div>
          </div>
        ) : null}
        <Nav tab={tab} onSelect={go} mobile={isMobile} version={version} />
        <div className="st-main">
          {isMobile ? null : <IconButton icon={X} label={t('common.close')} onClick={closeSettings} className="st-close" />}
          <div key={tab} className="st-pane-wrap" style={{ '--dir': shown.dir } as CSSProperties}>
            {pane}
          </div>
        </div>
      </div>
    </Modal>
  );
}

function Nav({ tab, onSelect, mobile, version }: { tab: SettingsTab; onSelect: (t: SettingsTab) => void; mobile: boolean; version: string }) {
  const t = useT();
  const locale = useStore((s) => s.locale);
  const pending = useStore((s) => s.engines.some((e) => e.login?.state === 'pending'));
  const listRef = useRef<HTMLDivElement>(null);
  const [ind, setInd] = useState<CSSProperties | null>(null);
  const [ready, setReady] = useState(false);

  // The selection pill is one element that glides to the active item.
  useLayoutEffect(() => {
    const list = listRef.current;
    const el = list?.querySelector<HTMLElement>(`[data-tab="${tab}"]`);
    if (!list || !el) return;
    const measure = () => setInd(mobile ? { width: el.offsetWidth, height: el.offsetHeight, transform: `translate(${el.offsetLeft}px, ${el.offsetTop}px)` } : { height: el.offsetHeight, width: el.offsetWidth, transform: `translate(${el.offsetLeft}px, ${el.offsetTop}px)` });
    measure();
    if (mobile) {
      const left = el.offsetLeft - (list.clientWidth - el.offsetWidth) / 2;
      list.scrollTo({ left, behavior: ready ? 'smooth' : 'auto' });
    }
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    return () => ro.disconnect();
  }, [tab, mobile, locale, ready]);

  // Transitions switch on only after the pill has been placed once, so it does not fly in from the corner.
  useLayoutEffect(() => {
    if (!ind || ready) return;
    const id = window.setTimeout(() => setReady(true), 60);
    return () => window.clearTimeout(id);
  }, [ind, ready]);

  return (
    <nav className={cx('st-nav', mobile && 'mobile')} aria-label={t('settings.title')}>
      {mobile ? null : <div className="st-nav-title">{t('settings.title')}</div>}
      <div ref={listRef} className="st-nav-list" role="tablist" aria-orientation={mobile ? 'horizontal' : 'vertical'}>
        {ind ? <span className={cx('st-nav-ind', ready && 'ready')} style={ind} aria-hidden /> : null}
        {TABS.map(({ id, icon: I }) => (
          <button
            key={id}
            type="button"
            role="tab"
            data-tab={id}
            aria-selected={tab === id}
            className={cx('st-nav-item', tab === id && 'on')}
            onClick={() => onSelect(id)}
            onKeyDown={(e) => {
              const step = e.key === (mobile ? 'ArrowRight' : 'ArrowDown') ? 1 : e.key === (mobile ? 'ArrowLeft' : 'ArrowUp') ? -1 : 0;
              if (!step) return;
              e.preventDefault();
              const next = TABS[(indexOf(id) + step + TABS.length) % TABS.length].id;
              onSelect(next);
              listRef.current?.querySelector<HTMLElement>(`[data-tab="${next}"]`)?.focus();
            }}
          >
            <I size={15} strokeWidth={1.75} />
            <span className="ellipsis">{t(`settings.tab.${id}`)}</span>
            {id === 'runtimes' && pending ? <span className="st-nav-dot" aria-hidden /> : null}
          </button>
        ))}
      </div>
      {mobile || !version ? null : <div className="st-nav-foot tnum">Super Codex {version}</div>}
    </nav>
  );
}
