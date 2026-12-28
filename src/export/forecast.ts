import type { ForecastReport } from '../core/forecast.js';

/** Keep the interpretation and the labels identical on screen and on disk. */
export function forecastView(r: ForecastReport, days: number) {
  const { query, asOf, window, percentiles } = r;
  const question = 'items' in query
    ? `When will ${query.items} ${query.items === 1 ? 'task' : 'tasks'} finish?`
    : `How many tasks will finish by ${query.by} UTC?`;
  const duration = `${days} calendar ${days === 1 ? 'day' : 'days'}`;
  const sample = `${r.sampleSize} completed ${r.sampleSize === 1 ? 'task' : 'tasks'}`;
  const history = window
    ? `${sample} from ${window.from} to ${window.to} UTC (${duration}).`
    : `Requested history of ${duration}. No journal date available.`;
  const rows = Object.entries(percentiles ?? {}).map(([rank, value]) => ({
    rank, value: value === null ? `Beyond ${r.horizonDays} days` : String(value),
  }));
  const details = [
    `${r.simulations.toLocaleString('en-US')} simulations · ${r.horizonDays} calendar days maximum.`,
    ...r.notes,
  ];
  if (percentiles) {
    if (typeof percentiles.p85 === 'number') {
      const count = percentiles.p85 === 0 ? 'no tasks' : `${percentiles.p85} or fewer tasks`;
      details.push(`At least 85% of simulations finished ${count} by the deadline.`);
    }
    details.push('The simulations assume the recent pace continues. Actual results may differ.');
  }
  return {
    question, history, rows, details,
    anchor: asOf ? `As of ${asOf} UTC.` : '',
    column: 'items' in query ? 'Finish by (UTC)' : 'Tasks finished',
    boundary: `Work starts at “${r.started}”.`,
    seed: r.lastEventId ? `Seed from journal event ${r.lastEventId}.` : '',
  };
}

export type ForecastView = ReturnType<typeof forecastView>;

export function renderForecast(v: ForecastView): string {
  return [
    `Forecast · ${v.question}`,
    [v.anchor, v.history].filter(Boolean).join(' '),
    ...(v.rows.length ? ['', `       ${v.column}`, ...v.rows.map((r) => `  ${r.rank}  ${r.value}`)] : []),
    '', ...v.details, [v.boundary, v.seed].filter(Boolean).join(' '),
  ].join('\n');
}
