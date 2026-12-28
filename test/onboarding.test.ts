import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runGuidedInit } from '../src/cli/onboarding.js';
import { runInit } from '../src/cli/commands/init.js';
import { runDecisionAdd } from '../src/cli/commands/decision.js';
import { loadState } from '../src/cli/commands/task.js';
import { visible } from '../src/cli/prompts.js';

/**
 * The guided `kadence init`, every case the prototype recorded (KAD-89):
 * A1 one decision by hand · A2 ADRs · A3 customize · A4 not now, and Ctrl-C
 * halfway · A5 init again as a checkup.
 *
 * Driven through a fake terminal with the bytes a real one sends. Each key is
 * sent only once a prompt is listening — keys sent between two prompts would
 * be lost, which is also what would happen to a person typing ahead.
 */

const DOWN = '\x1b[B';
const ENTER = '\r';
const SPACE = ' ';
const CTRL_C = '\x03';

let dir: string;
const env = { ...process.env, NO_COLOR: '1', KADENCE_SOURCE: undefined } as NodeJS.ProcessEnv;
delete env['KADENCE_SOURCE'];

function repo(withAdrs = false): void {
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'lead@acme.dev'], { cwd: dir });
  const empty = join(dir, 'empty-excludes');
  writeFileSync(empty, '');
  execFileSync('git', ['config', 'core.excludesFile', empty], { cwd: dir });
  mkdirSync(join(dir, '.claude'));
  writeFileSync(join(dir, '.claude', 'settings.json'), '{}');
  if (!withAdrs) return;
  mkdirSync(join(dir, '.cursor'));
  mkdirSync(join(dir, 'docs', 'adr'), { recursive: true });
  const adr = (file: string, title: string, options: string[], chosen: string, because: string) =>
    writeFileSync(
      join(dir, 'docs', 'adr', file),
      `# ${title}\n\n## Considered Options\n\n${options.map((o) => `- ${o}`).join('\n')}\n\n## Decision Outcome\n\nChosen option: "${chosen}", because ${because}.\n`,
    );
  adr('0001-postgres.md', 'Postgres for orders', ['Postgres', 'MongoDB', 'MySQL'], 'Postgres', 'orders and stock change in one transaction');
  adr('0002-rest.md', 'REST, not GraphQL', ['REST', 'GraphQL'], 'REST', 'there is one client');
  adr('0003-fly.md', 'Deploy on Fly.io', ['Fly.io', 'Kubernetes on GKE'], 'Fly.io', 'regions close to users without a cluster');
}

let columns = 120;
async function guided(...keys: string[]): Promise<{ code: number; screen: string }> {
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: () => undefined });
  const output = Object.assign(new PassThrough(), { columns });
  let screen = '';
  output.on('data', (d) => (screen += String(d)));
  const run = runGuidedInit({ io: { input, output }, cwd: dir, env, version: 'test', color: false, pause: async () => {} });
  const tick = () => new Promise((r) => setTimeout(r, 5));
  for (const key of keys) {
    for (let i = 0; i < 400 && input.listenerCount('keypress') === 0; i++) await tick();
    input.write(key);
    await tick();
  }
  const code = await run;
  return { code, screen: visible(screen) };
}

const decisions = () => loadState(dir).state.decisions;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-onboarding-'));
  columns = 120;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('A1 · a person, no ADRs', () => {
  it('sets up with the recommended choices, records one decision, and shows the real hook catching it', async () => {
    repo();
    const { code, screen } = await guided(ENTER, 'Postgres, not MongoDB', ENTER, 'orders and stock change in one transaction', ENTER, 'MongoDB', ENTER);

    expect(code).toBe(0);
    expect(screen).toContain('Found in this repository');
    expect(screen).toContain('✔ Claude Code  (detected)');
    expect(screen).toContain('◇  How do you want to set it up?\n│  Recommended');
    expect(screen).toContain('DEC-1  Postgres, not MongoDB  · ruled out MongoDB');
    expect(screen).toContain('“should we switch to MongoDB?”');
    expect(screen).toContain('rejected this before: “MongoDB”');
    expect(screen).toContain('Bring in a teammate');
    expect(screen).toContain('git add .kadence/ AGENTS.md CLAUDE.md .gitignore .claude/settings.json');

    const [d] = decisions();
    expect(d).toMatchObject({ title: 'Postgres, not MongoDB', why: 'orders and stock change in one transaction', rejected: 'MongoDB', source: 'human' });
  });

  it('writes nothing about a decision when the person leaves the first question empty', async () => {
    repo();
    const { code, screen } = await guided(ENTER, ENTER);
    expect(code).toBe(0);
    expect(decisions()).toEqual([]);
    expect(screen).not.toContain('Tomorrow, a teammate asks');
    expect(screen).toContain('kadence is set up');
  });
});

