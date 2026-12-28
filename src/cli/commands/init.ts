import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { findRepoRoot } from '../../core/git.js';
import { eventsDir, dataDir } from '../../core/store.js';
import { agentReadme, upsertAgentsSection } from '../../agent/contract.js';
import { findAdrs } from '../adr.js';
import { CACHE_GIT_PATH, cacheGitStatus, isCacheIgnored } from '../cache-git.js';

/**
 * Where agents look for project instructions.
 *
 * AGENTS.md is the cross-tool convention (Codex, Cursor, Copilot, Gemini CLI and
 * ~30 others). Claude Code loads CLAUDE.md and does not read AGENTS.md — so a
 * repository with only the former is invisible to the largest agent audience.
 * The same section goes into both, regenerated on every init, so they cannot
 * drift (ADR-009).
 */
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md'] as const;

interface HookResult {
  agent: HookAgent | 'claude';
  path: string;
  installed: boolean;
  /** Success message, or the reason this file was skipped. */
  message: string;
}

export interface InitResult {
  ok: boolean;
  message: string;
  alreadyInitialized: boolean;
  root: string | null;
  cacheWarnings: string[];
  /** Paths to review for commit, excluding any potentially exposed cache. */
  written: string[];
  hooks: HookResult[];
}

/**
 * Markers an agent's shell carries. `AI_AGENT` is the generic one; the rest
 * are what Claude Code, Cursor's agent, Codex, Gemini CLI and opencode set.
 * Left out on purpose: markers an editor's own terminal also sets for the
 * person typing in it, such as Cursor's CURSOR_TRACE_ID.
 */
const AGENT_MARKERS = ['AI_AGENT', 'CLAUDECODE', 'CURSOR_AGENT', 'CODEX_SANDBOX', 'CODEX_THREAD_ID', 'GEMINI_CLI', 'OPENCODE_CLIENT'];

/**
 * Whether `kadence init` may ask questions (KAD-89, KAD-90).
 *
 * Only a person at a terminal who passed no flag. An agent's prompt hangs on
 * a question it cannot answer — Claude Code's shell passes no stdin — so any
 * doubt means no question: a pipe on either side, CI, an agent's marker, any
 * flag, a dumb terminal. `KADENCE_INTERACTIVE=0` turns it off; `=1` turns it
 * on past an agent marker, never past a pipe, because a pipe cannot answer.
 */
/** Whether the environment says an agent, not a person, is running this. */
function agentMarked(env: NodeJS.ProcessEnv): boolean {
  if (env['KADENCE_SOURCE'] === 'agent') return true;
  return AGENT_MARKERS.some((m) => env[m] !== undefined && env[m] !== '');
}

/**
 * Whether init's success message carries Coda (KAD-80): for a person reading
 * a terminal, never for an agent — not even one whose output is a terminal.
 */
export function greetsPerson(env: NodeJS.ProcessEnv, stdoutIsTty: boolean): boolean {
  return stdoutIsTty && !agentMarked(env);
}

export function shouldGuide(
  env: NodeJS.ProcessEnv,
  io: { stdin: boolean; stdout: boolean; flags: boolean },
): boolean {
  if (!io.stdin || !io.stdout) return false;
  if (env['KADENCE_INTERACTIVE'] === '0') return false;
  if (env['TERM'] === 'dumb') return false;
  if (env['KADENCE_INTERACTIVE'] === '1') return true;
  if (io.flags) return false;
  if (env['CI'] !== undefined && env['CI'] !== '' && env['CI'] !== 'false') return false;
  return !agentMarked(env);
}

/**
 * What an agent that ran init should do next (B1–B3 in the onboarding).
 *
 * The guided setup is for a person; an agent gets the same steps as
 * instructions it can follow — the ADRs to offer, one decision to ask for —
 * and is told that the person can have the guided version.
 */
