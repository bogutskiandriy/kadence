#!/usr/bin/env node
/**
 * Writes a journal with every published minor version of kadence, for the
 * compatibility test (KAD-59, gate G3 in DOC-32).
 *
 *   node scripts/make-fixtures.mjs [version ...]
 *   node scripts/make-fixtures.mjs --schema-only [version ...]
 *
 * Each version is installed from npm into a scratch directory and driven
 * through the same scenario. What it wrote under .kadence/events is copied to
 * test/fixtures/journals/<version>/, beside view.json: what that version
 * itself said about the journal (task list, decision list) and which commands
 * it accepted. The compatibility test folds the events with today's code and
 * holds it to that view — so the fixture is what a user's repository really
 * contains, not what we remember the format to have been.
 *
 * Beside them, schema.json: the contract that version published, for the
 * test that holds `schema --json` to only ever gaining (G3). --schema-only
 * writes just that, leaving a committed journal and its ULIDs as they are.
 *
 * Run by hand with the new X.Y.Z, then git add test/fixtures/journals/X.Y.Z
 * test/fixtures/journal-versions.json together. Omit versions to refresh the
 * inventory's releases. --schema-only works only on registered journals.
 * npm needs registry access. kadence itself makes no network call.
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const FIXTURES = join(ROOT, 'test', 'fixtures');
const INVENTORY = 'journal-versions.json';
const compareVersions = (a, b) => a.localeCompare(b, 'en', { numeric: true });
const args = process.argv.slice(2);
const schemaOnly = args.includes('--schema-only');
const named = args.filter((a) => a !== '--schema-only');
const inventory = JSON.parse(readFileSync(join(FIXTURES, INVENTORY), 'utf8'));
if (!Array.isArray(inventory)) throw new Error(`Expected a version array in ${INVENTORY}`);

// Exact npm releases, including prereleases like 1.0.0-rc.1. Numeric
// identifiers cannot have leading zeros. No ranges, paths or dist-tags.
function exactVersion(version) {
  if (typeof version !== 'string') return false;
  const match = /^(0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}(?:-([a-zA-Z0-9.-]+))?$/.exec(version);
  return match && (!match[2] || match[2].split('.').every(id => id && !/^0\d+$/.test(id)));
}
for (const version of [...inventory, ...named]) {
  if (!exactVersion(version)) throw new Error(`Expected an exact release version, got ${JSON.stringify(version)}`);
}
const versions = [...new Set(named.length ? named : inventory)];

/**
 * One scenario for every version. Later commands do not exist in early
 * versions; a refusal is recorded, not treated as a failure — the fixture is
 * whatever that version could write.
 */
const SCENARIO = [
  ['init', '--no-hooks'],
  ['task', 'add', 'Fix login on Safari', '-d', 'The cookie is dropped on redirect', '--type', 'bug', '--priority', 'high'],
  ['task', 'add', 'Export to CSV', '--type', 'story', '--estimate', '5'],
  ['task', 'add', 'Update dependencies'],
  ['task', 'add', 'Remove the legacy importer'],
  ['task', 'move', 'KAD-1', 'in_progress'],
  ['task', 'assign', 'KAD-2', 'dev@example.com'],
  ['task', 'block', 'KAD-3', 'KAD-1'],
  ['task', 'claim', 'KAD-2'],
  ['task', 'comment', 'KAD-1', 'Reproduced on Safari 17.4'],
  ['task', 'ac', 'add', 'KAD-2', 'Exports ten thousand rows'],
  ['task', 'ac', 'check', 'KAD-2', '1'],
  ['task', 'edit', 'KAD-1', '--add-label', 'auth'],
  ['task', 'move', 'KAD-1', 'done'],
  ['task', 'move', 'KAD-4', 'cancelled'],
  ['decision', 'add', 'Identify tasks by ULID', '--why', 'Clocks disagree between machines', '--rejected', 'Auto-increment: collides across branches'],
  ['decision', 'add', 'Identify everything by ULID', '--why', 'Notes and decisions need the same guarantee', '--supersedes', 'DEC-1'],
  ['note', 'Safari drops the cookie on a 302', '--task', 'KAD-1'],
  ['sprint', 'create', 'Sprint 1'],
  ['sprint', 'add', 'KAD-2', '--sprint', 'Sprint 1'],
  ['milestone', 'create', '1.0'],
  ['milestone', 'add', 'KAD-3', '--milestone', '1.0'],
  ['doc', 'add', 'How login works', '--body', 'Sessions live in a cookie.', '--task', 'KAD-1'],
  ['doc', 'edit', 'DOC-1', '--body', 'Sessions live in a cookie set after the redirect.'],
];

