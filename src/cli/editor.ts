import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Opening $EDITOR for long text.
 *
 * A multi-line description does not fit a command-line flag, and `git commit`
 * has already taught everyone what to expect here: an editor opens, you write,
 * you save, an empty buffer means "never mind".
 */

/** Lines starting with this are stripped, exactly as git does. */
const COMMENT_PREFIX = '#';

export interface EditorResult {
  /** null means the user aborted — an empty buffer or a failed editor. */
  text: string | null;
  error: string | null;
}

function resolveEditor(env: NodeJS.ProcessEnv): string {
  // GIT_EDITOR first: someone who configured it for git meant it for this too.
  return env['GIT_EDITOR'] ?? env['VISUAL'] ?? env['EDITOR'] ?? 'vi';
}

/**
 * Opens an editor pre-filled with `initial` plus a commented hint.
 *
 * The hint explains the abort rule, because a silent empty buffer that quietly
 * cancels the command is the kind of behaviour people discover by losing work.
 */
export interface EditOptions {
  /**
   * The text is Markdown, where `#` starts a heading, not a comment. The hint
   * goes into one HTML comment instead, and only that comment is removed — a
   * document edited the git way would lose every heading it has (KAD-39).
   */
  markdown?: boolean;
}

/** The hint's own comment in Markdown mode; nothing else is ever removed. */
const MARKDOWN_HINT = /\n*<!-- kadence:[\s\S]*?-->\n*/;

export function editText(
  env: NodeJS.ProcessEnv,
  initial: string,
  hint: string,
  options: EditOptions = {},
): EditorResult {
  const dir = mkdtempSync(join(tmpdir(), 'kadence-edit-'));
  const file = join(dir, 'KADENCE_EDITMSG.md');

  const header = options.markdown === true
    ? `\n\n<!-- kadence: ${hint}\n     This comment is removed when you save. Save an empty file to abort. -->`
    : [
        '',
        `${COMMENT_PREFIX} ${hint}`,
        `${COMMENT_PREFIX} Lines starting with '${COMMENT_PREFIX}' are ignored.`,
        `${COMMENT_PREFIX} Save an empty file to abort.`,
      ].join('\n');

  try {
    writeFileSync(file, `${initial}${header}\n`, 'utf8');

    const editor = resolveEditor(env);
    // stdio inherit: the editor takes over the terminal, as it must.
    // The editor setting can include flags. Pass the generated filename as data
    // even when the temporary directory contains spaces or shell punctuation.
    const fileArg = process.platform === 'win32' ? '"%KADENCE_EDIT_FILE%"' : '"$KADENCE_EDIT_FILE"';
    const r = spawnSync(`${editor} ${fileArg}`, {
      stdio: 'inherit',
      shell: true,
      env: { ...process.env, KADENCE_EDIT_FILE: file },
    });

    if (r.error !== undefined || r.status !== 0) {
      return {
        text: null,
        error: `Editor "${editor}" exited without saving.\nSet one explicitly:\n  export EDITOR=nano`,
      };
    }

    // Editors can save with CRLF. Parse hints and preserve paragraph breaks
    // the same way regardless of the editor's line endings.
    const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const body = (
      options.markdown === true
        ? raw.replace(MARKDOWN_HINT, '\n')
        : raw
            .split('\n')
            .filter((line) => !line.startsWith(COMMENT_PREFIX))
            .join('\n')
    ).trim();

    if (body.length === 0) return { text: null, error: null };

    // Keep the stored bytes when normalizing line endings is the only change
    // to the trimmed body. A real edit still uses LF.
    const initialLf = initial.replace(/\r\n/g, '\n');
    const text = initialLf !== initial && body === initialLf.trim() ? initial : body;
    return { text, error: null };
  } catch (err) {
    return { text: null, error: `Could not open an editor: ${(err as Error).message}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** True when there is no terminal to hand over to an editor. */
export function canUseEditor(env: NodeJS.ProcessEnv, isTty: boolean): boolean {
  // An agent piping --json has no terminal; opening vi there would hang forever.
  if (env['KADENCE_SOURCE'] === 'agent') return false;
  return isTty;
}
