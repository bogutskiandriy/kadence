#!/usr/bin/env node
/**
 * The agent skill package (KAD-12, T65).
 *
 * Generate these files from agents/kadence/{SKILL.md,icon.png} and package.json.
 *
 *   skills/kadence/SKILL.md                                  standalone skill
 *   .claude-plugin/marketplace.json                          repository marketplace
 *   agents/kadence/claude-plugin/.claude-plugin/plugin.json   the plugin manifest
 *   agents/kadence/claude-plugin/.claude-plugin/icon.png      the plugin icon, verbatim
 *   agents/kadence/claude-plugin/skills/kadence/SKILL.md      the skill, with LF line endings
 *   agents/kadence/cursor/kadence.mdc                          a Cursor project rule
 *
 * The plugin uses the CLI version so that its guidance matches the available commands.
 *
 * Usage:
 *   node scripts/agent-package.mjs            write the generated files
 *   node scripts/agent-package.mjs --check    exit 1, naming the file, if any is stale
 *   node scripts/agent-package.mjs --root <dir>
 *
 * Plain Node, no dependencies, no network: it runs where the CLI runs.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const check = args.includes('--check');
const rootAt = args.indexOf('--root');
const root =
  rootAt === -1 ? resolve(dirname(fileURLToPath(import.meta.url)), '..') : resolve(args[rootAt + 1] ?? '.');

// Check the PNG signature and IHDR fields before replacing a good plugin copy.
function hasDirectoryIconHeader(png) {
  if (png.length < 33 || png.length >= 2_000_000) return false;
  if (png.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452') return false;
  const width = png.readUInt32BE(16);
  if (width < 512 || width > 2048 || png.readUInt32BE(20) !== width) return false;
  const [depth, colorType, compression, filter, interlace] = png.subarray(24, 29);
  const depthsByColorType = {
    0: [1, 2, 4, 8, 16], // grayscale
    2: [8, 16], // truecolor
    3: [1, 2, 4, 8], // indexed
    4: [8, 16], // grayscale with alpha
    6: [8, 16], // truecolor with alpha
  };
  if (!depthsByColorType[colorType]?.includes(depth)) return false;
  return compression === 0 && filter === 0 && interlace <= 1;
}

const iconPath = 'agents/kadence/icon.png';
const iconFile = join(root, iconPath);
const icon = existsSync(iconFile) ? readFileSync(iconFile) : null;
if (!icon || !hasDirectoryIconHeader(icon)) {
  process.stderr.write(`Restore ${iconPath} as a square PNG (512 to 2048 px, under 2 MB).\n`);
  process.exit(2);
}
const skillPath = join(root, 'agents/kadence/SKILL.md');
const skill = readFileSync(skillPath, 'utf8').replace(/\r\n/g, '\n');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

const match = /^---\n([\s\S]*?)\n---\n/.exec(skill);
if (match === null) {
  process.stderr.write(`${relative(root, skillPath)} has no frontmatter.\n`);
  process.exit(2);
}
const front = Object.fromEntries(
  match[1].split('\n').map((line) => {
    const at = line.indexOf(':');
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }),
);
const body = skill.slice(match[0].length);

const plugin = {
  name: 'kadence',
  version: pkg.version,
  description: front.description,
  author: { name: 'kadence' },
  homepage: pkg.homepage,
  repository: typeof pkg.repository === 'object' ? pkg.repository.url.replace(/^git\+/, '') : pkg.repository,
  license: pkg.license,
  icon: './.claude-plugin/icon.png',
  keywords: ['tasks', 'decisions', 'journal', 'git', 'agents'],
};

const marketplace = {
  name: plugin.name,
  description: pkg.description,
  owner: plugin.author,
  plugins: [
    {
      name: plugin.name,
      source: './agents/kadence/claude-plugin',
      description: plugin.description,
      version: plugin.version,
    },
  ],
};

// Cursor reads `description` to decide when to attach an agent-requested rule;
// alwaysApply stays false so the rule costs nothing in a session that never
// touches the journal.
const cursor = `---\ndescription: ${front.description}\nglobs:\nalwaysApply: false\n---\n${body}`;

const outputs = [
  ['skills/kadence/SKILL.md', skill],
  ['.claude-plugin/marketplace.json', `${JSON.stringify(marketplace, null, 2)}\n`],
  ['agents/kadence/claude-plugin/.claude-plugin/plugin.json', `${JSON.stringify(plugin, null, 2)}\n`],
  ['agents/kadence/claude-plugin/.claude-plugin/icon.png', icon],
  ['agents/kadence/claude-plugin/skills/kadence/SKILL.md', skill],
  ['agents/kadence/cursor/kadence.mdc', cursor],
];

const stale = [];
for (const [path, content] of outputs) {
  const file = join(root, path);
  if (existsSync(file) && readFileSync(file).equals(Buffer.from(content))) continue;
  if (check) {
    stale.push(path);
    continue;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  process.stdout.write(`wrote ${path}\n`);
}

if (check && stale.length > 0) {
  process.stdout.write(
    `Out of date with agents/kadence/SKILL.md, ${iconPath} or package.json:\n${stale.map((p) => `  ${p}`).join('\n')}\n` +
      'Run: node scripts/agent-package.mjs\n',
  );
  process.exit(1);
}
