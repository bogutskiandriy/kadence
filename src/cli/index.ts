import cac from 'cac';
import { terminalText, terminalMessage } from './terminal-text.js';
import { runInit, shouldGuide, greetsPerson, HOOK_AGENTS, type HookAgent } from './commands/init.js';
import { codaGreeting } from './coda.js';
import { colorsEnabled } from './output.js';
import { runReady } from './commands/ready.js';
import { runSearch, SEARCH_KINDS } from './commands/search.js';
import { runPromptHook, runSessionHook, runHookLog, logPrime } from './commands/hook.js';
import { runPrime } from './commands/prime.js';
import { runStats } from './commands/stats.js';
import { runCompact } from './commands/compact.js';
import { runDoctor } from './commands/doctor.js';
import { runReport, REPORTS } from './commands/report.js';
import { runCompletion, SHELLS } from './commands/completion.js';
import { runNoteAdd, runNoteList, runNoteShow } from './commands/note.js';
import { runDocAdd, runDocEdit, runDocEditInEditor, runDocShow, runDocList, runDocLink } from './commands/doc.js';
import { readFileSync } from 'node:fs';
import {
  runMilestoneCreate,
  runMilestoneAdd,
  runMilestoneClose,
  runMilestoneList,
} from './commands/milestone.js';
import {
  runTaskAdd,
  runTaskList,
  runTaskMove,
  runTaskAssign,
  runTaskShow,
  runTaskEdit,
  runTaskCancel,
  runTaskDelete,
  runTaskComment,
  runTaskParent,
  runTaskBlock,
  runTaskLog,
  runTaskDoc,
  TASK_STATUSES,
  failure,
  type CommandResult,
  runTaskClaim,
  runTaskCriterionAdd,
  runTaskCriterionCheck,
  runTaskCriterionWaive,
  runTaskCriterionList,
  runTaskRelease,
} from './commands/task.js';
import { buildContract } from '../agent/contract.js';
import { runDecisionAdd, runDecisionList, runDecisionShow } from './commands/decision.js';
import { writeSync } from 'node:fs';
import { editText, canUseEditor } from './editor.js';
import { runBoard, runBoardConfig, runBoardExport } from './commands/board.js';
import {
  runSprintCreate,
  runSprintAdd,
  runSprintClose,
  runSprintStatus,
  runSprintStart,
  runSprintList,
  runSprintEdit,
  runSprintBurndown,
} from './commands/sprint.js';
import { runSprintRetro } from './commands/sprint.js';
import { runGoalSet, runGoalShow, runGoalClose } from './commands/goal.js';
import { runTaskRank } from './commands/task.js';
import {
  runTemplateSave,
  runTemplateList,
  runTemplateDelete,
  findTemplate,
} from './commands/template.js';
import { TASK_TYPES, PRIORITIES } from '../core/projection.js';
import { SORT_KEYS } from '../core/query.js';

/**
 * cac hands a single flag back as a string and a repeat as an array, so every
 * option read straight into a string operation is one repeated flag away from a
 * TypeError. These two say what a repeat means, once, instead of each call site
 * guessing: `last` for a flag whose second use is a correction, `joined` for one
 * whose second use is a second value.
 */
function last(value: string | string[]): string {
  return Array.isArray(value) ? (value.at(-1) ?? '') : value;
}

function joined(value: string | string[]): string {
  return Array.isArray(value) ? value.join('; ') : value;
}

/**
 * Writes to a file descriptor and does not return until the bytes are gone.
 *
 * `process.stdout.write` is asynchronous when stdout is a pipe — which is how
 * every agent reads us — and `process.exit()` does not wait for it. Anything
 * past the pipe buffer was silently truncated mid-JSON; a file, being a
 * synchronous write, looked fine. Found by Probe C, not by the suite.
 */
function writeAll(fd: number, text: string): void {
  const buffer = Buffer.from(text, 'utf8');
  let offset = 0;
  while (offset < buffer.length) {
    try {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    } catch (err) {
      // A non-blocking pipe refuses the write while its buffer is full; the
      // reader drains it a moment later. Everything else is a real failure.
      if ((err as NodeJS.ErrnoException).code !== 'EAGAIN') throw err;
    }
  }
}

/**
 * Entry point.
 *
 * Commands are declared as `task <action>` rather than `task add`: cac does not
 * match multi-word names — it lists them in the help output, but no action ever
 * fires. Verified empirically; ADR-004 anticipated a risk with cac, just a
 * different one (the project going stale), so this is an amendment to it.
 */
/** Injected at build time from package.json — see scripts/build.mjs. */
declare const __VERSION__: string;

const cli = cac('kadence');

/**
 * In --json mode stdout carries ONLY JSON: an agent handed a mixed stream
 * cannot parse it. Everything human goes to stderr.
 */
function emit(result: CommandResult, json: boolean): never {
  for (const w of result.warnings ?? []) writeAll(2, `${terminalText(w)}\n`);

  if (json) {
    // A structured error when the command supplied one, the sentence otherwise:
    // an agent branches on `error.code`, and nothing existing loses `message`.
    const payload = result.data ?? {
      schema: 'kadence/v1',
      ok: result.ok,
      ...(result.ok ? {} : { error: result.error ?? { message: result.message } }),
    };
    writeAll(1, `${JSON.stringify(payload)}\n`);
  } else {
    const tty = result.ok ? process.stdout.isTTY : process.stderr.isTTY;
    writeAll(result.ok ? 1 : 2, `${terminalMessage(result.message, colorsEnabled(process.env, tty === true))}\n`);
  }
  process.exit(result.exitCode);
}

/**
 * Text taken from a flag, or from $EDITOR when the flag is absent.
 *
 * A multi-line description does not fit on a command line, so the editor is
 * the primary path and the flag is the shortcut for one-liners and scripts.
 */
function textFromFlagOrEditor(
  flag: string | undefined,
  current: string,
  hint: string,
  json: boolean,
): string | undefined {
  if (flag !== undefined) return flag;
  if (!canUseEditor(process.env, process.stdout.isTTY === true)) {
    emit(
      usage(
        'No terminal available for an editor.\n' +
          'Pass the text directly:\n  --description "..."',
      ),
      json,
    );
  }
  const r = editText(process.env, current, hint);
  if (r.error !== null) emit({ ok: false, exitCode: 1, message: r.error }, json);
  if (r.text === null) emit({ ok: true, exitCode: 0, message: 'Aborted — nothing changed.' }, json);
  return r.text;
}

/**
 * The value of a flag as it was typed, before cac converted it.
 *
 * cac hands `--milestone 1.0` back as the number 1, which is a different
 * milestone name than the one the person wrote — and by then the digits are
 * gone. A name is a string, so it is read from argv rather than recovered.
 */
/**
 * The last value given for a flag, as typed. For text, where a repeat is a
 * correction and cac's number conversion would change what gets stored.
 */
function rawFlagLast(name: string, argv: readonly string[] = process.argv): string | undefined {
  let found: string | undefined;
  const flag = `--${name}`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === flag) found = argv[i + 1];
    else if (arg.startsWith(`${flag}=`)) found = arg.slice(flag.length + 1);
  }
  return found;
}

/** Every value given for a repeatable flag, as typed, in order. */
function rawFlagAll(name: string, argv: readonly string[] = process.argv): string[] {
  const flag = `--${name}`;
  const found: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === flag && argv[i + 1] !== undefined) found.push(argv[i + 1]!);
    else if (arg.startsWith(`${flag}=`)) found.push(arg.slice(flag.length + 1));
  }
  return found;
}

function parseEstimate(value: unknown): number {
  const text = String(value);
  return text.trim() === '' ? NaN : Number(text);
}

function rawFlag(name: string, argv: readonly string[] = process.argv): string | undefined {
  const flag = `--${name}`;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === flag) return argv[i + 1];
    if (arg.startsWith(`${flag}=`)) return arg.slice(flag.length + 1);
  }
  return undefined;
}

/**
 * The actions each command takes, named once so a mistyped one can be answered
 * with the list instead of a sentence.
 */
const TASK_ACTIONS = [
  'add', 'list', 'show', 'edit', 'move', 'assign', 'comment', 'log',
  'parent', 'block', 'unblock', 'claim', 'release', 'ac', 'doc', 'cancel', 'delete', 'rank',
] as const;
const SPRINT_ACTIONS = [
  'create', 'add', 'edit', 'start', 'close', 'status', 'list', 'burndown', 'retro',
] as const;
const GOAL_ACTIONS = ['set', 'show', 'done', 'abandon'] as const;
const TEMPLATE_ACTIONS = ['save', 'list', 'delete'] as const;
const MILESTONE_ACTIONS = ['create', 'add', 'list', 'close'] as const;
const DECISION_ACTIONS = ['add', 'list', 'show'] as const;
const DOC_ACTIONS = ['add', 'edit', 'show', 'list', 'link'] as const;

/**
 * Usage errors all look the same, so they are built in one place — including
 * the code. An agent that mistypes an action gets `invalid_argument` and, where
 * the set is knowable, the actions that do exist (ADR-009).
 */
/**
 * `--limit` and `--offset` as numbers, or the error that says which was wrong.
 *
 * `--limit 0` is all of them, so zero is valid here where it is not a count.
 * Both are validated before any work: a typo should cost nothing.
 */
function paging(
  raw: { limit?: string; offset?: string },
): { limit?: number; offset?: number; error: CommandResult | null } {
  const out: { limit?: number; offset?: number } = {};
  for (const key of ['limit', 'offset'] as const) {
    const given = raw[key];
    if (given === undefined) continue;
    const n = Number(given);
    if (!Number.isInteger(n) || n < 0) {
      return {
        error: usage(`--${key} must be a whole number of 0 or more, got "${given}".`, {
          received: given,
        }),
      };
    }
    out[key] = n;
  }
  return { ...out, error: null };
}

