// The window's side of the keep rule (T9.57): its id on the doc socket, its receipts for the server's marks, and the
// text it typed that the server refused because the block it went into was already gone.
import * as Y from 'yjs';
export { forgetOwnDeaths, redoInPlace, releaseHomes } from '@moss-multi/sync/keep-rule';

/** The window a refused session ended, per note: the next session names it so the server forgets it. */
const retired = new Map<string, string>();

export const newWindowId = (): string => crypto.randomUUID();

export function retireWindow(docId: string, window: string): void {
  retired.set(docId, window);
}

/** The window the next session of `docId` replaces, once. */
export function takeRetired(docId: string): string | null {
  const window = retired.get(docId) ?? null;
  retired.delete(docId);
  return window;
}

/**
 * A mark is answered once this socket's first sync is in (so the window holds every removal before the mark) and the
 * server has acked everything this window typed before it heard the mark: then nothing older can still arrive from
 * it. `own` is the window's clock when the mark was heard.
 */
export class Receipts {
  #due: { n: number; own: number; r: number | null } | null = null;
  #synced = false;

  constructor(private readonly doc: Y.Doc, private readonly send: (text: string) => boolean) {}

  /** A mark at `n`; a release also names its number `r`, which the answer carries. */
  heard(n: number, r: number | null = null): void {
    if (!Number.isSafeInteger(n) || n < 0 || (r !== null && (!Number.isSafeInteger(r) || r < 0))) return;
    const release = Math.max(r ?? -1, this.#due?.r ?? -1);
    const r2 = release < 0 ? null : release;
    // A newer due mark stands: an older one adds nothing to wait for. A release is answered with whatever is due.
    if (this.#due && this.#due.n >= n) {
      this.#due = { ...this.#due, r: r2 };
      return;
    }
    this.#due = { n, own: Math.max(Y.getState(this.doc.store, this.doc.clientID), this.#due?.own ?? 0), r: r2 };
  }

  /** After each ack: answers the mark once `acked` (the server's clock for this window) covers it. */
  settle(acked: number): void {
    const due = this.#due;
    if (!due || !this.#synced || acked < due.own) return;
    if (this.send(JSON.stringify(due.r === null ? { t: 'seen', n: due.n } : { t: 'seen', n: due.n, r: due.r }))) this.#due = null;
  }

  /** The socket's first sync is in. */
  synced(acked: number): void {
    this.#synced = true;
    this.settle(acked);
  }

  /** A new socket: the server marks again when this window is behind. */
  reset(): void {
    this.#due = null;
    this.#synced = false;
  }
}
