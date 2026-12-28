import { describe, it, expect } from 'vitest';
import { createUlid } from '../src/core/ulid.js';
import { project } from '../src/core/projection.js';
import { burnup, renderBurnup } from '../src/core/burnup.js';
import { sprintReview } from '../src/core/scrum.js';
import { sprintReport, velocitySeries } from '../src/core/velocity.js';
import type { FlowEvent, EventType } from '../src/core/event.js';

/**
 * Burnup: two lines, scope and done (KAD-15).
 *
 * The one question a burndown cannot answer — was the goal missed, or did the
 * goal grow? A burndown that stays flat looks the same whether nobody finished
 * anything or every finished point was replaced by a new one.
 */

const gen = createUlid();

function ev(type: EventType, entity: string, data: Record<string, unknown>, day: string): FlowEvent {
  return { id: gen(), type, entity, actor: 'pm@example.com', ts: `${day}T12:00:00.000Z`, source: 'human', data };
}
function created(title: string, estimate: number | null, day: string): FlowEvent {
  const id = gen();
  return { ...ev('task.created', id, { title, estimate }, day), id, entity: id };
}
function sprintCreated(name: string, start: string, end: string): FlowEvent {
  const id = gen();
  return { ...ev('sprint.created', id, { name, startDate: start, endDate: end }, start), id, entity: id };
}

/** 8 points at the start; 8 more added on day 3; A done day 2, C done day 4. */
function growingSprint() {
  const s = sprintCreated('Sprint 1', '2026-09-01', '2026-09-05');
  const a = created('A', 5, '2026-09-01');
  const b = created('B', 3, '2026-09-01');
  const c = created('C', 8, '2026-09-03');
  const events = [
    s,
    ev('sprint.started', s.entity, {}, '2026-09-01'),
    a, b, c,
    ev('sprint.task_added', s.entity, { task: a.entity }, '2026-09-01'),
    ev('sprint.task_added', s.entity, { task: b.entity }, '2026-09-01'),
    ev('task.moved', a.entity, { to: 'done' }, '2026-09-02'),
    ev('sprint.task_added', s.entity, { task: c.entity }, '2026-09-03'),
    ev('task.moved', c.entity, { to: 'done' }, '2026-09-04'),
  ];
  const state = project(events);
  return { events, state, sprint: state.sprints.find((x) => x.id === s.entity)!, a, b, c, s };
}

const day = (chart: NonNullable<ReturnType<typeof burnup>>, date: string) => chart.days.find((d) => d.date === date)!;