function usage(message: string, detail: { received?: string; allowed?: readonly string[] } = {}): CommandResult {
  return failure(2, 'invalid_argument', message, detail);
}

/**
 * The human answer to `kadence schema`.
 *
 * A person asking this wants to know what an agent will be told, not to read the
 * JSON — so it summarises rather than pretty-prints.
 */
function renderContractSummary(contract: Record<string, unknown>): string {
  const commands = contract['commands'] as { name: string }[];
  const errors = contract['errors'] as { code: string }[];
  return (
    `kadence/v1 — ${commands.length} commands, ${errors.length} error codes.\n` +
    `${contract['stability'] as string}\n\n` +
    'The machine-readable form is what agents read:\n  kadence schema --json'
  );
}

cli
  .command('milestone [action] [arg]', 'Milestones: create | add | list | close — grouping by outcome')
  .option('--due <date>', 'Target date, YYYY-MM-DD')
  .option('--milestone <ref>', 'Which milestone, by MS-N or name')
  .option('--all', 'Include closed milestones, hidden by default')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence milestone create "1.0" --due 2026-12-01')
  .example('  kadence milestone add KAD-1 --milestone 1.0')
  .example('  kadence milestone list --json')
  .example('  kadence milestone close 1.0')
  .action(
    (
      action: string | undefined,
      arg: string | undefined,
      // cac hands back a number when the value looks like one, so these are
      // widened here rather than lied about in the type.
      options: { due?: string | number; milestone?: string | number; all?: boolean; json?: boolean },
    ) => {
      const json = options.json === true;
      const cwd = process.cwd();

      switch (action) {
        case 'create':
          if (arg === undefined) {
            emit(usage('A milestone needs a name:\n  kadence milestone create "1.0"'), json);
          }
          emit(
            runMilestoneCreate(
              cwd,
              process.env,
              arg,
              options.due === undefined ? {} : { due: rawFlag('due') ?? String(options.due) },
            ),
            json,
          );
          break;
        case 'add':
          if (arg === undefined || options.milestone === undefined) {
            emit(
              usage('A task and a milestone are required:\n  kadence milestone add KAD-1 --milestone 1.0'),
              json,
            );
          }
          emit(
            runMilestoneAdd(cwd, process.env, arg, rawFlag('milestone') ?? String(options.milestone)),
            json,
          );
          break;
        case 'close':
          if (arg === undefined) {
            emit(usage('Which milestone?\n  kadence milestone close 1.0'), json);
          }
          emit(runMilestoneClose(cwd, process.env, arg), json);
          break;
        case 'list':
        case undefined:
          emit(runMilestoneList(cwd, process.env, { ...(options.all === true ? { all: true } : {}), json }), json);
          break;
        default:
          emit(
            usage(`Unknown milestone action "${action}".`, {
              received: action,
              allowed: MILESTONE_ACTIONS,
            }),
            json,
          );
      }
    },
  );

cli
  .command('note [text] [id]', 'Record something learned; `note list` and `note show <ULID>` read them back')
  .option('--task <ref>', 'The task it came out of')
  .option('--limit <n>', 'At most this many, newest first; 0 for all of them')
  .option('--offset <n>', 'list: start the page here')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence note "Tests need a git identity"')
  .example('  kadence note "The redirect drops the cookie" --task KAD-1')
  .example('  kadence note list --limit 5')
  .example('  kadence note show 01K5...')
  .action(
    (
      text: string | undefined,
      id: string | undefined,
      options: { task?: string; limit?: string; offset?: string; json?: boolean },
    ) => {
    const json = options.json === true;
    const cwd = process.cwd();
    const paged = paging(options);
    if (paged.error !== null) emit(paged.error, json);

    // `note list` reads, anything else is the note's text. One word cannot be
    // both, and `list` is the one people type by reflex.
    if (text === 'list') {
      emit(
        runNoteList(cwd, process.env, {
          ...(options.task === undefined ? {} : { task: options.task }),
          ...(paged.limit !== undefined ? { limit: paged.limit } : {}),
          ...(paged.offset !== undefined ? { offset: paged.offset } : {}),
          json,
        }),
        json,
      );
      return;
    }
    // `show` is the other reserved word: a note's ULID is the only handle it
    // has, and search and the prompt hook hand those out (KAD-65).
    if (text === 'show') {
      if (id === undefined) emit(usage('Which note? It is opened by its ULID:\n  kadence note list'), json);
      emit(runNoteShow(cwd, process.env, id), json);
      return;
    }
    if (text === undefined) {
      emit(
        usage(
          'A note needs text:\n  kadence note "Tests need a git identity"\n  kadence note list',
        ),
        json,
      );
    }
    emit(
      runNoteAdd(cwd, process.env, text, options.task === undefined ? {} : { task: options.task }),
      json,
    );
  });

cli
  .command('decision [action] [arg]', 'Decisions: add | list | show — the why behind the work')
  .option('--why <text>', 'Why this was chosen. Required — without it this is a changelog line')
  .option('--rejected <text>', 'The alternative that was turned down')
  .option('--task <ref>', 'The task this decision came out of')
  .option('--supersedes <ref>', 'The decision this one replaces')
  .option('--doc <path>', 'A document that carries the detail; repeat for several')
  .option('--limit <n>', 'list: at most this many decisions; 0 for all of them')
  .option('--offset <n>', 'list: start the page here')
  .option('--all', 'Include superseded decisions, hidden by default')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence decision add "Use ULIDs" --why "Clocks disagree between machines"')
  .example('  kadence decision add "Use Avro" --why "..." --supersedes DEC-1')
  .example('  kadence decision list --json')
  .action(
    (
      action: string | undefined,
      arg: string | undefined,
      options: {
        why?: string | string[];
        rejected?: string | string[];
        task?: string | string[];
        supersedes?: string | string[];
        doc?: string | string[];
        all?: boolean;
        limit?: string;
        offset?: string;
        json?: boolean;
      },
    ) => {
      const json = options.json === true;
      const cwd = process.cwd();
      const decisionPage = paging(options);
      if (decisionPage.error !== null) emit(decisionPage.error, json);
      // cac hands a single flag back as a string and repeats as an array.
      const docs =
        options.doc === undefined
          ? undefined
          : Array.isArray(options.doc)
            ? options.doc
            : [options.doc];

      switch (action) {
        case 'add':
          if (arg === undefined) {
            emit(usage('A title is required:\n  kadence decision add "Use ULIDs" --why "..."'), json);
          }
          emit(
            runDecisionAdd(cwd, process.env, arg as string, {
              // Repeats mean different things per flag, and both readings are
              // the honest one. A second `--why`, `--task` or `--supersedes` is
              // a correction, so the last wins. A second `--rejected` is a
              // second alternative that was turned down — a decision record
              // exists to list those — so they are kept, joined rather than
              // stored as an array because `rejected` is a string in
              // `kadence/v1` and the contract only ever gains fields.
              //
              // Before this, all four went into `.trim()` as arrays and threw
              // `o.rejected.trim is not a function`. Found by recording a real
              // decision about this repository with two rejected options.
              ...(options.why !== undefined ? { why: last(options.why) } : {}),
              ...(options.rejected !== undefined ? { rejected: joined(options.rejected) } : {}),
              ...(options.task !== undefined ? { task: last(options.task) } : {}),
              ...(options.supersedes !== undefined
                ? { supersedes: last(options.supersedes) }
                : {}),
              ...(docs !== undefined ? { docs } : {}),
            }),
            json,
          );
          break;
        case undefined:
        case 'list':
          emit(
            runDecisionList(cwd, process.env, {
              ...(decisionPage.limit !== undefined ? { limit: decisionPage.limit } : {}),
              ...(decisionPage.offset !== undefined ? { offset: decisionPage.offset } : {}),
              ...(options.all === true ? { all: true } : {}),
              ...(options.task !== undefined ? { task: last(options.task) } : {}),
            }),
            json,
          );
          break;
        case 'show':
          if (arg === undefined) {
            emit(usage('Which decision?\n  kadence decision show DEC-1'), json);
          }
          emit(runDecisionShow(cwd, process.env, arg as string), json);
          break;
        default:
          emit(
            usage(`Unknown action "${action}".\nAvailable: add, list, show`, {
              ...(action === undefined ? {} : { received: action }),
              allowed: DECISION_ACTIONS,
            }),
            json,
          );
      }
    },
  );

