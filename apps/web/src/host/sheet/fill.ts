// Pictures dropped, pasted or chosen on a Sheet's table go one per cell (docs/design/sheet-page.md). Where they go is
// held when she drops, pastes or opens the picker: the cell, by its node, never the selection. Each lands as its own
// upload finishes: the first in that cell while it holds what it held then, each next one in the next empty cell after
// the last one's, in the order given, with rows added as needed. A cell someone has written in or put a picture in
// meanwhile, or one that is gone with its row or column, is passed over for the next empty cell from the place it had;
// with no table left, a picture goes on a new line at the end of the note. So nothing lands over words, and a picture
// that uploaded always lands where she can see it. A failed upload keeps its cell. Until the last one lands, leaving
// the page asks first, as for any edit not yet saved, and switching notes waits (landing.ts).
import { $findTableNode, $isTableCellNode, type TableCellNode, type TableNode } from '@lexical/table';
import { $findMatchingParent } from '@lexical/utils';
import { $getNodeByKey, $getRoot, $getSelection, $isRangeSelection, type LexicalEditor, type LexicalNode } from 'lexical';
import { AnnouncedRefusal } from '../refusal.ts';
import { trackSheetFill } from './landing.ts';
import { $appendRow, $bodyCells, $isEmptyCell, $isSheetTable, $sheetTable, isSheetEditor, readIn } from './table.ts';

const headless = (editor: LexicalEditor): boolean => (editor as unknown as { _headless?: boolean })._headless === true;

/** Media on their way into a Sheet's table, in the order given. */
export interface SheetFill {
  /** Lands the next medium now, or keeps its cell empty when its upload failed (null). */
  place(make: (() => LexicalNode) | null): void;
  /** No more are coming: every upload is done, or none was chosen. */
  release(): void;
}

/** The next empty body cell after the one at `after` (from the first when it is before them, from the last when past
 * them), adding rows at the end as needed; null for a table with no columns. */
function $nextEmptyCell(table: TableNode, after: number): TableCellNode | null {
  let cells = $bodyCells(table);
  for (let at = Math.max(-1, Math.min(after, cells.length - 1)) + 1; ; at += 1) {
    if (at >= cells.length) {
      $appendRow(table);
      cells = $bodyCells(table);
      if (at >= cells.length) return null;
    }
    if ($isEmptyCell(cells[at]!)) return cells[at]!;
  }
}

const $cellOf = (key: string | null): TableCellNode | null => {
  const node = key ? $getNodeByKey(key) : null;
  return node ? $findMatchingParent(node, $isTableCellNode) as TableCellNode | null : null;
};

/** The cell `key` names, while it is still in `table`. */
const $cellIn = (table: TableNode, key: string): TableCellNode | null => {
  const node = $getNodeByKey(key);
  return $isTableCellNode(node) && node.isAttached() && table.isParentOf(node) ? node : null;
};

/** What a cell holds, to tell whether anyone changed it: each block and its text. */
const $contentsOf = (cell: TableCellNode): string =>
  cell.getChildren().map((block) => `${block.getKey()}:${block.getTextContent()}`).join('\u0000');

/**
 * Holds the cell at `anchorKey` (a node in a cell, or the cell) for media on their way, or null unless that is a cell
 * of a Sheet's table: moss's own path then places them.
 */
export function holdSheetFill(editor: LexicalEditor, anchorKey: string | null): SheetFill | null {
  if (!isSheetEditor(editor)) return null;
  const held = readIn(editor, () => {
    const cell = $cellOf(anchorKey);
    const table = cell ? $findTableNode(cell) : null;
    if (!cell || !table || !$isSheetTable(table)) return null;
    return { key: cell.getKey(), index: $bodyCells(table).findIndex((body) => body.is(cell)), contents: $contentsOf(cell) };
  });
  if (!held) return null;
  const fill = {};
  trackSheetFill(fill, true);
  let done = false;
  // An editor that goes away first (its pane closed) lets go.
  const stopRoot = headless(editor) ? () => {} : editor.registerRootListener((root) => { if (!root) release(); });
  function release() {
    if (done) return;
    done = true;
    stopRoot();
    trackSheetFill(fill, false);
  }
  /** The cell the last one took, and its place then; none yet: the cell held. */
  let last: { key: string; index: number } | null = null;
  return {
    release,
    place: (make) => {
      if (done) return;
      editor.update(() => {
        const node = make ? make() : null;
        const table = $sheetTable();
        const there = table ? $cellIn(table, last ? last.key : held.key) : null;
        const place = (cell: TableCellNode) => $bodyCells(table!).findIndex((body) => body.is(cell));
        const cell = !table
          ? null
          : !last && there && $contentsOf(there) === held.contents
            ? there
            : $nextEmptyCell(table, there ? place(there) : (last ? last.index : held.index) - 1);
        if (!cell) {
          if (node) $getRoot().append(node);
          return;
        }
        last = { key: cell.getKey(), index: place(cell) };
        if (!node) return;
        // An empty cell's empty lines give way, so it holds the picture alone, as the file reads back.
        if ($isEmptyCell(cell)) for (const child of cell.getChildren()) child.remove();
        cell.append(node);
      }, { discrete: true });
    },
  };
}

/** The selection's anchor: the place a paste or a pick is held at. */
export const selectionAnchorKey = (editor: LexicalEditor): string | null => readIn(editor, () => {
  const selection = $getSelection();
  return $isRangeSelection(selection) ? selection.anchor.key : null;
});

/**
 * VideoPastePlugin's seam: a paste of media files into a Sheet's table. Takes the paste (true) when it is one; each
 * file uploads in turn and lands as it does.
 */
export function pasteIntoSheet(
  editor: LexicalEditor, event: ClipboardEvent, files: readonly File[],
  upload: (file: File) => Promise<(() => LexicalNode) | null>,
): boolean {
  if (files.length === 0) return false;
  const fill = holdSheetFill(editor, selectionAnchorKey(editor));
  if (!fill) return false;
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
        fill.place(make);
      }
    } finally {
      fill.release();
    }
  })();
  return true;
}

/** A pick held before the picker opens: where the chosen files go, whatever the selection is when they have uploaded. */
export interface SheetPick {
  /** Lands the chosen files in the order chosen, a failed one as null. */
  land<R>(results: readonly (R | null)[], make: (result: R) => LexicalNode): boolean;
  release(): void;
}

/** The slash menu's "From computer" seam, called before the picker opens; null unless the caret is in a Sheet's table. */
export function holdSheetPick(editor: LexicalEditor): SheetPick | null {
  const fill = holdSheetFill(editor, selectionAnchorKey(editor));
  if (!fill) return null;
  return {
    release: fill.release,
    land: (results, make) => {
      for (const result of results) fill.place(result ? () => make(result) : null);
      fill.release();
      return true;
    },
  };
}