function nextForAgent(root: string): string {
  const { dir, adrs } = findAdrs(root);
  const steps: string[] = [];
  if (dir !== null) {
    steps.push(
      `${dir}/ holds ${adrs.length} ADR${adrs.length === 1 ? '' : 's'}. Ask the human whether to record them as decisions; for each:\n` +
        `     kadence decision add "<title>" --why "<reason>" --rejected "<option>" --doc ${dir}/<file>`,
    );
  }
  steps.push('Ask the human for one decision the team already made, and record it the same way.');
  steps.push('A person gets a guided setup by running kadence init in a terminal.');
  return `\n\nNext, if an agent is reading this:\n${steps.map((t, i) => `  ${i + 1}. ${t}`).join('\n')}`;
}

/**
 * @param version stamped into the files we write, so a reader a year later knows
 *   what produced them. Defaults for tests and any caller without a build.
 */
export interface InitOptions {
  /**
   * Write the Claude Code hooks into `.claude/settings.json`: prime at session
   * start, a journal search on each prompt.
   *
   * On unless set to false (`--no-hooks`). It was off and only ever on by
   * name, because that file is the user's; it changed when measurement showed
   * search goes unused unless it is put in front of the agent (KAD-53, KAD-56).
   * Still an upsert that keeps every other hook, still said out loud, and a
   * file that does not parse is never rewritten.
   */
  hooks?: boolean;
  /**
   * Agents besides Claude Code to write hooks for, whether or not their
   * directory is there yet (`--hooks-for codex,cursor,copilot`). Without it,
   * init writes for an agent only where the repository shows it in use: each
   * of these directories belongs to another tool (DEC-52).
   */
  hooksFor?: readonly HookAgent[];
  /**
   * Write hooks for exactly `hooksFor`, not also for agents found in use.
   * The guided setup sets it, because there a person has just said which
   * agents they want. In this mode `hooks` controls Claude Code alone.
   */
  exactly?: boolean;
}

/** The agents besides Claude Code whose use shows in this repository (DEC-52). */
export function agentsInUse(root: string): HookAgent[] {
  return HOOK_AGENTS.filter((a) => inUse(root, a));
}

/** The agents besides Claude Code whose hooks can put text in front of the model (DEC-48). */
export const HOOK_AGENTS = ['codex', 'cursor', 'copilot'] as const;
export type HookAgent = (typeof HOOK_AGENTS)[number];

export function runInit(cwd: string, version = 'dev', options: InitOptions = {}): InitResult {
  const root = findRepoRoot(cwd);
  if (root === null) {
    return {
      ok: false,
      alreadyInitialized: false,
      root: null,
      message:
        'kadence lives inside a git repository, and there is none here.\n' +
        'Create one and try again:\n  git init',
      cacheWarnings: [],
      written: [],
      hooks: [],
    };
  }

  const already = existsSync(eventsDir(root));

  mkdirSync(eventsDir(root), { recursive: true });
  const { appended, warnings: cacheWarnings } = ensureGitignore(root);
  const cacheNote = cacheWarnings.map((warning) => `\nWarning: ${warning}`).join('');

  // Never overwrite the README: the user may have added their own rules.
  const readme = join(dataDir(root), 'README.md');
  if (!existsSync(readme)) writeFileSync(readme, agentReadme(version), 'utf8');

  // Two files, not one: AGENTS.md is the cross-tool convention, and Claude Code
  // reads CLAUDE.md instead of it (ADR-009).
  for (const name of INSTRUCTION_FILES) ensureInstructionFile(root, name, version);

  const hooks: HookResult[] = [];
  if (options.hooks !== false) {
    const path = '.claude/settings.json';
    hooks.push({ agent: 'claude', path, ...installSessionHook(root, path) });
  }
  // Plain --no-hooks opts out of everything. A guided selection is independent
  // of whether Claude Code was checked.
  if (options.hooks !== false || options.exactly) {
    hooks.push(...installAgentHooks(root, options.hooksFor ?? [], options.exactly));
  }
  const hookNote = hooks.length > 0
    ? `\n\n${hooks.map((h) => hookMessage(root, h)).join('\n')}` +
      (hooks.length === 1 && !options.exactly
        ? `\nUsing Codex, Cursor or Copilot as well? kadence init --hooks-for codex,cursor,copilot`
        : '')
    : '';

  const toCommit = [
    cacheWarnings.length ? '.kadence/README.md' : '.kadence/',
    ...INSTRUCTION_FILES,
    ...(appended ? ['.gitignore'] : []),
    ...hooks.filter((h) => h.installed).map((h) => h.path),
  ];

  return {
    ok: true,
    alreadyInitialized: already,
    root,
    cacheWarnings,
    written: toCommit,
    hooks,
    message: already
      ? `kadence is already initialised.${cacheNote}` +
        (appended ? '\nReview and commit the new .gitignore entry.' : '') + hookNote
      : `kadence is ready.${cacheNote}\n\n` +
        '  kadence task add "first task"\n' +
        '  kadence decision add "What we chose" --why "Why we chose it" --rejected "What lost: why"\n' +
        '  kadence board\n\n' +
        `Commit ${toCommit.join(', ')} so a teammate's agent finds them.\n` +
        'Files were created but not committed — that call is yours.' +
        hookNote +
        nextForAgent(root),
  };
}

