import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInit } from '../src/cli/commands/init.js';
import { runTaskAdd, runTaskShow, runTaskDoc } from '../src/cli/commands/task.js';
import { runDecisionAdd, runDecisionShow } from '../src/cli/commands/decision.js';
import { append } from '../src/core/store.js';
import { ulid } from '../src/core/ulid.js';

let dir: string;
const env = {} as NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kadence-doc-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'ana@example.com'], { cwd: dir });
  runInit(dir);
  runTaskAdd(dir, env, 'Fix login');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function shown(): Record<string, unknown> {
  return runTaskShow(dir, env, 'KAD-1').data!['task'] as Record<string, unknown>;
}

describe('a task carries the documents that explain it', () => {
  it('links a document', () => {
    writeFileSync(join(dir, 'DESIGN.md'), '# Design');
    const r = runTaskDoc(dir, env, 'KAD-1', 'DESIGN.md');

    expect(r.ok, r.message).toBe(true);
    expect(shown()['docs']).toEqual(['DESIGN.md']);
  });

  it.skipIf(process.platform === 'win32')('preserves a literal backslash in a POSIX filename', () => {
    const path = 'docs/design\\notes.md';
    const r = runTaskDoc(dir, env, 'KAD-1', path, true);

    expect(r.ok, r.message).toBe(true);
    expect(r.data?.doc).toBe(path);
    expect(shown().docs).toEqual([path]);
    expect(existsSync(join(dir, path))).toBe(true);
  });

  it('links several, without duplicating one linked twice', () => {
    writeFileSync(join(dir, 'A.md'), 'a');
    writeFileSync(join(dir, 'B.md'), 'b');
    runTaskDoc(dir, env, 'KAD-1', 'A.md');
    runTaskDoc(dir, env, 'KAD-1', 'B.md');
    runTaskDoc(dir, env, 'KAD-1', 'A.md');

    expect(shown()['docs']).toEqual(['A.md', 'B.md']);
  });

  it('reuses an existing native Windows link when creating the document', () => {
    const legacy = 'docs\\design.md';
    append(dir, {
      id: ulid(),
      entity: shown().id as string,
      type: 'task.doc_linked',
      actor: 'ana@example.com',
      ts: new Date().toISOString(),
      source: 'human',
      data: { path: legacy },
    });

    const result = runTaskDoc(dir, env, 'KAD-1', 'docs/design.md', true);

    expect(result.ok, result.message).toBe(true);
    expect(result.data).toMatchObject({ created: true, doc: 'docs/design.md' });
    expect(readFileSync(join(dir, 'docs', 'design.md'), 'utf8')).toContain('# Fix login');
    const windows = process.platform === 'win32';
    const task = shown();
    expect(task.docs).toEqual(windows ? [legacy] : [legacy, 'docs/design.md']);
    const history = task.history as { type: string }[];
    expect(history.filter((event) => event.type === 'task.doc_linked')).toHaveLength(windows ? 1 : 2);
  });

  it('is an empty array when nothing is linked, so an agent need not branch', () => {
    expect(shown()['docs']).toEqual([]);
  });

  it('warns about a missing file but records the link', () => {
    const r = runTaskDoc(dir, env, 'KAD-1', 'docs/later.md');
    expect(r.ok).toBe(true);
    expect(r.warnings?.join(' ')).toMatch(/later\.md/);
    expect(shown()['docs']).toEqual(['docs/later.md']);
  });

  // A wiki page is the first thing people reach for, and path resolution
  // quietly folded `https://` into `https:/…` — a string that is neither a URL
  // nor a file, recorded for good in an append-only journal. Documents live in
  // the repository, so the refusal points there.
  it('refuses a URL instead of recording it as a mangled path', () => {
    const url = 'https://acme.atlassian.net/wiki/spaces/ENG/pages/123/Auth';
    const r = runTaskDoc(dir, env, 'KAD-1', url);

    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('invalid_argument');
    expect(r.message).toMatch(/kadence doc add .* --task KAD-1/);
    expect(shown()['docs']).toEqual([]);
  });

  it('task doc add creates nothing on disk for a URL', () => {
    const r = runTaskDoc(dir, env, 'KAD-1', 'https://acme.atlassian.net/wiki/x', true);

    expect(r.ok).toBe(false);
    expect(existsSync(join(dir, 'https:'))).toBe(false);
  });

  it('still takes a file whose name merely contains a colon', () => {
    const r = runTaskDoc(dir, env, 'KAD-1', 'docs/notes:v2.md');
    expect(r.ok, r.message).toBe(true);
  });

  it('refuses to link to a task that does not exist', () => {
    const r = runTaskDoc(dir, env, 'KAD-9', 'A.md');
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe('task_not_found');
  });
});

