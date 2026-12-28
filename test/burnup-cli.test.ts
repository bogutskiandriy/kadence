import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInit } from '../src/cli/commands/init.js';
import type { EventType } from '../src/core/event.js';
import { append } from '../src/core/store.js';

const CLI = resolve('dist/cli.js');
let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-burnup-'));
  // Git hooks can inherit repository settings that override the child process's cwd.
  const localEnv = execFileSync('git', ['rev-parse', '--local-env-vars'], { cwd: dir, encoding: 'utf8' });
  for (const name of localEnv.trim().split(/\s+/)) vi.stubEnv(name, undefined);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', '--local', 'user.email', 'tester@example.com'], { cwd: dir });
  runInit(dir, 'dev', { hooks: false });

  let sequence = 0;
  function write(day: string, type: EventType, data: Record<string, unknown>, entity?: string): string {
    // ULIDs represent acceptance order, while the dates model clocks that disagree.
    const id = String(++sequence).padStart(26, '0');
    append(dir, { id, entity: entity ?? id, type, data, actor: 'tester@example.com', source: 'agent', ts: `${day}T12:00:00Z` });
    return id;
  }

  const skewed = write('2025-01-01', 'sprint.created', { name: 'Skewed finish', startDate: '2025-01-01' });
  write('2025-01-01', 'sprint.started', {}, skewed);
  const finished = write('2025-01-01', 'task.created', { title: 'Finished', estimate: 3 });
  write('2025-01-01', 'sprint.task_added', { task: finished }, skewed);
  const open = write('2025-01-02', 'task.created', { title: 'Open', estimate: 2 });
  write('2025-01-02', 'sprint.task_added', { task: open }, skewed);
  write('2025-01-04', 'task.updated', { estimate: 5 }, finished);
  write('2025-01-04', 'task.moved', { to: 'done' }, finished);
  write('2025-01-03', 'sprint.closed', {}, skewed);
  write('2025-01-02', 'task.updated', { estimate: 13 }, finished);

  const transferred = write('2025-02-01', 'sprint.created', { name: 'Transferred work', startDate: '2025-02-01' });
  write('2025-02-01', 'sprint.started', {}, transferred);
  const destination = write('2025-02-01', 'sprint.created', { name: 'Destination' });
  const member = write('2025-02-02', 'task.created', { title: 'Transferred', estimate: 6 });
  write('2025-02-02', 'sprint.task_added', { task: member }, transferred);
  write('2025-02-02', 'task.moved', { to: 'done' }, member);
  write('2025-02-04', 'sprint.task_added', { task: member }, destination);
  write('2025-02-03', 'sprint.closed', {}, transferred);

  const unestimated = write('2025-03-01', 'sprint.created', { name: 'Unestimated work', startDate: '2025-03-01' });
  const unknown = write('2025-03-01', 'task.created', { title: 'Unestimated' });
  write('2025-03-01', 'sprint.task_added', { task: unknown }, unestimated);
  write('2025-03-02', 'sprint.closed', {}, unestimated);

  const closeDay = '2025-04-01';
  for (const allDone of [false, true]) {
    const name = allDone ? 'All work done' : 'Some work done';
    const sprint = write(closeDay, 'sprint.created', { name, startDate: '2025-04-02' });
    const task = write(closeDay, 'task.created', { title: 'Finished', estimate: 2 });
    write(closeDay, 'sprint.task_added', { task }, sprint);
    write(closeDay, 'task.moved', { to: 'done' }, task);
    if (!allDone) {
      const unfinished = write(closeDay, 'task.created', { title: 'Unfinished', estimate: 3 });
      write(closeDay, 'sprint.task_added', { task: unfinished }, sprint);
    }
    write(closeDay, 'sprint.closed', {}, sprint);
  }

  const estimateCut = write('2025-05-01', 'sprint.created', { name: 'Estimate cut', startDate: '2025-05-01' });
  const revised = write('2025-05-01', 'task.created', { title: 'Revised', estimate: 5 });
  write('2025-05-01', 'sprint.task_added', { task: revised }, estimateCut);
  write('2025-05-02', 'task.updated', { estimate: 2 }, revised);
  write('2025-05-02', 'sprint.closed', {}, estimateCut);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function report(name: 'burnup' | 'review', sprint: string, ...args: string[]): string {
  return execFileSync(process.execPath, [CLI, 'report', name, '--sprint', sprint, ...args], { cwd: dir, encoding: 'utf8' });
}

function html(sprint: string): string {
  const file = `burnup-${sprint.toLowerCase().replaceAll(' ', '-')}.html`;
  report('burnup', sprint, '--html', '--file', file);
  return readFileSync(join(dir, file), 'utf8');
}