/**
 * The command the hook runs.
 *
 * POSIX sh, because `.claude/settings.json` is committed and a teammate's
 * machine may not have kadence yet. Without the check a missing binary fails
 * every session start with a shell error; with it the agent is told, in one
 * line, what to ask the human. Never `npx`: that would put the network in the
 * path of every session (DEC-12).
 */
export const HOOK_COMMAND =
  'if command -v kadence >/dev/null 2>&1; then kadence prime; else ' +
  "echo 'kadence is not installed on this machine: ask the human to run npm install -g kadence. The team journal is in .kadence/.'; fi";
/**
 * The command the UserPromptSubmit hook runs: search the journal for the
 * prompt and print what it holds, or nothing.
 *
 * Silent where kadence is missing — the session-start hook already says so
 * once, and this one runs on every prompt. `2>/dev/null || true` because exit 2
 * from this hook erases the user's prompt, and a kadence older than the `hook`
 * command answers it with exactly that: a teammate who had not upgraded would
 * lose everything they typed.
 */
export const PROMPT_HOOK_COMMAND =
  'if command -v kadence >/dev/null 2>&1; then kadence hook prompt 2>/dev/null || true; fi';
/**
 * Seconds. The default for this event is 30 and a search takes about 0.1; a
 * hook that is slow for another reason should cost the turn little.
 */
const PROMPT_HOOK_TIMEOUT = 10;

/** Commands earlier versions installed. Still ours: replaced in place, never duplicated. */
const OUR_HOOK_COMMANDS: readonly string[] = ['kadence prime', HOOK_COMMAND];
/**
 * `startup` and not the omitted matcher, which would fire on resume, clear,
 * compact and fork as well — four more copies of the same preamble in one
 * session.
 */
const HOOK_MATCHER = 'startup';

