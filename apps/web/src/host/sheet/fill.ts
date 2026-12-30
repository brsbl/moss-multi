// Pictures dropped, pasted or chosen on a Sheet's table go one per cell (docs/design/sheet-page.md). Where they go is
// held when she drops, pastes or opens the picker, not read when the uploads end: the first lands where moss puts it,
// in the cell she chose, while that cell is as it was; each next one in the next empty cell, in the order given, with
// rows added as needed, all in one update (one undo step). A cell that is gone, or that someone has written in or put
// a picture in meanwhile, is not used: its picture takes the next empty cell, so nothing lands over words and two
// people dropping at once each get cells of their own: when two land in the same cell before either sees the other's,
// the one Yjs ordered first keeps it and the other moves on to the next empty cell (registerSheetFillSettle). A failed
// upload keeps its cell. Until they land, leaving the page asks first, as for any edit not yet saved.
import { $findTableNode, $isTableCellNode, type TableCellNode, type TableNode } from '@lexical/table';
import { $findMatchingParent } from '@lexical/utils';
import type { Binding } from '@lexical/yjs';
import {
  $getNodeByKey, $getRoot, $getSelection, $isParagraphNode, $isRangeSelection, COLLABORATION_TAG, type LexicalEditor, type LexicalNode,
} from 'lexical';
import { markUnacked } from '../collab/unacked.ts';
import { $holdInsertionPoint, type HeldInsertionPoint } from '../media/held-insertion.ts';
import { AnnouncedRefusal } from '../refusal.ts';
import { $appendRow, $bodyCells, $isEmptyCell, $isSheetTable, $sheetTable, isSheetEditor, readIn } from './table.ts';

const headless = (editor: LexicalEditor): boolean => (editor as unknown as { _headless?: boolean })._headless === true;

/** Puts a medium in an empty cell as moss's drop does there: after the cell's last block. */
function $putInCell(cell: TableCellNode, node: LexicalNode): void {
  cell.append(node);
}

/**
 * Inside an update: `media` one per cell of `table`. The first goes where `$placeFirst` puts it (moss's own place, in
 * `start`); each next one in the next empty body cell after `start`, in reading order, with rows added at the end.
 * A null (a failed upload) takes its cell and leaves it empty. With no `start`, every one goes in an empty cell after
 * the body cell at `after` (-1: from the first).
 */
