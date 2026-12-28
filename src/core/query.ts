import type { Task, TaskStatus, TaskType, Priority, ProjectState } from './projection.js';
import { search } from './search.js';
import {
  TERMINAL_STATUS,
  CANCELLED_STATUS,
  DEFAULT_STATUSES,
  DEFAULT_STARTED,
} from './projection.js';
import { beforeStarted } from './flow.js';
import { compareRank } from './rank.js';

/**
 * Filtering, search and sorting over a folded state.
 *
 * Pure functions on purpose: the CLI, the JSON contract and the future TUI all
 * need the same answers, and duplicating this logic per surface is how three
 * views start disagreeing about what "overdue" means.
 */

export interface TaskFilters {
  /**
   * Words across title, description, criteria and comments, matched the way
   * `kadence search` matches them. Applied by `matchTasks`, which has the
   * state search needs; `filterTasks` ignores it.
   */
  search?: string;
  status?: string;
  type?: string;
  priority?: string;
  /** An address, or `none` for unassigned work. */
  assignee?: string;
  label?: string;
  sprint?: string;
  /** ULID of a milestone: only its tasks. */
  milestone?: string;
  overdue?: boolean;
  dueBefore?: string;
}

export type SortKey = 'created' | 'priority' | 'due' | 'estimate' | 'rank';

const PRIORITY_RANK: Record<Priority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

/**
 * Applies every filter with AND.
 *
 * OR would be almost always wrong: someone asking for `--type bug --priority
 * urgent` wants urgent bugs, not everything that is either.
 */
export function filterTasks(
  tasks: readonly Task[],
  filters: TaskFilters,
  today: Date = new Date(),
): Task[] {
  const todayIso = today.toISOString().slice(0, 10);

  return tasks.filter((t) => {
    if (filters.status !== undefined && t.status !== filters.status) return false;
    if (filters.type !== undefined && t.type !== filters.type) return false;
    if (filters.priority !== undefined && t.priority !== filters.priority) return false;

    if (filters.assignee !== undefined) {
      const want = filters.assignee.toLowerCase();
      // `none` is the only way to ask for unassigned work — an empty string
      // would be indistinguishable from "filter not set".
      const actual = (t.assignee ?? '').toLowerCase();
      if (want === 'none' ? actual !== '' : actual !== want) return false;
    }

    if (filters.label !== undefined) {
      const want = filters.label.toLowerCase();
      if (!t.labels.some((l) => l.toLowerCase() === want)) return false;
    }

    if (filters.sprint !== undefined && t.sprint !== filters.sprint) return false;
    if (filters.milestone !== undefined && t.milestone !== filters.milestone) return false;

    // A task with no deadline can never be late — there is nothing to be late for.
    if (filters.overdue === true && (t.due === null || t.due >= todayIso)) return false;
    if (filters.dueBefore !== undefined && (t.due === null || t.due >= filters.dueBefore)) {
      return false;
    }

    return true;
  });
}

/**
 * Sorts a copy — the caller's array is never reordered.
 *
 * Tasks missing the sort value always go last: a missing deadline is not
 * "the year zero", and a missing estimate is not zero points.
 */
/**
 * The tasks `task list` returns: the filters, and `search` when it is set.
 *
 * Search runs on the engine `kadence search` uses, restricted to tasks, so
 * there is one idea of what "matches" means in the product (KAD-55). Every
 * matching task comes back, not the top five, ranked most relevant first; the
 * caller's --sort, when given, overrides the ranking.
 */
export function matchTasks(
  state: ProjectState,
  filters: TaskFilters,
  today: Date = new Date(),
): Task[] {
  const text = filters.search?.trim() ?? '';
  if (text.length === 0) return filterTasks(state.tasks, filters, today);

  const rankOf = new Map(
    search(state, text, { kinds: ['task'], every: true }).map((hit, i) => [hit.id, i] as const),
  );
  return filterTasks(
    state.tasks.filter((t) => rankOf.has(t.id)),
    filters,
    today,
  ).sort((a, b) => rankOf.get(a.id)! - rankOf.get(b.id)!);
}

