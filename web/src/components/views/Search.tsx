import '../../i18n/views.ts';
import '../../styles/views.css';
import { CircleAlert, CornerDownLeft, Search, SearchX, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ID, SearchHit } from '../../../../shared/types.ts';
import { ApiError, api } from '../../api.ts';
import { t as tr, useT } from '../../i18n/index.ts';
import { actions, useStore } from '../../store.ts';
import { Button, EmptyState, IconButton, Spinner, useNow } from '../../ui.tsx';
import { cx, relTime } from '../../util.ts';
import { STAGGER_CAP, ViewShell, WorkspaceChip, absolute, highlight, plural } from './common.tsx';

const LIMIT = 60; // what the server returns at most
const SHOWN = 3; // snippets per session before "show more"
const DEBOUNCE = 170;

interface Group {
  sessionId: ID;
  workspaceId: ID;
  title: string;
  ts: number;
  titleHit?: SearchHit;
  hits: SearchHit[];
}

interface Result {
  q: string;
  hits: SearchHit[];
  /** Bumped per response so the list cross-fades in. */
  v: number;
}

// The last query and its results survive switching to another view and back.
let keptQuery = '';
let keptResult: Result | null = null;

function signature(hits: SearchHit[]): string {
  return hits.map((h) => `${h.sessionId}/${h.itemId ?? ''}/${h.ts}`).join(',');
}

