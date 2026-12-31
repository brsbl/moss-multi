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
import { $getNodeByKey, $getRoot, $getSelection, $isNodeSelection, $isRangeSelection, type LexicalEditor, type LexicalNode } from 'lexical';
import { DOC_ID_ATTR, EDITOR_PANE_ATTR } from '@moss-multi/protocol/dom-contract';
import { AnnouncedRefusal, refuseInput } from '../refusal.ts';
import { onPicked } from '../media/pick-slots.ts';
import { UNTRACKED_TAG } from '../collab/origins.ts';
import { trackSheetFill } from './landing.ts';
import { $appendRow, $bodyCellAfter, $bodyCells, $isEmptyCell, $isHeaderCell, $isSheetTable, isSheetEditor, readIn } from './table.ts';

const headless = (editor: LexicalEditor): boolean => (editor as unknown as { _headless?: boolean })._headless === true;

/** Media on their way into a Sheet's table, in the order given. */
export interface SheetFill {
  /** Lands the next medium now, or keeps its cell empty when its upload failed (null). */
  place(make: (() => LexicalNode) | null): void;
  /** `name` did not land: its cell stays empty and, unless its failure was already announced (a refused upload), the
   * notice band says so by name, one notice for all of them. */
  fail(name: string, error: unknown): void;
  /** Aborted once nothing more may land (released, or she left the note): uploads not begun don't start, and one on
   * its way, or waiting to be sent again, stops. */
  readonly signal: AbortSignal;
  /** No more are coming: every upload is done, or none was chosen. */
  release(): void;
}

/** A body cell and its place among them, in reading order. */
interface Place { cell: TableCellNode; index: number }

/** The first empty body cell from `cell` (at `index`) on, walking forward and adding rows at the end as needed when
 * `grow`; null with none and not `grow`. */
function $firstEmptyFrom(table: TableNode, from: TableCellNode | null, index: number, grow: boolean): Place | null {
  let cell = from;
  for (let at = index; ; at += 1) {
    if (!cell) {
      if (!grow) return null;
      cell = $appendRow(table);
    }
    if ($isEmptyCell(cell)) return { cell, index: at };
    cell = $bodyCellAfter(cell);
  }
}

/** The next empty body cell after `there`, the cell that was at `index`, walking on from it. With it gone, or a column
 * title, it is found again by its place among the cells there are now (from the first when it is before them, from
 * the last when past them). */
function $nextEmptyAfter(table: TableNode, there: TableCellNode | null, index: number, grow: boolean): Place | null {
  if (there && !$isHeaderCell(there)) return $firstEmptyFrom(table, $bodyCellAfter(there), index + 1, grow);
  const cells = $bodyCells(table);
  const at = Math.max(-1, Math.min(there ? -1 : index - 1, cells.length - 1)) + 1;
  return $firstEmptyFrom(table, cells[at] ?? null, at, grow);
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
  const abort = new AbortController();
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
    abort.abort();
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
  /** The table held, while it is on the page (never another table in its place). */
  const $table = (): TableNode | null => {
    const table = $getNodeByKey(held.table);
    return $isSheetTable(table) && table.isAttached() ? table : null;
  };
  /** The cell the next one takes: the held one while it holds what it held, else the next empty one after the last's. */
  const $target = (grow: boolean): Place | null => {
    const table = $table();
    if (!table) return null;
    const from = last ?? { key: held.key, index: held.index };
    const there = $cellIn(table, from.key);
    if (!last && there && $contentsOf(there) === held.contents) return { cell: there, index: held.index };
    return $nextEmptyAfter(table, there, from.index, grow);
  };
  const place = (make: (() => LexicalNode) | null) => {
    if (done) return;
    // A row the picture needs is added first, in an update no undo takes back: undoing the pictures takes out only
    // them, and the row stays with whatever anyone has written in it since, online or not.
    let found = null as { key: string; index: number } | null;
    editor.update(() => {
      const target = $target(true);
      found = target && { key: target.cell.getKey(), index: target.index };
    }, { discrete: true, tag: UNTRACKED_TAG });
    editor.update(() => {
      const node = make ? make() : null;
      const table = $table();
      const cell = table && found ? $cellIn(table, found.key) : null;
      const target = cell && found ? { cell, index: found.index } : $target(false);
      if (!target) {
        if (node) $placeOutside(node);
        return;
      }
      last = { key: target.cell.getKey(), index: target.index };
      if (node) target.cell.append(node);
    }, { discrete: true });
  };
  /** The files that couldn't be read, named in one notice. */
  const unread: string[] = [];
  return {
    release,
    place,
    signal: abort.signal,
    fail: (name, error) => {
      if (done) return;
      place(null);
      if (error instanceof AnnouncedRefusal) return;
      unread.push(`“${name || 'A pasted file'}”`);
      refuseInput(`${unread.join(', ')} couldn’t be read, so ${unread.length === 1 ? 'it wasn’t' : 'they weren’t'} added.`);
    },
  };
}

/** The selection's anchor: the place a paste or a pick is held at. A picture she clicked (a node selection) holds its
 * cell, as held-insertion.ts holds the point after it. */
export const selectionAnchorKey = (editor: LexicalEditor): string | null => readIn(editor, () => {
  const selection = $getSelection();
  if ($isRangeSelection(selection)) return selection.anchor.key;
  return $isNodeSelection(selection) ? (selection.getNodes().at(-1)?.getKey() ?? null) : null;
});

/**
 * VideoPastePlugin's seam: a paste of media files into a Sheet's table. Takes the paste (true) when it is one; each
 * file uploads in turn and lands as it does.
 */
export function pasteIntoSheet(
  editor: LexicalEditor, event: ClipboardEvent, files: readonly File[],
  upload: (file: File, signal: AbortSignal) => Promise<(() => LexicalNode) | null>,
): boolean {
  if (files.length === 0) return false;
  const fill = holdSheetFill(editor, selectionAnchorKey(editor));
  if (!fill) return false;
  event.preventDefault();
  event.stopPropagation();
  void (async () => {
    try {
      for (const file of files) {
        if (fill.signal.aborted) break;
        let make: (() => LexicalNode) | null;
        try {
          make = await upload(file, fill.signal);
        } catch (error) {
          fill.fail(file.name, error);
          continue;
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
  const forget = onPicked<R>((result) => fill.place(result ? () => make(result) : null), fill.signal);
  return {
    release: () => {
      forget();
      fill.release();
    },
  };
}
