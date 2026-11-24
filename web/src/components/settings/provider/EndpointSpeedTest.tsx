// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// "API Endpoint Management" (port of EndpointSpeedTest): the preset's mirrors, the provider's
// saved alternative endpoints and the current address in one list; "Test" times them all in
// parallel, "Auto Select" switches to the fastest; custom endpoints can be added and removed.
// For a saved provider the additions / removals are sent on Save; for a new one they stay in
// the draft and are saved with the provider.
import { CircleAlert, Plus, Save, X, Zap } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import type { Provider } from '../../../../../shared/types.ts';
import { useT } from '../../../i18n/index.ts';
import { providerTools } from '../../../providerTools.ts';
import { useStore } from '../../../store.ts';
import { Button, Modal, Spinner } from '../../../ui.tsx';
import { cx, load, save } from '../../../util.ts';
import { Checkbox, errText, upsertProvider } from '../shared.tsx';
import { normUrl } from './draft.ts';

interface Entry {
  url: string;
  isCustom: boolean;
  latency: number | null;
  status?: number;
  error?: string | null;
}

const AUTO_KEY = 'sc.endpointAutoSelect';

function buildEntries(candidates: string[], custom: string[], selected: string): Entry[] {
  const map = new Map<string, Entry>();
  for (const c of candidates) {
    const u = normUrl(c);
    if (u && !map.has(u)) map.set(u, { url: u, isCustom: false, latency: null });
  }
  for (const c of custom) {
    const u = normUrl(c);
    if (!u) continue;
    const e = map.get(u);
    if (e) e.isCustom = true;
    else map.set(u, { url: u, isCustom: true, latency: null });
  }
  const sel = normUrl(selected);
  if (sel && !map.has(sel)) map.set(sel, { url: sel, isCustom: true, latency: null });
  return [...map.values()];
}

export function latencyClass(ms: number): string {
  return ms < 300 ? 'fast' : ms < 800 ? 'mid' : 'slow';
}