function isTyping(el: EventTarget | null): boolean {
  const n = el as HTMLElement | null;
  return !!n && (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT' || n.isContentEditable);
}

export function SearchView() {
  const t = useT();
  const isMobile = useStore((s) => s.isMobile);
  const sessions = useStore((s) => s.sessions);
  const workspaces = useStore((s) => s.workspaces);
  const now = useNow(60_000);
  const [query, setQuery] = useState(keptQuery);
  const [result, setResult] = useState<Result | null>(keptResult);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [active, setActive] = useState(-1);
  const [expanded, setExpanded] = useState<Set<ID>>(new Set());
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const flush = useRef<(() => void) | null>(null);
  /** Enter was pressed before the results of this query arrived: open the first one when they do. */
  const openOnArrival = useRef<string | null>(null);
  const q = query.trim();

  // Debounced search; a response that arrives after a newer query was typed is dropped.
  useEffect(() => {
    keptQuery = query;
    if (openOnArrival.current !== q) openOnArrival.current = null;
    const id = ++seq.current;
    if (!q) {
      setPending(false);
      setError(null);
      setResult(null);
      keptResult = null;
      flush.current = null;
      return;
    }
    setPending(true);
    setError(null);
    const go = async () => {
      flush.current = null;
      try {
        const hits = await api.search(q);
        if (id !== seq.current) return;
        const prev = keptResult;
        // Identical results (e.g. revalidating after coming back to the view) keep the list as it is.
        if (prev && prev.q === q && signature(prev.hits) === signature(hits)) {
          setResult(prev);
          return;
        }
        const next = { q, hits, v: id };
        keptResult = next;
        setResult(next);
        setExpanded(new Set());
      } catch (e) {
        if (id !== seq.current) return;
        openOnArrival.current = null;
        setError(e instanceof ApiError && e.message === 'NETWORK' ? tr('err.network') : e instanceof Error ? e.message : String(e));
      } finally {
        if (id === seq.current) setPending(false);
      }
    };
    const timer = window.setTimeout(go, DEBOUNCE);
    flush.current = () => {
      window.clearTimeout(timer);
      void go();
    };
    return () => window.clearTimeout(timer);
  }, [q, retry]);

  useEffect(() => {
    if (!isMobile) input.current?.focus();
  }, [isMobile]);

  // `/` or Ctrl/⌘+K focuses the field from anywhere in the app while this view is shown.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (useStore.getState().modal) return;
      const slash = e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target);
      const k = (e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k';
      if (!slash && !k) return;
      e.preventDefault();
      input.current?.focus();
      input.current?.select();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // Group hits by session, keeping the server's order (most recent activity first).
  const groups = useMemo(() => {
    if (!result) return [];
    const map = new Map<ID, Group>();
    for (const h of result.hits) {
      if (!sessions[h.sessionId]) continue; // deleted since
      let g = map.get(h.sessionId);
      if (!g) map.set(h.sessionId, (g = { sessionId: h.sessionId, workspaceId: h.workspaceId, title: h.sessionTitle, ts: h.ts, hits: [] }));
      g.ts = Math.max(g.ts, h.ts);
      if (h.role === 'title') g.titleHit = h;
      else g.hits.push(h);
    }
    return [...map.values()];
  }, [result, sessions]);

  // Everything that can be opened, in display order, for the arrow keys.
  const nav: { key: string; open: () => void }[] = [];
  const navIndex = new Map<string, number>();
  for (const g of groups) {
    const head = `h:${g.sessionId}`;
    navIndex.set(head, nav.length);
    nav.push({ key: head, open: () => void actions.openSession(g.sessionId, g.titleHit?.threadId ?? g.hits[0]?.threadId) });
    const shown = expanded.has(g.sessionId) ? g.hits : g.hits.slice(0, SHOWN);
    for (const h of shown) {
      const key = `i:${h.itemId ?? h.threadId}:${h.ts}`;
      navIndex.set(key, nav.length);
      nav.push({ key, open: () => void actions.openSession(h.sessionId, h.threadId) });
    }
  }

  useEffect(() => setActive(groups.length && !isMobile ? 0 : -1), [result?.v, groups.length, isMobile]);
  useEffect(() => {
    if (!result || openOnArrival.current !== result.q) return;
    openOnArrival.current = null;
    nav[0]?.open();
    // `nav` is derived from `result` in this same render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [result]);
  useEffect(() => {
    if (active < 0) return;
    list.current?.querySelector<HTMLElement>(`[data-nav="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  const onKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    const fromInput = e.target === input.current;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if (!nav.length) return;
      e.preventDefault();
      const next = e.key === 'ArrowDown' ? Math.min(nav.length - 1, active + 1) : Math.max(0, active - 1);
      setActive(next);
      if (!fromInput) list.current?.querySelector<HTMLElement>(`[data-nav="${next}"]`)?.focus();
    } else if (e.key === 'Enter' && fromInput && !e.nativeEvent.isComposing) {
      e.preventDefault();
      // The list on screen may still be the previous query's: never open one of those.
      if (pending && (!result || result.q !== q)) {
        openOnArrival.current = q;
        flush.current?.();
      } else nav[Math.max(0, active)]?.open();
    } else if (e.key === 'Escape' && fromInput && query) {
      e.stopPropagation();
      setQuery('');
    }
  };

  const stale = pending && !!result && result.q !== q;
  const showSkeleton = !!q && !error && (!result || (pending && !result.hits.length));
  const matchCount = groups.reduce((n, g) => n + g.hits.length + (g.titleHit ? 1 : 0), 0);

  const item = (key: string) => {
    const i = navIndex.get(key) ?? -1;
    return {
      'data-nav': i,
      className: cx('sv-item', i === active && 'active'),
      onMouseMove: () => i !== active && setActive(i),
    };
  };

  return (
    <ViewShell title={t('search.title')} onKeyDown={onKeyDown}>
      <div className="sv-bar">
        <div className="sv-field">
          <Search className="sv-icon" size={17} strokeWidth={1.9} />
          <input
            ref={input}
            className="input sv-input"
            type="search"
            enterKeyHint="search"
            autoComplete="off"
            spellCheck={false}
            value={query}
            placeholder={t('search.placeholder')}
            aria-label={t('search.placeholder')}
            onChange={(e) => setQuery(e.target.value)}
          />
          <span className="sv-field-end">
            {pending ? <Spinner size={14} className="sv-spin" /> : null}
            {query ? (
              <IconButton
                icon={X}
                size="sm"
                label={t('search.clear')}
                onClick={() => {
                  setQuery('');
                  input.current?.focus();
                }}
              />
            ) : !isMobile ? (
              <span className="kbd">/</span>
            ) : null}
          </span>
        </div>
        <div className="sv-meta" aria-live="polite">
          {showSkeleton ? (
            <span className="shimmer">{t('search.searching')}</span>
          ) : result && groups.length && !error ? (
            <span key={result.v} className="vw-swap">
              {plural('search.matches', matchCount)}
              {plural('search.inSessions', groups.length)}
              {result.hits.length >= LIMIT ? <span className="dimmer"> · {t('search.limited', { n: LIMIT })}</span> : null}
            </span>
          ) : null}
        </div>
      </div>

      {!q ? (
        <SearchIdle isMobile={isMobile} />
      ) : error && !pending ? (
        <EmptyState icon={CircleAlert} title={t('search.errorTitle')} text={error}>
          <Button size="sm" onClick={() => setRetry((r) => r + 1)} className="vw-empty-btn">
            {t('common.retry')}
          </Button>
        </EmptyState>
      ) : showSkeleton ? (
        <SearchSkeleton />
      ) : result && !groups.length ? (
        <EmptyState icon={SearchX} title={t('search.noResultsTitle')} text={t('search.noResultsText', { q: result.q })} />
      ) : result ? (
        <div ref={list} key={result.v} className={cx('sv-results', stale && 'stale')} role="listbox" aria-label={t('search.title')}>
          {groups.map((g, gi) => {
            const open = expanded.has(g.sessionId);
            const shown = open ? g.hits : g.hits.slice(0, SHOWN);
            const more = g.hits.length - SHOWN;
            const multiTab = (sessions[g.sessionId]?.threadIds.length ?? 0) > 1;
            const headKey = `h:${g.sessionId}`;
            return (
              <section key={g.sessionId} className="sv-group vw-stagger" style={{ '--i': Math.min(gi, STAGGER_CAP) } as React.CSSProperties}>
                <button type="button" role="option" aria-selected={navIndex.get(headKey) === active} {...item(headKey)} onClick={nav[navIndex.get(headKey)!]?.open}>
                  <span className="sv-head">
                    <span className="sv-head-title ellipsis">{highlight(g.title || t('session.untitled'), result.q)}</span>
                    {g.titleHit ? <span className="sv-tag title">{t('search.role.title')}</span> : null}
                    <span className="sv-head-meta">
                      <WorkspaceChip ws={workspaces.find((w) => w.id === g.workspaceId)} />
                      <span className="sv-time tnum" title={absolute(g.ts)}>
                        {relTime(g.ts, now)}
                      </span>
                    </span>
                  </span>
                </button>
                {shown.map((h) => {
                  const key = `i:${h.itemId ?? h.threadId}:${h.ts}`;
                  return (
                    <button key={key} type="button" role="option" aria-selected={navIndex.get(key) === active} {...item(key)} onClick={nav[navIndex.get(key)!]?.open}>
                      <span className="sv-hit">
                        <span className={cx('sv-tag', h.role)}>{t(h.role === 'user' ? 'search.role.user' : 'search.role.assistant')}</span>
                        <span className="sv-snip">
                          {highlight(h.snippet, result.q)}
                          {multiTab && h.threadTitle ? <span className="sv-tab"> · {t('search.inTab', { tab: h.threadTitle })}</span> : null}
                        </span>
                        <CornerDownLeft className="sv-enter" size={13} strokeWidth={1.9} />
                      </span>
                    </button>
                  );
                })}
                {more > 0 ? (
                  <button
                    type="button"
                    className="sv-more"
                    onClick={() =>
                      setExpanded((s) => {
                        const n = new Set(s);
                        if (open) n.delete(g.sessionId);
                        else n.add(g.sessionId);
                        return n;
                      })
                    }
                  >
                    {open ? t('search.less') : plural('search.more', more)}
                  </button>
                ) : null}
              </section>
            );
          })}
        </div>
      ) : null}
    </ViewShell>
  );
}

function SearchIdle({ isMobile }: { isMobile: boolean }) {
  const t = useT();
  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
  return (
    <EmptyState icon={Search} title={t('search.idleTitle')} text={t('search.idleText')}>
      {!isMobile ? (
        <div className="sv-keys">
          <span>
            <span className="kbd">/</span> {t('search.hintOr')} <span className="kbd">{mod}</span> <span className="kbd">K</span> {t('search.hintFocus')}
          </span>
          <span>
            <span className="kbd">↑</span> <span className="kbd">↓</span> {t('search.hintMove')}
          </span>
          <span>
            <span className="kbd">{t('common.key.enter')}</span> {t('search.hintOpen')}
          </span>
        </div>
      ) : null}
    </EmptyState>
  );
}

function SearchSkeleton() {
  return (
    <div className="sv-skeleton" aria-hidden>
      {[0.62, 0.45, 0.7].map((w, i) => (
        <div key={i} className="sv-skel" style={{ animationDelay: `${i * 60}ms` }}>
          <i style={{ width: `${w * 60}%` }} />
          <i style={{ width: `${w * 100 + 20}%`, maxWidth: '100%' }} />
          <i style={{ width: `${w * 90}%` }} />
        </div>
      ))}
    </div>
  );
}
