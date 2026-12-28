import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const CLI = resolve('dist/cli.js');
let dir: string;

function run(...args: string[]): string {
  return execFileSync(process.execPath, [CLI, ...args], { cwd: dir, encoding: 'utf8' });
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-stats-cli-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('kadence stats', () => {
  it('advertises points in the top-level command list', () => {
    const stats = run('--help').split('\n').find((line) => line.trimStart().startsWith('stats '));
    expect(stats).toMatch(/\bpoints\b/i);
  });

  it('names the per-assignee points field in the stats schema', () => {
    const { contract } = JSON.parse(run('schema', '--json'));
    const stats = contract.commands.find((command: { name: string }) => command.name === 'stats');
    expect(stats.summary).toContain('openPointsByAssignee');
  });

  it('moves points with the assignee and restores them alongside counts on reopen', () => {
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
    run('init');
    run('task', 'add', 'Fix login', '--assignee', 'alice', '--estimate', '5');
    run('task', 'add', 'Investigate timeout', '--assignee', 'bob');
    const stats = () => JSON.parse(run('stats', '--json'));

    expect(stats()).toMatchObject({
      byAssignee: [{ assignee: 'alice', count: 1 }, { assignee: 'bob', count: 1 }],
      openPointsByAssignee: [
        { assignee: 'alice', open: 1, openPoints: 5, unestimated: 0 },
        { assignee: 'bob', open: 1, openPoints: 0, unestimated: 1 },
      ],
    });

    run('task', 'assign', 'KAD-1', 'bob');
    const bothOpen = {
      byAssignee: [{ assignee: 'bob', count: 2 }],
      openPointsByAssignee: [{ assignee: 'bob', open: 2, openPoints: 5, unestimated: 1 }],
    };
    expect(stats()).toMatchObject(bothOpen);

    run('task', 'move', 'KAD-1', 'done');
    expect(stats()).toMatchObject({
      byAssignee: [{ assignee: 'bob', count: 1 }],
      openPointsByAssignee: [{ assignee: 'bob', open: 1, openPoints: 0, unestimated: 1 }],
    });

    run('task', 'move', 'KAD-1', 'backlog');
    expect(stats()).toMatchObject(bothOpen);
  });
});
