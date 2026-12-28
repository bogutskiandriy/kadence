import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const PERFORMANCE_FILE = 'test/perf.test.ts';

test('Windows CI shards all tests except the independently scheduled performance file', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = workflow.match(/^  windows-suite:[ \t]*\r?\n((?:\s*\r?\n| {4}[^\r\n]*\r?\n)*)/m)?.[1];
  expect(job, 'CI needs a separate Windows full-suite job').toBeDefined();
  expect(job).toMatch(/^    runs-on: windows-latest\s*$/m);
  expect(job).toMatch(/^      fail-fast: false\s*$/m);

  const matrix = job?.match(/^      matrix:\r?\n((?: {8}[^\r\n]*\r?\n)+)/m)?.[1];
  const shards = matrix?.match(/^        shard: \[([^\]]+)\]\s*$/m)?.[1];
  expect(shards?.split(',').map((shard) => Number(shard.trim()))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  expect(matrix?.trimEnd().split(/\r?\n/).slice(1), 'The matrix needs one extra performance worker').toEqual([
    '        include:',
    '          - shard: perf',
  ]);

  const testSteps = job?.split(/^      - /m).flatMap((step) => {
    const command = step.match(/^        run: npm test -- ([^\r\n]+)$/m)?.[1];
    if (!command) return [];
    const condition = step.match(/^        if: ([^\r\n]+)$/m)?.[1];
    const args = command.trim().match(/--shard=\$\{\{\s*matrix\.shard\s*\}\}\/8(?=\s|$)|\S+/g)?.sort();
    return [{ condition, args }];
  });
  const runOptions = ['--testTimeout=30000', '--hookTimeout=30000', '--reporter=verbose'];
  expect(testSteps, 'The eight shards and the performance worker must cover disjoint files').toHaveLength(2);
  expect(testSteps).toEqual(expect.arrayContaining([
    {
      condition: "matrix.shard != 'perf'",
      args: [...runOptions, '--shard=${{ matrix.shard }}/8', `--exclude=${PERFORMANCE_FILE}`].sort(),
    },
    {
      condition: "matrix.shard == 'perf'",
      args: [...runOptions, PERFORMANCE_FILE].sort(),
    },
  ]));
});

test('Vitest discovers each file in exactly one Windows test group', () => {
  const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
  const cwd = new URL('../', import.meta.url);
  const listFiles = (...args: string[]) => execFileSync(
    process.execPath,
    [vitest, 'list', '--filesOnly', ...args],
    { cwd, encoding: 'utf8' },
  ).trim().split(/\r?\n/).map((file) => file.replaceAll('\\', '/'));

  const performanceFiles = listFiles(PERFORMANCE_FILE);
  expect(performanceFiles, 'The performance filter must select only the root performance file').toEqual([
    PERFORMANCE_FILE,
  ]);

  const combinedFiles = [...listFiles(`--exclude=${PERFORMANCE_FILE}`), ...performanceFiles];
  expect(new Set(combinedFiles).size).toBe(combinedFiles.length);
  expect(combinedFiles.sort()).toEqual(listFiles().sort());
});
