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

const MISSED_RUN_WINDOW = 24 * 3600_000;
const PERMISSION_MODES = new Set(['readonly', 'ask', 'auto', 'full']);

function checkPermissionMode(mode: unknown): void {
  if (!PERMISSION_MODES.has(String(mode))) throw new HttpError(400, 'Unknown permission mode');
}

/** A trigger as the client sends it: a known type with the fields that type needs. */
function checkTrigger(t: unknown): void {
  const x = (t && typeof t === 'object' ? t : {}) as Record<string, unknown>;
  const time = (v: unknown) => typeof v === 'string' && /^\d{1,2}:\d{2}$/.test(v);
  const ok =
    x.type === 'interval' ? typeof x.minutes === 'number' && Number.isFinite(x.minutes) && x.minutes >= 1
    : x.type === 'daily' ? time(x.time)
    : x.type === 'weekly' ? time(x.time) && Array.isArray(x.days) && x.days.every((d) => Number.isInteger(d) && (d as number) >= 0 && (d as number) <= 6)
    : x.type === 'once' ? typeof x.at === 'number' && Number.isFinite(x.at)
    : false;
  if (!ok) throw new HttpError(400, 'Invalid schedule trigger');
}

/** Runs saved prompts on a timetable; each run opens a new session in its workspace. */
export class Scheduler implements SchedulerControl {
  private schedules: Schedule[] = [];
  private readonly runtime: Runtime;
  private timer: NodeJS.Timeout | undefined;
  private unsubscribe?: () => void;
  private watching = new Map<ID, ID>(); // threadId → scheduleId
  private save = debounce(() => writeFileAtomic(dataDir('schedules.json'), JSON.stringify({ schedules: this.schedules }, null, 1)), 200);

  constructor(runtime: Runtime) {
    this.runtime = runtime;
  }

  start(): void {
    this.schedules = readJsonSync<{ schedules: Schedule[] }>(dataDir('schedules.json'), { schedules: [] }).schedules ?? [];
    const t = now();
    for (const s of this.schedules) {
      if (s.lastStatus === 'running') s.lastStatus = 'failed';
      // A run that fell due while the app was closed happens once, on the first tick — when it
      // was missed by less than a day; older ones are skipped rather than surprising the user.
      const missed = s.enabled && !!s.nextRunAt && s.nextRunAt <= t && t - s.nextRunAt < MISSED_RUN_WINDOW;
      if (!missed) s.nextRunAt = s.enabled ? nextRun(s) : undefined;
    }
    this.unsubscribe = this.runtime.store.bus.on((ev) => {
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
      // /goal publishes an idle thread at creation and between continuations. These
      // are still the same run, not permission for an interval to start another one.
      const goal = ev.thread.goal;
      if (goal?.status === 'active' && ev.thread.status !== 'error') return;
      this.watching.delete(ev.thread.id);
      const s = this.schedules.find((x) => x.id === sid);
      if (s && s.lastSessionId === ev.thread.sessionId) {
        s.lastStatus = ev.thread.status === 'error' || (goal && goal.status !== 'complete') ? 'failed' : 'completed';
        this.changed();
      }
    });
    this.timer = setInterval(() => this.tick(), 20_000);
    this.timer.unref();
  }

  stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.unsubscribe?.();
    this.watching.clear();
    return this.save.flush();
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

  private async fire(s: Schedule, manual = false): Promise<void> {
    const store = this.runtime.store;
    const at = now();
    // lastRunAt also disarms a one-shot. A manual preview must leave a pending
    // occurrence intact, including one that fell due just before the next tick.
    if (!(manual && s.trigger.type === 'once' && (s.nextRunAt !== undefined || s.trigger.at > at))) {
      s.lastRunAt = at;
      s.nextRunAt = s.enabled ? nextRun(s, at) : undefined;
    }
    if (!store.workspaces.has(s.workspaceId)) {
      s.lastStatus = 'failed';
      this.changed();
      return;
    }
    let threadId: ID | undefined;
    try {
      const { session, thread } = this.runtime.createSession(s.workspaceId, { title: s.name, model: s.model, effort: s.effort, permissionMode: s.permissionMode, scheduleId: s.id });
      threadId = thread.id;
      s.lastSessionId = session.id;
      s.lastStatus = 'running';
      this.watching.set(thread.id, s.id);
      this.changed();
      await this.runtime.sendMessage(thread.id, { text: s.prompt });
    } catch (e) {
      if (threadId) this.watching.delete(threadId);
      s.lastStatus = 'failed';
      this.changed();
      throw e;
    }
  }

  list(): Schedule[] {
    return [...this.schedules].sort((a, b) => a.createdAt - b.createdAt);
  }

  create(input: Partial<Schedule>): Schedule {
    if (!input.workspaceId || !this.runtime.store.workspaces.has(input.workspaceId)) throw new HttpError(400, 'A workspace is required');
    if (!input.prompt?.trim()) throw new HttpError(400, 'A prompt is required');
    if (input.trigger !== undefined) checkTrigger(input.trigger);
    if (input.permissionMode !== undefined) checkPermissionMode(input.permissionMode);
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
    // Validate everything before touching the record (as `create` does).
    if (patch.workspaceId !== undefined && !this.runtime.store.workspaces.has(patch.workspaceId)) throw new HttpError(400, 'A workspace is required');
    if (patch.prompt !== undefined && !String(patch.prompt).trim()) throw new HttpError(400, 'A prompt is required');
    if (patch.trigger !== undefined) checkTrigger(patch.trigger);
    if (patch.permissionMode !== undefined) checkPermissionMode(patch.permissionMode);
    // A one-off task that already ran is re-armed when it is given a new time.
    if (patch.trigger?.type === 'once' && (s.trigger.type !== 'once' || s.trigger.at !== patch.trigger.at)) s.lastRunAt = undefined;
    for (const k of ['name', 'workspaceId', 'prompt', 'model', 'effort', 'permissionMode', 'enabled', 'trigger'] as const) {
      if (patch[k] !== undefined) (s as unknown as Record<string, unknown>)[k] = patch[k];
    }
    s.prompt = s.prompt.trim();
    s.name = (s.name ?? '').trim() || s.prompt.split('\n')[0].slice(0, 60);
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
    if (s.lastStatus === 'running') throw new HttpError(409, 'Schedule already running');
    await this.fire(s, true);
  }
}
