import '../i18n/panel.ts';
import '../styles/panel.css';
import { FileDiff, Files, Folder, PanelRight, Plus, Search, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useT } from '../i18n/index.ts';
import { actions, useActiveWorkspace, useStore } from '../store.ts';
import type { PanelTab } from '../store.ts';
import { Dropdown, EmptyState, IconButton } from '../ui.tsx';
import type { MenuEntry } from '../ui.tsx';
import { clamp, cx, load, save } from '../util.ts';
import { ChangesTab } from './panel/ChangesTab.tsx';
import { FilesTab } from './panel/FilesTab.tsx';
import { QuickOpen } from './panel/QuickOpen.tsx';

// ───────────────────────────── width (desktop) ─────────────────────────────

const W_KEY = 'sc.panel.w';
const W_MIN = 240;
const W_DEFAULT = 320;
const maxWidth = () => Math.max(W_MIN, Math.min(1100, window.innerWidth - 440));

function applyWidth(w: number | null): void {
  if (w === null) document.documentElement.style.removeProperty('--panel-w');
  else document.documentElement.style.setProperty('--panel-w', `${Math.round(w)}px`);
}

// Restore the saved width as soon as the module loads, before the first layout.
{
  const saved = load<number | null>(W_KEY, null);
  if (typeof saved === 'number' && saved > 0) applyWidth(clamp(saved, W_MIN, maxWidth()));
}

function ResizeHandle() {
  const t = useT();
  const [drag, setDrag] = useState(false);
  const current = () => {
    const v = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-w'));
    return Number.isFinite(v) ? v : W_DEFAULT;
  };
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const el = e.currentTarget;
    const startX = e.clientX;
    const startW = current();
    let w = startW;
    let frame = 0;
    el.setPointerCapture(e.pointerId);
    setDrag(true);
    document.documentElement.classList.add('rp-resizing');
    const move = (ev: PointerEvent) => {
      w = clamp(startW + (startX - ev.clientX), W_MIN, maxWidth());
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          applyWidth(w);
        });
    };
    const up = () => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
      el.removeEventListener('pointercancel', up);
      cancelAnimationFrame(frame);
      applyWidth(w);
      setDrag(false);
      document.documentElement.classList.remove('rp-resizing');
      save(W_KEY, Math.round(w));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
    el.addEventListener('pointercancel', up);
  };
  const nudge = (d: number) => {
    const w = clamp(current() + d, W_MIN, maxWidth());
    applyWidth(w);
    save(W_KEY, Math.round(w));
  };
  return (
    <div
      className={cx('rp-resize', drag && 'drag')}
      role="separator"
      aria-orientation="vertical"
      aria-label={t('panel.resize')}
      title={t('panel.resize')}
      tabIndex={0}
      onPointerDown={onPointerDown}
      onDoubleClick={() => {
        applyWidth(null);
        try {
          localStorage.removeItem(W_KEY);
        } catch {
          /* ignore */
        }
      }}
      onKeyDown={(e) => {
        if (e.key === 'ArrowLeft') nudge(16);
        else if (e.key === 'ArrowRight') nudge(-16);
        else return;
        e.preventDefault();
      }}
    />
  );
}

// ───────────────────────────── tabs ─────────────────────────────

const TAB_ICON: Record<PanelTab, typeof Files> = { files: Files, changes: FileDiff };
const TAB_LABEL: Record<PanelTab, string> = { files: 'panel.files', changes: 'panel.changes' };

function Tabs({ tabs, tab, count }: { tabs: PanelTab[]; tab: PanelTab; count: number }) {
  const t = useT();
  const refs = useRef<Partial<Record<PanelTab, HTMLDivElement | null>>>({});
  const [ind, setInd] = useState<{ x: number; w: number } | null>(null);
  const [ready, setReady] = useState(false);

  useLayoutEffect(() => {
    const el = refs.current[tab];
    if (!el) {
      setInd(null);
      return;
    }
    const measure = () => setInd({ x: el.offsetLeft, w: el.offsetWidth });
    measure();
    const ro = new ResizeObserver(measure);
    for (const x of tabs) {
      const node = refs.current[x];
      if (node) ro.observe(node);
    }
    return () => ro.disconnect();
  }, [tab, tabs]);
  // Only animate the indicator after it has been placed once.
  useEffect(() => {
    if (!ind || ready) return;
    const id = requestAnimationFrame(() => setReady(true));
    return () => cancelAnimationFrame(id);
  }, [ind, ready]);

  return (
    <div className="rp-tabs" role="tablist">
      {ind ? <span className={cx('rp-tab-ind', ready && 'ready')} style={{ transform: `translateX(${ind.x}px)`, width: ind.w }} aria-hidden /> : null}
      {tabs.map((x) => {
        const Icon = TAB_ICON[x];
        const name = t(TAB_LABEL[x]);
        return (
          <div
            key={x}
            ref={(el) => {
              refs.current[x] = el;
            }}
            role="tab"
            tabIndex={0}
            aria-selected={tab === x}
            className={cx('rp-tab', tab === x && 'on')}
            onClick={() => actions.setPanelTab(x)}
            onKeyDown={(e) => {
              if (e.target !== e.currentTarget) return;
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                actions.setPanelTab(x);
              } else if (e.key === 'Delete' || e.key === 'Backspace') {
                e.preventDefault();
                actions.closePanelTab(x);
              }
            }}
            onAuxClick={(e) => e.button === 1 && actions.closePanelTab(x)}
          >
            {/* The tab's icon turns into its close button under the pointer, so the tabs keep their width. */}
            <span className="rp-tab-lead">
              <Icon size={14} strokeWidth={1.8} />
              <button
                type="button"
                className="rp-tab-close"
                aria-label={t('panel.closeTab', { name })}
                title={t('panel.closeTab', { name })}
                onClick={(e) => {
                  e.stopPropagation();
                  actions.closePanelTab(x);
                }}
              >
                <X size={11} strokeWidth={2.2} />
              </button>
            </span>
            <span>{name}</span>
            {x === 'changes' && count > 0 ? <span className="rp-tab-count tnum">{count > 999 ? '999+' : count}</span> : null}
          </div>
        );
      })}
    </div>
  );
}

