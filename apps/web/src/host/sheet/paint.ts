// A Sheet's look is paint (docs/design/sheet-page.md): attributes on its tables' DOM, never the synced tree. Each table
// is marked for sheet.css, and each cell below the column titles carries its column's title, which the stacked
// layout of a narrow pane shows above the cell. Rows and cells also carry what sheet.css would otherwise ask `:has()`
// (dom-contract's SHEET_HEADER_ROW_ATTR and the rest).
import type { LexicalEditor } from 'lexical';
import {
  SHEET_COLUMNS_ATTR, SHEET_EMPTY_ATTR, SHEET_GAP_ATTR, SHEET_HEADER_ROW_ATTR, SHEET_TABLE_ATTR, SHEET_TITLE_ATTR,
} from '@moss-multi/protocol/dom-contract';
import { $sheetTables, readIn, touchedSheetTables } from './table.ts';

const isHeaderCell = (cell: HTMLTableCellElement): boolean => cell.tagName === 'TH' || cell.classList.contains('moss-table-cell-header');

const MARKS = [SHEET_TITLE_ATTR, SHEET_HEADER_ROW_ATTR, SHEET_COLUMNS_ATTR, SHEET_EMPTY_ATTR, SHEET_GAP_ATTR];
/** sheet.css spreads the gap between columns over at most this many. */
const SPREAD_COLUMNS = 12;

function unpaint(table: HTMLTableElement): void {
  table.removeAttribute(SHEET_TABLE_ATTR);
  for (const mark of MARKS) for (const element of table.querySelectorAll(`[${mark}]`)) element.removeAttribute(mark);
}

const mark = (element: Element, name: string, value: string | null): void => {
  if (element.getAttribute(name) === value) return;
  if (value === null) element.removeAttribute(name);
  else element.setAttribute(name, value);
};

/** A block holding only an empty line: one element, a <br>. */
const onlyBreak = (element: Element): boolean => element.children.length === 1 && element.firstElementChild!.tagName === 'BR';

/** What a row's cells show inside: which holds only its empty line, and which empty line sits above a picture. Read on
 *  each repaint of its table, as typing in a cell changes it. */
function paintCells(row: HTMLTableRowElement): void {
  for (const cell of row.cells) {
    const empty = !isHeaderCell(cell) && cell.children.length === 1 && cell.firstElementChild!.tagName === 'P' && onlyBreak(cell.firstElementChild!);
    mark(cell, SHEET_EMPTY_ATTR, empty ? '' : null);
    for (const block of cell.children) {
      if (block.tagName !== 'P') continue;
      const gap = onlyBreak(block) && block.nextElementSibling?.querySelector('[data-block-decorator-key]') != null;
      mark(block, SHEET_GAP_ATTR, gap ? '' : null);
    }
  }
}

/** Each painted row and the titles it was painted with: an edit inside a cell repaints nothing. */
export type Painted = WeakMap<HTMLTableRowElement, string>;

export function paintTable(table: HTMLTableElement, painted: Painted): void {
  if (!table.hasAttribute(SHEET_TABLE_ATTR)) table.setAttribute(SHEET_TABLE_ATTR, '');
  const rows = table.rows;
  let header: HTMLTableRowElement | null = null;
  for (const row of rows) if (row.cells[0] && isHeaderCell(row.cells[0])) { header = row; break; }
  const titles = header ? Array.from(header.cells, (cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim()) : [];
  const signature = titles.join('\u0000');
  for (const row of rows) {
    mark(row, SHEET_HEADER_ROW_ATTR, Array.prototype.some.call(row.cells, isHeaderCell) ? '' : null);
    mark(row, SHEET_COLUMNS_ATTR, row.cells.length <= SPREAD_COLUMNS ? String(row.cells.length) : null);
    paintCells(row);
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
