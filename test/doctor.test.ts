import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, mkdirSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { cacheGitStatus, isCacheIgnored } from '../src/cli/cache-git.js';

const CLI = resolve('dist/cli.js');
let dir: string;

function run(args: string[], cwd = dir, env = process.env): { stdout: string; stderr: string; code: number } {
  const r = spawnSync('node', [CLI, ...args], { cwd, env, encoding: 'utf8' });
  return { stdout: r.stdout, stderr: r.stderr, code: r.status ?? -1 };
}

/* eslint-disable @typescript-eslint/no-explicit-any */
function doctor(cwd = dir, env = process.env): { code: number; body: any; stderr: string } {
  const r = run(['doctor', '--json'], cwd, env);
  return { code: r.code, body: JSON.parse(r.stdout), stderr: r.stderr };
}

/** Every event file and its bytes, so a test can prove none was touched. */
function journalFiles(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else out[full] = readFileSync(full, 'utf8');
    }
  };
  walk(join(dir, '.kadence', 'events'));
  return out;
}

const cache = (): string => join(dir, '.kadence', 'state.json');

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-doctor-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
  const excludes = join(dir, 'empty-excludes');
  writeFileSync(excludes, '');
  execFileSync('git', ['config', 'core.excludesFile', excludes], { cwd: dir });
  run(['init']);
  run(['task', 'add', 'Write the parser']);
  run(['task', 'add', 'Ship it']);
  run(['task', 'move', 'KAD-1', 'in_progress']);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('kadence doctor (G5)', () => {
  it('reports a healthy journal and exits 0', () => {
    const { code, body } = doctor();

    expect(code).toBe(0);
    expect(body.ok).toBe(true);
    expect(body.schema).toBe('kadence/v1');
    expect(body.events).toMatchObject({ systemic: false, systemicThreshold: 0.2, newerVersion: 0 });
    expect(body.cache).toMatchObject({ git: 'ignored', gitHint: null, written: true });
    expect(body.events.total).toBe(Object.keys(journalFiles()).length);
    expect(body.events.damaged).toEqual([]);
  });

  it('uses effective ignore rules at the worktree root even when invoked below it', () => {
    const nested = join(dir, 'src');
    mkdirSync(nested);
    writeFileSync(join(dir, '.gitignore'), '/.kadence/*.json\n');
    expect(doctor(nested).body.cache).toMatchObject({ git: 'ignored', gitHint: null });
    expect(run(['doctor'], nested).stdout).toMatch(/state\.json.*ignored/i);
  });

  it.each(['# .kadence/state.json\n', '.kadence/state.json\n!.kadence/state.json\n'])(
    'warns about exposure without changing ineffective rules %j',
    (rules) => {
      const ignore = join(dir, '.gitignore');
      writeFileSync(ignore, rules);
      const { code, body } = doctor();
      expect(code).toBe(0);
      expect(body.ok).toBe(true);
      expect(body.cache.git).toBe('exposed');
      expect(body.cache.gitHint).toMatch(/\.gitignore/);
      expect(run(['doctor']).stdout).toContain(body.cache.gitHint);
      expect(readFileSync(ignore, 'utf8')).toBe(rules);
      expect(execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' })).toBe('');
    },
  );

  it('warns when the index tracks an ignored cache and leaves the staged version alone', () => {
    writeFileSync(cache(), 'old cache');
    execFileSync('git', ['add', '-f', '--', '.kadence/state.json'], { cwd: dir });
    const { code, body } = doctor();
    expect(code).toBe(0);
    expect(body.cache.git).toBe('tracked');
    expect(isCacheIgnored(dir)).toBe(true);
    expect(body.cache.gitHint).toMatch(/git rm --cached -- \.kadence\/state\.json/);
    expect(run(['doctor']).stdout).toContain(body.cache.gitHint);
    expect(execFileSync('git', ['show', ':.kadence/state.json'], { cwd: dir, encoding: 'utf8' })).toBe('old cache');
    writeFileSync(join(dir, '.gitignore'), '!.kadence/state.json\n');
    expect(isCacheIgnored(dir)).toBe(false);
  });

  it('honors core.ignorecase and uses the indexed spelling in the untracking advice', () => {
    // Put the mixed-case name in the index independently of the host file system.
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], {
      cwd: dir, input: 'staged', encoding: 'utf8',
    }).trim();
    const path = '.kadence/STATE.json';
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`], { cwd: dir });

    execFileSync('git', ['config', 'core.ignorecase', 'true'], { cwd: dir });
    const { body, code } = doctor();
    expect(code).toBe(0);
    expect(body.cache.git).toBe('tracked');
    expect(cacheGitStatus(dir)).toBe('tracked');
    expect(body.cache.gitHint).toContain(`git rm --cached -- ${path}`);
    expect(run(['doctor']).stdout).toContain(body.cache.gitHint);

    execFileSync('git', ['config', 'core.ignorecase', 'false'], { cwd: dir });
    expect(cacheGitStatus(dir)).toBe('ignored');
    expect(doctor().body.cache).toMatchObject({ git: 'ignored', gitHint: null });
  });

  it('uses the linked worktree index rather than the main checkout', () => {
    execFileSync('git', ['add', '.gitignore'], { cwd: dir });
    execFileSync('git', ['-c', 'user.name=Tester', 'commit', '--no-gpg-sign', '-qm', 'ignore cache'], { cwd: dir });
    const linked = join(dir, 'linked');
    execFileSync('git', ['worktree', 'add', '-q', '--detach', linked], { cwd: dir });
    mkdirSync(join(linked, '.kadence'));
    writeFileSync(join(linked, '.kadence', 'state.json'), '{}');
    execFileSync('git', ['add', '-f', '--', '.kadence/state.json'], { cwd: linked });
    expect(doctor(linked).body.cache.git).toBe('tracked');
    expect(doctor().body.cache.git).toBe('ignored');
  });

  it('does not report an ignored cache as safe when Git cannot read the index', () => {
    const index = join(dir, 'broken-index');
    writeFileSync(index, 'truncated');
    const { code, body, stderr } = doctor(dir, { ...process.env, GIT_INDEX_FILE: index });
    expect(code).toBe(0);
    expect(body.cache.git).toBe('unknown');
    expect(body.cache.gitHint).toMatch(/git ls-files/);
    expect(stderr).toBe('');
    expect(isCacheIgnored(join(dir, 'missing'))).toBeNull();
  });

  it('never touches an event, whatever it finds', () => {
    const before = journalFiles();
    doctor();
    expect(journalFiles()).toEqual(before);
  });

  it('rebuilds a deleted cache, and the state is what it was (I6)', () => {
    const board = run(['board', '--json']).stdout;
    rmSync(cache());

    const { body } = doctor();

    expect(body.cache.before).toBe('missing');
    expect(body.cache.written).toBe(true);
    expect(existsSync(cache())).toBe(true);
    expect(run(['board', '--json']).stdout).toBe(board);
  });

  it('does not diagnose journal damage when only the cache write fails', () => {
    mkdirSync(`${cache()}.tmp`);
    expect(doctor().body.cache.written).toBe(false);
    const { code, stdout } = run(['doctor']);
    expect(code).toBe(0);
    expect(stdout).toMatch(/not written/);
    expect(stdout).not.toMatch(/journal is damaged/);
  });

  it('finds a cache that disagrees with the journal and replaces it', () => {
    // The fingerprint is names, count and bytes. An edit that keeps all three
    // passes it: a cache can claim to be fresh and still serve a lie.
    run(['board', '--json']);
    const text = readFileSync(cache(), 'utf8');
    writeFileSync(cache(), text.replace('Write the parser', 'Write the PARSER'), 'utf8');
    expect(run(['task', 'show', 'KAD-1', '--json']).stdout).toContain('Write the PARSER');

    const { code, body } = doctor();

    expect(code).toBe(0);
    expect(body.cache.before).toBe('fresh');
    expect(body.cache.agreed).toBe(false);
    expect(run(['task', 'show', 'KAD-1', '--json']).stdout).toContain('Write the parser');
  });

  it('says the cache agreed when it did', () => {
    run(['board', '--json']);
    expect(doctor().body.cache).toMatchObject({ before: 'fresh', agreed: true });
  });

  it('fails with journal_damaged and names the file when an event cannot be read', () => {
    const month = join(dir, '.kadence', 'events', '2026-10');
    mkdirSync(month, { recursive: true });
    writeFileSync(join(month, '01M4ZZZZZZZZZZZZZZZZZZZZZZ.json'), '{"half an event', 'utf8');

    const { code, body } = doctor();

    expect(code).toBe(1);
    expect(body.ok).toBe(false);
    expect(body.error.code).toBe('journal_damaged');
    expect(body.events.damaged).toEqual(['.kadence/events/2026-10/01M4ZZZZZZZZZZZZZZZZZZZZZZ.json']);
    // A damaged journal is not cached, here as everywhere else.
    expect(body.cache.written).toBe(false);
    expect(body.error.hint).toMatch(/git (log|diff|status)/);
    expect(JSON.stringify(body.error)).not.toMatch(/checkout|every version/);
  });

  it.each([
    { readable: 4, fraction: '1/5', systemic: false },
    { readable: 3, fraction: '1/4', systemic: true },
  ])('explains $fraction damage without counting future events or hiding cache exposure', ({ readable, fraction, systemic }) => {
    if (readable === 4) run(['task', 'add', 'One more']);
    const events = join(dir, '.kadence', 'events');
    const future = { ...JSON.parse(Object.values(journalFiles())[0]!), type: 'task.teleported' };
    writeFileSync(join(events, 'future.json'), JSON.stringify(future));
    writeFileSync(join(events, 'broken.json'), '{');
    writeFileSync(join(dir, '.gitignore'), '!.kadence/state.json\n');
    rmSync(cache(), { force: true });
    const before = journalFiles();

    const { code, body } = doctor();
    expect(code).toBe(1);
    expect(body).toMatchObject({
      schema: 'kadence/v1', ok: false, error: { code: 'journal_damaged' },
      events: { total: readable, systemic, systemicThreshold: 0.2, newerVersion: 1, damaged: ['.kadence/events/broken.json'] },
      cache: { before: 'missing', agreed: null, written: false, git: 'exposed' },
    });
    const text = run(['doctor']).stderr;
    expect(text).toContain(fraction);
    expect(text).toMatch(/>\s*20%/);
    expect(text).toContain(`systemic: ${systemic ? 'yes' : 'no'}`);
    expect(text).toContain(body.cache.gitHint);
    expect(text).toContain(body.error.hint);
    expect(text).not.toMatch(/checkout/);
    expect(journalFiles()).toEqual(before);
    expect(existsSync(cache())).toBe(false);
    if (systemic) {
      const warning = run(['task', 'list', '--json']).stderr;
      expect(warning).toMatch(/kadence doctor/);
      expect(warning).not.toMatch(/checkout/);
    }
  });

  it('counts unreadable archive entries even when they share a path', () => {
    const archive = join(dir, '.kadence', 'events', 'archive');
    mkdirSync(archive, { recursive: true });
    writeFileSync(join(archive, '2026-09.json'), '[null, {}]');
    const text = run(['doctor']).stderr;
    expect(text).toContain('2/5');
    expect(text).toMatch(/2 (event )?entries/);
  });

  it('reports what the fold surfaces without calling it an error', () => {
    // Conflicts are kept and reported, never resolved by rejection: a doctor
    // that failed on them would fail on every healthy team that merges.
    run(['task', 'claim', 'KAD-2']);
    execFileSync('git', ['config', 'user.email', 'other@example.com'], { cwd: dir });
    run(['task', 'claim', 'KAD-2']);

    const { code, body } = doctor();

    expect(code).toBe(0);
    expect(body.surfaced.contested).toEqual(['KAD-2']);
  });

  it('speaks to a person without --json', () => {
    const r = run(['doctor']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/events/i);
    expect(r.stdout).toMatch(/cache/i);
    expect(r.stdout).toContain('0/3');
    expect(r.stdout).toMatch(/systemic: no/);
  });

  it('is published in the contract, with its error code', () => {
    const contract = JSON.parse(run(['schema', '--json']).stdout).contract;
    expect(contract.commands.map((c: { name: string }) => c.name)).toContain('doctor');
    expect(contract.errors.map((e: { code: string }) => e.code)).toContain('journal_damaged');
  });
});
