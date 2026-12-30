// The deleter's undo on m9, then late words: the same sequences as keep-undo-late.test.ts rows U3, run on m9's code.
// Each logs the final note; the assertion is the requirement (his words present once), so a loss shows as a failure.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { openDoc, start, type Opened } from './do-harness.ts';
import { ADA, BEN, Pane, removeHolding, typeAfter, type Unit } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const SHAPES: { name: string; markdown: string; needle: string; unit: Unit }[] = [
  { name: 'a paragraph', markdown: 'Intro line.\n\nAlpha line here.\n\nOutro line.\n', needle: 'Alpha line here.', unit: 'line' },
  { name: 'a list item', markdown: 'Intro line.\n\n- Gamma item\n- Alpha line here.\n- Epsilon item\n\nOutro line.\n', needle: 'Alpha line here.', unit: 'list item' },
];
const LATE = ' BENLATE';

async function note(markdown: string): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown });
  return opened;
}
async function pane(opened: Opened, who: typeof ADA, window: string): Promise<Pane> {
  const made = await Pane.open(opened, who, window);
  onTestFinished(() => made.doc.destroy());
  return made;
}
function undoOf(at: Pane): Y.UndoManager {
  const undo = new Y.UndoManager(at.doc.get('root', Y.XmlText), { trackedOrigins: new Set([at.lexical.binding]), captureTimeout: 0 });
  onTestFinished(() => undo.destroy());
  return undo;
}
const count = (text: string, part: string): number => text.split(part).length - 1;

async function finalNote(opened: Opened, label: string, ...panes: Pane[]): Promise<string> {
  for (let round = 0; round < 3; round += 1) for (const at of panes) await at.sync();
  const md = await opened.dobj.exportMarkdown();
  console.log('M9-UNDO ' + label + ':\n' + md + '\nM9-UNDO-END ' + label + ' BENLATE x' + count(md, 'BENLATE') + ', Alpha x' + count(md, 'Alpha line here.'));
  return md;
}

for (const shape of SHAPES) {
  describe('m9, ' + shape.name, () => {
    it('a co-editor offline with unsent words reconnects after her delete and undo', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const ben = await pane(opened, BEN, 'ben-window-01');
      await ben.socket.drop(1006);
      typeAfter(ben.editor, shape.needle, LATE);
      ben.lexical.flush();
      const undo = undoOf(ada);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      undo.undo();
      await ada.sync();
      await ben.attach();
      const md = await finalNote(opened, shape.name + ' co-editor offline', ada, ben);
      expect(count(md, 'BENLATE'), 'his words, once').toBe(1);
    });

    it('her own other window, offline with unsent words, reconnects after her delete and undo', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const phone = await pane(opened, ADA, 'ada-window-02');
      await phone.socket.drop(1006);
      typeAfter(phone.editor, shape.needle, LATE);
      phone.lexical.flush();
      const undo = undoOf(ada);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      undo.undo();
      await ada.sync();
      await phone.attach();
      const md = await finalNote(opened, shape.name + ' her other window', ada, phone);
      expect(count(md, 'BENLATE')).toBe(1);
    });

    it('a co-editor with unsent words leaves between her delete and her undo, then comes back', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const ben = await pane(opened, BEN, 'ben-window-01');
      typeAfter(ben.editor, shape.needle, LATE);
      ben.lexical.flush();
      ben.socket.drain();
      const undo = undoOf(ada);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      await ben.socket.drop(1006);
      undo.undo();
      await ada.sync();
      await ben.attach();
      const md = await finalNote(opened, shape.name + ' left between', ada, ben);
      expect(count(md, 'BENLATE')).toBe(1);
    });
  });
}
