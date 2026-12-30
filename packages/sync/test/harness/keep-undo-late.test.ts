// Table U (docs/ARCHITECTURE.md §10.12 Undo): the deleter's undo, and words for the block that arrive after it.
// Each test is named by its row. The final note is asserted: every typed word once, nothing lost, and the shape the
// row says (one block, or the copy and the old block in that order). Paragraph and list item for each.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { sha256Hex } from '../../src/doc/bases.ts';
import { openDoc, start, type Opened } from './do-harness.ts';
import { ADA, AGENT, BEN, Pane, refusals, removeHolding, typeAfter, type Unit } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

interface Shape {
  name: string;
  markdown: string;
  needle: string;
  unit: Unit;
}
const SHAPES: Shape[] = [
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

/** Her Cmd+Z over the binding's writes; "live" is what her window sets: socket live and someone else present. */
function undoOf(at: Pane, live = false): Y.UndoManager {
  const undo = new Y.UndoManager(at.doc.get('root', Y.XmlText), { trackedOrigins: new Set([at.lexical.binding]), captureTimeout: 0 });
  (at.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = live;
  onTestFinished(() => undo.destroy());
  return undo;
}

const count = (text: string, part: string): number => text.split(part).length - 1;

/** The final note as the server holds it, every window caught up, with the words and blocks counted. */
async function final(opened: Opened, ...panes: Pane[]) {
  for (let round = 0; round < 3; round += 1) for (const at of panes) await at.sync();
  const md = await opened.dobj.exportMarkdown();
  for (const at of panes) expect(at.markdown(), at.window + ' reads the server\'s note').toBe(md);
  const lines = md.split('\n').filter((line) => line.trim() !== '');
  const holding = (part: string) => lines.filter((line) => line.includes(part)).map((line) => lines.indexOf(line));
  return { md, lines, her: holding('Alpha line here.'), his: holding('BENLATE') };
}

for (const shape of SHAPES) {
  describe('table U, ' + shape.name, () => {
    it('U3: alone online, her undo puts a copy back; a co-editor offline with unsent words reconnects: his words once, beside the copy', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const ben = await pane(opened, BEN, 'ben-window-01');
      await ben.socket.drop(1006);
      typeAfter(ben.editor, shape.needle, LATE);
      ben.lexical.flush();
      const undo = undoOf(ada, false);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      undo.undo();
      await ada.sync();
      await ben.attach();
      expect(refusals(ben.socket), 'his words are not refused').toEqual([]);
      const end = await final(opened, ada, ben);
      console.log('TABLE-U U3 ' + shape.name + ' (co-editor offline):\n' + end.md);
      expect(count(end.md, 'BENLATE'), 'his words, once').toBe(1);
      expect(count(end.md, 'Alpha line here.'), 'her words, once').toBe(1);
      expect(end.her.length + end.his.length, 'the row: the copy with her words, then the old block with his').toBe(2);
      expect(end.her[0]!, 'the copy first').toBeLessThan(end.his[0]!);
    });

    it('U3: alone online, her undo puts a copy back; her own other window, offline with unsent words, reconnects: its words once, beside the copy', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const phone = await pane(opened, ADA, 'ada-window-02');
      await phone.socket.drop(1006);
      typeAfter(phone.editor, shape.needle, LATE);
      phone.lexical.flush();
      const undo = undoOf(ada, false);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      undo.undo();
      await ada.sync();
      await phone.attach();
      expect(refusals(phone.socket)).toEqual([]);
      const end = await final(opened, ada, phone);
      console.log('TABLE-U U3 ' + shape.name + ' (her other window offline):\n' + end.md);
      expect(count(end.md, 'BENLATE')).toBe(1);
      expect(count(end.md, 'Alpha line here.')).toBe(1);
      expect(end.her.length + end.his.length).toBe(2);
      expect(end.her[0]!).toBeLessThan(end.his[0]!);
    });

    it('U5: alone, her undo puts a copy back; an agent\'s push from a base pulled before her delete lands on the line once', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const pulled = await opened.dobj.exportMarkdown();
      const undo = undoOf(ada, false);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      undo.undo();
      await ada.sync();
      const newText = pulled.replace(shape.needle, shape.needle + ' AGENTLATE');
      const pushed = await opened.dobj.push({
        newText, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, suggest: false, authorName: AGENT.name,
        reviewer: { id: AGENT.id, role: 'editor' as const }, actor: { kind: 'agent', principalId: AGENT.id, sessionId: null, shareToken: null },
      });
      expect(pushed).toMatchObject({ ok: true });
      const end = await final(opened, ada);
      console.log('TABLE-U U5 ' + shape.name + ':\n' + end.md);
      expect(count(end.md, 'AGENTLATE'), 'the agent\'s words, once').toBe(1);
      expect(count(end.md, 'Alpha line here.'), 'her words, once').toBe(1);
      expect(end.her, 'one line').toHaveLength(1);
    });

    it('U1: someone joins between her delete and her undo and types once her undo has reached him: one line', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const undo = undoOf(ada, false);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      const ben = await pane(opened, BEN, 'ben-window-01');
      (ada.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = true;
      undo.undo();
      await ada.sync();
      // He joined after the delete: the line reaches him with her undo.
      await ben.sync();
      typeAfter(ben.editor, shape.needle, LATE);
      const end = await final(opened, ada, ben);
      console.log('TABLE-U U1 ' + shape.name + ' (joined):\n' + end.md);
      expect(count(end.md, 'BENLATE')).toBe(1);
      expect(count(end.md, 'Alpha line here.')).toBe(1);
      expect(end.her, 'one line').toHaveLength(1);
      expect(end.his).toEqual(end.her);
    });

    it('U1: a co-editor offline with unsent words joins between her delete and her undo, before her undo reaches him: one line', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const ben = await pane(opened, BEN, 'ben-window-01');
      await ben.socket.drop(1006);
      typeAfter(ben.editor, shape.needle, LATE);
      ben.lexical.flush();
      const undo = undoOf(ada, false);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      // He comes back (joins) before her undo: his words reach the server, kept in the block she removed.
      await ben.attach();
      expect(refusals(ben.socket)).toEqual([]);
      await ada.sync();
      (ada.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = true;
      undo.undo();
      await ada.sync();
      const end = await final(opened, ada, ben);
      console.log('TABLE-U U1 ' + shape.name + ' (joined with unsent words before her undo):\n' + end.md);
      expect(count(end.md, 'BENLATE'), 'his words, once').toBe(1);
      expect(count(end.md, 'Alpha line here.'), 'her words, once').toBe(1);
      expect(end.her, 'one line').toHaveLength(1);
      expect(end.his, 'his words in it').toEqual(end.her);
    });

    it('U3: a co-editor with unsent words in the block leaves between her delete and her undo, then comes back: his words once, beside the copy', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const ben = await pane(opened, BEN, 'ben-window-01');
      typeAfter(ben.editor, shape.needle, LATE);
      ben.lexical.flush();
      ben.socket.drain();
      const undo = undoOf(ada, true);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      await ben.socket.drop(1006);
      (ada.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = false;
      undo.undo();
      await ada.sync();
      await ben.attach();
      expect(refusals(ben.socket)).toEqual([]);
      const end = await final(opened, ada, ben);
      console.log('TABLE-U U3 ' + shape.name + ' (left between):\n' + end.md);
      expect(count(end.md, 'BENLATE')).toBe(1);
      expect(count(end.md, 'Alpha line here.')).toBe(1);
      expect(end.her.length + end.his.length).toBe(2);
      expect(end.her[0]!).toBeLessThan(end.his[0]!);
    });

    it('U1: online with a co-editor present, his late words land in the block her undo put back in place, one line', async () => {
      const opened = await note(shape.markdown);
      const ada = await pane(opened, ADA, 'ada-window-01');
      const ben = await pane(opened, BEN, 'ben-window-01');
      typeAfter(ben.editor, shape.needle, LATE);
      ben.lexical.flush();
      const held = ben.socket.drain();
      const undo = undoOf(ada, true);
      removeHolding(ada.editor, shape.needle, shape.unit);
      await ada.sync();
      undo.undo();
      await ada.sync();
      for (const frame of held) await ben.socket.deliver(frame);
      const end = await final(opened, ada, ben);
      console.log('TABLE-U U1 ' + shape.name + ' (present):\n' + end.md);
      expect(count(end.md, 'BENLATE')).toBe(1);
      expect(count(end.md, 'Alpha line here.')).toBe(1);
      expect(end.her, 'one line').toHaveLength(1);
      expect(end.his).toEqual(end.her);
    });
  });
}
