// The keep rule at the Y.Doc level (T9.57, A§10.12): a delete removes what its author's copy held and nothing else, so
// a block someone removed while another copy typed into it stays, holding the words its deleter never saw. Every
// case runs on the patched Yjs the product installs, and the loss it prevents is shown on the published Yjs.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as published from '../test/fixtures/yjs-published/yjs.mjs';
import {
  addBlock, allText, at, blockById, childBlocks, isNamed, itemOf, namedLive, newDoc, ownText, permutations, read,
  recordUpdates, REMOTE, rootOf, syncPair, type Yjs,
} from './keep-test-support.ts';
// keep-api:start
import { profile } from './keep-test-support.ts';
import { collectHomes, diedIn, encodeOldFormState, isSkeleton, isSpared, keptIn, lostOnArrival, revivedIn, skeletonsOf } from './keep-rule.ts';
// keep-api:end

/** Published Yjs, typed as the installed one: the same API. */
const PY = published as unknown as typeof Y;

interface LossCase {
  name: string;
  /** The note both copies start from. */
  base(Yx: Yjs, root: Y.XmlText): void;
  /** The deleter's change, made without having seen the typing. */
  remove(Yx: Yjs, root: Y.XmlText): void;
  /** The block the typist types into. */
  target(root: Y.XmlText): Y.XmlText;
  /** Where in it (raw index); its end when absent. */
  index?(block: Y.XmlText): number;
  words: string;
  /** Text of the target the deleter saw and removed: gone after the merge. */
  seen: string;
}

const table = (Yx: Yjs, root: Y.XmlText) => {
  const grid = addBlock(Yx, root, 0, 'table');
  for (let r = 0; r < 2; r += 1) {
    const row = addBlock(Yx, grid, r, 'tablerow');
    for (let c = 0; c < 2; c += 1) addBlock(Yx, addBlock(Yx, row, c, 'tablecell'), 0, 'paragraph', 'r' + r + 'c' + c);
  }
};
const list = (Yx: Yjs, root: Y.XmlText) => {
  const outer = addBlock(Yx, root, 0, 'list');
  const first = addBlock(Yx, outer, 0, 'listitem', 'one');
  addBlock(Yx, addBlock(Yx, first, first.length, 'list'), 0, 'listitem', 'deep');
  addBlock(Yx, outer, 1, 'listitem', 'two');
};

const CASES: LossCase[] = [
  {
    name: 'a line',
    base: (Yx, root) => { addBlock(Yx, root, 0, 'paragraph', 'Hello world'); addBlock(Yx, root, 1, 'paragraph', 'Next line'); },
    remove: (_, root) => root.delete(0, 1),
    target: (root) => at(root, [0]),
    index: () => 1 + 'Hello'.length,
    words: ' big',
    seen: 'Hello',
  },
  {
    name: 'a list item',
    base: list,
    remove: (_, root) => at(root, [0]).delete(1, 1),
    target: (root) => at(root, [0, 1]),
    words: ' more',
    seen: 'two',
  },
  {
    name: 'a whole list, an item typed in',
    base: list,
    remove: (_, root) => root.delete(0, 1),
    target: (root) => at(root, [0, 1]),
    words: ' more',
    seen: 'two',
  },
  {
    name: 'a nested list item, its list removed',
    base: list,
    remove: (_, root) => root.delete(0, 1),
    target: (root) => at(root, [0, 0, 0, 0]),
    words: ' down',
    seen: 'deep',
  },
  {
    name: 'a nested list, its item removed',
    base: list,
    remove: (_, root) => at(root, [0]).delete(0, 1),
    target: (root) => at(root, [0, 0, 0, 0]),
    index: () => 1,
    words: 'very ',
    seen: 'deep',
  },
  {
    name: 'a table row',
    base: table,
    remove: (_, root) => at(root, [0]).delete(0, 1),
    target: (root) => at(root, [0, 0, 1, 0]),
    words: ' typed',
    seen: 'r0c1',
  },
  {
    name: 'a table cell',
    base: table,
    remove: (_, root) => at(root, [0, 0]).delete(1, 1),
    target: (root) => at(root, [0, 0, 1, 0]),
    words: ' typed',
    seen: 'r0c1',
  },
  {
    name: 'a whole table',
    base: table,
    remove: (_, root) => root.delete(0, 1),
    target: (root) => at(root, [0, 1, 0, 0]),
    index: () => 1,
    words: 'typed ',
    seen: 'r1c0',
  },
  {
    // The binding converts a block by deleting it and inserting the new one with the text it saw.
    name: 'a heading conversion (delete + insert)',
    base: (Yx, root) => { addBlock(Yx, root, 0, 'paragraph', 'Hello world'); },
    remove: (Yx, root) => root.doc!.transact(() => { root.delete(0, 1); addBlock(Yx, root, 0, 'heading', 'Hello world'); }),
    target: (root) => at(root, [0]),
    index: () => 1 + 'Hello'.length,
    words: ' big',
    seen: 'Hello world',
  },
];

