// Several pictures dropped, pasted or chosen at once on a Sheet go one per cell (docs/design/sheet-page.md). Moss puts
// several media where one goes; on a Sheet's table the first still lands there and each next one in the next empty
// cell, in the order given, with rows added as needed, all in one update (one undo step). A failed upload keeps its
// cell, so it neither shifts nor drops the others.
import { $findTableNode, $isTableCellNode, type TableCellNode, type TableNode } from '@lexical/table';
import { $findMatchingParent } from '@lexical/utils';
import { $getNodeByKey, $getRoot, $getSelection, $isRangeSelection, type LexicalEditor, type LexicalNode } from 'lexical';
import type { HeldInsertionPoint } from '../media/held-insertion.ts';
import { AnnouncedRefusal } from '../refusal.ts';
import { $appendRow, $bodyCells, $isEmptyCell, $isSheetTable, $sheetTable, isSheetEditor } from './table.ts';

/** Puts a medium in an empty cell as moss's drop does there: after the cell's last block. */
function $putInCell(cell: TableCellNode, node: LexicalNode): void {
  cell.append(node);
}

/**
 * Inside an update: `media` one per cell of `table`. The first goes where `$placeFirst` puts it (moss's own place, in
 * `start`); each next one in the next empty body cell after `start`, in reading order, with rows added at the end.
 * A null (a failed upload) takes its cell and leaves it empty. With no `start`, the first goes in the first empty cell.
 */
export function $fillCellsWithMedia(
  table: TableNode, start: TableCellNode | null, media: readonly (LexicalNode | null)[], $placeFirst: (node: LexicalNode) => void,
): void {
  let cells = $bodyCells(table);
  let at = start ? cells.findIndex((cell) => cell.is(start)) : -1;
  let rest = media;
  if (start) {
    const [first] = media;
    if (first) $placeFirst(first);
    rest = media.slice(1);
  }
  for (const node of rest) {
    let cell: TableCellNode | null = null;
    while (!cell) {
      at += 1;
      if (at >= cells.length) {
        $appendRow(table);
        cells = $bodyCells(table);
        if (at >= cells.length) return;
      }
      if ($isEmptyCell(cells[at]!)) cell = cells[at]!;
    }
    if (node) $putInCell(cell, node);
  }
}

/** Several media on their way into a Sheet's table, in the order given. */
export interface SheetFill {
  /** The next medium, made when it lands, or null when its upload failed. */
  add(make: (() => LexicalNode) | null): void;
  /** Lands them all in one update; `$placeFirst` is where moss puts the first. */
  commit($placeFirst: (node: LexicalNode) => void): void;
}

const $cellOf = (key: string | null): TableCellNode | null => {
  const node = key ? $getNodeByKey(key) : null;
  return node ? $findMatchingParent(node, $isTableCellNode) as TableCellNode | null : null;
};

/**
 * A fill for `count` media landing at `anchorKey` (a node in a cell, or the cell), or null unless that is a Sheet's
 * table and there are several: moss's own path then places them.
 */
export function sheetMediaFill(editor: LexicalEditor, anchorKey: string | null, count: number): SheetFill | null {
  if (count < 2 || !isSheetEditor(editor)) return null;
  const cellKey = editor.getEditorState().read(() => {
    const cell = $cellOf(anchorKey);
    return cell && $isSheetTable($findTableNode(cell)) ? cell.getKey() : null;
  });
  if (!cellKey) return null;
  const made: ((() => LexicalNode) | null)[] = [];
  return {
    add: (make) => void made.push(make),
    commit: ($placeFirst) => editor.update(() => {
      const nodes = made.map((make) => (make ? make() : null));
      const table = $sheetTable();
      if (!table) {
        for (const node of nodes) if (node) $placeFirst(node);
        return;
      }
      const cell = $getNodeByKey(cellKey);
      const start = $isTableCellNode(cell) && cell.isAttached() && table.isParentOf(cell) ? cell : null;
      $fillCellsWithMedia(table, start, nodes, $placeFirst);
    }),
  };
}

/** The selection's anchor: where moss puts a pasted or chosen medium. */
export const selectionAnchorKey = (editor: LexicalEditor): string | null => editor.getEditorState().read(() => {
  const selection = $getSelection();
  return $isRangeSelection(selection) ? selection.anchor.key : null;
});

/** Moss's own place for a chosen or pasted medium: the selection, else the end of the note. */
export function $insertAtSelection(node: LexicalNode): void {
  const selection = $getSelection();
  if ($isRangeSelection(selection)) selection.insertNodes([node]);
  else $getRoot().append(node);
}

/**
 * VideoPastePlugin's seam: a paste of several media files into a Sheet's table. Takes the paste (true) when it is one;
 * the selection is held as moss's single-file paste holds it, each file uploads in turn, and they land together.
 */
export function pasteIntoSheet(
  editor: LexicalEditor, event: ClipboardEvent, files: readonly File[],
  hold: () => HeldInsertionPoint | null, upload: (file: File) => Promise<(() => LexicalNode) | null>,
): boolean {
  const fill = sheetMediaFill(editor, selectionAnchorKey(editor), files.length);
  if (!fill) return false;
  const held = hold();
  if (!held) return false;
  event.preventDefault();
  event.stopPropagation();
  void (async () => {
    try {
      for (const file of files) {
        let make: (() => LexicalNode) | null = null;
        try {
          make = await upload(file);
        } catch (error) {
          if (!(error instanceof AnnouncedRefusal)) console.warn('[sheet] a pasted file did not upload:', error);
        }
        fill.add(make);
      }
      fill.commit((node) => {
        if (held.$restore()) $insertAtSelection(node);
      });
    } finally {
      held.release();
    }
  })();
  return true;
}

/** The slash menu's "From computer" seam: chosen files in the order chosen, a failed one as null. */
export function fillSheetFromPick<R>(editor: LexicalEditor, results: readonly (R | null)[], make: (result: R) => LexicalNode): boolean {
  const fill = sheetMediaFill(editor, selectionAnchorKey(editor), results.length);
  if (!fill) return false;
  for (const result of results) fill.add(result ? () => make(result) : null);
  fill.commit($insertAtSelection);
  return true;
}
