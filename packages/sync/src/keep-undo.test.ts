// Undo under the keep rule (T9.57, A§10.12 Undo): the deleter's undo puts a spared block back whole, in place, with the
// other person's words where they were typed; a block that is already dead comes back as a copy with its current
// attributes, never revived.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { addBlock, at, blockById, childBlocks, itemOf, newDoc, ownText, read, rootOf, syncPair } from './keep-test-support.ts';
// keep-api:start
import { recordUpdates, REMOTE } from './keep-test-support.ts';
import { collectHomes, lostOnArrival, skeletonsOf } from './keep-rule.ts';
// keep-api:end

const undoOf = (doc: Y.Doc) => new Y.UndoManager(rootOf(Y, doc), { captureTimeout: 0 });

/** Two copies of a note: the deleter (client 1) and the typist (client 2). */
function note(base?: (root: Y.XmlText) => void) {
  const deleter = newDoc(Y, 1);
  const typist = newDoc(Y, 2);
  const root = rootOf(Y, deleter);
  if (base) base(root);
  else {
    addBlock(Y, root, 0, 'paragraph', 'Hello world');
    addBlock(Y, root, 1, 'paragraph', 'Next line');
  }
  syncPair(Y, deleter, typist);
  return { deleter, typist, line: itemOf(at(root, [0])).id };
}

const texts = (block: Y.XmlText) => childBlocks(block).map(ownText);

describe('the deleter undoes the removal of a block someone typed in', () => {
  it('puts a line back whole, in place, with the words where they were typed', () => {
    const { deleter, typist, line } = note();
    const undo = undoOf(deleter);
    rootOf(Y, deleter).delete(0, 1);
    at(rootOf(Y, typist), [0]).insert(1 + 'Hello'.length, ' big');
    syncPair(Y, deleter, typist);
    undo.undo();
    syncPair(Y, deleter, typist);
    for (const doc of [deleter, typist]) {
      const blocks = childBlocks(rootOf(Y, doc));
      expect(blocks.map(ownText), 'one line, not a second block').toEqual(['Hello big world', 'Next line']);
      expect(itemOf(blocks[0]).id, 'the same block').toEqual(line);
      expect(blocks[0].getAttributes()).toEqual({ __type: 'paragraph' });
    }
    expect(read(rootOf(Y, deleter))).toBe(read(rootOf(Y, typist)));
  });

  it('puts a list item back in its list, in place', () => {
    const { deleter, typist } = note((root) => {
      const list = addBlock(Y, root, 0, 'list');
      addBlock(Y, list, 0, 'listitem', 'one');
      addBlock(Y, list, 1, 'listitem', 'two');
      addBlock(Y, list, 2, 'listitem', 'three');
    });
    const item = itemOf(at(rootOf(Y, deleter), [0, 1])).id;
    const undo = undoOf(deleter);
    at(rootOf(Y, deleter), [0]).delete(1, 1);
    const typed = at(rootOf(Y, typist), [0, 1]);
    typed.insert(typed.length, ' more');
    syncPair(Y, deleter, typist);
    undo.undo();
    syncPair(Y, deleter, typist);
    for (const doc of [deleter, typist]) {
      expect(texts(at(rootOf(Y, doc), [0]))).toEqual(['one', 'two more', 'three']);
      expect(itemOf(at(rootOf(Y, doc), [0, 1])).id).toEqual(item);
      expect(childBlocks(rootOf(Y, doc))).toHaveLength(1);
    }
  });

  it('puts a table row back whole, the typed cell in place', () => {
    const { deleter, typist } = note((root) => {
      const grid = addBlock(Y, root, 0, 'table');
      for (let r = 0; r < 2; r += 1) {
        const row = addBlock(Y, grid, r, 'tablerow');
        for (let c = 0; c < 2; c += 1) addBlock(Y, addBlock(Y, row, c, 'tablecell'), 0, 'paragraph', 'r' + r + 'c' + c);
      }
    });
    const row = itemOf(at(rootOf(Y, deleter), [0, 0])).id;
    const undo = undoOf(deleter);
    at(rootOf(Y, deleter), [0]).delete(0, 1);
    const cell = at(rootOf(Y, typist), [0, 0, 1, 0]);
    cell.insert(cell.length, ' typed');
    syncPair(Y, deleter, typist);
    undo.undo();
    syncPair(Y, deleter, typist);
    for (const doc of [deleter, typist]) {
      const grid = at(rootOf(Y, doc), [0]);
      expect(childBlocks(grid).map((r) => childBlocks(r).map((c) => texts(c).join('|')))).toEqual([['r0c0', 'r0c1 typed'], ['r1c0', 'r1c1']]);
      expect(itemOf(at(grid, [0])).id, 'the same row').toEqual(row);
    }
    expect(read(rootOf(Y, deleter))).toBe(read(rootOf(Y, typist)));
  });
});

