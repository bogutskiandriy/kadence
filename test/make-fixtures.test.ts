import { spawnSync } from 'node:child_process';
import {
  copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';

// Run the real entrypoint. Only external processes are simulated in the child,
// so all captures, staging, publication and rollback use the real filesystem.
const preload = String.raw`
const fs = require('node:fs');
const { resolve, join } = require('node:path');
const fault = process.env.FIXTURE_FAULT;
const ok = (stdout = '') => ({ status: 0, stdout, stderr: '' });
const fail = (stderr) => ({ status: 1, stdout: '', stderr });
const answer = (body) => ok(JSON.stringify({ schema: 'kadence/v1', ok: true, ...body }) + '\r\n');
let version;
require('node:child_process').spawnSync = (cmd, args, { cwd }) => {
  if ((cmd === 'npm' || cmd === 'npm.cmd') && args[0] === 'install') {
    version = args.find(a => a.startsWith('kadence@')).slice('kadence@'.length);
    if (fault === 'install' && version === '0.11.0') return fail('install failed');
    const pkg = join(cwd, 'node_modules', 'kadence');
    fs.mkdirSync(pkg, { recursive: true });
    fs.writeFileSync(join(pkg, 'package.json'), JSON.stringify({ version, bin: { kadence: 'cli.js' } }));
    return ok();
  }
  if (cmd === 'git' || cmd === 'git.exe') return fault === 'git' ? fail('git failed') : ok();
  if (cmd !== 'node' && cmd !== process.execPath) throw Error('Unexpected program: ' + cmd);
  const [, command, action, title] = args;
  const legacy = version === '0.1.5';
  if (command === 'schema') {
    if (legacy || fault === 'missing schema') return fail('no schema');
    if (fault === 'malformed schema') return ok('{invalid');
    const tool = { name: 'kadence', version: fault === 'wrong version' ? '1.0.0' : version };
    const commands = fault === 'missing commands' ? undefined : [{ name: 'schema' }];
    const errors = fault === 'invalid errors' ? [null] : [{ code: 'not_a_repository' }];
    return answer({ contract: { version: 'kadence/v1', tool, commands, errors } });
  }
  if (command === 'init' && action === '--no-hooks' && (legacy || fault === 'init')) return fail('init failed');
  if (command === 'task' && action === 'claim' &&
      (legacy || version === '0.2.2' || version === '0.3.2' || fault === 'claim')) return fail('no claim');
  const id = '01M3W49W30EH4ZTE47CCD7N6R9';
  if (command === 'task' && action === 'add' && title === 'Fix login on Safari') {
    const dir = join(cwd, '.kadence', 'events', '2026-10');
    fs.mkdirSync(dir, { recursive: true });
    const event = fault === 'incomplete event' ? { type: 'task.created' } : {
      id, entity: id, type: 'task.created', ts: '2026-10-01T16:21:02.688Z',
      actor: 'fixture@example.com', source: 'agent', data: { title },
    };
    if (fault === 'wrong event id') event.id = '01M3W49W30EH4ZTE47CCD7N6R8';
    if (fault === 'malformed event') fs.writeFileSync(join(dir, id + '.json'), '{invalid');
    else if (fault !== 'empty events') fs.writeFileSync(join(dir, id + '.json'), JSON.stringify(event));
  }
  if (command === 'task' && action === 'list') {
    if (args.includes('--limit') && (legacy || fault === 'list limit')) return fail('limit failed');
    const task = { id, label: 'KAD-1', title: 'Fix login on Safari', status: 'done' };
    return answer({ tasks: fault === 'empty tasks' ? [] : [fault === 'invalid task' ? null : task] });
  }
  if (command === 'decision' && action === 'list') {
    if (legacy || version === '0.2.2' || fault === 'decision list') return fail('no list');
    if (args.includes('--all') && fault === 'all decisions') return fail('all failed');
    return answer({ decisions: [{ id: '01MAWZ44S502DD2NYRTK73P41F', label: 'DEC-1' }] });
  }
  return ok();
};
if (fault === 'publish' || fault === 'publish and cleanup') {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (resolve(to) === resolve('test', 'fixtures', 'journal-versions.json') &&
        fs.readFileSync(from, 'utf8').includes('0.10.0')) {
      throw Error('inventory publication failed');
    }
    return rename(from, to);
  };
}
if (fault === 'cleanup' || fault === 'publish and cleanup') {
  const remove = fs.rmSync;
  fs.rmSync = (path, options) => {
    if (resolve(path).startsWith(resolve('test', 'fixtures', '.capture-'))) throw Error('cleanup denied');
    return remove(path, options);
  };
}
require('node:module').syncBuiltinESMExports();
`;

const oldId = '01M3W49W30EH4ZTE47CCD7N6R8';
let root: string;
let fixtures: string;
let journals: string;
let inventory: string;
const schema = (version: string) =>
  `{"schema":"kadence/v1","ok":true,"contract":{"version":"kadence/v1","tool":{"name":"kadence","version":"${version}"},"commands":[{"name":"schema"}],"errors":[{"code":"not_a_repository"}]}}\r\n`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'make-fixtures-'));
  fixtures = join(root, 'test', 'fixtures');
  journals = join(fixtures, 'journals');
  inventory = join(fixtures, 'journal-versions.json');
  mkdirSync(join(root, 'scripts'));
  copyFileSync(join(import.meta.dirname, '..', 'scripts', 'make-fixtures.mjs'), join(root, 'scripts', 'make-fixtures.mjs'));
  writeFileSync(join(root, 'offline.cjs'), preload);
  const old = join(journals, '0.9.0');
  mkdirSync(join(old, 'events', '2026-10'), { recursive: true });
  writeFileSync(inventory, '[ "0.9.0" ]\n');
  writeFileSync(join(old, 'schema.json'), schema('0.9.0').trim());
  writeFileSync(join(old, 'events', '2026-10', oldId + '.json'), JSON.stringify({
    id: oldId, entity: oldId, type: 'task.created', ts: '2026-10-01T16:21:02.688Z',
    actor: 'fixture@example.com', source: 'agent', data: { title: 'Old task' },
  }));
  writeFileSync(join(old, 'view.json'), JSON.stringify({
    version: '0.9.0', commands: [], tasks: { tasks: [{ id: oldId }] }, decisions: { decisions: [] },
  }));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function run(args: string[], fault = '') {
  const result = spawnSync(process.execPath, ['--require', './offline.cjs', 'scripts/make-fixtures.mjs', ...args], {
    cwd: root, encoding: 'utf8', env: { ...process.env, FIXTURE_FAULT: fault, TMPDIR: root, TMP: root, TEMP: root },
  });
  if (result.error) throw result.error;
  return result;
}