cli
  .command('doc [action] [arg] [arg2]', 'Documentation: add | edit | show | list | link — kept in the journal, not in files')
  .option('--body <text>', 'The text')
  .option('--stdin', 'Read the text from standard input — for text too long for an argument')
  .option('--file <path>', 'Read the text from a file; the file is not kept or linked')
  .option('--title <text>', 'A new title, for edit')
  .option('--task <ref>', 'The task this explains (add), or narrow the list to one task')
  .option('--limit <n>', 'list: at most this many documents; 0 for all of them')
  .option('--offset <n>', 'list: start the page here')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence doc add "Auth" --body "How login works." --task KAD-1')
  .example('  kadence doc edit DOC-1 --file draft.txt')
  .example('  kadence doc edit DOC-1                 opens $EDITOR at a terminal')
  .example('  kadence doc show DOC-1 --json')
  .example('  kadence doc link DOC-1 KAD-2')
  .action(
    (
      action: string | undefined,
      arg: string | undefined,
      arg2: string | undefined,
      options: {
        body?: string | string[];
        stdin?: boolean;
        file?: string | string[];
        title?: string | string[];
        task?: string | string[];
        limit?: string;
        offset?: string;
        json?: boolean;
      },
    ) => {
      const json = options.json === true;
      const cwd = process.cwd();
      const docPage = paging(options);
      if (docPage.error !== null) emit(docPage.error, json);
      // Text is read from argv as typed: cac turns `--body 007` into 7 and
      // `--task 1` into a number that crashed `.trim()` (found in review). A
      // repeated flag is a correction, so the last one wins, as on decision add.
      // `--stdin` is its own flag rather than `--body -`: cac reads a lone `-`
      // as a missing value, which a test through a real process found.
      const text = (name: string, value: unknown): string | undefined =>
        value === undefined ? undefined : (rawFlagLast(name) ?? String(last(value as string | string[])));
      const body = text('body', options.body);
      const file = text('file', options.file);
      const task = text('task', options.task);
      const title = text('title', options.title);
      const input = {
        ...(body !== undefined ? { body } : {}),
        ...(file !== undefined ? { file } : {}),
        ...(options.stdin === true ? { stdin: readFileSync(0, 'utf8') } : {}),
      };

      switch (action) {
        case 'add':
          if (arg === undefined) {
            emit(usage('A document needs a title:\n  kadence doc add "Auth" --body "How login works."'), json);
          }
          emit(
            runDocAdd(cwd, process.env, String(arg), {
              ...input,
              ...(task !== undefined ? { task } : {}),
            }),
            json,
          );
          break;
        case 'edit':
          if (arg === undefined) {
            emit(usage('Which document?\n  kadence doc edit DOC-1 --body "…"'), json);
          }
          // No text and no title: a person at a terminal gets $EDITOR; anyone
          // else is told how to pass the text, rather than left with a hang.
          if (body === undefined && file === undefined && options.stdin !== true && title === undefined) {
            if (!canUseEditor(process.env, process.stdout.isTTY === true)) {
              emit(
                usage(
                  `No terminal for an editor. Pass the text instead:\n  kadence doc edit ${String(arg)} --file draft.md\n  kadence doc edit ${String(arg)} --body "…"`,
                ),
                json,
              );
            }
            emit(
              runDocEditInEditor(cwd, process.env, String(arg), (current, hint) =>
                editText(process.env, current, hint, { markdown: true }),
              ),
              json,
            );
          }
          emit(
            runDocEdit(cwd, process.env, String(arg), {
              ...input,
              ...(title !== undefined ? { title } : {}),
            }),
            json,
          );
          break;
        case 'show':
          if (arg === undefined) {
            emit(usage('Which document?\n  kadence doc show DOC-1'), json);
          }
          emit(runDocShow(cwd, process.env, String(arg)), json);
          break;
        case undefined:
        case 'list':
          emit(
            runDocList(cwd, process.env, {
              ...(task !== undefined ? { task } : {}),
              ...(docPage.limit !== undefined ? { limit: docPage.limit } : {}),
              ...(docPage.offset !== undefined ? { offset: docPage.offset } : {}),
            }),
            json,
          );
          break;
        case 'link':
          if (arg === undefined || arg2 === undefined) {
            emit(usage('A link needs a document and a task:\n  kadence doc link DOC-1 KAD-2'), json);
          }
          emit(runDocLink(cwd, process.env, String(arg), String(arg2)), json);
          break;
        default:
          emit(
            usage(`Unknown action "${action}".\nAvailable: ${DOC_ACTIONS.join(', ')}`, {
              received: action,
              allowed: DOC_ACTIONS,
            }),
            json,
          );
      }
    },
  );

cli
  .command('schema', 'The machine-readable --json contract, for agents')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence schema --json')
  .action((options: { json?: boolean }) => {
    const json = options.json === true;
    // No resolveContext: the contract describes the tool, not a project, and an
    // agent asks what kadence can do before it has a repository to ask about.
    const contract = buildContract(__VERSION__);
    emit(
      {
        ok: true,
        exitCode: 0,
        message: renderContractSummary(contract),
        data: { schema: 'kadence/v1', ok: true, contract },
      },
      json,
    );
  });

cli
  .command('prime', 'Everything a session needs before it starts. Short by design')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence prime')
  .example('  kadence prime --json')
  .action((options: { json?: boolean }) => {
    const r = runPrime(process.cwd(), process.env, { json: options.json === true });
    // What a session started with, for `kadence hook log` (KAD-76).
    if (r.ok) logPrime(process.cwd(), process.env, options.json === true ? JSON.stringify(r.data ?? {}) : r.message);
    emit(r, options.json === true);
  });

cli
  .command('ready', 'What can be started right now: open, unblocked, unclaimed')
  .option('-a, --assignee <who>', 'Only this person; "me" for yourself')
  .option('--limit <n>', 'At most this many tasks')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence ready')
  .example('  kadence ready --assignee me --json')
  .action((options: { assignee?: string; limit?: string; offset?: string; json?: boolean }) => {
    const paged = paging(options);
    if (paged.error !== null) emit(paged.error, options.json === true);
    emit(
      runReady(process.cwd(), process.env, {
        ...(options.assignee === undefined ? {} : { assignee: options.assignee }),
        ...(paged.limit !== undefined ? { limit: paged.limit } : {}),
        ...(paged.offset !== undefined ? { offset: paged.offset } : {}),
        json: options.json === true,
      }),
      options.json === true,
    );
  });

cli
  .command('search <query>', 'Find it across tasks, decisions, notes and documents')
  .option('--kind <list>', `Narrow to: ${SEARCH_KINDS.join(' | ')}; comma-separated`)
  .option('--limit <n>', 'At most this many passages')
  .option('--all', 'Include superseded decisions, left out by default')
  .option('--also <phrasing>', 'The same question in other words; repeat for 2-3. Fused into one answer')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence search "why are events append-only"')
  .example('  kadence search "where is the website hosted" --also "landing page" --also "GitHub Pages"')
  .example('  kadence search "cookie redirect" --kind task,note')
  .example('  kadence search "ordering between machines" --json')
  .action((query: string | undefined, options: { kind?: string; limit?: string; all?: boolean; also?: unknown; json?: boolean }) => {
    const json = options.json === true;
    const limit = options.limit === undefined ? undefined : Number(options.limit);
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
      emit(usage(`--limit must be a whole number of 1 or more, got "${options.limit}".`), json);
    }
    emit(
      runSearch(process.cwd(), process.env, query, {
        ...(options.kind === undefined ? {} : { kind: options.kind }),
        ...(limit === undefined ? {} : { limit }),
        ...(options.all === true ? { all: true } : {}),
        // From argv as typed: cac turns `--also 007` into 7 and a repeat into an array.
        ...(options.also === undefined ? {} : { also: rawFlagAll('also') }),
        json,
      }),
      json,
    );
  });

cli
  .command('hook <event>', 'For agent hooks: prompt reads a UserPromptSubmit payload; cursor-session and copilot-session print prime as JSON; log shows what they added to the last session')
  .option('--json', 'log: machine-readable output')
  .example('  echo \'{"prompt":"why are events append-only"}\' | kadence hook prompt')
  .example('  kadence hook cursor-session')
  .example('  kadence hook log            what kadence put into your agent\'s context, and its size')
  .action((event: string, options: { json?: boolean }) => {
    if (event === 'log') {
      emit(runHookLog(process.cwd(), process.env, { json: options.json === true }), options.json === true);
    }
    // Always exit 0. Exit 2 from a UserPromptSubmit hook erases the user's
    // prompt, so this command has no failure a person would want to see here.
    const known = ['prompt', 'cursor-session', 'copilot-session', 'log'];
    if (!known.includes(event)) {
      writeAll(2, `Unknown hook "${event}". Known: ${known.join(', ')}\n`);
      process.exit(0);
    }
    let input = '';
    try {
      // A terminal would block on a read nobody answers; a hook always pipes.
      if (process.stdin.isTTY !== true) input = readFileSync(0, 'utf8');
    } catch {
      input = '';
    }
    if (event !== 'prompt') {
      // The payload is read and ignored: a writer blocked on a full pipe would
      // hold the session start for nothing.
      writeAll(1, `${runSessionHook(process.cwd(), process.env, event === 'cursor-session' ? 'cursor' : 'copilot')}\n`);
      process.exit(0);
    }
    const context = runPromptHook(process.cwd(), process.env, input);
    if (context.length > 0) writeAll(1, `${context}\n`);
    process.exit(0);
  });

cli
  .command('stats', 'Task counts, open points by assignee, blockers, contested claims, velocity')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence stats')
  .action((options: { json?: boolean }) => {
    emit(runStats(process.cwd(), process.env, { json: options.json === true }), options.json === true);
  });