interface HookGroup {
  matcher?: unknown;
  hooks: Record<string, unknown>[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isObjectList(value: unknown): value is Record<string, unknown>[] {
  return Array.isArray(value) && value.every(isObject);
}

/** Check both managed events before either upsert. Other events and hook fields are opaque. */
function canMergeHooks(hooks: Record<string, unknown>, agent: HookAgent | 'claude'): boolean {
  if (agent === 'cursor' || agent === 'copilot') {
    return hooks.sessionStart === undefined || isObjectList(hooks.sessionStart);
  }
  return ['SessionStart', 'UserPromptSubmit'].every((event) => {
    const groups = hooks[event];
    return groups === undefined || (isObjectList(groups) && groups.every((group) => isObjectList(group.hooks)));
  });
}

function hookMessage(root: string, hook: HookResult): string {
  if (hook.installed) return hook.message;
  const name = hook.agent === 'claude' ? join(root, hook.path) : hook.path;
  const label = hook.agent === 'claude' ? 'hooks' : `${hook.agent} hooks`;
  return `${name} ${hook.message}, so the ${label} were not added. Fix it and run:\n  kadence init --hooks`;
}

function nearestAncestorIsDirectory(path: string): boolean {
  for (let parent = dirname(path); ; parent = dirname(parent)) {
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (entry !== undefined) {
      return entry.isDirectory() || (entry.isSymbolicLink() && statSync(parent).isDirectory());
    }
    if (parent === dirname(parent)) return false;
  }
}

function readHookFile(root: string, rel: string, agent: HookAgent | 'claude'):
  | { file: Record<string, unknown>; hooks: Record<string, unknown>; path: string }
  | { warning: string } {
  const path = join(root, rel);
  let file: unknown = {};
  try {
    file = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) return { warning: 'is not valid JSON' };
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return { warning: 'could not be read' };
    // Windows can report ENOENT for a child of a file. Check the nearest
    // existing ancestor before treating missing settings as empty.
    try {
      if (!nearestAncestorIsDirectory(path)) return { warning: 'could not be read' };
    } catch {
      return { warning: 'could not be read' };
    }
  }
  if (!isObject(file)) return { warning: 'has an unsupported root (expected a JSON object)' };
  const hooks = file.hooks === undefined ? {} : file.hooks;
  if (!isObject(hooks) || !canMergeHooks(hooks, agent)) return { warning: 'has an unsupported hooks structure' };
  return { file, hooks, path };
}

/**
 * Adds the SessionStart and UserPromptSubmit hooks to `.claude/settings.json`,
 * keeping everything else.
 *
 * Upsert, not write: hooks of other events, other matchers and other commands
 * all survive, and running this twice leaves one hook. The format was read from
 * the Claude Code documentation rather than remembered.
 */
function installSessionHook(root: string, rel: string): { installed: boolean; message: string } {
  const result = readHookFile(root, rel, 'claude');
  if ('warning' in result) return { installed: false, message: result.warning };

  const { file, hooks, path } = result;
  const said = [upsertSessionHook(hooks, path), upsertPromptHook(hooks, path)];
  if (said.some((s) => s.changed)) {
    file.hooks = hooks;
    writeObject(path, file);
  }
  if (said.every((s) => s.added)) {
    // A first install: one sentence for what happened and what it is for.
    return {
      installed: true,
      message:
        `Added Claude Code hooks to ${path}: prime at session start, and a journal search on each prompt, so the agent sees what is already written down before it greps.\n` +
        `Without them: delete the two kadence entries there; kadence init --no-hooks will not add them back.`,
    };
  }
  return { installed: true, message: said.map((s) => s.message).join('\n') };
}

interface Upsert {
  changed: boolean;
  /** Newly written, as opposed to already there or upgraded in place. */
  added: boolean;
  message: string;
}

function groupsOf(hooks: Record<string, unknown>, event: string): HookGroup[] {
  return (hooks[event] as HookGroup[] | undefined) ?? [];
}

function upsertSessionHook(hooks: Record<string, unknown>, path: string): Upsert {
  const sessionStart = groupsOf(hooks, 'SessionStart');
  const ours = sessionStart.flatMap((group) =>
    group.hooks.filter(
      (entry) => typeof entry.command === 'string' && OUR_HOOK_COMMANDS.includes(entry.command),
    ),
  );
  if (ours.some((entry) => entry.command === HOOK_COMMAND)) {
    return { changed: false, added: false, message: `The SessionStart hook is already in ${path}.` };
  }
  if (ours.length > 0) {
    // An older hook of ours: upgrade it where it stands, keeping its neighbours
    // and their order.
    for (const entry of ours) entry.command = HOOK_COMMAND;
    return {
      changed: true,
      added: false,
      message: `Updated the SessionStart hook in ${path}: it now prints an install hint where kadence is missing.`,
    };
  }

  let group = sessionStart.find((g) => g.matcher === HOOK_MATCHER);
  if (group === undefined) {
    group = { matcher: HOOK_MATCHER, hooks: [] };
    sessionStart.push(group);
  }
  group.hooks.push({ type: 'command', command: HOOK_COMMAND, timeout: 60 });
  hooks['SessionStart'] = sessionStart;
  return {
    changed: true,
    added: true,
    message: `Added a SessionStart hook to ${path}: every session now starts with \`kadence prime\`.`,
  };
}

/**
 * UserPromptSubmit takes no matcher — it fires on every prompt — so ours is a
 * group of its own, after whatever was there.
 */
function upsertPromptHook(hooks: Record<string, unknown>, path: string): Upsert {
  const groups = groupsOf(hooks, 'UserPromptSubmit');
  const present = groups.some((g) => g.hooks.some((e) => e.command === PROMPT_HOOK_COMMAND));
  if (present) return { changed: false, added: false, message: `The prompt hook is already in ${path}.` };

  groups.push({ hooks: [{ type: 'command', command: PROMPT_HOOK_COMMAND, timeout: PROMPT_HOOK_TIMEOUT }] });
  hooks['UserPromptSubmit'] = groups;
  return {
    changed: true,
    added: true,
    message: `Added a prompt hook to ${path}: each prompt is searched in the journal first, and what it holds is shown to the agent.`,
  };
}

/**
 * What the Cursor and Copilot session hooks print where kadence is not
 * installed: still the JSON each reads, so the agent hears it once.
 */
const MISSING = 'kadence is not installed on this machine: ask the human to run npm install -g kadence. The team journal is in .kadence/.';

/** Cursor's sessionStart: context only as `{"additional_context": …}` on stdout. */
export const CURSOR_SESSION_COMMAND =
  'if command -v kadence >/dev/null 2>&1; then kadence hook cursor-session; else ' +
  `echo '${JSON.stringify({ additional_context: MISSING })}'; fi`;
/** Copilot's sessionStart: context only as `{"additionalContext": …}` on stdout. */
export const COPILOT_SESSION_COMMAND =
  'if command -v kadence >/dev/null 2>&1; then kadence hook copilot-session; else ' +
  `echo '${JSON.stringify({ additionalContext: MISSING })}'; fi`;

/**
 * Where each agent's use shows in a repository. A directory of its own, or for
 * Copilot the instruction file it reads; `.github/` alone means GitHub.
 */
function inUse(root: string, agent: HookAgent): boolean {
  switch (agent) {
    case 'codex':
      return existsSync(join(root, '.codex'));
    case 'cursor':
      return existsSync(join(root, '.cursor'));
    case 'copilot':
      return existsSync(join(root, '.github', 'hooks')) || existsSync(join(root, '.github', 'copilot-instructions.md'));
  }
}

function writeObject(path: string, value: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

/**
 * Hooks for Codex, Cursor and Copilot (KAD-71, DEC-48): the same upsert rules
 * as `.claude/settings.json` — every other hook kept, ours once, and a file
 * that does not parse never rewritten.
 */
function installAgentHooks(
  root: string,
  named: readonly HookAgent[],
  exactly = false,
): HookResult[] {
  const results: HookResult[] = [];
  for (const agent of HOOK_AGENTS) {
    if (!named.includes(agent) && (exactly || !inUse(root, agent))) continue;
    const rel = agent === 'codex' ? '.codex/hooks.json' : agent === 'cursor' ? '.cursor/hooks.json' : '.github/hooks/kadence.json';
    const result = readHookFile(root, rel, agent);
    if ('warning' in result) {
      results.push({ agent, path: rel, installed: false, message: result.warning });
      continue;
    }
    const { file, hooks, path } = result;
    let changed = false;
    if (agent === 'codex') {
      // Codex reads Claude Code's own shape, and the same two commands.
      changed = [upsertSessionHook(hooks, rel), upsertPromptHook(hooks, rel)].some((u) => u.changed);
    } else {
      const event = 'sessionStart';
      const list = (hooks[event] as Record<string, unknown>[] | undefined) ?? [];
      const ours = agent === 'cursor' ? 'kadence hook cursor-session' : 'kadence hook copilot-session';
      const field = agent === 'cursor' ? 'command' : 'bash';
      if (!list.some((e) => typeof e[field] === 'string' && (e[field] as string).includes(ours))) {
        list.push(
          agent === 'cursor'
            ? { command: CURSOR_SESSION_COMMAND, timeout: 60 }
            : { type: 'command', bash: COPILOT_SESSION_COMMAND, timeoutSec: 60 },
        );
        hooks[event] = list;
        changed = true;
      }
      if (file['version'] === undefined) file['version'] = 1;
    }
    if (!changed) {
      results.push({ agent, path: rel, installed: true, message: `The ${agent} hooks are already in ${rel}.` });
      continue;
    }
    file['hooks'] = hooks;
    writeObject(path, file);
    const message =
      agent === 'codex'
        ? `Added Codex hooks to ${rel}: prime at session start and a journal search on each prompt. Codex asks you to trust a project's hooks before it runs them.`
        : agent === 'cursor'
          ? `Added a Cursor sessionStart hook to ${rel}: prime arrives at the start of each session. Cursor cannot add context on each prompt, so search stays in AGENTS.md.`
          : `Added a Copilot sessionStart hook to ${rel}: prime arrives at the start of each session (Copilot CLI and cloud agent; POSIX shell).`;
    results.push({ agent, path: rel, installed: true, message });
  }
  return results;
}

// Another copy of a root rule helps only if Git says a root negation
// won. A nested override still wins after an append. On probe failure,
// leave the file alone and retain the exposed-cache warning.
function rootNegationWins(root: string): boolean {
  const result = spawnSync('git', ['check-ignore', '--no-index', '-v', '-z', '--stdin'], {
    cwd: root,
    encoding: 'utf8',
    input: `${CACHE_GIT_PATH}\0`,
  });
  if (result.error || result.status !== 0) return false;
  const [source, , pattern, path] = result.stdout.split('\0');
  return source === '.gitignore' && path === CACHE_GIT_PATH && pattern?.startsWith('!') === true;
}

// Git ignores symlinked .gitignore files. Never append through one.
function appendCacheRule(root: string): boolean {
  const path = join(root, '.gitignore');
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && !file.isFile()) return false;
  const content = file ? readFileSync(path, 'utf8') : '';

  const hasEntry = content.split(/\r?\n/).some((line) => {
    // Git strips unescaped trailing ASCII spaces. Tabs are literal.
    const rule = line.replace(/ +$/, '');
    return rule === CACHE_GIT_PATH || rule === `/${CACHE_GIT_PATH}`;
  });
  if (hasEntry && !rootNegationWins(root)) return false;

  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const prefix = content && !content.endsWith('\n') ? eol : '';
  appendFileSync(path, `${prefix}${CACHE_GIT_PATH}${eol}`, 'utf8');
  return true;
}

export const CACHE_WARNINGS = {
  tracked: `${CACHE_GIT_PATH} is tracked. Review staged changes and run kadence doctor before committing.`,
  unknown: `Could not verify ${CACHE_GIT_PATH}. Run kadence doctor before staging files.`,
  exposed: `${CACHE_GIT_PATH} is not ignored. Check .gitignore and .kadence/.gitignore for overrides before staging files.`,
} as const;

/** An ignore rule protects future additions but cannot untrack an existing cache. */
function ensureGitignore(root: string): { appended: boolean; warnings: string[] } {
  const status = cacheGitStatus(root);
  const warnings: string[] = [];
  let appended = false;
  if (status === 'ignored') return { appended, warnings };
  if (status === 'tracked') {
    warnings.push(CACHE_WARNINGS.tracked);
  }

  let ignored = status === 'tracked' ? isCacheIgnored(root) : status === 'unknown' ? null : false;
  if (ignored === false) {
    try {
      appended = appendCacheRule(root);
    } catch {
      warnings.push('Could not update .gitignore. Check its permissions.');
    }
    if (appended) ignored = isCacheIgnored(root);
  }
  if (ignored === null) {
    warnings.push(CACHE_WARNINGS.unknown);
  } else if (!ignored) {
    warnings.push(CACHE_WARNINGS.exposed);
  }
  return { appended, warnings };
}

/** Extends an instruction file without touching what a human wrote. */
function ensureInstructionFile(root: string, name: string, version: string): void {
  const path = join(root, name);
  const existing = existsSync(path) ? readFileSync(path, 'utf8') : null;
  const next = upsertAgentsSection(existing, version);
  if (next !== existing) writeFileSync(path, next, 'utf8');
}
