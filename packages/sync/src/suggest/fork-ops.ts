// A `push --suggest` fork as record ops (docs/design/suggestions.md §5, finding 42). Accept's G5 reads each op as one
// authoring step that removes one unbroken run per parent, as a live suggester's keystrokes do; a push's merge removes
// several runs of one paragraph at once, so its removals are split into one op per run. The record also names the old
// characters on either side of each place it changes (its spots), so text someone types there later makes it outdated
// instead of landing mixed with its words.
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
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

/**
 * The body ops for a fork written under `client` into `doc` (its mirror, after the write) as `update`, and its spots.
 * A run of removed items is broken only by an item that is still live and is not the fork's own: one the fork did not
 * remove, which stays live when the record is checked against the note.
 */
export function forkBodyOps(doc: Y.Doc, client: number, update: Uint8Array): { updates: Uint8Array[]; spots: Spot[] } {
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
    // Inside a block the fork made or removed, only the block itself is a change.
    const holder = parent._item;
    const own = holder !== null && (holder.id.client === client || holder.deleted);
    const found: Spot[] = [];
    let run = -1;
    let open = false;
    let left: string | null = null;
    let spot: string | null | undefined;
    for (let item = parent._start; item; item = item.right) {
      const parts = removed.get(item);
      if (parts) {
        if (!open) {
          run += 1;
          open = true;
        }
        (runs[run] ??= []).push(...parts);
      }
      if (item.id.client !== client && !item.deleted) {
        open = false;
        if (spot !== undefined) found.push([spot, idOf(item.id.client, item.id.clock)]);
        spot = undefined;
        left = idOf(item.id.client, item.id.clock + item.length - 1);
      } else if (spot === undefined && (parts || (item.id.client === client && !item.deleted))) {
        spot = left;
      }
    }
    if (spot !== undefined) found.push([spot, null]);
    if (!own) spots.push(...found);
  }
  if (runs.length <= 1) return { updates: [update], spots };
  const structs = structsOnly(update);
  if (!structs) return { updates: [update], spots };
  const head = [...first, ...runs[0]!];
  return { updates: [head.length ? Y.mergeUpdates([structs, deleteUpdate(head)]) : structs, ...runs.slice(1).map(deleteUpdate)], spots };
}
