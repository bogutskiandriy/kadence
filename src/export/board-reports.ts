import type { FlowEvent } from '../core/event.js';
import { cfdReport, flowReport } from '../core/flow.js';
import { milestoneReport } from '../core/milestone-report.js';
import type { ProjectState } from '../core/projection.js';
import { velocitySeries } from '../core/velocity.js';

const WINDOW_DAYS = 30;

/** Both formats get the same unescaped text and numbers, dated to the board stamp. */
export function boardReports(state: ProjectState, today: Date, events?: readonly FlowEvent[]) {
  const flow = flowReport(state, today, WINDOW_DAYS);
  const { cycleTime: cycle, window } = flow;
  const dates = `${window.from} to ${window.to} UTC (${window.days} days)`;
  const cfd = cfdReport(state, today, WINDOW_DAYS);
  // Sample weekly and always include today, as in the terminal report.
  const rows = cfd.days
    .filter((_, i) => i % 7 === 0 || i === cfd.days.length - 1)
    .map(({ date, counts }) => ({
      date,
      counts: cfd.statuses.map((status) => counts[status] ?? 0),
    }));
  const peak = Math.max(...rows.map((row) => row.counts.reduce((sum, n) => sum + n, 0)));

  const milestones = state.milestones.map((m) => {
    const title = `${m.label} · ${m.name} (${m.status})`;
    // A caller with only the fold cannot reconstruct scope at close.
    if (!events) return { title, metrics: null, notes: ['Milestone history unavailable.'] };
    const report = milestoneReport(state, events, m, today, WINDOW_DAYS);
    const last = report.weeklyRemaining.at(-1);
    const range = report.forecastRange;
    return {
      title: `${title} · As of ${report.asOf} UTC`,
      metrics: last ? {
        Scope: `${last.scope} known points`,
        Remaining: `${last.remaining} known points`,
        'Open tasks': `${last.open} of ${last.tasks}`,
        Unestimated: `${last.unestimated} of ${last.tasks}`,
      } : null,
      notes: range
        ? [`Estimated completion ${range.from} to ${range.to} UTC.`, ...report.notes]
        : report.notes,
    };
  });

  return {
    flow: {
      caption: `${dates}. Work starts at “${flow.started}”.`,
      metrics: {
        WIP: flow.wip,
        Finished: flow.finished,
        'Cycle time': cycle
          ? `p50 ${cycle.p50} · p85 ${cycle.p85} · p95 ${cycle.p95} days (n=${cycle.n})`
          : 'No data',
      },
      notes: flow.notes,
    },
    velocity: velocitySeries(state),
    cfd: {
      caption: `${dates}. Tasks per column at day’s end, sampled weekly and today.`,
      statuses: cfd.statuses,
      rows,
      peak,
    },
    milestoneCaption: milestones.length
      ? 'The Milestones list shows current membership. Progress excludes cancelled tasks and freezes at close. ' +
        `Completion ranges use complete weeks of project throughput in the last ${WINDOW_DAYS} days.`
      : 'No milestones yet.',
    milestones,
  };
}

export type BoardReports = ReturnType<typeof boardReports>;
