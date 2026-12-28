import type { ProjectState, Task } from '../core/projection.js';
import { TERMINAL_STATUS, CANCELLED_STATUS } from '../core/projection.js';
import { makeBlockerCounter } from '../core/query.js';
import { sprintReport } from '../core/velocity.js';
import type { Burndown } from '../core/burndown.js';
import { isOpen } from '../core/projection.js';
import type { FlowEvent } from '../core/event.js';
import { boardReports, type BoardReports } from './board-reports.js';
import { BASE_STYLE, esc, page } from './page.js';

/**
 * The board as one self-contained HTML file.
 *
 * This is the experiment that stands in for a web UI, and it only counts as
 * one while two things stay true: no process outlives the command, and the
 * page asks the network for nothing. So there is no script tag, no stylesheet
 * link, no font, and no image — everything is inline text and CSS, and the
 * bars are div widths rather than a chart library.
 *
 * If a pilot asks for it to be live, the pressure to add a server is back and
 * the kill condition in docs/product/feature-adoption-2026-09.md applies.
 */

const STYLE = BASE_STYLE + `
.rows { overflow-x: auto; }
.reports { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.reports h3 { font-size: 1rem; margin: 1.3rem 0 .4rem; }
.reports h4 { margin: 1rem 0 .4rem; }
.reports p { margin: .4rem 0; font-size: .85rem; color: var(--muted); }
.overview { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 27rem), 1fr)); gap: 1.5rem; }
.overview section { min-width: 0; }
.overview h3 { margin-top: 0; }
.reports dl { margin: .6rem 0; display: flex; flex-wrap: wrap; gap: .5rem 1.5rem; }
.reports dt { font-size: .78rem; color: var(--muted); }
.reports dd { margin: 0; font-weight: 600; }
.reports table { overflow-wrap: normal; }
.reports td:first-child { min-width: 6rem; overflow-wrap: anywhere; }
.cfd th { white-space: nowrap; text-transform: none; letter-spacing: normal; }
.cfd th i { display: inline-block; width: .6rem; height: .6rem; margin-right: .3rem; border-radius: 2px; }
.cfd td:nth-child(2) { width: 100%; min-width: 9rem; vertical-align: middle; }
.stack { display: flex; height: .75rem; background: var(--line); border-radius: 3px; overflow: hidden; }
.columns { display: flex; gap: .75rem; align-items: flex-start; overflow-x: auto; padding-bottom: .5rem; }
.column { flex: 1 1 0; min-width: 190px; }
.column h3 { font-size: .78rem; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0 0 .5rem; }
.card { background: var(--card); border: 1px solid var(--line); border-left-width: 3px; border-radius: 5px; padding: .5rem .6rem; margin-bottom: .5rem; }
.card .label { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .78rem; color: var(--accent); }
.card .title { display: block; margin: .15rem 0; }
.card .meta { color: var(--muted); font-size: .78rem; }
.card.done { border-left-color: var(--done); }
.card.blocked, .card.contested { border-left-color: var(--danger); }
.card.in_progress { border-left-color: var(--accent); }
.chart { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: .8rem; }
.chart div { display: flex; gap: .5rem; align-items: center; }
.chart .day { color: var(--muted); width: 3.5rem; }
.chart .track { flex: 1; }
.decision { border-left: 3px solid var(--line); padding-left: .75rem; margin-bottom: 1rem; }
.decision .why { color: var(--muted); }
.criteria { list-style: none; margin: .35rem 0 0; padding: 0; font-size: .8rem; color: var(--muted); }
.criteria li.checked { color: var(--done); }
`;

function bar(done: number, total: number, extraClass = ''): string {
  const pct = total === 0 ? 0 : Math.round((done / total) * 100);
  return `<div class="bar ${extraClass}"><span style="width:${pct}%"></span></div>`;
}

