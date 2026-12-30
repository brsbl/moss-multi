// Counted work for the unit tests' cost guards. A cost guard that compares two clock readings fails when the runner
// changes speed between them (two readings of the same work differ by 2x and more on a shared runner); this compares
// counts instead. The count is V8's own: with precise coverage on, every block of JavaScript (a loop body, a branch,
// the code after a call that may not return) has a counter, and `countWork` adds up how often each was entered while
// a function ran. The same work gives the same count on every run and every runner.
//
// What it does not see: work inside V8's own builtins (a sort, a copy, a string search, a regular expression's
// backtracking) and a callback with no branch of its own run by an array method. A guard on such work keeps a time
// ceiling beside the count, or measures it another way.
import { Session } from 'node:inspector/promises';

let session = null;

/**
 * Starts the counters. Only code compiled after this has them, so a test file calls it before its imports:
 *
 *   await vi.hoisted(async () => (await import('<path>/scripts/lib/counted-work.mjs')).startCounting());
 */
export async function startCounting() {
  if (session) return;
  const started = new Session();
  started.connect();
  await started.post('Profiler.enable');
  await started.post('Profiler.startPreciseCoverage', { callCount: true, detailed: true });
  session = started;
}

// The test runner's own scripts, Node's and this file (its read loop runs between two reads) are not the work under test.
const RUNNER = /^node:|\/node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?(?:vitest|@vitest\/[^/]+|vite|vite-node|chai|tinyspy)\/|\/scripts\/lib\/counted-work\.mjs$/;

/** Since the last read, over every script but the runner's: blocks entered, and functions that ran with no block counters. The read resets the counters. */
async function read() {
  const { result } = await session.post('Profiler.takePreciseCoverage');
  let entered = 0;
  let blockless = 0;
  for (const script of result) {
    if (!script.url || RUNNER.test(script.url)) continue;
    for (const fn of script.functions) {
      // A function's first range is the function itself, counted by calls: optimized code stops counting those, so
      // only the blocks inside count here. Every loop pass and every taken branch is one.
      for (let i = 1; i < fn.ranges.length; i += 1) entered += fn.ranges[i].count;
      // V8 marks a function compiled before the counters started: it runs, and its blocks are not counted.
      if (!fn.isBlockCoverage && fn.ranges[0].count > 0) blockless += 1;
    }
  }
  return { entered, blockless };
}

/**
 * How many blocks of JavaScript `run` entered: its loop passes and branches, in the code under test and everything it
 * calls. `run` is synchronous. Throws when a function that ran has no block counters, or when nothing was counted:
 * either means the code was compiled before `startCounting`.
 */
export async function countWork(run) {
  if (!session) throw new Error('countWork: call startCounting() from vi.hoisted, before the imports');
  await read();
  run();
  const { entered, blockless } = await read();
  if (blockless > 0) throw new Error(`countWork: ${blockless} functions ran without block counters; the code under test was compiled before startCounting()`);
  if (entered === 0) throw new Error('countWork: nothing was counted; the code under test was compiled before startCounting()');
  return entered;
}