cli
  .command('report [name] [ref]', `Reports folded from the journal: ${REPORTS.join(' | ')}`)
  .option('--list', 'Name every report and what each one answers')
  .option('--since <days>', 'flow, cfd, attention, daily, milestone, forecast — 1–730 days (default 30d, attention 7d, daily 1d)')
  .option('--items <N>', 'forecast: when will N more tasks finish? Use a positive whole number.')
  .option('--by <YYYY-MM-DD>', 'forecast: how many tasks will finish by this UTC date?')
  .option('--sprint <name>', 'burndown, burnup, review: a sprint by name, rather than the active one')
  .option('--by-status', 'flow: time in each status and flow efficiency, instead of the usual report')
  .option('--scale <unit>', 'timeline: day | week | month (picked from the span by default)')
  .option('--month <yyyy-mm>', 'calendar: which month (the current one by default)')
  .option('--all', 'timeline: also finished work with no plan and no epic, hidden by default')
  .option('--html', 'Write one self-contained page instead of printing; charts included, no network')
  .option('--file <path>', 'html: where to write it (default kadence-<report>.html)')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence report --list               every report, and what it answers')
  .example('  kadence report flow                 cycle time, throughput, aging work')
  .example('  kadence report flow --since 90d')
  .example('  kadence report forecast --items 12  dates by which 50%, 85% and 95% of simulations finish')
  .example('  kadence report forecast --by 2027-01-31 --since 60d --html')
  .example('    Choose one mode. --by returns ascending task counts at p50, p85 and p95.')
  .example('    The sample ends on the final journal event’s UTC day and includes idle days.')
  .example('    Forecasts need 10 completed tasks and look ahead up to 730 calendar days.')
  .example('  kadence report cfd                  tasks per column, per day')
  .example('  kadence report attention            work in flight that nobody is moving')
  .example('  kadence report burndown             the active sprint against an even burn')
  .example('  kadence report velocity             committed against finished, sprint by sprint')
  .example('  kadence report workload             who is carrying what right now')
  .example('  kadence report daily                Daily Scrum: toward the Sprint Goal since yesterday')
  .example('  kadence report review               Sprint Review: the sprint against its goal')
  .example('  kadence report timeline --html      epics as bars: the plan, what happened')
  .example('  kadence report calendar --month 2026-12 --html')
  .example('  kadence report milestone MS-1       weekly progress by MS-N, name or ULID')
  .example('  kadence report milestone "Launch 1" --since 30d --html')
  .example('    History starts at first assignment. A warning appears at 30% unestimated.')
  .example('    --since samples project throughput only. The range assumes all capacity')
  .example('    goes to open milestone tasks at the fastest and slowest weekly pace.')
  .example('    It needs at least two complete UTC weeks with finishes in every week.')
  .example('  kadence report flow --html          the same numbers as a page, with charts')
  .example('  kadence report cfd --html --file docs/cfd.html')
  .example('  kadence report flow --by-status     where the time went, column by column')
  .action(
    (
      name: string | undefined,
      ref: string | undefined,
      options: {
        since?: string | number;
        items?: string;
        by?: string;
        json?: boolean;
        html?: boolean;
        file?: string;
        list?: boolean;
        sprint?: string;
        byStatus?: boolean;
        scale?: string;
        month?: string | number;
        all?: boolean;
      },
    ) => {
      emit(
        runReport(process.cwd(), process.env, name, {
          ...(ref === undefined ? {} : { ref }),
          ...(options.since === undefined ? {} : { since: String(options.since) }),
          ...(options.items === undefined ? {} : { items: String(options.items) }),
          ...(options.by === undefined ? {} : { by: String(options.by) }),
          ...(options.list === undefined ? {} : { list: options.list }),
          ...(options.sprint === undefined ? {} : { sprint: String(options.sprint) }),
          ...(options.byStatus === undefined ? {} : { byStatus: options.byStatus }),
          ...(options.scale === undefined ? {} : { scale: String(options.scale) }),
          ...(options.all === undefined ? {} : { all: options.all }),
          ...(options.month === undefined ? {} : { month: rawFlag('month') ?? String(options.month) }),
          ...(options.html === true ? { html: true } : {}),
          ...(options.file === undefined ? {} : { file: String(options.file) }),
          json: options.json === true,
        }),
        options.json === true,
      );
    },
  );

cli
  .command('compact', 'Fold old months into one file each; cold start on a long journal drops from ~200 ms to ~20 ms')
  .option('--keep-months <n>', 'Months to keep as separate files, counting this one (default 2)')
  .option('--dry-run', 'Say what would be archived and write nothing')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence compact --dry-run')
  .example('  kadence compact --keep-months 3')
  .action((options: { keepMonths?: string | number; dryRun?: boolean; json?: boolean }) => {
    const rawKeep = rawFlag('keep-months');
    const keep = options.keepMonths === undefined ? undefined : Number(rawKeep ?? options.keepMonths);
    emit(
      runCompact(process.cwd(), process.env, {
        ...(keep === undefined ? {} : { keepMonths: keep, keepMonthsRaw: rawKeep ?? String(options.keepMonths) }),
        ...(options.dryRun === true ? { dryRun: true } : {}),
        json: options.json === true,
      }),
      options.json === true,
    );
  });

cli
  .command('doctor', 'Rebuild the cache from the events, check the journal reads cleanly, report what it found')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence doctor')
  .example('  kadence doctor --json')
  .action((options: { json?: boolean }) => {
    emit(runDoctor(process.cwd(), process.env), options.json === true);
  });

cli
  .command('completion [action]', 'Shell completion; "install" writes it where your shell looks')
  .option('--shell <name>', `Shell: ${SHELLS.join(' | ')}; detected from $SHELL by default`)
  .option('--force', 'Overwrite a completion file kadence did not write')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence completion            print the script')
  .example('  kadence completion install --shell zsh')
  .action((action: string | undefined, options: { shell?: string; force?: boolean; json?: boolean }) => {
    const json = options.json === true;
    if (action !== undefined && action !== 'install') {
      emit(
        usage(`Unknown completion action "${action}".`, { received: action, allowed: ['install'] }),
        json,
      );
    }
    emit(
      runCompletion(process.env, {
        ...(options.shell === undefined ? {} : { shell: options.shell }),
        ...(action === 'install' ? { install: true } : {}),
        ...(options.force === true ? { force: true } : {}),
        // Without a terminal the script is piped somewhere, and a status line
        // in the middle of it would break whatever is reading.
        isTty: process.stdout.isTTY === true,
      }),
      json,
    );
  });

cli
  .command('init', 'Set up kadence in this repository')
  .option('--no-hooks', 'Leave .claude/settings.json alone: no prime at session start, no journal search on each prompt')
  .option('--hooks', 'Accepted for older scripts; the hooks are on by default now')
  .option('--hooks-for <agents>', `Also write hooks for: ${HOOK_AGENTS.join(', ')} (comma-separated). Without it, only for those already in use`)
  .example('  kadence init')
  .example('  kadence init --no-hooks')
  .example('  kadence init --hooks-for codex,cursor')
  .action(async (options: { hooks?: boolean; hooksFor?: unknown }) => {
    // A person at a terminal who passed no flag gets Coda's guided setup; an
    // agent, a script or any flag gets the plain one and never a question
    // (KAD-89, KAD-90). Loaded lazily: nothing else pays for it.
    const flags = process.argv.slice(process.argv.indexOf('init') + 1).some((a) => a.startsWith('-'));
    if (shouldGuide(process.env, { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true, flags })) {
      const { runGuidedInit } = await import('./onboarding.js');
      process.exit(
        await runGuidedInit({
          io: { input: process.stdin, output: process.stdout },
          cwd: process.cwd(),
          env: process.env,
          version: __VERSION__,
          color: colorsEnabled(process.env, true),
          pause: (ms) => new Promise((r) => setTimeout(r, ms)),
        }),
      );
    }
    // On by default since KAD-56: search goes unused unless it is put in front
    // of the agent. `--no-hooks` is the way out, and the message says so.
    const asked = (rawFlagLast('hooks-for') ?? '')
      .split(',')
      .map((a) => a.trim().toLowerCase())
      .filter((a) => a.length > 0);
    const unknown = asked.filter((a) => !(HOOK_AGENTS as readonly string[]).includes(a));
    if (unknown.length > 0) {
      emit(usage(`Unknown agent "${unknown[0]}" for --hooks-for. Known: ${HOOK_AGENTS.join(', ')}`), false);
    }
    const r = runInit(process.cwd(), __VERSION__, {
      hooks: options.hooks !== false,
      hooksFor: asked as HookAgent[],
    });
    // Coda only for a person at a terminal, and only on a fresh setup (KAD-80).
    const tty = greetsPerson(process.env, process.stdout.isTTY === true);
    const message =
      r.ok && !r.alreadyInitialized
        ? codaGreeting(r.message, { tty, color: colorsEnabled(process.env, tty), version: __VERSION__ })
        : r.message;
    emit({ ok: r.ok, message, exitCode: r.ok ? 0 : 1 }, false);
  });