function card(task: Task, state: ProjectState, openBlockers: number): string {
  const pills: string[] = [];
  if (task.contestedBy.length > 0) {
    pills.push(`<span class="pill danger">contested: ${esc(task.contestedBy.join(', '))}</span>`);
  } else if (task.claimedBy !== null) {
    pills.push(`<span class="pill">claimed ${esc(task.claimedBy)}</span>`);
  }
  if (openBlockers > 0) {
    pills.push(`<span class="pill danger">blocked by ${openBlockers}</span>`);
  }
  if (task.criteria.length > 0) {
    const done = task.criteria.filter((c) => !isOpen(c)).length;
    const cls = done === task.criteria.length ? 'pill' : 'pill warn';
    pills.push(`<span class="${cls}">${done}/${task.criteria.length} criteria</span>`);
  }
  const milestone =
    task.milestone === null
      ? null
      : (state.milestones.find((m) => m.id === task.milestone)?.name ?? null);
  if (milestone !== null) pills.push(`<span class="pill">${esc(milestone)}</span>`);

  const meta = [
    task.assignee === null ? '' : esc(task.assignee),
    task.estimate === null ? '' : `${task.estimate} pts`,
    task.due === null ? '' : `due ${esc(task.due)}`,
  ].filter((s) => s.length > 0);

  // The criteria are shown in full, not counted: this file is the evidence
  // someone attaches to a pull request, and "2/3" is not evidence.
  const checklist =
    task.criteria.length === 0
      ? ''
      : `<ul class="criteria">${task.criteria
          .map(
            (c) =>
              c.waived !== null
                ? `<li class="checked">\u2296 ${esc(c.text)} \u2014 does not apply: ${esc(c.waived.why)}</li>`
                : `<li class="${c.checked ? 'checked' : ''}">${c.checked ? '\u2611' : '\u2610'} ${esc(c.text)}</li>`,
          )
          .join('')}</ul>`;

  const cls = task.contestedBy.length > 0 ? 'contested' : openBlockers > 0 ? 'blocked' : esc(task.status);
  return [
    `<div class="card ${cls}">`,
    `<span class="label">${esc(task.label)}</span>`,
    `<span class="title">${esc(task.title)}</span>`,
    pills.length > 0 ? pills.join('') : '',
    checklist,
    meta.length > 0 ? `<div class="meta">${meta.join(' · ')}</div>` : '',
    '</div>',
  ].join('');
}

function metrics(values: Record<string, string | number>): string {
  const pairs = Object.entries(values).map(([key, value]) =>
    `<div><dt>${esc(key)}</dt><dd>${esc(String(value))}</dd></div>`,
  );
  return `<dl>${pairs.join('')}</dl>`;
}

function cumulativeFlow({ statuses, caption, rows, peak }: BoardReports['cfd']): string {
  const intro = `<h3>Cumulative flow (CFD)</h3><p>${esc(caption)}</p>`;
  if (!peak) return intro + '<p class="empty">No tasks in this window.</p>';

  // Colours follow column order. Every segment also has an exact count in the row.
  const color = (i: number) => `var(--s${i % 8 + 1})`;
  const heads = statuses.map((name, i) =>
    `<th class="num" scope="col"><i style="background:${color(i)}"></i>${esc(name)}</th>`,
  );
  const body = rows.map(({ date, counts }) => {
    const segments = counts.map((n, i) => {
      if (!n) return '';
      const width = Math.round(100_000 * n / peak) / 1000;
      return `<div style="background:${color(i)};width:${width}%"></div>`;
    });
    const cells = counts.map((n) => `<td class="num">${n}</td>`);
    return `<tr><th scope="row">${esc(date)}</th>` +
      `<td><div class="stack" aria-hidden="true">${segments.join('')}</div></td>${cells.join('')}</tr>`;
  });
  return intro + '<div class="rows"><table class="cfd"><thead><tr><th>Date</th><th>Distribution</th>' +
    heads.join('') + '</tr></thead><tbody>' + body.join('\n') + '</tbody></table></div>';
}

function reportHtml({ flow, velocity, cfd, milestoneCaption, milestones }: BoardReports): string {
  const parts = [
    '<h2>Reports</h2><div class="reports">',
    '<div class="overview"><section><h3>Flow</h3>',
    `<p>${esc(flow.caption)}</p>`, metrics(flow.metrics),
    ...flow.notes.map((note) => `<p>${esc(note)}</p>`),
    '</section><section><h3>Velocity</h3>',
  ];
  if (velocity.rows.length) {
    parts.push(
      '<div class="rows"><table><thead><tr><th>Closed sprint</th><th class="num">Committed points</th>' +
      '<th class="num">Finished points</th><th class="num">Carried points</th></tr></thead><tbody>',
    );
    for (const row of velocity.rows) {
      parts.push(
        `<tr><td>${esc(row.name)}</td><td class="num">${row.committed}</td>` +
        `<td class="num">${row.velocity}</td><td class="num">${row.carriedOver}</td></tr>`,
      );
    }
    parts.push('</tbody></table></div>');
  }
  for (const note of velocity.notes) parts.push(`<p>${esc(note)}</p>`);
  parts.push('</section></div>', cumulativeFlow(cfd));
  parts.push('<h3>Milestone progress</h3>', `<p>${esc(milestoneCaption)}</p>`);
  for (const m of milestones) {
    parts.push(`<h4>${esc(m.title)}</h4>`);
    if (m.metrics) parts.push(metrics(m.metrics));
    parts.push(`<p>${m.notes.map(esc).join(' ')}</p>`);
  }
  parts.push('</div>');
  return parts.join('\n');
}