/** The deleter (client 1) removes while the typist (client 2) types, neither seeing the other; then they sync. */
function concurrently(Yx: Yjs, c: LossCase, typing = true) {
  const deleter = newDoc(Yx, 1);
  const typist = newDoc(Yx, 2);
  c.base(Yx, rootOf(Yx, deleter));
  Yx.applyUpdate(typist, Yx.encodeStateAsUpdate(deleter), REMOTE);
  const block = c.target(rootOf(Yx, typist));
  const id = itemOf(block).id;
  c.remove(Yx, rootOf(Yx, deleter));
  if (typing) block.insert(c.index ? c.index(block) : block.length, c.words);
  syncPair(Yx, deleter, typist);
  return { deleter, typist, id };
}

describe('the loss table: a block deleted while another copy types into it', () => {
  it.each(CASES)('keeps the words typed into $name, in that block, on both copies', (c) => {
    const { deleter, typist, id } = concurrently(Y, c);
    for (const doc of [deleter, typist]) {
      const { item, block } = blockById(Y, doc, id);
      expect(item.deleted, 'the typed block is live').toBe(false);
      expect(isNamed(item), 'and named by the delete').toBe(true);
      expect(ownText(block), 'holding only the words its deleter never saw').toBe(c.words);
      expect(block.getAttributes(), 'with its attributes').toHaveProperty('__type');
      for (let above = item.parent as Y.AbstractType<unknown>; above._item; above = above._item.parent as Y.AbstractType<unknown>) {
        expect(above._item.deleted, 'every block above it is live').toBe(false);
      }
      expect(allText(rootOf(Y, doc))).toContain(c.words);
    }
    expect(read(rootOf(Y, deleter))).toBe(read(rootOf(Y, typist)));
  });

  it.each(CASES)('removes what the deleter saw: $name', (c) => {
    const { deleter, id } = concurrently(Y, c);
    expect(ownText(blockById(Y, deleter, id).block)).not.toContain(c.seen);
  });

  it.each(CASES)('deletes $name as before when nobody typed in it', (c) => {
    const { deleter, typist, id } = concurrently(Y, c, false);
    for (const doc of [deleter, typist]) expect(blockById(Y, doc, id).item.deleted).toBe(true);
    expect(namedLive(deleter)).toEqual([]);
    expect(read(rootOf(Y, deleter))).toBe(read(rootOf(Y, typist)));
  });

  it('keeps the converted heading beside the kept line', () => {
    const c = CASES.find((one) => one.name.startsWith('a heading'))!;
    const { deleter } = concurrently(Y, c);
    const blocks = childBlocks(rootOf(Y, deleter)).map((block) => [block.getAttribute('__type'), ownText(block)]);
    expect(blocks).toContainEqual(['heading', 'Hello world']);
    expect(blocks).toContainEqual(['paragraph', ' big']);
  });

  it.each(CASES)('is a real loss on published Yjs: $name', (c) => {
    const { deleter, typist } = concurrently(PY, c);
    expect(allText(rootOf(PY, typist))).not.toContain(c.words);
    expect(allText(rootOf(PY, deleter))).not.toContain(c.words);
  });
});

