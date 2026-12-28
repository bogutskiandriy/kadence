import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const workflow = readFileSync('.github/workflows/release.yml', 'utf8').replace(/\r\n/g, '\n');
const releaseScript = resolve('scripts/release.mjs');
const steps = [...workflow.matchAll(/^      - ([\s\S]*?)(?=^      - |(?![\s\S]))/gm)]
  .map(([, body = '']) => body.trimEnd());
const bashAvailable = process.platform !== 'win32' && spawnSync('bash', ['--version']).status === 0;

function readOutputs(file: string): Record<string, string> {
  return Object.fromEntries(readFileSync(file, 'utf8').trimEnd().split('\n')
    .filter(Boolean).map((line) => line.split('=', 2)));
}

function run(command: string, args: string[], cwd: string, env?: NodeJS.ProcessEnv) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 15_000 });
  if (result.error) throw result.error;
  return result;
}

function reference(version: string, command: string) {
  const tool = { name: 'kadence', version };
  return {
    tool,
    contract: {
      tool, version: 'kadence/v1',
      commands: [{ name: command }],
      errors: [{ code: 'invalid_argument', meaning: 'An argument was invalid.' }],
      shapes: { task: { required: ['id'] } },
    },
  };
}

const commandDouble = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const command = path.basename(process.argv[1]);
const args = process.argv.slice(2);
const verb = command === 'gh' ? args[1] : args[0];
fs.appendFileSync(process.env.COMMAND_LOG, JSON.stringify({
  command, args, npmToken: process.env.NODE_AUTH_TOKEN
}) + '\\n');
if (verb === process.env.FAIL_AT) process.exit(41);
switch (verb) {
  case 'ci':
  case 'run':
    break;
  case 'download':
    fs.copyFileSync(process.env.CANDIDATE_ASSET, args[args.indexOf('--output') + 1]);
    break;
  case 'pack': {
    const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const destination = args[args.indexOf('--pack-destination') + 1];
    fs.writeFileSync(path.join(destination, 'kadence-' + manifest.version + '.tgz'), 'packed build');
    break;
  }
  case 'publish':
    fs.readFileSync(args[1]);
    break;
  case 'create':
    fs.readFileSync('dist/reference.json');
    break;
  default:
    throw new Error('Unexpected command: ' + command + ' ' + args.join(' '));
}
`;

type Call = { command: string; args: string[]; npmToken?: string };
const operation = ({ command, args }: Call) => args[command === 'gh' ? 1 : 0];
type Options = {
  event?: string;
  input?: string;
  ref?: string;
  pushSha?: string;
  checkoutRef?: string;
  failAt?: string;
  plannedChannel?: string;
};

describe('release workflow configuration', () => {
  it('registers tag pushes and requires a manual tag', () => {
    expect(workflow).toMatch(/^  push:\n    tags: \['v\*'\]/m);
    expect(workflow).toMatch(/^  workflow_dispatch:\n    inputs:\n      tag:\n        description: .+\n        required: true/m);
  });

  it('serializes the release job and fetches tag history without persistent credentials', () => {
    expect(workflow).toMatch(/^concurrency:\n  group: [\w-]+\n  cancel-in-progress: false/m);
    const checkout = steps.find((step) => step.startsWith('uses: actions/checkout@'));
    expect(checkout).toMatch(/checkout@[a-f0-9]{40}\b/);
    expect(checkout).toMatch(/^          fetch-depth: 0$/m);
    expect(checkout).toMatch(/^          persist-credentials: false$/m);
    expect(workflow).toMatch(/^      - uses: actions\/setup-node@[a-f0-9]{40}\b/m);
    expect(workflow).toMatch(/^          node-version: 22$/m);
    expect(workflow).toMatch(/^          registry-url: https:\/\/registry\.npmjs\.org$/m);
  });

  it('runs release commands with fail-fast Bash and stops the job on step failure', () => {
    expect(workflow).toMatch(/^    defaults:\n      run:\n        shell: bash$/m);
    expect(workflow).not.toMatch(/^ +continue-on-error:/m);
  });
});

describe.skipIf(!bashAvailable)('release workflow shell steps', () => {
  let dir: string;
  let runnerTemp: string;
  let env: NodeJS.ProcessEnv;
  let commit: string;

  function git(...args: string[]) {
    const result = run('git', args, dir, env);
    if (result.status !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'kadence-workflow-'));
    runnerTemp = join(dir, 'runner temp');
    const bin = join(dir, 'bin');
    for (const path of [runnerTemp, bin, join(dir, 'dist'), join(dir, 'scripts')]) mkdirSync(path);
    copyFileSync(releaseScript, join(dir, 'scripts/release.mjs'));
    env = {
      ...process.env,
      PATH: [bin, process.env.PATH].join(delimiter),
      GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'),
      GIT_CONFIG_NOSYSTEM: '1',
      RUNNER_TEMP: runnerTemp,
      GITHUB_OUTPUT: join(dir, 'output'),
      COMMAND_LOG: join(dir, 'commands'),
      CANDIDATE_ASSET: join(dir, 'candidate.json'),
      NODE_AUTH_TOKEN: undefined,
      GH_TOKEN: undefined,
    };
    for (const name of ['npm', 'gh']) writeFileSync(join(bin, name), commandDouble, { mode: 0o755 });
    writeFileSync(env.COMMAND_LOG!, '');
    git('init', '-q', '--template=');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'initial', '--allow-empty');
    commit = git('rev-parse', 'HEAD');
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function prepare(tag: string, candidate?: string, candidateCommand = 'board') {
    const version = tag.slice(1);
    git('tag', tag);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'kadence', version }));
    writeFileSync(join(dir, 'dist/reference.json'), JSON.stringify(reference(version, 'board')));
    if (candidate) {
      git('tag', candidate);
      writeFileSync(env.CANDIDATE_ASSET!, JSON.stringify(reference(candidate.slice(1), candidateCommand)));
    }
  }

  // The local runner executes literal run blocks and models step outputs, the
  // candidate-download condition and checkout. Git, bash and release.mjs are real.
  function runWorkflow(tag: string, options: Options = {}) {
    const context: Record<string, string> = {
      'inputs.tag': options.input ?? tag,
      'secrets.NPM_TOKEN': 'fixture-npm-token',
      'github.token': 'fixture-gh-token',
    };
    const values: NodeJS.ProcessEnv = {
      ...env,
      GITHUB_EVENT_NAME: options.event ?? 'push',
      GITHUB_REF: options.ref ?? `refs/tags/${tag}`,
      GITHUB_SHA: options.pushSha ?? commit,
      FAIL_AT: options.failAt,
    };
    function value(expression: string) {
      const name = /^\$\{\{ (.+) \}\}$/.exec(expression)?.[1];
      if (name === undefined) return expression;
      if (context[name] === undefined) throw new Error(`Unknown Actions context: ${name}`);
      return context[name];
    }

    let result = { status: 0 as number | null, stderr: '' };
    let checkout: string | undefined;
    for (const step of steps) {
      const condition = /^        if: (steps\.\w+\.outputs\.\w+) != ''$/m.exec(step)?.[1];
      if (/^        if:/m.test(step) && condition === undefined) throw new Error('Unsupported step condition');
      if (condition && !value(`\${{ ${condition} }}`)) continue;
      if (step.startsWith('uses: actions/checkout@')) {
        const ref = /^          ref: (.+)$/m.exec(step)?.[1];
        if (ref === undefined) throw new Error('Checkout is missing its ref');
        checkout = value(ref);
        result = run('git', ['checkout', '-q', '--detach', options.checkoutRef ?? checkout], dir, values);
      } else {
        const body = /^(?:        )?run: (.+)$/m.exec(step);
        if (!body) continue;
        const lines = step.slice(body.index + body[0].length + 1).split('\n');
        const end = lines.findIndex((line) => line && !line.startsWith('          '));
        const script = body[1] === '|'
          ? lines.slice(0, end === -1 ? lines.length : end).map((line) => line.slice(10)).join('\n')
          : body[1]!;
        const stepEnv = /^        env:\n((?:          [^\n]+\n?)+)/m.exec(step)?.[1] ?? '';
        const bindings = [...stepEnv.matchAll(/^          (\w+): (.+)$/gm)]
          .map(([, key = '', expression = '']) => [key, value(expression)]);
        writeFileSync(env.GITHUB_OUTPUT!, '');
        result = run('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script],
          dir, { ...values, ...Object.fromEntries(bindings) });
        const id = /^        id: (\w+)$/m.exec(step)?.[1] ?? /^id: (\w+)$/m.exec(step)?.[1];
        if (id) {
          const outputs = readOutputs(env.GITHUB_OUTPUT!);
          if (id === 'release' && options.plannedChannel !== undefined) {
            outputs.channel = options.plannedChannel;
          }
          for (const [key, output] of Object.entries(outputs)) {
            context[`steps.${id}.outputs.${key}`] = output;
          }
        }
      }
      if (result.status !== 0) break;
    }

    const calls: Call[] = readFileSync(env.COMMAND_LOG!, 'utf8').trimEnd()
      .split('\n').filter(Boolean).map((line) => JSON.parse(line));
    return { ...result, checkout, calls };
  }

  function expectPublication(tag: string, result: ReturnType<typeof runWorkflow>, channel: 'latest' | 'next') {
    expect(result.status, result.stderr).toBe(0);
    expect(result.checkout).toBe(`refs/tags/${tag}`);
    const { calls } = result;
    const tarball = join(runnerTemp, `kadence-${tag.slice(1)}.tgz`);
    expect(calls.filter(({ command }) => command === 'npm')).toEqual([
      { command: 'npm', args: ['ci', '--ignore-scripts'] },
      { command: 'npm', args: ['run', 'prepublishOnly'] },
      { command: 'npm', args: ['pack', '--ignore-scripts', '--pack-destination', runnerTemp] },
      {
        command: 'npm',
        args: ['publish', tarball, '--ignore-scripts', '--tag', channel, '--provenance', '--access', 'public'],
        npmToken: 'fixture-npm-token',
      },
    ]);
    const release = calls.at(-1);
    expect(release).toMatchObject({ command: 'gh', args: expect.arrayContaining(['--verify-tag', 'dist/reference.json']) });
    expect(release?.args.slice(0, 3)).toEqual(['release', 'create', tag]);
    expect(release?.args.includes('--prerelease')).toBe(channel === 'next');
    expect(git('config', '--global', 'user.email')).toBe('ci@example.com');
  }

  it('publishes an annotated RC push on next and creates a prerelease', () => {
    const tag = 'v2.3.4-rc.0';
    prepare(tag);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'tag', '-fa', '-m', 'RC', tag);
    expectPublication(tag, runWorkflow(tag, { pushSha: git('rev-parse', `refs/tags/${tag}`) }), 'next');
  });

  it('uses the explicit tag for an ordinary stable manual retry without downloading a candidate', () => {
    const tag = 'v2.3.4';
    prepare(tag);
    const result = runWorkflow(tag, { event: 'workflow_dispatch', ref: 'refs/heads/main' });
    expectPublication(tag, result, 'latest');
    expect(result.calls.filter(({ command }) => command === 'gh')).toHaveLength(1);
  });

  it('downloads the highest same-base candidate after the build and before packing a final', () => {
    const tag = 'v1.0.0';
    prepare(tag, 'v1.0.0-rc.10');
    git('tag', 'v1.0.0-rc.9');
    git('tag', 'v1.0.1-rc.100');
    const result = runWorkflow(tag);
    expectPublication(tag, result, 'latest');
    expect(result.calls.map(operation)).toEqual(['ci', 'run', 'download', 'pack', 'publish', 'create']);
    expect(result.calls[2]).toEqual({
      command: 'gh',
      args: ['release', 'download', 'v1.0.0-rc.10', '--pattern', 'reference.json',
        '--output', join(runnerTemp, 'kadence-candidate-reference.json')],
    });
  });

  it.each(['', 'v01.2.3', 'v2.3.4-rc.01', 'v2.3.4\n', 'refs/tags/v2.3.4', 'v2.3.4"; exit 0; #'])(
    'rejects manual input %j before checkout',
    (input) => {
      prepare('v2.3.4');
      const result = runWorkflow('v2.3.4', { event: 'workflow_dispatch', input });
      expect(result.status).toBe(1);
      expect(result.checkout).toBeUndefined();
      expect(result.calls).toEqual([]);
    },
  );

  it('rejects a branch push before checkout', () => {
    const result = runWorkflow('v2.3.4', { ref: 'refs/heads/v2.3.4' });
    expect(result.status).toBe(1);
    expect(result.checkout).toBeUndefined();
  });

  it('requires an exact tag even if a same-named branch was checked out', () => {
    const tag = 'v2.3.4';
    git('branch', tag);
    const result = runWorkflow(tag, { event: 'workflow_dispatch', checkoutRef: `refs/heads/${tag}` });
    expect(result.checkout).toBe(`refs/tags/${tag}`);
    expect(result.status).not.toBe(0);
    expect(result.calls).toEqual([]);
  });

  it('rejects a checkout whose commit differs from the tag', () => {
    const tag = 'v2.3.4';
    prepare(tag);
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'other commit', '--allow-empty');
    const result = runWorkflow(tag, { checkoutRef: 'HEAD' });
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
  });

  it('rejects a pushed tag whose commit differs from the event SHA', () => {
    const tag = 'v2.3.4';
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-qm', 'other commit', '--allow-empty');
    prepare(tag);
    const result = runWorkflow(tag);
    expect(result.status).toBe(1);
    expect(result.calls).toEqual([]);
  });

  it('stops before packing when verification finds a changed contract', () => {
    prepare('v1.0.0', 'v1.0.0-rc.10', 'task show');
    const result = runWorkflow('v1.0.0');
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/contract differs/);
    expect(result.calls.map(operation)).toEqual(['ci', 'run', 'download']);
  });

  it.each([
    ['v2.3.4-rc.1', 'latest'],
    ['v2.3.4', 'next'],
    ['v2.3.4-rc.1', ''],
  ])('stops before publishing %s with planner channel %j', (tag, plannedChannel) => {
    prepare(tag);
    const result = runWorkflow(tag, { plannedChannel });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/release tag and channel/i);
    expect(result.calls.map(operation)).toEqual(['ci', 'run', 'pack']);
  });

  it.each([
    ['ci', ['ci']],
    ['run', ['ci', 'run']],
    ['download', ['ci', 'run', 'download']],
    ['pack', ['ci', 'run', 'download', 'pack']],
    ['publish', ['ci', 'run', 'download', 'pack', 'publish']],
  ])('stops after a failed %s command', (failAt, expected) => {
    prepare('v1.0.0', 'v1.0.0-rc.10');
    const result = runWorkflow('v1.0.0', { failAt });
    expect(result.status).toBe(41);
    expect(result.calls.map(operation)).toEqual(expected);
  });
});
