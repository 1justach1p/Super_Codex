import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { Schedule, ServerEvent, Thread } from '../shared/types.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { Scheduler, nextRun } from '../server/scheduler.ts';
import type { Runtime } from '../server/runtime.ts';

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-sched-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const MIN = 60_000;
const DAY = 86_400_000;
/** Local time, like the scheduler itself uses. Months are 1-based here. */
const at = (y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0) => new Date(y, mo - 1, d, h, mi, s, ms).getTime();
type Trig = Schedule['trigger'];
const run = (trigger: Trig, from: number, lastRunAt?: number) => nextRun({ trigger, lastRunAt }, from);

test('interval: first run is one step after now', () => {
  const from = at(2026, 6, 10, 8, 0);
  assert.equal(run({ type: 'interval', minutes: 30 }, from), from + 30 * MIN);
});

test('interval: counts from the last run, and never returns a time in the past', () => {
  const from = at(2026, 6, 10, 8, 0);
  assert.equal(run({ type: 'interval', minutes: 30 }, from, from - 10 * MIN), from + 20 * MIN);
  // Overdue by a long time: the next run is a full step from now, not a burst of catch-up runs.
  assert.equal(run({ type: 'interval', minutes: 30 }, from, from - 5 * 60 * MIN), from + 30 * MIN);
});

test('interval: strictly after `from` at the boundary', () => {
  const from = at(2026, 6, 10, 8, 0);
  // lastRun + step === from is not "after", so a whole new step is scheduled.
  assert.equal(run({ type: 'interval', minutes: 10 }, from, from - 10 * MIN), from + 10 * MIN);
  assert.equal(run({ type: 'interval', minutes: 10 }, from, from - 10 * MIN + 1), from + 1);
});

test('interval: nonsensical minutes are clamped to one minute', () => {
  const from = at(2026, 6, 10, 8, 0);
  assert.equal(run({ type: 'interval', minutes: 0 }, from), from + MIN);
  assert.equal(run({ type: 'interval', minutes: -5 }, from), from + MIN);
});

test('daily: before today\'s time fires today, at or after it fires tomorrow', () => {
  const t: Trig = { type: 'daily', time: '09:00' };
  assert.equal(run(t, at(2026, 6, 10, 8, 59, 59, 999)), at(2026, 6, 10, 9, 0));
  assert.equal(run(t, at(2026, 6, 10, 9, 0)), at(2026, 6, 11, 9, 0));
  assert.equal(run(t, at(2026, 6, 10, 9, 0, 0, 1)), at(2026, 6, 11, 9, 0));
  assert.equal(run(t, at(2026, 6, 10, 23, 59, 59)), at(2026, 6, 11, 9, 0));
  assert.equal(run(t, at(2026, 6, 10, 0, 0, 0)), at(2026, 6, 10, 9, 0));
});

test('daily: month and year wrap-around', () => {
  assert.equal(run({ type: 'daily', time: '06:30' }, at(2026, 6, 30, 7, 0)), at(2026, 7, 1, 6, 30));
  assert.equal(run({ type: 'daily', time: '00:00' }, at(2026, 12, 31, 12, 0)), at(2027, 1, 1, 0, 0));
  assert.equal(run({ type: 'daily', time: '12:00' }, at(2028, 2, 28, 13, 0)), at(2028, 2, 29, 12, 0), 'leap day');
});

test('daily: odd time strings are clamped rather than producing NaN', () => {
  const from = at(2026, 6, 10, 8, 0);
  assert.equal(run({ type: 'daily', time: '25:90' }, from), at(2026, 6, 10, 23, 59));
  assert.equal(run({ type: 'daily', time: 'junk' }, from), at(2026, 6, 11, 0, 0));
  assert.equal(run({ type: 'daily', time: '23:59' }, from), at(2026, 6, 10, 23, 59));
});

test('daily: lastRunAt does not influence the result', () => {
  const from = at(2026, 6, 10, 8, 0);
  assert.equal(run({ type: 'daily', time: '09:00' }, from, from - DAY), at(2026, 6, 10, 9, 0));
});

test('weekly: fires today when today is a selected day and the time is still ahead', () => {
  const from = at(2026, 6, 10, 8, 0);
  const today = new Date(from).getDay();
  assert.equal(run({ type: 'weekly', days: [today], time: '09:00' }, from), at(2026, 6, 10, 9, 0));
});

