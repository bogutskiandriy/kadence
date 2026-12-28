import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

test('CI runs the full Vitest suite across native Windows shards', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = workflow.match(/^  windows-suite:[ \t]*\r?\n((?:\s*\r?\n| {4}[^\r\n]*\r?\n)*)/m)?.[1];
  expect(job, 'CI needs a separate Windows full-suite job').toBeDefined();
  expect(job).toMatch(/^    runs-on: windows-latest\s*$/m);
  expect(job).toMatch(/^      fail-fast: false\s*$/m);

  const shards = job?.match(/^        shard: \[([^\]]+)\]\s*$/m)?.[1];
  expect(shards?.split(',').map((shard) => Number(shard.trim()))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);

  const args = job?.match(/^ +(?:run: )?npm test -- ([^\r\n]+)$/m)?.[1]
    ?.trim().match(/--shard=\$\{\{\s*matrix\.shard\s*\}\}\/8(?=\s|$)|\S+/g);
  expect(args, 'Vitest must run a matrix shard without a file filter or retry').toHaveLength(4);
  expect(args).toEqual(expect.arrayContaining([
    expect.stringMatching(/^--shard=\$\{\{\s*matrix\.shard\s*\}\}\/8$/),
    expect.stringMatching(/^--testTimeout=\d+$/),
    expect.stringMatching(/^--hookTimeout=\d+$/),
    expect.stringMatching(/^--reporter=\w+$/),
  ]));
});
