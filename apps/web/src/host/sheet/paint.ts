// A Sheet's look is paint (docs/design/sheet-page.md): attributes on its tables' DOM, never the synced tree. Each table
// is marked for sheet.css, and each cell below the column titles carries its column's title, which the stacked
// layout of a narrow pane shows above the cell.
import type { LexicalEditor } from 'lexical';
import { SHEET_TABLE_ATTR, SHEET_TITLE_ATTR } from '@moss-multi/protocol/dom-contract';
import { $sheetTables, readIn, touchedSheetTables } from './table.ts';

const isHeaderCell = (cell: HTMLTableCellElement): boolean => cell.tagName === 'TH' || cell.classList.contains('moss-table-cell-header');

function unpaint(table: HTMLTableElement): void {
  table.removeAttribute(SHEET_TABLE_ATTR);
  for (const cell of table.querySelectorAll(`[${SHEET_TITLE_ATTR}]`)) cell.removeAttribute(SHEET_TITLE_ATTR);
}

/** Each painted row and the titles it was painted with: an edit inside a cell repaints nothing. */
type Painted = WeakMap<HTMLTableRowElement, string>;

function paintTable(table: HTMLTableElement, painted: Painted): void {
  if (!table.hasAttribute(SHEET_TABLE_ATTR)) table.setAttribute(SHEET_TABLE_ATTR, '');
  const rows = table.rows;
  let header: HTMLTableRowElement | null = null;
  for (const row of rows) if (row.cells[0] && isHeaderCell(row.cells[0])) { header = row; break; }
  const titles = header ? Array.from(header.cells, (cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim()) : [];
  const signature = titles.join('\u0000');
  for (const row of rows) {
    if (row === header) continue;
    const cells = row.cells;
    if (painted.get(row) === `${cells.length}\u0001${signature}`) continue;
    for (let index = 0; index < cells.length; index += 1) {
      const title = titles[index] ?? '';
      if (cells[index]!.getAttribute(SHEET_TITLE_ATTR) !== title) cells[index]!.setAttribute(SHEET_TITLE_ATTR, title);
    }
    painted.set(row, `${cells.length}\u0001${signature}`);
  }
}

/** Paints the tables each update changed; `paint` repaints every one at once, as after the note becomes a Sheet. */
export function registerSheetPaint(editor: LexicalEditor, isSheet: () => boolean): { paint: () => void; stop: () => void } {
  /** Each painted table and its rows. */
  let painted = new Map<HTMLTableElement, Painted>();
  const paint = () => {
    const keys = isSheet() ? readIn(editor, () => $sheetTables().map((table) => table.getKey())) : [];
    const next = new Map<HTMLTableElement, Painted>();
    for (const key of keys) {
      const element = editor.getElementByKey(key);
      const table = element instanceof HTMLTableElement ? element : element?.querySelector('table') ?? null;
      if (table) next.set(table, painted.get(table) ?? new WeakMap());
    }
    for (const table of painted.keys()) {
      if (!next.has(table) && table.isConnected && editor.getRootElement()?.contains(table)) unpaint(table);
    }
    painted = next;
    for (const [table, rows] of painted) paintTable(table, rows);
  };
  // An update repaints only the tables it changed: typing in one section does nothing in the others.
  const stopListening = editor.registerUpdateListener(({ prevEditorState, editorState, dirtyElements }) => {
    if (!isSheet()) {
      if (painted.size) paint();
      return;
    }
    const touched = touchedSheetTables(editor, prevEditorState, editorState, dirtyElements);
    if (!touched) return paint();
    for (const key of touched) {
      const element = editor.getElementByKey(key);
      const table = element instanceof HTMLTableElement ? element : element?.querySelector('table') ?? null;
      if (!table) continue;
      let rows = painted.get(table);
      if (!rows) painted.set(table, (rows = new WeakMap()));
      paintTable(table, rows);
    }
  });
  paint();
  // On stop the editor is going away: its tables leave with it. Touching one now would wake Lexical's table observer,
  // which looks the table up in an editor that no longer renders it.
  const stop = () => {
    stopListening();
    painted = new Map();
  };
  return { paint, stop };
}
