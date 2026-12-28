import { describe, expect, it } from 'vitest';
import type { EventType, FlowEvent } from '../src/core/event.js';
import { milestoneReport } from '../src/core/milestone-report.js';
import { project } from '../src/core/projection.js';
import { createUlid } from '../src/core/ulid.js';

const gen = createUlid();

function ev(type: EventType, day: string, entity: string, data: Record<string, unknown> = {}): FlowEvent {
  return {
    id: type.endsWith('.created') ? entity : gen(),
    type, entity, data, ts: day + 'T12:00:00Z', actor: 'pm@example.com', source: 'human',
  };
}

const ms = ev('milestone.created', '2025-12-01', gen(), { name: 'Launch', due: '2026-01-31' });
const task = (estimate?: number) =>
  ev('task.created', '2025-12-15', gen(), estimate === undefined ? { title: 'Work' } : { title: 'Work', estimate });
const add = (t: FlowEvent, day = '2026-01-07', target = ms) =>
  ev('milestone.task_added', day, target.id, { task: t.id });
const done = (t: FlowEvent, day: string) => ev('task.moved', day, t.id, { to: 'done' });

function report(events: FlowEvent[], today = '2026-01-21', days = 30) {
  const journal = [ms, ...events];
  const state = project(journal);
  return milestoneReport(state, journal, state.milestones[0]!, new Date(today), days);
}

