// A `push --suggest` fork as record ops (docs/design/suggestions.md §5, finding 42). Accept's G5 reads each op as one
// authoring step that removes one unbroken run per parent, as a live suggester's keystrokes do; a push's merge removes
// several runs of one paragraph at once, so its removals are split into one op per run. The record also names the old
// characters on either side of each place it changes (its spots), so text someone types there later makes it outdated
// instead of landing mixed with its words: a spot covers the whole words a change touches, and a block removed whole.
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { UNSPACED } from '@moss-multi/core/reconcile';
import { deleteUpdate, type IdSpan, type Spot } from '@moss-multi/core/suggest/apply';

const idOf = (client: number, clock: number): string => `${client}:${clock}`;

/** `update` with its structs and no delete set; null when it holds a gap, which a fork's own update never does. */
function structsOnly(update: Uint8Array): Uint8Array | null {
  const { structs } = Y.decodeUpdate(update);
  const byClient = new Map<number, (Y.Item | Y.GC)[]>();
  for (const struct of structs) {
    if (struct instanceof Y.Skip) return null;
    const list = byClient.get(struct.id.client);
    const last = list?.at(-1);
    if (last && last.id.clock + last.length !== struct.id.clock) return null;
    if (list) list.push(struct);
    else byClient.set(struct.id.client, [struct]);
  }
  const encoder = new Y.UpdateEncoderV1();
  encoding.writeVarUint(encoder.restEncoder, byClient.size);
  for (const [client, list] of byClient) {
    encoding.writeVarUint(encoder.restEncoder, list.length);
    encoder.writeClient(client);
    encoding.writeVarUint(encoder.restEncoder, list[0]!.id.clock);
    for (const struct of list) struct.write(encoder, 0);
  }
  encoding.writeVarUint(encoder.restEncoder, 0);
  return encoder.toUint8Array();
}

/** Whether the fork's mirror `doc` no longer holds `item` (an item of the live doc) as live. */
function removedIn(doc: Y.Doc, item: Y.Item): boolean {
  const structs = doc.store.clients.get(item.id.client);
  if (!structs || item.id.clock >= Y.getState(doc.store, item.id.client)) return false;
  return structs[Y.findIndexSS(structs as never, item.id.clock)]!.deleted;
}

interface Unit { item: Y.Item; off: number; changed: boolean }

/** A word character as reconcile reads one: a character of a script written without spaces is a word of its own. */
const WORD = new RegExp(`(?![${UNSPACED}])[\\p{L}\\p{N}\\p{M}]`, 'u');
const isWord = (unit: Unit): boolean => unit.item.content instanceof Y.ContentString && WORD.test(unit.item.content.str[unit.off] ?? '');

/** Old characters as `client:clock:len` runs, one space between: what a spot holds between its sides. */
export function heldOf(units: readonly { client: number; clock: number }[]): string {
  const runs: [number, number, number][] = [];
  for (const { client, clock } of units) {
    const last = runs.at(-1);
    if (last && last[0] === client && last[1] + last[2] === clock) last[2] += 1;
    else runs.push([client, clock, 1]);
  }
  return runs.map((run) => run.join(':')).join(' ');
}

/**
 * The spots of one parent: each changed place (a removed run, or where the fork's text goes) widened to the whole words
 * it touches, places that meet merged, and named by the old characters on either side and the old text between.
 */
function spotsOf(units: readonly Unit[], inserts: ReadonlySet<number>): Spot[] {
  const places: [number, number][] = [];
  const add = (from: number, to: number) => {
    while (from > 0 && isWord(units[from - 1]!)) from--;
    while (to < units.length && isWord(units[to]!)) to++;
    const last = places.at(-1);
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else places.push([from, to]);
  };
  for (let i = 0; i <= units.length; i++) {
    if (inserts.has(i)) add(i, i);
    if (i < units.length && units[i]!.changed) {
      let j = i;
      while (j < units.length && units[j]!.changed) j++;
      add(i, j);
      i = j - 1;
    }
  }
  const id = (unit: Unit | undefined) => (unit ? idOf(unit.item.id.client, unit.item.id.clock + unit.off) : null);
  return places.flatMap(([from, to]): Spot[] => {
    const held = heldOf(units.slice(from, to).map((unit) => ({ client: unit.item.id.client, clock: unit.item.id.clock + unit.off })));
    const left = id(units[from - 1]);
    const right = id(units[to]);
    return left === null && right === null && held === '' ? [] : [[left, right, held]];
  });
}

