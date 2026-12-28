import type { FlowEvent } from './event.js';
import { startedAtEvent, type ProjectState, type Sprint } from './projection.js';
import { sprintPointTotals } from './velocity.js';

/**
 * Burnup, reconstructed from the journal: scope and done, day by day (KAD-15).
 *
 * The question a burndown structurally cannot answer: was the goal missed, or
 * did the goal grow? A flat burndown looks the same whether nobody finished
 * anything or every finished point was replaced by a new one. Two lines tell
 * them apart.
 *
 * Scope follows membership and estimates at the end of each UTC day.
 * The closing row uses the accepted close snapshot for both scope and done.
 * The journal records tasks moving between sprints and being cancelled. It
 * has no `sprint.task_removed` event for removing a task directly.
 */

export interface BurnupDay {
  date: string;
  /** Points in the sprint at the end of the day, or at the winning close. */
  scope: number;
  /** Of those, points done. */
  done: number;
}

export interface Burnup {
  sprintName: string;
  days: BurnupDay[];
  /** Scope on the first charted day. */
  scopeAtStart: number;
  /** Scope at the end of the last charted day, or at the winning close. */
  scopeNow: number;
  /** scopeNow − scopeAtStart: how much the goal grew (negative if it shrank). */
  scopeAdded: number;
  /** Points done at the winning close. Null while the sprint is still open. */
  finalDone: number | null;
}

export const burnupScopeNotes = [
  'Scope can decrease when an estimate is reduced, a task is cancelled, or a task moves to another sprint.',
  'The journal has no event for taking a task out of a sprint.',
] as const;

const DAY_MS = 86_400_000;
const isoDay = (value: string | number): string => new Date(value).toISOString().slice(0, 10);

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let t = Date.parse(`${from}T00:00:00.000Z`); t <= Date.parse(`${to}T00:00:00.000Z`); t += DAY_MS) {
    out.push(isoDay(t));
  }
  return out;
}

/** What one task looked like at the end of a day, as far as burnup cares. */
interface Track {
  /** [day, sprint id] — the last one on or before a day is where the task was. */
  membership: Array<[string, string]>;
  estimate: Array<[string, number]>;
  status: Array<[string, string]>;
}

/** The last value recorded on or before `day`. Entries are in ULID order. */
function at<T>(entries: ReadonlyArray<[string, T]>, day: string): T | undefined {
  let value: T | undefined;
  for (const [d, v] of entries) {
    if (d > day) break;
    value = v;
  }
  return value;
}