// Include empty directories so a stray release cannot silently enter G3.
function snapshot() {
  return Object.fromEntries(readdirSync(fixtures, { recursive: true, encoding: 'utf8' }).map(name => {
    const path = join(fixtures, name);
    return [name, statSync(path).isDirectory() ? null : readFileSync(path, 'utf8')];
  }));
}

function expectUnchanged(args: string[], fault = '') {
  const before = snapshot();
  const result = run(args, fault);
  expect(result.status, result.stdout).toBeGreaterThan(0);
  expect(snapshot()).toEqual(before);
  return result.stderr;
}

it('registers new releases in numeric order exactly once across repeated captures', () => {
  for (const args of [['0.10.0', '0.3.2', '0.10.0'], ['0.3.2']]) {
    const result = run(args);
    expect(result.status, result.stderr).toBe(0);
    const versions = JSON.parse(readFileSync(inventory, 'utf8'));
    expect(versions).toEqual(['0.3.2', '0.9.0', '0.10.0']);
    expect(readdirSync(journals).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))).toEqual(versions);
  }
  for (const version of ['0.3.2', '0.10.0']) {
    const dir = join(journals, version);
    expect(readFileSync(join(dir, 'schema.json'), 'utf8')).toBe(schema(version));
    expect(readdirSync(join(dir, 'events', '2026-10'))).toEqual(['01M3W49W30EH4ZTE47CCD7N6R9.json']);
    expect(JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'))).toMatchObject({
      version, tasks: { tasks: [{ label: 'KAD-1' }] }, decisions: { decisions: [{ label: 'DEC-1' }] },
    });
  }
});

