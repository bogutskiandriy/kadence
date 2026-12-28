import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

function hookShell(): string {
  if (process.platform !== 'win32') return '/bin/sh';
  if (process.env['KADENCE_TEST_GIT_BASH']) return process.env['KADENCE_TEST_GIT_BASH'];

  // Git for Windows puts its exec path under mingw64/libexec/git-core.
  // Discover the installation containing the Git executable on PATH.
  const gitExecPath = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
  return resolve(gitExecPath, '..', '..', '..', 'bin', 'bash.exe');
}

export function runPosixHook(
  command: string,
  { cwd, bin = './missing-bin', input }: { cwd: string; bin?: string; input?: string },
) {
  const run = (stdin: number | 'ignore') => {
    // Assign PATH inside the shell so Git Bash receives a relative POSIX path.
    const result = spawnSync(hookShell(), ['-c', `PATH="$1"; export PATH; shift; ${command}`, 'kadence-hook', bin], {
      cwd,
      encoding: 'utf8',
      env: { PATH: '', SystemRoot: process.env['SystemRoot'] },
      stdio: [stdin, 'pipe', 'pipe'],
    });
    if (result.error) throw result.error;
    return result;
  };

  if (input === undefined) return run('ignore');

  // A hook may exit without reading stdin. Pass a file so the parent never
  // has to write into a pipe after the child closes it.
  const dir = mkdtempSync(join(cwd, 'hook-stdin-'));
  try {
    const path = join(dir, 'input');
    writeFileSync(path, input, 'utf8');
    const fd = openSync(path, 'r');
    try {
      return run(fd);
    } finally {
      closeSync(fd);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