describe('milestone history', () => {
  it('starts at first membership and keeps dated estimates through idle and partial weeks', () => {
    const a = task(2);
    const b = task(3);
    const events = [
      a, b, ev('task.updated', '2026-01-01', a.id, { estimate: 5 }), add(a), add(b), done(b, '2026-01-11'),
      ev('task.updated', '2026-01-19', a.id, { estimate: 8 }), ev('task.reopened', '2026-01-20', b.id),
      ev('task.updated', '2026-01-22', a.id, { estimate: 99 }),
    ];
    const r = report(events);
    expect(r.milestone).toEqual({ id: ms.id, label: 'MS-1', name: 'Launch', due: '2026-01-31', status: 'open' });
    expect(r.asOf).toBe('2026-01-21');
    expect(r.weeklyRemaining).toEqual([
      { week: '2026-01-05', date: '2026-01-11', scope: 8, remaining: 5, tasks: 2, open: 1, unestimated: 0 },
      { week: '2026-01-12', date: '2026-01-18', scope: 8, remaining: 5, tasks: 2, open: 1, unestimated: 0 },
      { week: '2026-01-19', date: '2026-01-21', scope: 11, remaining: 11, tasks: 2, open: 2, unestimated: 0 },
    ]);
    expect(report(events.reverse())).toEqual(r);
  });

  it('preserves former members only until reassignment, cancellation or deletion', () => {
    const other = ev('milestone.created', '2026-01-01', gen(), { name: 'Later' });
    const a = task(2);
    const b = task(3);
    const c = task(5);
    const r = report([
      other, a, b, c, add(a), add(b), add(c),
      add(a, '2026-01-12', other), ev('task.cancelled', '2026-01-13', b.id), ev('task.deleted', '2026-01-14', c.id),
      add(a, '2026-01-19'), ev('task.reopened', '2026-01-20', b.id), ev('task.moved', '2026-01-21', a.id, { to: 'cancelled' }),
    ]);
    expect(r.weeklyRemaining.map(w => [w.tasks, w.scope])).toEqual([[3, 10], [0, 0], [1, 3]]);
  });

  it('keeps a backdated finish visible in snapshots before deletion', () => {
    const a = task(5);
    const events = [a, add(a), ev('task.deleted', '2026-01-14', a.id), done(a, '2026-01-10')];
    const early = report(events, '2026-01-11').weeklyRemaining;
    const later = report(events, '2026-01-21').weeklyRemaining;
    expect(early[0]).toMatchObject({ date: '2026-01-11', scope: 5, remaining: 0 });
    expect(later[0]).toEqual(early[0]);
    expect(later.slice(1).map((w) => w.tasks)).toEqual([0, 0]);
  });

  it('uses the earliest applicable deletion even across overlapping edits and deletes', () => {
    const a = task(5);
    const events = [
      a, ev('task.deleted', '2026-01-20', a.id), add(a),
      ev('task.updated', '2026-01-10', a.id, { estimate: 8 }),
      ev('task.deleted', '2026-01-14', a.id), ev('task.deleted', '2026-01-19', a.id),
    ];
    const later = report(events).weeklyRemaining;
    expect(later.map((w) => w.scope)).toEqual([8, 0, 0]);
    expect(later[1]).toEqual(report(events, '2026-01-18').weeklyRemaining[1]);
  });

  it('resets pre-creation edits only once a lower-ULID deletion takes effect', () => {
    const update = gen();
    const deletion = gen();
    const a = task(5);
    const events = [
      { ...ev('task.updated', '2026-01-10', a.id, { estimate: 8 }), id: update },
      { ...ev('task.deleted', '2026-01-14', a.id), id: deletion },
      a, add(a),
    ];
    expect(report(events).weeklyRemaining.map((w) => w.scope)).toEqual([8, 5, 5]);
  });

  it('uses the last eligible ULID per field even when timestamps run backwards', () => {
    const a = task(1);
    const b = task(8);
    const events = [
      a, b, add(a), add(b),
      ev('task.updated', '2026-01-17', a.id, { estimate: 2 }),
      ev('task.updated', '2026-01-10', a.id, { estimate: 3 }),
      done(a, '2026-01-17'), ev('task.reopened', '2026-01-10', a.id),
      add(b, '2026-01-17'), ev('milestone.task_added', '2026-01-10', gen(), { task: b.id }),
    ];
    expect(report(events.reverse()).weeklyRemaining.map(w => w.remaining)).toEqual([3, 3, 3]);
  });

  it('treats a late-merged creation as a baseline and ignores pending assignments', () => {
    const update = gen();
    const a = task(1);
    const r = report([a, { ...ev('task.updated', '2026-01-04', a.id, { estimate: 5 }), id: update },
      add(a), ev('milestone.task_added', '2026-01-05', ms.id, { task: gen() })]);
    expect(r.weeklyRemaining[0]).toMatchObject({ tasks: 1, remaining: 5 });
  });

  it('freezes by winning close ULID, even against same-day and backdated edits', () => {
    const a = task(5);
    const events = [a, add(a), done(a, '2026-01-14'), ev('milestone.closed', '2026-01-14', ms.id)];
    const atClose = report(events);
    const later = report([...events, ev('task.reopened', '2026-01-14', a.id),
      ev('task.deleted', '2026-01-10', a.id), ev('milestone.closed', '2026-01-20', ms.id)].reverse());
    expect(later).toEqual(atClose);
    expect(later.weeklyRemaining.at(-1)).toMatchObject({ date: '2026-01-14', scope: 5, remaining: 0 });
    expect(later.forecastRange).toBeNull();
    expect(later.notes.join(' ')).toMatch(/closed/i);
  });

  it('keeps work already in the journal when the closing clock lags behind', () => {
    const a = task(5);
    const r = report([a, add(a), done(a, '2026-01-15'), ev('milestone.closed', '2026-01-14', ms.id)]);
    expect(r.asOf).toBe('2026-01-14');
    expect(r.weeklyRemaining.map(w => w.remaining)).toEqual([5, 0]);
    expect(r.throughput).toEqual([]);
  });

  it('does not extend a closed milestone through today if the close date is corrupted', () => {
    const a = task(5);
    const r = report([a, add(a), ev('milestone.closed', 'invalid', ms.id)]);
    expect(r.weeklyRemaining).toEqual([]);
    expect(r.notes.join(' ')).toMatch(/close date/i);
  });

  it('uses UTC for week boundaries and skips impossible dates', () => {
    const a = task(3);
    const r = report([a, { ...add(a), ts: '2026-01-11T23:30:00-02:00' },
      ev('task.updated', '2026-02-30', a.id, { estimate: 99 }), ev('task.deleted', 'invalid', a.id)], '2026-03-03');
    expect(r.weeklyRemaining[0]?.week).toBe('2026-01-12');
    expect(r.weeklyRemaining.at(-1)?.scope).toBe(3);
  });

  it('warns at exactly 30% across the whole scope, including done tasks and explicit zeroes', () => {
    const tasks = Array.from({ length: 10 }, (_, i) => task(i < 3 ? undefined : 0));
    const events = [...tasks, ...tasks.map(t => add(t)), done(tasks[0]!, '2026-01-10')];
    const r = report(events);
    expect(r.weeklyRemaining.at(-1)).toMatchObject({ open: 9, unestimated: 3, scope: 0 });
    expect(r.unestimatedRatio).toBe(0.3);
    expect(r.notes.join(' ')).toMatch(/warning.*30%/i);
    expect(r.notes.join(' ')).toMatch(/zero/i);
    const below = report([...events, ev('task.updated', '2026-01-21', tasks[0]!.id, { estimate: 0 })]);
    expect(below.unestimatedRatio).toBe(0.2);
    expect(below.notes.join(' ')).not.toMatch(/warning/i);
  });

  it('distinguishes an empty milestone from one with no open tasks', () => {
    const empty = report([]);
    expect(empty).toMatchObject({ weeklyRemaining: [], unestimatedRatio: null, forecastRange: null });
    expect(empty.notes.join(' ')).toMatch(/empty|no tasks/i);
    const a = task(3);
    const complete = report([a, add(a), done(a, '2026-01-07')]);
    expect(complete.forecastRange).toBeNull();
    expect(complete.notes.join(' ')).toMatch(/no open/i);
  });
});