export function EndpointSpeedTest(props: {
  value: string;
  onChange: (url: string) => void;
  /** Preset mirrors (`endpointCandidates`). */
  candidates: string[];
  /** Saved provider: its stored alternative endpoints are managed on the server. */
  provider?: Provider;
  /** New provider: custom endpoints kept in the draft. */
  draftEndpoints: string[];
  onDraftEndpoints: (urls: string[]) => void;
  /** Omitted: the saved provider's own proxy setting. */
  proxy?: string;
  onClose: () => void;
}) {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const saved = useMemo(() => (props.provider?.endpoints ?? []).map((e) => normUrl(e.url)), [props.provider]);
  const initialCustom = useMemo(() => new Set(props.provider ? saved : props.draftEndpoints.map(normUrl)), [props.provider, saved, props.draftEndpoints]);
  const [entries, setEntries] = useState<Entry[]>(() => buildEntries(props.candidates, props.provider ? saved : props.draftEndpoints, props.value));
  const [customUrl, setCustomUrl] = useState('');
  const [addError, setAddError] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [lastError, setLastError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [autoSelect, setAutoSelect] = useState(() => load<boolean>(AUTO_KEY, true));
  const selected = normUrl(props.value);
  // A test that finishes after the dialog closed, or after the user picked an address, changes nothing.
  const open = useRef(true);
  const picked = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => {
      open.current = false;
    };
  }, []);
  const pick = (url: string) => {
    picked.current = true;
    props.onChange(url);
  };

  const sorted = useMemo(
    () =>
      entries.slice().sort((a, b) => {
        const la = a.latency ?? Number.POSITIVE_INFINITY;
        const lb = b.latency ?? Number.POSITIVE_INFINITY;
        return la === lb ? a.url.localeCompare(b.url) : la - lb;
      }),
    [entries],
  );

  const add = () => {
    const c = customUrl.trim();
    let err: string | null = null;
    let parsed: URL | null = null;
    if (!c) err = t('pv.st.enterValid');
    if (!err) {
      try {
        parsed = new URL(c);
      } catch {
        err = t('pv.st.invalid');
      }
    }
    if (!err && parsed && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') err = t('pv.st.onlyHttp');
    const url = parsed ? normUrl(parsed.toString()) : '';
    if (!err && entries.some((e) => e.url === url)) err = t('pv.st.exists');
    if (err) {
      setAddError(err);
      return;
    }
    setAddError(null);
    setLastError(null);
    setEntries((prev) => [...prev, { url, isCustom: true, latency: null }]);
    if (!selected) props.onChange(url);
    setCustomUrl('');
  };

  const remove = (e: Entry) => {
    setLastError(null);
    const next = entries.filter((x) => x.url !== e.url);
    setEntries(next);
    if (e.url === selected) props.onChange(next[0]?.url ?? '');
  };

  const run = async () => {
    const urls = entries.map((e) => e.url);
    if (!urls.length) {
      setLastError(t('pv.st.pleaseAdd'));
      return;
    }
    setTesting(true);
    setLastError(null);
    picked.current = false;
    setEntries((prev) => prev.map((e) => ({ ...e, latency: null, status: undefined, error: null })));
    try {
      const results = await providerTools.speedTest({ urls, timeoutSecs: 8, providerId: props.provider?.id, proxy: props.proxy });
      if (!open.current) return;
      const byUrl = new Map(results.map((r) => [normUrl(r.url), r]));
      setEntries((prev) =>
        prev.map((e) => {
          const r = byUrl.get(e.url);
          if (!r) return { ...e, latency: null, error: t('pv.st.noResult') };
          return { ...e, latency: typeof r.latencyMs === 'number' ? Math.round(r.latencyMs) : null, status: r.status, error: r.error ?? (r.latencyMs === null ? t('pv.st.failed') : null) };
        }),
      );
      if (autoSelect && !picked.current) {
        const best = results.filter((r) => typeof r.latencyMs === 'number').sort((a, b) => a.latencyMs! - b.latencyMs!)[0];
        if (best && normUrl(best.url) !== selected) props.onChange(normUrl(best.url));
      }
    } catch (e) {
      if (open.current) setLastError(t('pv.st.testFailed', { error: errText(e) }));
    } finally {
      if (open.current) setTesting(false);
    }
  };

  const commit = async () => {
    const custom = entries.filter((e) => e.isCustom).map((e) => e.url);
    if (!props.provider) {
      props.onDraftEndpoints(custom);
      props.onClose();
      return;
    }
    const current = new Set(custom);
    const toAdd = custom.filter((u) => !initialCustom.has(u));
    const toRemove = [...initialCustom].filter((u) => !current.has(u));
    if (!toAdd.length && !toRemove.length) return props.onClose();
    setSaving(true);
    setLastError(null);
    try {
      let last: Provider | null = null;
      for (const url of toAdd) last = await providerTools.addEndpoint({ providerId: props.provider.id, url });
      for (const url of toRemove) last = await providerTools.removeEndpoint({ providerId: props.provider.id, url });
      if (last) upsertProvider(last);
      props.onClose();
    } catch (e) {
      setLastError(errText(e) || t('pv.st.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      title={t('pv.st.title')}
      onClose={props.onClose}
      width={600}
      className="st-sheet pv-st"
      footer={
        <>
          {isMobile ? null : (
            <Button onClick={props.onClose} disabled={saving}>
              {t('common.cancel')}
            </Button>
          )}
          <Button variant="primary" icon={Save} busy={saving} onClick={() => void commit()}>
            {t('common.save')}
          </Button>
        </>
      }
    >
      <div className="pv-st-bar">
        <span className="pv-st-count tnum">{t('pv.st.count', { n: entries.length })}</span>
        <span className="grow" />
        <label className="pv-check-label">
          <Checkbox
            checked={autoSelect}
            onChange={(v) => {
              setAutoSelect(v);
              save(AUTO_KEY, v);
            }}
            label={t('pv.st.autoSelect')}
          />
          <span>{t('pv.st.autoSelect')}</span>
        </label>
        <Button size="sm" icon={testing ? undefined : Zap} busy={testing} disabled={!entries.length} onClick={() => void run()} className="pv-st-run">
          {testing ? t('pv.st.testing') : t('pv.st.test')}
        </Button>
      </div>

      <div className="pv-st-add">
        <input
          className={cx('input mono', addError && 'invalid')}
          value={customUrl}
          placeholder={t('pv.st.addPh')}
          type="url"
          inputMode="url"
          spellCheck={false}
          autoCapitalize="off"
          aria-label={t('pv.st.add')}
          onChange={(e) => {
            setCustomUrl(e.target.value);
            if (addError) setAddError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              add();
            }
          }}
        />
        <Button icon={Plus} onClick={add} title={t('pv.st.add')}>
          {isMobile ? null : t('common.add')}
        </Button>
      </div>
      {addError ? (
        <div className="hint st-err pv-st-err">
          <CircleAlert size={12} strokeWidth={2} />
          {addError}
        </div>
      ) : null}

      {entries.length ? (
        <div className="pv-st-list" role="listbox" aria-label={t('pv.st.title')}>
          {sorted.map((e, i) => {
            const on = e.url === selected;
            return (
              <div
                key={e.url}
                role="option"
                aria-selected={on}
                tabIndex={0}
                className={cx('pv-st-row', on && 'on')}
                style={{ '--i': i } as CSSProperties}
                onClick={() => !on && pick(e.url)}
                onKeyDown={(ev) => {
                  if ((ev.key === 'Enter' || ev.key === ' ') && ev.target === ev.currentTarget) {
                    ev.preventDefault();
                    if (!on) pick(e.url);
                  }
                }}
              >
                <span className="pv-st-dot" aria-hidden />
                <span className="pv-st-url mono ellipsis" title={e.url}>
                  {e.url}
                </span>
                {on ? <span className="badge blue">{t('pv.st.inUse')}</span> : e.isCustom ? <span className="badge">{t('pv.st.custom')}</span> : null}
                <span className="pv-st-lat">
                  {e.latency !== null ? (
                    <span key={`l${e.latency}`} className={cx('mono tnum pv-lat', latencyClass(e.latency))}>
                      {e.latency}ms
                    </span>
                  ) : testing ? (
                    <Spinner size={13} />
                  ) : e.error ? (
                    <span className="pv-lat-fail" title={e.error}>
                      {t('pv.st.failed')}
                    </span>
                  ) : (
                    <span className="pv-lat-none">—</span>
                  )}
                </span>
                <button
                  type="button"
                  className="icon-btn sm pv-st-remove"
                  title={t('pv.st.remove')}
                  aria-label={t('pv.st.remove')}
                  onClick={(ev) => {
                    ev.stopPropagation();
                    remove(e);
                  }}
                >
                  <X size={13} strokeWidth={2} />
                </button>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="st-muted-box">{t('pv.st.empty')}</div>
      )}
      <div className="hint pv-st-hint">{props.provider ? t('pv.st.hintSaved') : t('pv.st.hintNew')}</div>
      {lastError ? (
        <div className="st-error pv-st-error">
          <CircleAlert size={14} strokeWidth={1.9} />
          <span>{lastError}</span>
        </div>
      ) : null}
    </Modal>
  );
}
