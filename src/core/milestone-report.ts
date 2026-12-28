import type { FlowEvent } from './event.js';
import { finishedAt, mondayOf, windowEnding, type Window, type WeekRow } from './flow.js';
import {
  CANCELLED_STATUS, TERMINAL_STATUS, project, startedAtEvent, type Milestone, type ProjectState,
} from './projection.js';

export interface MilestoneWeek {
  /** UTC Monday and the date of the last observation in this week. */
  week: string;
  date: string;
  /** Known points for all members and for open members, respectively. */
  scope: number;
  remaining: number;
  tasks: number;
  open: number;
  unestimated: number;
}

export interface MilestoneReport {
  milestone: Pick<Milestone, 'id' | 'label' | 'name' | 'due' | 'status'>;
  asOf: string;
  weeklyRemaining: MilestoneWeek[];
  unestimatedRatio: number | null;
  window: Window;
  throughput: Pick<WeekRow, 'week' | 'finished'>[];
  forecastRange: { from: string; to: string } | null;
  notes: string[];
}

function offset(day: string, days: number): string {
  return new Date(Date.parse(day) + days * 86_400_000).toISOString().slice(0, 10);
}

function utcDay(ts: string): string | null {
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return null;
  // Date.parse silently rolls e.g. February 30 into March. Check the
  // calendar date before applying the timestamp's timezone offset.
  const local = ts.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(local) || offset(local, 0) !== local) return null;
  const day = new Date(ms).toISOString().slice(0, 10);
  return day >= '0001-01-01' && day <= '9999-12-31' ? day : null;
}

interface DatedEvent {
  day: string;
  event: FlowEvent;
}

function through(events: readonly FlowEvent[], asOf: string, closedBy: string | null): DatedEvent[] {
  const eligible: DatedEvent[] = [];
  for (const event of events) {
    if (closedBy !== null && event.id >= closedBy) continue;
    const day = utcDay(event.ts);
    if (day === null || (closedBy === null && day > asOf)) continue;
    // ULID decides what was present at close. A fast clock can put that
    // work in the final snapshot, but cannot extend the chart past close.
    eligible.push({ day: day > asOf ? asOf : day, event });
  }
  return eligible.sort((a, b) => (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0));
}

type Changes<T> = Array<[day: string, value: T | undefined]>;

interface Track {
  created: string;
  baseline: number | null;
  deleted?: string;
  membership: Changes<string>;
  estimate: Changes<number>;
  status: Changes<string>;
}

// Walk snapshots backwards. The highest eligible ULID wins even when clocks
// disagree. Anything later than this snapshot can never affect an earlier one.
function valueAt<T>(changes: Changes<T>, day: string): T | undefined {
  while (changes.length && changes.at(-1)![0] > day) changes.pop();
  return changes.at(-1)?.[1];
}

function history(
  state: ProjectState,
  events: readonly DatedEvent[],
  milestone: Milestone,
  asOf: string,
): MilestoneWeek[] {
  const tracks = new Map<string, Track>();
  // As in project(), a creation seeds the baseline even when its ULID
  // sorts after an estimate change or assignment from another machine.
  for (const { day, event: e } of events) {
    if (e.type !== 'task.created' || tracks.has(e.entity)) continue;
    const estimate = e.data?.['estimate'];
    tracks.set(e.entity, {
      created: day,
      baseline: typeof estimate === 'number' ? estimate : null,
      membership: [], estimate: [], status: [],
    });
  }

  let first: string | undefined;
  const members = new Set<Track>();
  for (const { day, event: e } of events) {
    const data = e.data ?? {};
    const id = e.type === 'milestone.task_added' ? data['task'] : e.entity;
    if (typeof id !== 'string') continue;
    const t = tracks.get(id);
    if (!t) continue;
    if (t.deleted !== undefined) {
      if (e.type === 'task.created') {
        // Creation wins over a lower-ULID delete. Reset to the baseline
        // only in snapshots where that deletion has already taken effect.
        t.membership.push([t.deleted, undefined]);
        t.status.push([t.deleted, undefined]);
        t.estimate.push([t.deleted, undefined]);
        delete t.deleted;
        continue;
      }
      // A higher ULID can carry an earlier date. Keep changes visible
      // before deletion, including an even earlier deletion.
      if (day >= t.deleted) continue;
    }
    if (e.type === 'milestone.task_added') {
      t.membership.push([day, e.entity]);
      if (e.entity === milestone.id) {
        members.add(t);
        if (first === undefined || day < first) first = day;
      }
    } else if (e.type === 'task.updated' && typeof data['estimate'] === 'number') {
      t.estimate.push([day, data['estimate']]);
    } else if (e.type === 'task.moved' && typeof data['to'] === 'string' && data['to']) {
      t.status.push([day, data['to']]);
    } else if (e.type === 'task.cancelled') {
      t.status.push([day, CANCELLED_STATUS]);
    } else if (e.type === 'task.reopened') {
      t.status.push([day, startedAtEvent(state.startedChanges, e.id)]);
    } else if (e.type === 'task.deleted') {
      t.deleted = day;
    }
  }

  return first === undefined ? [] : snapshots(members, milestone.id, first, asOf);
}