describe('the merge converges in any delivery order', () => {
  it.each(CASES)('$name: the base, the delete and two copies typing, in all 24 orders', (c) => {
    const a = newDoc(Y, 1);
    const b = newDoc(Y, 2);
    const d = newDoc(Y, 3);
    c.base(Y, rootOf(Y, a));
    const base = Y.encodeStateAsUpdate(a);
    Y.applyUpdate(b, base, REMOTE);
    Y.applyUpdate(d, base, REMOTE);
    const [fromA, fromB, fromD] = [a, b, d].map(recordUpdates);
    c.remove(Y, rootOf(Y, a));
    const typedB = c.target(rootOf(Y, b));
    typedB.insert(c.index ? c.index(typedB) : typedB.length, c.words);
    const typedD = c.target(rootOf(Y, d));
    typedD.insert(Math.min(1, typedD.length), 'other ');
    const updates = [base, ...fromA, ...fromB, ...fromD];
    expect(updates).toHaveLength(4);
    syncPair(Y, a, b);
    syncPair(Y, b, d);
    syncPair(Y, a, d);
    const expected = read(rootOf(Y, a));
    expect(read(rootOf(Y, b))).toBe(expected);
    expect(read(rootOf(Y, d))).toBe(expected);
    expect(allText(rootOf(Y, a))).toContain(c.words);
    expect(allText(rootOf(Y, a))).toContain('other ');
    for (const order of permutations(updates)) {
      const fresh = newDoc(Y, 9);
      for (const update of order) Y.applyUpdate(fresh, update, REMOTE);
      expect(read(rootOf(Y, fresh))).toBe(expected);
      expect(namedLive(fresh)).toEqual(namedLive(a));
      expect(Y.encodeStateVector(fresh)).toEqual(Y.encodeStateVector(a));
    }
  });
});

// keep-api:start
const liveText = (doc: Y.Doc) => allText(rootOf(Y, doc));

describe('encodeOldFormState', () => {
  it.each(CASES)('gives a state a fresh doc reads with the kept text as ordinary text: $name', (c) => {
    const { deleter } = concurrently(Y, c);
    const old = encodeOldFormState(deleter);
    const fresh = newDoc(Y, 9);
    Y.applyUpdate(fresh, old);
    expect(read(rootOf(Y, fresh))).toBe(read(rootOf(Y, deleter)));
    expect(namedLive(fresh), 'nothing in it is a spared block').toEqual([]);
    const earlier = newDoc(PY, 9);
    PY.applyUpdate(earlier, old);
    expect(read(rootOf(PY, earlier)), 'published Yjs reads it as the note').toBe(read(rootOf(Y, deleter)));
    const newForm = newDoc(PY, 9);
    PY.applyUpdate(newForm, Y.encodeStateAsUpdate(deleter));
    expect(allText(rootOf(PY, newForm)), 'the new form would lose the words there').not.toContain(c.words);
  });

  it('is the ordinary state when nothing was kept', () => {
    const { deleter } = concurrently(Y, CASES[0], false);
    expect(encodeOldFormState(deleter)).toEqual(Y.encodeStateAsUpdate(deleter));
  });
});

/** A note on the deleter, a patched server copy and a published copy; the deleter removes the first line. */
function deadLine() {
  const deleter = newDoc(Y, 1);
  const root = rootOf(Y, deleter);
  addBlock(Y, root, 0, 'paragraph', 'Hello world');
  addBlock(Y, root, 1, 'paragraph', 'Next line');
  const server = newDoc(Y, 5);
  const published = newDoc(PY, 6);
  const updates = recordUpdates(deleter);
  updates.push(Y.encodeStateAsUpdate(deleter));
  const line = itemOf(at(root, [0]));
  return { deleter, server, published, updates, line };
}