it('registers an exact prerelease in the same order as CI', () => {
  const result = run(['1.0.0-rc.1', '1.0.0']);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(readFileSync(inventory, 'utf8'))).toEqual(['0.9.0', '1.0.0', '1.0.0-rc.1']);
  expect(readFileSync(join(journals, '1.0.0-rc.1', 'schema.json'), 'utf8')).toBe(schema('1.0.0-rc.1'));
});

it.each(['arguments', 'inventory', 'directory'])('rejects conflicting release case in %s', source => {
  const args = ['1.0.0-RC'];
  if (source === 'arguments') args.push('1.0.0-rc');
  if (source === 'inventory') writeFileSync(inventory, '["0.9.0","1.0.0-rc"]');
  if (source === 'directory') mkdirSync(join(journals, '1.0.0-rc'));
  expectUnchanged(args);
});

it('uses plain init in 0.7.0 and requires --no-hooks starting with 0.8.0', () => {
  // Only the flagged form fails. Retrying plain init in 0.8.0 would enable hooks.
  const old = run(['0.7.0'], 'init');
  expect(old.status, old.stderr).toBe(0);
  expect(expectUnchanged(['0.8.0'], 'init')).toContain('init failed');
});

it('recaptures the inventory by default, including a partial pre-schema scenario', () => {
  writeFileSync(inventory, '["0.1.5","0.2.2","0.9.0"]\n');
  const result = run([]);
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(journals, '0.9.0', 'schema.json'), 'utf8')).toBe(schema('0.9.0'));
  expect(readFileSync(join(journals, '0.2.2', 'schema.json'), 'utf8')).toBe(schema('0.2.2'));
  expect(JSON.parse(readFileSync(join(journals, '0.2.2', 'view.json'), 'utf8')).decisions).toBeNull();
  const legacy = join(journals, '0.1.5');
  expect(readdirSync(legacy).sort()).toEqual(['events', 'view.json']);
  expect(JSON.parse(readFileSync(join(legacy, 'view.json'), 'utf8'))).toMatchObject({
    version: '0.1.5', commands: expect.arrayContaining([{ command: 'task claim KAD-2', ok: false }]),
    tasks: { tasks: [{ label: 'KAD-1' }] }, decisions: null,
  });
});

it('refreshes only schema bytes for a registered journal', () => {
  const before = snapshot();
  const result = run(['--schema-only', '0.9.0']);
  expect(result.status, result.stderr).toBe(0);
  expect(snapshot()).toEqual({ ...before, [join('journals', '0.9.0', 'schema.json')]: schema('0.9.0') });
});

it('rejects an unregistered schema-only target even after a registered one', () => {
  expectUnchanged(['--schema-only', '0.9.0', '0.10.0']);
});

it('rejects a schema-only refresh for an existing directory outside the inventory', () => {
  writeFileSync(inventory, '[]\n');
  expectUnchanged(['--schema-only', '0.9.0']);
});

it.each(['events', 'view.json'])('rejects schema-only refresh without %s', missing => {
  rmSync(join(journals, '0.9.0', missing), { recursive: true });
  expectUnchanged(['--schema-only', '0.9.0']);
});

it('rejects a schema-only refresh when tasks are malformed', () => {
  writeFileSync(join(journals, '0.9.0', 'view.json'), '{"version":"0.9.0","tasks":{"tasks":"bad"}}');
  expectUnchanged(['--schema-only', '0.9.0']);
});

it('rejects a schema-only refresh when the journal has no actual events', () => {
  rmSync(join(journals, '0.9.0', 'events', '2026-10', oldId + '.json'));
  expectUnchanged(['--schema-only', '0.9.0']);
});