describe('burnup', () => {
  it('draws scope and done per day, from the journal', () => {
    const { events, state, sprint } = growingSprint();
    const chart = burnup(state, events, sprint, '2026-09-05')!;
    expect(chart.days.map((d) => d.date)).toEqual(['2026-09-01', '2026-09-02', '2026-09-03', '2026-09-04', '2026-09-05']);
    expect(day(chart, '2026-09-01')).toMatchObject({ scope: 8, done: 0 });
    expect(day(chart, '2026-09-02')).toMatchObject({ scope: 8, done: 5 });
    expect(day(chart, '2026-09-03')).toMatchObject({ scope: 16, done: 5 });
    expect(day(chart, '2026-09-04')).toMatchObject({ scope: 16, done: 13 });
  });

  it('says how much the goal grew, separately from what was finished', () => {
    const { events, state, sprint } = growingSprint();
    const chart = burnup(state, events, sprint, '2026-09-05')!;
    expect(chart.scopeAtStart).toBe(8);
    expect(chart.scopeAdded).toBe(8);
    expect(chart.scopeNow).toBe(16);
  });

  it('follows an estimate that changes mid-sprint', () => {
    const { events, state: _s, sprint: _p, b } = growingSprint();
    const more = [...events, ev('task.updated', b.entity, { estimate: 13 }, '2026-09-05')];
    const state = project(more);
    const chart = burnup(state, more, state.sprints[0]!, '2026-09-05')!;
    expect(day(chart, '2026-09-04').scope).toBe(16);
    expect(day(chart, '2026-09-05').scope).toBe(26);
  });

  it('drops a cancelled task and a task moved to another sprint from the scope', () => {
    const { events, b, c } = growingSprint();
    const other = sprintCreated('Sprint 2', '2026-09-06', '2026-09-10');
    const more = [
      ...events,
      ev('task.moved', b.entity, { to: 'cancelled' }, '2026-09-05'),
      other,
      ev('sprint.task_added', other.entity, { task: c.entity }, '2026-09-05'),
    ];
    const state = project(more);
    const chart = burnup(state, more, state.sprints.find((x) => x.name === 'Sprint 1')!, '2026-09-05')!;
    expect(day(chart, '2026-09-05')).toMatchObject({ scope: 5, done: 5 });
  });

  it('keeps a task in scope when a merged move to a closed sprint is rejected', () => {
    const a = sprintCreated('A', '2026-09-01', '2026-09-01');
    const b = sprintCreated('B', '2026-09-01', '2026-09-01');
    const task = created('T', 5, '2026-09-01');
    const added = ev('sprint.task_added', b.entity, { task: task.entity }, '2026-09-01');
    const closeA = ev('sprint.closed', a.entity, {}, '2026-09-01');
    const stale = ev('sprint.task_added', a.entity, { task: task.entity }, '2026-09-02');
    const journal = [
      a, b, task, added, closeA, stale,
      ev('task.moved', task.entity, { to: 'done' }, '2026-09-02'),
      ev('sprint.closed', b.entity, {}, '2026-09-02'),
    ];
    const state = project(structuredClone(journal));
    const sprint = state.sprints.find((s) => s.id === b.entity)!;
    expect(state.rejected).toEqual([stale]);
    expect(sprint.atClose).toMatchObject([{ id: task.entity, status: 'done', estimate: 5 }]);
    expect(burnup(state, journal, sprint)).toMatchObject({
      scopeNow: 5, scopeAdded: 0, finalDone: 5,
      days: [
        { date: '2026-09-01', scope: 5, done: 0 },
        { date: '2026-09-02', scope: 5, done: 5 },
      ],
    });
  });

  it('freezes scope and completion at close, even when work moves later the same day', () => {
    const { events, s, a, b } = growingSprint();
    const other = sprintCreated('Sprint 2', '2026-09-06', '2026-09-10');
    const closed = [...events, other, ev('sprint.closed', s.entity, { carried: [b.entity] }, '2026-09-05')];
    const after = [
      ...closed,
      ev('sprint.task_added', other.entity, { task: b.entity }, '2026-09-05'),
      ev('task.moved', a.entity, { to: 'in_progress' }, '2026-09-05'),
    ];
    const state = project(after);
    const sprint = state.sprints.find((x) => x.id === s.entity)!;
    expect(burnup(state, after.reverse(), sprint)).toMatchObject({ scopeNow: 16, scopeAdded: 8, finalDone: 13 });
  });

  it('counts a five-point completion dated after the winning close', () => {
    const sprintEvent = sprintCreated('Sprint', '2026-12-01', '2026-12-05');
    const task = created('Task', 5, '2026-12-01');
    const journal = [
      sprintEvent,
      task,
      ev('sprint.task_added', sprintEvent.entity, { task: task.entity }, '2026-12-01'),
      ev('task.moved', task.entity, { to: 'done' }, '2026-12-03'),
      ev('sprint.closed', sprintEvent.entity, {}, '2026-12-02'),
    ].reverse();
    const state = project(journal);

    expect(burnup(state, journal, state.sprints[0]!)).toMatchObject({
      days: [
        { date: '2026-12-01', scope: 5, done: 0 },
        { date: '2026-12-02', scope: 5, done: 5 },
      ],
      scopeAtStart: 5,
      scopeNow: 5,
      scopeAdded: 0,
      finalDone: 5,
    });
  });

  it('keeps close totals after backdated deletions leave only surviving tasks visible', () => {
    const first = '2026-12-01';
    const closing = '2026-12-03';
    const after = '2026-12-04';
    const s = sprintCreated('Sprint', first, '2026-12-05');
    const shipped = created('Shipped', 2, first);
    const waiting = created('Waiting', 3, first);
    const cancelled = created('Cancelled', 8, first);
    const deletedDone = created('Deleted done', 5, first);
    const deletedWaiting = created('Deleted unfinished', 7, first);
    const deletedCancelled = created('Deleted cancelled', 13, first);
    const deletedUnestimated = created('Deleted unestimated', null, first);
    const members = [shipped, waiting, cancelled, deletedDone, deletedWaiting, deletedCancelled, deletedUnestimated];
    const open = [
      s, ...members,
      ev('sprint.started', s.entity, {}, first),
      ...members.map((task) => ev('sprint.task_added', s.entity, { task: task.entity }, first)),
      ev('task.cancelled', cancelled.entity, {}, first),
      ev('task.cancelled', deletedCancelled.entity, {}, first),
      ev('task.moved', shipped.entity, { to: 'in_progress' }, first),
      ev('task.moved', shipped.entity, { to: 'done' }, '2026-12-02'),
      ev('task.moved', deletedDone.entity, { to: 'done' }, after),
      ev('task.moved', deletedUnestimated.entity, { to: 'done' }, after),
    ];
    const close = ev('sprint.closed', s.entity, {}, closing);
    const deletions = [deletedDone, deletedWaiting, deletedCancelled, deletedUnestimated]
      .map((task) => ev('task.deleted', task.entity, {}, first));
    const journal = [...open, close, ...deletions].reverse();
    const state = project(journal);
    const sprint = state.sprints[0]!;

    const chart = burnup(state, journal, sprint)!;
    expect(chart.days.at(-1)).toEqual({ date: closing, scope: 17, done: 7 });
    expect(chart).toMatchObject({ scopeNow: 17, scopeAtStart: 17, scopeAdded: 0, finalDone: 7 });
    const report = sprintReport(state, s.entity)!;
    expect.soft(report).toMatchObject({ committed: 17, velocity: 7 });
    const review = sprintReview(state, journal, sprint);
    expect.soft(review).toMatchObject({ committed: 17, velocity: 7, scopeAdded: 0 });
    expect.soft(velocitySeries(state).rows).toEqual([
      { name: 'Sprint', committed: 17, velocity: 7, carriedOver: 10, unestimated: 1 },
    ]);

    expect(state.tasks.map((task) => task.id)).toEqual([shipped.entity, waiting.entity, cancelled.entity]);
    expect(report).toMatchObject({
      done: [{ id: shipped.entity }], carriedOver: [{ id: waiting.entity }],
      cancelled: [{ id: cancelled.entity }], unestimated: [], actualHours: 24, hoursPerPoint: 12,
    });
    expect(review).toMatchObject({
      done: [{ title: 'Shipped' }], notDone: [{ title: 'Waiting' }], cancelled: [{ title: 'Cancelled' }],
    });

    const active = project([...open, ...deletions]);
    expect(sprintReport(active, s.entity)).toMatchObject({ status: 'active', committed: 5, velocity: 2 });
    expect(velocitySeries(active).rows).toEqual([]);
    const withoutSnapshot = { ...state, sprints: [{ ...sprint, atClose: null }] };
    expect(sprintReport(withoutSnapshot, s.entity)).toMatchObject({ committed: 5, velocity: 2 });
    expect(velocitySeries(withoutSnapshot).rows).toEqual([
      { name: 'Sprint', committed: 5, velocity: 2, carriedOver: 3, unestimated: 0 },
    ]);
  });

  it('keeps earlier daily totals while closing with the accepted membership and estimates', () => {
    const opening = '2026-12-01';
    const closing = '2026-12-05';
    const ahead = '2026-12-06';
    const sprintEvent = sprintCreated('Sprint', opening, closing);
    const other = sprintCreated('Next sprint', ahead, '2026-12-10');
    const repriced = created('Repriced', 2, opening);
    const cancelled = created('Cancelled', 13, opening);
    const transferred = created('Transferred', 5, opening);
    const reopened = created('Reopened', 4, opening);
    const addedAhead = created('Added with a later timestamp', 7, opening);
    const addedBehind = created('Added with an earlier timestamp', 2, opening);
    const unestimated = created('Unestimated', null, opening);
    const journal = [
      sprintEvent, other, repriced, cancelled, transferred, reopened, addedAhead, addedBehind, unestimated,
      ...[repriced, cancelled, transferred, reopened, unestimated].map((task) =>
        ev('sprint.task_added', sprintEvent.entity, { task: task.entity }, opening),
      ),
      ev('task.moved', reopened.entity, { to: 'done' }, '2026-12-02'),
      ev('task.moved', unestimated.entity, { to: 'done' }, '2026-12-02'),
      ev('task.updated', repriced.entity, { estimate: 8 }, '2026-12-04'),
      ev('task.updated', repriced.entity, { estimate: 3 }, '2026-12-02'),
      ev('sprint.task_added', sprintEvent.entity, { task: addedAhead.entity }, ahead),
      ev('sprint.task_added', sprintEvent.entity, { task: addedBehind.entity }, '2026-12-02'),
      ev('task.updated', addedAhead.entity, { estimate: 11 }, ahead),
      ev('task.moved', addedAhead.entity, { to: 'done' }, '2026-12-04'),
      ev('sprint.task_added', other.entity, { task: transferred.entity }, ahead),
      ev('task.cancelled', cancelled.entity, {}, ahead),
      ev('task.reopened', reopened.entity, {}, ahead),
      ev('sprint.closed', sprintEvent.entity, { carried: [repriced.entity] }, closing),
      ev('sprint.task_added', other.entity, { task: repriced.entity }, opening),
      ev('task.updated', addedAhead.entity, { estimate: 99 }, opening),
      ev('sprint.closed', sprintEvent.entity, {}, '2026-12-03'),
    ].reverse();
    const state = project(journal);
    const sprint = state.sprints.find((s) => s.id === sprintEvent.entity)!;

    expect(burnup(state, journal, sprint)).toMatchObject({
      days: [
        { date: opening, scope: 24, done: 0 },
        { date: '2026-12-02', scope: 27, done: 4 },
        { date: '2026-12-03', scope: 27, done: 4 },
        { date: '2026-12-04', scope: 32, done: 4 },
        { date: closing, scope: 20, done: 11 },
      ],
      scopeAtStart: 24,
      scopeNow: 20,
      scopeAdded: -4,
      finalDone: 11,
    });
  });

  it.each([
    { startDate: '2026-12-04', addedOn: '2026-12-01' },
    { startDate: null, addedOn: '2026-12-03' },
    { startDate: '2026-12-01', addedOn: '2026-12-03' },
  ])('charts only the close when it precedes start $startDate or first membership $addedOn', ({ startDate, addedOn }) => {
    const sprintEvent = sprintCreated('Sprint', '2026-12-01', '2026-12-05');
    const task = created('Task', 5, '2026-12-01');
    const journal = [
      sprintEvent,
      task,
      ev('sprint.updated', sprintEvent.entity, { startDate }, '2026-12-01'),
      ev('sprint.task_added', sprintEvent.entity, { task: task.entity }, addedOn),
      ev('sprint.closed', sprintEvent.entity, {}, '2026-12-02'),
    ];
    const state = project(journal);

    expect(burnup(state, journal, state.sprints[0]!)).toMatchObject({
      days: [{ date: '2026-12-02', scope: 5, done: 0 }],
      scopeAtStart: 5,
      scopeNow: 5,
      scopeAdded: 0,
      finalDone: 0,
    });
  });

  it('charts zero final scope when all of the sprint membership was moved out before close', () => {
    const sprintEvent = sprintCreated('Sprint', '2026-12-01', '2026-12-05');
    const other = sprintCreated('Next sprint', '2026-12-03', '2026-12-10');
    const task = created('Task', 5, '2026-12-01');
    const journal = [
      sprintEvent, other, task,
      ev('sprint.task_added', sprintEvent.entity, { task: task.entity }, '2026-12-01'),
      ev('task.moved', task.entity, { to: 'done' }, '2026-12-01'),
      ev('sprint.task_added', other.entity, { task: task.entity }, '2026-12-03'),
      ev('sprint.closed', sprintEvent.entity, {}, '2026-12-02'),
    ];
    const state = project(journal);
    const sprint = state.sprints.find((s) => s.id === sprintEvent.entity)!;

    expect(sprint.atClose).toEqual([]);
    expect(burnup(state, journal, sprint)).toMatchObject({
      days: [
        { date: '2026-12-01', scope: 5, done: 5 },
        { date: '2026-12-02', scope: 0, done: 0 },
      ],
      scopeAtStart: 5,
      scopeNow: 0,
      scopeAdded: -5,
      finalDone: 0,
    });
  });

  it('returns no chart for a closed sprint with no accepted membership', () => {
    const sprintEvent = sprintCreated('Sprint', '2026-12-01', '2026-12-05');
    const task = created('Task', 5, '2026-12-01');
    const journal = [
      sprintEvent,
      task,
      ev('sprint.closed', sprintEvent.entity, {}, '2026-12-02'),
      ev('sprint.task_added', sprintEvent.entity, { task: task.entity }, '2026-12-01'),
    ];
    const state = project(journal);

    expect(burnup(state, journal, state.sprints[0]!)).toBeNull();
  });

  it('does not treat an unresolved task addition as closed sprint history', () => {
    const sprintEvent = sprintCreated('Sprint', '2026-12-01', '2026-12-05');
    const pending = ev('sprint.task_added', sprintEvent.entity, { task: gen() }, '2026-12-03');
    const open = [sprintEvent, ev('sprint.started', sprintEvent.entity, {}, '2026-12-01'), pending];
    const journal = [...open, ev('sprint.closed', sprintEvent.entity, {}, '2026-12-02')];
    const state = project(journal);
    const sprint = state.sprints[0]!;

    expect(state.pending).toEqual([pending]);
    expect(sprint.atClose).toEqual([]);
    expect(burnup(state, journal, sprint)).toBeNull();

    const active = project(open);
    expect(burnup(active, open, active.sprints[0]!, '2026-12-03')?.days.at(-1))
      .toEqual({ date: '2026-12-03', scope: 0, done: 0 });
  });

  it('includes work finished after the planned end through the winning close', () => {
    const { events, s, b } = growingSprint();
    const journal = [
      ...events,
      ev('task.moved', b.entity, { to: 'done' }, '2026-09-06'),
      ev('sprint.closed', s.entity, {}, '2026-09-07'),
      ev('sprint.closed', s.entity, {}, '2026-09-08'),
    ].reverse();
    const state = project(journal);
    const chart = burnup(state, journal, state.sprints[0]!)!;
    expect(chart.finalDone).toBe(16);
    expect(chart.days.at(-1)).toEqual({ date: '2026-09-07', scope: 16, done: 16 });
  });

  it('charts an idle sprint with no planned end and all activity before its start', () => {
    const { events, s, b } = growingSprint();
    const journal = [
      ...events,
      ev('sprint.updated', s.entity, { startDate: '2026-09-05', endDate: null }, '2026-09-04'),
      ev('sprint.closed', s.entity, { carried: [b.entity] }, '2026-09-06'),
    ];
    const state = project(journal);
    expect(burnup(state, journal, state.sprints[0]!)).toMatchObject({
      days: [
        { date: '2026-09-05', scope: 16, done: 13 },
        { date: '2026-09-06', scope: 16, done: 13 },
      ],
    });
  });

  it('counts explicit cancellations and reopens up to the winning close', () => {
    const { events, s, a, b } = growingSprint();
    const journal = [
      ...events,
      ev('task.cancelled', b.entity, {}, '2026-09-04'),
      ev('task.reopened', a.entity, {}, '2026-09-05'),
      ev('sprint.closed', s.entity, {}, '2026-09-05'),
      ev('task.reopened', b.entity, {}, '2026-09-05'),
      ev('sprint.closed', s.entity, {}, '2026-09-05'),
    ];
    const state = project(journal);
    const chart = burnup(state, journal, state.sprints[0]!)!;
    expect(day(chart, '2026-09-04')).toMatchObject({ scope: 13, done: 13 });
    expect(chart).toMatchObject({ scopeNow: 13, finalDone: 8 });
  });

  it('takes a reopened task back out of done', () => {
    const { events, a } = growingSprint();
    const more = [...events, ev('task.moved', a.entity, { to: 'in_progress' }, '2026-09-05')];
    const state = project(more);
    const chart = burnup(state, more, state.sprints[0]!, '2026-09-05')!;
    expect(day(chart, '2026-09-05').done).toBe(8);
  });

  it('never charts the future', () => {
    const { events, state, sprint } = growingSprint();
    const chart = burnup(state, events, sprint, '2026-09-03')!;
    expect(chart.days.at(-1)!.date).toBe('2026-09-03');
    expect(chart.finalDone).toBeNull();
  });

  it('is the same whatever order the events are read in (I1, I2)', () => {
    const { events, state, sprint } = growingSprint();
    const a = burnup(state, events, sprint, '2026-09-05');
    const b = burnup(state, [...events].reverse(), sprint, '2026-09-05');
    expect(b).toEqual(a);
  });

  it('says plainly that the journal cannot record removing a task from a sprint', () => {
    const { events, state, sprint } = growingSprint();
    const text = renderBurnup(burnup(state, events, sprint, '2026-09-05')!);
    expect(text).toMatch(/grew by 8/);
    expect(text).toMatch(/cancel|another sprint/i);
  });
});
