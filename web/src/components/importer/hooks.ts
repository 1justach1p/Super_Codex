// Data hooks of the importer: sources, the paged conversation list, previews and the import run.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExternalSession, ExternalTranscript, ImportSessionsResult, ImportSource } from '../../../../shared/import-types.ts';
import type { ID } from '../../../../shared/types.ts';
import { t } from '../../i18n/index.ts';
import { actions, toast, useStore } from '../../store.ts';
import { errorText, importApi, isAborted, isFatal, isTimeout } from './api.ts';
import { keyOf, titleOf } from './shared.tsx';

// ───────────────────────────── sources ─────────────────────────────

export interface SourcesState {
  status: 'loading' | 'ready' | 'error';
  list: ImportSource[];
  error?: string;
}

export function useSources(): SourcesState & { reload: () => void } {
  const [st, setSt] = useState<SourcesState>({ status: 'loading', list: [] });
  const seq = useRef(0);
  const reload = useCallback(() => {
    const id = ++seq.current;
    setSt((s) => ({ ...s, status: 'loading', error: undefined }));
    importApi.sources().then(
      (list) => id === seq.current && setSt({ status: 'ready', list: Array.isArray(list) ? list : [] }),
      (e) => id === seq.current && setSt({ status: 'error', list: [], error: errorText(e) }),
    );
  }, []);
  useEffect(reload, [reload]);
  return { ...st, reload };
}

// ───────────────────────────── conversation list ─────────────────────────────

export const PAGE = 60;

export interface ListState {
  /** `source|q|cwd` of the rows held. */
  key: string;
  status: 'idle' | 'loading' | 'ready' | 'error';
  rows: ExternalSession[];
  total: number;
  folders: { cwd: string; count: number }[];
  error?: string;
  /** A new query is in flight; the rows are still those of the previous one. */
  stale: boolean;
  more: 'idle' | 'loading' | 'error';
  moreError?: string;
  /** Bumped whenever the rows are replaced (not appended): the list scrolls back to the top. */
  gen: number;
  /** First index of the last appended page (those rows fade in). */
  appendedFrom: number;
}

const IDLE: ListState = { key: '', status: 'idle', rows: [], total: 0, folders: [], stale: false, more: 'idle', gen: 0, appendedFrom: 0 };

export function useSessionList(source: string | null, q: string, cwd: string) {
  const [st, setSt] = useState<ListState>(IDLE);
  const ref = useRef(st);
  ref.current = st;
  const seq = useRef(0);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const id = ++seq.current;
    if (!source) {
      setSt(IDLE);
      return;
    }
    const key = `${source}|${q}|${cwd}`;
    setSt((s) =>
      // Same source: keep the rows on screen (dimmed) while the filtered ones load — no jump.
      s.key.startsWith(`${source}|`) && s.status === 'ready' && s.key !== key ? { ...s, stale: true } : { ...IDLE, key, status: 'loading', gen: s.gen, folders: s.key.startsWith(`${source}|`) ? s.folders : [] },
    );
    importApi.sessions({ source, q: q || undefined, cwd: cwd || undefined, offset: 0, limit: PAGE }).then(
      (page) => {
        if (id !== seq.current) return;
        setSt((s) => {
          // The folder list comes from an unfiltered query; while a folder is picked keep the previous one.
          let folders = page.folders ?? [];
          if (cwd && folders.length <= 1 && s.folders.length) folders = s.folders;
          if (cwd && !folders.some((f) => f.cwd === cwd)) folders = [{ cwd, count: page.total }, ...folders];
          return { key, status: 'ready', rows: page.sessions ?? [], total: Math.max(page.total ?? 0, page.sessions?.length ?? 0), folders, stale: false, more: 'idle', gen: s.gen + 1, appendedFrom: 0 };
        });
      },
      (e) => {
        if (id !== seq.current) return;
        setSt((s) => ({ ...IDLE, key, status: 'error', error: errorText(e), gen: s.gen + 1, folders: s.folders }));
      },
    );
  }, [source, q, cwd, tick]);

  const loadMore = useCallback(() => {
    const s = ref.current;
    if (!source || s.status !== 'ready' || s.stale || s.more === 'loading' || s.rows.length >= s.total) return;
    const id = seq.current;
    setSt((p) => ({ ...p, more: 'loading', moreError: undefined }));
    importApi.sessions({ source, q: q || undefined, cwd: cwd || undefined, offset: s.rows.length, limit: PAGE }).then(
      (page) => {
        if (id !== seq.current) return;
        setSt((p) => {
          const seen = new Set(p.rows.map((r) => r.id));
          const fresh = (page.sessions ?? []).filter((r) => !seen.has(r.id));
          // A page that adds nothing would otherwise be asked for forever.
          const total = fresh.length ? Math.max(page.total ?? 0, p.rows.length + fresh.length) : p.rows.length;
          return { ...p, rows: fresh.length ? [...p.rows, ...fresh] : p.rows, total, more: 'idle', appendedFrom: p.rows.length };
        });
      },
      (e) => id === seq.current && setSt((p) => ({ ...p, more: 'error', moreError: errorText(e) })),
    );
  }, [source, q, cwd]);

  const reload = useCallback(() => setTick((x) => x + 1), []);
  return { ...st, loadMore, reload };
}

