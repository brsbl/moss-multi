// Table rows someone is changing (A§17): a push that takes a row out of the note (to make it anew where it moved, or
// for good) waits while another person changed it in the last half minute, as typing that reaches the old row
// afterwards would be lost. The push is answered "try again soon", not refused, so a sync goes on after the wait.
// A cursor alone holds nothing back: a row someone only sits in has nothing of theirs to lose.
import * as Y from 'yjs';
import { eachDeleted } from './removals.ts';

/** How long after someone's change a row counts as in use. */
export const ROW_IN_USE_MS = 30_000;

/** Whether an item is a table row. */
export const isRow = (item: Y.Item) => item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText && item.content.type.getAttribute('__type') === 'tablerow';
const key = (item: Y.Item) => `${item.id.client}:${item.id.clock}`;

/** When someone last changed each table row, by the row's item; in memory. */
export class RowEdits {
  readonly #at = new Map<string, number>();

  /** After a transaction a person's socket made. */
  note(txn: Y.Transaction, now = Date.now()): void {
    for (const type of txn.changed.keys()) {
      for (let item = type._item; item; item = (item.parent as Y.AbstractType<unknown>)._item) if (isRow(item)) this.#at.set(key(item), now);
    }
    if (this.#at.size > 4096) for (const [id, at] of this.#at) if (now - at > ROW_IN_USE_MS) this.#at.delete(id);
  }

  /** Whether a write (its update, not yet applied) removes a table row another person changed in the last ROW_IN_USE_MS. */
  inUse(doc: Y.Doc, update: Uint8Array, now = Date.now()): boolean {
    let used = false;
    eachDeleted(doc, Y.decodeUpdate(update).ds, (struct) => {
      if (isRow(struct) && now - (this.#at.get(key(struct)) ?? -Infinity) < ROW_IN_USE_MS) used = true;
    });
    return used;
  }
}