export function boardHtml(
  state: ProjectState,
  /** Passed in rather than computed: this module never reads the journal. */
  chart: Burndown | null = null,
  generatedAt: Date = new Date(),
  events?: readonly FlowEvent[],
): string {
  const stamp = generatedAt.toISOString().slice(0, 16).replace('T', ' ');
  const parts: string[] = [];

  parts.push('<h1>Board</h1>');
  parts.push(
    `<p class="stamp">Snapshot of <code>.kadence/</code> at ${esc(stamp)} UTC. ` +
      'A file, not a page: nothing here is live, and regenerating it is ' +
      '<code>kadence board export --html</code>.</p>',
  );

  // Only the task sections are gated on tasks: decisions recorded before the
  // first task is added are exactly the layer this product exists for, and
  // dropping them silently would be the worst possible omission.
  const hasTasks = state.tasks.length > 0;
  if (!hasTasks) {
    parts.push('<p class="empty">No tasks yet. Create the first one with <code>kadence task add "title"</code>.</p>');
  }
  {
    const sprint = state.sprints.find((s) => s.status === 'active');
    if (hasTasks && sprint !== undefined) {
      const report = sprintReport(state, sprint.id);
      parts.push(`<h2>Sprint: ${esc(sprint.name)}</h2>`);
      if (report !== null) {
        parts.push(bar(report.velocity, report.committed, 'done'));
        parts.push(
          `<p class="stamp">${report.velocity} of ${report.committed} points done, ` +
            `${report.carriedOver.length} carrying over.</p>`,
        );
      }

      if (chart !== null && chart.committed > 0 && chart.days.length > 0) {
        parts.push('<h2>Burndown</h2>');
        parts.push('<div class="chart">');
        for (const day of chart.days) {
          const pct = Math.round((day.remaining / chart.committed) * 100);
          const idealPct = Math.round((day.ideal / chart.committed) * 100);
          parts.push(
            `<div><span class="day">${esc(day.date.slice(5))}</span>` +
              `<span class="track"><span class="bar"><span style="width:${pct}%"></span></span></span>` +
              `<span class="day">${day.remaining} / ${idealPct}%</span></div>`,
          );
        }
        parts.push('</div>');
      }
    }

    if (state.milestones.length > 0) {
      parts.push('<h2>Milestones</h2>');
      parts.push('<div class="rows"><table><tr><th>Milestone</th><th>Due</th><th>Progress</th><th>Points</th><th>Tasks</th></tr>');
      for (const m of state.milestones) {
        parts.push(
          `<tr><td>${esc(m.name)}${m.status === 'closed' ? ' <span class="pill">closed</span>' : ''}</td>` +
            `<td>${esc(m.due ?? '')}</td><td>${bar(m.donePoints, m.totalPoints)}</td>` +
            `<td>${m.donePoints}/${m.totalPoints}</td><td>${m.doneTasks}/${m.totalTasks}</td></tr>`,
        );
      }
      parts.push('</table></div>');
    }

    parts.push(reportHtml(boardReports(state, generatedAt, events)));

    if (hasTasks) {
    parts.push('<h2>Tasks</h2>');
    parts.push('<div class="columns">');
    const countBlockers = makeBlockerCounter(state.tasks);
    const shown = [...state.statuses, ...state.orphanStatuses];
    for (const status of shown) {
      const tasks = state.tasks.filter((t) => t.status === status);
      if (tasks.length === 0 && status === CANCELLED_STATUS) continue;
      parts.push('<div class="column">');
      parts.push(`<h3>${esc(status)} (${tasks.length})</h3>`);
      if (tasks.length === 0) parts.push('<p class="empty">—</p>');
      for (const task of tasks) parts.push(card(task, state, countBlockers(task)));
      parts.push('</div>');
    }
    parts.push('</div>');
    }

    const current = state.decisions.filter((d) => d.supersededBy === null);
    if (current.length > 0) {
      parts.push('<h2>Decisions in force</h2>');
      for (const d of current) {
        parts.push('<div class="decision">');
        parts.push(`<strong>${esc(d.label)} ${esc(d.title)}</strong>`);
        parts.push(`<div class="why">Why: ${esc(d.why)}</div>`);
        if (d.rejected !== null) parts.push(`<div class="why">Rejected: ${esc(d.rejected)}</div>`);
        parts.push('</div>');
      }
    }
  }

  const open = state.tasks.filter(
    (t) => t.status !== TERMINAL_STATUS && t.status !== CANCELLED_STATUS,
  );
  parts.push(
    `<footer>${state.tasks.length} tasks, ${open.length} open. ` +
      'Generated by kadence from the event journal. No server, no network.</footer>',
  );

  return page('kadence board', STYLE, parts);
}
