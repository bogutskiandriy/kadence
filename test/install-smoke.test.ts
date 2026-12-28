import { describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const { version } = JSON.parse(readFileSync('package.json', 'utf8'));

// Exercise the script CI runs. Stand-ins for npm and npx keep even the
// broken-install cases offline and record attempts to run a fallback CLI.
function smoke(fault: string, manager = 'npx') {
  const bin = mkdtempSync(join(tmpdir(), 'kadence-manager-'));
  try {
    function shim(name: string, body: string) {
      const file = join(bin, name);
      // The one-shot PATH drops directories with a global Kadence, which
      // can also contain the only Node executable.
      writeFileSync(file + '.cjs', body);
      if (process.platform === 'win32') {
        writeFileSync(file + '.cmd', `@"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
      } else {
        writeFileSync(file, `#!/bin/sh\nexec "${process.execPath}" "$0.cjs" "$@"\n`, { mode: 0o755 });
      }
    }
    shim('npm', `
      const fs = require('node:fs');
      const fault = process.env.FAULT;
      if (fault === 'install') process.exitCode = 1; // Even a failed install can leave a shim.
      fs.mkdirSync('node_modules/kadence/dist', { recursive: true });
      fs.mkdirSync('node_modules/.bin');
      if (fault !== 'missing entry') fs.writeFileSync('node_modules/kadence/dist/cli.js', '');
      const windows = process.platform === 'win32' || fault === 'cmd only';
      const shim = 'node_modules/.bin/' + (windows ? 'kadence.cmd' : 'kadence');
      if (fault === 'directory') fs.mkdirSync(shim);
      else if (fault !== 'missing bin') fs.writeFileSync(shim, '', { mode: fault === 'nonexecutable' ? 0o644 : 0o755 });
    `);
    shim('npx', `
      const fs = require('node:fs');
      const fault = process.env.FAULT;
      const args = process.argv.slice(2);
      const [cmd, action] = args.slice(args.indexOf('kadence') + 1);
      fs.writeFileSync(__dirname + '/called', '');
      if (cmd === '--version') console.log('kadence/${version}' + (fault === 'version' ? '0' : '') + ' test');
      if (cmd === 'init') fs.mkdirSync('.kadence');
      if (cmd === 'prime') console.log('Go deeper');
      if (args.includes('--json')) {
        const task = { id: 'KAD-1', title: 'Smoke test the install' };
        const data = {
          schema: { contract: {
            commands: fault === 'empty' ? [] : [{ name: fault === 'wrong command' ? 'init' : 'schema' }],
            version: 'kadence/v1',
            tool: { name: 'kadence', version: '${version}' },
          } },
          add: { task },
          list: { tasks: [{ ...task, id: fault === 'id' ? 'KAD-2' : task.id }] },
          search: { hits: [task] },
        };
        const key = cmd === 'task' ? action : cmd;
        const ok = fault !== 'ok' && !(key === 'list' && fault === 'list ok');
        console.log(JSON.stringify({ schema: 'kadence/v1', ok, ...data[key] }));
        if (fault === 'exit' || (key === 'list' && fault === 'list exit')) process.exitCode = 1;
      }
    `);
    const tarball = join(bin, `kadence-${version}.tgz`);
    const tool = { name: 'kadence', version };
    const reference = {
      tool: fault === 'wrong version' ? { ...tool, version: '0.0.0' } : tool,
      contract: {
        version: 'kadence/v1',
        tool: fault === 'wrong tool version' ? { ...tool, version: '0.0.0' } : tool,
        commands: fault === 'empty commands' ? [] : [{ name: 'schema' }],
      },
    };
    const dist = join(bin, 'package', 'dist');
    mkdirSync(dist, { recursive: true });
    if (fault !== 'missing') {
      writeFileSync(join(dist, 'reference.json'), fault === 'malformed' ? '{' : JSON.stringify(reference));
    }
    execFileSync('tar', ['-czf', tarball, 'package'], { cwd: bin });
    const result = spawnSync(process.execPath, [resolve('scripts/install-smoke.mjs'), manager, tarball], {
      encoding: 'utf8',
      env: { ...process.env, PATH: bin + delimiter + process.env.PATH, FAULT: fault },
    });
    return { ...result, called: existsSync(join(bin, 'called')) };
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
}

describe('the install smoke gate', () => {
  it('accepts a successful one-shot run', () => {
    const r = smoke('none');
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it.each(['missing', 'malformed', 'wrong version', 'wrong tool version', 'empty commands'])(
    'stops before install when the packed reference is invalid (%s)', (fault) => {
      const r = smoke(fault, 'npm');
      expect(r.status).toBe(1);
      expect(r.stdout).toContain('FAIL npm: packed reference');
      expect(r.stdout).not.toContain('npm: installs');
      expect(r.called).toBe(false);
    },
  );

  const unixFaults = process.platform === 'win32' ? [] : ['cmd only', 'nonexecutable'];
  it.each(['install', 'missing bin', 'missing entry', 'directory', ...unixFaults])('stops before npx on %s failure', (fault) => {
    const r = smoke(fault, 'npm');
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(fault === 'install' ? 'FAIL npm: installs' : 'FAIL npm: the bin');
    expect(r.called).toBe(false);
  });

  it.each([
    ['version', '--version'],
    ['empty', 'schema'],
    ['wrong command', 'schema'],
    ['id', 'task list'],
  ])('rejects a mismatch in %s', (fault, check) => {
    const r = smoke(fault);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('FAIL npx: ' + check);
  });

  it.each(['list exit', 'list ok'])('rejects a failing %s after a successful add', (fault) => {
    const r = smoke(fault);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('ok   npx: task add');
    expect(r.stdout).toContain('FAIL npx: task list');
  });

  it.each(['exit', 'ok'])('rejects plausible JSON with a failing %s status', (fault) => {
    const r = smoke(fault);
    expect(r.status).toBe(1);
    for (const check of ['schema', 'task add', 'task list', 'search']) {
      expect(r.stdout).toContain('FAIL npx: ' + check);
    }
  });
});
