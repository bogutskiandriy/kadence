import { describe, it, expect, beforeAll, onTestFinished } from 'vitest';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, cpSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * The agent skill package (KAD-12, T65).
 *
 * One SKILL.md is the source for the standalone skill, Claude Code plugin
 * and Cursor rule. One script keeps the packages in sync. The skill is
 * loaded into an agent's context, so it is held to a size, and every command
 * it names has to be one the CLI has — a skill that teaches a command nobody
 * shipped is worse than none, because the agent trusts it.
 */

const ROOT = resolve('.');
const SKILL = join(ROOT, 'agents/kadence/SKILL.md');
const SCRIPT = join(ROOT, 'scripts/agent-package.mjs');
const PLUGIN = join(ROOT, 'agents/kadence/claude-plugin/.claude-plugin/plugin.json');
const ICON = 'agents/kadence/icon.png';
const PLUGIN_ICON = 'agents/kadence/claude-plugin/.claude-plugin/icon.png';
const PLUGIN_SKILL = 'agents/kadence/claude-plugin/skills/kadence/SKILL.md';
const CURSOR = 'agents/kadence/cursor/kadence.mdc';

const readSkill = () => readFileSync(SKILL, 'utf8').replace(/\r\n/g, '\n');

let schemaCommands: string[] = [];
beforeAll(() => {
  const r = spawnSync('node', [join(ROOT, 'dist/cli.js'), 'schema', '--json'], { encoding: 'utf8' });
  schemaCommands = (JSON.parse(r.stdout).contract.commands as { name: string }[]).map((c) => c.name);
});

function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (m === null) return {};
  return Object.fromEntries(
    m[1]!.split('\n').map((l) => {
      const i = l.indexOf(':');
      return [l.slice(0, i).trim(), l.slice(i + 1).trim()];
    }),
  );
}

