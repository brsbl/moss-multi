// A Sheet's shared widths (docs/design/sheet-page.md): what a resize writes to the map, and what a reload reads back.
// @p:col-1
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { sharedWidths, sheetWidthsMap, writeWidths } from './sheet-widths.ts';

const IDS = ['1:0', '1:1', '1:2'];
/** Widths as shares of a 900 px table: the proportions every window lays them out in. */
const shape = (widths: readonly number[] | null) => widths && widths.map((width) => Math.round((width / widths.reduce((sum, w) => sum + w, 0)) * 900));
/** The widths a later reader of `doc` sees. */
const reloaded = (doc: Y.Doc) => {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return sharedWidths(sheetWidthsMap(copy), IDS);
};

describe('a resize of a new Sheet\'s columns @p:col-1', () => {
  it('a change to the last column alone keeps the others as they showed, through a reload', () => {
    const doc = new Y.Doc();
    const map = sheetWidthsMap(doc);
    writeWidths(map, IDS, [300, 300, 300], [300, 300, 400], 1);
    expect(shape(reloaded(doc))).toEqual([270, 270, 360]);
  });

  it('an inner edge keeps its proportions through a reload, and so does the next one', () => {
    const doc = new Y.Doc();
    const map = sheetWidthsMap(doc);
    writeWidths(map, IDS, [300, 300, 300], [400, 200, 300], 1);
    expect(shape(reloaded(doc))).toEqual([400, 200, 300]);
    expect(map.has(IDS[2]!), 'a column the drag left alone stays unwritten').toBe(false);
    writeWidths(map, IDS, [400, 200, 300], [400, 300, 200], 1);
    expect(shape(reloaded(doc))).toEqual([400, 300, 200]);
  });
});
