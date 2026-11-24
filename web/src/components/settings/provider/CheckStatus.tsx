// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Connectivity check (CC Switch's stream check / health states): run `providerTools.check`
// on a saved provider or an unsaved draft and show operational / degraded / failed with the
// latency, the first-token time, the model used and the message.
import { useT } from '../../../i18n/index.ts';
import type { CheckRequest, CheckResult } from '../../../providerTools.ts';
import { providerTools } from '../../../providerTools.ts';
import { cx } from '../../../util.ts';
import { errText, relative } from '../shared.tsx';
import type { CheckState } from './state.ts';
import { setCheck } from './state.ts';

/** Run a check and remember it for `id` (a saved provider) when given. */
export async function runCheck(req: CheckRequest, id?: string): Promise<CheckState> {
  if (id) setCheck(id, { state: 'busy', at: Date.now() });
  let out: CheckState;
  try {
    const result = await providerTools.check(req);
    out = { state: 'done', at: Date.now(), result };
  } catch (e) {
    out = { state: 'error', at: Date.now(), message: errText(e) };
  }
  if (id) setCheck(id, out);
  return out;
}

export function checkTone(c: CheckState): 'busy' | 'ok' | 'warn' | 'fail' {
  if (c.state === 'busy') return 'busy';
  if (c.state === 'error') return 'fail';
  return c.result.status === 'operational' ? 'ok' : c.result.status === 'degraded' ? 'warn' : 'fail';
}

function statusText(r: CheckResult, t: (k: string) => string): string {
  return t(`pv.chk.${r.status}`);
}

/** One-line message for a toast or a tooltip, in CC Switch's wording. */
export function checkSentence(c: CheckState, name: string, t: (k: string, v?: Record<string, string | number>) => string): string {
  if (c.state === 'busy') return t('pv.chk.busy');
  if (c.state === 'error') return t('pv.chk.unreachable', { name, message: c.message });
  const r = c.result;
  if (r.status === 'failed') return t('pv.chk.unreachable', { name, message: r.message ?? (r.httpStatus ? `HTTP ${r.httpStatus}` : '') });
  return t(r.status === 'degraded' ? 'pv.chk.slow' : 'pv.chk.reachable', { name, ms: Math.round(r.latencyMs) });
}

/** Small status chip: dot + state + latency; `detail` adds first token, model and message. */
export function CheckChip({ c, detail, now }: { c: CheckState; detail?: boolean; now?: number }) {
  const t = useT();
  const tone = checkTone(c);
  if (c.state === 'busy')
    return (
      <span className="pv-chk busy" role="status">
        <span className="spinner" style={{ width: 11, height: 11 }} />
        <span>{t('pv.chk.busy')}</span>
      </span>
    );
  if (c.state === 'error')
    return (
      <span className={cx('pv-chk', tone, detail && 'detail')} role="status" title={c.message}>
        <span className="pv-chk-dot" />
        <span className="pv-chk-state">{t('pv.chk.failed')}</span>
        {detail ? <span className="pv-chk-msg ellipsis">{c.message}</span> : null}
      </span>
    );
  const r = c.result;
  const title = [r.message, r.model ? t('pv.chk.model', { model: r.model }) : '', now ? t('pv.chk.when', { when: relative(c.at, now) }) : ''].filter(Boolean).join('\n');
  return (
    <span key={c.at} className={cx('pv-chk', tone, detail && 'detail')} role="status" title={title}>
      <span className="pv-chk-dot" />
      <span className="pv-chk-state">{statusText(r, t)}</span>
      {r.status !== 'failed' || r.latencyMs ? <span className="pv-chk-ms tnum">{t('pv.chk.ms', { ms: Math.round(r.latencyMs) })}</span> : null}
      {detail && r.firstTokenMs !== undefined ? <span className="pv-chk-sub tnum">{t('pv.chk.firstToken', { ms: Math.round(r.firstTokenMs) })}</span> : null}
      {detail && r.model ? <span className="pv-chk-sub mono ellipsis">{r.model}</span> : null}
      {detail && r.retries ? <span className="pv-chk-sub">{t('pv.chk.retries', { n: r.retries })}</span> : null}
      {detail && r.message ? <span className="pv-chk-msg ellipsis">{r.message}</span> : null}
    </span>
  );
}
