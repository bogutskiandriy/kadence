import { describe, it, expect } from 'vitest';
import { createUlid } from '../src/core/ulid.js';
import { project } from '../src/core/projection.js';
import { burndown, renderBurndown } from '../src/core/burndown.js';
import type { FlowEvent, EventType } from '../src/core/event.js';

const gen = createUlid();

function ev(type: EventType, entity: string, data: Record<string, unknown>, day: string): FlowEvent {
  return { id: gen(), type, entity, actor: 'pm@example.com', ts: `${day}T12:00:00.000Z`, source: 'human', data };
}
function created(title: string, estimate: number, day: string): FlowEvent {
  const id = gen();
  return { ...ev('task.created', id, { title, estimate }, day), id, entity: id };
}

/** A sprint with three tasks worth 10 points, burnt over four days. */
function sprintRun() {
  const sid = gen();
  const sprint = { ...ev('sprint.created', sid, { name: 'Sprint 1', startDate: '2026-09-01', endDate: '2026-09-04' }, '2026-09-01'), id: sid, entity: sid };
  const a = created('A', 5, '2026-09-01');
  const b = created('B', 3, '2026-09-01');
  const c = created('C', 2, '2026-09-01');
  const events = [
    sprint,
    ev('sprint.started', sid, {}, '2026-09-01'),
    a, b, c,
    ev('sprint.task_added', sid, { task: a.entity }, '2026-09-01'),
    ev('sprint.task_added', sid, { task: b.entity }, '2026-09-01'),
    ev('sprint.task_added', sid, { task: c.entity }, '2026-09-01'),
    ev('task.moved', a.entity, { to: 'done' }, '2026-09-02'),
    ev('task.moved', b.entity, { to: 'done' }, '2026-09-04'),
  ];
  return { events, state: project(events), sid };
}

