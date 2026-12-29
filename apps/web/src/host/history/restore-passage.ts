// Restore one removed passage (A§14): an ordinary edit by this person in the live editor, so Cmd+Z undoes it and it
// never overwrites anyone's newer words: the passage is pasted through Moss's own markdown paste at the place it was
// removed from, which its Yjs positions still name. If that place is gone, the nearest surviving place is used: the
// block it sat in, then the line beside it, then the end of the note. The pane scrolls there.
import { $getAnchorAndFocusForUserState, type UserState } from '@lexical/yjs';
import {
  $createParagraphNode, $createRangeSelection, $getNodeByKey, $getRoot, $getSelection, $isRangeSelection, $setSelection, PASTE_COMMAND,
  UNDO_COMMAND, type LexicalEditor, type LexicalNode,
} from 'lexical';
import { createAbsolutePositionFromRelativePosition, createRelativePositionFromJSON, type AbstractType } from 'yjs';
import { bindingOf } from '../collab/binding-registry.ts';
import { $point } from '../collab/undo-caret.ts';

/**
 * The word on every control that puts removed words back. One constant, since the wording is not settled: Moss says
 * "Restored version" for a whole version, and Google Docs says "Restore this version".
 */
export const RESTORE_LABEL = 'Restore';

/** What a passage carries for its way back (packages/sync/src/doc/removals.ts RemovedPassage). */
export interface RestorablePassage {
  markdown: string;
  whole: boolean;
  place: { inline: Record<string, unknown> | null; root: Record<string, unknown> | null };
  context: { before: string; after: string };
}

const editors = new Map<string, LexicalEditor>();

/** The pane's live, bound editor for docId; returns the unregister. */
export function registerLiveEditor(docId: string, editor: LexicalEditor): () => void {
  editors.set(docId, editor);
  return () => {
    if (editors.get(docId) === editor) editors.delete(docId);
  };
}

export const liveEditorOf = (docId: string): LexicalEditor | null => editors.get(docId) ?? null;

/** A markdown line as plain text, to find the block it became. */
const plainOf = (line: string) => line.replace(/^\s*(?:[#>]+|[-*+]|\d+[.)]|- \[[ xX]\])\s*/, '').replace(/[*_~`\[\]]|\(([^)]*)\)/g, '').trim();

/** The root index the passage's text context names: after the line before it, else before the line after it. */
function $indexByContext(passage: RestorablePassage): number | null {
  const children = $getRoot().getChildren();
  const lineBefore = passage.context.before.split('\n').map(plainOf).filter(Boolean).pop();
  const lineAfter = passage.context.after.split('\n').map(plainOf).find(Boolean);
  const texts = children.map((child) => child.getTextContent().trim());
  if (lineBefore) {
    const at = texts.lastIndexOf(lineBefore);
    if (at !== -1) return at + 1;
    const near = texts.findIndex((text) => text.length > 0 && (text.endsWith(lineBefore) || lineBefore.endsWith(text)));
    if (near !== -1) return near + 1;
  }
  if (lineAfter) {
    const at = texts.indexOf(lineAfter);
    if (at !== -1) return at;
  }
  return null;
}

type Placed = { key: string } | null;

/**
 * Puts the selection where passage goes back, inside one update: a collapsed caret in its words' block, or an empty
 * paragraph of its own between blocks for whole lines. Returns the node to scroll to.
 */
function place(editor: LexicalEditor, passage: RestorablePassage): Placed {
  const binding = bindingOf(editor);
  if (!binding) return null;
  const root = binding.root.getSharedType() as unknown as AbstractType<unknown>;
  const resolve = (json: Record<string, unknown> | null) => {
    if (!json) return null;
    try {
      const relative = createRelativePositionFromJSON(json);
      const absolute = createAbsolutePositionFromRelativePosition(relative, binding.doc);
      if (!absolute || absolute.type._item?.deleted) return null;
      return { relative, absolute };
    } catch {
      return null;
    }
  };
  let placed: Placed = null;
  editor.update(() => {
    if (!passage.whole) {
      const at = resolve(passage.place.inline);
      if (at && at.absolute.type !== root) {
        const ends = $getAnchorAndFocusForUserState(binding, { anchorPos: at.relative, focusPos: at.relative } as UserState);
        const point = $point(ends.anchorKey, ends.anchorOffset);
        if (point) {
          const selection = $createRangeSelection();
          selection.anchor.set(...point);
          selection.focus.set(...point);
          $setSelection(selection);
          placed = { key: point[0] };
          return;
        }
      }
    }
    const children = $getRoot().getChildren();
    const at = resolve(passage.place.root);
    let index = at && at.absolute.type === root ? at.absolute.index : $indexByContext(passage);
    if (index === null) index = children.length;
    index = Math.max(0, Math.min(index, children.length));
    const paragraph = $createParagraphNode();
    const next: LexicalNode | undefined = children[index];
    if (next) next.insertBefore(paragraph);
    else $getRoot().append(paragraph);
    paragraph.select();
    placed = { key: paragraph.getKey() };
  }, { discrete: true });
  return placed;
}

/** The top-level element holding key, to scroll to. */
function blockElement(editor: LexicalEditor, key: string): HTMLElement | null {
  let element: HTMLElement | null = null;
  editor.getEditorState().read(() => {
    let node = $getNodeByKey(key);
    while (node && node.getParent() && node.getParent() !== $getRoot()) node = node.getParent();
    if (node) element = editor.getElementByKey(node.getKey());
  });
  return element;
}

/**
 * Pastes passage back into editor where it was, as Moss pastes markdown. True once it is in; false when there is no
 * bound editor to write through.
 */
export function restorePassage(editor: LexicalEditor, passage: RestorablePassage): boolean {
  if (!editor.isEditable() || !bindingOf(editor)) return false;
  const placed = place(editor, passage) as Placed;
  if (!placed) return false;
  const data = new DataTransfer();
  data.setData('text/markdown', passage.markdown);
  data.setData('text/plain', passage.markdown);
  editor.dispatchCommand(PASTE_COMMAND, new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  // A whole-lines paste into the empty paragraph made for it can leave the paragraph behind, empty: it goes, in the
  // same undo step (one capture window).
  let landed = placed.key;
  editor.update(() => {
    const made = $getNodeByKey(placed.key);
    const selection = $getSelection();
    if ($isRangeSelection(selection)) landed = selection.anchor.key;
    if (passage.whole && made && made.isAttached() && made.getTextContent() === '' && made.getParent()?.getChildrenSize() !== 1) {
      const sibling = made.getPreviousSibling() ?? made.getNextSibling();
      if (landed === made.getKey() && sibling) landed = sibling.getKey();
      made.remove();
    }
  }, { discrete: true });
  blockElement(editor, landed)?.scrollIntoView({ block: 'center' });
  return true;
}

/** Undoes this person's last step in editor: the pill's Undo after a restore. */
export function undoIn(editor: LexicalEditor): void {
  editor.dispatchCommand(UNDO_COMMAND, undefined);
}
