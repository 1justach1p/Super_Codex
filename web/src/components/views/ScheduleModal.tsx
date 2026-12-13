import '../../i18n/views.ts';
import '../../styles/views.css';
import { CalendarClock, Info, TriangleAlert } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { ID, PermissionMode, Schedule } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import { effortLabel, permLabel } from '../../i18n/core.ts';
import { useT } from '../../i18n/index.ts';
import { actions, activeWorkspaceId, allModels, projectOf, reportError, resolveModel, toast, topWorkspaces, useProviderHints, useStore } from '../../store.ts';
import type { ModelChoice } from '../../store.ts';
import { Button, Collapse, EmptyState, Field, Modal, Segmented, Switch } from '../../ui.tsx';
import { cx, modelLabel, providerName } from '../../util.ts';
import { describeTrigger, nextRunOf, parseHHMM, putScheduleLocal, relative, shortDateTime, useHostTimeZone, weekOrder, weekdayName, zonedParts, zonedTime } from './common.tsx';

type TriggerType = Schedule['trigger']['type'];
type Unit = 'minutes' | 'hours';
const MODES: PermissionMode[] = ['readonly', 'ask', 'auto', 'full'];
const MAX_MINUTES = 60 * 24 * 31;

interface Form {
  name: string;
  workspaceId: ID;
  prompt: string;
  /** `''` = default model, else `providerId|modelId`. */
  model: string;
  effort: string;
  permissionMode: PermissionMode;
  type: TriggerType;
  every: string;
  unit: Unit;
  time: string;
  days: number[];
  /** `YYYY-MM-DDTHH:MM` on the host's clock (this device's when unknown), as used by `<input type="datetime-local">`. */
  at: string;
  enabled: boolean;
}

type Errors = Partial<Record<'workspace' | 'prompt' | 'trigger', string>>;

const pad = (n: number) => String(n).padStart(2, '0');
/** `ts` as a datetime-local value on the clock of `tz` (this device's when undefined). */
function toLocalInput(ts: number, tz?: string): string {
  const p = zonedParts(ts, tz);
  return `${p.y}-${pad(p.mo + 1)}-${pad(p.d)}T${pad(p.h)}:${pad(p.mi)}`;
}
/** A datetime-local value read on the clock of `tz`; NaN when it is not one. */
function fromLocalInput(v: string, tz?: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v);
  return m ? zonedTime(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), tz) : NaN;
}
const refKey = (r: { providerId: ID; modelId: string } | null | undefined) => (r ? `${r.providerId}|${r.modelId}` : '');
function parseRef(v: string) {
  const i = v.indexOf('|');
  return i > 0 ? { providerId: v.slice(0, i), modelId: v.slice(i + 1) } : null;
}

function initialForm(s: Schedule | undefined, defaultWs: ID, tz?: string): Form {
  // Dates and weekdays are the host's: that is the clock the timetable runs on.
  const today = zonedParts(Date.now(), tz);
  const tomorrow = zonedTime(today.y, today.mo, today.d + 1, 9, 0, tz);
  const base: Form = {
    name: '',
    workspaceId: defaultWs,
    prompt: '',
    model: '',
    effort: '',
    permissionMode: 'auto',
    type: 'daily',
    every: '1',
    unit: 'hours',
    time: '09:00',
    days: [today.wd],
    at: toLocalInput(tomorrow, tz),
    enabled: true,
  };
  if (!s) return base;
  const tr = s.trigger;
  const f: Form = { ...base, name: s.name, workspaceId: s.workspaceId, prompt: s.prompt, model: refKey(s.model), effort: s.effort ?? '', permissionMode: s.permissionMode, type: tr.type, enabled: s.enabled };
  if (tr.type === 'interval') {
    const hours = tr.minutes % 60 === 0;
    f.unit = hours ? 'hours' : 'minutes';
    f.every = String(hours ? tr.minutes / 60 : tr.minutes);
  } else if (tr.type === 'daily') f.time = tr.time;
  else if (tr.type === 'weekly') {
    f.time = tr.time;
    f.days = [...tr.days];
  } else f.at = toLocalInput(tr.at, tz);
  return f;
}

