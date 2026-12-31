// The line under the caret stays a line (T9.57, repair 4). A block kept for someone's words lives only while it holds
// words nobody removed: whoever empties it, by typing or by an undo or redo, makes its Yjs type die for everyone, while
// that person's editor still shows the line with the caret in it. Their next key would go into a type that is gone.
// So after each such write, a Lexical block that was on screen, empty, whose type died is put back as a new, empty
// block of the same kind in the same place, with the caret where it was: an empty line, as an ordinary line would be.
//
// The type dies in the patch's follow-up transaction (marked _localDeaths), which is not local, so the binding takes
// the block off screen in it. What to put back is read before the binding's observers run. Only such a block, which the
// patch marks as died here, qualifies: a line her own undo or delete takes away dies in her own write, and goes.
import type { Binding } from '@lexical/yjs';
import {
  $getNodeByKey, $getSelection, $isElementNode, $isRangeSelection, $parseSerializedNode, type LexicalEditor, type SerializedLexicalNode,
} from 'lexical';
import { Item, type AbstractType, type Transaction } from 'yjs';

/** The patched yjs's Item.info bit on a block this copy's own change ended (keep-rule.ts), read here directly. */
const DIED_HERE_BIT = 32;

interface CollabLike { getSharedType?(): AbstractType<unknown> | null }

/** The keys of Lexical blocks on screen whose Yjs type died in the transaction, emptied by this copy while kept. */
export function strandedKeys(binding: Binding, transaction: Transaction): string[] {
  if (transaction.deleteSet.clients.size === 0) return [];
  const keys: string[] = [];
  for (const [key, collab] of binding.collabNodeMap) {
    const item = (collab as unknown as CollabLike).getSharedType?.()?._item;
    if (!(item instanceof Item) || !item.deleted || (item.info & DIED_HERE_BIT) === 0) continue;
    const ranges = transaction.deleteSet.clients.get(item.id.client);
    if (ranges?.some(({ clock, len }) => item.id.clock >= clock && item.id.clock < clock + len)) keys.push(key);
  }
  return keys;
}

/** An emptied block as it was on screen: what it was and where. */
interface Stranded {
  key: string;
  json: SerializedLexicalNode;
  parent: string;
  before: string | null;
  after: string | null;
  here: boolean;
}

/** The patch's follow-up to this copy's own write, in which the kept blocks it emptied die. */
const ownDeaths = (transaction: Transaction) => (transaction as unknown as { _localDeaths?: boolean })._localDeaths === true;

function strandedOf(editor: LexicalEditor, keys: string[]): Stranded[] {
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    const found: Stranded[] = [];
    for (const key of keys) {
      const node = $getNodeByKey(key);
      const parent = node?.getParent();
      if (!$isElementNode(node) || !parent || node.getTextContentSize() > 0) continue;
      const here = $isRangeSelection(selection) && selection.anchor.getNode().getTopLevelElement()?.getKey() === node.getTopLevelElement()?.getKey()
        && (selection.anchor.getNode().getKey() === key || node.isParentOf(selection.anchor.getNode()));
      found.push({
        key,
        json: { ...node.exportJSON(), children: [] } as SerializedLexicalNode,
        parent: parent.getKey(),
        before: node.getPreviousSibling()?.getKey() ?? null,
        after: node.getNextSibling()?.getKey() ?? null,
        here,
      });
    }
    return found;
  });
}

/** Watches the binding's own writes; returns the stop. */
export function keepLinesUnderCaret(editor: LexicalEditor, binding: Binding): () => void {
  const doc = binding.doc;
  const due = new WeakMap<Transaction, Stranded[]>();
  const before = (transaction: Transaction) => {
    if (!ownDeaths(transaction)) return;
    const keys = strandedKeys(binding, transaction);
    if (!keys.length) return;
    const stranded = strandedOf(editor, keys);
    if (stranded.length) due.set(transaction, stranded);
  };
  const after = (transaction: Transaction) => {
    const stranded = due.get(transaction);
    if (!stranded) return;
    // Queued after the binding's observers, so the binding's own update is committed first; this one is written to
    // Yjs like any other.
    queueMicrotask(() => {
      // The binding has dropped the dead block from its tree; the screen may still show it. Take it off the screen
      // without writing (as the binding's own changes are), so the two agree, then put the new block in like any edit.
      editor.update(() => {
        for (const line of stranded) if (!binding.collabNodeMap.has(line.key)) $getNodeByKey(line.key)?.remove();
      }, { tag: 'collaboration', discrete: true });
      editor.update(() => {
        for (const line of stranded) $getNodeByKey(line.key)?.remove();
        put(stranded);
      }, { tag: 'collaboration-kept-line', discrete: true });
    });
  };
  doc.on('beforeObserverCalls', before);
  doc.on('afterTransaction', after);
  return () => {
    doc.off('beforeObserverCalls', before);
    doc.off('afterTransaction', after);
  };
}

function put(stranded: Stranded[]): void {
  for (const line of stranded) {
    const fresh = $parseSerializedNode(line.json);
    const prev = line.before ? $getNodeByKey(line.before) : null;
    const next = line.after ? $getNodeByKey(line.after) : null;
    const parent = $getNodeByKey(line.parent);
    if (prev?.isAttached() && prev.getParent()?.getKey() === line.parent) prev.insertAfter(fresh);
    else if (next?.isAttached() && next.getParent()?.getKey() === line.parent) next.insertBefore(fresh);
    else if ($isElementNode(parent) && parent.isAttached()) parent.append(fresh);
    else continue;
    if (line.here && $isElementNode(fresh)) fresh.selectStart();
  }
}
