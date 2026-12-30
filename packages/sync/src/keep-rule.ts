// The keep rule (T9.57; patches/yjs@13.6.31.patch, KEEP_AT_MERGE): a delete removes what its author's copy held and
// nothing else, so a block someone removed while another person's unseen words were in it stays, or comes back,
// holding those words. This module is the typed way into what the patched Yjs adds, for the DocDO and the client.
import * as Y from 'yjs';

/** Item.info bit 5 in the patched Yjs: named in a delete set, alive because it holds text its deleter never saw. */
export const NAMED_BIT = 16;
/** Item.info bit the patched yjs sets on a block this copy's own change ended (redone in place while held). */
export const DIED_HERE_BIT = 32;

/** A block of the note: a text type embedded in a sequence. */
export const isHome = (struct: unknown): struct is Y.Item =>
  struct instanceof Y.Item && struct.parentSub === null && struct.content instanceof Y.ContentType && struct.content.type instanceof Y.Text;

/** A block a delete named that stays for words its deleter never saw. */
export const isSpared = (struct: unknown): struct is Y.Item => isHome(struct) && !struct.deleted && (struct.info & NAMED_BIT) !== 0;

/** A dead block whose insides the doc still holds: collectable once no copy can still type into it. */
export const isSkeleton = (struct: unknown): struct is Y.Item => isHome(struct) && struct.deleted;

interface KeepTransaction {
  _kept?: Set<Y.Item> | null;
  _revived?: Set<Y.Item> | null;
  _oldFormUpdate?: Uint8Array | null;
}

interface KeepYjs {
  encodeOldFormStateAsUpdate(doc: Y.Doc): Uint8Array;
  collectHomes(doc: Y.Doc, homes: Y.Item[]): number;
}

const patched = Y as unknown as Partial<KeepYjs>;
if (typeof patched.encodeOldFormStateAsUpdate !== 'function' || typeof patched.collectHomes !== 'function') {
  // A build that loaded published Yjs would delete kept words on sight: never run it.
  throw new Error('yjs is not patched with the keep rule (patches/yjs@13.6.31.patch)');
}
const keep = patched as KeepYjs;

/** The blocks `transaction` kept for words their deleter never saw (spared, or revived by late words), still live. */
export function keptIn(transaction: Y.Transaction): Y.Item[] {
  const kept = (transaction as unknown as KeepTransaction)._kept;
  return kept ? [...kept].filter((item) => !item.deleted) : [];
}

/** Whether `transaction` brought back a block that was dead before it. */
export function revivedIn(transaction: Y.Transaction): boolean {
  const revived = (transaction as unknown as KeepTransaction)._revived;
  return !!revived && [...revived].some((item) => !item.deleted);
}

/** The doc asks each transaction for its update in the old form too (oldFormUpdateOf). */
export function askOldForm(doc: Y.Doc): void {
  (doc as unknown as { _oldForm?: boolean })._oldForm = true;
}

/** `transaction`'s update as published Yjs would write it; null when it only named a spared block. */
export function oldFormUpdateOf(transaction: Y.Transaction): Uint8Array | null {
  return (transaction as unknown as KeepTransaction)._oldFormUpdate ?? null;
}

/** The doc's state as published Yjs would write it: a spared block is an ordinary live block there. */
export const encodeOldFormState = (doc: Y.Doc): Uint8Array => keep.encodeOldFormStateAsUpdate(doc);

/** Collects dead blocks in place, as published Yjs would have when they died. Sends and emits nothing. */
export const collectHomes = (doc: Y.Doc, homes: Y.Item[]): number => (homes.length ? keep.collectHomes(doc, homes) : 0);

/** Every dead block whose insides `doc` still holds. */
export function skeletonsOf(doc: Y.Doc): Y.Item[] {
  const out: Y.Item[] = [];
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) if (isSkeleton(struct)) out.push(struct);
  }
  return out;
}

/** Every dead block that died in `transaction` (named in its own deletions). */
export function diedIn(transaction: Y.Transaction): Y.Item[] {
  const out: Y.Item[] = [];
  // Read, never split: this runs after the transaction's cleanup. A block is one struct of length 1.
  for (const [client, ranges] of transaction.deleteSet.clients) {
    const structs = transaction.doc.store.clients.get(client);
    if (!structs?.length) continue;
    for (const { clock, len } of ranges) {
      if (clock >= Y.getState(transaction.doc.store, client)) continue;
      for (let i = Y.findIndexSS(structs as never, clock); i < structs.length && structs[i].id.clock < clock + len; i += 1) {
        const struct = structs[i];
        if (isSkeleton(struct)) out.push(struct);
      }
    }
  }
  return out;
}