cli
  .command('task [action] [arg] [value] [extra]', 'Tasks: add | list | show | move | assign | ac | doc')
  .option('--title <text>', 'New title (for edit)')
  .option('-d, --description <text>', 'Full description; use quotes for multiple lines')
  .option('--type <type>', `Type: ${TASK_TYPES.join(' | ')}`)
  .option('--priority <level>', `Priority: ${PRIORITIES.join(' | ')}`)
  .option('-a, --assignee <who>', 'Set on add, filter on list or claim (without a ref). Use task assign to reassign.')
  .option('--label <name>', 'Label; repeat the flag for several. On edit, the set becomes exactly this')
  .option('--add-label <name>', 'Add one label, leaving the rest; repeat for several')
  .option('--remove-label <name>', 'Remove one label, leaving the rest; repeat for several')
  .option('--estimate <points>', 'Estimate in points, zero or a positive number')
  .option('--start <date>', 'Planned start, YYYY-MM-DD; empty string clears it. The timeline plans from it')
  .option('--due <date>', 'Due date, YYYY-MM-DD; empty string clears it')
  .option('--status <status>', `Filter by status: ${TASK_STATUSES.join(' | ')}`)
  .option('--search <text>', 'Words in title, description, criteria and comments, matched as kadence search matches them; most relevant first unless --sort')
  .option('--milestone <ref>', 'list: only the tasks in this milestone — MS-N or its name')
  .option('--why <text>', 'ac waive: why the criterion does not apply to this task')
  .option('--overdue', 'Only tasks past their due date')
  .option('--due-before <date>', 'Only tasks due before YYYY-MM-DD')
  .option('--sort <key>', `Sort by: ${SORT_KEYS.join(' | ')}`)
  .option('--tree', 'Show parent/child structure')
  .option('--branch', 'Only the work this branch introduced')
  .option('--base <name>', 'What --branch compares against; main by default')
  .option('--parent <task>', 'Parent task, e.g. KAD-1 (use "none" to detach)')
  .option('--template <name>', 'Pre-fill fields from a saved template')
  .option('--no-dod', 'Skip the board\'s definition of done for this task')
  .option('--ac <text>', 'add: an acceptance criterion; repeat for more')
  .option('--top', 'rank: first in the Product Backlog')
  .option('--bottom', 'rank: last of the ordered tasks, still before any unordered one')
  .option('--before <task>', 'rank: just before this task')
  .option('--after <task>', 'rank: just after this task')
  .option('--fields <list>', 'JSON only: comma-separated task fields to return')
  .option('--limit <n>', 'list: at most this many; 0 for all of them')
  .option('--offset <n>', 'list: start the page here; use with --limit')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence task add "Fix login" -d "Broken since 2.3" --type bug --priority high --estimate 3')
  .example('  kadence task list --status in_progress --sort priority')
  .example('  kadence task list --search cookie --overdue')
  .example('  kadence task list --assignee me --label auth')
  .example('  kadence task list --tree')
  .example('  kadence task list --branch            what this branch is about')
  .example('  kadence task list --branch --base release/1.0')
  .example('  kadence task list --json --fields id,label,status')
  .example('  kadence task move KAD-1,KAD-2,KAD-3 done     bulk: all or nothing')
  .example('  kadence task add "Login form" --parent KAD-1   KAD-1 can be an epic')
  .example('  kadence task add "Login form" --ac "rejects a bad password" --ac "remembers the email"')
  .example('  kadence task claim                            take the top of `kadence ready`')
  .example('  kadence task claim KAD-1')
  .example('  kadence task release KAD-1')
  .example('  kadence task ac add KAD-1 "tests green"')
  .example('  kadence task ac check KAD-1 1')
  .example('  kadence task ac list KAD-1')
  .example('  kadence task doc add KAD-1 docs/design.md   create it and link it')
  .example('  kadence task parent KAD-2 KAD-1')
  .example('  kadence task rank KAD-7 --top              order the backlog; ready follows it')
  .example('  kadence task rank KAD-7 --before KAD-3')
  .example('  kadence task block KAD-2 KAD-1               KAD-2 waits for KAD-1')
  .example('  kadence task unblock KAD-2 KAD-1')
  .example('  kadence task log KAD-1 2h                     also 90m, or -30m to correct')
  .example('  kadence task add "Crash on save" --template bug')
  .example('  kadence task show KAD-1')
  .example('  kadence task move KAD-1 done')
  .example('  kadence task edit KAD-1 --priority urgent --due 2026-09-30')
  .example('  kadence task edit KAD-1 --start 2026-12-01 --due 2026-12-20   plan an epic on the timeline')
  .example('  kadence task edit KAD-1                      opens $EDITOR for the description')
  .example('  kadence task comment KAD-1 "Needs review"')
  .example('  kadence task assign KAD-1 dev@example.com     (use "none" to unassign)')
  .example('  kadence task cancel KAD-1                    keeps it in history')
  .example('  kadence task delete KAD-1                    drops it from the board')
  .action(
    (
      action: string | undefined,
      arg: string | undefined,
      value: string | undefined,
      extra: string | undefined,
      options: {
        title?: string;
        description?: string;
        fields?: string;
        type?: string;
        priority?: string;
        assignee?: string;
        label?: string | string[];
        addLabel?: string | string[];
        removeLabel?: string | string[];
        ac?: string | string[];
        top?: boolean;
        bottom?: boolean;
        before?: string;
        after?: string;
        estimate?: string;
        start?: string;
        due?: string;
        status?: string;
        search?: string;
        overdue?: boolean;
        milestone?: string | number;
        why?: string;
        dueBefore?: string;
        sort?: string;
        tree?: boolean;
        dod?: boolean;
        branch?: boolean;
        base?: string;
        parent?: string;
        template?: string;
        limit?: string;
        offset?: string;
        json?: boolean;
      },
    ) => {
      const json = options.json === true;
      const cwd = process.cwd();

      // cac's own "missing required args" message tells the user nothing about
      // what to do next, so the action is optional and we answer ourselves.
      if (action === undefined) {
        emit(
          usage(
            'Which action?\n' +
              '  kadence task add "Fix login"\n' +
              '  kadence task list\n' +
              '  kadence task show KAD-1\n' +
              '  kadence task edit KAD-1\n' +
              '  kadence task move KAD-1 done\n' +
              '  kadence task assign KAD-1 dev@example.com\n' +
              '  kadence task comment KAD-1 "text"\n' +
              '  kadence task cancel KAD-1\n' +
              '  kadence task delete KAD-1',
          ),
          json,
        );
      }

      switch (action) {
        case 'add': {
          if (arg === undefined) {
            emit(usage('A title is required:\n  kadence task add "Fix login"'), json);
          }
          const estimate = options.estimate === undefined ? undefined : parseEstimate(options.estimate);
          if (estimate !== undefined && (!Number.isFinite(estimate) || estimate < 0)) {
            emit(
              usage(
                `Estimate must be zero or a positive number, got "${options.estimate}".\n` +
                  '  kadence task add "Fix login" --estimate 3',
              ),
              json,
            );
          }
          // Template fields are defaults: an explicit flag always wins.
          let fromTemplate: Record<string, unknown> = {};
          if (options.template !== undefined) {
            const found = findTemplate(cwd, process.env, options.template);
            if ('error' in found) emit(found.error, json);
            else fromTemplate = found.fields;
          }

          // cac gives a single flag as a string and repeats as an array.
          const labels =
            options.label === undefined
              ? undefined
              : Array.isArray(options.label)
                ? options.label
                : [options.label];

          emit(
            runTaskAdd(cwd, process.env, arg, {
              ...(fromTemplate as Record<string, never>),
              ...(options.description !== undefined ? { description: options.description } : {}),
              ...(options.type !== undefined ? { type: options.type } : {}),
              ...(options.priority !== undefined ? { priority: options.priority } : {}),
              ...(options.assignee !== undefined ? { assignee: options.assignee } : {}),
              ...(labels !== undefined ? { labels } : {}),
              ...(options.start !== undefined ? { start: rawFlag('start') ?? String(options.start) } : {}),
              ...(options.due !== undefined ? { due: rawFlag('due') ?? String(options.due) } : {}),
              ...(options.parent !== undefined ? { parent: options.parent } : {}),
              ...(estimate !== undefined ? { estimate } : {}),
              // cac turns `--no-dod` into `dod: false`.
              ...(options.dod === false ? { noDod: true } : {}),
              ...(options.ac !== undefined ? { ac: ([] as string[]).concat(options.ac) } : {}),
            }),
            json,
          );
          break;
        }
        case 'doc': {
          // `task doc add KAD-1 path` creates the file and links it in one
          // call; `task doc KAD-1 path` links what is already there.
          const create = arg === 'add';
          const ref = create ? value : arg;
          const path = create ? extra : value;
          if (ref === undefined || path === undefined) {
            emit(
              usage(
                'A task and a path are required:\n' +
                  '  kadence task doc KAD-1 docs/design.md        link an existing file\n' +
                  '  kadence task doc add KAD-1 docs/design.md    create it and link it',
              ),
              json,
            );
          }
          emit(runTaskDoc(cwd, process.env, ref, path, create), json);
          break;
        }
        case 'log':
          if (arg === undefined || value === undefined) {
            emit(
              usage(
                'A task and a duration are required:\n' +
                  '  kadence task log KAD-1 2h\n' +
                  '  kadence task log KAD-1 90m',
              ),
              json,
            );
          }
          emit(runTaskLog(cwd, process.env, arg, value), json);
          break;
        case 'rank':
          if (arg === undefined) {
            emit(usage('Which task?\n  kadence task rank KAD-1 --top'), json);
          }
          emit(
            runTaskRank(cwd, process.env, arg, {
              ...(options.top === true ? { top: true } : {}),
              ...(options.bottom === true ? { bottom: true } : {}),
              ...(options.before === undefined ? {} : { before: String(options.before) }),
              ...(options.after === undefined ? {} : { after: String(options.after) }),
            }),
            json,
          );
          break;
        case 'parent':
          if (arg === undefined || value === undefined) {
            emit(
              usage(
                'A task and a parent are required:\n' +
                  '  kadence task parent KAD-2 KAD-1\n' +
                  '  kadence task parent KAD-2 none    to detach',
              ),
              json,
            );
          }
          emit(runTaskParent(cwd, process.env, arg, value), json);
          break;
        case 'ac': {
          // `task ac <sub> <ref> [text|number]` — four positionals, because
          // the checklist has its own verbs and folding them into `task edit`
          // would make one command mean two things.
          if (arg === undefined || value === undefined) {
            emit(
              usage(
                'An action and a task are required:\n' +
                  '  kadence task ac add KAD-1 "tests green"\n' +
                  '  kadence task ac check KAD-1 1\n' +
                  '  kadence task ac uncheck KAD-1 1\n' +
                  '  kadence task ac waive KAD-1 2 --why "an interview has no tests"\n' +
                  '  kadence task ac list KAD-1',
                {
                  ...(arg === undefined ? {} : { received: arg }),
                  allowed: ['add', 'check', 'uncheck', 'waive', 'list'],
                },
              ),
              json,
            );
          }
          if (arg === 'list') {
            emit(runTaskCriterionList(cwd, process.env, value), json);
            break;
          }
          if (extra === undefined) {
            emit(
              usage(
                arg === 'add'
                  ? `The criterion text is missing:\n  kadence task ac add ${value} "tests green"`
                  : `Which criterion?\n  kadence task ac ${arg} ${value} 1`,
                { received: arg },
              ),
              json,
            );
          }
          if (arg === 'add') {
            emit(runTaskCriterionAdd(cwd, process.env, value, extra), json);
            break;
          }
          if (arg === 'check' || arg === 'uncheck') {
            emit(runTaskCriterionCheck(cwd, process.env, value, extra, arg === 'uncheck'), json);
            break;
          }
          if (arg === 'waive') {
            emit(runTaskCriterionWaive(cwd, process.env, value, extra, options.why), json);
            break;
          }
          emit(
            usage(`Unknown criteria action "${arg}".`, {
              received: arg,
              allowed: ['add', 'check', 'uncheck', 'waive', 'list'],
            }),
            json,
          );
          break;
        }
        case 'claim':
          // No argument is the point: `task claim` takes the top of the ready
          // list, which is one step instead of two for an agent starting work.
          emit(
            runTaskClaim(
              cwd,
              process.env,
              arg,
              options.assignee === undefined ? {} : { assignee: options.assignee },
            ),
            json,
          );
          break;
        case 'release':
          if (arg === undefined) {
            emit(usage('Which task?\n  kadence task release KAD-1'), json);
          }
          emit(runTaskRelease(cwd, process.env, arg), json);
          break;
        case 'block':
        case 'unblock':
          if (arg === undefined || value === undefined) {
            emit(
              usage(
                'A task and a blocker are required:\n' +
                  '  kadence task block KAD-2 KAD-1     KAD-2 waits for KAD-1\n' +
                  '  kadence task unblock KAD-2 KAD-1',
              ),
              json,
            );
          }
          emit(runTaskBlock(cwd, process.env, arg, value, action === 'unblock'), json);
          break;
        case 'edit': {
          if (arg === undefined) {
            emit(usage('Which task?\n  kadence task edit KAD-1 --priority high'), json);
          }
          if (options.assignee !== undefined) {
            emit(
              usage(
                'task edit does not support --assignee (-a). Use task assign instead.\n' +
                  '  kadence task assign KAD-1 dev@example.com\n' +
                  '  kadence task assign KAD-1 none            to unassign',
              ),
              json,
            );
          }
          const estimate = options.estimate === undefined ? undefined : parseEstimate(options.estimate);
          if (estimate !== undefined && (!Number.isFinite(estimate) || estimate < 0)) {
            emit(usage(`Estimate must be zero or a positive number, got "${options.estimate}".`), json);
          }
          // cac gives a single flag as a string and repeats as an array.
          const many = (v: string | string[] | undefined): string[] | undefined =>
            v === undefined ? undefined : Array.isArray(v) ? v : [v];
          const labels = many(options.label);
          const addLabels = many(options.addLabel);
          const removeLabels = many(options.removeLabel);

          // With no field flags at all, editing means editing the description.
          const touchesFields =
            options.title !== undefined ||
            options.description !== undefined ||
            options.type !== undefined ||
            options.priority !== undefined ||
            options.start !== undefined ||
            options.due !== undefined ||
            estimate !== undefined ||
            labels !== undefined ||
            addLabels !== undefined ||
            removeLabels !== undefined ||
            value !== undefined;

          let description = options.description;
          if (!touchesFields) {
            const current = runTaskShow(cwd, process.env, arg);
            if (!current.ok) emit(current, json);
            const task = (current.data!['task'] as { description: string | null }) ?? {
              description: null,
            };
            description = textFromFlagOrEditor(
              undefined,
              task.description ?? '',
              `Editing the description of ${arg}.`,
              json,
            );
          }

          emit(
            runTaskEdit(cwd, process.env, arg, {
              // Positional title stays supported; the flag is what the board uses.
              ...(options.title !== undefined
                ? { title: options.title }
                : value !== undefined
                  ? { title: value }
                  : {}),
              ...(description !== undefined ? { description } : {}),
              ...(options.type !== undefined ? { type: options.type } : {}),
              ...(options.priority !== undefined ? { priority: options.priority } : {}),
              ...(options.start !== undefined ? { start: rawFlag('start') ?? String(options.start) } : {}),
              ...(options.due !== undefined ? { due: rawFlag('due') ?? String(options.due) } : {}),
              ...(estimate !== undefined ? { estimate } : {}),
              ...(labels !== undefined ? { labels } : {}),
              ...(addLabels !== undefined ? { addLabels } : {}),
              ...(removeLabels !== undefined ? { removeLabels } : {}),
            }),
            json,
          );
          break;
        }
        case 'comment': {
          if (arg === undefined) {
            emit(usage('Which task?\n  kadence task comment KAD-1 "text"'), json);
          }
          const text = textFromFlagOrEditor(value, '', `Comment on ${arg}.`, json);
          emit(runTaskComment(cwd, process.env, arg, text ?? ''), json);
          break;
        }
        case 'cancel':
          if (arg === undefined) {
            emit(usage('Which task?\n  kadence task cancel KAD-1'), json);
          }
          emit(runTaskCancel(cwd, process.env, arg), json);
          break;
        case 'delete':
          if (arg === undefined) {
            emit(usage('Which task?\n  kadence task delete KAD-1'), json);
          }
          emit(runTaskDelete(cwd, process.env, arg), json);
          break;
        case 'list': {
          const paged = paging(options);
          if (paged.error !== null) emit(paged.error, json);
          emit(
            runTaskList(cwd, process.env, {
              ...(paged.limit !== undefined ? { limit: paged.limit } : {}),
              ...(paged.offset !== undefined ? { offset: paged.offset } : {}),
              ...(options.status !== undefined ? { status: options.status } : {}),
              ...(options.search !== undefined ? { search: options.search } : {}),
              ...(options.type !== undefined ? { type: options.type } : {}),
              ...(options.priority !== undefined ? { priority: options.priority } : {}),
              ...(options.assignee !== undefined ? { assignee: options.assignee } : {}),
              // A single --label reads as a string, several as an array; the
              // filter takes one, so the last wins.
              ...(options.label !== undefined
                ? { label: Array.isArray(options.label) ? options.label.at(-1)! : options.label }
                : {}),
              ...(options.milestone !== undefined ? { milestone: rawFlagLast('milestone') ?? String(options.milestone) } : {}),
              ...(options.overdue === true ? { overdue: true } : {}),
              ...(options.dueBefore !== undefined ? { dueBefore: options.dueBefore } : {}),
              ...(options.sort !== undefined ? { sort: options.sort } : {}),
              ...(options.tree === true ? { tree: true } : {}),
              ...(options.branch === true ? { branch: true } : {}),
              ...(options.base !== undefined ? { base: options.base } : {}),
              // Selection only narrows JSON; the table renders its own columns.
              ...(json && options.fields !== undefined ? { fields: options.fields } : {}),
            }),
            json,
          );
          break;
        }
        case 'show':
          if (arg === undefined) {
            emit(usage('Which task?\n  kadence task show KAD-1'), json);
          }
          emit(runTaskShow(cwd, process.env, arg), json);
          break;
        case 'move':
          if (arg === undefined || value === undefined) {
            emit(
              usage(
                'A task and a target status are required:\n' +
                  '  kadence task move KAD-1 done\n' +
                  `Statuses: ${TASK_STATUSES.join(', ')}`,
              ),
              json,
            );
          }
          emit(runTaskMove(cwd, process.env, arg, value), json);
          break;
        case 'assign':
          if (arg === undefined || value === undefined) {
            emit(
              usage(
                'A task and an assignee are required:\n' +
                  '  kadence task assign KAD-1 dev@example.com\n' +
                  '  kadence task assign KAD-1 none            to unassign',
              ),
              json,
            );
          }
          emit(runTaskAssign(cwd, process.env, arg, value), json);
          break;
        default:
          emit(
            usage(
              // From the same list as \`allowed\`, so the two cannot disagree again.
              `Unknown action "${action}".\nAvailable: ${TASK_ACTIONS.join(', ')}\n  kadence task --help`,
              { received: action, allowed: TASK_ACTIONS },
            ),
            json,
          );
      }
    },
  );

