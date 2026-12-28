import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const release = resolve('scripts/release.mjs');
const candidatePath = 'candidate reference.json';
const finalPath = 'dist/reference.json';
let dir: string;

function git(...args: string[]) {
  execFileSync('git', args, { cwd: dir, stdio: 'pipe' });
}

function tags(...names: string[]) {
  for (const name of names) git('-c', 'tag.gpgSign=false', 'tag', name);
}

function writeJson(file: string, value: unknown) {
  writeFileSync(join(dir, file), JSON.stringify(value));
}

function packageVersion(version: string, name = 'kadence') {
  writeJson('package.json', { name, version });
}

function reference(version: string) {
  const tool = { name: 'kadence', version };
  return {
    tool: { ...tool },
    contract: {
      tool,
      version: 'kadence/v1',
      commands: [{ name: 'task show' }, { name: 'board' }],
      errors: [{ code: 'invalid_argument', meaning: 'A command argument was invalid.' }],
      shapes: { task: { required: ['id', 'label'] } },
    },
  };
}

function run(...args: string[]) {
  const result = spawnSync(process.execPath, [release, ...args], { cwd: dir, encoding: 'utf8' });
  if (result.error) throw result.error;
  return result;
}

function expectFailure(result: ReturnType<typeof run>, diagnostic: RegExp) {
  expect(result.status, result.stderr).toBe(1);
  expect(result.stdout).toBe('');
  expect(result.stderr).toMatch(diagnostic);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-release-'));
  git('init', '-q', '--template=');
  git('-c', 'user.name=Release Test', '-c', 'user.email=release@example.com',
    '-c', 'commit.gpgSign=false', '-c', `core.hooksPath=${join(dir, 'hooks')}`,
    'commit', '-qm', 'initial', '--allow-empty');
  mkdirSync(join(dir, 'dist'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('release plan', () => {
  it.each([
    ['v0.0.0', 'latest'],
    ['v2.3.4', 'latest'],
    ['v0.0.0-rc.0', 'next'],
    ['v2.3.4-rc.11', 'next'],
  ])('routes %s to %s', (tag, channel) => {
    packageVersion(tag.slice(1));
    tags(tag);
    const result = run('plan', tag);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`tag=${tag}\nchannel=${channel}\ncandidate=\n`);
  });

  it.each([
    '', '2.3.4', 'V2.3.4', 'v2.3', 'v02.3.4', 'v2.03.4', 'v2.3.04', 'v2.3.-1',
    'v2.3.4-beta.1', 'v2.3.4-rc', 'v2.3.4-rc.01', 'v2.3.4-rc.1.2', 'v2.3.4+build',
    'refs/tags/v2.3.4', ' v2.3.4', 'v2.3.4\n', 'v2.3.4\nchannel=latest',
  ])('rejects malformed tag %j', (tag) => {
    expectFailure(run('plan', tag), /tag/i);
  });

  it.each([
    { args: [] },
    { args: ['plan'] },
    { args: ['publish', 'v2.3.4'] },
    { args: ['plan', 'v2.3.4', 'extra'] },
    { args: ['verify', 'v2.3.4', 'a', 'b'] },
  ])('rejects invalid command arguments $args', ({ args }) => {
    expectFailure(run(...args), /usage/i);
  });

  it('requires a tag even when a same-named branch exists', () => {
    packageVersion('2.3.4');
    git('branch', 'v2.3.4');
    expectFailure(run('plan', 'v2.3.4'), /tag.*exist/i);
  });

  it.each([
    ['2.3.4', 'different-package'],
    ['2.3.3', 'kadence'],
  ])('rejects package version %s and name %s for v2.3.4', (version, name) => {
    packageVersion(version, name);
    tags('v2.3.4');
    expectFailure(run('plan', 'v2.3.4'), /package\.json/i);
  });

  it('fails when package.json is missing or malformed', () => {
    tags('v2.3.4');
    expectFailure(run('plan', 'v2.3.4'), /package\.json/i);
    writeFileSync(join(dir, 'package.json'), '{');
    expectFailure(run('plan', 'v2.3.4'), /package\.json/i);
  });

  it('chooses the highest numeric same-base RC', () => {
    packageVersion('2.3.4');
    tags('v2.3.4', 'v2.3.4-rc.10', 'v2.3.4-rc.9', 'v2.3.4-rc.099', 'v2.3.5-rc.100');
    const result = run('plan', 'v2.3.4');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('tag=v2.3.4\nchannel=latest\ncandidate=v2.3.4-rc.10\n');
  });

  it('orders adjacent RC numbers outside JavaScript safe integer range', () => {
    packageVersion('2.3.4');
    tags('v2.3.4', 'v2.3.4-rc.9007199254740992', 'v2.3.4-rc.9007199254740993');
    const result = run('plan', 'v2.3.4');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('tag=v2.3.4\nchannel=latest\ncandidate=v2.3.4-rc.9007199254740993\n');
  });

  it('requires a same-base candidate for v1.0.0', () => {
    packageVersion('1.0.0');
    tags('v1.0.0', 'v1.0.1-rc.1', 'v1.0.0-rc.01');
    expectFailure(run('plan', 'v1.0.0'), /requires.*candidate/i);
    tags('v1.0.0-rc.0');
    const result = run('plan', 'v1.0.0');
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe('tag=v1.0.0\nchannel=latest\ncandidate=v1.0.0-rc.0\n');
  });

  it('propagates Git inventory failures', () => {
    packageVersion('2.3.4');
    rmSync(join(dir, '.git'), { recursive: true });
    expectFailure(run('plan', 'v2.3.4'), /could not list Git tags/i);
  });

  it('fails when Git warns that a candidate ref is broken', () => {
    packageVersion('2.3.4');
    tags('v2.3.4', 'v2.3.4-rc.2');
    writeFileSync(join(dir, '.git', 'refs', 'tags', 'v2.3.4-rc.10'), 'broken\n');
    expectFailure(run('plan', 'v2.3.4'), /could not list Git tags/i);
  });
});

describe.each(['plan', 'verify'])('release %s channel validation', (command) => {
  it.each([
    { field: 'tag', override: { tag: 'latest' } },
    { field: 'publishConfig.tag', override: { publishConfig: { tag: 'latest' } } },
  ])('rejects $field overriding the npm channel', ({ field, override }) => {
    const tag = 'v2.3.4-rc.0';
    tags(tag);
    writeJson('package.json', { name: 'kadence', version: '2.3.4-rc.0', ...override });
    writeJson(finalPath, reference('2.3.4-rc.0'));
    const result = run(command, tag);
    expectFailure(result, /package\.json/i);
    expect(result.stderr).toContain(field);
  });
});

describe('release verification', () => {
  beforeEach(() => {
    packageVersion('2.3.4');
    tags('v2.3.4', 'v2.3.4-rc.10', 'v2.3.4-rc.2');
    writeJson(finalPath, reference('2.3.4'));
    writeJson(candidatePath, reference('2.3.4-rc.10'));
  });

  it.each(['v2.3.5', 'v2.3.4-rc.10'])('verifies built identity for %s without a candidate asset', (tag) => {
    packageVersion(tag.slice(1));
    if (tag === 'v2.3.5') tags(tag);
    writeJson(finalPath, reference(tag.slice(1)));
    const result = run('verify', tag);
    expect(result.status, result.stderr).toBe(0);
  });

  it('still checks the built reference when there is no candidate comparison', () => {
    packageVersion('2.3.5');
    tags('v2.3.5');
    expectFailure(run('verify', 'v2.3.5'), /dist\/reference\.json.*identity/i);
  });

  it('rechecks package identity despite valid candidate and final references', () => {
    packageVersion('2.3.3');
    expectFailure(run('verify', 'v2.3.4', candidatePath), /package\.json/i);
  });

  it('requires the candidate path when the tag inventory calls for one', () => {
    expectFailure(run('verify', 'v2.3.4'), /candidate reference/i);
  });

  it('rejects a candidate path for a release without a comparison', () => {
    packageVersion('2.3.5');
    tags('v2.3.5');
    writeJson(finalPath, reference('2.3.5'));
    expectFailure(run('verify', 'v2.3.5', candidatePath), /candidate reference/i);
  });

  it.each([finalPath, candidatePath])('rejects an unreadable or malformed %s', (file) => {
    rmSync(join(dir, file));
    expectFailure(run('verify', 'v2.3.4', candidatePath), /reference\.json/i);
    writeFileSync(join(dir, file), '{');
    expectFailure(run('verify', 'v2.3.4', candidatePath), /reference\.json/i);
  });

  it.each([
    [finalPath, '2.3.4'],
    [candidatePath, '2.3.4-rc.10'],
  ])('validates both tool identities in %s', (file, version) => {
    for (const scope of ['reference', 'contract']) {
      for (const [name, staleVersion] of [['other-package', version], ['kadence', '2.3.4-rc.2']]) {
        const fixture = reference(version);
        const tool = scope === 'reference' ? fixture.tool : fixture.contract.tool;
        Object.assign(tool, { name, version: staleVersion });
        writeJson(file, fixture);
        expectFailure(run('verify', 'v2.3.4', candidatePath), /identity/i);
      }
    }
  });

  it('rejects a contract with a different schema version', () => {
    const fixture = reference('2.3.4-rc.10');
    fixture.contract.version = 'kadence/v2';
    writeJson(candidatePath, fixture);
    expectFailure(run('verify', 'v2.3.4', candidatePath), /contract version/i);
  });

  it.each([
    { commands: undefined },
    { commands: null },
    { commands: {} },
    { commands: [] },
    { commands: [null] },
    { commands: [{ name: '' }] },
  ])('rejects invalid command content $commands, even when both assets agree', ({ commands }) => {
    for (const [file, version] of [[finalPath, '2.3.4'], [candidatePath, '2.3.4-rc.10']] as const) {
      const fixture = reference(version);
      writeJson(file, { ...fixture, contract: { ...fixture.contract, commands } });
    }
    expectFailure(run('verify', 'v2.3.4', candidatePath), /contract commands/i);
  });

  it.each([
    { section: 'errors', content: undefined },
    { section: 'errors', content: {} },
    { section: 'errors', content: [] },
    { section: 'errors', content: [null] },
    { section: 'errors', content: [{ code: 1, meaning: 'Invalid argument' }] },
    { section: 'errors', content: [{ code: 'invalid_argument', meaning: ' ' }] },
    { section: 'shapes', content: undefined },
    { section: 'shapes', content: {} },
    { section: 'shapes', content: [{ required: ['id'] }] },
    { section: 'shapes', content: { task: null } },
    { section: 'shapes', content: { task: {} } },
    { section: 'shapes', content: { task: { required: 'id' } } },
    { section: 'shapes', content: { task: { required: [] } } },
    { section: 'shapes', content: { task: { required: ['id', null] } } },
  ])('rejects invalid contract $section ($content) even when both assets agree', ({ section, content }) => {
    for (const [file, version] of [[finalPath, '2.3.4'], [candidatePath, '2.3.4-rc.10']] as const) {
      const fixture = reference(version);
      writeJson(file, { ...fixture, contract: { ...fixture.contract, [section]: content } });
    }
    expectFailure(run('verify', 'v2.3.4', candidatePath), new RegExp(`contract ${section}`, 'i'));
  });

  it('checks the error content of the candidate asset independently', () => {
    const fixture = reference('2.3.4-rc.10');
    fixture.contract.errors = [];
    writeJson(candidatePath, fixture);
    expectFailure(run('verify', 'v2.3.4', candidatePath), /candidate reference\.json.*contract errors/i);
  });

  it.each(['v2.3.5', 'v2.3.4-rc.10'])('rejects a command-only contract for %s without a candidate asset', (tag) => {
    packageVersion(tag.slice(1));
    if (tag === 'v2.3.5') tags(tag);
    const fixture = reference(tag.slice(1));
    const { tool, version, commands } = fixture.contract;
    writeJson(finalPath, { ...fixture, contract: { tool, version, commands } });
    expectFailure(run('verify', tag), /dist\/reference\.json.*contract errors/i);
  });

  it('accepts release version changes and reordered object keys', () => {
    const contract = reference('2.3.4-rc.10').contract;
    writeJson(candidatePath, {
      contract: {
        commands: contract.commands,
        errors: contract.errors,
        shapes: contract.shapes,
        version: 'kadence/v1',
        tool: { version: '2.3.4-rc.10', name: 'kadence' },
      },
      tool: { version: '2.3.4-rc.10', name: 'kadence' },
    });
    const result = run('verify', 'v2.3.4', candidatePath);
    expect(result.status, result.stderr).toBe(0);
  });

  it.each([
    ['nested fields', (fixture: ReturnType<typeof reference>) => fixture.contract.shapes.task.required.push('newField')],
    ['array order', (fixture: ReturnType<typeof reference>) => fixture.contract.commands.reverse()],
    ['a nested version', (fixture: ReturnType<typeof reference>) => Object.assign(fixture.contract.shapes.task, { version: 'new' })],
    ['tool metadata', (fixture: ReturnType<typeof reference>) => Object.assign(fixture.contract.tool, { additional: true })],
  ])('rejects changes to %s', (_field, change) => {
    const fixture = reference('2.3.4');
    change(fixture);
    writeJson(finalPath, fixture);
    expectFailure(run('verify', 'v2.3.4', candidatePath), /contract.*differs/i);
  });
});
