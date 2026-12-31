// Each picked file's result as soon as it has uploaded, a refused one as null (images.pick in uploads.ts reports them),
// so a Sheet places each chosen picture in its own cell as it lands (docs/design/sheet-page.md). moss's callers still
// get the landed files together at the end. A listener is for one pick: the next pick to start takes it, so a second
// pick made while the first still uploads has its own, and each file reaches the pick it was chosen in. Its signal,
// once aborted (she left the note), stops the pick's uploads.
type Listener = ((result: object | null, error?: unknown) => void) & { signal?: AbortSignal; keep?: (files: readonly File[]) => Promise<void> };
let next: Listener | null = null;

/** `listen` hears each result of the next pick to start, which stops uploading once `signal` aborts, and is told the
 * files chosen first (`keep`). Returns a release that drops it if no pick took it. */
export const onPicked = <T extends object>(
  listen: (result: T | null, error?: unknown) => void, signal?: AbortSignal, keep?: (files: readonly File[]) => Promise<void>,
): (() => void) => {
  const mine: Listener = Object.assign((result: object | null, error?: unknown) => listen(result as T | null, error), signal ? { signal } : {}, keep ? { keep } : {});
  next = mine;
  return () => {
    if (next === mine) next = null;
  };
};

/** A pick starting: the listener for its results, if one is waiting. */
export const takePicked = (): Listener | null => {
  const taken = next;
  next = null;
  return taken;
};
