import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInit } from '../src/cli/commands/init.js';
import { append } from '../src/core/store.js';

const CLI = resolve('dist/cli.js');
const id = (n: number) => String(n).padStart(26, '0');
const actor = 'tester@example.com';
const ts = '2026-03-01T12:00:00Z';
const dirs: string[] = [];
let dir: string;

function repo(count: number, anchor?: string): string {
  const cwd = mkdtempSync(join(tmpdir(), 'kadence-forecast-'));
  dirs.push(cwd);
  execFileSync('git', ['init', '-q'], { cwd });
  execFileSync('git', ['config', 'user.email', actor], { cwd });
  runInit(cwd, 'dev', { hooks: false });
  for (let i = 1; i <= count; i++) {
    const base = { actor, source: 'agent', ts, entity: id(i) } as const;
    append(cwd, { ...base, id: id(i), type: 'task.created', data: { title: 'Task' } });
    append(cwd, { ...base, id: id(i + count), type: 'task.moved', data: { to: 'done' } });
  }
  if (anchor) append(cwd, {
    actor, source: 'agent', id: id(21), entity: id(21), type: 'board.configured',
    ts: anchor, data: { started: '<doing>' },
  });
  return cwd;
}

beforeAll(() => { dir = repo(10, '2026-03-02T01:00:00+02:00'); });
afterAll(() => { for (const cwd of dirs) rmSync(cwd, { recursive: true, force: true }); });

function cli(cwd: string, status: number, ...args: string[]): string {
  const result = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });
  expect(result.status, result.stderr || result.stdout).toBe(status);
  expect(result.stderr).toBe('');
  return result.stdout;
}

function report(cwd: string, ...args: string[]) {
  return JSON.parse(cli(cwd, 0, 'report', 'forecast', ...args, '--json'));
}

function invalid(cwd: string, ...args: string[]) {
  const result = JSON.parse(cli(cwd, 2, 'report', ...args, '--json'));
  expect(result).toMatchObject({ schema: 'kadence/v1', ok: false, error: { code: 'invalid_argument' } });
  expect(result).not.toHaveProperty('percentiles');
  return result.error;
}