describe('collectHomes', () => {
  it('collects a dead block exactly as published Yjs did when it died', () => {
    const { deleter, server, published, updates, line } = deadLine();
    rootOf(Y, deleter).delete(0, 1);
    for (const update of [updates[1], updates[0]]) {
      Y.applyUpdate(server, update, REMOTE);
      PY.applyUpdate(published, update, REMOTE);
    }
    const home = Y.getItem(server.store, line.id) as Y.Item;
    expect(isSkeleton(home)).toBe(true);
    expect(skeletonsOf(server).map((one) => one.id)).toEqual([home.id]);
    expect(profile(Y, server), 'kept whole until collected').not.toEqual(profile(PY, published));
    expect(collectHomes(server, skeletonsOf(server))).toBe(1);
    expect(profile(Y, server)).toEqual(profile(PY, published));
    expect(skeletonsOf(server)).toEqual([]);
    expect(read(rootOf(Y, server))).toBe(read(rootOf(PY, published)));
    const reread = newDoc(PY, 7);
    PY.applyUpdate(reread, Y.encodeStateAsUpdate(server));
    expect(profile(PY, reread)).toEqual(profile(PY, published));
  });

  it('collects a kept block that died later exactly as a copy where nothing was concurrent', () => {
    const c = CASES[0];
    const deleter = newDoc(Y, 1);
    const typist = newDoc(Y, 2);
    c.base(Y, rootOf(Y, deleter));
    const updates = [Y.encodeStateAsUpdate(deleter)];
    Y.applyUpdate(typist, updates[0], REMOTE);
    const fromDeleter = recordUpdates(deleter);
    const fromTypist = recordUpdates(typist);
    const block = c.target(rootOf(Y, typist));
    rootOf(Y, deleter).delete(0, 1);
    block.insert(c.index!(block), c.words);
    syncPair(Y, deleter, typist);
    expect(ownText(block)).toBe(c.words);
    // The typist removes its own words, which it saw: the kept line dies.
    block.delete(0, block.length);
    updates.push(...fromDeleter, ...fromTypist);
    const server = newDoc(Y, 5);
    const published = newDoc(PY, 6);
    for (const update of updates) {
      Y.applyUpdate(server, update, REMOTE);
      PY.applyUpdate(published, update, REMOTE);
    }
    expect(skeletonsOf(server)).toHaveLength(1);
    expect(collectHomes(server, skeletonsOf(server))).toBe(1);
    expect(profile(Y, server)).toEqual(profile(PY, published));
    expect(read(rootOf(Y, server))).toBe(read(rootOf(PY, published)));
  });

  it('collects nothing but dead blocks: not a spared block, a live one, a character or an empty list', () => {
    const { deleter, id } = concurrently(Y, CASES[0]);
    const spared = Y.getItem(deleter.store, id) as Y.Item;
    expect(isSpared(spared)).toBe(true);
    const next = at(rootOf(Y, deleter), [1]);
    const live = itemOf(next);
    const character = next._start!.right!;
    expect(character.content).toBeInstanceOf(Y.ContentString);
    const before = profile(Y, deleter);
    expect(collectHomes(deleter, [spared, live, character])).toBe(0);
    expect(collectHomes(deleter, [])).toBe(0);
    expect(profile(Y, deleter)).toEqual(before);
    expect(liveText(deleter)).toContain(CASES[0].words);
  });
});

/** A server that collected a dead line and a dead empty line, and a typist offline since before they died. */
function collectedServer(collect = true) {
  const deleter = newDoc(Y, 1);
  const root = rootOf(Y, deleter);
  addBlock(Y, root, 0, 'paragraph', 'Hello world');
  addBlock(Y, root, 1, 'paragraph');
  addBlock(Y, root, 2, 'paragraph', 'Next line');
  const server = newDoc(Y, 5);
  const typist = newDoc(Y, 2);
  Y.applyUpdate(server, Y.encodeStateAsUpdate(deleter), REMOTE);
  Y.applyUpdate(typist, Y.encodeStateAsUpdate(deleter), REMOTE);
  root.delete(0, 2);
  syncPair(Y, deleter, server);
  if (collect) expect(collectHomes(server, skeletonsOf(server))).toBe(2);
  const sv = Y.encodeStateVector(server);
  /** The typist's writes since the server last heard from it, as the frame the server receives. */
  const frame = () => Y.decodeUpdate(Y.encodeStateAsUpdate(typist, sv)).structs;
  return { server, typist, frame, troot: rootOf(Y, typist) };
}

