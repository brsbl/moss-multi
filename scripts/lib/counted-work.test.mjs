// The shared work count: a loop pass is one count, the same on every run, whatever the clock does meanwhile; and a
// count that cannot see the code fails instead of passing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { countWork } from './counted-work.mjs';

await vi.hoisted(async () => (await import('./counted-work.mjs')).startCounting());

/** `n` passes of one loop. */
function linear(n) {
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += i;
  return sum;
}

/** `n` passes, each rescanning what came before: n squared over two. */
function quadratic(n) {
  let sum = 0;
  for (let i = 0; i < n; i += 1) for (let j = 0; j < i; j += 1) sum += j;
  return sum;
}

/** `n` loop passes, with the thread asleep for `stall` ms in the middle (no JavaScript runs meanwhile). */
function stalled(n, stall) {
  const sum = linear(n);
  if (stall > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, stall);
  return sum + linear(n);
}

describe('countWork', () => {
  it('counts four times the passes for four times a linear loop, and sixteen times for a quadratic one', async () => {
    const small = await countWork(() => linear(1_000));
    const large = await countWork(() => linear(4_000));
    expect(small).toBeGreaterThanOrEqual(1_000);
    expect(large).toBeGreaterThanOrEqual(3.9 * small);
    expect(large).toBeLessThanOrEqual(4 * small + 16);
    const smallSquare = await countWork(() => quadratic(200));
    const largeSquare = await countWork(() => quadratic(800));
    expect(largeSquare).toBeGreaterThanOrEqual(15 * smallSquare);
  });

  it('gives the same count again, and after the code has run hot', async () => {
    const first = await countWork(() => quadratic(300));
    expect(await countWork(() => quadratic(300))).toBe(first);
    for (let i = 0; i < 2_000; i += 1) quadratic(300);
    expect(await countWork(() => quadratic(300))).toBe(first);
  });

  it('counts nothing for time that passes: a 60 ms stall inside the run adds at most its own branch', async () => {
    const plain = await countWork(() => stalled(1_000, 0));
    const started = performance.now();
    const slow = await countWork(() => stalled(1_000, 60));
    expect(performance.now() - started).toBeGreaterThanOrEqual(55);
    expect(slow - plain).toBeGreaterThanOrEqual(0);
    expect(slow - plain).toBeLessThanOrEqual(2);
  });

  it('throws when nothing was counted', async () => {
    await expect(countWork(() => {})).rejects.toThrow('nothing was counted');
  });

  it('throws when the code ran before the counters started, though some of it is counted', () => {
    // A fresh process: `seen` is counted, `unseen` was compiled and run before the counters started.
    const dir = mkdtempSync(join(tmpdir(), 'counted-work-'));
    try {
      const script = join(dir, 'blind.mjs');
      writeFileSync(
        script,
        [
          `import { countWork, startCounting } from ${JSON.stringify(new URL('./counted-work.mjs', import.meta.url).href)};`,
          'function unseen(n) { let sum = 0; for (let i = 0; i < n; i += 1) sum += i; return sum; }',
          'unseen(1_000);',
          'await startCounting();',
          'const seen = (n) => { let sum = 0; for (let i = 0; i < n; i += 1) sum += i; return sum; };',
          'try { await countWork(() => seen(1_000) + unseen(1_000)); console.log("counted"); } catch (error) { console.log(error.message); }',
        ].join('\n'),
      );
      const said = execFileSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 }).trim();
      expect(said).toMatch(/^countWork: \d+ functions ran without block counters/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
