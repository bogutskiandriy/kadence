import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createUlid } from '../src/core/ulid.js';
import { append, readAll, compact, archiveDir, eventsDir } from '../src/core/store.js';
import type { FlowEvent } from '../src/core/event.js';

let root: string;
const gen = createUlid();

function at(month: string, title = 'Task'): FlowEvent {
  const id = gen();
  return {
    id,
    type: 'task.created',
    entity: id,
    actor: 'tester@example.com',
    ts: `${month}-15T10:00:00.000Z`,
    source: 'human',
    data: { title },
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kadence-compact-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('compact', () => {
  it('folds events of an old month into a single file', () => {
    append(root, at('2026-01'));
    append(root, at('2026-01'));
    append(root, at('2026-09'));

    const r = compact(root, '2026-09');
    expect(r.archivedMonths).toEqual(['2026-01']);
    expect(existsSync(join(archiveDir(root), '2026-01.json'))).toBe(true);
  });

  it('leaves a month alone when its archive cannot be read', () => {
    // The archive is the only copy of everything compacted before. Reading it
    // as "no archive yet" and then deleting the month directory would replace
    // it with just the new batch — a silent loss in a journal whose whole
    // promise is that nothing is lost.
    append(root, at('2026-01'));
    append(root, at('2026-09'));
    mkdirSync(archiveDir(root), { recursive: true });
    const target = join(archiveDir(root), '2026-01.json');
    writeFileSync(target, '[{"id":"01AAA', 'utf8'); // truncated mid-write

    const r = compact(root, '2026-09');

    expect(r.skipped).toEqual([target]);
    expect(r.archivedMonths).toEqual([]);
    // Both the damaged archive and the month it would have swallowed survive.
    expect(readFileSync(target, 'utf8')).toBe('[{"id":"01AAA');
    expect(existsSync(join(eventsDir(root), '2026-01'))).toBe(true);
  });

  // A teammate on an older kadence compacting a month that holds events from a
  // newer one. parse() skips those as "from the future", and the month
  // directory used to be deleted after the known events were archived — the
  // newer events with it. Found in review of ADR-014, whose doc.* events are
  // the first new types to reach shared repositories.
  it('leaves a month alone when it holds an event this version cannot read', () => {
    append(root, at('2026-01'));
    const future = { ...at('2026-01'), type: 'from.the_future' } as unknown as FlowEvent;
    const monthDir = join(eventsDir(root), '2026-01');
    writeFileSync(join(monthDir, `${future.id}.json`), JSON.stringify(future), 'utf8');
    append(root, at('2026-09'));

    const r = compact(root, '2026-09');

    expect(r.archivedMonths).toEqual([]);
    expect(r.skipped.some((p) => p.endsWith('2026-01'))).toBe(true);
    expect(existsSync(join(monthDir, `${future.id}.json`))).toBe(true);
  });

  it('leaves a month alone when one of its files is damaged, rather than deleting it', () => {
    append(root, at('2026-01'));
    const monthDir = join(eventsDir(root), '2026-01');
    writeFileSync(join(monthDir, '01ZZZZZZZZZZZZZZZZZZZZZZZZ.json'), '{"id":', 'utf8');
    append(root, at('2026-09'));

    const r = compact(root, '2026-09');

    expect(r.archivedMonths).toEqual([]);
    expect(existsSync(join(monthDir, '01ZZZZZZZZZZZZZZZZZZZZZZZZ.json'))).toBe(true);
  });

  it('preserves the original archive if it contains an unfamiliar event', () => {
    append(root, at('2026-01'));
    mkdirSync(archiveDir(root), { recursive: true });
    const target = join(archiveDir(root), '2026-01.json');
    const original = JSON.stringify([at('2026-01'), { ...at('2026-01'), type: 'future.event' }]);
    writeFileSync(target, original);
    expect(compact(root, '2026-09').skipped).toEqual([target]);
    expect(readFileSync(target, 'utf8')).toBe(original);
    expect(existsSync(join(eventsDir(root), '2026-01'))).toBe(true);
  });

  it('loses no events', () => {
    for (let i = 0; i < 5; i++) append(root, at('2026-01'));
    append(root, at('2026-09'));

    const before = readAll(root).events.map((e) => e.id).sort();
    compact(root, '2026-09');
    const after = readAll(root).events.map((e) => e.id).sort();

    expect(after).toEqual(before);
  });

  it('deletes the sources only after the archive is written', () => {
    append(root, at('2026-01'));
    compact(root, '2026-09');
    expect(existsSync(join(eventsDir(root), '2026-01'))).toBe(false);
    expect(existsSync(join(archiveDir(root), '2026-01.json'))).toBe(true);
  });

  it('leaves hot months alone — concurrent writes are still possible there', () => {
    append(root, at('2026-09'));
    compact(root, '2026-09');
    expect(existsSync(join(eventsDir(root), '2026-09'))).toBe(true);
    // No archive folder at all: we do not create directories for nothing.
    expect(existsSync(archiveDir(root))).toBe(false);
  });

  it('a repeat run breaks nothing', () => {
    append(root, at('2026-01'));
    compact(root, '2026-09');
    const first = readAll(root).events.length;
    compact(root, '2026-09');
    expect(readAll(root).events.length).toBe(first);
  });

  it('the archive stores events as an array — one file instead of thousands', () => {
    for (let i = 0; i < 3; i++) append(root, at('2026-02'));
    compact(root, '2026-09');
    const raw = JSON.parse(readFileSync(join(archiveDir(root), '2026-02.json'), 'utf8'));
    expect(Array.isArray(raw)).toBe(true);
    expect(raw).toHaveLength(3);
  });

  it('archived events are read alongside fresh ones', () => {
    const old = at('2026-01', 'Old');
    append(root, old);
    append(root, at('2026-09', 'Fresh'));
    compact(root, '2026-09');

    const events = readAll(root).events;
    expect(events).toHaveLength(2);
    expect(events.some((e) => e.id === old.id)).toBe(true);
  });

  it('validates each archived value and restores multiline fields just like loose files', () => {
    const task = at('2026-01');
    const batch = [
      { ...task, data: { description: ['First', '', 'Last'] } },
      { ...at('2026-01'), type: 'future.event' },
      { ...at('2026-01'), actor: '' },
    ];
    mkdirSync(archiveDir(root), { recursive: true });
    const path = join(archiveDir(root), '2026-01.json');
    writeFileSync(path, JSON.stringify(batch));

    const read = readAll(root);
    expect(read.events).toEqual([{ ...task, data: { description: 'First\n\nLast' } }]);
    expect(read.unknownTypes).toBe(1);
    expect(read.corrupted).toEqual([path]);
  });

  it('a damaged archive does not hide the rest of the journal', () => {
    append(root, at('2026-01'));
    append(root, at('2026-09'));
    compact(root, '2026-09');
    require('node:fs').writeFileSync(join(archiveDir(root), '2026-01.json'), '[{');

    const r = readAll(root);
    expect(r.events).toHaveLength(1);
    expect(r.corrupted).toHaveLength(1);
  });
});
