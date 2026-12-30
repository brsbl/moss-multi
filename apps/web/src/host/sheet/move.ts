// Move left and Move right in a table's column menu (docs/design/sheet-page.md), with Lexical's own column move, which
// also carries the column's widths. A move recreates the moved cells in the doc (Yjs has no move), so words a peer
// types into such a cell before hearing of the move would land in a deleted cell; the move records what this client
// had seen, so every peer can put its own unseen words back into the moved cell (forward.ts).
import {
  $findTableNode, $getTableCellNodeFromLexicalNode, $getTableColumnIndexFromTableCellNode, $isSimpleTable, $isTableCellNode,
  $isTableSelection, $moveTableColumn, type TableNode,
} from '@lexical/table';
import { $getEditor, $getSelection, $getState, $isRangeSelection, $setState, createState, type LexicalEditor } from 'lexical';
import * as Y from 'yjs';
import { bindingOf } from '../collab/binding-registry.ts';
import { readIn } from './table.ts';

/** One column move: its columns, and the state vector of the client that made it, when it made it. */
export interface ColumnMove {
  id: string;
  from: number;
  to: number;
  seen: Record<string, number>;
}

/** Moves a table keeps; a peer offline across more moves than this puts back nothing for the older ones. */
export const MOVES_KEPT = 8;

const isMove = (value: unknown): value is ColumnMove => {
  if (!value || typeof value !== 'object') return false;
  const move = value as Partial<ColumnMove>;
  return typeof move.id === 'string' && Number.isInteger(move.from) && Number.isInteger(move.to) && !!move.seen && typeof move.seen === 'object';
};

export const columnMovesState = createState('mossColumnMoves', {
  parse: (value: unknown): ColumnMove[] => (Array.isArray(value) ? value.filter(isMove) : []),
  isEqual: (a: ColumnMove[], b: ColumnMove[]) => a.length === b.length && a.every((move, index) => move.id === b[index]?.id),
});

/** Where column `column` is after a move of `from` to `to`. */
export function movedColumn(column: number, from: number, to: number): number {
  if (column === from) return to;
  if (from < to && column > from && column <= to) return column - 1;
  if (from > to && column >= to && column < from) return column + 1;
  return column;
}

/** The selection's column and where a move in `direction` takes it, in a table without merged cells. */
function $columnMove(direction: -1 | 1): { table: TableNode; from: number; to: number } | null {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) && !$isTableSelection(selection)) return null;
  const anchor = selection.anchor.getNode();
  const cell = $isTableCellNode(anchor) ? anchor : $getTableCellNodeFromLexicalNode(anchor);
  const table = cell ? $findTableNode(cell) : null;
  if (!cell || !table || !$isSimpleTable(table)) return null;
  const from = $getTableColumnIndexFromTableCellNode(cell);
  const to = from + direction;
  return to >= 0 && to < table.getColumnCount() ? { table, from, to } : null;
}

/** Whether the selection's column can move one place in `direction`. */
export const canMoveColumn = (editor: LexicalEditor, direction: -1 | 1): boolean =>
  readIn(editor, () => $columnMove(direction) !== null);

/** Inside an update: moves the selection's column one place, and records the move on the table. */
export function $moveColumnAtSelection(direction: -1 | 1): boolean {
  const move = $columnMove(direction);
  if (!move) return false;
  const binding = bindingOf($getEditor());
  if (binding) {
    const seen: Record<string, number> = {};
    for (const [client, clock] of Y.decodeStateVector(Y.encodeStateVector(binding.doc))) seen[String(client)] = clock;
    const id = `${binding.doc.clientID}:${seen[String(binding.doc.clientID)] ?? 0}`;
    const moves = [...$getState(move.table, columnMovesState), { id, from: move.from, to: move.to, seen }].slice(-MOVES_KEPT);
    $setState(move.table, columnMovesState, moves);
  }
  $moveTableColumn(move.table, move.from, move.to);
  return true;
}
