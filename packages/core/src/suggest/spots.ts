// G5 (d), a push suggestion's spots (docs/design/suggestions.md §5): the places a push changes, each with a hash of
// every item there, live or deleted, when the record was made. Accept recomputes the hash on the note as it is, so text
// typed into, deleted from or replaced in those words since makes the record outdated, and stays so after an undo
// (an undo writes new items), as the outdated badge does.
import * as Y from 'yjs';

/**
 * One place, ids as `client:clock`. `[left, right, hash]`: the items between two old characters of one parent (null at
 * its edge, never both). `[within, hash]`: every item inside a block (its id), a root (`#name`) or a whole doc (`*`).
 */
export type Spot = [left: string | null, right: string | null, hash: string] | [within: string, hash: string];

export interface CharRef { item: Y.Item; offset: number }

/** The item holding the character `key` names, and its offset; null for no key; undefined when it is not there. */
export function charAt(store: Y.Doc['store'], key: string | null): CharRef | null | undefined {
  if (key === null) return null;
  const match = typeof key === 'string' ? /^(\d+):(\d+)$/.exec(key) : null;
  if (!match) return undefined;
  const client = Number(match[1]);
  const clock = Number(match[2]);
  const structs = store.clients.get(client);
  if (!structs || clock >= Y.getState(store, client)) return undefined;
  const struct = structs[Y.findIndexSS(structs as never, clock)];
  return struct instanceof Y.Item && struct.parentSub === null ? { item: struct, offset: clock - struct.id.clock } : undefined;
}

/** A 64-bit hash of item runs, so a run split or merged differently in another copy hashes the same. */
class RunHash {
  #h1 = 0xdeadbeef;
  #h2 = 0x41c6ce57;
  #run: [number, number, number, number] | null = null;

  add(item: Y.Item, from: number, to: number): void {
    const deleted = item.deleted ? 1 : 0;
    const clock = item.id.clock + from;
    const run = this.#run;
    if (run && run[0] === item.id.client && run[1] + run[2] === clock && run[3] === deleted) {
      run[2] += to - from;
      return;
    }
    if (run) this.#mix(run);
    this.#run = [item.id.client, clock, to - from, deleted];
  }

  #mix(run: readonly number[]): void {
    for (const n of run) {
      this.#h1 = Math.imul(this.#h1 ^ n, 2654435761);
      this.#h2 = Math.imul(this.#h2 ^ n, 1597334677);
    }
  }

  done(): string {
    if (this.#run) this.#mix(this.#run);
    this.#run = null;
    const h1 = Math.imul(this.#h1 ^ (this.#h1 >>> 16), 2246822507) ^ Math.imul(this.#h2 ^ (this.#h2 >>> 13), 3266489909);
    const h2 = Math.imul(this.#h2 ^ (this.#h2 >>> 16), 2246822507) ^ Math.imul(this.#h1 ^ (this.#h1 >>> 13), 3266489909);
    return (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
  }
}

/** The items between `left` and `right` in `parent`; null when `right` is not reached. */
export function hashBetween(left: CharRef | null, right: CharRef | null, parent: Y.AbstractType<unknown>): string | null {
  const hash = new RunHash();
  let item: Y.Item | null = left ? left.item : parent._start;
  let from = left ? left.offset + 1 : 0;
  for (; item; item = item.right, from = 0) {
    const to = right && item === right.item ? right.offset : item.length;
    if (from < to) hash.add(item, from, to);
    if (right && item === right.item) return hash.done();
  }
  return right ? null : hash.done();
}

function within(type: Y.AbstractType<unknown>, hash: RunHash): void {
  for (let item = type._start; item; item = item.right) {
    hash.add(item, 0, item.length);
    // A deleted block's contents may be collected in one copy and not another; its own item says it was deleted.
    if (!item.deleted && item.content instanceof Y.ContentType) within(item.content.type, hash);
  }
}

/** Every item inside `type`, at any depth. */
export function hashWithin(type: Y.AbstractType<unknown> | null): string {
  const hash = new RunHash();
  if (type) within(type, hash);
  return hash.done();
}

/** Every item of every root of `doc`; a doc that does not exist hashes as an empty one. */
export function hashDoc(doc: Y.Doc | null): string {
  const hash = new RunHash();
  for (const name of doc ? [...doc.share.keys()].sort() : []) within(doc!.share.get(name) as Y.AbstractType<unknown>, hash);
  return hash.done();
}

/** Whether the place `spot` names in `doc` (null: a payload that does not exist) hashes as it did. */
export function spotHolds(doc: Y.Doc | null, spot: unknown): boolean {
  if (!Array.isArray(spot)) return false;
  if (spot.length === 2) {
    const [where, hash] = spot as unknown[];
    if (typeof where !== 'string' || typeof hash !== 'string') return false;
    if (where === '*') return hashDoc(doc) === hash;
    if (!doc) return false;
    if (where.startsWith('#')) return hashWithin((doc.share.get(where.slice(1)) as Y.AbstractType<unknown> | undefined) ?? null) === hash;
    const block = charAt(doc.store, where);
    return block?.item.content instanceof Y.ContentType && hashWithin(block.item.content.type) === hash;
  }
  if (spot.length !== 3 || !doc) return false;
  const [l, r, hash] = spot as unknown[];
  if ((l !== null && typeof l !== 'string') || (r !== null && typeof r !== 'string') || typeof hash !== 'string') return false;
  const left = charAt(doc.store, l);
  const right = charAt(doc.store, r);
  const anchor = left ?? right;
  if (left === undefined || right === undefined || !anchor) return false;
  if (left && right && left.item.parent !== right.item.parent) return false;
  return hashBetween(left, right, anchor.item.parent as Y.AbstractType<unknown>) === hash;
}
