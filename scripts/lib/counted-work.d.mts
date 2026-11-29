// Types for counted-work.mjs, so each package's type check reads the shared count without including scripts/.

/** Starts V8's block counters; call it from `vi.hoisted`, before the imports of the code under test. */
export function startCounting(): Promise<void>;

/** How many blocks of JavaScript (loop passes and branches) the synchronous `run` entered. */
export function countWork(run: () => void): Promise<number>;
