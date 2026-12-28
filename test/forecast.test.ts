import { describe, it, expect } from 'vitest';
import { forecastReport, ForecastInputError, type ForecastQuery } from '../src/core/forecast.js';
import type { FlowEvent } from '../src/core/event.js';
import { project } from '../src/core/projection.js';

const today = '2026-03-01T12:00:00Z';

function event(n: number, type: FlowEvent['type'], ts = today, data = {}, task = n): FlowEvent {
  const id = (i: number): string => String(i).padStart(26, '0');
  return { id: id(n), type, entity: id(task), ts, actor: 'p@x', source: 'human', data };
}

describe('forecast anchor', () => {
  it('retains only the highest valid ULID and its timestamp, even for non-task events and skewed clocks', () => {
    const first = event(1, 'task.created', today, { title: 'A' });
    const last = event(2, 'note.recorded', '2026-02-28T00:00:00Z', { text: 'B' });
    const invalid = { ...last, id: 'zzz' };
    expect(project([last, invalid, first]).lastEvent).toEqual({ id: last.id, ts: last.ts });
    expect(project([]).lastEvent).toBeNull();
  });
});

function completions(n = 10, ts = today): FlowEvent[] {
  const events: FlowEvent[] = [];
  for (let i = 1; i <= n; i++) {
    events.push(event(i, 'task.created', ts, { title: 'A' }));
    events.push(event(i + n, 'task.moved', ts, { to: 'done' }, i));
  }
  return events;
}

const configured = event(21, 'board.configured', today, { started: 'doing' });
const history = [...completions(), configured];

describe('forecast history', () => {
  it('leaves an empty journal undated, even for a by-date query', () => {
    const report = forecastReport(project([]), { by: '2000-01-01' });
    expect(report).toMatchObject({
      asOf: null, window: null, lastEventId: null, simulations: 0, sampleSize: 0, percentiles: null,
    });
    expect(report.notes.join(' ')).toContain('10');
  });

  it('withholds predictions at nine completions and explains the threshold', () => {
    const report = forecastReport(project(completions(9)), { items: 6 });
    expect(report).toMatchObject({
      window: { from: '2026-01-31', to: '2026-03-01', days: 30 },
      sampleSize: 9, simulations: 0, percentiles: null,
    });
    expect(report.notes.join(' ')).toContain('10');
  });

  it('counts only current finishes, with the final done after a reopen replacing the first', () => {
    const state = project([
      ...completions(6),
      event(13, 'task.cancelled', today, {}, 1),
      event(14, 'task.deleted', today, {}, 2),
      event(15, 'task.reopened', today, {}, 3),
      event(16, 'task.reopened', today, {}, 4),
      event(17, 'task.moved', '2026-01-10T00:00:00Z', { to: 'done' }, 4),
      event(18, 'task.reopened', today, {}, 5),
      event(19, 'task.moved', today, { to: 'done' }, 5),
    ]);
    expect(forecastReport(state, { items: 1 }).sampleSize).toBe(2);
  });

  it.each([
    ['2026-01-30T19:00:00-05:00', 1],
    ['2026-01-31T00:59:59+01:00', 0],
    ['2026-03-02T01:59:59+02:00', 1],
    ['2026-03-01T19:00:00-05:00', 0],
    ['2026-02-30T12:00:00Z', 0],
  ] as const)('converts the anchor and completion %s to UTC before counting', (ts, sampleSize) => {
    const state = project([
      ...completions(1, ts),
      event(3, 'note.recorded', '2026-03-02T01:00:00+02:00', { text: 'Done' }),
    ]);
    expect(forecastReport(state, { items: 1 })).toMatchObject({
      window: { from: '2026-01-31', to: '2026-03-01', days: 30 },
      asOf: '2026-03-01', sampleSize,
    });
  });
});

