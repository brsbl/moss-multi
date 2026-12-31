// A `push --suggest` fork as record ops (docs/design/suggestions.md §5, finding 42). Accept's G5 reads each op as one
// authoring step that removes one unbroken run per parent, as a live suggester's keystrokes do; a push's merge removes
// several runs of one paragraph at once, so its removals are split into one op per run. The record also names each
// place it changes (its spots, core spots.ts): the whole words a change is inside of, a block it removes, an empty one
// it writes into. Text someone types there later makes it outdated instead of landing mixed with its words.
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import { joinsWord } from '@moss-multi/core/reconcile';
import { charAt, deleteUpdate, hashBetween, hashWithin, type IdSpan, type Spot } from '@moss-multi/core/suggest/apply';

const idOf = (client: number, clock: number): string => `${client}:${clock}`;
/** What a unit that is not text reads as: a block, an embed or a format mark, never part of a word. */
const OBJECT = '\uFFFC';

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

/** A stretch of one parent as the fork leaves it: old text still live, text it removes, or text it writes. */
interface Seg { item: Y.Item; from: number; to: number; kind: 'old' | 'removed' | 'own' }

/** `len` units of `store` from `client:clock` as text, a placeholder for each unit that is not a string. */
function textOf(store: Y.Doc['store'], client: number, clock: number, len: number): string {
  let out = '';
  for (let at = clock; at < clock + len;) {
    const struct = Y.getItem(store, Y.createID(client, at)) as Y.AbstractStruct;
    const off = at - struct.id.clock;
    const n = Math.min(struct.length - off, clock + len - at);
    out += struct instanceof Y.Item && struct.content instanceof Y.ContentString ? struct.content.str.slice(off, off + n) : OBJECT.repeat(n);
    at += n;
  }
  return out;
}

const isLow = (code: number) => code >= 0xdc00 && code <= 0xdfff;
/** The character (code point) before `i`, and at `i`. */
const before = (text: string, i: number): string => (i >= 2 && isLow(text.charCodeAt(i - 1)) && !isLow(text.charCodeAt(i - 2)) ? text.slice(i - 2, i) : text.slice(i - 1, i));
const at = (text: string, i: number): string => String.fromCodePoint(text.codePointAt(i)!);

/**
 * Each change of one parent (a run of removed and written text between old text), widened to the whole word it is
 * inside of: a word character inside the change that meets one outside pulls in that word's old characters. Changes
 * that meet are one place. Linear: each widening stops at the place before it and the change after it.
 */
function placesOf(text: string, changes: readonly [number, number][]): [number, number][] {
  const places: [number, number][] = [];
  for (let c = 0; c < changes.length; c++) {
    let [a, b] = changes[c]!;
    const floor = places.at(-1)?.[1] ?? 0;
    const ceiling = changes[c + 1]?.[0] ?? text.length;
    if (joinsWord(at(text, a))) while (a > floor && joinsWord(before(text, a))) a -= before(text, a).length;
    if (joinsWord(before(text, b))) while (b < ceiling && joinsWord(at(text, b))) b += at(text, b).length;
    const last = places.at(-1);
    if (last && a <= last[1]) last[1] = b;
    else places.push([a, b]);
  }
  return places;
}

/** The spots of one parent of `live`, from its segments as the fork left them. */
function spotsOf(segs: readonly Seg[], live: Y.Doc, holder: string): Spot[] {
  const starts: number[] = [];
  let text = '';
  for (const seg of segs) {
    starts.push(text.length);
    const { item, from, to } = seg;
    if (seg.kind === 'removed') text += textOf(live.store, item.id.client, item.id.clock + from, to - from);
    else text += item.content instanceof Y.ContentString ? item.content.str.slice(from, to) : OBJECT.repeat(to - from);
  }
  starts.push(text.length);
  const changes: [number, number][] = [];
  for (let k = 0; k < segs.length; k++) {
    if (segs[k]!.kind === 'old') continue;
    let e = k;
    while (e < segs.length && segs[e]!.kind !== 'old') e++;
    changes.push([starts[k]!, starts[e]!]);
    k = e - 1;
  }
  /** The id of the old character at text index `i`. */
  const idAt = (i: number): string => {
    let lo = 0;
    let hi = segs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid]! <= i) lo = mid;
      else hi = mid - 1;
    }
    const seg = segs[lo]!;
    return idOf(seg.item.id.client, seg.item.id.clock + seg.from + i - starts[lo]!);
  };
  const spots: Spot[] = [];
  for (const [a, b] of placesOf(text, changes)) {
    const l = a > 0 ? idAt(a - 1) : null;
    const r = b < text.length ? idAt(b) : null;
    if (l === null && r === null) {
      // The whole parent: an empty one written into, or one rewritten end to end.
      const type = holder.startsWith('#') ? live.share.get(holder.slice(1)) : charAt(live.store, holder)?.item.content;
      const parent = type instanceof Y.ContentType ? type.type : type instanceof Y.AbstractType ? type : null;
      if (parent) spots.push([holder, hashWithin(parent as Y.AbstractType<unknown>)]);
      continue;
    }
    const left = charAt(live.store, l);
    const right = charAt(live.store, r);
    const anchor = left ?? right;
    const hash = anchor && left !== undefined && right !== undefined ? hashBetween(left, right, anchor.item.parent as Y.AbstractType<unknown>) : null;
    if (hash !== null) spots.push([l, r, hash]);
  }
  return spots;
}

/**
 * The ops for a fork written under `client` into `doc` (its mirror of `live`, after the write) as `update`, and its
 * spots, read in `live` (null: a doc the fork creates, with nothing to guard). A run of removed items is broken only by
 * an item that is still live and is not the fork's own.
 */
export function forkBodyOps(doc: Y.Doc, live: Y.Doc | null, client: number, update: Uint8Array): { updates: Uint8Array[]; spots: Spot[] } {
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
    const segs: Seg[] = [];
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
        if (!item.deleted) segs.push({ item, from: 0, to: item.length, kind: 'own' });
        continue;
      }
      if (!item.deleted) {
        open = false;
        segs.push({ item, from: 0, to: item.length, kind: 'old' });
      } else if (parts) {
        // Yjs merges adjacent tombstones: only the parts this fork removed were live.
        for (const part of parts) segs.push({ item, from: part.clock - item.id.clock, to: part.clock - item.id.clock + part.len, kind: 'removed' });
      }
    }
    // Inside a block the fork made or removed, only the block itself is a change.
    const holder = parent._item;
    if (!live || (holder !== null && (holder.id.client === client || holder.deleted))) continue;
    spots.push(...spotsOf(segs, live, holder ? idOf(holder.id.client, holder.id.clock) : `#${Y.findRootTypeKey(parent)}`));
  }
  // A block the fork removes whole: text typed into it since would go with it. The mirror has collected its contents,
  // so it is read in `live`, and only the outermost one is named.
  for (const item of live ? removed.keys() : []) {
    const block = Y.getItem(live!.store, item.id);
    const holder = (block.parent as Y.AbstractType<unknown>)._item;
    if (block.content instanceof Y.ContentType && !(holder && removedIn(doc, holder))) {
      spots.push([idOf(item.id.client, item.id.clock), hashWithin(block.content.type)]);
    }
  }
  if (runs.length <= 1) return { updates: [update], spots };
  const structs = structsOnly(update);
  if (!structs) return { updates: [update], spots };
  const head = [...first, ...runs[0]!];
  return { updates: [head.length ? Y.mergeUpdates([structs, deleteUpdate(head)]) : structs, ...runs.slice(1).map(deleteUpdate)], spots };
}