export function burnup(
  state: ProjectState,
  events: readonly FlowEvent[],
  sprint: Sprint,
  today: string = isoDay(Date.now()),
): Burnup | null {
  // Ordering comes from the ULID, never from the order the files were read in
  // or from `ts` (I1, I2).
  const ordered = [...events].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const ignoredAdditionIds = new Set(state.rejected.map((e) => e.id));
  if (sprint.status === 'closed') {
    // Pending additions never became part of the journal's accepted history.
    for (const e of state.pending) {
      if (e.type === 'sprint.task_added') ignoredAdditionIds.add(e.id);
    }
  }
  const tracks = new Map<string, Track>();
  const track = (id: string): Track => {
    let t = tracks.get(id);
    if (t === undefined) {
      t = { membership: [], estimate: [], status: [] };
      tracks.set(id, t);
    }
    return t;
  };

  let closeDay: string | undefined;
  for (const e of ordered) {
    // Carry-over writes the next sprint's membership just after the close.
    // Stop at the closing event, even when both events share the same day.
    if (e.id === sprint.closedBy) {
      closeDay = isoDay(e.ts);
      break;
    }
    const d = isoDay(e.ts);
    const data = e.data ?? {};
    if (e.type === 'sprint.task_added' && typeof data['task'] === 'string') {
      // A merged move into a closed sprint leaves the previous membership intact.
      if (ignoredAdditionIds.has(e.id)) continue;
      track(data['task']).membership.push([d, e.entity]);
    } else if (e.type === 'task.created') {
      if (typeof data['estimate'] === 'number') track(e.entity).estimate.push([d, data['estimate']]);
      if (typeof data['sprint'] === 'string') track(e.entity).membership.push([d, data['sprint']]);
    } else if (e.type === 'task.updated' && typeof data['estimate'] === 'number') {
      track(e.entity).estimate.push([d, data['estimate']]);
    } else if (e.type === 'task.moved' && typeof data['to'] === 'string') {
      track(e.entity).status.push([d, data['to']]);
    } else if (e.type === 'task.cancelled') {
      track(e.entity).status.push([d, 'cancelled']);
    } else if (e.type === 'task.reopened') {
      track(e.entity).status.push([d, startedAtEvent(state.startedChanges, e.id)]);
    }
  }
  // Entries were pushed in ULID order; a day-keyed lookup needs them by day too.
  for (const t of tracks.values()) {
    for (const list of [t.membership, t.estimate, t.status] as Array<Array<[string, unknown]>>) {
      list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
  }

  const ever = [...tracks.entries()].filter(([, t]) => t.membership.some(([, s]) => s === sprint.id));
  if (ever.length === 0) return null;

  const firstDay = ever.map(([, t]) => t.membership.find(([, s]) => s === sprint.id)![0]).sort()[0]!;
  const start = sprint.startDate ?? firstDay;
  const lastActivity = ever
    .flatMap(([, t]) => [...t.membership, ...t.estimate, ...t.status].map(([day]) => day))
    .sort()
    .at(-1)!;
  const rawEnd = closeDay ?? sprint.endDate ?? lastActivity;
  const end = sprint.status === 'closed' ? rawEnd : rawEnd < today ? rawEnd : today;
  const chartStart = closeDay !== undefined && (closeDay < start || closeDay < firstDay) ? closeDay : start;
  if (end < chartStart) return null;

  const days = eachDay(chartStart, end).map((date) => {
    // The accepted close freezes replay order, even when event clocks disagree.
    // Keep using UTC day history for the points before it.
    if (date === closeDay && sprint.atClose !== null) {
      const { committed: scope, velocity: done } = sprintPointTotals(sprint.atClose);
      return { date, scope, done };
    }

    let scope = 0;
    let done = 0;
    for (const [, t] of ever) {
      if (at(t.membership, date) !== sprint.id) continue;
      const status = at(t.status, date);
      if (status === 'cancelled') continue;
      const points = at(t.estimate, date) ?? 0;
      scope += points;
      if (status === 'done') done += points;
    }
    return { date, scope, done };
  });

  const scopeAtStart = days[0]?.scope ?? 0;
  const scopeNow = days.at(-1)?.scope ?? 0;
  return {
    sprintName: sprint.name,
    days,
    scopeAtStart,
    scopeNow,
    scopeAdded: scopeNow - scopeAtStart,
    finalDone: sprint.status === 'closed' ? (days.at(-1)?.done ?? 0) : null,
  };
}

/** Two bars per day: done in full blocks, the rest of the scope in light ones. */
export function renderBurnup(chart: Burnup, width = 40): string {
  const peak = Math.max(1, ...chart.days.map((d) => d.scope));
  const grew =
    chart.scopeAdded > 0
      ? `the goal grew by ${chart.scopeAdded} point${chart.scopeAdded === 1 ? '' : 's'}`
      : chart.scopeAdded < 0
        ? `the goal shrank by ${-chart.scopeAdded} point${chart.scopeAdded === -1 ? '' : 's'}`
        : 'the goal did not change';
  const lines = [
    `"${chart.sprintName}" — ${chart.scopeAtStart} points at the start, ${chart.scopeNow} now: ${grew}`,
    '',
  ];
  for (const day of chart.days) {
    const done = Math.round((day.done / peak) * width);
    const scope = Math.round((day.scope / peak) * width);
    const bar = '█'.repeat(done) + '░'.repeat(Math.max(0, scope - done)) + ' '.repeat(Math.max(0, width - scope));
    lines.push(`${day.date.slice(5)}  ${bar} ${String(day.done).padStart(3)} / ${day.scope}`);
  }
  lines.push(
    '',
    '█ done   ░ in the sprint, not done',
    ...burnupScopeNotes,
  );
  return lines.join('\n');
}
