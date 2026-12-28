import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInit } from '../src/cli/commands/init.js';
import { runReport } from '../src/cli/commands/report.js';
import type { EventType } from '../src/core/event.js';
import { append } from '../src/core/store.js';
import { ulid } from '../src/core/ulid.js';

const CLI = resolve('dist/cli.js');
let dir: string;
let launch: string;

function cli(status: number, ...args: string[]): string {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });
  expect(result.status, result.stderr || result.stdout).toBe(status);
  return result.stdout;
}

function report(...args: string[]) {
  return JSON.parse(cli(0, 'report', 'milestone', ...args, '--json'));
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-milestone-report-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
  runInit(dir);

  function write(type: EventType, day: string, data: Record<string, unknown>, entity?: string): string {
    const id = ulid();
    append(dir, { id, entity: entity ?? id, type, data, actor: 'tester@example.com', source: 'agent', ts: day + 'T12:00:00Z' });
    return id;
  }

  launch = write('milestone.created', '2025-01-01', { name: 'Launch <Beta>', due: '2025-01-31' });
  write('milestone.created', '2025-01-01', { name: '007' });
  const done = write('task.created', '2025-01-01', { title: 'Write', estimate: 3 });
  const open = write('task.created', '2025-01-01', { title: 'Publish', estimate: 5 });
  const unknown = write('task.created', '2025-01-01', { title: 'Promote' });
  for (const task of [done, open, unknown]) write('milestone.task_added', '2025-01-02', { task }, launch);
  write('task.moved', '2025-01-10', { to: 'done' }, done);
  const other = write('task.created', '2025-01-13', { title: 'Other work' });
  write('task.moved', '2025-01-14', { to: 'done' }, other);

  write('milestone.created', '2025-02-03', { name: 'MS-4' });
  const archived = write('milestone.created', '2025-02-03', { name: 'Archived' });
  const member = write('task.created', '2025-02-03', { title: 'Review', estimate: 8 });
  write('milestone.task_added', '2025-02-03', { task: member }, archived);
  write('milestone.closed', '2025-02-06', {}, archived);
  write('task.updated', '2025-02-06', { estimate: 13 }, member);
  write('task.moved', '2025-02-07', { to: 'done' }, member);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('kadence report milestone', () => {
  it('resolves a label, ULID and names including spaces and leading zeroes', () => {
    const r = report('MS-1');
    expect(r).toMatchObject({
      schema: 'kadence/v1', ok: true, report: 'milestone', window: { days: 30 },
      milestone: { id: launch, label: 'MS-1', name: 'Launch <Beta>', status: 'open', due: '2025-01-31' },
      unestimatedRatio: 1 / 3,
    });
    expect(report(launch).milestone).toEqual(r.milestone);
    expect(report('Launch <Beta>').milestone).toEqual(r.milestone);
    expect(report('007', '--since', '730d')).toMatchObject({
      milestone: { label: 'MS-2' }, weeklyRemaining: [], forecastRange: null, window: { days: 730 },
    });
  });

  it('prefers an assigned label over a matching name on an earlier milestone', () => {
    expect(report('ms-4').milestone).toMatchObject({ label: 'MS-4', name: 'Archived' });
  });

  it('uses the last --since value for the throughput window', () => {
    expect(report('MS-1', '--since', '1', '--since', '30').window.days).toBe(30);
  });

  it('validates the last --since value as typed', () => {
    const result = JSON.parse(cli(2, 'report', 'milestone', 'MS-1', '--since', '1', '--since=1e2', '--json'));
    expect(result.error).toMatchObject({ code: 'invalid_argument', received: '1e2' });
  });

  it('freezes the figures at close despite later estimate and status changes', () => {
    expect(report('Archived')).toMatchObject({
      milestone: { status: 'closed' }, asOf: '2025-02-06', throughput: [], forecastRange: null,
      weeklyRemaining: [
        { week: '2025-02-03', date: '2025-02-06', scope: 8, remaining: 8, tasks: 1, open: 1, unestimated: 0 },
      ],
    });
  });

  it('limits the forecast sample without losing earlier history or the estimate warning', () => {
    const r = report('MS-1', '--since', '1');
    expect(r).toMatchObject({ window: { days: 1 }, throughput: [], forecastRange: null });
    expect(r.weeklyRemaining[0]).toEqual({
      week: '2024-12-30', date: '2025-01-05', scope: 8, remaining: 8, tasks: 3, open: 3, unestimated: 1,
    });
    expect(r.weeklyRemaining.at(-1)).toMatchObject({ date: r.asOf, remaining: 5, open: 2 });
    expect(r.notes.join(' ')).toMatch(/30%.*unestimated/i);
    const text = cli(0, 'report', 'milestone', 'MS-1', '--since', '1d');
    expect(text).toContain('MS-1');
    expect(text).toContain('2025-01-05');
    expect(text).toMatch(/known points/i);
    expect(text).toMatch(/open/i);
    expect(text).toContain('33.33%');
    expect(text).toMatch(/30%.*unestimated/i);
    expect(text).toMatch(/two complete weeks/i);
  });

  it('prints a UTC completion range from project throughput with the assumption behind it', () => {
    const r = runReport(dir, {}, 'milestone', { ref: 'MS-1', since: '17d' }, new Date('2025-01-22'));
    expect(r.data).toMatchObject({
      throughput: [{ week: '2025-01-06', finished: 1 }, { week: '2025-01-13', finished: 1 }],
      forecastRange: { from: '2025-01-30', to: '2025-02-05' },
    });
    expect(r.message).toMatch(/2025-01-30.*2025-02-05.*UTC/);
    expect(r.message).toMatch(/2025-01-06.*2025-01-22/);
    expect(r.message).toMatch(/project.*full pace/i);
  });

  it('writes the standalone page and returns the file receipt', () => {
    const result = report('MS-1', '--html', '--file', 'docs/launch.html', '--since', '1d');
    expect(result).toMatchObject({ schema: 'kadence/v1', ok: true, report: 'milestone', format: 'html' });
    expect(result).not.toHaveProperty('weeklyRemaining');
    const html = readFileSync(join(dir, 'docs/launch.html'), 'utf8');
    expect(result.bytes).toBe(Buffer.byteLength(html));
    expect(html).toContain('Launch &lt;Beta&gt;');
    expect(html).toContain('2025-01-05');
    expect(html).toMatch(/two complete weeks/i);
  });

  it('offers usable suggestions for missing and unknown references and invalid export paths', () => {
    const error = (exit: number, ...args: string[]) =>
      JSON.parse(cli(exit, 'report', 'milestone', ...args, '--json')).error;
    expect(error(2)).toMatchObject({ code: 'invalid_argument', hint: expect.stringContaining('report milestone MS-') });
    expect(error(1, 'MS-9')).toMatchObject({
      code: 'milestone_not_found', received: 'MS-9', hint: 'kadence milestone list --json',
    });
    expect(error(2, 'MS-1', '--html', '--file', '../outside.html').hint).toContain('report milestone MS-1 --html');
  });

  it('rejects invalid windows, incompatible flags and extra refs', () => {
    for (const args of [
      ['milestone', 'MS-1', '--since', '0'], ['milestone', 'MS-1', '--since', '731d'],
      ['milestone', 'MS-1', '--sprint', 'Sprint 1'], ['milestone', 'MS-1', '--by-status'],
      ['milestone', 'MS-1', '--scale', 'day'], ['milestone', 'MS-1', '--month', '2025-01'],
      ['milestone', 'MS-1', '--all'], ['milestone', 'MS-1', '--file', 'out.html'],
      ['milestone', 'MS-1', '--list'], ['flow', 'MS-1'], ['calendar', 'MS-1'],
    ]) {
      const result = JSON.parse(cli(2, 'report', ...args, '--json'));
      expect(result.error.code).toBe('invalid_argument');
      if (args[2]) expect(result.error.message).toContain(args[2]);
      else expect(result.error.received).toBe('MS-1');
    }
  });

  it('makes the reference and flags discoverable through help, list and schema', () => {
    expect(cli(0, 'report', '--help')).toContain('report milestone MS-1');
    expect(cli(0, 'report', '--list')).toMatch(/^\s*milestone\s+.*MS-/m);
    const { reports } = JSON.parse(cli(0, 'report', '--list', '--json'));
    expect(reports.map((r: { name: string }) => r.name)).toEqual([
      'flow', 'cfd', 'attention', 'burndown', 'velocity', 'workload', 'burnup', 'review', 'daily',
      'timeline', 'calendar', 'milestone', 'forecast',
    ]);
    const { contract } = JSON.parse(cli(0, 'schema', '--json'));
    const cmd = contract.commands.find((c: { name: string }) => c.name === 'report milestone');
    expect(cmd).toMatchObject({ args: ['ref'], flags: ['--since', '--html', '--file', '--json'], json: true });
    expect(cmd.summary).toContain('weeklyRemaining');
    expect(contract.shapes.milestoneReport.required).toEqual(expect.arrayContaining(['forecastRange', 'weeklyRemaining']));
  });
});
