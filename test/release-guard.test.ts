import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
const guard = 'scripts/guard-publish.mjs';
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-publish-guard-'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({
    name: 'kadence-publish-guard-fixture',
    version: '1.0.0',
    scripts: {
      prepublishOnly: scripts.prepublishOnly,
      typecheck: 'node check.cjs typecheck',
      test: 'node check.cjs test',
      build: 'node check.cjs build',
    },
  }));
  writeFileSync(join(dir, 'check.cjs'), `
const check = process.argv[2];
console.log('CHECK: ' + check);
if (check === process.env.FAIL_CHECK) process.exit(42);
`);
  if (existsSync(guard)) {
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(guard, join(dir, guard));
  }
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

function npm(args: string[], failCheck?: string) {
  const windows = process.platform === 'win32';
  const command = windows ? 'cmd.exe' : 'npm';
  const npmArgs = windows ? ['/d', '/s', '/c', 'npm.cmd', ...args] : args;
  const result = spawnSync(command, npmArgs, {
    cwd: dir,
    encoding: 'utf8',
    timeout: 15_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      PATHEXT: process.env.PATHEXT,
      HOME: dir,
      USERPROFILE: dir,
      npm_config_cache: join(dir, 'cache'),
      npm_config_globalconfig: join(dir, 'global.npmrc'),
      npm_config_userconfig: join(dir, 'user.npmrc'),
      npm_config_offline: 'true',
      FAIL_CHECK: failCheck,
    },
  });
  if (result.error) throw result.error;
  return { ...result, checks: [...result.stdout.matchAll(/^CHECK: (\w+)/gm)].map(([, check]) => check) };
}

it('refuses a directory publish before running any checks and points to the release workflow', () => {
  const result = npm(['publish', '--dry-run', '--offline']);
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/use the GitHub release workflow/i);
  expect(result.checks).toEqual([]);
});

it('runs typecheck, test, and build in order when the checks are invoked explicitly', () => {
  const result = npm(['run', 'prepublishOnly']);
  expect(result.status, result.stderr).toBe(0);
  expect(result.checks).toEqual(['typecheck', 'test', 'build']);
});

it('stops the explicit checks after a check fails', () => {
  const result = npm(['run', 'prepublishOnly'], 'test');
  expect(result.status, result.stderr).toBe(42);
  expect(result.checks).toEqual(['typecheck', 'test']);
});