it.each(['notes.txt', '01M3W49W30EH4ZTE47CCD7N6R7.json'])(
  'refuses to replace an event tree containing unrelated %s', file => {
    writeFileSync(join(journals, '0.9.0', 'events', '2026-10', file), '{"type":"task.created"}');
    expectUnchanged(['0.10.0', '0.9.0']);
  },
);

it.skipIf(process.platform === 'win32')('refuses to replace a symlink to a valid event', () => {
  const event = join(journals, '0.9.0', 'events', '2026-10', oldId + '.json');
  const target = join(root, 'original.json');
  copyFileSync(event, target);
  rmSync(event);
  symlinkSync(target, event);
  expectUnchanged(['0.9.0']);
});

it('preserves unrelated files when a release path is obstructed', () => {
  const path = join(journals, '0.9.0', 'view.json');
  rmSync(path);
  mkdirSync(path);
  writeFileSync(join(path, 'notes.txt'), 'keep');
  expectUnchanged(['0.10.0', '0.9.0']);
});

it.each([
  'git', 'missing schema', 'malformed schema', 'wrong version', 'missing commands', 'invalid errors',
  'init', 'claim', 'empty events', 'malformed event', 'incomplete event', 'wrong event id', 'empty tasks', 'invalid task',
  'list limit', 'decision list', 'all decisions',
])(
  'preserves a registered capture on %s', fault => {
    expectUnchanged(['0.9.0'], fault);
  },
);

it.each(['../0.10.0', 'latest', '^1.0.0', '1.0.0-rc.01', '1.0.0-rc/1'])(
  'rejects %s without publishing any part of the batch', version => {
    expectUnchanged(['0.9.0', version]);
  },
);

it('rejects unsafe inventory entries even for named captures', () => {
  writeFileSync(inventory, '["0.9.0","../bad"]');
  expectUnchanged(['0.9.0']);
});

it('normalizes the inventory without removing unrelated files in a refreshed release', () => {
  writeFileSync(inventory, '["0.9.0","0.9.0"]');
  const notes = join(journals, '0.9.0', 'notes.txt');
  writeFileSync(notes, 'keep');
  const result = run(['0.9.0']);
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(readFileSync(inventory, 'utf8'))).toEqual(['0.9.0']);
  expect(readFileSync(notes, 'utf8')).toBe('keep');
});

it('keeps old captures and drops new ones when the last installation fails', () => {
  expect(expectUnchanged(['0.9.0', '0.10.0', '0.11.0'], 'install')).toContain('install failed');
});

it('restores old captures and removes additions on inventory publication failure', () => {
  expect(expectUnchanged(['0.9.0', '0.10.0'], 'publish')).toContain('inventory publication failed');
});

it('reports a successful publication and the retained staging path when cleanup fails', () => {
  const result = run(['0.9.0', '0.10.0'], 'cleanup');
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(readFileSync(inventory, 'utf8'))).toEqual(['0.9.0', '0.10.0']);
  for (const version of ['0.9.0', '0.10.0']) {
    expect(readdirSync(join(journals, version, 'events', '2026-10'))).toEqual(['01M3W49W30EH4ZTE47CCD7N6R9.json']);
  }
  const stage = readdirSync(fixtures).find(name => name.startsWith('.capture-'));
  expect(stage).toBeDefined();
  expect(result.stderr).toContain(join(fixtures, stage!));
  expect(result.stderr).toMatch(/warning.*published/i);
  expect(result.stderr).toContain('cleanup denied');
});

it('keeps the publication error when cleanup also fails after rollback', () => {
  const result = run(['0.9.0', '0.10.0'], 'publish and cleanup');
  expect(result.status).toBeGreaterThan(0);
  expect(result.stderr).toContain('inventory publication failed');
  expect(result.stderr).toContain('cleanup denied');
  expect(readFileSync(inventory, 'utf8')).toBe('[ "0.9.0" ]\n');
  expect(readdirSync(journals)).toEqual(['0.9.0']);
  expect(readdirSync(join(journals, '0.9.0', 'events', '2026-10'))).toEqual([oldId + '.json']);
});
