import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, cpSync, readdirSync, readFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { readAll } from '../src/core/store.js';
import { project } from '../src/core/projection.js';
import inventory from './fixtures/journal-versions.json';

/**
 * A journal written by any released kadence folds, with today's code, into
 * what that version itself said it held (KAD-59, gate G3 in DOC-32).
 *
 * The journal lives in other people's repositories and outlives the version
 * that wrote it. In the neighbouring tools the most common reason people left
 * was an upgrade that lost their data (discovery 2026-09-30). So the fixtures
 * are not hand-written: scripts/make-fixtures.mjs installs every published
 * minor version from npm, drives it through one scenario, and keeps both the
 * events it wrote and its own `task list` / `decision list` answers. A change
 * that folds an old journal differently fails here, before a release.
 */

const FIXTURES = join(import.meta.dirname, 'fixtures', 'journals');
const versions = readdirSync(FIXTURES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));

const fullReplay = ['0.11.0', '0.12.1', '0.12.2'];

type Listed = Record<string, unknown> & { id: string };

interface View {
  version: string;
  commands: Array<{ command: string; ok: boolean }>;
  tasks: { tasks: Array<Listed & { comments: object[]; criteria: object[] }> } | null;
  decisions: { decisions: Listed[] } | null;
}

/** The fixture's events, read by the real reader from a real `.kadence/`. */
function withJournal<T>(version: string, run: (root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), `kadence-compat-${version}-`));
  try {
    mkdirSync(join(root, '.kadence'), { recursive: true });
    cpSync(join(FIXTURES, version, 'events'), join(root, '.kadence', 'events'), { recursive: true });
    return run(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const viewOf = (version: string): View =>
  JSON.parse(readFileSync(join(FIXTURES, version, 'view.json'), 'utf8')) as View;

// The independently recorded 0.10.0 scenario catches substitutions even if
// every new snapshot was regenerated with the same changed commands.
const scenarioCommands = viewOf('0.10.0').commands.map((c) => c.command);

// Match by ULID, regardless of list order. Only today's answer may gain fields.
function expectReplay<K extends 'tasks' | 'decisions'>(
  cwd: string, key: K, captured: Record<K, Listed[]>, args: string[],
) {
  const output = execFileSync(process.execPath, [resolve('dist/cli.js'), ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'user.email',
      GIT_CONFIG_VALUE_0: 'fixture@example.com',
    },
  });
  const current = JSON.parse(output) as Record<K, Listed[]>;
  const byId = (a: Listed, b: Listed) => a.id.localeCompare(b.id);
  expect({ ...current, [key]: current[key].toSorted(byId) }).toMatchObject({
    ...captured, [key]: captured[key].toSorted(byId),
  });
}

describe('journals written by every released version', () => {
  it('has a journal directory for every release in the inventory', () => {
    expect(versions).toEqual(inventory);
  });

  it('keeps all minor lines through 0.12 even if the inventory shrinks', () => {
    const minors = new Set(inventory.map((v) => v.split('.').slice(0, 2).join('.')));
    for (let minor = 1; minor <= 12; minor++) {
      expect(minors).toContain(`0.${minor}`);
    }
    expect(inventory).toEqual(expect.arrayContaining(fullReplay));
  });

  describe.each(versions)('%s', (version) => {
    const read = withJournal(version, readAll);
    const state = project(read.events);
    const view = viewOf(version);

    it('records the view of the named release', () => {
      expect(view.version).toBe(version);
    });

    it('reads every event: none corrupted, none of an unknown type', () => {
      expect(read.corrupted).toEqual([]);
      expect(read.unknownTypes).toBe(0);
      expect(read.events.length).toBeGreaterThan(0);
    });

    it('folds without rejecting anything that version accepted', () => {
      expect(state.rejected.map((e) => e.type)).toEqual([]);
    });

    it('agrees with that version on every task it listed', () => {
      const listed = view.tasks?.tasks ?? [];
      expect(listed.length).toBeGreaterThan(0);
      for (const old of listed) {
        const now = state.tasks.find((t) => t.id === old['id']);
        expect(now, `${version} ${String(old['label'])}`).toBeDefined();
        for (const field of ['label', 'title', 'status', 'type', 'priority', 'assignee', 'estimate'] as const) {
          if (field in old) expect((now as unknown as Record<string, unknown>)[field], `${version} ${String(old['label'])}.${field}`).toEqual(old[field]);
        }
        if (Array.isArray(old['labels'])) {
          expect([...now!.labels].sort(), `${version} ${String(old['label'])}.labels`).toEqual([...(old['labels'] as string[])].sort());
        }
      }
    });

    it('agrees with that version on every decision, superseded ones included', () => {
      const listed = view.decisions?.decisions ?? [];
      for (const old of listed) {
        const now = state.decisions.find((d) => d.id === old['id']);
        expect(now, `${version} ${String(old['label'])}`).toBeDefined();
        expect(now!.label).toBe(old['label']);
        expect(now!.title).toBe(old['title']);
        // The state holds the ULID (I7); a version's JSON may have printed the
        // label. Either way it must name the same decision.
        if ('supersededBy' in old) {
          const by = now!.supersededBy === null ? null : state.decisions.find((d) => d.id === now!.supersededBy);
          const expected = old['supersededBy'];
          expect(expected === null ? now!.supersededBy : [by?.id, by?.label], `${version} ${String(old['label'])}.supersededBy`).toEqual(
            expected === null ? null : expect.arrayContaining([expected]),
          );
        }
      }
    });

    if (fullReplay.includes(version)) {
      it('captures the complete scenario, including events invisible in both lists', () => {
        expect(read.events).toHaveLength(26);
        expect(view.commands).toHaveLength(24);
        expect(view.commands.map((c) => c.command)).toEqual(scenarioCommands);
        for (const c of view.commands) expect(c.ok, c.command).toBe(true);
        expect(view.tasks).toMatchObject({ schema: 'kadence/v1', ok: true, tasksTotal: 4, tasksOffset: 0, cycles: [] });
        expect(view.decisions).toMatchObject({ schema: 'kadence/v1', ok: true, decisionsTotal: 2, decisionsOffset: 0 });
        expect(view.tasks?.tasks).toHaveLength(4);
        expect(view.decisions?.decisions).toHaveLength(2);

        // A field dropped from the fixture would look like an addition in
        // today's output. Pin the widths of the published records only.
        for (const task of view.tasks!.tasks) {
          // 0.12 added start and rank.
          expect(Object.keys(task), task.id).toHaveLength(version === '0.11.0' ? 23 : 25);
          for (const comment of task.comments) expect(Object.keys(comment)).toHaveLength(5);
          for (const criterion of task.criteria) expect(Object.keys(criterion)).toHaveLength(5);
        }
        for (const decision of view.decisions!.decisions) {
          expect(Object.keys(decision), decision.id).toHaveLength(13);
        }
      });

      it('replays all fields of the published task and decision lists by ID', () => {
        withJournal(version, (cwd) => {
          execFileSync('git', ['init', '-q'], { cwd });
          expectReplay(cwd, 'tasks', view.tasks!, ['task', 'list', '--json', '--limit', '0']);
          expectReplay(cwd, 'decisions', view.decisions!, ['decision', 'list', '--all', '--json']);
        });
      });
    }

    it('folds to the same state whatever order the files are read in (I1)', () => {
      const reversed = project([...read.events].reverse());
      expect(JSON.stringify(reversed.tasks)).toBe(JSON.stringify(state.tasks));
      expect(JSON.stringify(reversed.decisions)).toBe(JSON.stringify(state.decisions));
    });
  });
});