describe('SKILL.md', () => {
  it('is at most 60 lines — it is loaded into the agent context', () => {
    expect(readSkill().trimEnd().split('\n').length).toBeLessThanOrEqual(60);
  });

  it('names itself and says when to use it, in the frontmatter skills are matched by', () => {
    const fm = frontmatter(readSkill());
    expect(fm['name']).toBe('kadence');
    expect(fm['description']?.length ?? 0).toBeGreaterThan(40);
  });

  it('teaches only commands the CLI has', () => {
    // As code — an indented line or inside backticks — not the word in prose.
    const named = [...readSkill().matchAll(/(?:^ {4}|`)kadence ([a-z]+)(?: ([a-z]+))?/gm)].map((m) => [m[1]!, m[2]]);
    expect(named.length).toBeGreaterThan(10);
    const known = new Set(schemaCommands);
    const top = new Set(schemaCommands.map((c) => c.split(' ')[0]!));
    const unknown = named.filter(([cmd, sub]) => !(sub !== undefined && known.has(`${cmd} ${sub}`)) && !top.has(cmd!));
    expect(unknown).toEqual([]);
  });

  it('starts with prime and searches before grep, the two habits that were measured', () => {
    const text = readSkill();
    expect(text).toMatch(/kadence prime/);
    const rule = text.split(/\n\s*\n/).find((p) => p.includes('kadence search') && /\bgrep\b/.test(p));
    expect(rule).toBeDefined();
  });
});

describe('the generated packages', () => {
  it('provides a standalone skill and a marketplace pointing to the matching plugin', () => {
    const standalone = join(ROOT, 'skills/kadence/SKILL.md');
    const marketplace = join(ROOT, '.claude-plugin/marketplace.json');
    expect(readdirSync(join(ROOT, 'skills/kadence'))).toEqual(['SKILL.md']);
    expect(readFileSync(standalone, 'utf8')).toBe(readSkill());
    expect(existsSync(marketplace)).toBe(true);
    const catalog = JSON.parse(readFileSync(marketplace, 'utf8'));
    expect(catalog.name).toBe('kadence');
    expect(catalog.description).toBe(JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).description);
    const entry = catalog.plugins.find((p: { name: string }) => p.name === 'kadence');
    expect(entry.source).toMatch(/^\.\//);
    expect(resolve(ROOT, entry.source, '.claude-plugin/plugin.json')).toBe(PLUGIN);
    const plugin = JSON.parse(readFileSync(PLUGIN, 'utf8'));
    expect(entry.version).toBe(plugin.version);
    expect(entry.description).toBe(plugin.description);
    expect(catalog).not.toHaveProperty('icon');
    expect(entry).not.toHaveProperty('icon');
    expect(plugin.icon).toBe('./.claude-plugin/icon.png');
  });

  it('includes a directory-sized PNG matching the Kadence icon byte for byte', () => {
    const path = join(ROOT, PLUGIN_ICON);
    expect(existsSync(path), PLUGIN_ICON).toBe(true);
    const png = readFileSync(path);
    expect(png.length).toBeGreaterThan(24);
    expect(png.length).toBeLessThan(2_000_000);
    expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
    expect(png.toString('ascii', 12, 16)).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(1024);
    expect(png.readUInt32BE(20)).toBe(1024);
    expect(png.equals(readFileSync(join(ROOT, ICON)))).toBe(true);
  });

  it('matches the current package inputs', () => {
    const r = spawnSync('node', [SCRIPT, '--check'], { cwd: ROOT, encoding: 'utf8' });
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  it('carry a Claude Code plugin manifest at the version being released', () => {
    const manifest = JSON.parse(readFileSync(PLUGIN, 'utf8'));
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect(manifest.name).toBe('kadence');
    expect(manifest.version).toBe(pkg.version);
    expect(manifest.license).toBe(pkg.license);
    expect(readFileSync(join(ROOT, PLUGIN_SKILL), 'utf8')).toBe(readSkill());
  });

  it('carry a Cursor rule with its own frontmatter and the same body', () => {
    const rule = readFileSync(join(ROOT, CURSOR), 'utf8');
    const fm = frontmatter(rule);
    expect(fm['description']?.length ?? 0).toBeGreaterThan(40);
    expect(fm['alwaysApply']).toBe('false');
    const body = (t: string) => t.replace(/^---\n[\s\S]*?\n---\n/, '').trim();
    expect(body(rule)).toBe(body(readSkill()));
  });

  function packageCopy() {
    const copy = mkdtempSync(join(tmpdir(), 'kadence-agent-pkg-'));
    onTestFinished(() => rmSync(copy, { recursive: true, force: true }));
    cpSync(join(ROOT, 'agents'), join(copy, 'agents'), { recursive: true });
    cpSync(join(ROOT, 'package.json'), join(copy, 'package.json'));
    const generate = (...args: string[]) =>
      spawnSync('node', [SCRIPT, '--root', copy, ...args], { encoding: 'utf8' });
    return { copy, generate };
  }

  it('generates LF artifacts from a CRLF source skill', () => {
    const { copy, generate } = packageCopy();
    const path = join(copy, 'agents/kadence/SKILL.md');
    const lf = readFileSync(path, 'utf8').replace(/\r\n/g, '\n');
    const crlf = lf.replace(/\n/g, '\r\n');
    writeFileSync(path, crlf);

    const result = generate();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(readFileSync(path, 'utf8')).toBe(crlf);
    expect(readFileSync(join(copy, 'skills/kadence/SKILL.md'), 'utf8')).toBe(lf);
    expect(readFileSync(join(copy, PLUGIN_SKILL), 'utf8')).toBe(lf);
    expect(readFileSync(join(copy, CURSOR), 'utf8')).not.toContain('\r');
    expect(generate('--check').status).toBe(0);
  });

  it.each(['missing', 'corrupt'])('reports a %s plugin icon without writing, then repairs it once', (state) => {
    const { copy, generate } = packageCopy();
    const path = join(copy, PLUGIN_ICON);
    const source = readFileSync(join(copy, ICON));
    const corrupt = Buffer.from(source);
    corrupt[0] = 0x88; // Decodes to the same UTF-8 replacement character as 0x89.
    expect(generate().status).toBe(0);
    if (state === 'missing') rmSync(path, { force: true });
    else writeFileSync(path, corrupt);

    const check = generate('--check');
    expect(check.status).toBe(1);
    expect(check.stdout.split('\n').map((line) => line.trim())).toContain(PLUGIN_ICON);
    if (state === 'missing') expect(existsSync(path)).toBe(false);
    else expect(readFileSync(path).equals(corrupt)).toBe(true);

    expect(generate().status).toBe(0);
    expect(readFileSync(path).equals(source)).toBe(true);
    expect(generate('--check').status).toBe(0);
    expect(generate()).toMatchObject({ status: 0, stdout: '' });
  });

  function resizedHeader(width: number, height: number) {
    const png = readFileSync(join(ROOT, ICON));
    png.writeUInt32BE(width, 16);
    png.writeUInt32BE(height, 20);
    return png;
  }

  const icon = readFileSync(join(ROOT, ICON));
  function encodedHeader(depth: number, colorType: number, compression = 0, filter = 0, interlace = 0) {
    const png = Buffer.from(icon);
    png.set([depth, colorType, compression, filter, interlace], 24);
    return png;
  }

  it.each([
    ['missing', null],
    ['empty', Buffer.alloc(0)],
    ['truncated', icon.subarray(0, 22)],
    ['non-PNG', Buffer.from(icon).fill(0, 0, 8)],
    ['oversized', Buffer.concat([icon], 2_000_000)],
    ['non-square', resizedHeader(1024, 800)],
    ['too small', resizedHeader(511, 511)],
    ['too large', resizedHeader(2049, 2049)],
    ['zero bit depth', encodedHeader(0, 6)],
    ['an unknown color type', encodedHeader(8, 1)],
    ['4-bit RGBA', encodedHeader(4, 6)],
    ['16-bit indexed color', encodedHeader(16, 3)],
    ['an unknown compression method', encodedHeader(8, 6, 1)],
    ['an unknown filter method', encodedHeader(8, 6, 0, 1)],
    ['an unknown interlace method', encodedHeader(8, 6, 0, 0, 2)],
  ] as const)('preserves the plugin icon when the source is %s', (_, data) => {
    const { copy, generate } = packageCopy();
    if (data === null) rmSync(join(copy, ICON));
    else writeFileSync(join(copy, ICON), data);
    for (const result of [generate('--check'), generate()]) {
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(ICON);
      expect(result.stderr).toMatch(/restore/i);
    }
    expect(readFileSync(join(copy, PLUGIN_ICON)).equals(readFileSync(join(ROOT, PLUGIN_ICON)))).toBe(true);
  });

  it('--check names stale outputs after a release or manual edit and regeneration repairs them', () => {
    const { copy, generate } = packageCopy();
    const pkg = JSON.parse(readFileSync(join(copy, 'package.json'), 'utf8'));
    expect(generate().status).toBe(0);
    writeFileSync(join(copy, 'package.json'), JSON.stringify({ ...pkg, version: '1.2.3-test' }));
    writeFileSync(join(copy, 'agents/kadence/SKILL.md'), readFileSync(SKILL, 'utf8') + '\nNew guidance\n');
    writeFileSync(join(copy, CURSOR), 'edited by hand\n');
    const r = generate('--check');
    expect(r.status).toBe(1);
    const stale = r.stdout.split('\n').map((line) => line.trim());
    expect(stale).toContain(CURSOR);
    expect(stale).toContain('skills/kadence/SKILL.md');
    expect(stale).toContain('.claude-plugin/marketplace.json');
    expect(generate().status).toBe(0);
    expect(generate('--check').status).toBe(0);
    const catalog = JSON.parse(readFileSync(join(copy, '.claude-plugin/marketplace.json'), 'utf8'));
    expect(catalog.plugins[0].version).toBe('1.2.3-test');
    expect(readFileSync(join(copy, 'skills/kadence/SKILL.md'), 'utf8')).toContain('New guidance');
  });

  it('is not shipped in the npm package — it is installed through the agents, not npm', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    expect((pkg.files as string[]).some((f) => /^(agents|skills|\.claude-plugin)(\/|$)/.test(f))).toBe(false);
    expect(existsSync(SKILL)).toBe(true);
  });
});
