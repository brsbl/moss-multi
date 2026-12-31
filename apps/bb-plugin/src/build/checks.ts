// What packaging (package.mjs) holds to: the package is one commit's, checked again once it is laid out, and the web
// app's own build is left as it was found.
import { existsSync, renameSync, rmSync } from 'node:fs';

export interface Checkout {
  commit: string;
  dirty: boolean;
}

/** Why the package is not the checkout it started from, or null when it is: the commit moved, or a clean tree changed. */
export function changedDuring(start: Checkout, end: Checkout): string | null {
  if (end.commit !== start.commit) return `the commit changed during the build (${start.commit.slice(0, 12)} to ${end.commit.slice(0, 12)})`;
  if (!start.dirty && end.dirty) return 'the working tree changed during the build';
  return null;
}

/** Runs `build` with `dir` its own: what was there is set aside and put back after, however the build ends. */
export function asideWhile<T>(dir: string, build: () => T): T {
  const aside = existsSync(dir) ? `${dir}.kept-${process.pid}-${Date.now()}` : null;
  if (aside) renameSync(dir, aside);
  try {
    return build();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (aside) renameSync(aside, dir);
  }
}
