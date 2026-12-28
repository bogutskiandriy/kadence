#!/usr/bin/env node
/**
 * Installs the packed tarball with one package manager and drives the binary
 * the way a person would — the G4 gate (DOC-32): "it installs everywhere it
 * claims to".
 *
 *   node scripts/install-smoke.mjs <npm|pnpm|yarn|bun|bun-runtime> <kadence-x.y.z.tgz>
 *   node scripts/install-smoke.mjs <npx|pnpm-dlx|bunx> <kadence-x.y.z.tgz>
 *
 * The second form is the first thing a person tries: run it without
 * installing anything. No install step runs, and the project must still have
 * no node_modules at the end — otherwise the run proved the install path again.
 *
 * The test suite runs `dist/cli.js` from the working tree; nothing in it
 * proves the published shape — the `files` list, the bin shim each manager
 * writes, a Windows `.cmd` wrapper, a runtime other than Node. That is what
 * this checks, in a throwaway project that is also a git repository, so
 * `init` has somewhere to write.
 *
 * Plain Node and no shell syntax, so the same script runs on Windows. It
 * needs the registry once, for the one dependency (blessed); kadence itself
 * makes no network call, and nothing here changes that.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const [manager, tarballArg] = process.argv.slice(2);
const MANAGERS = ['npm', 'pnpm', 'yarn', 'bun', 'bun-runtime', 'npx', 'pnpm-dlx', 'bunx'];
if (!MANAGERS.includes(manager ?? '') || tarballArg === undefined) {
  console.error(`usage: install-smoke.mjs <${MANAGERS.join('|')}> <tarball>`);
  process.exit(2);
}

// A directory is accepted too, so CI can pass `npm pack --pack-destination`'s
// folder without knowing the version in the file name.
let tarball = resolve(tarballArg);
if (existsSync(tarball) && statSync(tarball).isDirectory()) {
  const packed = readdirSync(tarball).filter((f) => /^kadence-.*\.tgz$/.test(f));
  if (packed.length !== 1) {
    console.error(`expected one kadence-*.tgz in ${tarball}, found ${packed.length}`);
    process.exit(2);
  }
  tarball = join(tarball, packed[0]);
}
const version = readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8').match(/"version":\s*"([^"]+)"/)[1];
const windows = process.platform === 'win32';
const dir = mkdtempSync(join(tmpdir(), `kadence-smoke-${manager}-`));

/**
 * With `shell` on Windows, Node joins the arguments with spaces and quotes
 * nothing, so "Smoke test the install" arrived as four arguments — the first
 * Windows run failed exactly the three checks whose arguments had spaces.
 */
