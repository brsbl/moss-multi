// Paragraphs and notes that overflowed Lexical's recursion or took quadratic time or worse (T3.S4's checker repros)
// import, and import and export, with work in proportion to their size: four times the text does about four times
// the work, where a quadratic step does sixteen.
//
// The work is counted, not timed (scripts/lib/counted-work.mjs): timed, the same linear import measured from 2 to 6
// times the smaller one on a shared runner. Beside the count, one reading of each run's time is held under a wide
// ceiling, for work the count does not see (a regular expression, a native scan or copy). Such work under the ceiling
// is held by the checks job's 'Converter in workerd (SP2)' step.
import { describe, expect, it, vi } from 'vitest';
import { countWork } from '../../../../scripts/lib/counted-work.mjs';
import { exportMarkdown, importMarkdown } from './index.ts';

await vi.hoisted(async () => (await import('../../../../scripts/lib/counted-work.mjs')).startCounting());

/** Four times the text may do this many times the work (linear is 4, quadratic 16), plus a fixed part. */
const FACTOR = 5;
const FIXED = 20_000;

// Time ceilings in ms at n and at 4n: ten times the slowest of 100 fresh processes, two at once with the counters on,
// and never above 3,000 ms at n. Fitted once on the CI's runners; they are not refitted or raised.
const CEILINGS: Record<string, readonly [number, number]> = {
  'formatted pill openers before one destination': [3_000, 400],
  'URL labels before one destination': [3_000, 520],
  'raw URLs': [200, 720],
  'embeddable URLs': [220, 780],
  'emphasis spans': [640, 330],
  'a table cell of escaped backticks': [120, 250],
  'a table row of escaped wiki openers': [790, 2_100],
  'a table row of backslashes': [220, 640],
  'a table row of empty cells': [620, 2_200],
  'lines of one quote': [3_000, 17_000],
  'tab-indented lines': [2_500, 8_900],
  'entity-tab-indented lines': [2_000, 7_000],
  'a line of entity tabs': [180, 600],
  'tab group openers': [2_400, 8_100],
  'table rows of open wiki links': [3_000, 14_000],
  'table rows of open wiki links after a table': [2_200, 8_000],
  'pill openers between bold delimiters': [280, 780],
};

/** The work `run` does on `body(n)` and on `body(4 * n)`, held to linear, and the time of each under its ceiling. */
async function expectLinearWork(name: string, run: (markdown: string) => void, body: (n: number) => string, n: number): Promise<void> {
  // What a first import sets up once is not the text's work.
  run(body(n / 10));
  const counted = async (markdown: string) => {
    let ms = 0;
    const work = await countWork(() => {
      const started = performance.now();
      run(markdown);
      ms = performance.now() - started;
    });
    return { work, ms };
  };
  const small = await counted(body(n));
  const large = await counted(body(4 * n));
  const [atN, at4N] = CEILINGS[name];
  console.log(`counted work ${JSON.stringify({ shape: name, n, blocks: [small.work, large.work], ms: [Math.round(small.ms), Math.round(large.ms)], ceilings: [atN, at4N] })}`);
  const bound = FACTOR * small.work + FIXED;
  expect(large.work, `${name}: ${n} repeats did ${small.work} units of work, ${4 * n} did ${large.work} (at most ${bound})`).toBeLessThanOrEqual(bound);
  expect(small.ms, `${name}: ${n} repeats took ${small.ms.toFixed(0)} ms, ceiling ${atN}`).toBeLessThan(atN);
  expect(large.ms, `${name}: ${4 * n} repeats took ${large.ms.toFixed(0)} ms, ceiling ${at4N}`).toBeLessThan(at4N);
}

const PARAGRAPHS = [
  ['formatted pill openers before one destination', (n: number) => `x ${'*?['.repeat(n)}](${'a'.repeat(n)}`, 20_000],
  ['URL labels before one destination', (n: number) => `x ${'[http://a'.repeat(n)}](${'a'.repeat(4 * n)}`, 10_000],
  // A word first: a line that starts with a URL is moss's raw-URL block, not inline text.
  ['raw URLs', (n: number) => `x ${'http://a '.repeat(n)}`, 20_000],
  ['embeddable URLs', (n: number) => `x ${'https://example.com '.repeat(n)}`, 10_000],
  ['emphasis spans', (n: number) => `x ${'*a* '.repeat(n)}`, 20_000],
] as const;

// T3.S4's third check: table rows and notes of repeated short lines that took quadratic time or worse (moss's table
// parsing, its block scans and cell merges, Lexical's joining of a paragraph's lines and its tab split).
const NOTES = [
  ['a table cell of escaped backticks', (n: number) => `| \`${'\\`'.repeat(n)}x |`, 500],
  ['a table row of escaped wiki openers', (n: number) => `| a | ${'\\[[a | '.repeat(n)} |`, 300],
  ['a table row of backslashes', (n: number) => `| a | ${'\\'.repeat(n)} |`, 8_000],
  ['a table row of empty cells', (n: number) => `| a ${'|'.repeat(n)}`, 20_000],
  ['lines of one quote', (n: number) => '> a\n'.repeat(n), 4_000],
  ['tab-indented lines', (n: number) => '\ta\n'.repeat(n), 1_000],
  ['entity-tab-indented lines', (n: number) => '&#9;a\n'.repeat(n), 1_000],
  ['a line of entity tabs', (n: number) => `x ${'&#9;'.repeat(n)}`, 5_000],
  ['tab group openers', (n: number) => ':::tabs\n'.repeat(n), 2_000],
  ['table rows of open wiki links', (n: number) => '| [[a\n'.repeat(n), 1_000],
  ['table rows of open wiki links after a table', (n: number) => `| a | b |\n| --- | --- |\n${'| [[c | d |\n'.repeat(n)}`, 500],
  ['pill openers between bold delimiters', (n: number) => `x **${'?['.repeat(n)}**`, 5_000],
] as const;

describe('linear inline import: work in proportion to size @p:tech-4', () => {
  it.each(PARAGRAPHS)('imports one paragraph of many matches with linear work: %s', async (name, body, n) => {
    await expectLinearWork(name, (markdown) => void importMarkdown(markdown), body, n);
  }, 120_000);

  it.each(NOTES)('imports and exports with linear work: %s', async (name, body, n) => {
    await expectLinearWork(name, (markdown) => void exportMarkdown(importMarkdown(markdown)), body, n);
  }, 120_000);
});
