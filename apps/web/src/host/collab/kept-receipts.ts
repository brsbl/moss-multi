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
 * A mark is answered once the server has acked everything this window typed before it heard the mark: then nothing
 * older can still arrive from it. `own` is the window's clock when the mark was heard.
 */
export class Receipts {
  #due: { n: number; own: number } | null = null;

  constructor(private readonly doc: Y.Doc, private readonly send: (text: string) => boolean) {}

  heard(n: number): void {
    if (!Number.isSafeInteger(n) || n < 0) return;
    const own = Y.getState(this.doc.store, this.doc.clientID);
    this.#due = this.#due && this.#due.n >= n ? this.#due : { n, own: Math.max(own, this.#due?.own ?? 0) };
  }

  /** After each ack: answers the mark once `acked` (the server's clock for this window) covers it. */
  settle(acked: number): void {
    const due = this.#due;
    if (!due || acked < due.own) return;
    if (this.send(JSON.stringify({ t: 'seen', n: due.n }))) this.#due = null;
  }

  /** A new socket: the server marks again when this window is behind. */
  reset(): void {
    this.#due = null;
  }
}

/**
 * The text this window typed that the server has not acked, block by block: what a refusal would otherwise lose.
 * Each block's characters in document order; deleted ones are left out.
 */
export function unackedText(doc: Y.Doc, from: number): string[] {
  const structs = doc.store.clients.get(doc.clientID) ?? [];
  const blocks = new Map<Y.AbstractType<unknown>, string>();
  for (const struct of structs) {
    if (struct.id.clock + struct.length <= from || !(struct instanceof Y.Item) || struct.deleted || !(struct.content instanceof Y.ContentString)) continue;
    const text = struct.content.str.slice(Math.max(0, from - struct.id.clock));
    if (!text) continue;
    const parent = struct.parent as Y.AbstractType<unknown>;
    blocks.set(parent, (blocks.get(parent) ?? '') + text);
  }
  return [...blocks.values()].map((text) => text.trim()).filter(Boolean);
}
