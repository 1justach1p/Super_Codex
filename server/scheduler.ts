import type { ID, Schedule } from '../shared/types.ts';
import type { SchedulerControl } from './api.ts';
import { dataDir } from './paths.ts';
import type { Runtime } from './runtime.ts';
import { HttpError, debounce, errMessage, newId, now, readJsonSync, writeFileAtomic } from './util.ts';

function atTime(base: Date, hhmm: string): Date {
  // Defaults cover a missing part (`"9"`, `""`): destructuring an absent entry would give NaN and an invalid date.
  const [h = 0, m = 0] = String(hhmm ?? '').split(':').map((x) => Number(x) || 0);
  const d = new Date(base);
  d.setHours(Math.min(23, Math.max(0, h)), Math.min(59, Math.max(0, m)), 0, 0);
  return d;
}

/** Next firing time strictly after `from`, or undefined when the task will not run again. */
export function nextRun(s: Pick<Schedule, 'trigger' | 'lastRunAt'>, from = now()): number | undefined {
  const t = s.trigger;
  switch (t.type) {
    case 'interval': {
      const step = Math.max(1, t.minutes) * 60_000;
      return (s.lastRunAt ?? from) + step > from ? (s.lastRunAt ?? from) + step : from + step;
    }
    case 'daily': {
      const d = atTime(new Date(from), t.time);
      if (d.getTime() <= from) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
    case 'weekly': {
      if (!t.days.length) return undefined;
      for (let i = 0; i < 8; i++) {
        // By calendar day, not by 24 hours: a day of 23 hours (summer time) would skip one.
        const day = new Date(from);
        day.setDate(day.getDate() + i);
        const d = atTime(day, t.time);
        if (t.days.includes(d.getDay()) && d.getTime() > from) return d.getTime();
      }
      return undefined;
    }
    case 'once':
      return t.at > from && !s.lastRunAt ? t.at : undefined;
  }
}

/** Runs saved prompts on a timetable; each run opens a new session in its workspace. */
export class Scheduler implements SchedulerControl {
  private schedules: Schedule[] = [];
  private readonly runtime: Runtime;
  private timer: NodeJS.Timeout | undefined;
  private watching = new Map<ID, ID>(); // threadId → scheduleId
  private save = debounce(() => writeFileAtomic(dataDir('schedules.json'), JSON.stringify({ schedules: this.schedules }, null, 1)), 200);

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  start(): void {
    this.schedules = readJsonSync<{ schedules: Schedule[] }>(dataDir('schedules.json'), { schedules: [] }).schedules ?? [];
    for (const s of this.schedules) {
      if (s.lastStatus === 'running') s.lastStatus = 'failed';
      s.nextRunAt = s.enabled ? nextRun(s) : undefined;
    }
    this.runtime.store.bus.on((ev) => {
      // A run's conversation deleted while it ran never reports back: without this the task
      // would stay "running", and a running task is never started again.
      const gone = ev.t === 'thread' && ev.op === 'del' ? { ids: [ev.thread.id], session: ev.thread.sessionId } : ev.t === 'session' && ev.op === 'del' ? { ids: ev.session.threadIds, session: ev.session.id } : undefined;
      for (const id of gone?.ids ?? []) {
        const sid = this.watching.get(id);
        if (!sid) continue;
        this.watching.delete(id);
        const s = this.schedules.find((x) => x.id === sid);
        // (Only the latest run says how the task is doing.)
        if (s?.lastStatus === 'running' && s.lastSessionId === gone!.session) {
          s.lastStatus = 'failed';
          this.changed();
        }
      }
      if (ev.t !== 'thread' || ev.op !== 'put') return;
      const sid = this.watching.get(ev.thread.id);
      if (!sid || ev.thread.status === 'running' || ev.thread.status === 'waiting') return;
      this.watching.delete(ev.thread.id);
      const s = this.schedules.find((x) => x.id === sid);
      if (s) {
        s.lastStatus = ev.thread.status === 'error' ? 'failed' : 'completed';
        this.changed();
      }
    });
    this.timer = setInterval(() => this.tick(), 20_000);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private changed(): void {
    this.save();
    this.runtime.store.bus.emit({ t: 'schedules', schedules: this.list() });
  }

  private tick(): void {
    const t = now();
    for (const s of this.schedules) {
      if (!s.enabled || !s.nextRunAt || s.nextRunAt > t || s.lastStatus === 'running') continue;
      void this.fire(s).catch((e) => console.error('[scheduler]', errMessage(e)));
    }
  }

  private async fire(s: Schedule): Promise<void> {
    const store = this.runtime.store;
    s.lastRunAt = now();
    s.nextRunAt = s.enabled ? nextRun(s) : undefined;
    if (!store.workspaces.has(s.workspaceId)) {
      s.lastStatus = 'failed';
      this.changed();
      return;
    }
    const { session, thread } = this.runtime.createSession(s.workspaceId, { title: s.name, model: s.model, effort: s.effort, permissionMode: s.permissionMode, scheduleId: s.id });
    s.lastSessionId = session.id;
    s.lastStatus = 'running';
    this.watching.set(thread.id, s.id);
    this.changed();
    await this.runtime.sendMessage(thread.id, { text: s.prompt });
  }

  list(): Schedule[] {
    return [...this.schedules].sort((a, b) => a.createdAt - b.createdAt);
  }

  create(input: Partial<Schedule>): Schedule {
    if (!input.workspaceId || !this.runtime.store.workspaces.has(input.workspaceId)) throw new HttpError(400, 'A workspace is required');
    if (!input.prompt?.trim()) throw new HttpError(400, 'A prompt is required');
    const s: Schedule = {
      id: newId('sc'),
      name: (input.name ?? '').trim() || input.prompt.trim().split('\n')[0].slice(0, 60),
      workspaceId: input.workspaceId,
      prompt: input.prompt.trim(),
      model: input.model ?? null,
      effort: input.effort ?? null,
      permissionMode: input.permissionMode ?? 'auto',
      enabled: input.enabled ?? true,
      trigger: input.trigger ?? { type: 'daily', time: '09:00' },
      createdAt: now(),
    };
    s.nextRunAt = s.enabled ? nextRun(s) : undefined;
    this.schedules.push(s);
    this.changed();
    return s;
  }

  update(id: string, patch: Partial<Schedule>): Schedule {
    const s = this.schedules.find((x) => x.id === id);
    if (!s) throw new HttpError(404, 'Schedule not found');
    // A one-off task that already ran is re-armed when it is given a new time.
    if (patch.trigger?.type === 'once' && (s.trigger.type !== 'once' || s.trigger.at !== patch.trigger.at)) s.lastRunAt = undefined;
    for (const k of ['name', 'workspaceId', 'prompt', 'model', 'effort', 'permissionMode', 'enabled', 'trigger'] as const) {
      if (patch[k] !== undefined) (s as unknown as Record<string, unknown>)[k] = patch[k];
    }
    s.nextRunAt = s.enabled ? nextRun(s) : undefined;
    this.changed();
    return s;
  }

  remove(id: string): void {
    this.schedules = this.schedules.filter((x) => x.id !== id);
    this.changed();
  }

  async runNow(id: string): Promise<void> {
    const s = this.schedules.find((x) => x.id === id);
    if (!s) throw new HttpError(404, 'Schedule not found');
    await this.fire(s);
  }
}
