import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInit } from '../src/cli/commands/init.js';
import {
  runTaskAdd,
  runTaskBlock,
  runTaskCancel,
  runTaskList,
  runTaskMove,
  runTaskShow,
} from '../src/cli/commands/task.js';

let dir: string;
const env = {} as NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-cmd-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
  runInit(dir);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function addTask(title: string, estimate?: number): string {
  const r = runTaskAdd(dir, env, title, estimate === undefined ? {} : { estimate });
  return (r.data!['task'] as { id: string }).id;
}

describe('runTaskList', () => {
  it('hints at what to do next when the journal is empty', () => {
    const r = runTaskList(dir, env, {});
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/task add/);
  });

  it('shows created tasks with sequential numbers', () => {
    addTask('First');
    addTask('Second');
    const r = runTaskList(dir, env, {});
    expect(r.message).toContain('KAD-1');
    expect(r.message).toContain('KAD-2');
    expect(r.message).toContain('First');
  });

  it('filters by status', () => {
    const a = addTask('First');
    addTask('Second');
    runTaskMove(dir, env, a, 'done');
    const r = runTaskList(dir, env, { status: 'done' });
    expect(r.message).toContain('First');
    expect(r.message).not.toContain('Second');
  });

  it('rejects an unknown status in the filter', () => {
    const r = runTaskList(dir, env, { status: 'flying' });
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(2);
  });
});

describe('dependency display', () => {
  it('counts open blockers outside the tree page and preserves all recorded links in JSON', () => {
    const a = addTask('Design');
    const b = addTask('Build');
    const c = addTask('Ship');
    runTaskBlock(dir, env, c, a, false);
    runTaskBlock(dir, env, c, b, false);
    const lastPage = () => runTaskList(dir, env, { tree: true, sort: 'created', offset: 2 });
    expect(runTaskShow(dir, env, c).message).toContain('Blocked by: 2 task(s)');

    runTaskMove(dir, env, a, 'done');
    const tree = lastPage();
    expect(tree.data!['tasks']).toMatchObject([{ id: c, blockedBy: [a, b] }]);
    expect(tree.message).toContain('[blocked]');
    const detail = runTaskShow(dir, env, c);
    expect(detail.message).toContain('Blocked by: 1 task(s)');
    expect(detail.data!['task']).toMatchObject({ blockedBy: [a, b] });

    runTaskCancel(dir, env, b);
    const cleared = lastPage();
    expect(cleared.message).not.toContain('[blocked]');
    const unblocked = runTaskShow(dir, env, c);
    expect(unblocked.message).not.toContain('Blocked by:');
    const raw = unblocked.data!['task'] as { blockedBy: string[] };
    expect(raw.blockedBy).toEqual([a, b]);

    runTaskMove(dir, env, b, 'backlog');
    const reopened = runTaskShow(dir, env, c);
    expect(reopened.message).toContain('Blocked by: 1 task(s)');
    expect(reopened.data!['task']).toMatchObject({ blockedBy: [a, b] });
    expect(lastPage().message).toContain('[blocked]');
  });

  it.each(['done', 'cancelled'])('hides open blockers when the dependent is %s', (status) => {
    const blocker = addTask('Build');
    const c = addTask('Ship');
    runTaskBlock(dir, env, c, blocker, false);
    if (status === 'done') runTaskMove(dir, env, c, status);
    else runTaskCancel(dir, env, c);

    const terminal = runTaskShow(dir, env, c);
    expect(terminal.data!['task']).toMatchObject({ status, blockedBy: [blocker] });
    expect(terminal.message).not.toContain('Blocked by:');
    const tree = runTaskList(dir, env, { tree: true });
    expect(tree.message).toContain('Ship');
    expect(tree.message).not.toContain('[blocked]');
  });
});

describe('runTaskMove', () => {
  it('moves a task to a new state', () => {
    const id = addTask('Task');
    expect(runTaskMove(dir, env, id, 'in_progress').ok).toBe(true);
    expect(runTaskList(dir, env, {}).message).toContain('in_progress');
  });

  it('accepts a human-readable number, not just a ULID', () => {
    addTask('Task');
    const r = runTaskMove(dir, env, 'KAD-1', 'done');
    expect(r.ok).toBe(true);
  });

  it('writes no event when the state is already the same', () => {
    const id = addTask('Task');
    runTaskMove(dir, env, id, 'done');
    // `history` is asked for by name: `task list` stopped carrying it (KAD-44).
    const listed = (): Array<{ history: unknown[] }> =>
      runTaskList(dir, env, { fields: 'history' }).data!['tasks'] as Array<{ history: unknown[] }>;
    const before = listed();
    const r = runTaskMove(dir, env, id, 'done');
    const after = listed();
    expect(r.ok).toBe(true);
    expect(after[0]!.history.length).toBe(before[0]!.history.length);
  });

  it('allows skipping states but warns about it', () => {
    // Forbidding it would force two steps for form's sake, and the journal
    // records the real intent regardless.
    const id = addTask('Task');
    const r = runTaskMove(dir, env, id, 'done');
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/skipping|backlog/i);
  });

  it('reports when the task does not exist', () => {
    const r = runTaskMove(dir, env, 'KAD-99', 'done');
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(1);
    expect(r.message).toMatch(/KAD-99/);
  });

  it('rejects an unknown status', () => {
    const id = addTask('Task');
    const r = runTaskMove(dir, env, id, 'teleported');
    expect(r.ok).toBe(false);
    expect(r.exitCode).toBe(2);
    expect(r.message).toMatch(/backlog/);
  });
});