const quote = (arg) => (/[\s"&|<>^]/.test(arg) ? `"${arg.replace(/"/g, '\\"')}"` : arg);

/**
 * Without an install there is no shim in the project to check, and npx falls
 * back to any `kadence` on PATH when the package brings no bin — a tarball
 * with dist/cli.js removed passed every check here, answered by a global
 * install of the same version. So the run-without-installing modes get a PATH
 * with every directory that holds a `kadence` taken out. A hosted runner has
 * none; a developer's machine usually does.
 */
const dlx = ['npx', 'pnpm-dlx', 'bunx'].includes(manager);
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
const holdsKadence = (d) => ['kadence', 'kadence.cmd', 'kadence.exe'].some((n) => existsSync(join(d, n)));
const shadowing = (process.env[pathKey] ?? '').split(delimiter).filter((d) => d !== '' && holdsKadence(d));
const childPath = (process.env[pathKey] ?? '')
  .split(delimiter)
  .filter((d) => !(dlx && shadowing.includes(d)))
  .join(delimiter);

/** Runs a command in the project; `shell` on Windows so `.cmd` shims resolve. */
function run(cmd, args, input) {
  const r = spawnSync(cmd, windows ? args.map(quote) : args, {
    cwd: dir,
    input,
    encoding: 'utf8',
    shell: windows,
    env: { ...process.env, [pathKey]: childPath, KADENCE_SOURCE: 'agent', NO_COLOR: '1' },
  });
  return { code: r.status, out: r.stdout ?? '', err: (r.stderr ?? '') + (r.error ? String(r.error) : '') };
}

let failed = 0;
function check(name, ok, detail = '') {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${manager}: ${name}${ok ? '' : `\n     ${detail.trim().split('\n').slice(0, 6).join('\n     ')}`}`);
  if (!ok) failed++;
  return ok;
}

/** How each manager installs a local tarball, and how it runs the installed bin. */
const how = {
  npm: { install: ['npm', ['install', tarball, '--no-audit', '--no-fund', '--ignore-scripts']], exec: ['npx', ['--no-install', 'kadence']] },
  pnpm: { install: ['pnpm', ['add', tarball, '--ignore-scripts']], exec: ['pnpm', ['exec', 'kadence']] },
  yarn: { install: ['yarn', ['add', `file:${tarball}`, '--ignore-scripts', '--silent']], exec: ['yarn', ['--silent', 'kadence']] },
  bun: { install: ['bun', ['add', tarball, '--ignore-scripts']], exec: ['bunx', ['kadence']] },
  // The one path where something other than Node executes the code.
  'bun-runtime': { install: ['bun', ['add', tarball, '--ignore-scripts']], exec: ['bunx', ['--bun', 'kadence']] },
  // Run without installing: each fetches the tarball into its own cache.
  npx: { install: null, exec: ['npx', ['--yes', `--package=${tarball}`, 'kadence']] },
  'pnpm-dlx': { install: null, exec: ['pnpm', [`--package=${tarball}`, 'dlx', 'kadence']] },
  bunx: { install: null, exec: ['bunx', [`--package=${tarball}`, 'kadence']] },
}[manager];

const kadence = (...args) => run(how.exec[0], [...how.exec[1], ...args]);
function checkJson(name, args, valid) {
  const r = kadence(...args, '--json');
  let answer;
  try {
    answer = JSON.parse(r.out);
  } catch {
    // Include the raw output in the failure below.
  }
  const ok = r.code === 0 && answer?.ok === true && answer.schema === 'kadence/v1' && valid(answer);
  check(name, ok, `exit ${r.code}: ${r.err.slice(0, 300)} ${r.out.slice(0, 400)}`);
  return ok ? answer : undefined;
}

// A .cmd alone on Unix let pnpm exec silently run a global kadence.
function hasLocalShim(bin) {
  if (windows) {
    const names = ['kadence.cmd', 'kadence.exe'];
    if (how.exec[0] === 'bunx') names.push('kadence.bunx');
    return names.some((name) => statSync(join(bin, name), { throwIfNoEntry: false })?.isFile());
  }
  const file = join(bin, 'kadence');
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// Consumer jobs have no local build. Read just the shipped reference to
// stdout, without extracting files or passing the tarball through a shell.
function packedContract() {
  let reference;
  try {
    reference = JSON.parse(execFileSync('tar', ['-xOf', tarball, 'package/dist/reference.json'], {
      cwd: dir, encoding: 'utf8', stdio: 'pipe',
    }));
  } catch (error) {
    check('packed reference is readable', false, error.message);
    return;
  }
  const contract = reference?.contract;
  const matches = (tool) => tool?.name === 'kadence' && tool.version === version;
  const valid = matches(reference?.tool) && matches(contract?.tool) && contract.version === 'kadence/v1'
    && Array.isArray(contract.commands) && contract.commands.length > 0;
  if (check(`packed reference contains the kadence/${version} contract`, valid, 'Invalid tool, version or commands')) {
    return contract;
  }
}

function smoke() {
  if (!check('the tarball exists', existsSync(tarball), tarball)) return;
  const expected = packedContract();
  if (!expected) return;
  if (dlx && shadowing.length > 0) {
    // Said, not hidden: a check that a global install could answer for.
    console.log(`     (a kadence on PATH in ${shadowing.join(', ')} is left out of this run)`);
    const found = run(how.exec[0], ['--version']);
    if (!check(`${how.exec[0]} is still reachable without those directories`, found.code === 0, found.err || found.out)) return;
  }
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'smoke', private: true, version: '0.0.0' }));
  run('git', ['init', '-q']);
  run('git', ['config', 'user.email', 'smoke@example.com']);
  run('git', ['config', 'user.name', 'Smoke']);

  if (how.install !== null) {
    const installed = run(...how.install);
    if (!check('installs', installed.code === 0, installed.err || installed.out)) return;

    // npx, pnpm exec and bunx fall back to whatever `kadence` is on PATH when
    // the package did not install a bin — found by running this on a tarball
    // with dist/cli.js removed: a global 0.7.0 answered instead and most checks
    // passed. The shim has to be in this project, or nothing below means much.
    const shim = hasLocalShim(join(dir, 'node_modules', '.bin'));
    const entry = existsSync(join(dir, 'node_modules', 'kadence', 'dist', 'cli.js'));
    if (!check('the bin is installed in the project', shim && entry, `shim: ${shim}, dist/cli.js: ${entry}`)) return;
  }

  const v = kadence('--version');
  const token = v.out.trim().split(/\s+/, 1)[0];
  if (!check(`--version names ${version}`, v.code === 0 && token === `kadence/${version}`, v.err || v.out)) return;

  checkJson('schema --json matches the packed kadence/v1 contract', ['schema'], ({ contract }) =>
    isDeepStrictEqual(contract, expected));

  const init = kadence('init', '--no-hooks');
  check('init writes .kadence/', init.code === 0 && existsSync(join(dir, '.kadence')), init.err || init.out);

  const title = 'Smoke test the install';
  const added = checkJson('task add answers in JSON', ['task', 'add', title], ({ task }) =>
    typeof task?.id === 'string' && task.id.length > 0);

  checkJson('task list reads it back', ['task', 'list'], ({ tasks }) =>
    added && Array.isArray(tasks) && tasks.some((t) => t?.title === title && t.id === added.task.id));

  checkJson('search finds it', ['search', 'smoke install'], ({ hits }) => Array.isArray(hits) && hits.length > 0);

  const prime = kadence('prime');
  check('prime runs', prime.code === 0 && prime.out.includes('Go deeper'), prime.err || prime.out);

  // Exit 2 from this hook would erase a person's prompt; it must never fail.
  const hook = kadence('hook', 'prompt');
  const hooked = run(how.exec[0], [...how.exec[1], 'hook', 'prompt'], JSON.stringify({ prompt: 'smoke install', session_id: 'smoke' }));
  check('hook prompt exits 0', hook.code === 0 && hooked.code === 0, hooked.err);

  if (how.install === null) {
    check('nothing was installed into the project', !existsSync(join(dir, 'node_modules')), readdirSync(dir).join(', '));
  }
}

try {
  smoke();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

if (failed > 0) {
  console.error(`${failed} check(s) failed for ${manager}`);
  process.exit(1);
}
console.log(`${manager}: kadence ${version} ${how.install === null ? 'runs without installing' : 'installs and runs'}`);
