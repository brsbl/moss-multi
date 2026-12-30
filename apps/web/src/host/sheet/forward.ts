// A peer's column move recreates the moved cells (move.ts); words this client typed into one of them that the mover had
// not seen are in the deleted cell, and would be lost. When a peer's transaction deletes a table cell that holds this
// client's words, the cell's blocks are read before the deletion is applied to the editor, and once it is, the
// words the move's state vector did not cover go back into the cell where the column went, at the same place in its
// text. Each client puts back only its own words, so none is doubled; a delete that is no move puts back nothing.
import type { Binding } from '@lexical/yjs';
import { $isTableCellNode, $isTableNode, $isTableRowNode, type TableCellNode } from '@lexical/table';
import {
  $createParagraphNode, $createTextNode, $getNodeByKey, $getSelection, $getState, $isElementNode, $isRangeSelection,
  type ElementNode, type LexicalEditor, type LexicalNode, type TextNode,
} from 'lexical';
import * as Y from 'yjs';
import { shiftOffset } from '../media/held-insertion.ts';
import { columnMovesState, movedColumn, type ColumnMove } from './move.ts';
import { readIn } from './table.ts';

/** A run of characters in one Yjs item, from its first clock. */
interface Run { text: string; client: number; clock: number }
/** A top-level block of a cell: its item and its text, in order. */
interface Block { client: number; clock: number; runs: Run[] }
/** A deleted cell that held this client's words, where it was. */
interface Lost { tableKey: string; rowKey: string; column: number; known: Set<string>; blocks: Block[]; caret: boolean }

export const FORWARD_TAG = 'moss-column-forward';

type CollabType = Y.XmlText & { _collabNode?: { _type?: string; _key?: string } };

/** Live before `transaction`: not deleted, or deleted by it. */
const liveBefore = (item: Y.Item, transaction: Y.Transaction): boolean => !item.deleted || Y.isDeleted(transaction.deleteSet, item.id);

function runsOf(type: Y.XmlText, transaction: Y.Transaction, out: Run[] = []): Run[] {
  for (let item = type._start; item; item = item.right) {
    if (!liveBefore(item, transaction)) continue;
    if (item.content instanceof Y.ContentString) out.push({ text: item.content.str, client: item.id.client, clock: item.id.clock });
    else if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) runsOf(item.content.type, transaction, out);
  }
  return out;
}

function blocksOf(cell: Y.XmlText, transaction: Y.Transaction): Block[] {
  const blocks: Block[] = [];
  for (let item = cell._start; item; item = item.right) {
    if (!liveBefore(item, transaction)) continue;
    if (item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText) {
      blocks.push({ client: item.id.client, clock: item.id.clock, runs: runsOf(item.content.type, transaction) });
    }
  }
  return blocks;
}

const seenBy = (move: ColumnMove, client: number): number => move.seen[String(client)] ?? 0;

/** Inserts `text` at `offset` of an element's text, in the text node there, or as a new one. */
function $insertText(element: ElementNode, offset: number, text: string): TextNode {
  let at = 0;
  const leaves = element.getAllTextNodes();
  for (const leaf of leaves) {
    const size = leaf.getTextContentSize();
    if (offset <= at + size) {
      leaf.spliceText(offset - at, 0, text);
      return leaf;
    }
    at += size;
  }
  const last = leaves[leaves.length - 1];
  if (last) {
    last.spliceText(last.getTextContentSize(), 0, text);
    return last;
  }
  const leaf = $createTextNode(text);
  element.append(leaf);
  return leaf;
}

/** The text node and offset at `offset` of an element's text. */
function $pointAt(element: ElementNode, offset: number): { node: TextNode; end: number } | null {
  let at = 0;
  for (const leaf of element.getAllTextNodes()) {
    const size = leaf.getTextContentSize();
    if (offset <= at + size) return { node: leaf, end: offset - at };
    at += size;
  }
  return null;
}