describe('daily simulations', () => {
  it('starts tomorrow and includes the deadline at constant throughput', () => {
    const state = project(history);
    expect(forecastReport(state, { items: 11 }, 1)).toMatchObject({
      query: { items: 11 }, asOf: '2026-03-01', started: 'doing', lastEventId: configured.id,
      window: { from: '2026-03-01', to: '2026-03-01', days: 1 },
      unit: 'calendar days', sampleSize: 10, simulations: 10_000, horizonDays: 730,
      percentiles: { p50: '2026-03-03', p85: '2026-03-03', p95: '2026-03-03' },
    });
    expect(forecastReport(state, { by: '2026-03-03' }, 1)).toMatchObject({
      query: { by: '2026-03-03' }, unit: 'tasks', percentiles: { p50: 20, p85: 20, p95: 20 },
    });
  });

  it('replays the same draws across permutations, with idle days in the sample', () => {
    const state = project(history);
    // Independent reference: draw 0 or 10 each day. By day ten the number
    // of active days is binomial(10, 0.5). To finish 30 takes three active days.
    const report = forecastReport(state, { items: 30 }, 2);
    expect(report.percentiles).toEqual({ p50: '2026-03-06', p85: '2026-03-09', p95: '2026-03-12' });
    expect(forecastReport(state, { by: '2026-03-11' }, 2).percentiles).toEqual({ p50: 50, p85: 70, p95: 80 });
    expect(forecastReport(project([...history].reverse()), { items: 30 }, 2)).toEqual(report);
    const next = event(22, 'note.recorded', today, { text: 'New seed' });
    expect(forecastReport(project([...history, next]), { items: 30 }, 2).percentiles?.p50).toBe('2026-03-07');
    expect(forecastReport(state, { items: 30 }, 2)).toEqual(report);
  });

  it('keeps unfinished trials in the ranks without claiming a finish at the horizon', () => {
    const state = project(history);
    const sparse = forecastReport(state, { items: 1 }, 730);
    expect(sparse.percentiles).toEqual({ p50: '2027-07-13', p85: null, p95: null });
    expect(sparse.notes.join(' ')).toContain('730');
    expect(forecastReport(state, { items: Number.MAX_SAFE_INTEGER }).percentiles)
      .toEqual({ p50: null, p85: null, p95: null });
    expect(forecastReport(state, { items: 7300 }, 1).percentiles?.p95).toBe('2028-02-29');
    expect(forecastReport(state, { by: '2028-02-29' }, 1).percentiles?.p50).toBe(7300);
  });
});

describe('forecast validation before the minimum history check', () => {
  it.each([0, -1, 1.5, NaN, Infinity, 2 ** 53])('rejects an invalid task count %s', (items) => {
    expect(() => forecastReport(project([]), { items })).toThrow(ForecastInputError);
  });

  it.each([0, -1, 1.5, 731, NaN])('rejects an invalid window %s', (days) => {
    expect(() => forecastReport(project([]), { items: 1 }, days)).toThrow(ForecastInputError);
  });

  it.each(['2026-02-28', '2026-03-01', '2028-03-01', '2027-02-29', '2026-3-2', '2026-03-02T00:00:00Z'])(
    'rejects deadlines outside the date format or next 730 days (%s)', (by) => {
      expect(() => forecastReport(project([configured]), { by })).toThrow(ForecastInputError);
    },
  );

  it('requires just one mode and a real year even before the first event', () => {
    for (const query of [{}, { items: 1, by: '2026-03-02' }, { by: '0000-02-01' }, { by: '2026-02-30' }]) {
      expect(() => forecastReport(project([]), query as ForecastQuery)).toThrow(ForecastInputError);
    }
  });

  it('rejects out-of-range years instead of emitting truncated ISO dates', () => {
    for (const ts of [
      '0001-01-01T00:00:00Z', '9999-12-31T00:00:00Z',
      '0001-01-01T00:30:00+01:00', '9999-12-31T23:30:00-01:00',
    ]) {
      expect(() => forecastReport(project(completions(10, ts)), { items: 1 })).toThrow(ForecastInputError);
    }
  });
});