function run(cwd, cmd, args) {
  const r = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, KADENCE_SOURCE: 'agent', NO_COLOR: '1', EDITOR: 'true', VISUAL: 'true' },
  });
  if (r.error) throw r.error;
  if (r.signal) throw new Error(`${cmd} terminated by ${r.signal}`);
  return { ok: r.status === 0, out: r.stdout ?? '', err: r.stderr ?? '' };
}

function validList(items) {
  return Array.isArray(items) && items.length > 0 && items.every(item => typeof item?.id === 'string' && item.id);
}

function list(repo, cli, entity, flags) {
  const result = run(repo, 'node', [cli, entity, 'list', '--json', ...flags]);
  if (!result.ok) throw new Error(`${entity} list: ${result.err}`);
  const view = JSON.parse(result.out);
  if (!view?.ok || !validList(view[entity + 's'])) throw new Error(`Invalid ${entity} list`);
  return view;
}

// Check the common journal envelope and monthly layout before copying or
// replacing an event tree. Compatibility CI still owns type-specific replay.
const ULID = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{26}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?(Z|[+-]\d{2}:\d{2})$/;
function validEvent(e) {
  return typeof e?.id === 'string' && ULID.test(e.id) &&
    typeof e.entity === 'string' && ULID.test(e.entity) &&
    typeof e.type === 'string' && e.type.length > 0 &&
    typeof e.actor === 'string' && e.actor.length > 0 &&
    typeof e.ts === 'string' && ISO.test(e.ts) && !Number.isNaN(Date.parse(e.ts)) &&
    (e.source === 'human' || e.source === 'agent') &&
    (e.data === undefined || (e.data !== null && typeof e.data === 'object' && !Array.isArray(e.data)));
}

function checkEvents(dir) {
  let count = 0;
  for (const month of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, month.name);
    if (!month.isDirectory() || !/^\d{4}-\d{2}$/.test(month.name)) throw new Error(`Unexpected path: ${path}`);
    for (const file of readdirSync(path, { withFileTypes: true })) {
      const eventPath = join(path, file.name);
      if (!file.isFile() || !file.name.endsWith('.json')) throw new Error(`Unexpected path: ${eventPath}`);
      const event = JSON.parse(readFileSync(eventPath, 'utf8'));
      if (!validEvent(event) || file.name !== event.id + '.json' || month.name !== event.ts.slice(0, 7)) {
        throw new Error(`Invalid event at ${eventPath}`);
      }
      count++;
    }
  }
  if (!count) throw new Error(`No events in ${dir}`);
}

function captureSchema(install, cli, version, dest) {
  const schema = run(install, 'node', [cli, 'schema', '--json']);
  if (!schema.ok) throw new Error(`${version} schema: ${schema.err}`);
  const { ok, contract } = JSON.parse(schema.out);
  if (!ok || contract?.tool?.version !== version ||
      !Array.isArray(contract.commands) || !contract.commands.length ||
      !contract.commands.every(c => typeof c?.name === 'string' && (c.flags == null || Array.isArray(c.flags))) ||
      !Array.isArray(contract.errors) || !contract.errors.length ||
      !contract.errors.every(e => typeof e?.code === 'string')) {
    throw new Error(`${version}: invalid schema contract`);
  }
  writeFileSync(join(dest, 'schema.json'), schema.out);
}

