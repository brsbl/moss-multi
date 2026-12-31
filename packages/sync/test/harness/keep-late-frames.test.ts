// T9.57 (docs/ARCHITECTURE.md §10.12, late frames): words that arrive for a block the server has already collected
// would be stored as empty placeholders, so they are refused out loud (write-refused 'unresolved', 4409) and the
// window offers them back; that holds for the very first key typed into an empty line. A frame that only names what
// the doc already holds is never refused.
import { $createParagraphNode, $createTextNode, $getRoot, $isParagraphNode, type LexicalNode, type ParagraphNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { CLOSE } from '@moss-multi/protocol/sync';
import { openDoc, start, syncFrame, type Opened } from './do-harness.ts';
import { ADA, BEN, edit, Pane, refusals, removeHolding, typeAfter } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const LINES = 'One.\n\nTwo is here.\n\nThree.\n';

async function note(markdown = LINES): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown });
  return opened;
}

async function panes(opened: Opened): Promise<[Pane, Pane]> {
  const ada = await Pane.open(opened, ADA, 'ada-window-01');
  const ben = await Pane.open(opened, BEN, 'ben-window-01');
  onTestFinished(() => {
    ada.doc.destroy();
    ben.doc.destroy();
  });
  return [ada, ben];
}

const isEmptyLine = (node: LexicalNode): node is ParagraphNode => $isParagraphNode(node) && node.getTextContent() === '';

describe('late frames', () => {
  it('words typed into a block that was collected meanwhile are refused out loud with unresolved (4409), and the note takes none of them', async () => {
    const opened = await note();
    const [ada, ben] = await panes(opened);
    // Ben's window closes cleanly, so Ada is alone in the note when she removes the line; it is collected once her
    // window ends too (until then her undo may put it back).
    await ben.socket.drop(1000);
    typeAfter(ben.editor, 'Two is here.', ' LATE WORDS');
    ben.lexical.flush();
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    await ada.socket.drop(1000);
    expect(await opened.dobj.exportMarkdown()).not.toContain('Two is here.');
    const before = Y.encodeStateVector(opened.dobj.document);
    // Ben comes back: his answer to the server's step 1 carries the words typed while he was away.
    await ben.attach();
    expect(refusals(ben.socket)).toContainEqual({ t: 'write-refused', reason: 'unresolved' });
    expect(ben.socket.closed?.code).toBe(CLOSE.writeRefused);
    expect(Y.encodeStateVector(opened.dobj.document), 'nothing of the frame is stored').toEqual(before);
    expect(await opened.dobj.exportMarkdown()).not.toContain('LATE');
  });

  it('the very first key typed into an empty line is refused the same way once the line is collected', async () => {
    const opened = await note();
    const [ada, ben] = await panes(opened);
    edit(ada.editor, () => {
      $getRoot().getFirstChildOrThrow().insertAfter($createParagraphNode());
    });
    await ada.sync();
    await ben.sync();
    expect(ben.editor.getEditorState().read(() => $getRoot().getChildren().some(isEmptyLine)), 'Ben holds the empty line').toBe(true);
    await ben.socket.drop(1000);
    edit(ben.editor, () => {
      const empty = $getRoot().getChildren().find(isEmptyLine);
      if (!empty) throw new Error('no empty line');
      empty.append($createTextNode('k'));
    });
    ben.lexical.flush();
    edit(ada.editor, () => {
      $getRoot().getChildren().find(isEmptyLine)?.remove();
    });
    await ada.sync();
    await ada.socket.drop(1000);
    const before = Y.encodeStateVector(opened.dobj.document);
    await ben.attach();
    expect(refusals(ben.socket)).toContainEqual({ t: 'write-refused', reason: 'unresolved' });
    expect(ben.socket.closed?.code).toBe(CLOSE.writeRefused);
    expect(Y.encodeStateVector(opened.dobj.document)).toEqual(before);
  });

  it('a frame that only names what the doc holds is never refused, even when it names a collected block', async () => {
    const opened = await note();
    const [ada, ben] = await panes(opened);
    // Ben types into the line and the server takes it; the frames are kept to send again.
    typeAfter(ben.editor, 'Two is here.', ' EARLY');
    ben.lexical.flush();
    const early = ben.socket.drain();
    for (const frame of early) await ben.socket.deliver(frame);
    await ben.down();
    await ada.down();
    await ben.socket.drop(1000);
    removeHolding(ada.editor, 'Two is here.');
    ada.lexical.flush();
    const removal = ada.socket.drain();
    for (const frame of removal) await ada.socket.deliver(frame);
    await ada.down();
    // Ada's window ends, so the line is collected; she comes back in a new session.
    await ada.socket.drop(1000);
    await ada.attach();
    expect(await opened.dobj.exportMarkdown()).not.toContain('EARLY');
    // Ben's reconnect, his earlier frames again, his whole state as a step 2, and Ada's removal again.
    await ben.attach();
    for (const frame of early) await ben.socket.deliver(frame);
    await ben.socket.deliver(syncFrame(1, Y.encodeStateAsUpdate(ben.doc)));
    for (const frame of removal) await ada.socket.deliver(frame);
    await ben.socket.pump();
    await ada.socket.pump();
    expect(refusals(ben.socket), 'Ben is not refused').toEqual([]);
    expect(refusals(ada.socket), 'Ada is not refused').toEqual([]);
    expect(ben.socket.closed).toBeNull();
    expect(ada.socket.closed).toBeNull();
    // And a word typed into a live line next to the collected one lands.
    typeAfter(ben.editor, 'Three.', ' FRESH');
    await ben.sync();
    expect(refusals(ben.socket)).toEqual([]);
    expect(await opened.dobj.exportMarkdown()).toContain('FRESH');
  });
});