function chartRows(page: string): string[][] {
  return [...page.matchAll(/<tr><td>(\d{4}-\d{2}-\d{2})<\/td><td class="num">(\d+)<\/td><td class="num">(\d+)<\/td><\/tr>/g)]
    .map((match) => match.slice(1));
}

describe('kadence report burnup', () => {
  it('reports the accepted close consistently when the finish and estimate clocks are ahead', () => {
    const sprint = 'Skewed finish';
    expect(JSON.parse(report('burnup', sprint, '--json'))).toMatchObject({
      schema: 'kadence/v1', ok: true, report: 'burnup',
      burnup: {
        sprintName: sprint, scopeAtStart: 3, scopeNow: 7, scopeAdded: 4, finalDone: 5,
        days: [
          { date: '2025-01-01', scope: 3, done: 0 },
          { date: '2025-01-02', scope: 5, done: 0 },
          { date: '2025-01-03', scope: 7, done: 5 },
        ],
      },
    });
    const plain = report('burnup', sprint);
    expect(plain).toContain('3 points at the start, 7 now: the goal grew by 4 points');
    expect(plain).toMatch(/^01-03 +[█░ ]+5 \/ 7$/m);
    const page = html(sprint);
    expect(page).toContain('Closed with 5 of 7 points done.');
    expect(page.match(/<figcaption>(.*?)<\/figcaption>/)?.[1])
      .toContain('at the end of each earlier day and at sprint close for the final point');
    expect(chartRows(page)).toEqual([
      ['2025-01-01', '3', '0'],
      ['2025-01-02', '5', '0'],
      ['2025-01-03', '7', '5'],
    ]);
    expect(JSON.parse(report('review', sprint, '--json'))).toMatchObject({
      review: { status: 'closed', committed: 7, velocity: 5, scopeAdded: 4, done: [{ title: 'Finished', estimate: 5 }] },
    });
  });

  it('draws historical activity when a move accepted before close leaves both endpoints at zero', () => {
    const sprint = 'Transferred work';
    expect(JSON.parse(report('burnup', sprint, '--json')).burnup).toMatchObject({
      scopeAtStart: 0, scopeNow: 0, scopeAdded: 0, finalDone: 0,
      days: [
        { date: '2025-02-01', scope: 0, done: 0 },
        { date: '2025-02-02', scope: 6, done: 6 },
        { date: '2025-02-03', scope: 0, done: 0 },
      ],
    });
    const plain = report('burnup', sprint);
    expect(plain).toMatch(/^02-02 +█+ +6 \/ 6$/m);
    expect(plain).toMatch(/^02-03 +0 \/ 0$/m);
    expect(JSON.parse(report('review', sprint, '--json'))).toMatchObject({
      review: { status: 'closed', committed: 0, velocity: 0, scopeAdded: 0, done: [], notDone: [] },
    });
    const page = html(sprint);
    expect(page).toContain('Closed with 0 of 0 points done.');
    expect(chartRows(page)).toEqual([
      ['2025-02-01', '0', '0'],
      ['2025-02-02', '6', '6'],
      ['2025-02-03', '0', '0'],
    ]);
    expect(page).toContain('<svg');
  });

  it('keeps the HTML fallback for an all-zero series', () => {
    const page = html('Unestimated work');
    expect(page).toContain('Nothing to chart: no task in this sprint carries an estimate.');
    expect(chartRows(page)).toEqual([]);
    expect(page).not.toContain('<svg');
  });

  it.each([
    { sprint: 'Some work done', scope: '5', markers: ['--muted', '--s1'] },
    { sprint: 'All work done', scope: '2', markers: ['--s1'] },
  ])('draws the right markers on a one-day HTML chart for $sprint', ({ sprint, scope, markers }) => {
    const page = html(sprint);
    expect(chartRows(page)).toEqual([['2025-04-01', scope, '2']]);
    expect([...page.matchAll(/<circle class="dot"[^>]*fill="var\(([^)]+)\)"/g)].map((match) => match[1]))
      .toEqual(markers);
  });

  it('explains scope reductions from estimate cuts in the terminal and HTML', () => {
    const sprint = 'Estimate cut';
    const plain = report('burnup', sprint);
    const page = html(sprint);
    expect(plain).toContain('the goal shrank by 3 points');
    expect(chartRows(page)).toEqual([
      ['2025-05-01', '5', '0'],
      ['2025-05-02', '2', '0'],
    ]);
    const caption = page.match(/<figcaption>(.*?)<\/figcaption>/)?.[1];
    for (const output of [plain, caption]) {
      expect.soft(output).toMatch(/scope can decrease when an estimate is reduced/i);
      expect(output).toMatch(/the journal has no event for taking a task out of a sprint\./i);
    }
  });
});
