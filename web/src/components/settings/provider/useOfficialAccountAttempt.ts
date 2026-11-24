import { useEffect, useRef, useState } from 'react';
import type { ID, OfficialAccountAttempt, OfficialAccountStart } from '../../../../../shared/types.ts';
import { ApiError, api } from '../../../api.ts';
import { t } from '../../../i18n/index.ts';
import { openUrl } from '../shared.tsx';

type LoginError = { key: string; providerId?: ID; detail?: string };
type Progress = { phase: 'starting' | 'waiting' | 'retrying' | 'canceling'; url?: string };
type Attempt = { id?: string; url?: string; popup: Window | null; timer?: number; canceling?: boolean };

export function httpsUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {
    return undefined;
  }
  return undefined;
}

function reserveAuthTab(): Window | null {
  if (window.scDesktop) return null;
  // Reserve the tab during the click. The authorization URL comes back asynchronously.
  let tab: Window | null = null;
  try {
    tab = window.open('about:blank', '_blank');
    if (!tab) return null;
    tab.opener = null;
    tab.document.title = t('official.starting');
    tab.document.body.textContent = t('official.starting');
    return tab;
  } catch {
    tab?.close();
    return null;
  }
}

function openAuthorization(attempt: Attempt, url: string): void {
  if (window.scDesktop) {
    openUrl(url);
    return;
  }
  const tab = attempt.popup;
  attempt.popup = null;
  if (!tab || tab.closed) return;
  try {
    const link = tab.document.createElement('a');
    link.href = url;
    link.rel = 'noreferrer';
    link.referrerPolicy = 'no-referrer';
    tab.document.body.append(link);
    link.click();
  } catch {
    tab.close();
  }
}

function release(attempt: Attempt): void {
  window.clearTimeout(attempt.timer);
  attempt.popup?.close();
  attempt.popup = null;
}

function cancelInBackground(id: string): void {
  void api.cancelOfficialAccountAttempt(id).catch(() => {});
}

function attemptEnded(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 404 || e.status === 410);
}

export function useOfficialAccountAttempt(onSettled: (result?: OfficialAccountAttempt) => void) {
  const [progress, setProgress] = useState<Progress | null>(null);
  const [error, setError] = useState<LoginError | null>(null);
  const active = useRef<Attempt | null>(null);

  useEffect(() => () => {
    const attempt = active.current;
    if (!attempt) return;
    active.current = null;
    release(attempt);
    if (attempt.id && !attempt.canceling) cancelInBackground(attempt.id);
  }, []);

  function finish(attempt: Attempt, failure?: LoginError, result?: OfficialAccountAttempt): void {
    if (active.current !== attempt) return;
    release(attempt);
    active.current = null;
    setProgress(null);
    setError(failure ?? null);
    // A failed attempt can save a verified account that still needs plan consent.
    onSettled(result);
  }

  function queuePoll(attempt: Attempt, id: string, retrying = false): void {
    setProgress({ phase: retrying ? 'retrying' : 'waiting', url: attempt.url });
    attempt.timer = window.setTimeout(() => void poll(attempt, id), retrying ? 3000 : 1500);
  }

  function receive(attempt: Attempt, result: OfficialAccountAttempt): void {
    if (active.current !== attempt || attempt.canceling) return;
    if (result.status === 'connected') return finish(attempt, undefined, result);
    if (result.status === 'failed') {
      return finish(attempt, { key: 'official.signInFailed', providerId: result.providerId, detail: result.error?.trim() });
    }
    attempt.id = result.id;
    if (result.authorizationUrl && !attempt.url) {
      const url = httpsUrl(result.authorizationUrl);
      if (!url) {
        cancelInBackground(result.id);
        return finish(attempt, { key: 'official.signInFailed' });
      }
      attempt.url = url;
      openAuthorization(attempt, url);
    }
    queuePoll(attempt, result.id);
  }

  async function poll(attempt: Attempt, id: string): Promise<void> {
    try {
      receive(attempt, await api.officialAccountAttempt(id));
    } catch (e) {
      if (active.current !== attempt || attempt.canceling) return;
      if (e instanceof ApiError && (e.status === 0 || e.status >= 500)) queuePoll(attempt, id, true);
      else finish(attempt, { key: attemptEnded(e) ? 'official.attemptEnded' : 'official.signInFailed' });
    }
  }

  async function start(input: OfficialAccountStart): Promise<void> {
    if (active.current) return;
    const attempt: Attempt = { popup: reserveAuthTab() };
    active.current = attempt;
    setError(null);
    setProgress({ phase: 'starting' });
    try {
      const result = await api.startOfficialAccount(input);
      if (active.current === attempt) receive(attempt, result);
      else if (result.status === 'pending') cancelInBackground(result.id);
    } catch {
      finish(attempt, { key: 'official.signInFailed' });
    }
  }

  async function cancel(): Promise<void> {
    const attempt = active.current;
    if (!attempt || attempt.canceling) return;
    attempt.canceling = true;
    release(attempt);
    const id = attempt.id;
    if (!id) return finish(attempt);
    setProgress({ phase: 'canceling' });
    try {
      await api.cancelOfficialAccountAttempt(id);
      finish(attempt);
    } catch (e) {
      if (active.current !== attempt) return;
      if (attemptEnded(e)) finish(attempt);
      else {
        attempt.canceling = false;
        setError({ key: 'official.cancelFailed' });
        queuePoll(attempt, id);
      }
    }
  }

  return { progress, error, start, cancel, clearError: () => setError(null) };
}
