// Pictures dropped, pasted or chosen on one of a Sheet's tables go one per cell of that table (docs/design/sheet-page.md). Where they go is
// held when she drops, pastes or opens the picker: the cell, by its node, never the selection. Each lands as its own
// upload finishes: the first in that cell while it holds what it held then, each next one in the next empty cell after
// the last one's, in the order given, with rows added as needed. A cell someone has written in or put a picture in
// meanwhile, or one that is gone with its row or column, is passed over for the next empty cell from the place it had;
// with the table gone, each picture goes on a new line where the table was, never into another table. So nothing lands
// over words, and a picture that uploaded always lands where she can see it. A failed upload keeps its cell. Until the last one lands, leaving
// the page or the note's pane asks first (landing.ts).
import { $findTableNode, $isTableCellNode, type TableCellNode, type TableNode } from '@lexical/table';
import { $findMatchingParent } from '@lexical/utils';
import { $getNodeByKey, $getRoot, $getSelection, $isRangeSelection, type LexicalEditor, type LexicalNode } from 'lexical';
import { DOC_ID_ATTR, EDITOR_PANE_ATTR } from '@moss-multi/protocol/dom-contract';
import { AnnouncedRefusal } from '../refusal.ts';
import { onPicked } from '../media/pick-slots.ts';
import { UNTRACKED_TAG } from '../collab/origins.ts';
import { trackSheetFill } from './landing.ts';
import { $appendRow, $bodyCells, $isEmptyCell, $isSheetTable, $sheetTables, isSheetEditor, readIn } from './table.ts';

const headless = (editor: LexicalEditor): boolean => (editor as unknown as { _headless?: boolean })._headless === true;

/** Media on their way into a Sheet's table, in the order given. */
export interface SheetFill {
  /** Lands the next medium now, or keeps its cell empty when its upload failed (null). */
  place(make: (() => LexicalNode) | null): void;
  /** No more are coming: every upload is done, or none was chosen. */
  release(): void;
}

/** The next empty body cell after the one at `after` (from the first when it is before them, from the last when past
 * them), adding rows at the end as needed when `grow`; null for a table with no columns, or with no such cell and not
 * `grow`. */
function $nextEmptyCell(table: TableNode, after: number, grow: boolean): TableCellNode | null {
  let cells = $bodyCells(table);
  for (let at = Math.max(-1, Math.min(after, cells.length - 1)) + 1; ; at += 1) {
    if (at >= cells.length) {
      if (!grow) return null;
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
    return {
      key: cell.getKey(), index: $bodyCells(table).findIndex((body) => body.is(cell)), contents: $contentsOf(cell),
      table: table.getKey(),
      // Where the table is, for when it is gone: the blocks beside it.
      before: table.getPreviousSibling()?.getKey() ?? null, after: table.getNextSibling()?.getKey() ?? null,
    };
  });
  if (!held) return null;
  const fill = {};
  const noteId = headless(editor) ? null : editor.getRootElement()?.closest(`[${EDITOR_PANE_ATTR}]`)?.getAttribute(DOC_ID_ATTR) ?? null;
  trackSheetFill(fill, noteId, release);
  let done = false;
  // An editor that goes away first (its pane closed) lets go.
  const stopRoot = headless(editor) ? () => {} : editor.registerRootListener((root) => { if (!root) release(); });
  function release() {
    if (done) return;
    done = true;
    stopRoot();
    trackSheetFill(fill, null, null);
  }
  /** The cell the last one took, and its place then; none yet: the cell held. */
  let last: { key: string; index: number } | null = null;
  /** The last picture placed where the table was, once it is gone. */
  let outside: string | null = null;
  /** A picture with its table gone: on a new line where the table was, after the ones placed there before it. */
  const $placeOutside = (node: LexicalNode) => {
    const attached = (key: string | null) => {
      const found = key ? $getNodeByKey(key) : null;
      return found?.isAttached() && found.getParent()?.is($getRoot()) ? found : null;
    };
    const previous = attached(outside) ?? attached(held.before);
    const next = previous ? null : attached(held.after);
    if (previous) previous.insertAfter(node);
    else if (next) next.insertBefore(node);
    else $getRoot().append(node);
    outside = node.getKey();
  };
  /** The cell the next one takes, in the table held while it is on the page (never another table in its place). */
  const $target = (grow: boolean) => {
    const table = $sheetTables().find((sheet) => sheet.getKey() === held.table) ?? null;
    if (!table) return null;
    const there = $cellIn(table, last ? last.key : held.key);
    const place = (cell: TableCellNode) => $bodyCells(table).findIndex((body) => body.is(cell));
    const cell = !last && there && $contentsOf(there) === held.contents
      ? there
      : $nextEmptyCell(table, there ? place(there) : (last ? last.index : held.index) - 1, grow);
    return cell ? { cell, index: place(cell) } : null;
  };
  return {
    release,
    place: (make) => {
      if (done) return;
      // A row the picture needs is added first, in an update no undo takes back: undoing the pictures takes out only
      // them, and the row stays with whatever anyone has written in it since, online or not.
      editor.update(() => {
        if (!$target(false)) $target(true);
      }, { discrete: true, tag: UNTRACKED_TAG });
      editor.update(() => {
        const node = make ? make() : null;
        const target = $target(false);
        if (!target) {
          if (node) $placeOutside(node);
          return;
        }
        last = { key: target.cell.getKey(), index: target.index };
        if (node) target.cell.append(node);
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

/**
 * The slash menu's "From computer" seam, called before the picker opens; null unless the caret is in a Sheet's table.
 * Each chosen file lands as soon as it has uploaded, made by `make`, a refused one keeping its cell; `release` once
 * the pick is over.
 */
export function holdSheetPick<R extends object>(editor: LexicalEditor, make: (result: R) => LexicalNode): { release(): void } | null {
  const fill = holdSheetFill(editor, selectionAnchorKey(editor));
  if (!fill) return null;
  const forget = onPicked<R>((result) => fill.place(result ? () => make(result) : null));
  return {
    release: () => {
      forget();
      fill.release();
    },
  };
}