function snapshots(members: Set<Track>, milestoneId: string, first: string, asOf: string): MilestoneWeek[] {
  const rows: MilestoneWeek[] = [];
  for (let date = asOf; date >= first;) {
    const week = mondayOf(date);
    const row = { week, date, scope: 0, remaining: 0, tasks: 0, open: 0, unestimated: 0 };
    for (const t of members) {
      if (t.created > date || (t.deleted !== undefined && t.deleted <= date)) continue;
      if (valueAt(t.membership, date) !== milestoneId) continue;
      const status = valueAt(t.status, date);
      if (status === CANCELLED_STATUS) continue;
      const points = valueAt(t.estimate, date) ?? t.baseline;
      row.tasks++;
      if (points === null) row.unestimated++;
      row.scope += points ?? 0;
      if (status !== TERMINAL_STATUS) {
        row.open++;
        row.remaining += points ?? 0;
      }
    }
    rows.push(row);
    date = offset(week, -1);
  }
  return rows.reverse();
}

function projectWeeks(state: ProjectState, window: Window): MilestoneReport['throughput'] {
  const weeks = new Map<string, number>();
  const current = mondayOf(window.to);
  // The first Monday on or after the window opens. Even on Sunday the
  // current week still has time left, so it is never a sample.
  for (let week = mondayOf(offset(window.from, 6)); week < current; week = offset(week, 7)) {
    weeks.set(week, 0);
  }
  for (const task of state.tasks) {
    const finished = finishedAt(task);
    if (finished === null) continue;
    const day = utcDay(finished);
    if (day === null) continue;
    const week = mondayOf(day);
    if (weeks.has(week)) weeks.set(week, weeks.get(week)! + 1);
  }
  return Array.from(weeks, ([week, finished]) => ({ week, finished }));
}

function forecast(
  closed: boolean,
  latest: MilestoneWeek | undefined,
  throughput: MilestoneReport['throughput'],
  today: string,
  notes: string[],
): MilestoneReport['forecastRange'] {
  if (closed) notes.push('No forecast for a closed milestone.');
  else if (!latest?.tasks) notes.push('No forecast because the milestone is empty.');
  else if (!latest.open) notes.push('No forecast because there are no open tasks.');
  else if (throughput.length < 2) notes.push('A forecast needs at least two complete weeks of project throughput.');
  else {
    const counts = throughput.map((w) => w.finished);
    const slowest = Math.min(...counts);
    const fastest = Math.max(...counts);
    if (slowest === 0) {
      notes.push('A week with zero finishes leaves no upper bound for completion.');
    } else {
      notes.push('The range assumes the project devotes its full pace to this milestone, with no new tasks.');
      return {
        from: offset(today, 7 * (Math.ceil(latest.open / fastest) - 1) + 1),
        to: offset(today, 7 * Math.ceil(latest.open / slowest)),
      };
    }
  }
  return null;
}

export function milestoneReport(
  state: ProjectState,
  events: readonly FlowEvent[],
  milestone: Milestone,
  today: Date,
  windowDays: number,
): MilestoneReport {
  const { id, label, name, due, status, closedBy } = milestone;
  const window = windowEnding(today, windowDays);
  const closed = status === 'closed';
  const notes: string[] = [];
  const close = closed ? events.find((e) => e.id === closedBy) : undefined;
  const closeDay = close ? utcDay(close.ts) : null;
  const asOf = closeDay ?? window.to;
  const eligible = through(events, asOf, closedBy);
  if (closed && !closeDay) notes.push('Weekly history needs a valid close date.');

  const weeklyRemaining = closed && !closeDay ? [] : history(state, eligible, milestone, asOf);
  const latest = weeklyRemaining.at(-1);
  const unestimatedRatio = latest?.tasks ? latest.unestimated / latest.tasks : null;
  if (unestimatedRatio !== null && unestimatedRatio >= 0.3) {
    notes.push('Warning — at least 30% of milestone tasks are unestimated.');
  }
  if (weeklyRemaining.some((w) => w.unestimated > 0)) {
    notes.push('Point totals omit missing estimates. An explicit zero counts as estimated.');
  }

  // Usually the supplied state is already current. Only a future or invalid
  // event requires a fresh fold to recover the project finishes as of today.
  const current = !closed && eligible.length !== events.length
    ? project(eligible.map(({ event }) => event))
    : state;
  const throughput = closed ? [] : projectWeeks(current, window);
  const forecastRange = forecast(closed, latest, throughput, asOf, notes);
  return {
    milestone: { id, label, name, due, status },
    asOf, weeklyRemaining, unestimatedRatio, window, throughput, forecastRange, notes,
  };
}
