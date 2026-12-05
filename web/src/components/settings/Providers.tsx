// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Settings → Providers: the provider list (cards with check status, "Test all"), step 1 of
// "Add provider" (the vendor picker) and the import from a CC Switch link.
import '../../i18n/providers.ts';
import '../../styles/providers.css';
import { BadgeCheck, Boxes, ChevronDown, ChevronRight, Download, Gauge, KeyRound, Link2, Plus, Search, X } from 'lucide-react';
import { useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import type { ProviderPreset } from '../../../../shared/types.ts';
import { useT } from '../../i18n/index.ts';
import { toast, useStore } from '../../store.ts';
import { Button, Dropdown, EmptyState, IconButton } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { OfficialAccounts } from './OfficialAccounts.tsx';
import { DeepLinkImport } from './provider/DeepLinkImport.tsx';
import { providerMatches, searchTerms } from './provider/listSearch.ts';
import { ProviderCard, testProvider } from './provider/ProviderCard.tsx';
import { setProviderQuery, setProviderView, useProviderUi } from './provider/state.ts';
import { VendorPicker } from './provider/VendorPicker.tsx';
import { Pane, Section, isApiType, usePresets } from './shared.tsx';
import { pushModal, replaceModal } from './stack.ts';

export { ProviderIcon, ProviderIconBox } from './provider/ProviderIcon.tsx';

export function ProvidersTab() {
  const view = useProviderUi((s) => s.view);
  const presets = usePresets();
  return (
    <div key={view} className={cx('st-sub', view === 'list' ? 'back' : 'fwd')}>
      {view === 'picker' ? (
        <VendorPicker
          presets={presets}
          onBack={() => setProviderView('list')}
          onPick={(presetId) => pushModal({ type: 'provider', ...(presetId ? { presetId } : {}) })}
        />
      ) : view === 'link' ? (
        <DeepLinkImport onBack={() => setProviderView('list')} onDone={() => setProviderView('list')} />
      ) : (
        <ProviderList presets={presets} onAdd={() => setProviderView('picker')} />
      )}
    </div>
  );
}

// ───────────────────────────── list ─────────────────────────────

/** Runs `fn` over `items`, `limit` at a time. */
async function pool<T>(items: T[], limit: number, fn: (x: T) => Promise<unknown>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}

function ProviderList({ presets, onAdd }: { presets: ProviderPreset[] | null; onAdd: () => void }) {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const isMobile = useStore((s) => s.isMobile);
  const [testing, setTesting] = useState(false);
  const openImport = () => pushModal({ type: 'import' });
  const openLink = () => setProviderView('link');
  const configured = providers.filter((p) => !p.officialAccount);
  const testable = configured.filter((p) => p.enabled && isApiType(p.type));

  // Search: filters the official connections and the configured providers alike.
  const q = useProviderUi((s) => s.query);
  const query = useDeferredValue(q);
  const terms = useMemo(() => searchTerms(query), [query]);
  const searching = terms.length > 0;
  const shown = searching ? configured.filter((p) => providerMatches(terms, p)) : configured;
  const [officialHits, setOfficialHits] = useState<number | null>(null);
  const nothingFound = searching && shown.length === 0 && officialHits === 0;
  const searchRef = useRef<HTMLInputElement>(null);

  // ⌘F / Ctrl+F goes to the search field — only while Settings itself is on top (not under the editor or a confirmation).
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && useStore.getState().modal?.type === 'settings') {
        e.preventDefault();
        e.stopPropagation();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, []);

  const testAll = async () => {
    setTesting(true);
    let ok = 0;
    await pool(testable, 4, async (p) => {
      const c = await testProvider(p, t, true);
      if (c.state === 'done' && c.result.status !== 'failed') ok++;
    });
    setTesting(false);
    toast(t('pv.chk.allDone', { ok, n: testable.length }), ok === testable.length ? 'success' : 'warn');
  };

  const importMenu = [
    { label: t('provider.import'), icon: Download, onClick: openImport },
    { label: t('pv.dl.open'), icon: Link2, onClick: openLink },
  ];

  return (
    <Pane
      title={t('settings.tab.providers')}
      desc={t('provider.desc')}
      actions={
        <>
          {testable.length ? (
            isMobile ? (
              <IconButton icon={Gauge} label={t('pv.chk.testAll')} onClick={() => void testAll()} disabled={testing} className={cx(testing && 'pv-pulse')} />
            ) : (
              <Button size="sm" variant="ghost" icon={Gauge} busy={testing} onClick={() => void testAll()}>
                {t('pv.chk.testAll')}
              </Button>
            )
          ) : null}
          {/* Both ways in (CC Switch, a link) under one button, as on the phone: the header stays on one line. */}
          <Dropdown items={importMenu} placement="bottom-end" width={260}>
            {({ ref, toggle, open }) =>
              isMobile ? (
                <IconButton btnRef={ref} icon={Download} label={t('provider.importMenu')} active={open} onClick={toggle} />
              ) : (
                <Button size="sm" icon={Download} btnRef={ref} className={cx(open && 'active')} onClick={toggle}>
                  {t('provider.importMenu')}
                  <ChevronDown size={13} strokeWidth={2} className="btn-caret" />
                </Button>
              )
            }
          </Dropdown>
          <Button size="sm" variant="primary" icon={Plus} onClick={onAdd}>
            {isMobile ? t('common.add') : t('provider.add')}
          </Button>
        </>
      }
    >
      {providers.length ? (
        <div className="st-search pv-search" role="search">
          <Search size={14} strokeWidth={1.8} />
          <input
            ref={searchRef}
            className="input"
            value={q}
            onChange={(e) => setProviderQuery(e.target.value)}
            placeholder={t('pv.list.search')}
            aria-label={t('pv.list.searchLabel')}
            spellCheck={false}
            autoComplete="off"
            enterKeyHint="search"
            onKeyDown={(e) => {
              if (e.key === 'Escape' && q) {
                // Clear first; a second Escape closes Settings as usual.
                e.stopPropagation();
                e.preventDefault();
                setProviderQuery('');
              }
            }}
          />
          {q ? (
            <button
              type="button"
              className="icon-btn sm pv-search-clear"
              aria-label={t('pv.pick.clear')}
              title={t('pv.pick.clear')}
              onClick={() => {
                setProviderQuery('');
                searchRef.current?.focus();
              }}
            >
              <X size={13} strokeWidth={2} />
            </button>
          ) : null}
        </div>
      ) : null}
      <OfficialAccounts presets={presets} terms={terms} onHits={setOfficialHits} />
      {nothingFound ? (
        <EmptyState icon={Search} title={t('pv.pick.noResults', { query: query.trim() })} text={t('pv.list.noResultsHint')}>
          <Button size="sm" onClick={() => setProviderQuery('')}>
            {t('pv.pick.clear')}
          </Button>
        </EmptyState>
      ) : null}
      {providers.length === 0 ? (
        <div className="st-ways-wrap">
          <EmptyState icon={Boxes} title={t('provider.empty.title')} text={t('provider.empty.text')} />
          <div className="st-ways">
            <button type="button" className="st-way" onClick={onAdd}>
              <span className="st-way-icon">
                <KeyRound size={18} strokeWidth={1.7} />
              </span>
              <span className="grow">
                <span className="st-way-title">{t('provider.empty.api')}</span>
                <span className="st-way-desc">{t('provider.empty.apiDesc')}</span>
              </span>
              <ChevronRight size={15} className="st-way-chev" />
            </button>
            <button type="button" className="st-way" onClick={() => replaceModal({ type: 'settings', tab: 'runtimes' })}>
              <span className="st-way-icon">
                <BadgeCheck size={18} strokeWidth={1.7} />
              </span>
              <span className="grow">
                <span className="st-way-title">{t('provider.empty.official')}</span>
                <span className="st-way-desc">{t('provider.empty.officialDesc')}</span>
              </span>
              <ChevronRight size={15} className="st-way-chev" />
            </button>
          </div>
          <div className="pv-empty-links">
            <button type="button" className="st-link" onClick={openImport}>
              {t('provider.empty.import')}
            </button>
            <button type="button" className="st-link" onClick={openLink}>
              {t('pv.dl.open')}
            </button>
          </div>
        </div>
      ) : null}
      {shown.length ? (
        <Section title={t('official.configured')}>
          <div className="st-list">
            {shown.map((p, i) => (
              <ProviderCard key={p.id} p={p} i={i} />
            ))}
          </div>
        </Section>
      ) : null}
    </Pane>
  );
}