/** The trigger described by the form, or an error message key. */
function buildTrigger(f: Form, tz?: string): Schedule['trigger'] | { error: string } {
  switch (f.type) {
    case 'interval': {
      const n = Number(f.every);
      if (!/^\d+$/.test(f.every.trim()) || !Number.isInteger(n) || n < 1) return { error: 'schedule.err.interval' };
      return { type: 'interval', minutes: Math.min(MAX_MINUTES, f.unit === 'hours' ? n * 60 : n) };
    }
    case 'daily':
      return parseHHMM(f.time) ? { type: 'daily', time: f.time } : { error: 'schedule.err.time' };
    case 'weekly':
      if (!parseHHMM(f.time)) return { error: 'schedule.err.time' };
      if (!f.days.length) return { error: 'schedule.err.days' };
      return { type: 'weekly', days: [...f.days].sort(), time: f.time };
    case 'once': {
      const at = f.at ? fromLocalInput(f.at, tz) : NaN;
      return Number.isFinite(at) ? { type: 'once', at } : { error: 'schedule.err.once' };
    }
  }
}

export function ScheduleModal() {
  const modal = useStore((s) => s.modal);
  if (modal?.type !== 'schedule') return null;
  return <ScheduleEditor key={modal.scheduleId ?? 'new'} scheduleId={modal.scheduleId} />;
}