cli
  .command('board [action]', 'Kanban board in the terminal; "config" edits it, "export" writes a snapshot')
  .option('--fields <list>', 'JSON only: comma-separated task fields to return')
  .option('--statuses <list>', 'Comma-separated columns, e.g. "todo,doing,done"')
  .option('--dod <list>', 'Criteria every new task starts with, e.g. "tests green,docs updated"')
  .option('--started <status>', 'The column where work counts as started; cycle time is measured from it')
  .option('--history', 'JSON only: every task in full, with its history and comments')
  .option('--summary', 'JSON only: what --json returns already; kept so older calls still work')
  .option('--html', 'export: one self-contained HTML file, no server and no network')
  .option('--md', 'export: markdown for a README or a pull request')
  .option('--readme', 'export: update the section between markers in README.md')
  .option('--file <path>', 'export: where to write it')
  .option('-a, --assignee <who>', 'Only this person\'s tasks; "me" means you')
  .option('--sprint', 'Only tasks in the active sprint')
  .option('--limit <n>', 'At most this many tasks across the board; 0 for all of them')
  .option('--offset <n>', 'Start the page here, counted across the columns')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence board')
  .example('  kadence board --assignee me --sprint')
  .example('  kadence board --json --fields label,status,assignee')
  .example('  kadence board --json                  the state of each task, without the history')
  .example('  kadence board --json --history        every task in full')
  .example('  kadence board config')
  .example('  kadence board config --statuses "todo,doing,review,done"')
  .example('  kadence board config --dod "tests green,docs updated"')
  .example('  kadence board config --started doing        where cycle time starts counting')
  .example('  kadence board export --html')
  .example('  kadence board export --md --readme')
  .action((action: string | undefined, options: {
      assignee?: string; sprint?: boolean; statuses?: string; dod?: string; started?: string; fields?: string;
      history?: boolean; html?: boolean; md?: boolean; readme?: boolean; file?: string; json?: boolean;
      limit?: string; offset?: string;
    }) => {
    const boardPage = paging(options);
    if (boardPage.error !== null) emit(boardPage.error, options.json === true);
    if (action === 'export') {
      emit(
        runBoardExport(process.cwd(), process.env, {
          ...(options.html === true ? { html: true } : {}),
          ...(options.md === true ? { md: true } : {}),
          ...(options.readme === true ? { readme: true } : {}),
          ...(options.file === undefined ? {} : { file: options.file }),
        }),
        options.json === true,
      );
      return;
    }
    if (action === 'config') {
      emit(
        runBoardConfig(process.cwd(), process.env, options.statuses, options.dod, options.started),
        options.json === true,
      );
    }
    if (action !== undefined) {
      emit(
        usage(`Unknown action "${action}".\nAvailable: config, export\n  kadence board --help`, {
          received: action,
          allowed: ['config', 'export'],
        }),
        options.json === true,
      );
    }
    emit(
      runBoard(
        process.cwd(),
        process.env,
        {
          ...(options.assignee !== undefined ? { assignee: options.assignee } : {}),
          ...(options.sprint === true ? { sprint: 'active' as const } : {}),
          ...(boardPage.limit !== undefined ? { limit: boardPage.limit } : {}),
          ...(boardPage.offset !== undefined ? { offset: boardPage.offset } : {}),
        },
        // Selection only narrows JSON; the human board renders its own columns.
        options.json === true ? options.fields : undefined,
        options.json === true && options.history === true,
      ),
      options.json === true,
    );
  });

