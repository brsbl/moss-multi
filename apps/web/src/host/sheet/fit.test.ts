// @vitest-environment jsdom
// A Sheet's tables fill the page (docs/design/sheet-page.md): its right edge has nothing to drag, for the pointer or
// the keyboard, and its edges between columns stay. An ordinary table keeps every edge.
// @p:col-1
import { describe, expect, it } from 'vitest';
import { SHEET_TABLE_ATTR } from '@moss-multi/protocol/dom-contract';
import { sheetResizeHandles } from './fit.ts';

const HANDLES = [{ edge: 'between', columnIndex: 0 }, { edge: 'between', columnIndex: 1 }, { edge: 'end', columnIndex: 2 }];

describe('a Sheet\'s column edges @p:col-1', () => {
  it('has no right edge to drag, and keeps the edges between its columns', () => {
    const table = document.createElement('table');
    table.setAttribute(SHEET_TABLE_ATTR, '');
    expect(sheetResizeHandles(table, HANDLES)).toEqual(HANDLES.slice(0, 2));
  });

  it('leaves an ordinary table every edge', () => {
    expect(sheetResizeHandles(document.createElement('table'), HANDLES)).toEqual(HANDLES);
  });
});
