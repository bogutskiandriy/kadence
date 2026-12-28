import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findRepoRoot, getActorEmail } from '../src/core/git.js';
import { runInit } from '../src/cli/commands/init.js';
import { runTaskAdd } from '../src/cli/commands/task.js';

let dir: string;

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'pipe' });
}

function isolateExcludes(): void {
  const empty = join(dir, 'empty-excludes');
  writeFileSync(empty, '');
  git(dir, 'config', 'core.excludesFile', empty);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-init-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('findRepoRoot', () => {
  it('returns null outside a git repository', () => {
    expect(findRepoRoot(dir)).toBeNull();
  });

  it('finds the root from a nested folder', () => {
    git(dir, 'init', '-q');
    const nested = join(dir, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    // realpath: on macOS /var is a symlink to /private/var
    expect(findRepoRoot(nested)).toBe(findRepoRoot(dir));
  });
});

describe('getActorEmail', () => {
  it('does not throw when user.email is configured nowhere', () => {
    // The local config is empty, but a developer machine may have a global one —
    // so check the contract, not a specific value: a string or null, never a throw.
    git(dir, 'init', '-q');
    const email = getActorEmail(dir);
    expect(email === null || typeof email === 'string').toBe(true);
  });

  it('returns the configured email', () => {
    git(dir, 'init', '-q');
    git(dir, 'config', 'user.email', 'tester@example.com');
    expect(getActorEmail(dir)).toBe('tester@example.com');
  });
});

describe('init cache protection', () => {
  const cache = '.kadence/state.json';
  beforeEach(() => {
    git(dir, 'init', '-q');
    isolateExcludes();
    mkdirSync(join(dir, '.kadence'));
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each([
    ['# .kadence/state.json\n', '\n'],
    ['.kadence/state.json\t\n', '\n'],
    ['.kadence/state.json\r\n!.kadence/state.json', '\r\n'],
  ])('repairs ineffective rules once from a subdirectory and preserves line endings %j', (rules, eol) => {
    const ignore = join(dir, '.gitignore');
    writeFileSync(ignore, rules);
    const result = runInit(join(dir, '.kadence'));
    expect(result.message).toMatch(/Commit .*\.gitignore/);
    expect(result.written).toContain('.gitignore');
    git(dir, 'check-ignore', '--quiet', '--', cache);
    expect(runInit(dir).written).not.toContain('.gitignore');
    expect(readFileSync(ignore, 'utf8')).toBe(rules + (rules.endsWith('\n') ? '' : eol) + cache + eol);
  });

  it('leaves a working glob alone and omits the unchanged file from commit advice', () => {
    const rules = '/.kadence/*.json\n';
    writeFileSync(join(dir, '.gitignore'), rules);
    expect(runInit(dir).written).not.toContain('.gitignore');
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe(rules);
  });

  it('calls out a newly repaired .gitignore on repeat setup', () => {
    runInit(dir);
    writeFileSync(join(dir, '.gitignore'), '# .kadence/state.json\n');
    expect(runInit(dir).message).toMatch(/commit.*\.gitignore/i);
    git(dir, 'check-ignore', '--quiet', '--', cache);
  });

  it('warns on each run when a nested rule wins without editing it or repeating the root entry', () => {
    const nested = join(dir, '.kadence/.gitignore');
    writeFileSync(nested, '!state.json\n');
    for (let i = 0; i < 2; i++) {
      const r = runInit(dir, 'test', { hooks: false });
      expect(r.ok).toBe(true);
      expect(r.written).not.toContain('.kadence/');
      expect(r.message).toMatch(/state\.json.*not ignored/i);
      expect(r.message).toContain('.kadence/.gitignore');
      expect(r.message).not.toMatch(/Commit \.kadence\/,/);
    }
    expect(readFileSync(nested, 'utf8')).toBe('!state.json\n');
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe('.kadence/state.json\n');
  });

  it.each([
    '/.kadence/state.json\n# tools\nnode_modules/\n',
    '.kadence/state.json\n!keep.txt\n',
  ])('does not reappend a root rule when a nested override wins over %j', (rules) => {
    writeFileSync(join(dir, '.gitignore'), rules);
    writeFileSync(join(dir, '.kadence/.gitignore'), '!state.json\n');
    const result = runInit(dir);
    expect(result.written).not.toContain('.gitignore');
    expect(result.message).toMatch(/state\.json.*not ignored/i);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toBe(rules);
  });

  it('protects a tracked cache for future untracking but never changes the index or claims safety', () => {
    writeFileSync(join(dir, cache), 'staged');
    git(dir, 'add', '-f', '--', cache);
    writeFileSync(join(dir, cache), 'local');
    for (let i = 0; i < 2; i++) {
      const r = runInit(dir);
      expect(r.written).not.toContain('.kadence/');
      expect(r.message).toMatch(/state\.json.*tracked/i);
      expect(r.message).toContain('kadence doctor');
      git(dir, 'check-ignore', '--no-index', '--quiet', '--', cache);
    }
    expect(execFileSync('git', ['show', ':' + cache], { cwd: dir, encoding: 'utf8' })).toBe('staged');
    expect(readFileSync(join(dir, cache), 'utf8')).toBe('local');
  });

  it('warns without trusting an ignore pattern when the index cannot be read', () => {
    const index = join(dir, 'broken-index');
    writeFileSync(index, 'truncated');
    vi.stubEnv('GIT_INDEX_FILE', index);
    writeFileSync(join(dir, '.gitignore'), '.kadence/state.json\n');
    const r = runInit(dir);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/could not verify.*state\.json/i);
    expect(r.message).toContain('kadence doctor');
    expect(r.written).not.toContain('.kadence/');
  });

  it.skipIf(process.platform === 'win32')('does not follow a symlink when trying to protect the cache', () => {
    const other = join(dir, 'other');
    writeFileSync(other, 'leave alone\n');
    symlinkSync(other, join(dir, '.gitignore'));
    const r = runInit(dir);
    expect(readFileSync(other, 'utf8')).toBe('leave alone\n');
    expect(r.message).toMatch(/state\.json.*not ignored/i);
    expect(r.written).not.toContain('.gitignore');
  });
});

describe('runInit', () => {
  beforeEach(() => {
    git(dir, 'init', '-q');
    isolateExcludes();
    git(dir, 'config', 'user.email', 'tester@example.com');
  });

  it('refuses to run outside a git repository', () => {
    const outside = mkdtempSync(join(tmpdir(), 'kadence-outside-'));
    const r = runInit(outside);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/git repository/i);
    rmSync(outside, { recursive: true, force: true });
  });

  it('creates the events folder', () => {
    expect(runInit(dir).ok).toBe(true);
    expect(existsSync(join(dir, '.kadence', 'events'))).toBe(true);
  });

  it('appends state.json to .gitignore', () => {
    runInit(dir);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('.kadence/state.json');
  });

  it('does not duplicate the .gitignore entry on a repeat run', () => {
    runInit(dir);
    runInit(dir);
    const gi = readFileSync(join(dir, '.gitignore'), 'utf8');
    expect(gi.split('.kadence/state.json').length - 1).toBe(1);
  });

  it('preserves existing .gitignore content', () => {
    writeFileSync(join(dir, '.gitignore'), 'node_modules/\n');
    runInit(dir);
    expect(readFileSync(join(dir, '.gitignore'), 'utf8')).toContain('node_modules/');
  });

  it('creates the agent README', () => {
    runInit(dir);
    expect(existsSync(join(dir, '.kadence', 'README.md'))).toBe(true);
  });

  it('destroys nothing on a repeat run', () => {
    runInit(dir);
    writeFileSync(join(dir, '.kadence', 'events', 'marker'), 'data');
    const r = runInit(dir);
    expect(r.ok).toBe(true);
    expect(r.alreadyInitialized).toBe(true);
    expect(existsSync(join(dir, '.kadence', 'events', 'marker'))).toBe(true);
  });

  it('works when the events folder vanished after checkout — no repeat init needed', () => {
    // Regression: git does not version empty directories, so .kadence/events/
    // disappears when switching to a branch without events. The CLI used to
    // refuse to work on a perfectly functional repository.
    runInit(dir);
    rmSync(join(dir, '.kadence', 'events'), { recursive: true, force: true });

    const r = runTaskAdd(dir, {} as NodeJS.ProcessEnv, 'Task after checkout');
    expect(r.ok).toBe(true);
    expect(existsSync(join(dir, '.kadence', 'events'))).toBe(true);
  });

  it('does NOT create a commit — that call belongs to the human', () => {
    runInit(dir);
    const status = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' });
    expect(status.trim().length).toBeGreaterThan(0);
  });
});
