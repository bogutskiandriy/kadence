import { describe, expect, it } from 'vitest';
import type { EventType, FlowEvent } from '../src/core/event.js';
import { milestoneReport } from '../src/core/milestone-report.js';
import { project } from '../src/core/projection.js';
import { createUlid } from '../src/core/ulid.js';
import { milestoneHtml } from '../src/export/report-html.js';

const gen = createUlid();
const today = new Date('2026-01-21T13:45:00Z');

function event(type: EventType, day: string, entity: string, data: Record<string, unknown> = {}): FlowEvent {
  return {
    id: type.endsWith('.created') ? entity : gen(),
    type, entity, data, ts: day + 'T12:00:00Z', actor: 'pm', source: 'human',
  };
}

const earlier = event('milestone.created', '2025-12-01', gen(), { name: 'Earlier' });
const launch = event('milestone.created', '2025-12-12', gen(), {
  name: 'A & B </title><script>alert("hi")</script>', due: '2026-01-31',
});
const task = (estimate?: number) => event('task.created', '2026-01-02', gen(), { title: 'Private work', estimate });
const add = (t: FlowEvent) => event('milestone.task_added', '2026-01-04', launch.id, { task: t.id });
const finish = (t: FlowEvent, day: string) => event('task.moved', day, t.id, { to: 'done' });

function render(events: FlowEvent[]) {
  const journal = [earlier, launch, ...events];
  const state = project(journal);
  const milestone = state.milestones.find((m) => m.id === launch.id)!;
  return milestoneHtml(milestoneReport(state, journal, milestone, today, 17), today);
}

function rows(html: string) {
  return Array.from(html.matchAll(/<tr>(.*?)<\/tr>/g), (row) =>
    Array.from(row[1]!.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g), (cell) => cell[1]),
  );
}

describe('milestone HTML', () => {
  it('escapes the name once and gives an offline document and reproducible command', () => {
    const a = task(1);
    const html = render([a, add(a)]);
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain('A &amp; B &lt;/title&gt;&lt;script&gt;alert(&quot;hi&quot;)&lt;/script&gt;');
    expect(html).not.toMatch(/<script|<link|<iframe|\bsrc=|\bhref=|url\(|Private work/i);
    expect(html).toContain('2026-01-31');
    expect(html).toContain('Generated 2026-01-21 13:45 UTC');
    expect(html).toContain('kadence report milestone MS-2 --since 17d --html');
  });

  it('shows all snapshots, missing estimates, project pace and completion bounds', () => {
    const members = [task(5), task(8), task(), task(0), task()];
    const b = task();
    const c = task();
    const html = render([
      ...members, ...members.map(add), finish(members[0]!, '2026-01-09'),
      b, c, finish(b, '2026-01-14'), finish(c, '2026-01-16'),
    ]);
    expect(html).toMatch(/<svg[^>]*role="img"[^>]*aria-label="Scope against Remaining, in points/);
    expect(html).toContain('<div class="rows"><table>');
    expect(html).toContain('overflow-x: auto');
    expect(rows(html)).toEqual([
      ['Week of', 'As of', 'Scope (pts)', 'Remaining (pts)', 'Tasks', 'Open', 'Unestimated'],
      ['2025-12-29', '2026-01-04', '13', '13', '5', '5', '2'],
      ['2026-01-05', '2026-01-11', '13', '8', '5', '4', '2'],
      ['2026-01-12', '2026-01-18', '13', '8', '5', '4', '2'],
      ['2026-01-19', '2026-01-21', '13', '8', '5', '4', '2'],
      ['Week of', 'Tasks finished'],
      ['2026-01-05', '1'], ['2026-01-12', '2'],
    ]);
    expect(html).toContain('40%');
    expect(html).toContain('Warning — at least 30%');
    expect(html).toContain('Point totals omit missing estimates');
    expect(html).toContain('2026-01-05 to 2026-01-21 UTC');
    expect(html).toContain('2026-01-29 to 2026-02-18');
    expect(html).toContain('full pace to this milestone');
  });

  it('shows both point totals without drawing a trend for one snapshot', () => {
    const a = task(5);
    const html = render([a, add(a), finish(a, '2026-01-04'), event('milestone.closed', '2026-01-04', launch.id)]);
    expect(rows(html).at(-1)).toEqual(['2025-12-29', '2026-01-04', '5', '0', '1', '0', '0']);
    expect(html).toContain('>Scope</div><div class="value">5<');
    expect(html).toContain('>Remaining</div><div class="value">0<');
    expect(html).not.toMatch(/<svg|class="legend"/);
    expect(html).toMatch(/two weekly snapshots/i);
  });

  it('keeps zero estimates visible even without a bounded forecast', () => {
    const a = task(0);
    const html = render([a, add(a)]);
    expect(rows(html)).toContainEqual(['2026-01-19', '2026-01-21', '0', '0', '1', '1', '0']);
    expect(html).toContain('>0%<');
    expect(html).toContain('no upper bound');
    expect(html).not.toMatch(/NaN|Infinity|Warning|Estimated completion/);
  });

  it('shows the empty reason without inventing a chart or a percentage', () => {
    const html = render([]);
    expect(html).toContain('milestone is empty');
    expect(html).not.toMatch(/<svg|>0%<|NaN|Estimated completion/);
  });

  it('freezes at close without showing a current project pace or projection', () => {
    const a = task(3);
    const html = render([a, add(a), event('milestone.closed', '2026-01-13', launch.id)]);
    expect(html).toContain('Closed on 2026-01-13 UTC');
    expect(html).toContain('No forecast for a closed milestone');
    expect(rows(html).at(-1)).toEqual(['2026-01-12', '2026-01-13', '3', '3', '1', '1', '0']);
    expect(html).not.toMatch(/Project throughput|Estimated completion/);
  });
});