describe('the recommended setup', () => {
  it('warns about a tracked cache before offering narrow staging advice', async () => {
    repo();
    mkdirSync(join(dir, '.kadence'));
    writeFileSync(join(dir, '.kadence/state.json'), '{}');
    execFileSync('git', ['add', '-f', '--', '.kadence/state.json'], { cwd: dir });

    const { code, screen } = await guided(ENTER, ENTER);
    expect(code).toBe(0);
    expect(screen).toMatch(/state\.json.*tracked/i);
    expect(screen).toContain('kadence doctor');
    expect(screen).not.toMatch(/git add .*\.kadence\/(?:\s|$)/m);
    expect(screen).toMatch(/git add .*\.gitignore/);
    expect(screen).toContain('git diff --cached');
    expect(screen).not.toContain('git commit -m');
  });

  it('shows the nested override and stages only journal files when a decision is added', async () => {
    repo();
    mkdirSync(join(dir, '.kadence'));
    writeFileSync(join(dir, '.kadence/.gitignore'), '!state.json\n');
    const { code, screen } = await guided(ENTER, 'Choose Postgres', ENTER, 'transactions', ENTER, 'MongoDB', ENTER);
    expect(code).toBe(0);
    expect(screen).toMatch(/state\.json.*not ignored/i);
    expect(screen).toContain('.kadence/.gitignore');
    expect(screen).not.toMatch(/git add .*\.kadence\/(?:\s|$)/m);
    expect(screen).toMatch(/git add .*\.kadence\/events\//);
  });

  it('warns for each skipped hook file and only marks installed hooks for commit', async () => {
    repo();
    const claude = '  {"hooks":{"SessionStart":[{"hooks":[{"command":"kadence prime"}]}],"UserPromptSubmit":{}}}\n';
    writeFileSync(join(dir, '.claude/settings.json'), claude);
    mkdirSync(join(dir, '.cursor'));
    writeFileSync(join(dir, '.cursor/hooks.json'), '{');
    mkdirSync(join(dir, '.codex'));

    const { code, screen } = await guided(ENTER, ENTER);
    expect(code).toBe(0);
    expect(screen).not.toContain('Claude Code hooks');
    expect(screen).not.toContain('Cursor hooks');
    expect(screen).toContain('Codex hooks');
    expect(screen.replaceAll('\\', '/')).toMatch(/\.claude\/settings\.json.*unsupported/i);
    expect(screen).toMatch(/\.cursor\/hooks\.json.*not valid JSON/i);
    expect(screen.match(/kadence init --hooks\b/g)).toHaveLength(2);
    expect(screen.match(/git add .+/)?.[0]).toBe('git add .kadence/ AGENTS.md CLAUDE.md .gitignore .codex/hooks.json');
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toBe(claude);
    expect(readFileSync(join(dir, '.cursor/hooks.json'), 'utf8')).toBe('{');
    expect(existsSync(join(dir, '.codex/hooks.json'))).toBe(true);
  });

  it('does not promise automatic context or tell someone to remove hooks when all were skipped', async () => {
    repo();
    writeFileSync(join(dir, '.claude/settings.json'), '{"hooks":null}');
    const { code, screen } = await guided(ENTER, 'Choose Postgres', ENTER, 'transactions', ENTER, 'MongoDB', ENTER);
    expect(screen).not.toContain('Tomorrow, a teammate asks');
    expect(code).toBe(0);
    expect(screen).toContain('kadence init --hooks');
    expect(screen).not.toContain('reads what we decided on its own');
    expect(screen).not.toContain('hook entries');
    expect(screen.match(/git add .+/)?.[0]).toBe('git add .kadence/ AGENTS.md CLAUDE.md .gitignore');
  });

  it('always includes Claude Code, as plain init does, even where only other agents show', async () => {
    // Found re-taking the site's screenshot: .codex and .cursor but no .claude
    // made "Recommended" mean Cursor and Codex only, and wrote no Claude Code
    // hooks — while plain `kadence init` writes them by default (DEC-35).
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['config', 'user.email', 'lead@acme.dev'], { cwd: dir });
    mkdirSync(join(dir, '.codex'));
    mkdirSync(join(dir, '.cursor'));

    const { code, screen } = await guided(ENTER, ENTER);

    expect(code).toBe(0);
    expect(screen).toContain('✔ Cursor, Codex  (detected)');
    expect(screen).toContain('hooks for Claude Code, Cursor, Codex');
    expect(existsSync(join(dir, '.claude', 'settings.json'))).toBe(true);
    expect(existsSync(join(dir, '.codex', 'hooks.json'))).toBe(true);
    expect(existsSync(join(dir, '.cursor', 'hooks.json'))).toBe(true);
  });
});