// ───────────────────────────── preview ─────────────────────────────

const transcripts = new Map<string, ExternalTranscript>();
const CACHE_MAX = 24;

export interface TranscriptState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  data?: ExternalTranscript;
  error?: string;
}

export function useTranscript(s: ExternalSession | null): TranscriptState & { retry: () => void } {
  const key = s ? keyOf(s) : null;
  const [st, setSt] = useState<TranscriptState & { key: string | null }>({ key: null, status: 'idle' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    if (!s || !key) return;
    const hit = transcripts.get(key);
    if (hit) {
      setSt({ key, status: 'ready', data: hit });
      return;
    }
    let alive = true;
    setSt({ key, status: 'loading' });
    importApi.transcript(s.source, s.id).then(
      (data) => {
        transcripts.set(key, data);
        if (transcripts.size > CACHE_MAX) transcripts.delete(transcripts.keys().next().value!);
        if (alive) setSt({ key, status: 'ready', data });
      },
      (e) => alive && setSt({ key, status: 'error', error: errorText(e) }),
    );
    return () => {
      alive = false;
    };
    // `s` is identified by its key; a new object for the same conversation must not refetch.
  }, [key, tick]);
  const retry = useCallback(() => setTick((x) => x + 1), []);
  if (!key) return { status: 'idle', retry };
  // Until the effect has caught up, never show the previous conversation under the new header.
  if (st.key !== key) return { status: transcripts.has(key) ? 'ready' : 'loading', data: transcripts.get(key), retry };
  return { status: st.status, data: st.data, error: st.error, retry };
}

// ───────────────────────────── import run ─────────────────────────────

/** Conversations per request: small enough for steady progress and a prompt stop. */
export const CHUNK = 5;
/** How long one chunk, or one uploaded file, may take before the wait is given up. */
const CHUNK_TIMEOUT = 5 * 60_000;
const FILE_TIMEOUT = 30 * 60_000;

export interface RunResult {
  imported: ImportSessionsResult['imported'];
  skipped: ImportSessionsResult['skipped'];
  failed: ImportSessionsResult['failed'];
  /** Left out because the run was stopped (or the server became unreachable). */
  notStarted: { source: string; id: string }[];
  /** In flight when the run was stopped or timed out: the host may still import them. */
  interrupted: { source: string; id: string }[];
  /** Display titles by `keyOf`. */
  titles: Map<string, string>;
  stopped: boolean;
  /** Why the run ended early, when it was not the user's doing. */
  error?: string;
  /** Name of the imported file, for a file import. */
  file?: string;
}

export type Phase =
  | { kind: 'browse' }
  | { kind: 'running'; done: number; total: number; current: ExternalSession[]; stopping: boolean }
  | { kind: 'file'; name: string; size: number }
  | { kind: 'result'; result: RunResult };

export interface RunOptions {
  target: 'cwd' | 'workspace';
  workspaceId?: ID;
  duplicate: boolean;
}

/**
 * Sends the selection in chunks of {@link CHUNK}, one request after the other, so progress is
 * real. A stop cancels the request in flight; that chunk is reported as interrupted, since the
 * host may finish it anyway. `onSettled` reports conversations that now have
 * a Super Codex copy (imported, or found to be imported already) so rows update in place.
 */
