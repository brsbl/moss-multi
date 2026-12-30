// Undo near the structure limit, alone, on m9: whether m9 admits her Cmd+Z of a large removal. The same steps as
// keep-receipts.test.ts "undo near the structure limit, alone", for what "never worse than m9" means there.
import { $getRoot } from 'lexical';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { DocDO, type DocLimits } from '../../src/doc-do.ts';
import { Backing, openDoc, start, type Opened } from './do-harness.ts';
import { ADA, edit, Pane, refusals } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const structsOf = (doc: Y.Doc): number => [...doc.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);
const PASSAGE = Array.from({ length: 120 }, (_, i) => 'Passage line ' + i + ' with a few words.').join('\n\n');
const NOTE = 'Keep this first.\n\n' + PASSAGE + '\n\nKeep this last.\n';

for (const room of [8, 2, 0]) {
  it('m9: alone, cap = structs + ' + room + ', she removes the passage and presses Cmd+Z', async () => {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const opened: Opened = await start(openDoc(new Backing(), Capped as never));
    await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown: NOTE });
    const ada = await Pane.open(opened, ADA, 'ada-window-01');
    onTestFinished(() => ada.doc.destroy());
    const undo = new Y.UndoManager(ada.doc.get('root', Y.XmlText), { trackedOrigins: new Set([ada.lexical.binding]), captureTimeout: 0 });
    const before = await opened.dobj.exportMarkdown();
    const s0 = structsOf(opened.dobj.document);
    limits.structCap = s0 + room;
    edit(ada.editor, () => {
      for (const line of $getRoot().getChildren().slice(1, -1)) line.remove();
    });
    await ada.sync();
    const s1 = structsOf(opened.dobj.document);
    vi.advanceTimersByTime(1_000);
    undo.undo();
    await ada.sync();
    const s2 = structsOf(opened.dobj.document);
    const md = await opened.dobj.exportMarkdown();
    console.log('M9-CAP room ' + room + ': structs ' + s0 + ' -> ' + s1 + ' after the removal -> ' + s2 + ' after Cmd+Z; refusals ' + JSON.stringify(refusals(ada.socket)) + '; restored ' + (md === before));
    expect(refusals(ada.socket), 'm9 admits her undo').toEqual([]);
  });
}

it('m9: alone, she removes the passage and presses Cmd+Z, uncapped and then with a cap of exactly what that needs', async () => {
  async function run(cap: number | null) {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const opened: Opened = await start(openDoc(new Backing(), Capped as never));
    await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown: NOTE });
    const ada = await Pane.open(opened, ADA, 'ada-window-01');
    onTestFinished(() => ada.doc.destroy());
    const undo = new Y.UndoManager(ada.doc.get('root', Y.XmlText), { trackedOrigins: new Set([ada.lexical.binding]), captureTimeout: 0 });
    const before = await opened.dobj.exportMarkdown();
    if (cap !== null) limits.structCap = cap;
    edit(ada.editor, () => {
      for (const line of $getRoot().getChildren().slice(1, -1)) line.remove();
    });
    await ada.sync();
    vi.advanceTimersByTime(1_000);
    undo.undo();
    await ada.sync();
    return { needs: structsOf(opened.dobj.document), refused: refusals(ada.socket), restored: (await opened.dobj.exportMarkdown()) === before };
  }
  const open = await run(null);
  const capped = await run(open.needs);
  console.log('M9-CAP uncapped: needs ' + open.needs + ', restored ' + open.restored + '; capped at ' + open.needs + ': refusals ' + JSON.stringify(capped.refused) + ', restored ' + capped.restored);
  expect(capped.refused).toEqual([]);
  expect(capped.restored).toBe(true);
});
