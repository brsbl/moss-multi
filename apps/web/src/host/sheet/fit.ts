// A Sheet's table fills the page (docs/design/sheet-page.md). Moss lays a table with resized columns out at their pixel
// widths; a Sheet's widths are shared by everyone, at every window size, so its table keeps their proportions at the
// page's width instead. Paint only: the stored widths stay as the resize measured them.
import { $getNearestNodeFromDOMNode, type LexicalEditor } from 'lexical';
import { $isSheetTable, isSheetEditor } from './table.ts';

/** Moss's narrowest column (TableColumnLayoutPlugin's TABLE_MIN_COLUMN_WIDTH_PX). */
const MIN_COLUMN_PX = 72;

export function fitSheetTable(editor: LexicalEditor, table: HTMLTableElement, widths: readonly number[] | null): void {
  if (!isSheetEditor(editor)) return;
  if (!editor.getEditorState().read(() => $isSheetTable($getNearestNodeFromDOMNode(table)))) return;
  const columns = Array.from(table.querySelectorAll(':scope > colgroup > col')).filter(
    (column): column is HTMLTableColElement => column instanceof HTMLTableColElement,
  );
  if (!widths || widths.length !== columns.length) return;
  const total = widths.reduce((sum, width) => sum + width, 0);
  if (total <= 0) return;
  table.style.width = '100%';
  table.style.minWidth = `${columns.length * MIN_COLUMN_PX}px`;
  table.style.tableLayout = 'fixed';
  columns.forEach((column, index) => {
    const width = `${((widths[index]! / total) * 100).toFixed(3)}%`;
    if (column.style.width !== width) column.style.width = width;
  });
}