export function sortTasks(tasks: readonly Task[], key: SortKey): Task[] {
  const out = [...tasks];

  switch (key) {
    case 'priority':
      return out.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
    case 'due':
      return out.sort((a, b) => nullsLast(a.due, b.due, (x, y) => (x < y ? -1 : x > y ? 1 : 0)));
    case 'estimate':
      return out.sort((a, b) => nullsLast(a.estimate, b.estimate, (x, y) => y - x));
    case 'rank':
      // The backlog's own order; the unranked follow in creation order.
      return out.sort((a, b) => compareRank(a, b) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    case 'created':
    default:
      // Ids are ULIDs, so lexicographic order is creation order.
      return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
}

function nullsLast<T>(a: T | null, b: T | null, compare: (x: T, y: T) => number): number {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return compare(a, b);
}

/**
 * Explains an empty result by naming the filters that produced it.
 *
 * "No tasks found" leaves the user guessing whether the board is empty or the
 * query was too narrow — and those call for opposite next steps.
 */
export function describeEmptyResult(filters: TaskFilters): string {
  const active: string[] = [];
  if (filters.search !== undefined) active.push(`search="${filters.search}"`);
  if (filters.status !== undefined) active.push(`status=${filters.status}`);
  if (filters.type !== undefined) active.push(`type=${filters.type}`);
  if (filters.priority !== undefined) active.push(`priority=${filters.priority}`);
  if (filters.assignee !== undefined) active.push(`assignee=${filters.assignee}`);
  if (filters.label !== undefined) active.push(`label=${filters.label}`);
  if (filters.milestone !== undefined) active.push('the milestone');
  if (filters.overdue === true) active.push('overdue');
  if (filters.dueBefore !== undefined) active.push(`due before ${filters.dueBefore}`);

  if (active.length === 0) {
    return 'No tasks yet.\nCreate the first one:\n  kadence task add "title"';
  }
  return `No tasks match ${active.join(' and ')}.\nTry fewer filters:\n  kadence task list`;
}

/**
 * Whether a claim held by `claimedBy` is the viewer's own.
 *
 * A claimant is a git email, or an email with `#name` for one of that
 * person's agents (KAD-40). A person owns what their agents hold — it is their
 * work, done by their tools. The reverse is not true: an agent owns only its
 * own claims, or two agents of one person would each read the other's task as
 * theirs and take it, which is the collision this naming exists to prevent.
 */
export function holdsClaim(claimedBy: string | null, viewer: string | null): boolean {
  if (claimedBy === null || viewer === null) return false;
  if (claimedBy === viewer) return true;
  return !viewer.includes('#') && claimedBy.startsWith(`${viewer}#`);
}

/** The person behind a claimant: `alice@x.io#wt-2` is alice. */
export function personOf(claimant: string): string {
  const hash = claimant.indexOf('#');
  return hash === -1 ? claimant : claimant.slice(0, hash);
}

export interface ReadyOptions {
  /** Whose claim counts as "mine". Absent means every claim is somebody else's. */
  viewer?: string | null;
  /** An address, `me` for the viewer, or `none` for unassigned work. */
  assignee?: string;
  /** The board's column order. Defaults to the standard board. */
  statuses?: readonly string[];
  /** The column at which work counts as started. Defaults to the standard board. */
  started?: string;
}

/**
 * The statuses work can still be started from, for this team's board.
 *
 * `null` when the started column is not on the board at all — the same answer
 * `beforeStarted` gives, and for the same reason: with no board order to
 * reason from, claiming to know what has begun would be a guess.
 */
function startableStatuses(options: ReadyOptions): ReadonlySet<string> | null {
  return beforeStarted(options.statuses ?? DEFAULT_STATUSES, options.started ?? DEFAULT_STARTED);
}

/** A task nobody is waiting on any more: finished, or never going to happen. */
export function isFinished(task: Task): boolean {
  return task.status === TERMINAL_STATUS || task.status === CANCELLED_STATUS;
}

/** Build from the full board so blockers outside a filter or page still count. */
export function makeBlockerCounter(tasks: readonly Task[]): (task: Task) => number {
  const openIds = new Set<string>();
  for (const task of tasks) {
    if (!isFinished(task)) openIds.add(task.id);
  }

  return (task) => {
    if (isFinished(task)) return 0;
    let count = 0;
    for (const id of task.blockedBy) {
      if (openIds.has(id)) count++;
    }
    return count;
  };
}

/**
 * The work that can start right now.
 *
 * Four exclusions, each with a reason a person would give out loud: the task
 * is finished, it has already started, something it waits on is not done, or
 * somebody else is on it. A contested task stays in — two people claimed it,
 * and that needs a human to look, not a filter to hide.
 *
 * The second one was missing until 2026-09-13, and it cost more than it looks:
 * a task sitting in `in_review` was offered first and the command printed
 * `kadence task claim KAD-1` under it, so an agent following `prime → ready →
 * claim` took work somebody was reviewing. Started is the board's own boundary,
 * the one every flow measure already uses, so a team that renames its columns
 * keeps a `ready` that means what its board means.
 */
export function readyTasks(tasks: readonly Task[], options: ReadyOptions = {}): Task[] {
  const viewer = options.viewer ?? null;
  const finished = new Set(tasks.filter(isFinished).map((t) => t.id));
  // `me` with nobody viewing cannot mean anyone, and matching the literal
  // string would quietly return an empty list for a reason nobody could see.
  const wanted =
    options.assignee === 'me' ? (viewer === null ? null : personOf(viewer)) : (options.assignee ?? null);

  const startable = startableStatuses(options);

  const open = tasks.filter((task) => {
    if (isFinished(task)) return false;
    // Ready means ready to *start*. Anything in the started column or past it
    // has begun — including the blocked column, which is exactly where work
    // that cannot continue is parked.
    //
    // A contested task is the exception. It needs a person, and both claimants
    // should see it — and since a claim starts the work (0.9.2), each branch's
    // claim moved it to the started column before the merge made it a contest.
    if (startable !== null && !startable.has(task.status) && task.contestedBy.length === 0) return false;
    // `blockedBy` only ever names live tasks — the fold prunes ids whose task
    // was deleted — so an id that is not finished is genuinely still blocking.
    if (task.blockedBy.some((id) => !finished.has(id))) return false;
    if (task.claimedBy !== null && !holdsClaim(task.claimedBy, viewer) && task.contestedBy.length === 0) {
      return false;
    }
    if (wanted !== null) {
      if (wanted === 'none') return task.assignee === null;
      if (task.assignee !== wanted) return false;
    }
    return true;
  });

  // The backlog's order first, where someone gave one: ordering the Product
  // Backlog is how a Product Owner says what comes next, and `claim` takes the
  // top of this list. Then priority, then age — age breaks the tie because the
  // oldest untouched task is the one most likely to be forgotten. A board
  // nobody ranked sorts exactly as it did before ranks existed.
  return open.sort(
    (a, b) =>
      compareRank(a, b) ||
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      (a.id < b.id ? -1 : 1),
  );
}

/**
 * Why a board with tasks on it still offers nothing to start.
 *
 * An empty list is the same output whether the work is done, blocked or
 * somebody else's, and those are three different next steps.
 */
export function describeNothingReady(
  tasks: readonly Task[],
  viewer: string | null,
  assignee?: string,
  options: ReadyOptions = {},
): string {
  if (tasks.length === 0) {
    return 'No tasks yet.\nCreate the first one:\n  kadence task add "title"';
  }
  const open = tasks.filter((t) => !isFinished(t));
  if (open.length === 0) return 'Nothing ready: every task is done or cancelled.';

  const finished = new Set(tasks.filter(isFinished).map((t) => t.id));
  const startable = startableStatuses(options);
  const inFlight =
    startable === null ? 0 : open.filter((t) => !startable.has(t.status)).length;
  const blocked = open.filter((t) => t.blockedBy.some((id) => !finished.has(id))).length;
  const claimed = open.filter(
    (t) => t.claimedBy !== null && !holdsClaim(t.claimedBy, viewer) && t.contestedBy.length === 0,
  ).length;

  const reasons: string[] = [];
  // In flight first: it is the most common reason a busy board offers nothing,
  // and the one a person is least likely to guess from an empty list.
  if (inFlight > 0) reasons.push(`${inFlight} already started`);
  if (blocked > 0) reasons.push(`${blocked} blocked`);
  if (claimed > 0) reasons.push(`${claimed} claimed by someone else`);
  // Naming the filter matters most when it is the filter that emptied the
  // list: without it a busy board reports "nothing ready" and no reason.
  if (assignee !== undefined) reasons.push(`filtered to assignee=${assignee}`);
  const tail = reasons.length > 0 ? ` (${reasons.join(', ')})` : '';
  return `Nothing ready${tail}.\nSee the whole board:\n  kadence task list`;
}

/** Valid values, exported so the CLI can list them in error messages. */
export const SORT_KEYS: readonly SortKey[] = ['created', 'priority', 'due', 'estimate', 'rank'];

export function isSortKey(value: string): value is SortKey {
  return (SORT_KEYS as readonly string[]).includes(value);
}

export type { TaskStatus, TaskType };