/** Puts the words of `blocks` that `move` had not seen and `me` typed into `cell`. Returns the last text written. */
function $putBack(cell: TableCellNode, blocks: Block[], move: ColumnMove, me: number): { node: TextNode; end: number } | null {
  const children = cell.getChildren();
  let index = -1;
  let after: LexicalNode | null = null;
  let last: { node: TextNode; end: number } | null = null;
  for (const block of blocks) {
    let base = '';
    const inserts: { at: number; text: string }[] = [];
    for (const run of block.runs) {
      const seen = Math.max(0, Math.min(run.text.length, seenBy(move, run.client) - run.clock));
      base += run.text.slice(0, seen);
      if (run.client !== me || seen === run.text.length) continue;
      const text = run.text.slice(seen);
      const previous = inserts[inserts.length - 1];
      if (previous && previous.at === base.length) previous.text += text;
      else inserts.push({ at: base.length, text });
    }
    const blockSeen = block.clock < seenBy(move, block.client);
    const target = blockSeen ? children[(index += 1)] : undefined;
    if (target) after = target;
    if (inserts.length === 0) continue;
    if (target && $isElementNode(target)) {
      const now = target.getTextContent();
      const places = inserts.map((insert) => shiftOffset(base, now, insert.at));
      for (let at = inserts.length - 1; at >= 0; at -= 1) $insertText(target, places[at]!, inserts[at]!.text);
      const written = inserts.reduce((sum, insert) => sum + insert.text.length, 0);
      last = $pointAt(target, places[places.length - 1]! + written);
      continue;
    }
    // A block the mover never saw (a new line typed in the cell), or one it no longer has: a paragraph of its own.
    const paragraph = $createParagraphNode();
    const node = $createTextNode(inserts.map((insert) => insert.text).join(''));
    paragraph.append(node);
    if (after) after.insertAfter(paragraph);
    else if (cell.getFirstChild()) cell.getFirstChild()!.insertBefore(paragraph);
    else cell.append(paragraph);
    after = paragraph;
    last = { node, end: node.getTextContentSize() };
  }
  return last;
}

/** Puts this client's words back after a peer's column move; see the header. */
export function bindColumnForwarding(editor: LexicalEditor, binding: Binding): () => void {
  const doc = binding.doc;
  const pending: Lost[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    timer = null;
    const work = pending.splice(0);
    if (work.length === 0) return;
    editor.update(() => {
      const me = doc.clientID;
      let caret: { node: TextNode; end: number } | null = null;
      for (const lost of work) {
        const table = $getNodeByKey(lost.tableKey);
        const row = $getNodeByKey(lost.rowKey);
        if (!$isTableNode(table) || !$isTableRowNode(row) || !row.isAttached() || !table.isParentOf(row)) continue;
        const fresh = $getState(table, columnMovesState).filter((move) => !lost.known.has(move.id));
        if (fresh.length === 0) continue; // the cell was deleted, not moved
        let column = lost.column;
        for (const move of fresh) column = movedColumn(column, move.from, move.to);
        const cell = row.getChildAtIndex(column);
        if (!$isTableCellNode(cell)) continue;
        const put = $putBack(cell, lost.blocks, fresh[0]!, me);
        if (put && lost.caret) caret = put;
      }
      const selection = $getSelection();
      if (caret && (!$isRangeSelection(selection) || !selection.anchor.getNode().isAttached())) caret.node.select(caret.end, caret.end);
    }, { tag: FORWARD_TAG });
  };

  const before = (transaction: Y.Transaction) => {
    if (transaction.local) return;
    const cells: { type: Y.XmlText; key: string }[] = [];
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentType)) return;
      const type = struct.content.type as CollabType;
      const collab = type._collabNode;
      if (collab?._type === 'tablecell' && collab._key) cells.push({ type, key: collab._key });
    });
    if (cells.length === 0) return;
    const me = doc.clientID;
    const lost = readIn(editor, () => {
      const selection = $getSelection();
      const caretAt = $isRangeSelection(selection) ? selection.anchor.getNode() : null;
      return cells.flatMap(({ type, key }): Lost[] => {
        const cell = $getNodeByKey(key);
        const row = cell?.getParent();
        const table = row?.getParent();
        if (!$isTableCellNode(cell) || !$isTableRowNode(row) || !$isTableNode(table)) return [];
        const blocks = blocksOf(type, transaction);
        if (!blocks.some((block) => block.runs.some((run) => run.client === me))) return [];
        const known = new Set($getState(table, columnMovesState).map((move) => move.id));
        const caret = !!caretAt && (caretAt.is(cell) || cell.isParentOf(caretAt));
        return [{ tableKey: table.getKey(), rowKey: row.getKey(), column: cell.getIndexWithinParent(), known, blocks, caret }];
      });
    });
    if (lost.length === 0) return;
    pending.push(...lost);
    timer ??= setTimeout(flush, 0);
  };

  doc.on('beforeObserverCalls', before);
  return () => {
    doc.off('beforeObserverCalls', before);
    if (timer !== null) clearTimeout(timer);
    pending.length = 0;
  };
}
