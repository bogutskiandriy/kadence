import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInit, HOOK_COMMAND, PROMPT_HOOK_COMMAND } from '../src/cli/commands/init.js';
import { runPosixHook } from './setup/posix-hook.js';

/**
 * `.claude/settings.json` is the user's file, not ours.
 *
 * So the hook goes in only when asked for by name, and an upsert must survive
 * whatever is already there. Writing over someone's hooks would be the kind of
 * damage that is noticed weeks later, when the thing that stopped running is
 * the thing nobody thought about.
 */

let dir: string;
const settingsPath = (): string => join(dir, '.claude', 'settings.json');
const read = (): Record<string, unknown> => JSON.parse(readFileSync(settingsPath(), 'utf8'));

function installedPromptHook(): string {
  runInit(dir, 'dev', { hooks: true });
  const groups = (read()['hooks'] as Record<string, unknown>)['UserPromptSubmit'] as Array<{
    hooks: Array<{ command: string }>;
  }>;
  return groups[0]!.hooks[0]!.command;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-hooks-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('init --hooks', () => {
  it('installs both hooks by default, creating .claude/ where there is none', () => {
    runInit(dir);
    const hooks = read()['hooks'] as Record<string, unknown>;
    expect(hooks['SessionStart']).toBeDefined();
    expect(hooks['UserPromptSubmit']).toBeDefined();
  });

  it('does not touch .claude/ with --no-hooks', () => {
    runInit(dir, 'dev', { hooks: false });
    expect(existsSync(join(dir, '.claude'))).toBe(false);
  });

  it('creates the file with a SessionStart hook when asked', () => {
    const r = runInit(dir, 'dev', { hooks: true });
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/settings\.json/);

    const hooks = read()['hooks'] as Record<string, unknown>;
    const sessionStart = hooks['SessionStart'] as Array<Record<string, unknown>>;
    expect(sessionStart).toHaveLength(1);
    expect(sessionStart[0]!['matcher']).toBe('startup');
    const entries = sessionStart[0]!['hooks'] as Array<Record<string, unknown>>;
    expect(entries[0]!['type']).toBe('command');
    expect(entries[0]!['command']).toBe(HOOK_COMMAND);
  });

  it('keeps hooks that were already there, of any event', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      settingsPath(),
      JSON.stringify({
        model: 'opus',
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'audit.sh' }] }],
          SessionStart: [{ matcher: 'resume', hooks: [{ type: 'command', command: 'mine.sh' }] }],
        },
      }),
      'utf8',
    );

    runInit(dir, 'dev', { hooks: true });
    const settings = read();
    expect(settings['model']).toBe('opus');
    const hooks = settings['hooks'] as Record<string, unknown>;
    expect(hooks['PreToolUse']).toHaveLength(1);
    const sessionStart = hooks['SessionStart'] as Array<Record<string, unknown>>;
    // The existing `resume` group survives; ours is added beside it.
    expect(sessionStart).toHaveLength(2);
    expect(sessionStart.map((g) => g['matcher']).sort()).toEqual(['resume', 'startup']);
  });

  it('adds to an existing startup group instead of creating a second one', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      settingsPath(),
      JSON.stringify({
        hooks: {
          SessionStart: [
            { matcher: 'startup', hooks: [{ type: 'command', command: 'greet.sh' }] },
          ],
        },
      }),
      'utf8',
    );

    runInit(dir, 'dev', { hooks: true });
    const sessionStart = (read()['hooks'] as Record<string, unknown>)['SessionStart'] as Array<
      Record<string, unknown>
    >;
    expect(sessionStart).toHaveLength(1);
    const entries = sessionStart[0]!['hooks'] as Array<Record<string, unknown>>;
    expect(entries.map((e) => e['command'])).toEqual(['greet.sh', HOOK_COMMAND]);
  });

  it('is idempotent — running it twice leaves one hook', () => {
    runInit(dir, 'dev', { hooks: true });
    const second = runInit(dir, 'dev', { hooks: true });
    const sessionStart = (read()['hooks'] as Record<string, unknown>)['SessionStart'] as Array<
      Record<string, unknown>
    >;
    const entries = sessionStart[0]!['hooks'] as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(second.message).toMatch(/already/i);
  });

  it('adds a UserPromptSubmit hook that searches the journal for each prompt', () => {
    // Instructions to search were not followed (0 of 10, notes on KAD-53), so
    // the search runs on the way in instead of waiting to be remembered.
    runInit(dir, 'dev', { hooks: true });
    const groups = (read()['hooks'] as Record<string, unknown>)['UserPromptSubmit'] as Array<
      Record<string, unknown>
    >;
    const commands = groups.flatMap((g) =>
      (g['hooks'] as Array<Record<string, unknown>>).map((e) => e['command']),
    );
    expect(commands).toEqual([PROMPT_HOOK_COMMAND]);
  });

  it('leaves one prompt hook however many times it runs', () => {
    runInit(dir, 'dev', { hooks: true });
    runInit(dir, 'dev', { hooks: true });
    const groups = (read()['hooks'] as Record<string, unknown>)['UserPromptSubmit'] as Array<
      Record<string, unknown>
    >;
    expect(groups.flatMap((g) => g['hooks'] as unknown[])).toHaveLength(1);
  });

  it('keeps a prompt hook somebody else already had', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(
      settingsPath(),
      JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: 'lint-prompt' }] }] } }),
      'utf8',
    );
    runInit(dir, 'dev', { hooks: true });
    const groups = (read()['hooks'] as Record<string, unknown>)['UserPromptSubmit'] as Array<
      Record<string, unknown>
    >;
    const commands = groups.flatMap((g) =>
      (g['hooks'] as Array<Record<string, unknown>>).map((e) => e['command']),
    );
    expect(commands).toEqual(['lint-prompt', PROMPT_HOOK_COMMAND]);
  });

  it('prompt hook is silent and exits 0 on a machine without kadence', () => {
    // It runs on every prompt. The install hint belongs to the session-start
    // hook, once; repeating it on every turn would be noise.
    // The missing command exits without reading stdin, even for a prompt
    // larger than a pipe can buffer.
    const input = JSON.stringify({ prompt: 'why '.repeat(512 * 1024) });
    const r = runPosixHook(installedPromptHook(), {
      cwd: dir,
      input,
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
  });

  it('prompt hook never blocks a prompt when an older kadence does not know the command', () => {
    // 0.7.0 answers an unknown command with exit 2 and a line on stderr, and
    // exit 2 from UserPromptSubmit erases the prompt. A teammate who has not
    // upgraded would lose every prompt they typed.
    const bin = join(dir, 'old-bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'kadence'),
      [
        '#!/bin/sh',
        'IFS= read -r prompt',
        'printf "%s\\n%s" "$*" "$prompt" > ./called-with',
        'echo \'Unknown command "hook".\' >&2',
        'exit 2',
        '',
      ].join('\n'),
      { encoding: 'utf8', mode: 0o755 },
    );
    const r = runPosixHook(installedPromptHook(), {
      cwd: dir,
      bin: './old-bin',
      input: '{"prompt":"why"}',
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toBe('');
    expect(r.stderr).toBe('');
    expect(readFileSync(join(dir, 'called-with'), 'utf8').split(/\r?\n/)).toEqual(['hook prompt', '{"prompt":"why"}']);
  });

  it('refuses to rewrite a settings file it cannot parse', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(settingsPath(), '{ not json', 'utf8');
    const r = runInit(dir, 'dev', { hooks: true });
    // The repository is still initialised; only the hook is skipped, loudly.
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/could not read|not valid JSON/i);
    expect(readFileSync(settingsPath(), 'utf8')).toBe('{ not json');
  });
});