function ScheduleEditor({ scheduleId }: { scheduleId?: ID }) {
  const t = useT();
  const existing = useStore((s) => (scheduleId ? s.schedules.find((x) => x.id === scheduleId) : undefined));
  const allWorkspaces = useStore((s) => s.workspaces);
  // Worktrees are not projects of their own.
  const workspaces = useMemo(() => topWorkspaces(allWorkspaces), [allWorkspaces]);
  const providers = useStore((s) => s.providers);
  const defaultModel = useStore((s) => s.settings?.defaultModel ?? null);
  // Not `useModels()`: its selector builds new objects on every call, which never settles.
  const models = useMemo(() => allModels(providers), [providers]);
  const hints = useProviderHints();
  const close = () => actions.modal(null);
  // Timetables run on the host's clock; this device's zone stands in until the server says.
  const hostTz = useHostTimeZone();

  const [form, setForm] = useState<Form>(() => {
    const st = useStore.getState();
    return initialForm(existing, projectOf(st.workspaces, activeWorkspaceId(st))?.id ?? topWorkspaces(st.workspaces)[0]?.id ?? '', hostTz);
  });
  const [original] = useState(form);
  const [errors, setErrors] = useState<Errors>({});
  const [busy, setBusy] = useState(false);
  // Enter / Ctrl+Enter submit the form even while the Save button is disabled: one request at a time.
  const savingRef = useRef(false);
  const wsRef = useRef<HTMLSelectElement>(null);
  const promptRef = useRef<HTMLTextAreaElement>(null);
  const whenRef = useRef<HTMLDivElement>(null);

  const set = <K extends keyof Form>(k: K, v: Form[K], clears?: keyof Errors) => {
    setForm((f) => ({ ...f, [k]: v }));
    if (clears && errors[clears]) setErrors((e) => ({ ...e, [clears]: undefined }));
  };

  // Models grouped by provider; a saved model that is no longer offered stays selectable.
  const groups = useMemo(() => {
    const out: { id: ID; name: string; items: ModelChoice[] }[] = [];
    for (const m of models) {
      const last = out[out.length - 1];
      if (last?.id === m.provider.id) last.items.push(m);
      else out.push({ id: m.provider.id, name: m.provider.name, items: [m] });
    }
    return out;
  }, [models]);
  const chosen = models.find((m) => refKey(m.ref) === form.model);
  const orphan = form.model && !chosen ? parseRef(form.model) : null;
  const efforts = chosen?.model.efforts ?? [];
  const defaultLabel = (() => {
    const mc = resolveModel(providers, defaultModel);
    return mc ? modelLabel(mc.model, mc.ref.modelId) : '';
  })();

  const trig = buildTrigger(form, hostTz);
  const valid = !('error' in trig);
  // The scheduler keeps the previous run as the interval anchor, even after edits.
  const rearmed = valid && trig.type === 'once' && (existing?.trigger.type !== 'once' || existing.trigger.at !== trig.at);
  const next = valid ? nextRunOf(trig, rearmed ? undefined : existing?.lastRunAt, Date.now(), hostTz) : undefined;
  // Times entered here are read on the host's clock; name that zone (this device's when the host's is unknown).
  const wallClock = !('error' in trig) && trig.type !== 'interval';
  const shownTz = hostTz ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';

  const validate = (): Errors => {
    const e: Errors = {};
    if (!form.workspaceId || !workspaces.some((w) => w.id === form.workspaceId)) e.workspace = t('schedule.err.workspace');
    if (!form.prompt.trim()) e.prompt = t('schedule.err.prompt');
    if ('error' in trig) e.trigger = t(trig.error);
    // A one-off in the past is only refused when it was set (or changed) here.
    else if (trig.type === 'once' && trig.at <= Date.now() && (!existing || form.at !== original.at || original.type !== 'once')) e.trigger = t('schedule.err.once');
    return e;
  };

  const save = async () => {
    if (savingRef.current) return;
    const e = validate();
    setErrors(e);
    if (e.workspace) return wsRef.current?.focus();
    if (e.prompt) return promptRef.current?.focus();
    if (e.trigger) return whenRef.current?.querySelector<HTMLElement>('input, button.on')?.focus();
    if ('error' in trig) return;
    const prompt = form.prompt.trim();
    const payload: Partial<Schedule> = {
      // The server names an unnamed task after the prompt on creation; do the same on edits.
      name: form.name.trim() || prompt.split('\n')[0].slice(0, 60),
      workspaceId: form.workspaceId,
      prompt,
      model: parseRef(form.model),
      effort: chosen && form.effort && efforts.includes(form.effort) ? form.effort : orphan ? form.effort || null : null,
      permissionMode: form.permissionMode,
      enabled: form.enabled,
      trigger: trig,
    };
    savingRef.current = true;
    setBusy(true);
    try {
      const out = existing ? await api.updateSchedule(existing.id, payload) : await api.createSchedule(payload);
      putScheduleLocal(out);
      toast(t(existing ? 'schedule.saved' : 'schedule.created'), 'success', 2600);
      close();
    } catch (err) {
      reportError(err);
      savingRef.current = false;
      setBusy(false);
    }
  };

  if (scheduleId && !existing)
    return (
      <Modal title={t('schedule.editTitle')} onClose={close} width={420} footer={<Button onClick={close}>{t('common.close')}</Button>}>
        <EmptyState icon={CalendarClock} text={t('schedule.err.missing')} />
      </Modal>
    );

  const order = weekOrder();
  const toggleDay = (d: number) => set('days', form.days.includes(d) ? form.days.filter((x) => x !== d) : [...form.days, d], 'trigger');

  return (
    <Modal
      title={existing ? t('schedule.editTitle') : t('schedule.newTitle')}
      onClose={close}
      width={600}
      className="sch-modal"
      dismissable={!busy}
      footer={
        <>
          <label className="sch-enabled">
            <Switch checked={form.enabled} onChange={(v) => set('enabled', v)} label={t('schedule.enabled')} />
            <span>{t('schedule.enabled')}</span>
          </label>
          <Button onClick={close} disabled={busy}>
            {t('common.cancel')}
          </Button>
          <Button variant="primary" busy={busy} onClick={() => void save()}>
            {existing ? t('common.save') : t('schedule.create')}
          </Button>
        </>
      }
    >
      <form
        className="sch-form"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            void save();
          }
        }}
      >
        {!workspaces.length ? (
          <div className="sch-note warn">
            <TriangleAlert size={14} strokeWidth={1.9} />
            <span>{t('schedule.noWorkspaces')}</span>
          </div>
        ) : null}

        <Field label={t('schedule.name')}>
          <input className="input" value={form.name} placeholder={t('schedule.namePlaceholder')} maxLength={120} onChange={(e) => set('name', e.target.value)} autoFocus={!useStore.getState().isMobile} />
        </Field>

        <Field label={t('schedule.prompt')} hint={errors.prompt ? undefined : t('schedule.promptHint')}>
          <textarea
            ref={promptRef}
            className={cx('textarea', errors.prompt && 'invalid')}
            rows={4}
            value={form.prompt}
            placeholder={t('schedule.promptPlaceholder')}
            onChange={(e) => set('prompt', e.target.value, 'prompt')}
            aria-invalid={!!errors.prompt}
          />
          <FieldError text={errors.prompt} />
        </Field>

        <div className="sch-grid">
          <Field label={t('schedule.workspace')}>
            <select ref={wsRef} className={cx('select', errors.workspace && 'invalid')} value={form.workspaceId} onChange={(e) => set('workspaceId', e.target.value, 'workspace')} aria-invalid={!!errors.workspace}>
              {!workspaces.some((w) => w.id === form.workspaceId) ? (
                <option value="" disabled>
                  {t('schedule.workspacePick')}
                </option>
              ) : null}
              {workspaces.map((w) => (
                <option key={w.id} value={w.id}>
                  {w.name}
                </option>
              ))}
            </select>
            <FieldError text={errors.workspace} />
          </Field>
          <Field label={t('schedule.model')}>
            <select
              className="select"
              value={form.model}
              onChange={(e) => {
                const v = e.target.value;
                const m = models.find((x) => refKey(x.ref) === v);
                setForm((f) => ({ ...f, model: v, effort: m?.model.efforts?.includes(f.effort) ? f.effort : '' }));
              }}
            >
              <option value="">{defaultLabel ? `${t('schedule.defaultModel')} · ${defaultLabel}` : t('schedule.defaultModel')}</option>
              {groups.map((g) => (
                <optgroup key={g.id} label={providerName(g, hints)}>
                  {g.items.map((m) => (
                    <option key={m.model.id} value={refKey(m.ref)}>
                      {modelLabel(m.model)}
                    </option>
                  ))}
                </optgroup>
              ))}
              {orphan ? <option value={form.model}>{t('schedule.unavailable', { id: orphan.modelId })}</option> : null}
            </select>
          </Field>
        </div>

        <Collapse open={efforts.length > 0}>
          <Field label={t('composer.effort')}>
            <div className="sch-seg">
              <Segmented<string> value={efforts.includes(form.effort) ? form.effort : ''} onChange={(v) => set('effort', v)} options={[{ value: '', label: t('schedule.effortDefault') }, ...efforts.map((e) => ({ value: e, label: effortLabel(e) }))]} />
            </div>
          </Field>
        </Collapse>

        <Field label={t('composer.permission')} hint={t(`perm.desc.${form.permissionMode}`)}>
          <div className="sch-seg">
            <Segmented<PermissionMode> value={form.permissionMode} onChange={(v) => set('permissionMode', v)} options={MODES.map((m) => ({ value: m, label: permLabel(m) }))} />
          </div>
        </Field>
        <Collapse open={form.permissionMode === 'full'}>
          <Note kind="warn">{t('schedule.fullWarn')}</Note>
        </Collapse>
        <Collapse open={form.permissionMode === 'ask' || form.permissionMode === 'readonly'}>
          <Note kind="info">{t('schedule.askHint')}</Note>
        </Collapse>

        <Field label={t('schedule.when')}>
          <div ref={whenRef} className={cx('sch-when', errors.trigger && 'invalid')}>
            <div className="sch-seg">
              <Segmented<TriggerType>
                value={form.type}
                onChange={(v) => set('type', v, 'trigger')}
                options={(['interval', 'daily', 'weekly', 'once'] as const).map((v) => ({ value: v, label: t(`schedule.type.${v}`) }))}
              />
            </div>
            <div key={form.type} className="sch-trigger">
              {form.type === 'interval' ? (
                <div className="sch-inline">
                  <span className="sch-word">{t('schedule.every')}</span>
                  <input className="input sch-num tnum" type="number" inputMode="numeric" min={1} step={1} value={form.every} onChange={(e) => set('every', e.target.value, 'trigger')} aria-label={t('schedule.every')} />
                  <select className="select sch-unit" value={form.unit} onChange={(e) => set('unit', e.target.value as Unit, 'trigger')}>
                    <option value="minutes">{t('schedule.unit.minutes')}</option>
                    <option value="hours">{t('schedule.unit.hours')}</option>
                  </select>
                </div>
              ) : form.type === 'once' ? (
                <label className="sch-inline">
                  <span className="sch-word">{t('schedule.dateTime')}</span>
                  <input className="input sch-dt tnum" type="datetime-local" value={form.at} min={toLocalInput(Date.now(), hostTz)} onChange={(e) => set('at', e.target.value, 'trigger')} />
                </label>
              ) : (
                <>
                  {form.type === 'weekly' ? (
                    <div className="sch-days" role="group" aria-label={t('schedule.days')}>
                      {order.map((d) => {
                        const on = form.days.includes(d);
                        return (
                          <button key={d} type="button" className={cx('sch-day', on && 'on')} aria-pressed={on} title={weekdayName(d, 'long')} onClick={() => toggleDay(d)}>
                            {weekdayName(d, 'short')}
                          </button>
                        );
                      })}
                    </div>
                  ) : null}
                  <label className="sch-inline">
                    <span className="sch-word">{t('schedule.at')}</span>
                    <input className="input sch-time tnum" type="time" value={form.time} onChange={(e) => set('time', e.target.value, 'trigger')} />
                  </label>
                </>
              )}
            </div>
            <div className="sch-preview" aria-live="polite">
              {errors.trigger ? (
                <FieldError text={errors.trigger} />
              ) : valid ? (
                <span key={`${describeTrigger(trig, hostTz)}|${next ?? ''}`} className="vw-swap sch-preview-text" title={wallClock && shownTz ? t(hostTz ? 'schedule.tzHost' : 'schedule.tzHint', { tz: shownTz }) : undefined}>
                  <CalendarClock size={13} strokeWidth={1.9} />
                  <span>
                    <strong>{describeTrigger(trig, hostTz)}</strong>
                    <span className="dimmer"> · {next ? t('schedule.preview', { when: `${shortDateTime(next, hostTz)} (${relative(next, Date.now(), 'future')})` }) : t('schedule.previewNone')}</span>
                    {wallClock && shownTz ? <span className="dimmer"> · {shownTz}</span> : null}
                  </span>
                </span>
              ) : null}
            </div>
          </div>
        </Field>
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function FieldError({ text }: { text?: string }) {
  return text ? (
    <span className="sch-err" role="alert">
      {text}
    </span>
  ) : null;
}

function Note({ kind, children }: { kind: 'warn' | 'info'; children: ReactNode }) {
  const I = kind === 'warn' ? TriangleAlert : Info;
  return (
    <div className={cx('sch-note', kind)}>
      <I size={14} strokeWidth={1.9} />
      <span>{children}</span>
    </div>
  );
}