cli
  .command('sprint [action] [name]', 'Sprints: create | add | edit | start | close | status | list | burndown | retro')
  .option('--sprint <name>', 'Which sprint to add to, or whose retro; defaults to the active one')
  .option('--goal <text>', 'The Sprint Goal (for create and edit)')
  .option('--carry-to <name>', 'close: move unfinished work into this sprint; "next" for the oldest planned')
  .option('--action', 'retro: make it a task, labelled retro, in the next planned sprint')
  .option('--name <name>', 'New name (for edit)')
  .option('-d, --description <text>', 'Sprint description (for edit)')
  .option('--start <date>', 'Start date, YYYY-MM-DD')
  .option('--end <date>', 'End date, YYYY-MM-DD')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence sprint create "Sprint 1" --goal "Sign-in works end to end"')
  .example('  kadence sprint create "Sprint 1"    first one starts right away')
  .example('  kadence sprint create "Sprint 2"    later ones are planned')
  .example('  kadence sprint add KAD-1 --sprint "Sprint 2"')
  .example('  kadence sprint start                starts the next planned sprint')
  .example('  kadence sprint edit --start 2026-09-01 --end 2026-09-14')
  .example('  kadence sprint edit "Sprint 2" --name "Sprint 2: auth"')
  .example('  kadence sprint burndown            chart from the journal, any day')
  .example('  kadence sprint close                closes the active one, reports velocity')
  .example('  kadence sprint close --carry-to next   unfinished work moves on')
  .example('  kadence sprint retro "Reviews waited two days"')
  .example('  kadence sprint retro "Pair on reviews" --action   a task in the next sprint')
  .example('  kadence sprint retro                 what the retrospective recorded')
  .action(
    (
      action: string | undefined,
      name: string | undefined,
      options: {
        sprint?: string;
        name?: string;
        description?: string;
        start?: string;
        end?: string;
        goal?: string;
        carryTo?: string;
        action?: boolean;
        json?: boolean;
      },
    ) => {
      const json = options.json === true;
      const cwd = process.cwd();

      if (action === undefined) {
        emit(
          usage(
            'Which action?\n' +
              '  kadence sprint create "Sprint 1"\n' +
              '  kadence sprint add KAD-1\n' +
              '  kadence sprint edit --start 2026-09-01\n' +
              '  kadence sprint start\n' +
              '  kadence sprint close\n' +
              '  kadence sprint status\n' +
              '  kadence sprint list\n' +
              '  kadence sprint retro',
          ),
          json,
        );
      }
      // cac coerces a value that looks like a number; a goal is words.
      const goal = options.goal === undefined ? undefined : (rawFlag('goal') ?? String(options.goal));

      switch (action) {
        case 'create':
          if (name === undefined) {
            emit(usage('A sprint name is required:\n  kadence sprint create "Sprint 1"'), json);
          }
          emit(runSprintCreate(cwd, process.env, name, goal === undefined ? {} : { goal }), json);
          break;
        case 'add':
          if (name === undefined) {
            emit(
              usage(
                'Which task?\n' +
                  '  kadence sprint add KAD-1\n' +
                  '  kadence sprint add KAD-1 --sprint "Sprint 2"',
              ),
              json,
            );
          }
          emit(
            runSprintAdd(
              cwd,
              process.env,
              name,
              options.sprint === undefined ? {} : { sprint: options.sprint },
            ),
            json,
          );
          break;
        case 'edit':
          emit(
            runSprintEdit(cwd, process.env, name, {
              ...(options.name !== undefined ? { name: options.name } : {}),
              ...(options.description !== undefined ? { description: options.description } : {}),
              ...(options.start !== undefined ? { startDate: options.start } : {}),
              ...(options.end !== undefined ? { endDate: options.end } : {}),
              ...(goal !== undefined ? { goal } : {}),
            }),
            json,
          );
          break;
        case 'start':
          emit(runSprintStart(cwd, process.env, name), json);
          break;
        case 'close':
          emit(
            runSprintClose(
              cwd,
              process.env,
              options.carryTo === undefined ? {} : { carryTo: rawFlag('carry-to') ?? String(options.carryTo) },
            ),
            json,
          );
          break;
        case 'retro':
          emit(
            runSprintRetro(cwd, process.env, name, {
              ...(options.sprint === undefined ? {} : { sprint: String(options.sprint) }),
              ...(options.action === true ? { action: true } : {}),
            }),
            json,
          );
          break;
        case 'status':
          emit(runSprintStatus(cwd, process.env), json);
          break;
        case 'list':
          emit(runSprintList(cwd, process.env), json);
          break;
        case 'burndown':
          emit(runSprintBurndown(cwd, process.env, name), json);
          break;
        default:
          emit(
            usage(
              `Unknown action "${action}".\n` +
                'Available: create, add, edit, start, close, status, list, burndown, retro\n' +
                '  kadence sprint --help',
              { received: action, allowed: SPRINT_ACTIONS },
            ),
            json,
          );
      }
    },
  );

cli
  .command('goal [action] [text]', 'The Product Goal: set | show | done | abandon — one at a time')
  .option('--all', 'show: every goal, closed and replaced ones too')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence goal set "Teams run their sprints from the repository"')
  .example('  kadence goal                         the one in force')
  .example('  kadence goal done                    achieved; the next can be set')
  .example('  kadence goal abandon                 dropped; the next can be set')
  .example('  kadence goal show --all')
  .action((action: string | undefined, text: string | undefined, options: { all?: boolean; json?: boolean }) => {
    const json = options.json === true;
    const cwd = process.cwd();
    switch (action) {
      case 'set':
        if (text === undefined) emit(usage('What is the goal?\n  kadence goal set "…"'), json);
        emit(runGoalSet(cwd, process.env, String(text)), json);
        break;
      case 'show':
      case undefined:
        emit(runGoalShow(cwd, process.env, options.all === true ? { all: true } : {}), json);
        break;
      case 'done':
        emit(runGoalClose(cwd, process.env, 'achieved'), json);
        break;
      case 'abandon':
        emit(runGoalClose(cwd, process.env, 'abandoned'), json);
        break;
      default:
        emit(
          usage(`Unknown goal action "${action}".\n  kadence goal set "…"`, {
            received: action,
            allowed: GOAL_ACTIONS,
          }),
          json,
        );
    }
  });

cli
  .command('template [action] [name]', 'Task templates: save | list | delete')
  .option('-d, --description <text>', 'Default description')
  .option('--type <type>', 'Default type')
  .option('--priority <level>', 'Default priority')
  .option('-a, --assignee <who>', 'Default assignee')
  .option('--label <name>', 'Default label; repeat for several')
  .option('--estimate <points>', 'Default estimate')
  .option('--json', 'Machine-readable output for agents')
  .example('  kadence template save bug --type bug --priority high --label triage')
  .example('  kadence template list')
  .action(
    (
      action: string | undefined,
      name: string | undefined,
      options: {
        title?: string;
        description?: string;
        type?: string;
        priority?: string;
        assignee?: string;
        label?: string | string[];
        estimate?: string;
        json?: boolean;
      },
    ) => {
      const json = options.json === true;
      const cwd = process.cwd();

      switch (action) {
        case 'save': {
          if (name === undefined) {
            emit(usage('A template name is required:\n  kadence template save bug --type bug'), json);
          }
          const labels =
            options.label === undefined
              ? undefined
              : Array.isArray(options.label)
                ? options.label
                : [options.label];
          emit(
            runTemplateSave(cwd, process.env, name, {
              ...(options.description !== undefined ? { description: options.description } : {}),
              ...(options.type !== undefined ? { type: options.type } : {}),
              ...(options.priority !== undefined ? { priority: options.priority } : {}),
              ...(options.assignee !== undefined ? { assignee: options.assignee } : {}),
              ...(labels !== undefined ? { labels } : {}),
              ...(options.estimate !== undefined ? { estimate: parseEstimate(options.estimate) } : {}),
            }),
            json,
          );
          break;
        }
        case 'list':
        case undefined:
          emit(runTemplateList(cwd, process.env), json);
          break;
        case 'delete':
          if (name === undefined) {
            emit(usage('Which template?\n  kadence template delete bug'), json);
          }
          emit(runTemplateDelete(cwd, process.env, name), json);
          break;
        default:
          emit(
            usage(`Unknown action "${action}".\nAvailable: save, list, delete`, {
              received: action,
              allowed: TEMPLATE_ACTIONS,
            }),
            json,
          );
      }
    },
  );