function capture(version, dest) {
  if (schemaOnly && version === '0.1.5') return 'no schema command';
  mkdirSync(dest, { recursive: true });
  const work = mkdtempSync(join(tmpdir(), `kadence-fixture-${version}-`));
  try {
    const install = join(work, 'install');
    mkdirSync(install);
    writeFileSync(join(install, 'package.json'), '{"private":true}');
    const npm = run(install, 'npm', ['install', `kadence@${version}`, '--ignore-scripts', '--no-audit', '--no-fund']);
    if (!npm.ok) throw new Error(`npm install kadence@${version}: ${npm.err}`);
    const pkg = JSON.parse(readFileSync(join(install, 'node_modules', 'kadence', 'package.json'), 'utf8'));
    if (pkg.version !== version) throw new Error(`Requested kadence@${version}, installed kadence@${pkg.version}`);
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin.kadence;
    const cli = join(install, 'node_modules', 'kadence', bin);

    if (version !== '0.1.5') captureSchema(install, cli, version, dest);
    if (schemaOnly) return 'schema.json written';

    const repo = join(work, 'repo');
    mkdirSync(repo);
    for (const args of [['init', '-q'], ['config', 'user.email', 'fixture@example.com'], ['config', 'user.name', 'Fixture']]) {
      const git = run(repo, 'git', args);
      if (!git.ok) throw new Error(`git ${args.join(' ')}: ${git.err}`);
    }

    const commands = [];
    for (const args of SCENARIO) {
      // Hooks became opt-out in 0.8.0. Earlier releases need plain init.
      const actual = args[0] === 'init' && compareVersions(version, '0.8.0') < 0 ? ['init'] : args;
      const r = run(repo, 'node', [cli, ...actual]);
      const command = args.join(' ');
      // The first three minor lines lack claim, acceptance criteria and label edits.
      const optional = /^0\.[1-3]\./.test(version) && /^(task claim |task ac |task edit )/.test(command);
      if (!r.ok && !optional) throw new Error(`${version} ${command}: ${r.err}`);
      commands.push({ command, ok: r.ok });
    }

    // Lists gained pagination in 0.7. Earlier than 0.3, decisions had no JSON list at all.
    const tasks = list(repo, cli, 'task', compareVersions(version, '0.7.0') < 0 ? [] : ['--limit', '0']);
    const decisions = compareVersions(version, '0.3.0') < 0 ? null : list(repo, cli, 'decision', ['--all']);

    const events = join(repo, '.kadence', 'events');
    checkEvents(events);
    cpSync(events, join(dest, 'events'), { recursive: true });
    writeFileSync(
      join(dest, 'view.json'),
      `${JSON.stringify({ version, commands, tasks, decisions }, null, 2)}\n`,
    );
    const accepted = commands.filter((c) => c.ok).length;
    return `${accepted}/${commands.length} commands accepted`;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// Refuse symlinks and unexpected files rather than replacing unrelated data.
function present(path, directory) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (!entry) return false;
  if (directory ? !entry.isDirectory() : !entry.isFile()) throw new Error(`Unexpected file type at ${path}`);
  return true;
}

// Catch aliases before staging, even when this filesystem distinguishes case.
const journals = join(FIXTURES, 'journals');
const existing = present(journals, true) ? readdirSync(journals).filter(exactVersion) : [];
const spellings = new Map();
for (const version of [...inventory, ...named, ...existing]) {
  const key = version.toLowerCase();
  const other = spellings.get(key);
  if (other && other !== version) throw new Error(`Conflicting release names: ${other} and ${version}`);
  spellings.set(key, version);
}

for (const version of versions) {
  const dir = join(journals, version);
  const events = join(dir, 'events');
  const hasEvents = present(dir, true) && present(events, true);
  if (schemaOnly) {
    if (!inventory.includes(version) || !hasEvents) throw new Error(`Missing registered journal: ${version}`);
    const view = JSON.parse(readFileSync(join(dir, 'view.json'), 'utf8'));
    if (view?.version !== version || !validList(view.tasks?.tasks)) throw new Error(`Invalid view for ${version}`);
  }
  if (hasEvents) checkEvents(events);
}

// All writes finish on the destination filesystem before the first rename.
// Replace only generated paths in existing releases. Publish the inventory last.
const stage = mkdtempSync(join(FIXTURES, '.capture-'));
const undo = [];
function publish(path) {
  const src = join(stage, path);
  const dest = join(FIXTURES, path);
  const directory = lstatSync(src).isDirectory();
  if (present(dest, directory)) {
    if (directory && basename(path) !== 'events') {
      for (const file of readdirSync(src)) publish(join(path, file));
      return;
    }
    const backup = join(stage, `backup-${undo.length}`);
    renameSync(dest, backup);
    undo.push(() => renameSync(backup, dest));
  }
  renameSync(src, dest);
  undo.push(() => renameSync(dest, src));
}

// Once publication or rollback has finished, cleanup cannot change its outcome.
function cleanupStage(outcome) {
  try {
    rmSync(stage, { recursive: true, force: true });
  } catch (error) {
    console.warn(`Warning: ${outcome}. Could not remove staging directory ${stage}: ${error.message}`);
  }
}

const messages = [];
try {
  for (const version of versions) {
    const result = capture(version, join(stage, 'journals', version));
    messages.push(`${version}: ${result}`);
  }
  if (!schemaOnly) {
    const updated = [...new Set([...inventory, ...versions])].sort(compareVersions);
    writeFileSync(join(stage, INVENTORY), `${JSON.stringify(updated, null, 2)}\n`);
  }

  if (present(join(stage, 'journals'), true)) publish('journals');
  if (!schemaOnly) publish(INVENTORY);
} catch (error) {
  try {
    for (const restore of undo.reverse()) restore();
  } catch (rollbackError) {
    throw new AggregateError([error, rollbackError], `Rollback failed. Backups kept at ${stage}`);
  }
  cleanupStage('No fixtures changed');
  throw error;
}
cleanupStage('Fixtures published');
for (const message of messages) console.log(message);