export function useImportRun(onSettled: (done: { key: string; sessionId: ID }[]) => void) {
  const [phase, setPhase] = useState<Phase>({ kind: 'browse' });
  const stopRef = useRef(false);
  /** Cancels the request in flight (Stop, Cancel, or the dialog closing). */
  const ctl = useRef<AbortController | null>(null);
  const alive = useRef(true);
  const settled = useRef(onSettled);
  settled.current = onSettled;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      ctl.current?.abort();
    };
  }, []);

  const start = useCallback(async (items: ExternalSession[], opts: RunOptions) => {
    if (!items.length) return;
    stopRef.current = false;
    const ac = new AbortController();
    ctl.current = ac;
    const result: RunResult = { imported: [], skipped: [], failed: [], notStarted: [], interrupted: [], titles: new Map(items.map((s) => [keyOf(s), titleOf(s)])), stopped: false };
    const chunks: ExternalSession[][] = [];
    for (let i = 0; i < items.length; i += CHUNK) chunks.push(items.slice(i, i + CHUNK));
    const pick = (s: { source: string; id: string }) => ({ source: s.source, id: s.id });
    let done = 0;
    for (let i = 0; i < chunks.length; i++) {
      if (!alive.current) return;
      const chunk = chunks[i];
      if (stopRef.current) {
        result.stopped = true;
        result.notStarted.push(...chunks.slice(i).flat().map(pick));
        break;
      }
      setPhase({ kind: 'running', done, total: items.length, current: chunk, stopping: false });
      try {
        const res = await importApi.importSessions(
          { sessions: chunk.map(pick), target: opts.target, workspaceId: opts.workspaceId, duplicate: opts.duplicate || undefined },
          { signal: ac.signal, timeoutMs: CHUNK_TIMEOUT },
        );
        const answered = new Set<string>();
        const ok: { key: string; sessionId: ID }[] = [];
        for (const x of res.imported ?? []) {
          answered.add(keyOf(x));
          result.imported.push(x);
          ok.push({ key: keyOf(x), sessionId: x.sessionId });
        }
        for (const x of res.skipped ?? []) {
          answered.add(keyOf(x));
          result.skipped.push(x);
          if (x.sessionId) ok.push({ key: keyOf(x), sessionId: x.sessionId });
        }
        for (const x of res.failed ?? []) {
          answered.add(keyOf(x));
          result.failed.push(x);
        }
        for (const s of chunk) if (!answered.has(keyOf(s))) result.failed.push({ ...pick(s), error: t('imp.err.noAnswer') });
        if (ok.length && alive.current) settled.current(ok);
      } catch (e) {
        if (isAborted(e) || isTimeout(e)) {
          // The host goes on with a chunk it has received: its conversations may arrive all the same.
          result.interrupted.push(...chunk.map(pick));
          result.notStarted.push(...chunks.slice(i + 1).flat().map(pick));
          if (isTimeout(e)) result.error = errorText(e);
          else result.stopped = true;
          break;
        }
        const error = errorText(e);
        for (const s of chunk) result.failed.push({ ...pick(s), error });
        if (isFatal(e)) {
          result.error = error;
          result.notStarted.push(...chunks.slice(i + 1).flat().map(pick));
          break;
        }
      }
      done += chunk.length;
      if (alive.current) setPhase((p) => (p.kind === 'running' ? { ...p, done } : p));
    }
    if (!alive.current) return;
    // Let the bar reach its end before the summary replaces it.
    await new Promise((r) => window.setTimeout(r, 260));
    if (alive.current) setPhase({ kind: 'result', result });
  }, []);

  const startFile = useCallback(async (file: File, opts: { workspaceId?: ID; duplicate?: boolean } = {}) => {
    setPhase({ kind: 'file', name: file.name, size: file.size });
    const ac = new AbortController();
    ctl.current = ac;
    const result: RunResult = { imported: [], skipped: [], failed: [], notStarted: [], interrupted: [], titles: new Map(), stopped: false, file: file.name };
    try {
      const res = await importApi.importFile(file, opts, { signal: ac.signal, timeoutMs: FILE_TIMEOUT });
      result.imported = res.imported ?? [];
      result.skipped = res.skipped ?? [];
      result.failed = res.failed ?? [];
      for (const x of result.imported) result.titles.set(keyOf(x), x.title);
      const ok = [...result.imported.map((x) => ({ key: keyOf(x), sessionId: x.sessionId })), ...result.skipped.flatMap((x) => (x.sessionId ? [{ key: keyOf(x), sessionId: x.sessionId }] : []))];
      if (ok.length && alive.current) settled.current(ok);
    } catch (e) {
      if (isAborted(e)) {
        // Cancelled: back to the list; a file already uploaded may still be imported by the host.
        if (alive.current) {
          setPhase({ kind: 'browse' });
          toast(t('imp.file.cancelled'), 'info', 6000);
        }
        return;
      }
      result.failed = [{ source: '', id: file.name, error: errorText(e) }];
      result.titles.set(keyOf({ source: '', id: file.name }), file.name);
    }
    if (alive.current) setPhase({ kind: 'result', result });
  }, []);

  /** Stop a run (the chunk in flight is cancelled) or cancel a file import. */
  const stop = useCallback(() => {
    stopRef.current = true;
    ctl.current?.abort();
    setPhase((p) => (p.kind === 'running' ? { ...p, stopping: true } : p));
  }, []);
  const reset = useCallback(() => setPhase({ kind: 'browse' }), []);
  return { phase, start, startFile, stop, reset };
}

// ───────────────────────────── opening a copy ─────────────────────────────

/**
 * Open a Super Codex session that the server has just created. It reaches the store through the
 * event stream, possibly a moment after the import request returned, so wait for it briefly.
 * An aborted `signal` (the dialog closed meanwhile) stops the wait and resolves false.
 */
export function openWhenReady(sessionId: ID, timeoutMs = 4000, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve(false);
    const go = () => {
      actions.modal(null);
      void actions.openSession(sessionId);
      resolve(true);
    };
    if (useStore.getState().sessions[sessionId]) return go();
    const stop = () => {
      window.clearTimeout(timer);
      unsub();
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      stop();
      resolve(false);
    };
    const timer = window.setTimeout(onAbort, timeoutMs);
    const unsub = useStore.subscribe((s) => {
      if (!s.sessions[sessionId]) return;
      stop();
      go();
    });
    signal?.addEventListener('abort', onAbort);
  });
}