function page(cwd: string, ...args: string[]) {
  const receipt = report(cwd, ...args, '--html', '--file', 'docs/forecast.html');
  const html = readFileSync(join(cwd, 'docs/forecast.html'), 'utf8');
  expect(receipt).toEqual({
    schema: 'kadence/v1', ok: true, report: 'forecast', format: 'html',
    path: expect.stringMatching(/docs[/\\]forecast\.html$/), bytes: Buffer.byteLength(html),
  });
  expect(html).not.toMatch(/<script|<link|url\(|https?:|@font-face|<doing>|Generated /i);
  expect(html).toContain('width=device-width');
  return html;
}

describe('report forecast', () => {
  it('returns flat reproducible UTC dates and ascending task counts', () => {
    const common = {
      schema: 'kadence/v1', ok: true, report: 'forecast', asOf: '2026-03-01', lastEventId: id(21),
      started: '<doing>', sampleSize: 10, horizonDays: 730, simulations: 10000,
      window: { from: '2026-02-28', to: '2026-03-01', days: 2 },
    };
    const dates = report(dir, '--items=30', '--since', '2d');
    expect(dates).toEqual({
      ...common, query: { items: 30 }, unit: 'calendar days',
      percentiles: { p50: '2026-03-06', p85: '2026-03-09', p95: '2026-03-12' },
      notes: [expect.stringMatching(/idle days/), expect.stringMatching(/share of simulations/)],
    });
    expect(report(dir, '--items', '30', '--since=2')).toEqual(dates);
    expect(report(dir, '--by=2026-03-11', '--since', '2d')).toEqual({
      ...common, query: { by: '2026-03-11' }, unit: 'tasks',
      percentiles: { p50: 50, p85: 70, p95: 80 },
      notes: [expect.stringMatching(/idle days/), expect.stringMatching(/ascending percentile/)],
    });
    expect(report(dir, '--by', '2028-02-29', '--since', '1d').percentiles.p95).toBe(7300);
    expect(report(dir, '--items', '1').window.days).toBe(30);
  });

  it.each([
    ['--items', '30', '30 tasks', '2026-03-09', 'share of simulations'],
    ['--by', '2026-03-11', '2026-03-11', '70', 'ascending percentile'],
  ])('explains %s in text and offline HTML', (flag, value, question, p85, meaning) => {
    const args = [flag, value, '--since', '2d'];
    const text = cli(dir, 0, 'report', 'forecast', ...args);
    const html = page(dir, ...args);
    for (const output of [text, html]) {
      for (const term of [question, '2026-02-28', '2026-03-01', 'UTC', '10 completed', '730', 'idle days',
        'p50', 'p85', p85, 'p95', meaning, 'recent pace continues']) expect(output).toContain(term);
      expect(output).toMatch(/10,?000 simulations/);
      if (flag === '--by') expect(output).toContain('85% of simulations finished 70 or fewer tasks');
    }
    expect(html).toContain('&lt;doing&gt;');
    expect(html).toContain('<table>');
    expect(html).toContain(`kadence report forecast ${flag} ${value} --since 2d --html`);
    expect(page(dir, ...args)).toBe(html);
  });

  it('labels unreached ranks and keeps zero counts visible', () => {
    for (const args of [['--items', '1'], ['--by', '2026-03-02']]) {
      args.push('--since', '730d');
      for (const output of [cli(dir, 0, 'report', 'forecast', ...args), page(dir, ...args)]) {
        const text = output.replace(/<[^>]+>/g, ' ');
        expect(text).toMatch(args[0] === '--items' ? /p85\s+beyond 730/i : /p85\s+0\b/);
      }
    }
  });

  it('withholds forecasts at nine finishes and on an empty journal, preserving the requested window', () => {
    for (const count of [0, 9]) {
      const cwd = repo(count);
      const args = ['--by', '2026-03-02', '--since', '7d'];
      const result = report(cwd, ...args);
      expect(result).toMatchObject({
        ok: true, sampleSize: count, simulations: 0, percentiles: null,
        asOf: count ? '2026-03-01' : null, window: count ? { days: 7 } : null,
      });
      const html = page(cwd, ...args);
      expect(html).toContain('report forecast --by 2026-03-02 --since 7d --html');
      for (const output of [html, cli(cwd, 0, 'report', 'forecast', ...args)]) {
        expect(output).toContain('at least 10');
        expect(output).not.toMatch(/p50|p85|p95|<table>/);
        if (!count) expect(output).toContain('journal is empty');
      }
      expect(invalid(cwd, 'forecast', ...args, '--html', '--file', '../out.html').hint)
        .toContain('report forecast --by 2026-03-02 --since 7d --html');
    }
  });

  it('labels a single completed task and one-day history in text and HTML', () => {
    const cwd = repo(1);
    const args = ['--items', '1', '--since', '1d'];
    for (const output of [cli(cwd, 0, 'report', 'forecast', ...args), page(cwd, ...args)]) {
      expect(output).toContain('1 completed task from');
      expect(output).toContain('(1 calendar day)');
    }
  });

  it('refuses a final event with an impossible calendar date', () => {
    const cwd = repo(10, '2026-02-30T00:00:00Z');
    for (const args of [['--items', '1'], ['--by', '2026-03-10']]) {
      const error = invalid(cwd, 'forecast', ...args);
      expect(error.message).toMatch(/valid calendar dates/);
      expect(error.hint).toMatch(/journal.*timestamp/i);
    }
  });

  it.each([
    ['--items.0=2', '--items.1=3'], ['--items.0=2', '--items=3'], ['--items=3', '--items.0=2'],
    ['--by.0=2026-03-02'], ['--items=1', '--since.0', '2d'],
    ['--items=1', '--html', '--file.0=docs/report.html'], ['--items=1', '--html.0=true'],
  ].map((args) => ({ args })))('rejects dotted option names $args', ({ args }) => {
    invalid(dir, 'forecast', ...args);
  });

  it('rejects dotted flags even when a leading option value names another command', () => {
    const result = cli(dir, 2, '--file', 'task', 'report', 'forecast', '--html', '--items.0=2', '--items=3', '--json');
    expect(JSON.parse(result).error.code).toBe('invalid_argument');
  });

  it.each(['true', 'false'])('rejects indexed flags after --json %s', (value) => {
    const result = cli(dir, 2, '--json', value, 'report', 'forecast', '--items.0=2', '--items=3');
    expect(JSON.parse(result).error.code).toBe('invalid_argument');
  });

  it('keeps task help when report is the title after a leading flag', () => {
    const result = cli(dir, 2, '--json', 'task', 'add', 'report', '--bogus.foo=1');
    expect(JSON.parse(result).error.message).toContain('kadence task --help');
  });

  it('accepts a dotted path in an inline --file value', () => {
    const receipt = report(dir, '--items=1', '--html', '--file=docs/v1.2/forecast.html');
    expect(receipt.path).toMatch(/v1\.2[/\\]forecast\.html$/);
  });

  it.each([
    [], ['--items', '1', '--by', '2026-03-02'], ['--items=2', '--items', '3'],
    ['--by=2026-03-02', '--by', '2026-03-03'], ['--items', '--items=1'],
    ['--items', '1', '--since', '2d', '--since=3'], ['--items', '1', '--json'],
    ['--items', '1', '--html', '--html'], ['--items', '1', '--html', '--file=a', '--file=b'],
    ['--items', '1', '--html', '--file='], ['--items', '1', '--file', 'out.html'],
    ['MS-1', '--items', '1'], ['--list'], ['--items', '1', '--list'],
    ...['--all', '--all=false', '--by-status=false', '--sprint=S', '--month=2026-03', '--scale=day']
      .map((flag) => ['--items', '1', flag]),
  ].map((args) => ({ args })))('refuses ambiguous or incompatible arguments $args', ({ args }) => {
    invalid(dir, 'forecast', ...args);
  });

  it.each([['flow'], ['milestone', 'MS-1'], ['--list'], ['flow', '--list']])(
    'rejects forecast flags on report %s (#%#)', (...args) => {
      for (const flag of ['--items=2', '--by=2026-03-02']) invalid(dir, ...args, flag);
    },
  );

  it.each(['--items', '--by'])('rejects empty, boolean and missing values for %s', (flag) => {
    for (const value of ['', 'false', 'true']) invalid(dir, 'forecast', flag, value);
    invalid(dir, 'forecast', flag);
  });

  it.each(['0', '-1', '1.5', '1e2', '0xf', '2.0', '+3', '9007199254740992', '1x'])(
    'rejects --items=%s before numeric coercion', (value) => {
      invalid(dir, 'forecast', '--items=' + value);
    },
  );

  it.each(['2026-02-28', '2026-03-01', '2026-3-5', '2027-02-29', '2028-03-01'])(
    'rejects an invalid or out-of-range deadline %s', (day) => {
      const { hint } = invalid(dir, 'forecast', '--by', day);
      expect(hint).not.toContain(day);
      expect(hint).toMatch(/--by .*730.*journal/i);
    },
  );

  it.each(['', '1e2', '0', '731d', 'true'])('suggests a valid replacement for --since=%s', (value) => {
    expect(invalid(dir, 'forecast', '--items', '7', '--since=' + value).hint).toContain('forecast --items 7 --since 30d');
  });

  it('keeps malformed date text out of suggested commands', () => {
    const error = invalid(dir, 'forecast', '--by', 'x && echo injected', '--since', '0');
    expect(error.hint ?? '').not.toContain('injected');
  });

  it('publishes both modes in help, catalogue and the additive contract', () => {
    for (const flag of ['--items', '--by']) {
      expect(cli(dir, 0, 'report', '--help')).toContain('report forecast ' + flag);
    }
    expect(cli(dir, 0, 'report', '--list')).toMatch(/^\s*forecast\s+.*--items.*--by/m);
    const { contract } = JSON.parse(cli(dir, 0, 'schema', '--json'));
    const cmd = contract.commands.find((c: { name: string }) => c.name === 'report forecast');
    expect(cmd).toMatchObject({ flags: ['--items', '--by', '--since', '--html', '--file', '--json'], json: true });
    expect(cmd.summary).toContain('forecastReport');
    const shape = contract.shapes.forecastReport;
    expect(shape.notes.percentiles).toMatch(/p50.*p85.*p95.*null/);
    expect([...shape.required].sort()).toEqual(Object.keys(report(dir, '--items=1')).sort());
  });
});
