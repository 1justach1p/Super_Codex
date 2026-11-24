// Connectivity check. CC Switch (`src-tauri/src/services/stream_check.rs`) settled on these
// rules: 6 s "degraded" threshold, one retry and only for timeout-like failures. Here the probe
// is one tiny real streaming request through this project's own protocol adapters (as the
// earlier CC Switch check did, with its 45 s timeout), so it also proves the key and the model.

import type { ModelInfo, Provider, Settings } from '../../../shared/types.ts';
import { describeError } from '../../engines/native/engine.ts';
import { streamModel } from '../../engines/native/protocols/index.ts';
import type { ModelRequest } from '../../engines/native/protocols/types.ts';
import { ProviderError } from '../../net.ts';
import { HttpError } from '../../util.ts';
import { enrichModel } from '../models.ts';

export interface CheckResult {
  status: 'operational' | 'degraded' | 'failed';
  latencyMs: number;
  firstTokenMs?: number;
  model: string;
  httpStatus?: number;
  message?: string;
  retries?: number;
}

export const CHECK_TIMEOUT_MS = 45_000;
export const DEGRADED_THRESHOLD_MS = 6_000;
export const MAX_RETRIES = 1;

const SYSTEM = 'You are a connectivity probe. Answer with the single word OK.';

/** Only timeouts and aborts are worth a second attempt (CC Switch `should_retry`). */
export function shouldRetry(message: string | undefined): boolean {
  const s = (message ?? '').toLowerCase();
  return s.includes('timeout') || s.includes('timed out') || s.includes('abort');
}

export function statusFor(ms: number): 'operational' | 'degraded' {
  return ms <= DEGRADED_THRESHOLD_MS ? 'operational' : 'degraded';
}

async function once(provider: Provider, model: ModelInfo, settings: Settings, timeoutMs: number): Promise<CheckResult> {
  const ctl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctl.abort();
  }, timeoutMs);
  const req: ModelRequest = {
    provider,
    model,
    system: SYSTEM,
    history: [{ role: 'user', parts: [{ t: 'text', text: 'Reply with OK.' }] }],
    tools: [],
    effort: null,
    fast: false,
    cacheKey: 'provider-check',
    signal: ctl.signal,
    settings,
    webSearch: false,
    purpose: 'title',
  };
  const start = performance.now();
  let firstTokenMs: number | undefined;
  let text = '';
  try {
    for await (const ev of streamModel(req)) {
      if ((ev.type === 'text' || ev.type === 'reasoning') && firstTokenMs === undefined) firstTokenMs = Math.round(performance.now() - start);
      if (ev.type === 'text') text += ev.text;
      else if (ev.type === 'done' && !text) {
        text = ev.message.parts
          .filter((p) => p.t === 'text')
          .map((p) => (p as { text: string }).text)
          .join('');
      }
    }
    const latencyMs = Math.round(performance.now() - start);
    const answer = text.trim().replace(/\s+/g, ' ');
    return {
      status: statusFor(firstTokenMs ?? latencyMs),
      latencyMs,
      ...(firstTokenMs !== undefined ? { firstTokenMs } : {}),
      model: model.id,
      httpStatus: 200,
      message: answer ? `Model answered: “${answer.length > 60 ? answer.slice(0, 60) + '…' : answer}”` : 'Model answered with an empty message',
    };
  } catch (e) {
    const latencyMs = Math.round(performance.now() - start);
    const message = timedOut ? `Request timeout: no complete answer within ${Math.round(timeoutMs / 1000)}s` : describeError(e);
    return { status: 'failed', latencyMs, ...(firstTokenMs !== undefined ? { firstTokenMs } : {}), model: model.id, ...(e instanceof ProviderError && e.status ? { httpStatus: e.status } : {}), message };
  } finally {
    clearTimeout(timer);
  }
}

/** Send one tiny streaming request; retried once when it timed out. */
export async function checkProvider(provider: Provider, settings: Settings, modelId?: string, opts: { timeoutMs?: number } = {}): Promise<CheckResult> {
  const id = (typeof modelId === 'string' && modelId.trim()) || provider.defaultModel || provider.models.find((m) => !m.hidden)?.id;
  if (!id) throw new HttpError(400, 'Choose a model to test');
  const model = provider.models.find((m) => m.id === id) ?? enrichModel({ id });
  let result: CheckResult | undefined;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    result = await once(provider, model, settings, opts.timeoutMs ?? CHECK_TIMEOUT_MS);
    result.retries = attempt;
    if (result.status !== 'failed' || !shouldRetry(result.message)) break;
  }
  return result!;
}