describe('A2 · a person, a repository with ADRs', () => {
  it('offers every ADR, records each with its link, and shows the hook on one of them', async () => {
    repo(true);
    const { code, screen } = await guided(ENTER, ENTER);

    expect(code).toBe(0);
    expect(screen).toContain('✔ 3 in docs/adr/');
    expect(screen).toContain('✔ Claude Code, Cursor  (detected)');
    expect(screen).toContain('Bring these 3 ADRs in as decisions?');
    expect(screen).toContain('DEC-1  Postgres for orders  · ruled out MongoDB, MySQL');
    expect(screen).toContain('rejected this before');
    expect(decisions().map((d) => [d.title, d.docs])).toEqual([
      ['Postgres for orders', ['docs/adr/0001-postgres.md']],
      ['REST, not GraphQL', ['docs/adr/0002-rest.md']],
      ['Deploy on Fly.io', ['docs/adr/0003-fly.md']],
    ]);
    expect(decisions()[0]!.why).toBe('orders and stock change in one transaction');
  });

  it('records only the ADRs left checked', async () => {
    repo(true);
    await guided(ENTER, DOWN, SPACE, ENTER);
    expect(decisions().map((d) => d.title)).toEqual(['Postgres for orders', 'Deploy on Fly.io']);
  });
});

describe('A3 · a person who customizes', () => {
  it('installs Codex alone when Claude Code is unchecked', async () => {
    repo();
    mkdirSync(join(dir, '.codex'));
    const { code, screen } = await guided(DOWN, ENTER, SPACE, ENTER, ENTER, ENTER, ENTER);
    expect(code).toBe(0);
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toBe('{}');
    expect(existsSync(join(dir, '.codex/hooks.json'))).toBe(true);
    expect(screen).toContain('Codex hooks');
    expect(screen).not.toContain('Claude Code hooks');
    expect(screen.match(/git add .+/)?.[0]).toBe('git add .kadence/ AGENTS.md CLAUDE.md .gitignore .codex/hooks.json');
  });

  it('explains that retrying a skipped custom selection uses default agents', async () => {
    repo();
    mkdirSync(join(dir, '.codex'));
    writeFileSync(join(dir, '.codex/hooks.json'), '{"hooks":[] }');
    const { code, screen } = await guided(DOWN, ENTER, SPACE, ENTER, ENTER, ENTER, ENTER);
    expect(code).toBe(0);
    expect(screen).toContain('kadence init --hooks');
    expect(screen).toMatch(/Claude Code and detected agents/);
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toBe('{}');
  });

  it('writes hooks for exactly the agents chosen, and the columns and definition of done picked', async () => {
    repo(true);
    // Customize · agents: uncheck Cursor, check Codex · columns: todo → doing → done ·
    // definition of done: for code · then import no ADR.
    const { code, screen } = await guided(
      DOWN, ENTER,
      DOWN, SPACE, DOWN, SPACE, ENTER,
      DOWN, ENTER,
      DOWN, ENTER,
      SPACE, DOWN, SPACE, DOWN, SPACE, ENTER,
    );

    expect(code).toBe(0);
    expect(screen).toContain('◇  Which agents work in this repository?\n│  Claude Code, Codex');
    expect(existsSync(join(dir, '.codex', 'hooks.json'))).toBe(true);
    expect(existsSync(join(dir, '.cursor', 'hooks.json'))).toBe(false);
    const state = loadState(dir).state;
    expect(state.statuses).toEqual(['todo', 'doing', 'done']);
    expect(state.dod).toEqual(['tests green', 'typecheck clean']);
    expect(state.decisions).toEqual([]);
  });
});

describe('A4 · a person who says not now, or stops halfway', () => {
  it('writes nothing on Not now', async () => {
    repo();
    const { code, screen } = await guided(DOWN, DOWN, ENTER);
    expect(code).toBe(0);
    expect(screen).toContain('Not now — nothing was written.');
    expect(existsSync(join(dir, '.kadence'))).toBe(false);
  });

  it('keeps what is written on Ctrl-C and says so, with the cursor shown again', async () => {
    repo();
    const input = await guided(ENTER, 'Postgres, not Mon', CTRL_C);
    expect(input.code).toBe(130);
    expect(input.screen).toContain('■  What did your team already decide?');
    expect(input.screen).toContain('What is already written stays');
    expect(input.screen).toContain('Run kadence init again to pick up where you left off.');
    expect(existsSync(join(dir, '.kadence', 'events'))).toBe(true);
    expect(decisions()).toEqual([]);
  });

  it('says nothing was written when stopped at the first question', async () => {
    repo();
    const { code, screen } = await guided(CTRL_C);
    expect(code).toBe(130);
    expect(screen).toContain('Stopped — nothing was written.');
    expect(existsSync(join(dir, '.kadence'))).toBe(false);
  });
});