test('weekly: today but the time has passed (or is exactly now) wraps to the same weekday next week', () => {
  const from = at(2026, 6, 10, 9, 0);
  const today = new Date(from).getDay();
  assert.equal(run({ type: 'weekly', days: [today], time: '09:00' }, from), at(2026, 6, 17, 9, 0));
  assert.equal(run({ type: 'weekly', days: [today], time: '09:00' }, at(2026, 6, 10, 9, 0, 0, 1)), at(2026, 6, 17, 9, 0));
  assert.equal(run({ type: 'weekly', days: [today], time: '09:00' }, at(2026, 6, 10, 8, 59, 59, 999)), at(2026, 6, 10, 9, 0));
});

test('weekly: picks the nearest selected day, including across the Saturday to Sunday wrap', () => {
  const from = at(2026, 6, 10, 12, 0);
  const dow = new Date(from).getDay();
  const plus = (n: number) => (dow + n) % 7;
  assert.equal(run({ type: 'weekly', days: [plus(3), plus(1)], time: '07:15' }, from), at(2026, 6, 11, 7, 15));
  assert.equal(run({ type: 'weekly', days: [plus(6)], time: '07:15' }, from), at(2026, 6, 16, 7, 15));
  // From a Saturday evening, a Monday-only schedule lands on the next Monday.
  const sat = at(2026, 6, 13, 20, 0);
  assert.equal(new Date(sat).getDay(), 6);
  assert.equal(run({ type: 'weekly', days: [1], time: '09:00' }, sat), at(2026, 6, 15, 9, 0));
  // Sunday (0) after Saturday (6).
  assert.equal(run({ type: 'weekly', days: [0], time: '09:00' }, sat), at(2026, 6, 14, 9, 0));
  // Sunday evening to Saturday morning.
  const sun = at(2026, 6, 14, 20, 0);
  assert.equal(new Date(sun).getDay(), 0);
  assert.equal(run({ type: 'weekly', days: [6], time: '09:00' }, sun), at(2026, 6, 20, 9, 0));
});

test('weekly: month boundary and an empty day list', () => {
  const from = at(2026, 6, 30, 12, 0);
  const dow = new Date(from).getDay();
  assert.equal(run({ type: 'weekly', days: [(dow + 2) % 7], time: '10:00' }, from), at(2026, 7, 2, 10, 0));
  assert.equal(run({ type: 'weekly', days: [], time: '10:00' }, from), undefined);
});

test('once: fires at the given time until it has run', () => {
  const from = at(2026, 6, 10, 8, 0);
  const target = at(2026, 6, 10, 9, 0);
  assert.equal(run({ type: 'once', at: target }, from), target);
  assert.equal(run({ type: 'once', at: target }, target - 1), target);
  assert.equal(run({ type: 'once', at: target }, target), undefined, 'not strictly in the future');
  assert.equal(run({ type: 'once', at: target }, target + 1), undefined);
  assert.equal(run({ type: 'once', at: target }, from, from - MIN), undefined, 'already ran');
});

// ───────────── Scheduler class (with a stub runtime) ─────────────

function stubRuntime(): { runtime: Runtime; events: ServerEvent[] } {
  const events: ServerEvent[] = [];
  const store = { workspaces: new Map([['ws_1', { id: 'ws_1' }]]), bus: { emit: (e: ServerEvent) => events.push(e), on: () => () => {} } };
  return { runtime: { store } as unknown as Runtime, events };
}

test('Scheduler.create / update / remove maintain nextRunAt and emit updates', () => {
  const { runtime, events } = stubRuntime();
  const sch = new Scheduler(runtime);
  const before = Date.now();
  const s = sch.create({ workspaceId: 'ws_1', prompt: '  summarize the repo\nplease  ', trigger: { type: 'interval', minutes: 15 } });
  assert.equal(s.name, 'summarize the repo');
  assert.equal(s.prompt, 'summarize the repo\nplease');
  assert.equal(s.enabled, true);
  assert.equal(s.permissionMode, 'auto');
  assert.ok(s.nextRunAt! >= before + 15 * MIN);
  assert.equal(sch.list().length, 1);

  const off = sch.update(s.id, { enabled: false });
  assert.equal(off.nextRunAt, undefined);
  const on = sch.update(s.id, { enabled: true, trigger: { type: 'once', at: Date.now() + DAY } });
  assert.equal(on.nextRunAt, (on.trigger as { at: number }).at);
  assert.throws(() => sch.update('sc_missing', {}), /not found/i);

  sch.remove(s.id);
  assert.equal(sch.list().length, 0);
  assert.ok(events.filter((e) => e.t === 'schedules').length >= 4);
});