describe('burndown', () => {
  it('reconstructs remaining points per day from the journal', () => {
    const { events, state, sid } = sprintRun();
    const chart = burndown(state, events, state.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(chart.committed).toBe(10);
    expect(chart.days.map((d) => d.remaining)).toEqual([10, 5, 5, 2]);
  });

  it('keeps the points and moves through the winning close in ULID order', () => {
    const { events, state, sid } = sprintRun();
    const next = gen();
    const [a, , c] = state.tasks;
    const journal = [
      ...events,
      ev('sprint.created', next, { name: 'Next' }, '2026-09-04'),
      ev('sprint.closed', sid, { carried: [c!.id] }, '2026-09-04'),
      ev('sprint.task_added', next, { task: c!.id }, '2026-09-04'),
      ev('task.updated', c!.id, { estimate: 21 }, '2026-09-04'),
      ev('task.moved', c!.id, { to: 'done' }, '2026-09-04'),
      ev('task.moved', a!.id, { to: 'in_progress' }, '2026-09-04'),
      ev('sprint.closed', sid, {}, '2026-09-04'),
    ].reverse();
    const closed = project(journal);
    const chart = burndown(closed, journal, closed.sprints[0]!)!;
    expect(chart).toMatchObject({ committed: 10, finalRemaining: 2 });
    expect(chart.days.map((d) => d.completed)).toEqual([0, 5, 0, 3]);
  });

  it('includes work finished after the planned end through the winning close', () => {
    const { events, state, sid } = sprintRun();
    const journal = [
      ...events,
      ev('task.moved', state.tasks[2]!.id, { to: 'done' }, '2026-09-05'),
      ev('sprint.closed', sid, {}, '2026-09-06'),
      ev('sprint.closed', sid, {}, '2026-09-07'),
    ].reverse();
    const closed = project(journal);
    const chart = burndown(closed, journal, closed.sprints[0]!)!;
    expect(chart.finalRemaining).toBe(0);
    expect(chart.days.at(-1)).toMatchObject({ date: '2026-09-06', remaining: 0 });
  });

  it('starts an idle sprint at its opening balance without crediting earlier completions twice', () => {
    const { events, state, sid } = sprintRun();
    const journal = [
      ...events,
      ev('sprint.updated', sid, { startDate: '2026-09-05', endDate: null }, '2026-09-04'),
      ev('sprint.closed', sid, { carried: [state.tasks[2]!.id] }, '2026-09-06'),
    ];
    const closed = project(journal);
    expect(burndown(closed, journal, closed.sprints[0]!)).toMatchObject({
      committed: 10, finalRemaining: 2,
      days: [
        { date: '2026-09-05', remaining: 2, completed: 0 },
        { date: '2026-09-06', remaining: 2, completed: 0 },
      ],
    });
  });

  it('returns reopened work to remaining and excludes cancelled work at close', () => {
    const { events, state, sid } = sprintRun();
    const [a, , c] = state.tasks;
    const journal = [
      ...events,
      ev('task.cancelled', c!.id, {}, '2026-09-04'),
      ev('task.reopened', a!.id, {}, '2026-09-04'),
      ev('sprint.closed', sid, {}, '2026-09-04'),
      ev('task.reopened', c!.id, {}, '2026-09-04'),
    ];
    const closed = project(journal);
    const chart = burndown(closed, journal, closed.sprints[0]!)!;
    expect(chart).toMatchObject({ committed: 8, finalRemaining: 5 });
    expect(chart.days.at(-1)!.completed).toBe(-2);
  });

  it('draws an ideal line from committed down to zero', () => {
    const { events, state, sid } = sprintRun();
    const chart = burndown(state, events, state.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(chart.days[0]!.ideal).toBe(10);
    expect(chart.days.at(-1)!.ideal).toBeCloseTo(0, 5);
  });

  it('records what was completed on each day', () => {
    const { events, state, sid } = sprintRun();
    const chart = burndown(state, events, state.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(chart.days.map((d) => d.completed)).toEqual([0, 5, 0, 3]);
  });

  it('puts points back when a task is reopened', () => {
    // A task can be completed and then moved back; counting "done" once would
    // show work that no longer exists as finished.
    const { events, state, sid } = sprintRun();
    const done = state.tasks.find((t) => t.title === 'A')!;
    const withReopen = [...events, ev('task.moved', done.id, { to: 'in_progress' }, '2026-09-03')];
    const chart = burndown(project(withReopen), withReopen, project(withReopen).sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(chart.days[2]!.remaining).toBe(10);
  });

  it('never charts past today for an open sprint', () => {
    const { events, state, sid } = sprintRun();
    const chart = burndown(state, events, state.sprints.find((s) => s.id === sid)!, '2026-09-02')!;
    expect(chart.days.map((d) => d.date)).toEqual(['2026-09-01', '2026-09-02']);
  });

  it('excludes cancelled tasks from the commitment', () => {
    const { events, state, sid } = sprintRun();
    const c = state.tasks.find((t) => t.title === 'C')!;
    const withCancel = [...events, ev('task.cancelled', c.id, {}, '2026-09-02')];
    const st = project(withCancel);
    const chart = burndown(st, withCancel, st.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(chart.committed).toBe(8);
  });

  it('returns null when the sprint has no tasks', () => {
    const sid = gen();
    const sprint = { ...ev('sprint.created', sid, { name: 'Empty' }, '2026-09-01'), id: sid, entity: sid };
    const st = project([sprint]);
    expect(burndown(st, [sprint], st.sprints[0]!)).toBeNull();
  });

  it('infers dates when the sprint has none', () => {
    const sid = gen();
    const sprint = { ...ev('sprint.created', sid, { name: 'No dates' }, '2026-09-01'), id: sid, entity: sid };
    const a = created('A', 5, '2026-09-01');
    const events = [sprint, a, ev('sprint.task_added', sid, { task: a.entity }, '2026-09-01')];
    const st = project(events);
    const chart = burndown(st, events, st.sprints[0]!, '2026-09-03');
    expect(chart).not.toBeNull();
    expect(chart!.days.length).toBeGreaterThan(0);
  });
});

describe('finalRemaining', () => {
  it('is null while the sprint is still open', () => {
    // An open sprint has no final anything: the number would change tomorrow.
    const { events, state, sid } = sprintRun();
    const chart = burndown(state, events, state.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(chart.finalRemaining).toBeNull();
  });

  it('is what was left on the last day once the sprint is closed', () => {
    // 10 points committed, 5 and 3 finished: 2 carried over. The field was
    // documented as non-null for a closed sprint and computed as `null : null`,
    // so it was always null and the one number the field exists for — what the
    // sprint did not finish — was never in the response.
    const { events, sid } = sprintRun();
    const closed = [...events, ev('sprint.closed', sid, {}, '2026-09-04')];
    const state = project(closed);
    const chart = burndown(state, closed, state.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(chart.finalRemaining).toBe(2);
  });
});

describe('renderBurndown', () => {
  it('draws one row per day with the remaining number', () => {
    const { events, state, sid } = sprintRun();
    const chart = burndown(state, events, state.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    const out = renderBurndown(chart);
    expect(out.split('\n').filter((l) => l.includes('█')).length).toBe(4);
    expect(out).toContain('10 points committed');
  });

  it('says plainly when the team is behind the ideal line', () => {
    const { events, state, sid } = sprintRun();
    const chart = burndown(state, events, state.sprints.find((s) => s.id === sid)!, '2026-09-04')!;
    expect(renderBurndown(chart)).toMatch(/behind the ideal line/i);
  });

  it('handles a sprint with no estimates without dividing by zero', () => {
    const chart = { sprintName: 'S', committed: 0, days: [], finalRemaining: null };
    expect(renderBurndown(chart)).toMatch(/nothing to burn down/i);
  });
});
