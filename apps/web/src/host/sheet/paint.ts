// A Sheet's look is paint (docs/design/sheet-page.md): attributes on its table's DOM, never the synced tree. The table
// is marked for sheet.css, and each cell below the column titles carries its column's title, which the stacked
// layout of a narrow pane shows above the cell.
import type { LexicalEditor } from 'lexical';
import { SHEET_TABLE_ATTR, SHEET_TITLE_ATTR } from '@moss-multi/protocol/dom-contract';
import { $sheetTable, readIn } from './table.ts';

const isHeaderCell = (cell: HTMLTableCellElement): boolean => cell.tagName === 'TH' || cell.classList.contains('moss-table-cell-header');

function unpaint(table: HTMLTableElement): void {
  table.removeAttribute(SHEET_TABLE_ATTR);
  for (const cell of table.querySelectorAll(`[${SHEET_TITLE_ATTR}]`)) cell.removeAttribute(SHEET_TITLE_ATTR);
}

function paintTable(table: HTMLTableElement): void {
  if (!table.hasAttribute(SHEET_TABLE_ATTR)) table.setAttribute(SHEET_TABLE_ATTR, '');
  const rows = Array.from(table.rows);
  const header = rows.find((row) => Array.from(row.cells).some(isHeaderCell));
  const titles = header ? Array.from(header.cells).map((cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim()) : [];
  for (const row of rows) {
    if (row === header) continue;
    Array.from(row.cells).forEach((cell, index) => {
      const title = titles[index] ?? '';
      if (cell.getAttribute(SHEET_TITLE_ATTR) !== title) cell.setAttribute(SHEET_TITLE_ATTR, title);
    });
  }
}

/** Paints after every update; `paint` repaints at once, as after the note becomes a Sheet. */
export function registerSheetPaint(editor: LexicalEditor, isSheet: () => boolean): { paint: () => void; stop: () => void } {
  let painted: HTMLTableElement | null = null;
  const paint = () => {
    const key = isSheet() ? readIn(editor, () => $sheetTable()?.getKey() ?? null) : null;
    const element = key ? editor.getElementByKey(key) : null;
    const table = element instanceof HTMLTableElement ? element : element?.querySelector('table') ?? null;
    if (painted && painted !== table && painted.isConnected && editor.getRootElement()?.contains(painted)) unpaint(painted);
    painted = table;
    if (table) paintTable(table);
  };
  const stopListening = editor.registerUpdateListener(paint);
  paint();
  // On stop the editor is going away: its tables leave with it. Touching one now would wake Lexical's table observer,
  // which looks the table up in an editor that no longer renders it.
  const stop = () => {
    stopListening();
    painted = null;
  };
  return { paint, stop };
}
