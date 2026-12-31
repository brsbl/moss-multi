// Test support for the keep rule's tests (T9.57): notes shaped as the Lexical binding writes them (a block is a
// Y.XmlText with a __type, its text after a text node's map, nested blocks embedded in it), built and read on either
// Yjs: the patched one, or the published copy in test/fixtures/yjs-published.
import type * as Y from 'yjs';

export type Yjs = typeof Y;

/** Item.info's bit for a block a delete named and the merge spared (patches/yjs@13.6.31.patch). */
export const NAMED_BIT = 16;

/** The origin a delivered update is applied under, so no undo manager tracks it. */
export const REMOTE = 'remote';

export function newDoc(Yx: Yjs, client: number): Y.Doc {
  const doc = new Yx.Doc();
  doc.clientID = client;
  return doc;
}

export const rootOf = (Yx: Yjs, doc: Y.Doc): Y.XmlText => doc.get('root', Yx.XmlText);

/** A block inserted at raw index `index` of `parent`, holding `text` in one text node. */
export function addBlock(Yx: Yjs, parent: Y.XmlText, index: number, type: string, text = ''): Y.XmlText {
  const block = new Yx.XmlText();
  const write = () => {
    parent.insertEmbed(index, block);
    block.setAttribute('__type', type);
    if (text) {
      const node = new Yx.Map<unknown>();
      node.set('__type', 'text');
      block.insertEmbed(0, node);
      block.insert(1, text);
    }
  };
  if (parent.doc) parent.doc.transact(write);
  else write();
  return block;
}

const isText = (value: unknown): value is Y.XmlText =>
  typeof value === 'object' && value !== null && typeof (value as { toDelta?: unknown }).toDelta === 'function' &&
  typeof (value as { getAttributes?: unknown }).getAttributes === 'function';

const deltaOf = (block: Y.XmlText) => block.toDelta() as { insert: unknown }[];

/** The blocks embedded in `block`, in order. */
export const childBlocks = (block: Y.XmlText): Y.XmlText[] => deltaOf(block).map(({ insert }) => insert).filter(isText);

/** The block at `path` (child indexes) below `block`. */
export function at(block: Y.XmlText, path: readonly number[]): Y.XmlText {
  let here = block;
  for (const index of path) {
    const next = childBlocks(here)[index];
    if (!next) throw new Error('no block at ' + path.join('/'));
    here = next;
  }
  return here;
}

/** The raw index of `child` in `parent` (text counts its length, an embed one). */
export function indexIn(parent: Y.XmlText, child: Y.XmlText): number {
  let index = 0;
  for (const { insert } of deltaOf(parent)) {
    if (insert === child) return index;
    index += typeof insert === 'string' ? insert.length : 1;
  }
  return -1;
}

/** The text `block` holds itself, without its nested blocks. */
export const ownText = (block: Y.XmlText): string =>
  deltaOf(block).map(({ insert }) => (typeof insert === 'string' ? insert : '')).join('');

/** All the text under `block`, nested blocks included, in document order. */
export const allText = (block: Y.XmlText): string =>
  deltaOf(block).map(({ insert }) => (typeof insert === 'string' ? insert : isText(insert) ? allText(insert) : '')).join('');

/** The note as a reader sees it: every block's attributes, text and nested blocks, in order. */
export function read(block: Y.XmlText): string {
  const attrs = block.getAttributes() as Record<string, unknown>;
  const head = Object.keys(attrs).sort().map((key) => key + '=' + JSON.stringify(attrs[key])).join(',');
  const body = deltaOf(block).map(({ insert }) => (typeof insert === 'string' ? insert : isText(insert) ? read(insert) : '#')).join('');
  return '<' + head + '>' + body + '</>';
}

/** Every block under `block`, depth first, with the block it is embedded in. */
export function blocksUnder(block: Y.XmlText): { block: Y.XmlText; parent: Y.XmlText }[] {
  const out: { block: Y.XmlText; parent: Y.XmlText }[] = [];
  for (const child of childBlocks(block)) out.push({ block: child, parent: block }, ...blocksUnder(child));
  return out;
}

export const itemOf = (block: Y.XmlText): Y.Item => {
  if (!block._item) throw new Error('not an embedded block');
  return block._item;
};

export const isNamed = (item: Y.Item): boolean => (item.info & NAMED_BIT) !== 0;

/** The block whose item is `id` in `doc`. */
export function blockById(Yx: Yjs, doc: Y.Doc, id: Y.ID): { item: Y.Item; block: Y.XmlText } {
  const item = Yx.getItem(doc.store, id) as Y.Item;
  return { item, block: (item.content as Y.ContentType).type as Y.XmlText };
}

/** Each live item of `doc` carrying the NAMED bit, as client:clock. */
export function namedLive(doc: Y.Doc): string[] {
  const out: string[] = [];
  for (const structs of doc.store.clients.values()) {
    for (const struct of structs) {
      const info = (struct as { info?: number }).info ?? 0;
      if (!struct.deleted && (info & NAMED_BIT) !== 0) out.push(struct.id.client + ':' + struct.id.clock);
    }
  }
  return out.sort();
}

/**
 * What `doc` stores, clock by clock: G a GC struct, D a deleted item whose content is gone, d a deleted item that
 * still holds its content, L a live item. Two docs that store the same thing have the same profile however their
 * structs are split.
 */
export function profile(Yx: Yjs, doc: Y.Doc): Record<number, string> {
  const out: Record<number, string> = {};
  for (const [client, structs] of doc.store.clients) {
    let kinds = '';
    for (const struct of structs) {
      const kind = struct instanceof Yx.GC
        ? 'G'
        : struct instanceof Yx.Item
          ? struct.deleted ? (struct.content instanceof Yx.ContentDeleted ? 'D' : 'd') : 'L'
          : 'S';
      kinds += kind.repeat(struct.length);
    }
    out[client] = kinds;
  }
  return out;
}

/** Brings `a` and `b` (same Yjs) to the same state; both diffs are taken before either applies. */
export function syncPair(Yx: Yjs, a: Y.Doc, b: Y.Doc): void {
  const toB = Yx.encodeStateAsUpdate(a, Yx.encodeStateVector(b));
  const toA = Yx.encodeStateAsUpdate(b, Yx.encodeStateVector(a));
  Yx.applyUpdate(b, toB, REMOTE);
  Yx.applyUpdate(a, toA, REMOTE);
}

/** The updates `doc` makes from now on, its own transactions only. */
export function recordUpdates(doc: Y.Doc): Uint8Array[] {
  const out: Uint8Array[] = [];
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) out.push(update);
  });
  return out;
}

/** Every ordering of `list`. */
export function permutations<T>(list: readonly T[]): T[][] {
  if (list.length <= 1) return [list.slice()];
  return list.flatMap((head, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [head, ...rest]));
}