/**
 * Whether an update's struct would be put where nothing can show it, because the block it goes into was collected:
 * its origin or right origin is a GC struct, or its parent is a block whose insides are gone. Published Yjs would
 * store such text as empty placeholders, silently; the DocDO refuses the frame instead (T9.57, late frames).
 */
export function lostOnArrival(doc: Y.Doc, structs: readonly (Y.Item | Y.GC | Y.Skip)[]): boolean {
  const store = doc.store;
  const known = (id: Y.ID | null): Y.Item | Y.GC | null => {
    if (!id || Y.getState(store, id.client) <= id.clock) return null;
    return Y.getItem(store, id) as Y.Item | Y.GC;
  };
  for (const struct of structs) {
    if (!(struct instanceof Y.Item)) continue;
    // Its own insert, an older piece of this frame, or one the doc lacks (admission's to refuse).
    if (Y.getState(store, struct.id.client) > struct.id.clock) continue;
    // A property (a map key) is not words: one set on a collected node is dropped, as published Yjs drops it.
    if (struct.parentSub !== null) continue;
    const origin = known(struct.origin);
    const right = known(struct.rightOrigin);
    if (origin instanceof Y.GC || right instanceof Y.GC) {
      // KEEPDBG
      const parentItem = struct.parent instanceof Y.AbstractType ? struct.parent._item : null;
      console.log('KEEPDBG lostOnArrival', JSON.stringify({ content: struct.content.constructor.name, str: struct.content instanceof Y.ContentString ? struct.content.str : null, keys: struct.content instanceof Y.ContentType ? [...(struct.content.type as Y.Map<unknown>)._map.keys()] : null, sub: struct.parentSub, id: struct.id, o: struct.origin, ro: struct.rightOrigin, oKind: origin?.constructor.name, oLen: origin?.length, rKind: right?.constructor.name, parentId: parentItem?.id ?? null, parentDeleted: parentItem?.deleted ?? null, parentRaw: struct.parent instanceof Y.AbstractType ? 'type' : struct.parent }));
      return true;
    }
    const parent = struct.parent;
    if (parent && !(parent instanceof Y.AbstractType) && typeof parent !== 'string' && !struct.origin && !struct.rightOrigin) {
      const holder = known(parent as Y.ID);
      if (holder instanceof Y.GC || (holder instanceof Y.Item && !(holder.content instanceof Y.ContentType))) return true;
    }
  }
  return false;
}

/** The client ids whose live text `home` holds: whose words were kept in it. */
export function writersOf(home: Y.Item): number[] {
  const clients = new Set<number>();
  const walk = (type: Y.AbstractType<unknown>) => {
    for (let child = type._start; child; child = child.right) {
      if (child.deleted) continue;
      if (child.countable && !(child.content instanceof Y.ContentType)) clients.add(child.id.client);
      if (child.content instanceof Y.ContentType) walk(child.content.type as Y.AbstractType<unknown>);
    }
  };
  if (home.content instanceof Y.ContentType) walk(home.content.type as Y.AbstractType<unknown>);
  return [...clients];
}

// The window's side of the deleter's holds (T9.57, doc/keep-room.ts): the patched yjs redoes a block this copy
// removed in place, by putting its insides back, only while these allow it.

/**
 * The server's release of blocks this window removed (T9.57): nobody else can type into them now, and they go once
 * this window answers, so its undo puts them back as copies from here on.
 */
export function releaseHomes(doc: Y.Doc, homes: readonly (readonly [number, number])[]): void {
  for (const [client, clock] of homes) {
    if (Y.getState(doc.store, client) <= clock) continue;
    const item = Y.getItem(doc.store, Y.createID(client, clock));
    if (item instanceof Y.Item && item.id.clock === clock) item.info &= ~DIED_HERE_BIT;
  }
}

/**
 * Whether this window's undo may put a block it removed back in place (the patched Yjs reads it): only while its socket
 * is live, when the server still holds what it removed. Offline, an undo puts copies back, as published Yjs does.
 */
export function redoInPlace(doc: Y.Doc, live: boolean): void {
  (doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = live;
}

/**
 * A new socket: the server may have let go of blocks this window removed while it was away, so an undo puts back
 * copies of all of them; blocks it removes from now on come back in place again.
 */
export function forgetOwnDeaths(doc: Y.Doc): void {
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) {
      if (struct instanceof Y.Item) struct.info &= ~DIED_HERE_BIT;
    }
  }
}

