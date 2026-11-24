import '../../i18n/views.ts';
import '../../styles/views.css';
import { ArrowUpRight, CalendarClock, CalendarDays, Check, CircleCheck, CircleX, Clock, Pencil, Play, Plus, Repeat, Shield, ShieldAlert, Sun, Trash2 } from 'lucide-react';
import { memo, useCallback, useEffect, useRef, useState } from 'react';
import type { Schedule, Workspace } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import { effortLabel, permLabel } from '../../i18n/core.ts';
import { useT } from '../../i18n/index.ts';
import { actions, reportError, useStore } from '../../store.ts';
import { Button, EmptyState, IconButton, Spinner, Switch, useNow } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { ModelTag, STAGGER_CAP, ViewShell, WorkspaceChip, absolute, attempt, describeTrigger, nextRunOf, putScheduleLocal, relative, useFirstPaint, useHostTimeZone, useLeaving } from './common.tsx';

const TRIGGER_ICON = { interval: Repeat, daily: Sun, weekly: CalendarDays, once: CalendarClock } as const;

export function PlansView() {
  const t = useT();
  const schedules = useStore((s) => s.schedules);
  const workspaces = useStore((s) => s.workspaces);
  const isMobile = useStore((s) => s.isMobile);
  const now = useNow(30_000);
  const first = useFirstPaint();
  const leave = useLeaving<Schedule>();

  // Deleted cards keep their place while they collapse.
  const list = [...schedules];
  for (const ghost of Object.values(leave.leaving)) if (!list.some((x) => x.id === ghost.id)) list.push(ghost);
  list.sort((a, b) => a.createdAt - b.createdAt);

  const create = () => actions.modal({ type: 'schedule' });
  const { begin, end, cancel } = leave;
  const remove = useCallback(
    (s: Schedule) =>
      actions.confirm({
        title: t('plans.delete'),
        message: t('plans.deleteConfirm', { name: s.name }),
        confirmLabel: t('common.delete'),
        danger: true,
        onConfirm: () => {
          begin(s);
          void attempt(() => api.deleteSchedule(s.id)).then((ok) => {
            if (!ok) return cancel(s.id);
            useStore.setState((st) => ({ schedules: st.schedules.filter((x) => x.id !== s.id) }));
            end(s.id);
          });
        },
      }),
    [t, begin, end, cancel],
  );

  return (
    <ViewShell
      title={t('plans.title')}
      actions={
        list.length ? (
          isMobile ? (
            <IconButton icon={Plus} size="lg" label={t('plans.new')} onClick={create} />
          ) : (
            <Button size="sm" variant="primary" icon={Plus} onClick={create}>
              {t('plans.new')}
            </Button>
          )
        ) : null
      }
    >
      {!list.length ? (
        <EmptyState icon={CalendarClock} title={t('plans.emptyTitle')} text={t('plans.emptyText')}>
          <Button variant="primary" icon={Plus} onClick={create} className="vw-empty-btn">
            {t('plans.new')}
          </Button>
        </EmptyState>
      ) : (
        <>
          <div className="pl-list">
            {list.map((s, i) => (
              <PlanCard key={s.id} s={s} ws={workspaces.find((w) => w.id === s.workspaceId)} now={now} leaving={!!leave.leaving[s.id]} stagger={first ? Math.min(i, STAGGER_CAP) : -1} onDelete={remove} />
            ))}
          </div>
          <p className="pl-footnote">{t('plans.footer')}</p>
        </>
      )}
    </ViewShell>
  );
}

