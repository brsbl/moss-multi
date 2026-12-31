// A Sheet's tables (docs/design/sheet-page.md): each top-level table of the note fills the page, takes several pictures
// one per cell, and shares its column widths, with headings and text between them. A table inside another block, or on
// an ordinary note, is an ordinary table.
import {
  $createTableCellNode, $createTableRowNode, $isTableCellNode, $isTableNode, $isTableRowNode, TableCellHeaderStates,
  type TableCellNode, type TableNode, type TableRowNode,
} from '@lexical/table';
import {
  $createParagraphNode, $getNodeByKey, $isParagraphNode, $isRootNode, $isTextNode, type EditorState, type LexicalEditor, type LexicalNode,
  type NodeKey,
} from 'lexical';
import { $sheetTables as $topTables } from '@moss-multi/sync/sheet-widths';

const sheets = new WeakMap<LexicalEditor, boolean>();

/** Reads the committed tree with `editor` active, as node state needs, without flushing pending updates. */
export const readIn = <T>(editor: LexicalEditor, read: () => T): T => editor.getEditorState().read(read, { editor });

/** Whether `editor` draws its tree now (a headless one never does, and has no DOM for Lexical's table plugin to read). */
export const rendered = (editor: LexicalEditor): boolean =>
  (editor as unknown as { _headless?: boolean })._headless === true || editor.getRootElement() !== null;

/** Whether the note in `editor` is a Sheet now (its frontmatter says `page: sheet`). */
export const isSheetEditor = (editor: LexicalEditor): boolean => sheets.get(editor) === true;
export const markSheetEditor = (editor: LexicalEditor, sheet: boolean): void => void sheets.set(editor, sheet);

/** The Sheet's tables: every table at the top level of the note, in order. */
export const $sheetTables = (): TableNode[] => $topTables().flatMap((table) => ($isTableNode(table) ? [table] : []));

export const $isSheetTable = (node: LexicalNode | null | undefined): node is TableNode =>
  $isTableNode(node) && $isRootNode(node.getParent());

/**
 * The Sheet's tables an update can have changed, by key: those it dirtied, which typing in a cell, a column title or a
 * row added does; null when it added, removed or moved a table, so every table is looked at. Typing elsewhere: none.
 */
export function touchedSheetTables(
  editor: LexicalEditor, prev: EditorState, next: EditorState, dirtyElements: ReadonlyMap<NodeKey, boolean>,
): Set<NodeKey> | null {
  const tablesIn = (state: EditorState) => state.read(() => $sheetTables().map((table) => table.getKey()).join(','), { editor });
  if (dirtyElements.get('root') && tablesIn(prev) !== tablesIn(next)) return null;
  const touched = new Set<NodeKey>();
  next.read(() => {
    for (const key of dirtyElements.keys()) if ($isSheetTable($getNodeByKey(key))) touched.add(key);
  }, { editor });
  return touched;
}

const $isHeaderRow = (row: TableRowNode): boolean =>
  row.getChildren().some((cell) => $isTableCellNode(cell) && cell.hasHeaderState(TableCellHeaderStates.ROW));

/** The column titles: the header row's cells, by column. */
export function $headerCells(table: TableNode): TableCellNode[] {
  const header = table.getChildren().find((row): row is TableRowNode => $isTableRowNode(row) && $isHeaderRow(row));
  return header ? header.getChildren().filter($isTableCellNode) : [];
}

/** Every cell below the column titles, in reading order. */
export function $bodyCells(table: TableNode): TableCellNode[] {
  const cells: TableCellNode[] = [];
  for (const row of table.getChildren()) {
    if (!$isTableRowNode(row) || $isHeaderRow(row)) continue;
    for (const cell of row.getChildren()) if ($isTableCellNode(cell)) cells.push(cell);
  }
  return cells;
}

/** The body cell after `cell` in reading order, or null past the last: a walk from it, not a scan of the grid. */
export function $bodyCellAfter(cell: TableCellNode): TableCellNode | null {
  for (let next = cell.getNextSibling(); next; next = next.getNextSibling()) if ($isTableCellNode(next)) return next;
  for (let row = cell.getParent()?.getNextSibling() ?? null; row; row = row.getNextSibling()) {
    if (!$isTableRowNode(row) || $isHeaderRow(row)) continue;
    const first = row.getChildren().find($isTableCellNode);
    if (first) return first;
  }
  return null;
}

/** Whether `cell` is a column title. */
export const $isHeaderCell = (cell: TableCellNode): boolean => {
  const row = cell.getParent();
  return $isTableRowNode(row) && $isHeaderRow(row);
};

/** A cell with nothing in it: empty paragraphs only. */
export const $isEmptyCell = (cell: TableCellNode): boolean =>
  cell.getChildren().every((child) => $isParagraphNode(child) && child.getChildren().every((leaf) => $isTextNode(leaf) && leaf.getTextContentSize() === 0));

/** A new last row of empty cells, one per column; returns its first cell. */
export function $appendRow(table: TableNode): TableCellNode {
  const columns = Math.max(1, table.getColumnCount());
  const row = $createTableRowNode();
  for (let index = 0; index < columns; index += 1) {
    row.append($createTableCellNode(TableCellHeaderStates.NO_STATUS).append($createParagraphNode()));
  }
  table.append(row);
  return row.getFirstChildOrThrow<TableCellNode>();
}
