import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

const releaseTag = /^v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))(?:-rc\.(0|[1-9][0-9]*))?$/;

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`Could not read JSON from ${path}: ${error.message}`);
  }
}

function gitTags() {
  const result = spawnSync('git', ['for-each-ref', '--format=%(refname:strip=2)', 'refs/tags'], {
    encoding: 'utf8',
  });
  // Git can report broken refs on stderr even when it returns success.
  if (result.error || result.status !== 0 || result.stderr.trim()) {
    const reason = result.error?.message ?? result.stderr?.trim();
    throw new Error(`Could not list Git tags: ${reason || 'git did not exit successfully'}`);
  }
  return result.stdout.split(/\r?\n/);
}

function plan(tag) {
  const match = releaseTag.exec(tag);
  if (!match) {
    throw new Error('Expected an exact release tag vX.Y.Z or vX.Y.Z-rc.N with canonical decimal components');
  }
  const [, base, rc] = match;
  const version = tag.slice(1);
  const manifest = readJson('package.json');
  if (manifest?.name !== 'kadence' || manifest.version !== version) {
    throw new Error(`package.json must name kadence and have version ${version}`);
  }
  if (Object.hasOwn(manifest, 'tag') || Object.hasOwn(manifest.publishConfig ?? {}, 'tag')) {
    throw new Error('package.json must omit tag and publishConfig.tag. The release workflow selects the npm channel.');
  }

  const tags = gitTags();
  if (!tags.includes(tag)) throw new Error(`Git tag ${tag} does not exist`);
  if (rc !== undefined) return { channel: 'next', candidate: '' };

  let candidate = '';
  let highestRc = -1n;
  for (const name of tags) {
    const parsed = releaseTag.exec(name);
    if (!parsed || parsed[1] !== base || parsed[2] === undefined) continue;
    const number = BigInt(parsed[2]);
    if (number > highestRc) {
      candidate = name;
      highestRc = number;
    }
  }

  if (tag === 'v1.0.0' && !candidate) {
    throw new Error('v1.0.0 requires a same-base release candidate');
  }
  return { channel: 'latest', candidate };
}

function nonemptyText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function populatedArray(value, matchesItem) {
  return Array.isArray(value) && value.length > 0 && value.every(matchesItem);
}

function readContract(path, version) {
  const reference = readJson(path);
  const contract = reference?.contract;
  const matches = (tool) => tool?.name === 'kadence' && tool.version === version;
  if (!matches(reference?.tool) || !matches(contract?.tool)) {
    throw new Error(`${path} must have tool identity kadence/${version} in the reference and contract`);
  }
  if (contract.version !== 'kadence/v1') {
    throw new Error(`${path} must declare contract version kadence/v1`);
  }
  if (!populatedArray(contract.commands, (command) => nonemptyText(command?.name))) {
    throw new Error(`${path} must contain contract commands with nonempty names`);
  }
  if (!populatedArray(contract.errors, (error) => nonemptyText(error?.code) && nonemptyText(error.meaning))) {
    throw new Error(`${path} must contain contract errors with nonempty codes and meanings`);
  }
  const { shapes } = contract;
  const hasRequiredFields = (shape) => populatedArray(shape?.required, nonemptyText);
  if (!shapes || typeof shapes !== 'object' || Array.isArray(shapes)
    || !populatedArray(Object.values(shapes), hasRequiredFields)) {
    throw new Error(`${path} must contain contract shapes with nonempty required field lists`);
  }

  // Check the version above, then remove precisely that field from the comparison.
  const { version: _version, ...tool } = contract.tool;
  return { ...contract, tool };
}

function main(args) {
  const [command, tag, candidatePath] = args;
  if ((command !== 'plan' && command !== 'verify') || tag === undefined
    || args.length > (command === 'plan' ? 2 : 3)) {
    throw new Error('Usage: node scripts/release.mjs plan TAG or verify TAG [candidate-reference-path]');
  }

  const { channel, candidate } = plan(tag);
  if (command === 'plan') {
    process.stdout.write(`tag=${tag}\nchannel=${channel}\ncandidate=${candidate}\n`);
    return;
  }

  if (!candidate && candidatePath !== undefined) {
    throw new Error('This release does not use a candidate reference');
  }
  if (candidate && !candidatePath) {
    throw new Error(`A candidate reference path is required for ${candidate}`);
  }

  const built = readContract('dist/reference.json', tag.slice(1));
  if (candidate) {
    const released = readContract(candidatePath, candidate.slice(1));
    if (!isDeepStrictEqual(built, released)) {
      throw new Error(`The built CLI contract differs from ${candidate}`);
    }
  }
}

try {
  main(process.argv.slice(2));
} catch (error) {
  console.error(`release: ${error.message}`);
  process.exitCode = 1;
}
