import { resolveContext, isContext, loadState, type CommandResult } from './task.js';
import {
  runTaskMove,
  runTaskAssign,
  runTaskAdd,
  runTaskDelete,
  runTaskComment,
  runTaskClaim,
  runTaskRelease,
  runTaskCriterionCheck,
  runTaskLog,
} from './task.js';
import {
  runSprintStatus,
  runSprintStart,
  runSprintClose,
  runSprintAdd,
  runSprintBurndown,
} from './sprint.js';
import { runReport } from './report.js';
import { editText, canUseEditor } from '../editor.js';
import { currentBranch, defaultBaseBranch, eventIdsOnBranch } from '../../core/git.js';
import { runTaskEdit } from './task.js';
import { eventsDir } from '../../core/store.js';

/**
 * The interactive board.
 *
 * blessed is imported dynamically and nowhere else: a `kadence task add` must
 * not pay the ~28 ms it costs to load. The 200 ms guardrail applies to
 * commands people run dozens of times a day; an interactive session is started
 * once and lives for minutes, so the cost lands where it is invisible.
 */
export async function runUi(cwd: string, env: NodeJS.ProcessEnv): Promise<CommandResult> {
  const ctx = resolveContext(cwd, env);
  if (!isContext(ctx)) return ctx;

  if (process.stdout.isTTY !== true) {
    return {
      ok: false,
      exitCode: 1,
      message:
        'The interactive board needs a terminal.\n' +
        'For pipes and scripts use:\n  kadence board --json',
    };
  }

  let board: typeof import('../../tui/board.js');
  try {
    board = await import('../../tui/board.js');
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      message:
        `The interactive board could not start: ${(err as Error).message}\n` +
        'The plain board always works:\n  kadence board',
    };
  }

  board.runBoardUi({
    reload: () => loadState(ctx.root, ctx.actor),
    journalDir: eventsDir(ctx.root),
    actor: ctx.actor,
    branchEventIds: () => {
      // Two different failures, reported as two: a detached HEAD and a base
      // that does not exist need different things from the user.
      const name = currentBranch(ctx.root);
      if (name === null) return { reason: 'detached' as const };
      const base = defaultBaseBranch(ctx.root);
      const ids = eventIdsOnBranch(ctx.root, base, name);
      if (ids === null) return { reason: 'no-base' as const, base };
      return { ids, name, base };
    },

    // Each action goes through the same command the CLI uses, so the board can
    // never drift from the terminal in what a move or an assignment means.
    move: (taskId, status) => messageOf(runTaskMove(cwd, env, taskId, status)),
    assign: (taskId, who) => messageOf(runTaskAssign(cwd, env, taskId, who)),
    create: (title) => messageOf(runTaskAdd(cwd, env, title, {})),
    remove: (taskId) => messageOf(runTaskDelete(cwd, env, taskId)),

    edit: (taskId) => {
      if (!canUseEditor(env, true)) return 'No editor available.';

      const { state } = loadState(ctx.root, ctx.actor);
      const task = state.tasks.find((t) => t.id === taskId);
      if (task === undefined) return 'Task not found.';

      const r = editText(env, task.description ?? '', `Editing the description of ${task.label}.`);
      if (r.error !== null) return r.error;
      if (r.text === null) return 'Aborted — nothing changed.';

      return messageOf(runTaskEdit(cwd, env, taskId, { description: r.text }));
    },

    comment: (taskId, text) => messageOf(runTaskComment(cwd, env, taskId, text)),

    setField: (taskId, field, value) => setBoardField(cwd, env, taskId, field, value),
    logTime: (taskId, duration) => messageOf(runTaskLog(cwd, env, taskId, duration)),
    setPriority: (taskId, priority) => messageOf(runTaskEdit(cwd, env, taskId, { priority })),
    addToSprint: (taskId) => messageOf(runSprintAdd(cwd, env, taskId, {})),
    claim: (taskId) => messageOf(runTaskClaim(cwd, env, taskId, {})),
    release: (taskId) => messageOf(runTaskRelease(cwd, env, taskId)),
    toggleCriterion: (taskId, n, uncheck) =>
      messageOf(runTaskCriterionCheck(cwd, env, taskId, String(n), uncheck)),

    // Reports return their whole text: a dialog has room for it, unlike the
    // single status line an action gets.
    sprintStatus: () => runSprintStatus(cwd, env).message,
    burndown: () => runSprintBurndown(cwd, env, undefined).message,
    flow: () => runReport(cwd, env, 'flow', {}).message,
    velocity: () => runReport(cwd, env, 'velocity', {}).message,
    sprintStart: () => messageOf(runSprintStart(cwd, env, undefined)),
    sprintClose: () => messageOf(runSprintClose(cwd, env)),
  });

  // blessed owns the process from here; it exits on `q`.
  return { ok: true, exitCode: 0, message: '' };
}

/** First line only — the board has one status row, not a scrollback. */
function messageOf(result: CommandResult): string {
  return result.message.split('\n')[0] ?? '';
}

/** Save an edit from the detail dialog through the corresponding CLI command. */
export function setBoardField(
  cwd: string,
  env: NodeJS.ProcessEnv,
  taskId: string,
  field: string,
  value: string,
): string {
  const text = value.trim();

  if (field === 'status') return messageOf(runTaskMove(cwd, env, taskId, text));
  if (field === 'assignee') {
    return messageOf(runTaskAssign(cwd, env, taskId, text.length === 0 ? 'none' : text));
  }
  if (field === 'estimate') {
    const points = Number(text);
    if (text === '' || !Number.isFinite(points) || points < 0) return 'Enter zero or a positive number of points.';
    return messageOf(runTaskEdit(cwd, env, taskId, { estimate: points }));
  }
  if (field === 'labels') {
    const labels = text
      .split(',')
      .map((l) => l.trim())
      .filter((l) => l.length > 0);
    return messageOf(runTaskEdit(cwd, env, taskId, { labels }));
  }

  // title, description, type, priority, start, due — plain string fields.
  return messageOf(runTaskEdit(cwd, env, taskId, { [field]: text }));
}
