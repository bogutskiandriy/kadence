import { relative, sep } from 'node:path';
import { resolveContext, isContext, type CommandResult } from './task.js';
import { rebuild, type CacheStanding } from '../../core/snapshot.js';
import { SYSTEMIC_CORRUPTION_RATIO } from '../../core/store.js';
import { CACHE_GIT_PATH, inspectCacheGit, type CacheGitStatus } from '../cache-git.js';

function cacheGitHint(status: CacheGitStatus, path: string): string | null {
  return {
    ignored: null,
    tracked:
      `Review staged changes and ensure .gitignore covers ${CACHE_GIT_PATH}. ` +
      `To keep the local cache and stop tracking it, run this from the repository root:\n  git rm --cached -- ${path}`,
    exposed:
      `Add /${CACHE_GIT_PATH} to the end of the root .gitignore. Check for overriding rules from the repository root:\n` +
      `  git check-ignore -v -- ${CACHE_GIT_PATH}`,
    unknown:
      'Could not verify the cache. Check the index and ignore rules from the repository root:\n' +
      `  git ls-files --cached -- ':(icase)${CACHE_GIT_PATH}'\n  git check-ignore --no-index -v -- ${CACHE_GIT_PATH}`,
  }[status];
}

/**
 * `kadence doctor` — rebuild, verify, report (G5, DOC-32).
 *
 * Read-only on the journal. The one file it writes is `.kadence/state.json`,
 * which I6 says changes nothing, so a doctor that rewrites it can be run on
 * anyone's repository without asking.
 *
 * Two kinds of finding, kept apart on purpose. A file that cannot be read is
 * damage: the state is missing whatever it held, and the exit code says so.
 * A cycle, a contested claim, a task in a column that was removed are not:
 * they are the journal doing its job — conflicts are surfaced, never resolved
 * by rejection — and a doctor that failed on them would fail on every team
 * that merges.
 */
export function runDoctor(cwd: string, env: NodeJS.ProcessEnv): CommandResult {
  const ctx = resolveContext(cwd, env);
  if (!isContext(ctx)) return ctx;

  const { before, agreed, written, read, state } = rebuild(ctx.root);
  const { status: git, path } = inspectCacheGit(ctx.root);
  const gitHint = cacheGitHint(git, path);

  // Forward slashes on every platform: a path an agent compares or quotes
  // should not depend on which machine wrote the report.
  const damaged = read.corrupted.map((file) => relative(ctx.root, file).split(sep).join('/')).sort();
  const labelOf = new Map(state.tasks.map((t) => [t.id, t.label]));

  const surfaced = {
    contested: state.tasks.filter((t) => t.contestedBy.length > 0).map((t) => t.label),
    cycles: state.cycles.map((c) => c.path.map((id) => labelOf.get(id) ?? id)),
    unconfiguredStatuses: state.orphanStatuses,
    documentConflicts: state.documents.filter((d) => d.conflicts.length > 0).map((d) => d.label),
    waitingForMerge: state.pending.length,
    rejectedByRules: state.rejected.length,
  };

  const report = {
    events: {
      total: read.events.length,
      damaged,
      newerVersion: read.unknownTypes,
      systemic: read.systemicCorruption,
      systemicThreshold: SYSTEMIC_CORRUPTION_RATIO,
    },
    cache: { before, agreed, written, git, gitHint },
    surfaced,
  };

  const assessed = read.events.length + damaged.length;
  const fraction = assessed === 0 ? 'no entries to assess' : `${damaged.length}/${assessed} unreadable`;
  const lines = [
    `Events: ${read.events.length} read` +
      (damaged.length > 0 ? `, ${damaged.length} damaged` : '') +
      (read.unknownTypes > 0 ? `, ${read.unknownTypes} from a newer kadence (update to read them)` : ''),
    `Damage: ${fraction}, systemic: ${read.systemicCorruption ? 'yes' : 'no'} ` +
      `(threshold > ${SYSTEMIC_CORRUPTION_RATIO * 100}% of readable and damaged entries).`,
    ...damaged.map((f) => `  damaged: ${f}`),
    `Cache: ${describeCache(before, agreed, written)}`,
    `Git status of ${CACHE_GIT_PATH}: ${git}.`,
    ...(gitHint === null ? [] : [`  ${gitHint}`]),
    ...describeSurfaced(surfaced),
  ];

  if (damaged.length > 0) {
    const message =
      `${damaged.length} event ${damaged.length === 1 ? 'entry' : 'entries'} could not be read. ` +
      'The state is incomplete.';
    const hint =
      'Back up local changes. From the repository root, inspect git status -- .kadence/events/ ' +
      'and git log -- .kadence/events/ before recovering only the listed paths from a known good revision or backup.';
    const error = { code: 'journal_damaged', message, hint } as const;
    return {
      ok: false,
      exitCode: 1,
      message: [...lines, '', message, hint].join('\n'),
      error,
      data: {
        schema: 'kadence/v1',
        ok: false,
        error,
        ...report,
      },
    };
  }

  return {
    ok: true,
    exitCode: 0,
    message: [...lines, '', 'The journal reads cleanly.'].join('\n'),
    data: { schema: 'kadence/v1', ok: true, ...report },
  };
}

function describeCache(before: CacheStanding, agreed: boolean | null, written: boolean): string {
  const found = {
    fresh:
      agreed === false
        ? 'looked current but disagreed with the journal'
        : 'current, and it agreed with the journal',
    stale: 'behind the journal',
    missing: 'absent',
    outdated: 'written by another version of kadence',
  }[before];
  const after = written ? 'rebuilt from the events' : 'not written';
  return `${found}; ${after}.`;
}

function describeSurfaced(s: {
  contested: string[];
  cycles: string[][];
  unconfiguredStatuses: string[];
  documentConflicts: string[];
  waitingForMerge: number;
  rejectedByRules: number;
}): string[] {
  const found = [
    s.contested.length > 0 ? `  contested claims: ${s.contested.join(', ')}` : null,
    ...s.cycles.map((c) => `  cycle: ${c.join(' → ')}`),
    s.unconfiguredStatuses.length > 0 ? `  columns not in the board: ${s.unconfiguredStatuses.join(', ')}` : null,
    s.documentConflicts.length > 0 ? `  documents edited on two branches: ${s.documentConflicts.join(', ')}` : null,
    s.waitingForMerge > 0 ? `  events for something not merged yet: ${s.waitingForMerge}` : null,
    s.rejectedByRules > 0 ? `  events the rules set aside: ${s.rejectedByRules}` : null,
  ].filter((l): l is string => l !== null);
  return found.length === 0
    ? ['Surfaced: nothing — no conflicts to look at.']
    : ['Surfaced, kept as written, not errors:', ...found];
}
