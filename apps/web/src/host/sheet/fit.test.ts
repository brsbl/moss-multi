// @vitest-environment jsdom
// A Sheet's tables fill the page (docs/design/sheet-page.md): its right edge has nothing to drag, for the pointer or
// the keyboard, and its edges between columns stay. An ordinary table keeps every edge.
// On a Sheet only its fit lays a table out: an edit inside a cell that changes no width writes no width.
// @p:col-1 @p:note-8
import { LexicalComposer } from '@lexical/react/LexicalComposer';
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { $createTableNodeWithDimensions, $isTableNode, TableCellNode, TableNode, TableRowNode } from '@lexical/table';
import { $createTextNode, $getRoot, $isElementNode, type ElementNode, type LexicalEditor } from 'lexical';
import { act, createElement, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';
import { TableColumnLayoutPlugin } from '@moss-desktop/renderer/editor/plugins/TableColumnLayoutPlugin';
import { SHEET_TABLE_ATTR } from '@moss-multi/protocol/dom-contract';
import { sheetResizeHandles } from './fit.ts';
import { markSheetEditor } from './table.ts';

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

const frames = async (count = 3) => {
  for (let frame = 0; frame < count; frame++) await act(() => new Promise((resolve) => requestAnimationFrame(() => resolve(undefined))));
};

describe('a Sheet\'s table laid out by moss\'s column layout @p:col-1 @p:note-8', () => {
  it('an edit in a cell that changes no width writes no width on the way', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const host = document.createElement('div');
    document.body.appendChild(host);
    let editor: LexicalEditor | null = null;
    const Capture = () => {
      const [composer] = useLexicalComposerContext();
      useEffect(() => { editor = composer; }, [composer]);
      return null;
    };
    const root = createRoot(host);
    try {
      await act(async () => root.render(createElement(LexicalComposer, {
        initialConfig: { namespace: 'sheet-fit', nodes: [TableNode, TableRowNode, TableCellNode], theme: { table: 'moss-table' }, onError: (error: Error) => { throw error; } },
      }, createElement(Capture), createElement(TableColumnLayoutPlugin))));
      const editable = document.createElement('div');
      editable.contentEditable = 'true';
      host.appendChild(editable);
      const sheet = editor!;
      markSheetEditor(sheet, true);
      sheet.setRootElement(editable);
      sheet.update(() => {
        const table = $createTableNodeWithDimensions(2, 3, { rows: true, columns: false });
        $getRoot().clear().append(table);
        table.setColWidths([400, 200, 300]);
      }, { discrete: true });
      await frames();
      const table = editable.querySelector('table')!;
      expect(Array.from(table.querySelectorAll('col'), (col) => col.style.width), 'the fit lays it out').toEqual(['44.444%', '22.222%', '33.333%']);
      const written: string[] = [];
      const observer = new MutationObserver((records) => { for (const record of records) written.push(`${(record.target as Element).tagName}: ${(record.target as HTMLElement).style.cssText}`); });
      observer.observe(table, { attributes: true, attributeFilter: ['style'], subtree: true });
      // A long caption under the second column: moss's inference would widen that column.
      sheet.update(() => {
        const table = $getRoot().getChildren().find($isTableNode)!;
        const cell = (table.getChildAtIndex(1) as ElementNode).getChildAtIndex(1) as ElementNode;
        const paragraph = cell.getFirstChild();
        if ($isElementNode(paragraph)) paragraph.append($createTextNode('A long caption under a picture, '.repeat(8)));
      }, { discrete: true });
      await frames();
      observer.disconnect();
      expect(written, 'no width is written and written back').toEqual([]);
    } finally {
      await act(async () => root.unmount());
      host.remove();
      vi.unstubAllGlobals();
    }
  });
});
