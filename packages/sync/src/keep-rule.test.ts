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