/** "+": bring back a closed tab, or go to a file. */
function AddTabButton({ workspaceId, tabs }: { workspaceId: string; tabs: PanelTab[] }) {
  const t = useT();
  const [quick, setQuick] = useState(false);
  const close = useCallback(() => setQuick(false), []);
  const items: MenuEntry[] = [
    ...(['files', 'changes'] as PanelTab[]).map((x) => ({ label: t(TAB_LABEL[x]), icon: TAB_ICON[x], checked: tabs.includes(x), onClick: () => actions.setPanelTab(x) })),
    { type: 'sep' },
    { label: t('panel.quickOpen'), icon: Search, onClick: () => setQuick(true) },
  ];
  return (
    <Dropdown items={items} placement="bottom-start" width={200}>
      {({ ref, toggle, open }) => (
        <>
          <IconButton icon={Plus} label={t('panel.addTab')} btnRef={ref} active={open || quick} onClick={toggle} />
          <QuickOpen open={quick} onClose={close} anchor={ref} workspaceId={workspaceId} />
        </>
      )}
    </Dropdown>
  );
}

// ───────────────────────────── panel ─────────────────────────────

export function RightPanel() {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const tab = useStore((s) => s.panelTab);
  const tabs = useStore((s) => s.panelTabs);
  const ws = useActiveWorkspace();
  const count = useStore((s) => (ws ? (s.git[ws.id]?.files.length ?? 0) : 0));
  const [closing, setClosing] = useState(false);

  // Keep the stored width inside the window when the window shrinks.
  useEffect(() => {
    if (isMobile) return;
    const fit = () => {
      const saved = load<number | null>(W_KEY, null);
      if (typeof saved === 'number') applyWidth(clamp(saved, W_MIN, maxWidth()));
    };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [isMobile]);

  const close = () => {
    if (isMobile) setClosing(true);
    else actions.togglePanel(false);
  };
  const finishClose = useCallback(() => {
    setClosing(false);
    actions.togglePanel(false);
  }, []);
  // The sheet slides out first; the timer covers pages that never deliver `animationend`.
  useEffect(() => {
    if (!closing) return;
    const id = window.setTimeout(finishClose, 320);
    return () => window.clearTimeout(id);
  }, [closing, finishClose]);

  return (
    <aside
      className={cx('rp', isMobile && 'rp-mobile', closing && 'closing')}
      aria-label={t(tab === 'files' ? 'panel.files' : 'panel.changes')}
      onAnimationEnd={(e) => {
        if (closing && e.target === e.currentTarget) finishClose();
      }}
    >
      {!isMobile ? <ResizeHandle /> : null}
      <div className={cx('rp-head', !isMobile && 'drag')}>
        {isMobile ? <IconButton icon={X} size="lg" label={t('panel.close')} onClick={close} /> : null}
        <Tabs tabs={tabs} tab={tab} count={count} />
        {ws ? <AddTabButton workspaceId={ws.id} tabs={tabs} /> : isMobile ? <span className="rp-head-spacer" /> : null}
        {!isMobile ? (
          <>
            <span className="grow" />
            <IconButton icon={PanelRight} label={t('nav.togglePanel')} onClick={close} />
          </>
        ) : null}
      </div>
      <div className="rp-body">
        {ws ? (
          <>
            <div className={cx('rp-pane', tab === 'files' && 'on')} hidden={tab !== 'files'}>
              <FilesTab key={ws.id} ws={ws} />
            </div>
            <div className={cx('rp-pane', tab === 'changes' && 'on')} hidden={tab !== 'changes'}>
              <ChangesTab key={ws.id} ws={ws} />
            </div>
          </>
        ) : (
          <EmptyState icon={Folder} title={t('panel.noWorkspaceTitle')} text={t('panel.noWorkspace')} />
        )}
      </div>
    </aside>
  );
}
