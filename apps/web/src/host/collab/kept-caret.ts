// The line under the caret stays a line (T9.57, repair 4). A block kept for someone's words lives only while it holds
// words nobody removed: whoever empties it, by typing or by an undo or redo, makes its Yjs type die for everyone, while
// that person's editor still shows the line with the caret in it. Their next key would go into a type that is gone.
// So after each local write, a Lexical block still on screen whose type died is put back as a new, empty block of the
// same kind in the same place, with the caret where it was: an empty line, as an ordinary line would be.
import type { Binding } from '@lexical/yjs';
import { $copyNode, $getNodeByKey, $getSelection, $isElementNode, $isRangeSelection, type LexicalEditor } from 'lexical';
import { Item, type AbstractType, type Transaction } from 'yjs';

interface CollabLike { getSharedType?(): AbstractType<unknown> | null }

/** The keys of Lexical blocks on screen whose Yjs type died in the transaction. */
export function strandedKeys(binding: Binding, transaction: Transaction): string[] {
  if (transaction.deleteSet.clients.size === 0) return [];
  const keys: string[] = [];
  for (const [key, collab] of binding.collabNodeMap) {
    const item = (collab as unknown as CollabLike).getSharedType?.()?._item;
    if (!(item instanceof Item) || !item.deleted) continue;
    const ranges = transaction.deleteSet.clients.get(item.id.client);
    if (ranges?.some(({ clock, len }) => item.id.clock >= clock && item.id.clock < clock + len)) keys.push(key);
  }
  return keys;
}

/** Watches the binding's own writes; returns the stop. */
export function keepLinesUnderCaret(editor: LexicalEditor, binding: Binding): () => void {
  const doc = binding.doc;
  const after = (transaction: Transaction) => {
    if (!transaction.local) return;
    const keys = strandedKeys(binding, transaction);
    if (!keys.length) return;
    // In an update of its own, after the binding's: the binding writes the new block like any other.
    queueMicrotask(() => editor.update(() => {
      const selection = $getSelection();
      for (const key of keys) {
        const node = $getNodeByKey(key);
        if (!$isElementNode(node) || !node.isAttached() || node.getTextContentSize() > 0) continue;
        const here = $isRangeSelection(selection) && selection.anchor.getNode().getTopLevelElement()?.getKey() === key;
        const fresh = $copyNode(node);
        node.replace(fresh);
        if (here) fresh.selectStart();
      }
    }, { tag: 'collaboration-kept-line' }));
  };
  doc.on('afterTransaction', after);
  return () => doc.off('afterTransaction', after);
}
