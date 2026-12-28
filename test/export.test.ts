import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { realpathSync, mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInit } from '../src/cli/commands/init.js';
import {
  repoRelative,
  runTaskAdd,
  runTaskBlock,
  runTaskCancel,
  runTaskClaim,
  runTaskMove,
  runTaskAssign,
  runTaskCriterionAdd,
  runTaskCriterionCheck,
} from '../src/cli/commands/task.js';
import { runDecisionAdd } from '../src/cli/commands/decision.js';
import { runSprintCreate, runSprintAdd } from '../src/cli/commands/sprint.js';
import { runMilestoneCreate, runMilestoneAdd } from '../src/cli/commands/milestone.js';
import { runBoardExport, runBoardConfig } from '../src/cli/commands/board.js';
import { runReport } from '../src/cli/commands/report.js';
import type { EventType } from '../src/core/event.js';
import { append, compact } from '../src/core/store.js';
import { ulid } from '../src/core/ulid.js';

/**
 * The static export — the experiment that stands in for a web UI.
 *
 * The whole point is that a file can carry the human's view without a server:
 * no process outlives the command, and nothing in the page reaches the network.
 * If either of those stops being true, this has quietly become the thing the
 * product said it would not build. The kill condition is in
 * docs/product/feature-adoption-2026-09.md.
 */

