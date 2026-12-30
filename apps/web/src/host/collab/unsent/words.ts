// The words an unsent edit holds, read without the note around it, so they can be offered back when the edit cannot
// be sent (A§10.6): the note may be gone, or no longer this person's to read. Each kept write records, when it is made,
// the strings it inserted and the block each went into; offering back drops what later writes deleted.
import * as Y from 'yjs';

/** One string a write inserted: the block it went into (`key›), and its first character's id. */
export interface Part {
  key: string;
  client: number;
  clock: number;
  text: string;
}

/** The name of a root type, or null. */
function rootName(doc: Y.Doc, type: Y.AbstractType<unknown>): string | null {
  for (const [name, shared] of doc.share) if (shared === type) return name;
  return null;
}

/** A stable key for the block a struct went into: its parent's item id, or the root's name with the map key. */
function keyOf(doc: Y.Doc, item: Y.Item): string | null {
  const parent = item.parent;
  if (!(parent instanceof Y.AbstractType)) return null;
  const owner = parent._item;
  const base = owner ? `${owner.id.client}:${owner.id.clock}` : rootName(doc, parent);
  if (base === null) return null;
  return item.parentSub === null ? base : `${base}/${item.parentSub}`;
}

const valueText = (value: unknown): string | null => {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    const items = value.map(valueText).filter((text): text is string => text !== null);
    return items.length ? items.join(', ') : null;
  }
  return null;
};

/**
 * The strings `update› inserted, read from `doc› right after it integrated: text in the body, the title and payloads,
 * and the values of the note's properties as "key: value". Formatting, embeds and node attributes carry no words.
 */
export function partsOf(doc: Y.Doc, update: Uint8Array): Part[] {
  const parts: Part[] = [];
  let meta: ReturnType<typeof Y.parseUpdateMeta>;
  try {
    meta = Y.parseUpdateMeta(update);
  } catch {
    return parts;
  }
  for (const [client, end] of meta.to) {
    const start = meta.from.get(client) ?? 0;
    const structs = doc.store.clients.get(client);
    if (!structs || end <= start) continue;
    let index: number;
    try {
      index = Y.findIndexSS(structs, start);
    } catch {
      continue;
    }
    for (; index < structs.length && structs[index].id.clock < end; index += 1) {
      const struct = structs[index];
      if (!(struct instanceof Y.Item)) continue;
      const key = keyOf(doc, struct);
      if (key === null) continue;
      const from = Math.max(start, struct.id.clock);
      const to = Math.min(end, struct.id.clock + struct.length);
      if (struct.content instanceof Y.ContentString) {
        const text = struct.content.str.slice(from - struct.id.clock, to - struct.id.clock);
        if (text) parts.push({ key, client, clock: from, text });
      } else if (struct.content instanceof Y.ContentAny && struct.parentSub !== null && key.startsWith('frontmatter/')) {
        const text = valueText(struct.content.arr[0]);
        if (text !== null) parts.push({ key, client, clock: from, text: `${struct.parentSub}: ${text}` });
      }
    }
  }
  return parts;
}

/** The deletes of every update, merged. */
function deletesOf(updates: readonly Uint8Array[]): ReturnType<typeof Y.createDeleteSet> {
  const sets = [];
  for (const update of updates) {
    try {
      sets.push(Y.decodeUpdate(update).ds);
    } catch {
      // bytes Yjs cannot read delete nothing
    }
  }
  return sets.length ? Y.mergeDeleteSets(sets) : Y.createDeleteSet();
}

/**
 * What is left of `parts› once the deletes of `updates› are taken out, one text per block in the order the blocks were
 * first written, trimmed, empty ones left out. A property's value is its own text; a later value of one key replaces
 * an earlier one.
 */
export function leftText(parts: readonly Part[], updates: readonly Uint8Array[]): string[] {
  const deleted = deletesOf(updates);
  const blocks = new Map<string, Part[]>();
  for (const part of parts) {
    let list = blocks.get(part.key);
    if (!list) blocks.set(part.key, (list = []));
    list.push(part);
  }
  const texts: string[] = [];
  for (const [key, list] of blocks) {
    if (key.startsWith('frontmatter/')) {
      const last = list[list.length - 1];
      if (!Y.isDeleted(deleted, new Y.ID(last.client, last.clock))) texts.push(last.text);
      continue;
    }
    const sorted = [...list].sort((a, b) => a.client - b.client || a.clock - b.clock);
    let text = '';
    for (const part of sorted) {
      for (let i = 0; i < part.text.length; i += 1) if (!Y.isDeleted(deleted, new Y.ID(part.client, part.clock + i))) text += part.text[i];
    }
    texts.push(text);
  }
  return texts.map((text) => text.trim()).filter(Boolean);
}

/**
 * The strings updates insert, read from the updates alone, in order: one text per run of characters each typed after
 * the one before it, across updates (a suggestion's ops go one keystroke at a time). For suggestion ops, whose fork
 * is gone once its window is.
 */
export function typedRuns(updates: Uint8Array | readonly Uint8Array[]): string[] {
  const structs: ReturnType<typeof Y.decodeUpdate>['structs'] = [];
  for (const update of updates instanceof Uint8Array ? [updates] : updates) {
    try {
      structs.push(...Y.decodeUpdate(update).structs);
    } catch {
      // an op that does not decode holds no words
    }
  }
  const runs: string[] = [];
  let last: { client: number; clock: number } | null = null;
  for (const struct of structs) {
    if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString)) continue;
    const origin = struct.origin;
    const follows = last !== null && origin !== null && origin.client === last.client && origin.clock === last.clock;
    if (follows) runs[runs.length - 1] += struct.content.str;
    else runs.push(struct.content.str);
    last = { client: struct.id.client, clock: struct.id.clock + struct.length - 1 };
  }
  return runs.map((run) => run.trim()).filter(Boolean);
}

/**
 * Whether every struct and delete in `update› can integrate into `doc› now, with nothing left pending: the rule the
 * DocDO's admission refuses a frame by (`missing› in packages/sync/src/doc/admission.ts). A kept write that needs a
 * write the server never got (one the device lost) would be refused, so it is offered back instead.
 */
export function integrates(doc: Y.Doc, update: Uint8Array): boolean {
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    return false;
  }
  const held = new Map<number, number>();
  const end = (client: number) => held.get(client) ?? Y.getState(doc.store, client);
  for (const struct of decoded.structs) {
    if (struct instanceof Y.Skip) continue;
    const { client, clock } = struct.id;
    if (clock > end(client)) return false;
    held.set(client, Math.max(end(client), clock + struct.length));
  }
  const lacks = (id: unknown) => id instanceof Y.ID && id.clock >= end(id.client);
  for (const struct of decoded.structs) {
    if (struct instanceof Y.Item && (lacks(struct.origin) || lacks(struct.rightOrigin) || lacks(struct.parent))) return false;
  }
  for (const [client, deletes] of decoded.ds.clients) {
    for (const { clock, len } of deletes) if (len > 0 && clock + len > end(client)) return false;
  }
  return true;
}
