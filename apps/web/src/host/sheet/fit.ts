// A Sheet's tables fill the page (docs/design/sheet-page.md). Moss lays a table with resized columns out at their pixel
// widths; a Sheet's widths are shared by everyone, at every window size, so each of its tables keeps their proportions
// at the page's width instead, and with none stored its columns are equal. Paint only: the stored widths stay as the resize
// measured them.
import { $getNearestNodeFromDOMNode, type LexicalEditor } from 'lexical';
import { TABLE_MIN_COLUMN_WIDTH_PX } from '@moss-desktop/renderer/editor/plugins/TableColumnLayoutPlugin';
import { SHEET_TABLE_ATTR } from '@moss-multi/protocol/dom-contract';
import { $isSheetTable, isSheetEditor, readIn } from './table.ts';

export function fitSheetTable(editor: LexicalEditor, table: HTMLTableElement, widths: readonly number[] | null): void {
  if (!isSheetEditor(editor)) return;
  if (!readIn(editor, () => $isSheetTable($getNearestNodeFromDOMNode(table)))) return;
  const columns = Array.from(table.querySelectorAll(':scope > colgroup > col')).filter(
    (column): column is HTMLTableColElement => column instanceof HTMLTableColElement,
  );
  if (columns.length === 0) return;
  // Until someone resizes a column, a Sheet's columns share the page equally.
  const shares = widths && widths.length === columns.length && widths.every((width) => width > 0) ? widths : columns.map(() => 1);
  const total = shares.reduce((sum, width) => sum + width, 0);
  table.style.width = '100%';
  table.style.minWidth = `${columns.length * TABLE_MIN_COLUMN_WIDTH_PX}px`;
  table.style.tableLayout = 'fixed';
  columns.forEach((column, index) => {
    const width = `${((shares[index]! / total) * 100).toFixed(3)}%`;
    if (column.style.width !== width) column.style.width = width;
  });
}

/**
 * A Sheet's table always fills the page, so its right edge has nothing to drag: moss's handle there would only widen
 * the last column, which the fit then lays out at the page's width again. Its edges between columns stay.
 */
export const sheetResizeHandles = <Handle extends { edge: string }>(table: HTMLTableElement, handles: Handle[]): Handle[] =>
  table.hasAttribute(SHEET_TABLE_ATTR) ? handles.filter((handle) => handle.edge !== 'end') : handles;

/** A Sheet's table stacked in a narrow pane (sheet.css): one column, so it has no column edges to drag. */
export const isStackedSheetTable = (table: HTMLTableElement): boolean =>
  table.hasAttribute(SHEET_TABLE_ATTR) && getComputedStyle(table).display !== 'table';