let dir: string;
const env = {} as NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-export-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
  runInit(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A repository with one of everything the export claims to show. */
function busyRepo(): void {
  runSprintCreate(dir, env, 'Sprint 1');
  runTaskAdd(dir, env, 'Login form', { estimate: 3, priority: 'high' });
  runTaskAdd(dir, env, 'Signup form', { estimate: 5 });
  runTaskAdd(dir, env, 'Password reset', { estimate: 2 });
  runSprintAdd(dir, env, 'KAD-1', {});
  runSprintAdd(dir, env, 'KAD-2', {});
  runTaskMove(dir, env, 'KAD-1', 'done');
  runTaskMove(dir, env, 'KAD-2', 'in_progress');
  runTaskCriterionAdd(dir, env, 'KAD-2', 'Tests green');
  runTaskCriterionAdd(dir, env, 'KAD-2', 'Docs updated');
  runTaskCriterionCheck(dir, env, 'KAD-2', '1', false);
  runMilestoneCreate(dir, env, '1.0', { due: '2026-12-01' });
  runMilestoneAdd(dir, env, 'KAD-1', '1.0');
  runDecisionAdd(dir, env, 'Use ULIDs everywhere', {
    why: 'Clocks disagree between machines',
    rejected: 'Auto-increment integers',
  });
}

function exportedCard(label: string): string {
  expect(runBoardExport(dir, env, { html: true }).ok).toBe(true);
  const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');
  const card = html.split('\n').find((line) =>
    line.startsWith('<div class="card ') && line.includes(`<span class="label">${label}</span>`),
  );
  if (!card) throw new Error(`Missing card for ${label}`);
  return card;
}

describe('HTML dependency markers', () => {
  beforeEach(() => {
    runTaskAdd(dir, env, 'Build', {});
    runTaskAdd(dir, env, 'Ship', {});
    runTaskBlock(dir, env, 'KAD-2', 'KAD-1', false);
  });

  it('counts only unfinished dependencies and restores the status when the last one clears', () => {
    runTaskMove(dir, env, 'KAD-2', 'in_progress');
    runTaskAdd(dir, env, 'Review', {});
    runTaskBlock(dir, env, 'KAD-2', 'KAD-3', false);
    runTaskMove(dir, env, 'KAD-1', 'done');

    const mixed = exportedCard('KAD-2');
    expect(mixed).toContain('blocked by 1');
    expect(mixed).toContain('card blocked');

    runTaskCancel(dir, env, 'KAD-3');
    const cleared = exportedCard('KAD-2');
    expect(cleared).not.toContain('pill danger');
    expect(cleared).not.toContain('card blocked');
    expect(cleared).toContain('card in_progress');
  });

  it.each(['done', 'cancelled'])('hides open dependencies on a %s card', (status) => {
    if (status === 'done') runTaskMove(dir, env, 'KAD-2', status);
    else runTaskCancel(dir, env, 'KAD-2');

    const terminal = exportedCard('KAD-2');
    expect(terminal).not.toContain('blocked by');
    expect(terminal).toContain(`card ${status}`);
  });

  it('keeps a manually blocked card red when its dependency is done', () => {
    runTaskMove(dir, env, 'KAD-2', 'blocked');
    runTaskMove(dir, env, 'KAD-1', 'done');
    const manual = exportedCard('KAD-2');
    expect(manual).toContain('card blocked');
    expect(manual).not.toContain('blocked by');
  });

  it('keeps contested styling while a dependency is open and after it clears', () => {
    runTaskClaim(dir, { KADENCE_ACTOR: 'alice' }, 'KAD-2');
    runTaskClaim(dir, { KADENCE_ACTOR: 'bob' }, 'KAD-2');
    const contested = exportedCard('KAD-2');
    expect(contested).toContain('card contested');
    expect(contested).toContain('blocked by 1');

    runTaskMove(dir, env, 'KAD-1', 'done');
    const cleared = exportedCard('KAD-2');
    expect(cleared).toContain('card contested');
    expect(cleared).toContain('contested: bob');
    expect(cleared).not.toContain('blocked by');
  });
});

describe('HTML export', () => {
  it('writes one file that opens from disk', () => {
    busyRepo();
    const r = runBoardExport(dir, env, { html: true });
    expect(r.ok).toBe(true);
    const path = join(dir, 'kadence-board.html');
    expect(existsSync(path)).toBe(true);
    expect(r.message).toContain(realpathSync.native(path));

    const html = readFileSync(path, 'utf8');
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('</html>');
  });

  it('reaches the network for nothing at all', () => {
    // The line this experiment must not cross. Asserted structurally rather
    // than by URL scheme: a protocol-relative `//host/x`, a `url()` in the
    // inline stylesheet or an `@font-face` would all load at open time and
    // would all pass a check for `https?:`.
    busyRepo();
    runBoardExport(dir, env, { html: true });
    const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');

    for (const forbidden of [
      /<script/i,
      /<link/i,
      /<img/i,
      /<iframe/i,
      /<object/i,
      /<embed/i,
      /<video/i,
      /<audio/i,
      /srcset/i,
      /url\(/i,
      /@font-face/i,
      /@import/i,
      /fetch\(|XMLHttpRequest|WebSocket|EventSource/,
      /rel\s*=\s*["'](?:preload|prefetch|dns-prefetch|preconnect)/i,
      // Protocol-relative, which no scheme check would catch.
      /["']\/\/[a-z]/i,
      /https?:/i,
    ]) {
      expect(html, `the page must not contain ${forbidden}`).not.toMatch(forbidden);
    }
  });

  it('escapes every place a person can type, not only the title', () => {
    // The title was covered; the assignee, the milestone name, the decision
    // text and the status — which lands in a class attribute — were not.
    runTaskAdd(dir, env, 'A task', {});
    runTaskAssign(dir, env, 'KAD-1', '<img src=x onerror=alert(1)>');
    runMilestoneCreate(dir, env, '<script>ms</script>', {});
    runMilestoneAdd(dir, env, 'KAD-1', '<script>ms</script>');
    runDecisionAdd(dir, env, '<b>title</b>', { why: '<i>why</i>', rejected: '<u>no</u>' });
    runBoardConfig(dir, env, 'todo,he_said_"x",done', undefined);
    runTaskMove(dir, env, 'KAD-1', 'he_said_"x"');

    runBoardExport(dir, env, { html: true });
    const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');

    for (const raw of ['<img src=x', '<script>ms', '<b>title</b>', '<i>why</i>', '<u>no</u>']) {
      expect(html, `${raw} must not reach the page raw`).not.toContain(raw);
    }
    // And the quote in the status must not break out of the class attribute.
    expect(html).toContain('class="card he_said_&quot;x&quot;"');
  });

  it('draws the burndown when a sprint is running', () => {
    // The one section skipped without an active sprint, and so the one nothing
    // else exercises.
    busyRepo();
    runBoardExport(dir, env, { html: true });
    const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');
    expect(html).toContain('Burndown');
    expect(html).toMatch(/class="chart"/);
  });

  it('keeps decisions and milestones on a board with no tasks', () => {
    // A repository that records a decision before its first task is the case
    // this product is for; exporting "no tasks yet" and dropping it would be
    // the worst possible omission.
    runDecisionAdd(dir, env, 'Use ULIDs everywhere', { why: 'Clocks disagree' });
    runMilestoneCreate(dir, env, '1.0', {});
    runBoardExport(dir, env, { html: true });
    const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');
    expect(html).toContain('No tasks yet');
    expect(html).toContain('Use ULIDs everywhere');
    expect(html).toContain('Milestones');
  });

  it('refuses a path outside the repository', () => {
    // The file is written before anything else happens, so containment is
    // checked rather than described.
    busyRepo();
    for (const escape of ['../escaped.html', '/tmp/escaped.html', 'docs/../../escaped.html']) {
      const r = runBoardExport(dir, env, { html: true, file: escape });
      expect(r.ok, `${escape} must be refused`).toBe(false);
      expect(r.error!.code).toBe('invalid_argument');
      expect(existsSync(join(dir, '..', 'escaped.html'))).toBe(false);
    }
  });

  it('validates the resolved location of a linked directory before accepting new files', () => {
    symlinkSync(tmpdir(), join(dir, 'linked'), 'junction');
    expect(repoRelative(dir, 'linked/new/file.md', 'choose a local path')).toMatchObject({ ok: false });
    mkdirSync(join(dir, 'docs'));
    symlinkSync(join(dir, 'docs'), join(dir, 'internal'), 'junction');
    expect(repoRelative(dir, 'internal/file.md', '')).toMatchObject({ rel: join('internal', 'file.md') });
  });

  it('fails rather than throwing when the target is a directory', () => {
    busyRepo();
    mkdirSync(join(dir, 'out'), { recursive: true });
    const r = runBoardExport(dir, env, { md: true, file: 'out' });
    expect(r.ok).toBe(false);
    expect(r.error!.code).toBe('conflicting_state');
  });

  it('shows the board, the sprint, the milestones and the decisions', () => {
    busyRepo();
    runBoardExport(dir, env, { html: true });
    const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');

    expect(html).toContain('Login form');
    expect(html).toContain('Signup form');
    expect(html).toContain('Sprint 1');
    expect(html).toContain('1.0');
    expect(html).toContain('Use ULIDs everywhere');
    expect(html).toContain('Clocks disagree between machines');
    expect(html).toContain('Tests green');
  });

  it('escapes anything a person typed', () => {
    runTaskAdd(dir, env, '<script>alert(1)</script> & "quotes"', {});
    runBoardExport(dir, env, { html: true });
    const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;');
    expect(html).toContain('&amp;');
  });

  it('takes a path when given one', () => {
    busyRepo();
    const r = runBoardExport(dir, env, { html: true, file: 'docs/board.html' });
    expect(r.ok).toBe(true);
    expect(existsSync(join(dir, 'docs', 'board.html'))).toBe(true);
  });

  it('says when the board is empty rather than writing a blank page', () => {
    const r = runBoardExport(dir, env, { html: true });
    expect(r.ok).toBe(true);
    const html = readFileSync(join(dir, 'kadence-board.html'), 'utf8');
    expect(html).toContain('No tasks yet');
  });
});

describe('Markdown export', () => {
  it('writes a board a README can carry', () => {
    busyRepo();
    const r = runBoardExport(dir, env, { md: true });
    expect(r.ok).toBe(true);
    const md = readFileSync(join(dir, 'kadence-board.md'), 'utf8');
    expect(md).toMatch(/^#/m);
    expect(md).toContain('Login form');
    expect(md).toContain('| KAD-1 |');
  });

  it('escapes a pipe so one title cannot break the table', () => {
    runTaskAdd(dir, env, 'Fix a | b parsing', {});
    runBoardExport(dir, env, { md: true });
    const md = readFileSync(join(dir, 'kadence-board.md'), 'utf8');
    expect(md).toContain('Fix a \\| b parsing');
  });

  it('escapes a pipe in a status too, not only in a title', () => {
    // Statuses are configurable and permit every character but whitespace, so
    // the column count depends on a value the team chose.
    runBoardConfig(dir, env, 'todo,do|ne2,done', undefined);
    runTaskAdd(dir, env, 'Piped', {});
    runTaskMove(dir, env, 'KAD-1', 'do|ne2');
    runBoardExport(dir, env, { md: true });
    const md = readFileSync(join(dir, 'kadence-board.md'), 'utf8');
    const row = md.split('\n').find((l) => l.includes('Piped'))!;
    // Split on unescaped pipes only — an escaped one is a character in a cell,
    // which is the whole point of escaping it.
    expect(row.split(/(?<!\\)\|/)).toHaveLength(10);
    expect(row).toContain('do\\|ne2');
  });

  it('a title carrying the end marker cannot split the section', () => {
    // The marker is what the upsert searches for. A task titled after it would
    // end the block early, and the corruption would grow by one copy on every
    // export.
    const readme = join(dir, 'README.md');
    writeFileSync(readme, '# My project\n\nKeep me.\n', 'utf8');
    runTaskAdd(dir, env, 'Fix the <!-- kadence:board:end --> parser', {});

    for (let i = 0; i < 3; i++) runBoardExport(dir, env, { md: true, readme: true });

    const after = readFileSync(readme, 'utf8');
    expect(after).toContain('Keep me.');
    expect(after.split('<!-- kadence:board:begin -->')).toHaveLength(2);
    expect(after.split('<!-- kadence:board:end -->')).toHaveLength(2);
  });

  it('refuses --file together with --readme rather than ignoring it', () => {
    writeFileSync(join(dir, 'README.md'), '# P\n', 'utf8');
    const r = runBoardExport(dir, env, { md: true, readme: true, file: 'docs/x.md' });
    expect(r.ok).toBe(false);
    expect(r.error!.code).toBe('invalid_argument');
  });

  it('updates the section between markers and leaves the rest of the file alone', () => {
    busyRepo();
    const readme = join(dir, 'README.md');
    writeFileSync(
      readme,
      '# My project\n\nSomething I wrote.\n\n<!-- kadence:board:begin -->\nold\n<!-- kadence:board:end -->\n\nA closing paragraph.\n',
      'utf8',
    );

    const r = runBoardExport(dir, env, { md: true, readme: true });
    expect(r.ok).toBe(true);
    const after = readFileSync(readme, 'utf8');
    expect(after).toContain('# My project');
    expect(after).toContain('Something I wrote.');
    expect(after).toContain('A closing paragraph.');
    expect(after).not.toContain('\nold\n');
    expect(after).toContain('Login form');
    // Exactly one section, however many times it is run.
    runBoardExport(dir, env, { md: true, readme: true });
    const twice = readFileSync(readme, 'utf8');
    expect(twice.split('<!-- kadence:board:begin -->')).toHaveLength(2);
  });

  it('appends the section when the README has no markers yet', () => {
    busyRepo();
    const readme = join(dir, 'README.md');
    writeFileSync(readme, '# My project\n', 'utf8');
    runBoardExport(dir, env, { md: true, readme: true });
    const after = readFileSync(readme, 'utf8');
    expect(after).toContain('# My project');
    expect(after).toContain('<!-- kadence:board:begin -->');
  });

  it('refuses --readme without a README rather than creating one', () => {
    // A state refusal, not a bad argument: the caller typed no path.
    busyRepo();
    const r = runBoardExport(dir, env, { md: true, readme: true });
    expect(r.ok).toBe(false);
    expect(r.error!.code).toBe('conflicting_state');
    expect(r.exitCode).toBe(1);
  });
});

describe('export arguments', () => {
  it('needs to be told which format', () => {
    const r = runBoardExport(dir, env, {});
    expect(r.ok).toBe(false);
    expect(r.error!.code).toBe('invalid_argument');
    expect(r.message).toMatch(/--html/);
    expect(r.message).toMatch(/--md/);
  });

  it('refuses --readme with --html, because a README is markdown', () => {
    const r = runBoardExport(dir, env, { html: true, readme: true });
    expect(r.ok).toBe(false);
    expect(r.error!.code).toBe('invalid_argument');
  });
});

describe('Reports in board snapshots', () => {
  function write(type: EventType, day: string, data: Record<string, unknown>, entity?: string): string {
    const id = ulid();
    append(dir, { id, entity: entity ?? id, type, data, actor: 'tester', source: 'agent', ts: day + 'T12:00:00Z' });
    return id;
  }

  function reports(format: 'html' | 'md', readme = false): string {
    const path = join(dir, readme ? 'README.md' : `kadence-board.${format}`);
    const result = runBoardExport(dir, env, { [format]: true, readme });
    expect(result.ok).toBe(true);
    const content = readFileSync(path, 'utf8');
    expect(result.data).toEqual({
      schema: 'kadence/v1', ok: true, format, path: realpathSync.native(path), section: readme, bytes: Buffer.byteLength(content),
    });
    const heading = format === 'html' ? '<h2>Reports</h2>' : '## Reports';
    expect(content.includes(heading), `Missing ${heading}`).toBe(true);
    const tasks = format === 'html' ? '<h2>Tasks</h2>' : '\n## Tasks';
    const body = content.split(heading)[1]!.split(tasks)[0]!;
    for (const name of ['Flow', 'Velocity', 'Cumulative flow (CFD)', 'Milestone progress']) {
      expect(body).toContain(format === 'html' ? `<h3>${name}</h3>` : `### ${name}`);
    }
    return body;
  }

  function text(body: string): string {
    return body.replace(/<[^>]+>|[|*]/g, ' ').replace(/\s+/g, ' ');
  }

  afterEach(() => vi.useRealTimers());

  it.each(['html', 'md'] as const)('explains missing samples in %s', (format) => {
    const body = reports(format);
    expect(body).toMatch(/cycle time.*no data/i);
    expect(body).toContain('No closed sprint');
    expect(body).toMatch(/Cumulative flow[^]*No tasks/);
    expect(body).toContain('No milestones');
    expect(body).not.toMatch(/NaN|Infinity/);
  });

  it.each(['html', 'md'] as const)('shows CFD counts for __proto__ and a removed column in %s', (format) => {
    write('board.configured', '2025-01-01', { statuses: ['backlog', 'qa', '__proto__', 'done'] });
    const task = write('task.created', '2025-01-08', { title: 'Ship' });
    write('task.moved', '2025-01-08', { to: 'qa' }, task);
    write('task.moved', '2025-01-09', { to: '__proto__' }, task);
    write('board.configured', '2025-01-10', { statuses: ['backlog', '__proto__', 'done'] });
    vi.setSystemTime(new Date('2025-01-30T16:15:00Z'));

    const plain = text(reports(format)).replaceAll('\\_', '_');
    expect(plain).toContain('backlog __proto__ done qa');
    expect(plain).toContain('2025-01-08 0 0 0 1');
    expect(plain).toContain('2025-01-30 0 1 0 0');
  });

  it.each(['html', 'md'] as const)('matches standalone flow, CFD and sprint close figures in %s', (format) => {
    const sprint = write('sprint.created', '2025-01-01', { name: 'January' });
    const done = write('task.created', '2025-01-02', { title: 'Build', estimate: 3 });
    const open = write('task.created', '2025-01-02', { title: 'Ship', estimate: 5 });
    for (const task of [done, open]) write('sprint.task_added', '2025-01-02', { task }, sprint);
    write('task.moved', '2025-01-05', { to: 'in_progress' }, done);
    write('task.moved', '2025-01-10', { to: 'done' }, done);
    write('sprint.closed', '2025-01-11', {}, sprint);
    write('task.updated', '2025-01-12', { estimate: 13 }, open);
    write('task.moved', '2025-01-15', { to: 'in_progress' }, open);
    write('sprint.created', '2025-01-15', { name: 'Future sprint' });
    vi.setSystemTime(new Date('2025-01-30T16:15:00Z'));

    expect(runReport(dir, env, 'flow', {}).data).toMatchObject({
      wip: 1, finished: 1, cycleTime: { p50: 5, n: 1 }, window: { from: '2025-01-01', to: '2025-01-30' },
    });
    expect(runReport(dir, env, 'velocity', {}).data).toMatchObject({
      rows: [{ name: 'January', committed: 8, velocity: 3 }],
    });
    expect(runReport(dir, env, 'cfd', {}).data).toMatchObject({
      days: expect.arrayContaining([expect.objectContaining({
        date: '2025-01-08', counts: expect.objectContaining({ backlog: 1, in_progress: 1 }),
      })]),
    });
    const body = reports(format);
    const plain = text(body);
    expect(plain).toContain('2025-01-01 to 2025-01-30 UTC');
    expect(plain).toMatch(/WIP 1.*Finished 1.*Cycle time.*p50 5/);
    expect(plain).toMatch(/Committed.*Finished.*January 8 3.*four to eight/);
    expect(plain).not.toContain('Future sprint');
    expect(plain).toContain('2025-01-08 1 0 1 0 0 0 0');
    expect(plain).toContain('2025-01-30 0 0 1 0 0 1 0');
    if (format === 'html') {
      expect(body).toMatch(/2025-01-08.*<div[^>]*width:50%.*<div[^>]*width:50%/);
      expect(body).not.toMatch(/NaN|Infinity/);
    }
  });

  it.each(['html', 'md'] as const)('keeps archived close figures and explains empty and partial scope in %s', (format) => {
    const closed = write('milestone.created', '2024-12-01', { name: 'Archive' });
    const old = write('task.created', '2024-12-01', { title: 'Old', estimate: 8 });
    write('milestone.task_added', '2024-12-01', { task: old }, closed);
    write('milestone.closed', '2024-12-05', {}, closed);
    expect(compact(dir, '2025-01').archivedMonths).toContain('2024-12');
    write('task.updated', '2025-01-01', { estimate: 13 }, old);
    write('task.moved', '2025-01-10', { to: 'done' }, old);
    for (const day of ['2025-01-17', '2025-01-24']) {
      const task = write('task.created', day, { title: 'Other work' });
      write('task.moved', day, { to: 'done' }, task);
    }
    const launch = write('milestone.created', '2025-01-25', { name: 'Launch' });
    for (const data of [{ title: 'Zero', estimate: 0 }, { title: 'Unknown' }, { title: 'Skip', estimate: 9 }]) {
      const task = write('task.created', '2025-01-25', data);
      write('milestone.task_added', '2025-01-25', { task }, launch);
      if (data.title === 'Skip') write('task.cancelled', '2025-01-25', {}, task);
    }
    write('milestone.created', '2025-01-25', { name: 'Later' });
    vi.setSystemTime(new Date('2025-01-30T16:15:00Z'));
    expect(runReport(dir, env, 'milestone', { ref: 'Launch' }).data).toMatchObject({
      forecastRange: { from: '2025-02-07', to: '2025-02-13' }, unestimatedRatio: 0.5,
    });
    const plain = text(reports(format));
    expect(plain).toMatch(/Archive.*closed.*2024-12-05.*Scope 8.*Remaining 8.*Open tasks 1 of 1.*No forecast/i);
    expect(plain).toMatch(/Launch.*Scope 0.*Remaining 0.*Open tasks 2 of 2.*Unestimated 1 of 2.*30%/i);
    expect(plain).toMatch(/2025-02-07 to 2025-02-13 UTC.*full pace.*no new tasks/);
    expect(plain).toMatch(/Later.*milestone is empty/);
  });

  it('escapes report labels and preserves the README around repeated exports', () => {
    runBoardConfig(dir, env, 'backlog,<b>|qa,done', undefined, '<b>|qa');
    const sprint = write('sprint.created', '2025-01-01', { name: 'Week <script>|<!-- kadence:board:end -->' });
    write('sprint.closed', '2025-01-02', {}, sprint);
    write('milestone.created', '2025-01-02', { name: 'Ship <img>|<!-- kadence:board:begin -->' });
    runTaskAdd(dir, env, 'Test', {});
    const html = reports('html');
    expect(html).not.toMatch(/<script|<img|<b>|style="[^"]*qa/);
    expect(html).toContain('&lt;b&gt;|qa');
    expect(html).toContain('Week &lt;script&gt;');
    expect(html).toContain('Ship &lt;img&gt;');
    const path = join(dir, 'README.md');
    writeFileSync(path, 'Before\n<!-- kadence:board:begin -->\nold\n<!-- kadence:board:end -->\nAfter\n');
    reports('md', true);
    const md = reports('md', true);
    expect(md).toContain('&lt;b&gt;\\|qa');
    expect(md).toContain('Week &lt;script&gt;\\|&lt;!--');
    expect(md).toContain('Ship &lt;img&gt;\\|&lt;!--');
    const file = readFileSync(path, 'utf8');
    expect(file.match(/<!-- kadence:board:/g)).toHaveLength(2);
    expect(file).toMatch(/^Before\n[^]*\nAfter\n$/);
  });
});
