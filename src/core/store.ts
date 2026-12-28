import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, sep } from 'node:path';
import { readJournalFiles } from './journal-reader.js';
import { decodeEvent, parse, serialize, type FlowEvent } from './event.js';

/**
 * The on-disk event journal.
 *
 * Public reads are synchronous (ADR-005). For large journals the reader
 * overlaps file I/O while keeping parsing and ordering on this thread.
 */

/** Share of unreadable events above which staying silent is unsafe. */
export const SYSTEMIC_CORRUPTION_RATIO = 0.2;

export function dataDir(root: string): string {
  return join(root, '.kadence');
}

export function eventsDir(root: string): string {
  return join(dataDir(root), 'events');
}

/**
 * Compacted events: one file per month.
 *
 * Conflicts are impossible here by construction — nobody writes old events any
 * more, so merging two archives of the same month yields identical content.
 */
export function archiveDir(root: string): string {
  return join(eventsDir(root), 'archive');
}

function monthOf(ts: string): string {
  return ts.slice(0, 7); // YYYY-MM
}

/**
 * Appends an event to the journal.
 *
 * `mkdir -p` runs on every write, and that is not excess caution: git does not
 * version empty directories, so the month folder disappears when you switch to
 * a branch that had no events that month.
 */
export function append(root: string, event: FlowEvent): void {
  const dir = join(eventsDir(root), monthOf(event.ts));
  mkdirSync(dir, { recursive: true });

  const target = join(dir, `${event.id}.json`);
  const tmp = join(dir, `.${event.id}.tmp`);

  // Temp file first, then rename: an interrupted process leaves no
  // half-written event behind.
  //
  // The trailing newline makes `cat`, `grep` and `git diff` treat the event as
  // a proper text line instead of gluing files together.
  writeFileSync(tmp, `${serialize(event)}\n`, 'utf8');
  renameSync(tmp, target);
}

/** The cache tracks files, including archives, duplicate IDs and unfamiliar event types. */
export interface JournalFingerprint {
  lastEventId: string;
  count: number;
  bytes: number;
}

export interface ReadResult {
  fingerprint: JournalFingerprint;
  events: FlowEvent[];
  /** Paths of events that could not be read. */
  corrupted: string[];
  /** How many events were skipped as written by a newer kadence. */
  unknownTypes: number;
  /** Enough corruption that this is no longer a one-off failure. */
  systemicCorruption: boolean;
}

export function readAll(root: string): ReadResult {
  const base = eventsDir(root);
  const events: FlowEvent[] = [];
  const corrupted: string[] = [];
  const seen = new Set<string>();
  let unknownTypes = 0;

  const archivePrefix = archiveDir(root) + sep;
  const files = listJsonFiles(base);
  const fingerprint = { lastEventId: '', count: files.length, bytes: 0 };

  let index = 0;
  for (const text of readJournalFiles(files)) {
    const file = files[index++]!;
    const id = basename(file, '.json');
    if (id > fingerprint.lastEventId) fingerprint.lastEventId = id;
    if (text === null) {
      corrupted.push(file);
      continue;
    }
    fingerprint.bytes += Buffer.byteLength(text);

    // An archive holds an array of events, not a single event.
    if (file.startsWith(archivePrefix)) {
      let batch: unknown;
      try {
        batch = JSON.parse(text);
      } catch {
        corrupted.push(file);
        continue;
      }
      if (!Array.isArray(batch)) {
        corrupted.push(file);
        continue;
      }
      for (const item of batch) {
        const one = decodeEvent(item);
        if (one.unknownType) {
          unknownTypes++;
        } else if (one.error !== null || one.event === null) {
          corrupted.push(file);
        } else if (!seen.has(one.event.id)) {
          seen.add(one.event.id);
          events.push(one.event);
        }
      }
      continue;
    }

    const r = parse(text);
    if (r.unknownType) {
      unknownTypes++;
      continue;
    }
    if (r.error !== null || r.event === null) {
      corrupted.push(file);
      continue;
    }
    // A cherry-pick can land the same event on two branches.
    if (seen.has(r.event.id)) continue;
    seen.add(r.event.id);
    events.push(r.event);
  }

  // Ordering by id, not by filesystem traversal — invariant I1.
  events.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const total = events.length + corrupted.length;
  return {
    fingerprint,
    events,
    corrupted,
    unknownTypes,
    systemicCorruption: total > 0 && corrupted.length / total > SYSTEMIC_CORRUPTION_RATIO,
  };
}

/**
 * `withFileTypes` is deliberate: without it every file costs a separate
 * statSync, and on 10,000 events that is ten thousand syscalls — measured as
 * the main reason the guardrail was exceeded.
 */
function listJsonFiles(dir: string): string[] {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return []; // no folder means an empty journal, not an error
  }

  const out: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsonFiles(full));
    else if (entry.name.endsWith('.json')) out.push(full);
  }
  return out;
}

export interface CompactResult {
  archivedMonths: string[];
  archivedEvents: number;
  /**
   * Archive files that exist but could not be read, by path. The month each
   * one belongs to was left untouched — sources and all — so that a damaged
   * archive costs disk space rather than history.
   */
  skipped: string[];
}

/**
 * Folds events from months older than `keepFromMonth` into one file per month.
 *
 * Without compaction the working copy swells to 39 MB per 10,000 events: the
 * filesystem spends a 4 KB block on a 200-byte event (measured in the spike).
 *
 * Hot months are left alone: that is where concurrent writes happen, and where
 * one file per event is what delivers zero conflicts.
 */