cli
  .command('ui', 'Interactive kanban board')
  .alias('board:ui')
  .example('  kadence ui')
  .action(async () => {
    // Imported lazily so the fast commands never load the UI layer.
    const { runUi } = await import('./commands/ui.js');
    const r = await runUi(process.cwd(), process.env);
    if (!r.ok) emit(r, false);
  });

/**
 * The order `kadence --help` lists commands in: how a session meets them, not
 * the order they were written. Start a session, the daily loop, planning,
 * reading back, maintenance. cac prints `cli.commands` as it holds them, so
 * sorting the array is the whole mechanism; matching is by name and does not
 * depend on it. A command missing from this list goes last rather than
 * disappearing — test/command-surface.test.ts pins the order.
 */
const HELP_ORDER = [
  'init', 'prime', 'ready', 'task', 'decision', 'note', 'doc', 'board', 'ui', 'schema',
  'goal', 'sprint', 'milestone', 'template',
  'report', 'stats',
  'compact', 'completion',
];
const helpRank = (name: string): number => {
  const i = HELP_ORDER.indexOf(name);
  return i === -1 ? HELP_ORDER.length : i;
};
cli.commands.sort((a, b) => helpRank(a.name) - helpRank(b.name));

cli.help();
cli.version(__VERSION__);

// cac reads any leading "-" as a flag, so negative values never reach the
// command. Two cases need intercepting before parsing rather than fighting the
// parser: a negative estimate (an error worth explaining) and a negative time
// log (a legitimate correction).
const argv = process.argv;
if (argv[2] === 'task' && argv[3] === 'log' && argv[4] !== undefined && argv[5] !== undefined) {
  const r = runTaskLog(process.cwd(), process.env, argv[4], argv[5]);
  const wantsJson = argv.includes('--json');
  emit(r, wantsJson);
}

/** `--json` anywhere, however often: the parser has not run yet, or has failed. */
const wantsJson = process.argv.slice(2).includes('--json');

const negativeEstimate = process.argv.findIndex(
  (a, i) => a.startsWith('-') && /^-\d+(\.\d+)?$/.test(a) && process.argv[i - 1] === '--estimate',
);
if (negativeEstimate !== -1) {
  emit(
    usage(
      `Estimate must be zero or a positive number, got "${process.argv[negativeEstimate]}".\n` +
        '  kadence task add "Fix login" --estimate 3',
      { received: process.argv[negativeEstimate]! },
    ),
    wantsJson,
  );
}

/**
 * Flags whose repeat is a second value rather than a correction. Every other
 * flag keeps its last value — the rule `decision add` already follows for
 * `--why` and `--task` (KAD-42). Without this, cac hands a repeat over as an
 * array, and each handler either crashed on it or wrote it into the journal
 * for good: `--title a --title b` stored `{"title":["a","b"]}` and reported
 * success, and `--json --json` read as "not JSON".
 */
const REPEATABLE = new Set(['label', 'addLabel', 'removeLabel', 'rejected', 'doc', 'also', 'ac']);

function collapseRepeats(options: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(options)) {
    if (name === '--' || REPEATABLE.has(name) || !Array.isArray(value)) continue;
    options[name] = value.at(-1);
  }
}

/**
 * What the parser said, as an answer an agent can branch on.
 *
 * cac throws a `CACError` for an unknown flag, a missing value or extra
 * arguments, before any handler runs. It used to reach stderr as a bare
 * sentence and nothing on stdout — the one failure `--json` did not cover.
 */
function parserFailure(err: Error): never {
  // Only the parser's own refusals are usage errors. Anything else is a bug in
  // kadence, and labelling it `invalid_argument` would send an agent looking
  // for a typo it did not make.
  if (err.name !== 'CACError') {
    writeAll(2, `${terminalText(err.stack ?? err.message)}\n`);
    process.exit(1);
  }
  const command = cli.matchedCommandName;
  const unknown = /Unknown option `([^`]+)`/.exec(err.message)?.[1];
  const help = command === undefined ? 'kadence --help' : `kadence ${command} --help`;
  // An unknown flag may be text the writer meant: say how to pass it as text,
  // with the arguments they had already typed in front of it.
  const before = process.argv.slice(2, Math.max(2, process.argv.indexOf(unknown ?? ''))).filter((t) => !t.startsWith('-'));
  const asText = unknown === undefined ? '' : `\nIf it is text, put -- before it:\n  kadence ${before.join(' ')} -- "${unknown}"`;
  emit(
    usage(`${err.message}.\nSee what it takes:\n  ${help}${asText}`, unknown === undefined ? {} : { received: unknown }),
    wantsJson,
  );
}

/**
 * Text that starts with dashes, kept away from the parser (2026-10-12 note).
 *
 * Writing about a CLI means writing about its flags, and a criterion such as
 * "--history returns the full shape" was refused as an unknown option. A flag
 * never holds a space before its `=`, so a token that does is text: it goes
 * through as an argument. And `--` ends the options, as POSIX has it, for
 * text with no space in it. cac keeps what follows `--` apart from the
 * arguments a command receives, so it is handed back to them here.
 */
const TEXT = '\u0001kadence-text:';

/**
 * What the parser would turn into a number: "2026", "1e3", "0x10" — and "",
 * which it reads as 0. `task edit --title 2026` stored {"title":2026} and
 * reported success; `decision add --why ""` crashed on `.trim`. Every value
 * that is a number to kadence (--limit, --estimate) is read with Number()
 * anyway, so the text is passed through and each handler decides.
 */
function readsAsNumber(token: string): boolean {
  return !token.startsWith('-') && Number.isFinite(Number(token));
}
const shielded: string[] = [];
const afterEnd: string[] = [];
const parserArgv = process.argv.slice(0, 2);
{
  let ended = false;
  for (const token of process.argv.slice(2)) {
    if (ended) afterEnd.push(token);
    else if (token === '--') ended = true;
    else if ((token.startsWith('-') && /\s/.test(token.split('=')[0]!)) || readsAsNumber(token)) {
      parserArgv.push(`${TEXT}${shielded.length}`);
      shielded.push(token);
    } else if (token.startsWith('--') && token.includes('=') && readsAsNumber(token.slice(token.indexOf('=') + 1))) {
      parserArgv.push(`${token.slice(0, token.indexOf('=') + 1)}${TEXT}${shielded.length}`);
      shielded.push(token.slice(token.indexOf('=') + 1));
    } else parserArgv.push(token);
  }
}
function unshield(value: unknown): unknown {
  if (typeof value === 'string' && value.startsWith(TEXT)) return shielded[Number(value.slice(TEXT.length))];
  return Array.isArray(value) ? value.map(unshield) : value;
}

// cac turns --items.0 into an array and can overwrite it with --items
// before repeat checks run. Only inspect option names, never paths or text
// after --. Options may precede the command.
const tokens = parserArgv.slice(2);
// cac consumes an optional literal true/false after --json. Skip that
// prefix without mistaking a positional title in 'task add report' for a command.
const first = tokens.find((token, i) => {
  if (token === '--json' || token.startsWith('--json=')) return false;
  const afterJson = tokens[i - 1] === '--json' || tokens[i - 1] === '--json=';
  return !(afterJson && (token === 'true' || token === 'false'));
});
if (first === 'report' || (first?.startsWith('-') && tokens.includes('report'))) {
  const dotted = tokens.find((token) => /^--[^=]*\./.test(token));
  if (dotted) {
    const flag = dotted.split('=')[0]!;
    emit(usage(`Unknown report option "${flag}". See kadence report --help.`, { received: flag }), wantsJson);
  }
}

try {
  cli.parse(parserArgv, { run: false });
  (cli as unknown as { args: unknown[] }).args = [...cli.args.map(unshield), ...afterEnd];
  for (const name of Object.keys(cli.options)) cli.options[name] = unshield(cli.options[name]);
  const asked = cli.options['help'] === true || cli.options['version'] === true;
  if (cli.matchedCommand === undefined && !asked) {
    const name = cli.args[0];
    if (name === undefined) {
      // A bare `kadence` printed nothing and exited 0; help is what it means.
      cli.outputHelp();
      process.exit(0);
    }
    // An unknown command used to exit 0 with nothing on either stream — the
    // one outcome an agent cannot tell from success.
    emit(
      usage(`Unknown command "${String(name)}".\nSee all commands:\n  kadence --help`, {
        received: String(name),
        allowed: cli.commands.map((c) => c.name),
      }),
      wantsJson,
    );
  }
  // Forecasts describe one scenario. A repeated flag must never quietly
  // replace its first value, even when cac negates a previous option.
  if (cli.matchedCommandName === 'report' && cli.args[0] === 'forecast') {
    const seen = new Set<string>();
    for (const token of tokens) {
      if (!token.startsWith('--')) continue;
      const flag = token.split('=')[0]!.replace(/^--no-/, '--');
      if (seen.has(flag)) emit(usage(`Give ${flag} only once for report forecast.`), wantsJson);
      seen.add(flag);
    }
  }
  collapseRepeats(cli.options);
  const pending: unknown = cli.runMatchedCommand();
  if (pending instanceof Promise) pending.catch((err: unknown) => parserFailure(err as Error));
} catch (err) {
  parserFailure(err as Error);
}
