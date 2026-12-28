import { finishedAt, windowEnding, type Window } from './flow.js';
import type { ProjectState } from './projection.js';

export type ForecastQuery = { items: number } | { by: string };

export class ForecastInputError extends RangeError {}

interface Ranks<T> {
  p50: T;
  p85: T;
  p95: T;
}

export interface ForecastReport {
  query: ForecastQuery;
  asOf: string | null;
  window: Window | null;
  started: string;
  lastEventId: string | null;
  sampleSize: number;
  simulations: number;
  horizonDays: number;
  unit: 'calendar days' | 'tasks';
  notes: string[];
  percentiles: Ranks<string | null> | Ranks<number> | null;
}

const DAY = 86_400_000;
const TRIALS = 10_000;
const HORIZON = 730;
const MINIMUM = 10;

// Check the local date before converting a timestamp to UTC. Date.parse
// would otherwise count February 30 as a completion in March.
function realDate(date: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < '0001-01-01') return false;
  const ms = Date.parse(date);
  return Number.isFinite(ms) && new Date(ms).toISOString().startsWith(date);
}

function checkInputs(query: ForecastQuery, windowDays: number): void {
  if (!Number.isInteger(windowDays) || windowDays < 1 || windowDays > HORIZON) {
    throw new ForecastInputError(`--since must be between 1 and ${HORIZON} calendar days.`);
  }
  if (('by' in query) === ('items' in query)) {
    throw new ForecastInputError('Choose exactly one of --items N or --by YYYY-MM-DD.');
  }
  if ('items' in query) {
    if (!Number.isSafeInteger(query.items) || query.items < 1) {
      throw new ForecastInputError('--items must be a positive safe integer.');
    }
  } else if (!realDate(query.by)) {
    throw new ForecastInputError('--by must be a real date in YYYY-MM-DD format.');
  }
}

// FNV-1a folds all 26 characters into a nonzero xorshift32 state. Fixed
// 32-bit operations keep the sequence identical on every JavaScript engine.
function seed(id: string): number {
  let value = 2166136261;
  for (const c of id) value = Math.imul(value ^ c.charCodeAt(0), 16777619);
  return value || 1;
}

function ranks<T>(values: Float64Array, format: (value: number) => T): Ranks<T> {
  values.sort();
  const at = (q: number): T => format(values[Math.ceil(values.length * q) - 1]!);
  return { p50: at(0.5), p85: at(0.85), p95: at(0.95) };
}

function simulate(
  daily: number[], lastId: string, asOf: number, days: number, target: number | null,
): Ranks<string | null> | Ranks<number> {
  let rng = seed(lastId);
  const counts = new Float64Array(TRIALS);
  // Unfinished paths still occupy the right tail in the ranked distribution.
  const finishes = new Float64Array(TRIALS).fill(Infinity);
  let unfinished = TRIALS;
  for (let day = 1; day <= days && unfinished; day++) {
    // One draw per path, even after hitting a target. Thus path i sees the
    // same days in both modes, regardless of the requested count or date.
    for (let i = 0; i < TRIALS; i++) {
      rng ^= rng << 13;
      rng ^= rng >>> 17;
      rng ^= rng << 5;
      const index = Math.floor(((rng >>> 0) / 2 ** 32) * daily.length);
      counts[i] = counts[i]! + daily[index]!;
      if (target !== null && finishes[i] === Infinity && counts[i]! >= target) {
        finishes[i] = day;
        unfinished--;
      }
    }
  }
  if (target === null) return ranks(counts, (n) => n);
  return ranks(finishes, (n) => n === Infinity ? null : new Date(asOf + n * DAY).toISOString().slice(0, 10));
}

export function forecastReport(state: ProjectState, query: ForecastQuery, windowDays = 30): ForecastReport {
  checkInputs(query, windowDays);
  const last = state.lastEvent;
  const report: ForecastReport = {
    query, asOf: null, window: null, started: state.started, lastEventId: last?.id ?? null,
    sampleSize: 0, simulations: 0, horizonDays: HORIZON, unit: 'items' in query ? 'calendar days' : 'tasks',
    notes: [], percentiles: null,
  };
  const minimum = `A forecast needs at least ${MINIMUM} completed tasks in the window.`;
  if (!last) {
    report.notes.push('The journal is empty.', minimum);
    return report;
  }

  // Bound UTC dates before windowEnding slices an extended ISO year.
  const asOf = Math.floor(Date.parse(last.ts) / DAY) * DAY;
  const days = 'by' in query ? (Date.parse(query.by) - asOf) / DAY : HORIZON;
  const start = asOf - (windowDays - 1) * DAY;
  if (!realDate(last.ts.slice(0, 10)) || !Number.isFinite(asOf)
    || start < Date.parse('0001-01-01') || asOf + Math.max(0, days) * DAY > Date.parse('9999-12-31')) {
    throw new ForecastInputError('The forecast needs valid calendar dates in years 0001 through 9999.');
  }
  const window = windowEnding(new Date(asOf), windowDays);
  if (days < 1 || days > HORIZON) {
    throw new ForecastInputError(`--by must be within the next ${HORIZON} calendar days after ${window.to}.`);
  }
  report.asOf = window.to;
  report.window = window;
  const daily = new Array<number>(windowDays).fill(0);
  for (const task of state.tasks) {
    const ts = finishedAt(task);
    if (ts === null || !realDate(ts.slice(0, 10))) continue;
    const day = Math.floor((Date.parse(ts) - start) / DAY);
    if (day >= 0 && day < windowDays) {
      daily[day] = daily[day]! + 1;
      report.sampleSize++;
    }
  }
  if (report.sampleSize < MINIMUM) {
    report.notes.push(minimum);
    return report;
  }

  report.simulations = TRIALS;
  report.percentiles = simulate(daily, last.id, asOf, days, 'items' in query ? query.items : null);
  report.notes.push(
    'Each future UTC calendar day samples a historical daily task count with replacement, including idle days.',
    'items' in query
      ? 'Each date is the first day by which that share of simulations finished the requested tasks.'
      : 'Each count is an ascending percentile of tasks finished by the end of the date. Actual delivery can be lower.',
  );
  if (report.percentiles.p95 === null) {
    report.notes.push(`A missing date means the percentile was not reached within ${HORIZON} calendar days.`);
  }
  return report;
}