/**
 * One archive file's events, `[]` when there is no such file — and `null` when
 * the file is there and cannot be read.
 *
 * The three cases must stay distinct. An archive is the only copy of every
 * event compacted before it, so a caller that reads "unreadable" as "absent"
 * is one write away from replacing months of history with whatever batch it
 * happens to be holding.
 */
function readArchive(path: string): FlowEvent[] | null {
  if (!existsSync(path)) return [];
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(raw)) return null;
    const events: FlowEvent[] = [];
    for (const item of raw) {
      const { event } = decodeEvent(item);
      if (event === null) return null;
      events.push(event);
    }
    return events;
  } catch {
    return null;
  }
}

export interface CompactionPlan {
  months: Array<{ month: string; events: number }>;
  events: number;
}

/**
 * Events still in loose files in months before `beforeMonth` — what
 * `compact` would fold away.
 *
 * Names only, no reads: it is asked on every `prime`. Reading, not folding,
 * is what a long journal costs — at 10,000 events the fold takes 3 ms and
 * reading the files 171 ms; compacted, 17 ms (KAD-48).
 */
export function looseEventCount(root: string, beforeMonth: string): number {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(eventsDir(root), { withFileTypes: true });
  } catch {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'archive' || entry.name >= beforeMonth) continue;
    try {
      count += readdirSync(join(eventsDir(root), entry.name)).filter((f) => f.endsWith('.json')).length;
    } catch {
      // A month that cannot be listed is a month that cannot be compacted either.
    }
  }
  return count;
}

/**
 * What `compact` would do, without doing it.
 *
 * Read-only on purpose: the dry run and the summary line both need the answer,
 * and neither may write. Counts parse each file the way the archive would, so
 * a corrupted event that compaction skips is not counted as archived either.
 */
export function compactionPlan(root: string, keepFromMonth: string): CompactionPlan {
  const base = eventsDir(root);
  const months: Array<{ month: string; events: number }> = [];
  let total = 0;

  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return { months: [], events: 0 };
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'archive') continue;
    if (entry.name >= keepFromMonth) continue;
    // Counted against the archive that is already there: re-archiving an
    // event that is in it moves nothing, and saying otherwise would make the
    // dry run and the summary disagree.
    // A month whose archive is unreadable will be skipped, not archived; the
    // plan says so by counting nothing already filed rather than guessing.
    const archive = readArchive(join(archiveDir(root), `${entry.name}.json`));
    if (archive === null) continue;
    const already = new Set(archive.map((e) => e.id));
    let count = 0;
    let unreadable = false;
    for (const file of listJsonFiles(join(base, entry.name))) {
      const e = parse(readFileSync(file, 'utf8')).event;
      if (e === null) unreadable = true;
      else if (!already.has(e.id)) count += 1;
    }
    // compact() leaves such a month alone; the plan must not promise otherwise.
    if (unreadable || count === 0) continue;
    months.push({ month: entry.name, events: count });
    total += count;
  }

  months.sort((a, b) => (a.month < b.month ? -1 : 1));
  return { months, events: total };
}

export function compact(root: string, keepFromMonth: string): CompactResult {
  const base = eventsDir(root);
  const archived: string[] = [];
  const skipped: string[] = [];
  let count = 0;

  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    return { archivedMonths: [], archivedEvents: 0, skipped: [] };
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'archive') continue;
    if (entry.name >= keepFromMonth) continue;

    const monthDir = join(base, entry.name);
    const files = listJsonFiles(monthDir);
    const batch: FlowEvent[] = [];

    let unreadable = false;
    for (const file of files) {
      const r = parse(readFileSync(file, 'utf8'));
      if (r.event !== null) batch.push(r.event);
      else unreadable = true;
    }
    // The directory is deleted once its events are archived, so every file in
    // it has to be one this version can carry into the archive. An event from
    // a newer kadence, or a damaged file, would be deleted rather than moved —
    // the month is left whole instead (found reviewing ADR-014, where doc.*
    // became the first types an older teammate's compact could meet).
    if (unreadable) {
      skipped.push(monthDir);
      continue;
    }
    if (batch.length === 0) continue;

    // An archive for this month may already exist: a branch that compacted
    // earlier, merged, and then delivered more events for the same month —
    // `append` files an event by its own `ts`, so a January event written
    // today lands in a January directory next to an archived January.
    // Overwriting here deleted every event already archived, silently, in a
    // journal whose whole promise is that nothing is ever lost.
    mkdirSync(archiveDir(root), { recursive: true });
    const target = join(archiveDir(root), `${entry.name}.json`);
    const existing = readArchive(target);
    if (existing === null) {
      // Stop before the first write. Overwriting would drop every event the
      // archive already holds, and `rmSync` below would then drop the sources
      // too — two silent losses from one unreadable file.
      skipped.push(target);
      continue;
    }
    const merged = new Map<string, FlowEvent>();
    for (const e of existing) merged.set(e.id, e);
    let added = 0;
    for (const e of batch) {
      if (!merged.has(e.id)) added += 1;
      merged.set(e.id, e);
    }

    const all = [...merged.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    const tmp = `${target}.tmp`;
    // Archive first, delete the sources only after: an interrupted process
    // must never leave the journal without its events.
    writeFileSync(tmp, JSON.stringify(all), 'utf8');
    renameSync(tmp, target);

    rmSync(monthDir, { recursive: true, force: true });
    archived.push(entry.name);
    count += added;
  }

  return { archivedMonths: archived.sort(), archivedEvents: count, skipped: skipped.sort() };
}
