// A note whose last block is a table, a Sheet's board most often, has no line under it to go on in. A click or tap
// in the empty space under it, or the end-of-note key (Ctrl+End, or Cmd+ArrowDown on a Mac), puts the caret past the
// table at the note's end, where an ArrowDown out of the table's last row also leaves it: the next key she types starts
// a line there. Nothing is written until she types. While the caret waits there, the editor shows it on an empty
// line under the table (styles.css, LINE_BELOW_ATTR).
import { useLexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import { $isTableNode } from '@lexical/table';
import { $addUpdateTag, $getRoot, $getSelection, $isRangeSelection, COMMAND_PRIORITY_HIGH, KEY_DOWN_COMMAND, SKIP_SCROLL_INTO_VIEW_TAG, type LexicalEditor } from 'lexical';
import { useEffect } from 'react';

export const LINE_BELOW_ATTR = 'data-line-below';

const $lastIsTable = (): boolean => $isTableNode($getRoot().getLastChild());

/** Whether the caret waits at the note's end, past its last table. */
function $atLineBelow(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed() || selection.anchor.type !== 'element') return false;
  const root = $getRoot();
  return selection.anchor.key === root.getKey() && selection.anchor.offset === root.getChildrenSize() && $lastIsTable();
}

/** Puts the caret past the note's last table; false when the note does not end with one. */
export function placeLineBelow(editor: LexicalEditor): boolean {
  let placed = false;
  editor.update(() => {
    if (!$lastIsTable()) return;
    $addUpdateTag(SKIP_SCROLL_INTO_VIEW_TAG);
    const end = $getRoot().getChildrenSize();
    $getRoot().select(end, end);
    placed = true;
  }, { discrete: true });
  if (placed) editor.getRootElement()?.focus({ preventScroll: true });
  return placed;
}

/** A click or tap at `clientY`: under the note's last block, when that block is a table, the caret goes past it. */
export function placeLineBelowAt(editor: LexicalEditor, clientY: number): boolean {
  const key = editor.getEditorState().read(() => {
    const last = $getRoot().getLastChild();
    return $isTableNode(last) ? last.getKey() : null;
  });
  const table = key ? editor.getElementByKey(key) : null;
  if (!table || clientY <= table.getBoundingClientRect().bottom) return false;
  return placeLineBelow(editor);
}

const isEndOfNote = (event: KeyboardEvent): boolean =>
  !event.shiftKey && !event.altKey && ((event.ctrlKey && event.key === 'End') || (event.metaKey && event.key === 'ArrowDown'));

export function LineBelowPlugin(): null {
  const [editor] = useLexicalComposerContext();
  useEffect(() => {
    const mark = (): void => {
      const root = editor.getRootElement();
      root?.toggleAttribute(LINE_BELOW_ATTR, root === document.activeElement && editor.getEditorState().read($atLineBelow));
    };
    const unmark = (): void => {
      editor.getRootElement()?.removeAttribute(LINE_BELOW_ATTR);
    };
    const stopRoot = editor.registerRootListener((root, previous) => {
      previous?.removeAttribute(LINE_BELOW_ATTR);
      previous?.removeEventListener('focusin', mark);
      previous?.removeEventListener('focusout', unmark);
      root?.addEventListener('focusin', mark);
      root?.addEventListener('focusout', unmark);
    });
    const stopUpdate = editor.registerUpdateListener(mark);
    const stopKey = editor.registerCommand(KEY_DOWN_COMMAND, (event) => {
      if (!isEndOfNote(event) || !placeLineBelow(editor)) return false;
      event.preventDefault();
      return true;
    }, COMMAND_PRIORITY_HIGH);
    return () => {
      stopKey();
      stopUpdate();
      stopRoot();
      unmark();
    };
  }, [editor]);
  return null;
}