test('Scheduler.create validates the workspace and prompt', () => {
  const { runtime } = stubRuntime();
  const sch = new Scheduler(runtime);
  assert.throws(() => sch.create({ prompt: 'x' }), /workspace/i);
  assert.throws(() => sch.create({ workspaceId: 'ws_nope', prompt: 'x' }), /workspace/i);
  assert.throws(() => sch.create({ workspaceId: 'ws_1', prompt: '   ' }), /prompt/i);
});

function scheduledRuns() {
  const runs: Thread[] = [];
  let listener: ((e: ServerEvent) => void) | undefined;
  const notify = (thread: Thread) => listener?.({ t: 'thread', op: 'put', thread });
  const runtime = {
    store: {
      workspaces: new Map([['ws_1', { id: 'ws_1' }]]),
      bus: {
        emit: () => {},
        on(fn: (e: ServerEvent) => void) { listener = fn; return () => { listener = undefined; }; },
      },
    },
    createSession() {
      const thread = { id: `th_${runs.length}`, sessionId: `se_${runs.length}`, status: 'idle' } as Thread;
      runs.push(thread);
      return { thread, session: { id: thread.sessionId } };
    },
    async sendMessage() { return { queued: false }; },
  };
  const sch = new Scheduler(runtime as unknown as Runtime);
  sch.start();
  return { sch, runs, notify, runtime };
}

test('run now does not consume an upcoming one-off, even across a restart', async (t) => {
  const now = at(2026, 6, 10, 8);
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now });
  const { sch, runs, notify } = scheduledRuns();
  const target = now + MIN;
  const s = sch.create({ workspaceId: 'ws_1', prompt: 'preview', trigger: { type: 'once', at: target } });
  await sch.runNow(s.id);
  assert.equal(runs.length, 1);
  assert.equal(s.nextRunAt, target);
  await assert.rejects(sch.runNow(s.id), { status: 409 });
  notify(runs[0]);
  assert.equal(s.lastStatus, 'completed');
  await sch.stop();
  sch.start();
  try {
    const saved = sch.list().find((x) => x.id === s.id)!;
    assert.equal(saved.nextRunAt, target);
    t.mock.timers.tick(MIN);
    assert.equal(runs.length, 2);
    assert.equal(saved.nextRunAt, undefined);
    assert.equal(saved.lastRunAt, target);
    notify(runs[1]);
    t.mock.timers.tick(MIN);
    assert.equal(runs.length, 2);
  } finally {
    await sch.stop();
  }
});

test('interval ticks cannot overlap an active goal; errors and failed dispatch release the run', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: at(2026, 6, 11, 8) });
  const { sch, runtime, runs, notify } = scheduledRuns();
  try {
    const s = sch.create({ workspaceId: 'ws_1', prompt: '/goal keep going', trigger: { type: 'interval', minutes: 1 } });
    await sch.runNow(s.id);
    const th = runs[0];
    th.goal = { status: 'active' } as Thread['goal'];
    for (const status of ['idle', 'running', 'waiting', 'idle'] as const) {
      th.status = status;
      notify(th);
      assert.equal(s.lastStatus, 'running');
      t.mock.timers.tick(MIN);
      assert.equal(runs.length, 1);
    }
    th.status = 'error';
    notify(th);
    assert.equal(s.lastStatus, 'failed');
    runtime.sendMessage = async () => { throw new Error('send failed'); };
    await assert.rejects(sch.runNow(s.id), /send failed/);
    notify(runs[1]);
    assert.equal(s.lastStatus, 'failed');
    runtime.createSession = () => { throw new Error('create failed'); };
    await assert.rejects(sch.runNow(s.id), /create failed/);
    assert.equal(s.lastStatus, 'failed');
  } finally {
    await sch.stop();
  }
});

test('daily/weekly: a time without minutes (or empty) never yields NaN', () => {
  const from = at(2026, 6, 10, 8, 0);
  assert.equal(run({ type: 'daily', time: '9' }, from), at(2026, 6, 10, 9, 0));
  assert.equal(run({ type: 'daily', time: '' }, from), at(2026, 6, 11, 0, 0));
  const today = new Date(from).getDay();
  assert.equal(run({ type: 'weekly', days: [today], time: '9' }, from), at(2026, 6, 10, 9, 0));
});