describe('a task carries the decisions made about it', () => {
  it('records decision documents with forward slashes', () => {
    const path = join('docs', 'design.md');
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, path), '# Design');
    const r = runDecisionAdd(dir, env, 'Use the new design', { why: 'It reduces steps.', docs: [path] });

    expect(r.ok, r.message).toBe(true);
    expect(r.warnings).toEqual([]);
    const shown = runDecisionShow(dir, env, 'DEC-1');
    expect(shown.data?.decision).toMatchObject({ docs: ['docs/design.md'] });
  });

  it('surfaces current decisions in task show', () => {
    runDecisionAdd(dir, env, 'Session cookie stays', { why: 'The redirect drops it.', task: 'KAD-1' });

    const decisions = shown()['decisions'] as { label: string; why: string }[];
    expect(decisions).toHaveLength(1);
    expect(decisions[0]!.why).toMatch(/redirect/);
  });

  it('hides superseded ones — the same safe default as decision list', () => {
    runDecisionAdd(dir, env, 'Use Thrift', { why: 'fastest', task: 'KAD-1' });
    runDecisionAdd(dir, env, 'Use Avro', {
      why: 'schema evolution',
      task: 'KAD-1',
      supersedes: 'DEC-1',
    });

    const decisions = shown()['decisions'] as { label: string }[];
    expect(decisions.map((d) => d.label)).toEqual(['DEC-2']);
  });

  it('leaves decisions an empty array when none were recorded', () => {
    expect(shown()['decisions']).toEqual([]);
  });

  it('does not carry decisions belonging to another task', () => {
    runTaskAdd(dir, env, 'Another');
    runDecisionAdd(dir, env, 'About the other one', { why: 'w', task: 'KAD-2' });

    expect(shown()['decisions']).toEqual([]);
  });
});

describe('superseding must not detach the reasoning from the work', () => {
  // Found by installing the tarball and using it, not by the suite: superseding
  // a decision left the task with no decisions at all, because the replacement
  // did not repeat --task. Losing the why is the one outcome this feature
  // exists to prevent.
  it('the replacement inherits the task the superseded decision was about', () => {
    runDecisionAdd(dir, env, 'Use Thrift', { why: 'fastest', task: 'KAD-1' });
    runDecisionAdd(dir, env, 'Use Avro', { why: 'schema evolution', supersedes: 'DEC-1' });

    const decisions = shown()['decisions'] as { label: string }[];
    expect(decisions.map((d) => d.label)).toEqual(['DEC-2']);
  });

  it('an explicit task on the replacement wins over the inherited one', () => {
    runTaskAdd(dir, env, 'Another');
    runDecisionAdd(dir, env, 'About the first', { why: 'w', task: 'KAD-1' });
    runDecisionAdd(dir, env, 'Moved elsewhere', {
      why: 'w',
      task: 'KAD-2',
      supersedes: 'DEC-1',
    });

    expect(shown()['decisions']).toEqual([]);
  });

  it('does not invent a task when the superseded decision had none', () => {
    runDecisionAdd(dir, env, 'Project-wide', { why: 'w' });
    runDecisionAdd(dir, env, 'Still project-wide', { why: 'w', supersedes: 'DEC-1' });

    expect(shown()['decisions']).toEqual([]);
  });
});

describe('task doc add — create and link', () => {
  it('creates the template at a native path and records the link with forward slashes', () => {
    runTaskAdd(dir, env, 'Design the fold', {});
    const path = join('docs', 'design.md');
    const r = runTaskDoc(dir, env, 'KAD-2', path, true);
    expect(r.ok).toBe(true);
    expect(r.message).toContain('Created docs/design.md');
    expect(r.data!['created']).toBe(true);
    expect(r.data!['doc']).toBe('docs/design.md');

    const written = readFileSync(join(dir, path), 'utf8');
    expect(written).toContain('# Design the fold');
    expect(written).toContain('KAD-2');

    // And the link is in the journal, not only on disk.
    const shown = runTaskShow(dir, env, 'KAD-2');
    expect((shown.data!['task'] as { docs: string[] }).docs).toEqual(['docs/design.md']);
  });

  it('makes the directory when git has not versioned it', () => {
    runTaskAdd(dir, env, 'Deep', {});
    runTaskDoc(dir, env, 'KAD-2', 'docs/design/notes/deep.md', true);
    expect(existsSync(join(dir, 'docs', 'design', 'notes', 'deep.md'))).toBe(true);
  });

  it('never overwrites a file that is already there', () => {
    // The file is the document. Replacing it with a template would destroy
    // the thing being linked.
    runTaskAdd(dir, env, 'Existing', {});
    mkdirSync(join(dir, 'docs'), { recursive: true });
    writeFileSync(join(dir, 'docs', 'design.md'), 'Work somebody already did.\n', 'utf8');

    const r = runTaskDoc(dir, env, 'KAD-2', 'docs/design.md', true);
    expect(r.ok).toBe(true);
    expect(r.data!['created']).toBe(false);
    expect(readFileSync(join(dir, 'docs', 'design.md'), 'utf8')).toBe('Work somebody already did.\n');
  });

  it('leaves plain `task doc` exactly as it was', () => {
    runTaskAdd(dir, env, 'Plain', {});
    const r = runTaskDoc(dir, env, 'KAD-2', 'docs/absent.md');
    expect(r.ok).toBe(true);
    expect(r.data!['created']).toBe(false);
    // Still a warning rather than a refusal, and still no file created.
    expect(existsSync(join(dir, 'docs', 'absent.md'))).toBe(false);
    expect(r.warnings!.join(' ')).toMatch(/No file at/);
  });
});