describe('milestone forecast', () => {
  function journal() {
    const open = [task(99), task(), task(0), task(8)];
    const events = open.flatMap(t => [t, add(t, '2025-12-17')]);
    for (const day of ['2026-01-04', '2026-01-05', '2026-01-12', '2026-01-16', '2026-01-18', '2026-01-19']) {
      const t = task(1);
      events.push(t, done(t, day));
    }
    const reopened = task(3);
    events.push(reopened, done(reopened, '2026-01-09'), ev('task.reopened', '2026-01-15', reopened.id));
    return events;
  }

  it('projects open task count from complete project weeks with tomorrow as day one', () => {
    const r = report(journal(), '2026-01-21', 20);
    expect(r.window).toEqual({ from: '2026-01-02', to: '2026-01-21', days: 20 });
    expect(r.throughput).toEqual([{ week: '2026-01-05', finished: 1 }, { week: '2026-01-12', finished: 3 }]);
    // Four tasks need 2–4 weeks at 3–1 tasks/week. Days 8 and 28, inclusive.
    expect(r.forecastRange).toEqual({ from: '2026-01-29', to: '2026-02-18' });
    expect(r.notes.join(' ')).toMatch(/project.*milestone/i);
  });

  it('counts the UTC finish week as of today even if later events reopen the task', () => {
    const a = task(1);
    const b = task(2);
    const r = report([
      a, add(a), b, { ...done(b, '2026-01-11'), ts: '2026-01-11T23:30:00-02:00' },
      ev('task.reopened', '2026-01-22', b.id),
    ], '2026-01-21', 20);
    expect(r.throughput).toEqual([{ week: '2026-01-05', finished: 0 }, { week: '2026-01-12', finished: 1 }]);
  });

  it('retains a full finishing week even with a single task and constant pace', () => {
    const a = task(0);
    const b = task();
    const c = task();
    const r = report([a, add(a), b, done(b, '2026-01-06'), c, done(c, '2026-01-18')], '2026-01-19', 15);
    expect(r.forecastRange).toEqual({ from: '2026-01-20', to: '2026-01-26' });
  });

  it('omits the current week even on Sunday while that day is still in progress', () => {
    const r = report(journal(), '2026-01-18', 14);
    expect(r.throughput).toEqual([{ week: '2026-01-05', finished: 1 }]);
    expect(r.forecastRange).toBeNull();
  });

  it('changes only the forecast window for --since and explains sparse or zero weeks', () => {
    const events = journal();
    const sparse = report(events, '2026-01-21', 14);
    const idle = report(events, '2026-01-21', 31);
    expect(sparse.weeklyRemaining).toEqual(idle.weeklyRemaining);
    expect(sparse.weeklyRemaining[0]?.week).toBe('2025-12-15');
    expect(sparse.throughput).toEqual([{ week: '2026-01-12', finished: 3 }]);
    expect(sparse.forecastRange).toBeNull();
    expect(sparse.notes.join(' ')).toMatch(/two complete weeks/i);
    expect(idle.throughput[0]).toEqual({ week: '2025-12-22', finished: 0 });
    expect(idle.forecastRange).toBeNull();
    expect(idle.notes.join(' ')).toMatch(/no upper bound/i);
  });
});