describe('lostOnArrival', () => {
  it('is true for words typed into a collected line', () => {
    const { server, frame, troot } = collectedServer();
    at(troot, [0]).insert(1 + 'Hello'.length, ' big');
    expect(lostOnArrival(server, frame())).toBe(true);
  });

  it('is true for words typed at the end of a collected line', () => {
    const { server, frame, troot } = collectedServer();
    const line = at(troot, [0]);
    line.insert(line.length, '!');
    expect(lostOnArrival(server, frame())).toBe(true);
  });

  it('is true for the first key into a collected empty line', () => {
    const { server, frame, troot } = collectedServer();
    at(troot, [1]).insert(0, 'x');
    expect(lostOnArrival(server, frame())).toBe(true);
  });

  it('is false for words typed into a live line', () => {
    const { server, frame, troot } = collectedServer();
    const line = at(troot, [2]);
    line.insert(line.length, ' more');
    expect(lostOnArrival(server, frame())).toBe(false);
  });

  it('is false for a new line beside a collected one', () => {
    const { server, frame, troot } = collectedServer();
    addBlock(Y, troot, 1, 'paragraph', 'a new line');
    expect(lostOnArrival(server, frame())).toBe(false);
  });

  it('is false for structs the doc already holds, and for a frame that only deletes', () => {
    const { server, typist, frame, troot } = collectedServer();
    expect(lostOnArrival(server, Y.decodeUpdate(Y.encodeStateAsUpdate(typist)).structs)).toBe(false);
    at(troot, [2]).delete(1, 2);
    expect(frame()).toEqual([]);
    expect(lostOnArrival(server, frame())).toBe(false);
  });

  it('is false for words into a dead line not yet collected, which they bring back', () => {
    const { server, typist, frame, troot } = collectedServer(false);
    at(troot, [0]).insert(1 + 'Hello'.length, ' big');
    at(troot, [1]).insert(0, 'x');
    expect(lostOnArrival(server, frame())).toBe(false);
    const transactions: Y.Transaction[] = [];
    server.on('afterTransaction', (txn: Y.Transaction) => transactions.push(txn));
    Y.applyUpdate(server, Y.encodeStateAsUpdate(typist, Y.encodeStateVector(server)), REMOTE);
    expect(transactions).toHaveLength(1);
    expect(keptIn(transactions[0]).map((home) => ownText((home.content as Y.ContentType).type as Y.XmlText)).sort()).toEqual([' big', 'x']);
    expect(revivedIn(transactions[0])).toBe(true);
    expect(liveText(server)).toContain(' big');
  });
});

describe('diedIn', () => {
  it('names each block a transaction killed, and not a block it spared', () => {
    const typist = newDoc(Y, 2);
    const deleter = newDoc(Y, 1);
    const root = rootOf(Y, deleter);
    addBlock(Y, root, 0, 'paragraph', 'Hello world');
    addBlock(Y, root, 1, 'paragraph', 'Gone line');
    addBlock(Y, root, 2, 'paragraph', 'Next line');
    Y.applyUpdate(typist, Y.encodeStateAsUpdate(deleter), REMOTE);
    const [spared, gone] = [0, 1].map((i) => itemOf(at(root, [i])).id);
    const fromDeleter = recordUpdates(deleter);
    root.delete(0, 2);
    const line = at(rootOf(Y, typist), [0]);
    line.insert(line.length, '!');
    const transactions: Y.Transaction[] = [];
    typist.on('afterTransaction', (txn: Y.Transaction) => transactions.push(txn));
    Y.applyUpdate(typist, fromDeleter[0], REMOTE);
    expect(transactions).toHaveLength(1);
    expect(diedIn(transactions[0]).map((home) => home.id)).toEqual([gone]);
    expect(blockById(Y, typist, spared).item.deleted).toBe(false);
  });

  it('never splits a struct, even where a deleted range starts inside one', () => {
    const doc = newDoc(Y, 1);
    const root = rootOf(Y, doc);
    const line = addBlock(Y, root, 0, 'paragraph', 'abcdef');
    addBlock(Y, root, 1, 'paragraph', 'Gone line');
    const gone = itemOf(at(root, [1]));
    line.delete(2, 1); // 'b'
    const transactions: Y.Transaction[] = [];
    doc.on('afterTransaction', (txn: Y.Transaction) => transactions.push(txn));
    // 'c' and 'd' merge with the deleted 'b' once the transaction is cleaned up: the range starts inside that struct.
    doc.transact(() => { line.delete(2, 2); root.delete(1, 1); });
    const structs = doc.store.clients.get(1)!;
    const before = structs.slice();
    expect(transactions).toHaveLength(1);
    const died = diedIn(transactions[0]);
    expect(died.map((home) => home.id)).toEqual([gone.id]);
    expect(structs.length).toBe(before.length);
    expect(structs.every((struct, i) => struct === before[i])).toBe(true);
    expect(ownText(line)).toBe('aef');
  });
});
// keep-api:end
