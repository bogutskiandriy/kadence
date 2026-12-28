import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInit } from '../src/cli/commands/init.js';
import { runDocAdd, runDocShow, runDocEditInEditor } from '../src/cli/commands/doc.js';
import { editText, type EditorResult } from '../src/cli/editor.js';
import { nodeEditor } from './setup/editor.js';

/**
 * `doc edit` with no text opens $EDITOR for a person (KAD-39).
 *
 * The terminal itself is checked by hand; what is tested here is everything
 * either side of it: what the editor is handed, what comes back, and what is
 * written. The one trap found on the way: the editor helper strips lines that
 * start with `#`, as git does for commit messages — and in a document every
 * heading starts with `#`.
 */

let dir: string;
const env = {} as NodeJS.ProcessEnv;
const BODY = '# Auth\n\nSessions live in a cookie.\n\n## Redirects\n\nSafari drops it on a 302.';

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "kadence doc & edits (test) 'quoted'-"));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tester@example.com'], { cwd: dir });
  runInit(dir, 'dev', { hooks: false });
  runDocAdd(dir, env, 'How login works', { body: BODY });
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const bodyNow = () => (runDocShow(dir, env, 'DOC-1').data!['document'] as { body: string }).body;

describe('editText for a document', () => {
  it('keeps Markdown headings: only its own hint is removed', () => {
    // An editor that saves without touching anything.
    const r = editText({ EDITOR: nodeEditor('-e', 'process.exit(0)', '--') }, BODY, 'Editing DOC-1.', { markdown: true });
    expect(r.error).toBeNull();
    expect(r.text).toBe(BODY);
  });

  it('reads a CRLF replacement saved by an editor with configured flags', () => {
    const temp = join(dir, 'scratch $HOME %PATH%');
    mkdirSync(temp);
    for (const name of ['TMPDIR', 'TMP', 'TEMP']) vi.stubEnv(name, temp);
    const script = join(dir, 'replace.cjs');
    writeFileSync(script, `
const { readFileSync, renameSync, writeFileSync } = require('node:fs');
if (!process.execArgv.includes('--no-warnings') || process.argv.length !== 3) process.exit(2);
const file = process.argv[2];
const saved = readFileSync(file, 'utf8') + '\\n<!-- keep me -->\\nA new line.\\n';
writeFileSync(file + '.new', saved.replace(/\\r?\\n/g, '\\r\\n'));
renameSync(file + '.new', file);
`);
    const initial = BODY.replace(/\n/g, '\r\n');
    const r = editText({ EDITOR: nodeEditor('--no-warnings', script) }, initial, 'Editing DOC-1.', { markdown: true });
    expect(r.error).toBeNull();
    expect(r.text).toBe(`${BODY}\n<!-- keep me -->\nA new line.`);
  });
});

describe('runDocEditInEditor', () => {
  const editor = (change: (current: string) => string | null) => (current: string): EditorResult => {
    const text = change(current);
    return { text, error: null };
  };

  it('writes what the person saved as a new revision', () => {
    const r = runDocEditInEditor(dir, env, 'DOC-1', editor((c) => `${c}\n\nAnd Chrome keeps it.`));
    expect(r.ok).toBe(true);
    expect(bodyNow()).toContain('And Chrome keeps it.');
    expect(bodyNow()).toContain('## Redirects');
  });

  it('hands the editor the current text', () => {
    let seen = '';
    runDocEditInEditor(dir, env, 'DOC-1', (current) => {
      seen = current;
      return { text: null, error: null };
    });
    expect(seen).toBe(BODY);
  });

  it('changes nothing and says so when the buffer is emptied or left as it was', () => {
    for (const change of [() => null, (c: string) => c]) {
      const r = runDocEditInEditor(dir, env, 'DOC-1', editor(change));
      expect(r.ok).toBe(true);
      expect(r.exitCode).toBe(0);
      expect(r.message).toMatch(/nothing changed/i);
    }
    expect(bodyNow()).toBe(BODY);
  });

  it('keeps the original CRLF body and revision when a file import is left untouched', () => {
    const body = BODY.replace(/\n/g, '\r\n') + '\r\n';
    writeFileSync(join(dir, 'draft.md'), body, 'utf8');
    const imported = spawnSync(process.execPath, [resolve('dist/cli.js'), 'doc', 'add', 'Imported', '--file', 'draft.md'], {
      cwd: dir,
      encoding: 'utf8',
    });
    expect(imported.status, imported.stderr).toBe(0);
    const before = runDocShow(dir, env, 'DOC-2').data!['document'];
    expect(before).toMatchObject({ body, revisions: 1 });

    const editorEnv = { EDITOR: nodeEditor('-e', 'process.exit(0)', '--') };
    const r = runDocEditInEditor(dir, env, 'DOC-2', (current, hint) =>
      editText(editorEnv, current, hint, { markdown: true }),
    );
    expect(r.ok).toBe(true);
    expect(runDocShow(dir, env, 'DOC-2').data!['document']).toEqual(before);
    expect(r.message).toMatch(/nothing changed/i);
  });

  it('reports an editor that failed, and writes nothing', () => {
    const r = runDocEditInEditor(dir, env, 'DOC-1', () => ({ text: null, error: 'Editor "nope" exited without saving.' }));
    expect(r.ok).toBe(false);
    expect(r.message).toContain('nope');
    expect(bodyNow()).toBe(BODY);
  });
});

describe('kadence doc edit without text, as a process', () => {
  it('without a terminal, says how to pass the text instead of hanging', () => {
    const r = spawnSync(process.execPath, [resolve('dist/cli.js'), 'doc', 'edit', 'DOC-1'], {
      cwd: dir,
      encoding: 'utf8',
      env: { ...process.env, KADENCE_SOURCE: '', EDITOR: nodeEditor('-e', 'process.exit(99)', '--') },
      timeout: 10_000,
    });
    expect(r.status).toBe(2);
    expect(`${r.stdout}${r.stderr}`).toMatch(/--file|--body/);
    expect(bodyNow()).toBe(BODY);
  });
});