export function $fillCellsWithMedia(
  table: TableNode, start: TableCellNode | null, media: readonly (LexicalNode | null)[], $placeFirst: PlaceFirst, after = -1,
): void {
  let cells = $bodyCells(table);
  let at = start ? cells.findIndex((cell) => cell.is(start)) : after;
  let rest = media;
  if (start) {
    const [first] = media;
    if (first) {
      $placeFirst(first, start);
      // Where moss put it, if that is in the cell held; else in that cell, never beside another cell's words.
      if (!start.isParentOf(first)) $putInCell(start, first);
    }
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

/** Where moss puts the first medium, in the cell held. */
export type PlaceFirst = (node: LexicalNode, cell: TableCellNode) => void;

/** Media on their way into a Sheet's table, in the order given. */
export interface SheetFill {
  /** The next medium, made when it lands, or null when its upload failed. */
  add(make: (() => LexicalNode) | null): void;
  /** Lands them all in one update; `$placeFirst` is where moss puts the first, in the cell held. */
  commit($placeFirst: PlaceFirst): void;
  /** Lands nothing (the picker was cancelled). */
  release(): void;
}

const $cellOf = (key: string | null): TableCellNode | null => {
  const node = key ? $getNodeByKey(key) : null;
  return node ? $findMatchingParent(node, $isTableCellNode) as TableCellNode | null : null;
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
  // Until they land, a leave asks first (unacked.ts); an editor that goes away first lets go.
  const guard = {};
  markUnacked(guard, true);
  let done = false;
  const stopRoot = headless(editor) ? () => {} : editor.registerRootListener((root) => { if (!root) release(); });
  function release() {
    if (done) return;
    done = true;
    stopRoot();
    markUnacked(guard, false);
  }
  const made: ((() => LexicalNode) | null)[] = [];
  return {
    add: (make) => void made.push(make),
    release,
    commit: ($placeFirst) => {
      if (done) return;
      let placed: string[] = [];
      editor.update(() => {
        const nodes = made.map((make) => (make ? make() : null));
        placed = nodes.flatMap((node) => (node ? [node.getKey()] : []));
        const table = $sheetTable();
        if (!table) {
          for (const node of nodes) if (node) $insertAtSelection(node);
          return;
        }
        const cell = $getNodeByKey(held.key);
        const there = $isTableCellNode(cell) && cell.isAttached() && table.isParentOf(cell) ? cell : null;
        if (there && $contentsOf(there) === held.contents) {
          $fillCellsWithMedia(table, there, nodes, $placeFirst);
          return;
        }
        // Passed over: from the cell after it, or after the place it had when it is gone.
        const after = there ? $bodyCells(table).findIndex((body) => body.is(there)) : held.index - 1;
        $fillCellsWithMedia(table, null, nodes, $placeFirst, after);
      }, { onUpdate: () => { landed(editor, placed); release(); } });
    },
  };
}

/** How long media this person placed are watched for someone else's landing in the same cell at the same time. */
const SETTLE_MS = 60_000;
/** Media each editor's fills placed, by key, with when to stop watching them. */
const placedBy = new WeakMap<LexicalEditor, Map<string, number>>();

function landed(editor: LexicalEditor, keys: readonly string[]): void {
  if (!keys.length) return;
  const placed = placedBy.get(editor) ?? new Map<string, number>();
  placedBy.set(editor, placed);
  for (const key of keys) placed.set(key, Date.now() + SETTLE_MS);
}

/** Whether a block holds something: a picture or other medium, or words. */
const $holds = (block: LexicalNode): boolean => !$isParagraphNode(block) || block.getTextContentSize() > 0;

/**
 * Two people's media landing in the same cell before either saw the other's: after each change from a peer, a medium
 * this person placed in a cell that also holds something Yjs ordered first (made by a client of a lower id) moves on to
 * the next empty cell. Everyone applies the same rule to their own, so each cell ends with one, and nothing is lost.
 */
export function registerSheetFillSettle(editor: LexicalEditor, binding: Binding, isSheet: () => boolean): () => void {
  const clientOf = (node: LexicalNode): number | null =>
    binding.collabNodeMap.get(node.getKey())?.getSharedType()._item?.id.client ?? null;
  return editor.registerUpdateListener(({ tags }) => {
    const placed = placedBy.get(editor);
    if (!placed?.size || !isSheet() || !tags.has(COLLABORATION_TAG)) return;
    editor.update(() => {
      const table = $sheetTable();
      const now = Date.now();
      for (const [key, until] of placed) {
        const node = $getNodeByKey(key);
        const cell = node?.isAttached() ? $findMatchingParent(node, $isTableCellNode) as TableCellNode | null : null;
        if (!node || until < now || !cell) {
          placed.delete(key);
          continue;
        }
        if (!table || !table.isParentOf(cell)) continue;
        const mine = binding.doc.clientID;
        const first = cell.getChildren().some((block) => {
          if (block.is(node) || !$holds(block)) return false;
          const client = clientOf(block);
          return client !== null && client < mine;
        });
        if (!first) continue;
        const at = $bodyCells(table).findIndex((body) => body.is(cell));
        if (at >= 0) $fillCellsWithMedia(table, null, [node], () => {}, at);
      }
    });
  });
}

/** The selection's anchor: where moss puts a pasted or chosen medium. */
export const selectionAnchorKey = (editor: LexicalEditor): string | null => readIn(editor, () => {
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
 * VideoPastePlugin's seam: a paste of media files into a Sheet's table. Takes the paste (true) when it is one; the
 * selection is held as moss's single-file paste holds it, each file uploads in turn, and they land together.
 */
export function pasteIntoSheet(
  editor: LexicalEditor, event: ClipboardEvent, files: readonly File[],
  hold: () => HeldInsertionPoint | null, upload: (file: File) => Promise<(() => LexicalNode) | null>,
): boolean {
  if (files.length === 0) return false;
  const fill = holdSheetFill(editor, selectionAnchorKey(editor));
  if (!fill) return false;
  const held = hold();
  if (!held) {
    fill.release();
    return false;
  }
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
      fill.commit((node, cell) => {
        if (held.$restore()) $insertAtSelection(node);
        else $putInCell(cell, node);
      });
    } finally {
      held.release();
      fill.release();
    }
  })();
  return true;
}

/** A pick held before the picker opens: where the chosen files go, whatever the selection is when they have uploaded. */
export interface SheetPick {
  /** Lands the chosen files in the order chosen, a failed one as null; false when it is not a Sheet's pick. */
  land<R>(results: readonly (R | null)[], make: (result: R) => LexicalNode): boolean;
  release(): void;
}

/** The slash menu's "From computer" seam, called before the picker opens; null unless the caret is in a Sheet's table. */
export function holdSheetPick(editor: LexicalEditor): SheetPick | null {
  const fill = holdSheetFill(editor, selectionAnchorKey(editor));
  if (!fill) return null;
  const at = readIn(editor, () => $holdInsertionPoint());
  const release = () => {
    at?.release();
    fill.release();
  };
  return {
    release,
    land: (results, make) => {
      for (const result of results) fill.add(result ? () => make(result) : null);
      fill.commit((node, cell) => {
        if (at?.$restore()) $insertAtSelection(node);
        else $putInCell(cell, node);
      });
      release();
      return true;
    },
  };
}
