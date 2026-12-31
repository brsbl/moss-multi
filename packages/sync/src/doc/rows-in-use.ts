// Table rows someone is in (A§17): a push that takes a row out of the note (to make it anew where it moved) waits
// while another person's cursor is in it or they changed it in the last few seconds, as typing that reaches the old
// row afterwards would be lost. The push is answered "try again soon", not refused, so a sync goes on after the wait.
import * as Y from 'yjs';

/** How long after someone's change a row counts as in use. */
export const ROW_IN_USE_MS = 10_000;

const isRow = (item: Y.Item) => item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText && item.content.type.getAttribute('__type') === 'tablerow';
const key = (item: Y.Item) => `${item.id.client}:${item.id.clock}`;

/** The table row holding an item, or null. */
function rowOf(start: Y.Item | null): Y.Item | null {
  for (let item = start; item; item = (item.parent as Y.AbstractType<unknown>)._item) if (isRow(item)) return item;
  return null;
}

/** When someone last changed each table row, by the row's item; in memory. */
export class RowEdits {
  readonly #at = new Map<string, number>();

  /** After a transaction a person's socket made. */
  note(txn: Y.Transaction, now = Date.now()): void {
    for (const type of txn.changed.keys()) {
      const row = rowOf(type._item);
      if (row) this.#at.set(key(row), now);
    }
    if (this.#at.size > 4096) for (const [id, at] of this.#at) if (now - at > ROW_IN_USE_MS) this.#at.delete(id);
  }

  /**
   * Whether a write (its update, not yet applied) removes a table row another person's cursor or selection is in, or
   * that they changed in the last ROW_IN_USE_MS. cursors: the relative positions of other people's presence.
   */
  inUse(doc: Y.Doc, update: Uint8Array, cursors: readonly unknown[], now = Date.now()): boolean {
    const rows = new Set<string>();
    for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
      for (const { clock, len } of ranges) {
        for (let at = clock; at < clock + len;) {
          let struct: Y.Item | Y.GC | Y.Skip;
          try {
            struct = Y.getItem(doc.store, { client, clock: at }) as Y.Item | Y.GC;
          } catch {
            break;
          }
          if (struct instanceof Y.Item && isRow(struct)) rows.add(key(struct));
          at = struct.id.clock + struct.length;
        }
      }
    }
    if (!rows.size) return false;
    for (const id of rows) if (now - (this.#at.get(id) ?? -Infinity) < ROW_IN_USE_MS) return true;
    for (const cursor of cursors) {
      try {
        const position = Y.createRelativePositionFromJSON(cursor);
        const id = position.item ?? position.type;
        const item = id ? (Y.getItem(doc.store, id) as Y.Item | Y.GC) : null;
        const row = item instanceof Y.Item ? rowOf(item) : null;
        if (row && rows.has(key(row))) return true;
      } catch {
        // A position this doc does not hold is in no row.
      }
    }
    return false;
  }
}