describe('undo and redo of a block that is already dead', () => {
  it('redoes words into a copy of their dead line, in its place, with its current attributes', () => {
    const { deleter, typist, line } = note();
    const undo = undoOf(typist);
    const typed = at(rootOf(Y, typist), [0]);
    typed.insert(typed.length, ' typed');
    syncPair(Y, deleter, typist);
    undo.undo();
    syncPair(Y, deleter, typist);
    at(rootOf(Y, deleter), [0]).setAttribute('__indent', 2);
    const attributes = at(rootOf(Y, deleter), [0]).getAttributes();
    expect(attributes).toEqual({ __type: 'paragraph', __indent: 2 });
    // The deleter saw everything in the line: it dies on both copies.
    rootOf(Y, deleter).delete(0, 1);
    syncPair(Y, deleter, typist);
    expect(blockById(Y, typist, line).item.deleted).toBe(true);
    // keep-api:start
    const state = Y.encodeStateAsUpdate(deleter);
    const fromTypist = recordUpdates(typist);
    // keep-api:end
    undo.redo();
    syncPair(Y, deleter, typist);
    for (const doc of [deleter, typist]) {
      const blocks = childBlocks(rootOf(Y, doc));
      expect(blocks.map(ownText)).toEqual([' typed', 'Next line']);
      expect(itemOf(blocks[0]).id, 'a copy').not.toEqual(line);
      expect(blocks[0].getAttributes()).toEqual(attributes);
      expect(blockById(Y, doc, line).item.deleted, 'never revived').toBe(true);
    }
    // keep-api:start
    collectedServerTakes(state, fromTypist, typist, line);
    // keep-api:end
  });

  it('undoes the removal of a kept line that died since as a copy with its current attributes', () => {
    const { deleter, typist, line } = note();
    const undo = undoOf(deleter);
    rootOf(Y, deleter).delete(0, 1);
    const typed = at(rootOf(Y, typist), [0]);
    typed.insert(typed.length, ' typed');
    syncPair(Y, deleter, typist);
    const kept = blockById(Y, typist, line).block;
    kept.setAttribute('__indent', 1);
    syncPair(Y, deleter, typist);
    const attributes = blockById(Y, deleter, line).block.getAttributes();
    expect(attributes).toEqual({ __type: 'paragraph', __indent: 1 });
    // The typist removes its own words: the kept line dies.
    kept.delete(0, kept.length);
    syncPair(Y, deleter, typist);
    expect(blockById(Y, deleter, line).item.deleted).toBe(true);
    // keep-api:start
    const state = Y.encodeStateAsUpdate(typist);
    const fromDeleter = recordUpdates(deleter);
    // keep-api:end
    undo.undo();
    syncPair(Y, deleter, typist);
    for (const doc of [deleter, typist]) {
      const blocks = childBlocks(rootOf(Y, doc));
      expect(blocks.map(ownText)).toEqual(['Hello world', 'Next line']);
      expect(itemOf(blocks[0]).id, 'a copy').not.toEqual(line);
      expect(blocks[0].getAttributes()).toEqual(attributes);
      expect(blockById(Y, doc, line).item.deleted, 'never revived').toBe(true);
    }
    // keep-api:start
    collectedServerTakes(state, fromDeleter, deleter, line);
    // keep-api:end
  });
});

// keep-api:start
/**
 * A server that held `state` and collected the dead line takes `updates` (the undo or redo): nothing in them
 * goes into the collected block, and it then reads as `writer` does.
 */
function collectedServerTakes(state: Uint8Array, updates: Uint8Array[], writer: Y.Doc, line: Y.ID) {
  const server = newDoc(Y, 5);
  Y.applyUpdate(server, state, REMOTE);
  expect(collectHomes(server, skeletonsOf(server))).toBeGreaterThan(0);
  expect((Y.getItem(server.store, line) as Y.Item).content, 'the line is collected').toBeInstanceOf(Y.ContentDeleted);
  expect(updates.length).toBeGreaterThan(0);
  for (const update of updates) {
    expect(lostOnArrival(server, Y.decodeUpdate(update).structs)).toBe(false);
    Y.applyUpdate(server, update, REMOTE);
  }
  expect(read(rootOf(Y, server))).toBe(read(rootOf(Y, writer)));
}
// keep-api:end

describe('the deleter undoes her new line and redoes it before the other person\'s words in it arrive', () => {
  it('puts it back in place, so one line holds her words and his, on both copies', () => {
    const { deleter, typist } = note();
    // Her window is live with a co-editor in the note: it lets her undo put a block back in place.
    (deleter as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = true;
    const undo = undoOf(deleter);
    addBlock(Y, rootOf(Y, deleter), 1, 'paragraph', 'Alpha');
    syncPair(Y, deleter, typist);
    const line = itemOf(at(rootOf(Y, deleter), [1])).id;
    // His words, typed into her line and not yet sent.
    const before = Y.encodeStateVector(deleter);
    const typed = at(rootOf(Y, typist), [1]);
    typed.insert(typed.length, ' BEN');
    const his = Y.encodeStateAsUpdate(typist, before);
    undo.undo();
    expect(blockById(Y, deleter, line).item.deleted, 'her undo takes the line').toBe(true);
    undo.redo();
    Y.applyUpdate(deleter, his, 'remote');
    syncPair(Y, deleter, typist);
    for (const doc of [deleter, typist]) {
      const blocks = childBlocks(rootOf(Y, doc));
      expect(blocks.map(ownText)).toEqual(['Hello world', 'Alpha BEN', 'Next line']);
      expect(itemOf(blocks[1]).id, 'the line itself, not a copy').toEqual(line);
      expect(blocks[1].getAttributes()).toEqual({ __type: 'paragraph' });
    }
  });
});