describe('A5 · init again, as a checkup', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['tracked', /state\.json.*tracked/i],
    ['exposed', /state\.json.*not ignored/i],
    ['unknown', /could not verify.*state\.json/i],
  ] as const)('warns when the cache is %s without recommending a commit after ADR import', async (status, warning) => {
    repo(true);
    runInit(dir, 'test');
    const ignore = join(dir, '.gitignore');
    if (status === 'tracked') {
      writeFileSync(join(dir, '.kadence/state.json'), 'staged cache');
      execFileSync('git', ['add', '-f', '--', '.kadence/state.json'], { cwd: dir });
    } else if (status === 'exposed') {
      writeFileSync(ignore, '!.kadence/state.json\n');
    } else {
      const index = join(dir, 'broken-index');
      writeFileSync(index, 'truncated');
      vi.stubEnv('GIT_INDEX_FILE', index);
    }
    const rules = readFileSync(ignore, 'utf8');

    const { code, screen } = await guided(ENTER);
    expect(code).toBe(0);
    expect(screen).toMatch(warning);
    expect(screen).toContain('git add .kadence/events/');
    expect(screen).toContain('git diff --cached');
    expect(screen).not.toContain('git commit -m');
    expect(readFileSync(ignore, 'utf8')).toBe(rules);
    if (status === 'tracked') {
      const staged = execFileSync('git', ['show', ':.kadence/state.json'], { cwd: dir, encoding: 'utf8' });
      expect(staged).toBe('staged cache');
    }
  });

  it('reports agent detection without assuming hook installation or writing settings', async () => {
    repo();
    mkdirSync(join(dir, '.cursor'));
    writeFileSync(join(dir, '.claude/settings.json'), '{"hooks":null}');
    runInit(dir, 'test', { hooks: false });

    const { code, screen } = await guided();
    expect(code).toBe(0);
    expect(screen).toContain('Claude Code, Cursor');
    expect(screen).not.toContain('read it at session start');
    expect(screen).not.toContain('reads what we decided on its own');
    expect(readFileSync(join(dir, '.claude/settings.json'), 'utf8')).toBe('{"hooks":null}');
    expect(existsSync(join(dir, '.cursor/hooks.json'))).toBe(false);
  });

  it('says what is in place and offers the ADRs not in the journal yet', async () => {
    repo(true);
    runInit(dir, 'test');
    runDecisionAdd(dir, env, 'Postgres for orders', { why: 'transactions', docs: ['docs/adr/0001-postgres.md'] });

    const { code, screen } = await guided(ENTER);

    expect(code).toBe(0);
    expect(screen).toContain('This repository already keeps a journal.');
    expect(screen).toContain('2 of 3 not in the journal yet');
    expect(screen).toContain('only you have written to it');
    expect(screen).toContain('git add .kadence/events/');
    expect(screen).toContain('git commit -m "Record our ADRs as decisions"');
    expect(decisions().map((d) => d.title)).toEqual(['Postgres for orders', 'REST, not GraphQL', 'Deploy on Fly.io']);
  });

  it('has nothing to offer when everything is in place', async () => {
    repo();
    runInit(dir, 'test');
    const { code, screen } = await guided();
    expect(code).toBe(0);
    expect(screen).toContain('none found');
    expect(screen).not.toContain('kadence is set up');
    expect(readFileSync(join(dir, 'AGENTS.md'), 'utf8')).toContain('kadence');
  });
});

describe('the width of the terminal', () => {
  it('never prints an empty git add command on a narrow terminal', async () => {
    repo();
    columns = 20;
    const { screen } = await guided(ENTER, ENTER);
    expect(screen).not.toMatch(/git add\s*$/m);
    expect(screen).toContain('git add .gitignore');
  });

  it('keeps every line of the setup inside an 80-column terminal', async () => {
    // The outro's Undo line wrapped mid-word in a 107-column terminal
    // ("hook e / ntries") — seen in the hero recording, not in the suite.
    repo();
    columns = 80;
    const { code, screen } = await guided(ENTER, ENTER);
    expect(code).toBe(0);
    const lines = screen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split('\n');
    for (const line of lines) expect(line.length, line).toBeLessThanOrEqual(80);
    expect(screen).toContain('hook entries');
  });
});
