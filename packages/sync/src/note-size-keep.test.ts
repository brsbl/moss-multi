// The window's struct floor (note-size.ts structFloor) with the keep rule (T9.57): blocks a remote delete leaves this
// copy holding are counted as published Yjs, and so the server, counts them: never more.
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import * as published from '../test/fixtures/yjs-published/yjs.mjs';
import { structCount, structFloor } from './note-size.ts';

const PY = published as unknown as typeof Y;

function seeded(Yx: typeof Y, lines: number, nested: boolean): Y.Doc {
  const doc = new Yx.Doc();
  doc.clientID = 1;
  const root = doc.get('root', Yx.XmlText);
  for (let i = 0; i < lines; i += 1) {
    const block = new Yx.XmlText();
    root.insertEmbed(root.length, block);
    block.insert(0, 'Line ' + i + ' ');
    block.insert(block.length, 'bold', { bold: true });
    block.insert(block.length, ' words.');
    if (nested) {
      const inner = new Yx.XmlText();
      block.insertEmbed(block.length, inner);
      inner.insert(0, 'Inner ' + i);
    }
  }
  return doc;
}

describe('the struct floor after a remote delete', () => {
  it.each([false, true])('is no more than published Yjs counts for the same note (nested %s)', (nested) => {
    const author = seeded(Y, 200, nested);
    const seed = Y.encodeStateAsUpdate(author);
    author.get('root', Y.XmlText).delete(0, 150);
    const removal = Y.encodeStateAsUpdate(author, Y.encodeStateVector(new Y.Doc()));
    const mine = new Y.Doc();
    Y.applyUpdate(mine, seed, 'remote');
    Y.applyUpdate(mine, removal, 'remote');
    const theirs = new PY.Doc();
    PY.applyUpdate(theirs, seed);
    PY.applyUpdate(theirs, removal);
    const counted = structCount(theirs as unknown as Y.Doc);
    expect(structCount(mine), 'this copy holds more than published Yjs').toBeGreaterThan(counted);
    expect(structFloor(mine)).toBeLessThanOrEqual(counted);
  });
});