/**
 * The ops for a fork written under `client` into `doc` (its mirror of `live`, after the write) as `update`, and its spots.
 * A run of removed items is broken only by an item that is still live and is not the fork's own: one the fork did not
 * remove, which stays live when the record is checked against the note.
 */
export function forkBodyOps(doc: Y.Doc, live: Y.Doc, client: number, update: Uint8Array): { updates: Uint8Array[]; spots: Spot[] } {
  const { ds } = Y.decodeUpdate(update);
  // The parts of each removed struct the update names, and the parents to walk.
  const removed = new Map<Y.Item, IdSpan[]>();
  const parents = new Set<Y.AbstractType<unknown>>();
  const first: IdSpan[] = [];
  for (const [owner, list] of ds.clients) {
    for (const { clock, len } of list) {
      if (owner === client) {
        first.push({ client: owner, clock, len });
        continue;
      }
      const structs = doc.store.clients.get(owner) ?? [];
      for (let i = structs.length ? Y.findIndexSS(structs as never, clock) : 0; i < structs.length && structs[i]!.id.clock < clock + len; i++) {
        const struct = structs[i]!;
        const from = Math.max(clock, struct.id.clock);
        const to = Math.min(clock + len, struct.id.clock + struct.length);
        const span = { client: owner, clock: from, len: to - from };
        if (!(struct instanceof Y.Item) || struct.parentSub !== null || !(struct.parent instanceof Y.AbstractType)) {
          first.push(span);
          continue;
        }
        const parts = removed.get(struct);
        if (parts) parts.push(span);
        else removed.set(struct, [span]);
        parents.add(struct.parent);
      }
    }
  }
  for (const struct of doc.store.clients.get(client) ?? []) {
    if (struct instanceof Y.Item && !struct.deleted && struct.parentSub === null && struct.parent instanceof Y.AbstractType) parents.add(struct.parent);
  }
  const runs: IdSpan[][] = [];
  const spots: Spot[] = [];
  for (const parent of parents) {
    let run = -1;
    let open = false;
    // The parent's old characters (live, or removed by the fork), and where the fork's own text goes between them.
    const units: Unit[] = [];
    const inserts = new Set<number>();
    for (let item = parent._start; item; item = item.right) {
      const parts = removed.get(item);
      if (parts) {
        if (!open) {
          run += 1;
          open = true;
        }
        (runs[run] ??= []).push(...parts);
      }
      if (item.id.client === client) {
        if (!item.deleted) inserts.add(units.length);
        continue;
      }
      if (!item.deleted) {
        open = false;
        for (let off = 0; off < item.length; off++) units.push({ item, off, changed: false });
      } else if (parts) {
        // Yjs merges adjacent tombstones: only the parts this fork removed were live.
        for (const part of parts) for (let off = part.clock - item.id.clock; off < part.clock - item.id.clock + part.len; off++) units.push({ item, off, changed: true });
      }
    }
    // Inside a block the fork made or removed, only the block itself is a change.
    const holder = parent._item;
    if (holder !== null && (holder.id.client === client || holder.deleted)) continue;
    // Text written into an empty block or doc: it must still be empty.
    if (units.length === 0 && inserts.size > 0) spots.push([holder ? idOf(holder.id.client, holder.id.clock) : `#${Y.findRootTypeKey(parent)}`]);
    else spots.push(...spotsOf(units, inserts));
  }
  // A block the fork removes whole: text typed into it since would go with it. The mirror has collected its contents,
  // so it is read in `live`, and only the outermost one is named.
  for (const item of removed.keys()) {
    const block = Y.getItem(live.store, item.id);
    const holder = (block.parent as Y.AbstractType<unknown>)._item;
    if (block.content instanceof Y.ContentType && !(holder && !holder.deleted && removedIn(doc, holder))) spots.push([idOf(item.id.client, item.id.clock)]);
  }
  if (runs.length <= 1) return { updates: [update], spots };
  const structs = structsOnly(update);
  if (!structs) return { updates: [update], spots };
  const head = [...first, ...runs[0]!];
  return { updates: [head.length ? Y.mergeUpdates([structs, deleteUpdate(head)]) : structs, ...runs.slice(1).map(deleteUpdate)], spots };
}