const PlanCard = memo(function PlanCard(props: { s: Schedule; ws: Workspace | undefined; now: number; leaving: boolean; stagger: number; onDelete: (s: Schedule) => void }) {
  const t = useT();
  const { s, now } = props;
  const lastSessionOpen = useStore((st) => !!(s.lastSessionId && st.sessions[s.lastSessionId]));
  // Timetables run on the host's clock.
  const tz = useHostTimeZone();
  const [runState, setRunState] = useState<'idle' | 'busy' | 'done'>('idle');
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const Icon = TRIGGER_ICON[s.trigger.type];

  const setEnabled = async (enabled: boolean) => {
    // Optimistic, with the next run computed locally until the server answers.
    putScheduleLocal({ ...s, enabled, nextRunAt: enabled ? nextRunOf(s.trigger, s.lastRunAt, Date.now(), tz) : undefined });
    try {
      putScheduleLocal(await api.updateSchedule(s.id, { enabled }));
    } catch (e) {
      putScheduleLocal(s);
      reportError(e);
    }
  };

  const runNow = async () => {
    setRunState('busy');
    // Keep the spinner up long enough to be read as feedback, even when the host is quick.
    const [ok] = await Promise.all([attempt(() => api.runSchedule(s.id)), new Promise((r) => window.setTimeout(r, 450))]);
    if (!ok) return setRunState('idle');
    setRunState('done');
    timer.current = window.setTimeout(() => setRunState('idle'), 1900);
  };

  const nextText = !s.enabled ? t('plans.paused') : s.nextRunAt ? t('plans.next', { when: relative(s.nextRunAt, now, 'future') }) : t('plans.noNext');
  const status = s.lastStatus ?? 'completed';
  const full = s.permissionMode === 'full';

  return (
    <div className={cx('vw-collapse pl-wrap', props.leaving && 'leaving')} aria-hidden={props.leaving || undefined}>
      <article className={cx('pl-card vw-stagger', !s.enabled && 'off')} style={props.stagger >= 0 ? ({ '--i': props.stagger } as React.CSSProperties) : undefined}>
        <div className="pl-tile">
          <Icon size={16} strokeWidth={1.8} />
        </div>
        <div className="pl-body">
          <div className="pl-top">
            <div className="pl-titles">
              <h3 className="pl-name">{s.name}</h3>
              <div className="pl-trigger">{describeTrigger(s.trigger, tz)}</div>
            </div>
            <Switch checked={s.enabled} onChange={(v) => void setEnabled(v)} label={t('plans.enable')} />
          </div>

          <div className="pl-meta pl-dim">
            <WorkspaceChip ws={props.ws} />
            {s.model ? <ModelTag model={s.model} extra={s.effort ? <span className="pl-effort">{effortLabel(s.effort)}</span> : null} /> : <span className="vw-model">{t('plans.defaultModel')}</span>}
            <span className={cx('pl-perm', full && 'full')}>
              {full ? <ShieldAlert size={12} strokeWidth={1.9} /> : <Shield size={12} strokeWidth={1.9} />}
              {permLabel(s.permissionMode)}
            </span>
          </div>

          <p className="pl-prompt pl-dim" title={s.prompt}>
            {s.prompt}
          </p>

          <div className="pl-foot">
            <div className="pl-status">
              <span key={s.enabled ? `n${s.nextRunAt ?? 'x'}` : 'paused'} className={cx('pl-next vw-swap', !s.enabled && 'paused')} title={s.enabled && s.nextRunAt ? absolute(s.nextRunAt) : undefined}>
                <Clock size={12.5} strokeWidth={1.9} />
                {nextText}
              </span>
              {s.lastRunAt ? (
                <span key={`${status}${s.lastRunAt}`} className={cx('pl-last vw-swap', status)} title={t('plans.lastAt', { when: absolute(s.lastRunAt) })}>
                  {status === 'running' ? <Spinner size={11} /> : status === 'failed' ? <CircleX size={12.5} strokeWidth={1.9} /> : <CircleCheck size={12.5} strokeWidth={1.9} />}
                  <span className="pl-last-label">{t(`plans.status.${status}`)}</span>
                  <span className="dimmer">· {relative(s.lastRunAt, now, 'past')}</span>
                </span>
              ) : (
                <span className="pl-last dimmer">{t('plans.never')}</span>
              )}
              {lastSessionOpen ? (
                <button type="button" className="vw-link" onClick={() => void actions.openSession(s.lastSessionId!)}>
                  {t('plans.openLast')}
                  <ArrowUpRight size={12} strokeWidth={2} />
                </button>
              ) : null}
            </div>
            <div className="pl-actions">
              <button type="button" className={cx('btn sm pl-run', runState)} onClick={() => void runNow()} disabled={runState !== 'idle'} aria-live="polite">
                <span className="pl-run-icon">{runState === 'busy' ? <Spinner size={12} /> : runState === 'done' ? <Check key="ok" size={13} strokeWidth={2.4} className="pl-ok" /> : <Play size={12} strokeWidth={2} />}</span>
                <span key={runState === 'done' ? 'done' : 'run'} className="vw-swap">
                  {runState === 'done' ? t('plans.started') : t('plans.runNow')}
                </span>
              </button>
              <IconButton icon={Pencil} size="sm" label={t('common.edit')} onClick={() => actions.modal({ type: 'schedule', scheduleId: s.id })} />
              <IconButton icon={Trash2} size="sm" label={t('plans.delete')} onClick={() => props.onDelete(s)} className="pl-del" />
            </div>
          </div>
        </div>
      </article>
    </div>
  );
});
