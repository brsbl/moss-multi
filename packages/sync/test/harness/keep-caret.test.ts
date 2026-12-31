// The line under the caret stays a line (T9.57, apps/web/src/host/collab/kept-caret.ts): Ada removed a line while
// Ben's words in it were on their way, so it came back holding only his words. She empties it with her caret in it;
// her next key lands in a line in the same place, on every copy.
import { $createParagraphNode, $getRoot, $getSelection, $isRangeSelection, type ElementNode, type LexicalEditor } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { keepLinesUnderCaret } from '../../../../apps/web/src/host/collab/kept-caret.ts';
import { edit, removeHolding, room, settle, typeAfter } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const lines = (editor: LexicalEditor) => editor.getEditorState().read(() => $getRoot().getChildren().map((node) => node.getTextContent()));

describe('the caret on a kept line', () => {
  it('stays on the line she empties, and her next key lands in it, in place', async () => {
    const { opened, ada, ben } = await room('One.\n\nTwo is here.\n\nThree.\n');
    const stop = keepLinesUnderCaret(ada.editor, ada.binding);
    typeAfter(ben.editor, 'Two is here.', ' BEN');
    await ben.settle();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    await ben.up();
    await settle(ada, ben);
    expect(lines(ada.editor), 'the line comes back holding his words').toEqual(['One.', ' BEN', 'Three.']);
    // She puts her caret in it and deletes his words.
    edit(ada.editor, () => {
      const line = $getRoot().getChildAtIndex<ElementNode>(1)!;
      line.select(0, line.getChildrenSize());
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.removeText();
    });
    await vi.advanceTimersByTimeAsync(0);
    edit(ada.editor, () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText('x');
    });
    await vi.advanceTimersByTimeAsync(0);
    await settle(ada, ben);
    expect(lines(ada.editor), 'her key lands in a line in the same place').toEqual(['One.', 'x', 'Three.']);
    expect(await opened.dobj.exportMarkdown(), 'on the server').toBe('One.\n\nx\n\nThree.');
    expect(lines(ben.editor), 'and on his copy').toEqual(['One.', 'x', 'Three.']);
    stop();
  });

  it('after the note was opened again, the line she empties still stays, and her next key lands in it', async () => {
    const { opened, ada, ben } = await room('One.\n\nTwo is here.\n\nThree.\n');
    typeAfter(ben.editor, 'Two is here.', ' BEN');
    await ben.settle();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    await ben.up();
    await settle(ada, ben);
    // The editor is mounted again over the note, after the line was kept.
    const stop = keepLinesUnderCaret(ada.editor, ada.binding);
    edit(ada.editor, () => {
      const line = $getRoot().getChildAtIndex<ElementNode>(1)!;
      line.select(0, line.getChildrenSize());
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.removeText();
    });
    await vi.advanceTimersByTimeAsync(0);
    edit(ada.editor, () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText('x');
    });
    await vi.advanceTimersByTimeAsync(0);
    await settle(ada, ben);
    expect(lines(ada.editor), 'her key lands in a line in the same place').toEqual(['One.', 'x', 'Three.']);
    expect(await opened.dobj.exportMarkdown(), 'on the server').toBe('One.\n\nx\n\nThree.');
    stop();
  });

  it('a line her own Cmd+Z takes away goes, on every copy', async () => {
    const { opened, ada, ben } = await room('One.\n\nThree.\n');
    const stop = keepLinesUnderCaret(ada.editor, ada.binding);
    // A new line, then a word in it: two steps.
    edit(ada.editor, () => {
      const line = $createParagraphNode();
      $getRoot().getFirstChildOrThrow().insertAfter(line);
      line.selectEnd();
    });
    await settle(ada, ben);
    ada.undo.stopCapturing();
    edit(ada.editor, () => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) selection.insertText('Her line.');
    });
    await settle(ada, ben);
    expect(lines(ada.editor)).toEqual(['One.', 'Her line.', 'Three.']);
    for (let i = 0; i < 2 && lines(ada.editor).length > 2; i += 1) {
      ada.undo.undo();
      await vi.advanceTimersByTimeAsync(0);
      await settle(ada, ben);
    }
    expect(lines(ada.editor), 'her line is gone').toEqual(['One.', 'Three.']);
    expect(await opened.dobj.exportMarkdown(), 'on the server').toBe('One.\n\nThree.');
    expect(lines(ben.editor), 'and on his copy').toEqual(['One.', 'Three.']);
    stop();
  });
});
