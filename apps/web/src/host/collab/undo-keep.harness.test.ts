// The deleter's undo with a co-editor in the note (docs/ARCHITECTURE.md §10.12, table U, U1), with the note's own
// Cmd+Z (createBindingUndoManager) over the real DocDO: the browser legs of e2e/journeys/j01-keep*.spec.ts and the
// paragraph leg of j01-undo's "deletes the whole paragraph" case, without a browser. Ben's held frames are edits he has
// made but not sent.
import { $getRoot, type TextNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { openDoc, start, type Opened } from '../../../../../packages/sync/test/harness/do-harness.ts';
import { ADA, BEN, edit, Pane, removeHolding, typeAfter } from '../../../../../packages/sync/test/harness/keep-harness.ts';
import { $createParagraphNode, $createTextNode, type ElementNode } from 'lexical';
import { createBindingUndoManager } from './undo.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const WORDS = ' BEN typed this';

async function note(markdown: string): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown });
  return opened;
}

/** A window with someone else in the note: its undo puts a block back in place (doc-session's #redoFlag). */
async function pane(opened: Opened, who: typeof ADA, window: string) {
  const at = await Pane.open(opened, who, window);
  (at.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = true;
  const undo = createBindingUndoManager(at.lexical.binding);
  onTestFinished(() => { undo.destroy(); at.doc.destroy(); });
  const press = (key: 'undo' | 'redo', times = 1) => { for (let i = 0; i < times; i++) { if (key === 'undo') undo.undo(); else undo.redo(); } at.lexical.flush(); };
  return { at, undo, press, step: (fn: () => void) => { edit(at.editor, fn); undo.stopCapturing(); } };
}

async function both(ada: Pane, ben: Pane, want: string, message: string) {
  for (let round = 0; round < 3; round += 1) { await ada.sync(); await ben.sync(); }
  console.log('KEEPDBG ' + message + ' ' + JSON.stringify([ada.text(), ben.text()]));
  expect.soft(ada.text(), message + " (ada)").toBe(want);
  expect.soft(ben.text(), message + " (ben)").toBe(want);
}


/** KEEPDBG: the root's blocks and their children, with ids and deleted flags; and the stacks. */
function dump(label: string, at: Pane, undo?: Y.UndoManager): void {
  const root = at.doc.get('root', Y.XmlText);
  const items: unknown[] = [];
  for (let item = root._start; item; item = item.right) {
    const kids: unknown[] = [];
    if (item.content instanceof Y.ContentType) {
      for (let kid = (item.content.type as Y.XmlText)._start; kid; kid = kid.right) {
        kids.push([kid.id.client % 1000, kid.id.clock, kid.content.constructor.name.replace('Content', ''), kid.content instanceof Y.ContentString ? kid.content.str : '', kid.deleted ? 'D' : 'L', kid.redone ? [kid.redone.client % 1000, kid.redone.clock] : null]);
      }
    }
    items.push({ id: [item.id.client % 1000, item.id.clock], c: item.content.constructor.name.replace('Content', ''), d: item.deleted, info: item.info, diedHere: (item as Y.Item & { _diedHere?: boolean })._diedHere, redone: item.redone ? [item.redone.client % 1000, item.redone.clock] : null, kids });
  }
  type Ranges = { clients: Map<number, { clock: number; len: number }[]> } | undefined;
  const ds = (set: Ranges) => (set?.clients ? [...set.clients].map(([client, ranges]) => [client % 1000, ranges.map((range) => [range.clock, range.len])]) : null);
  type Step = { insertions?: Ranges; deletions?: Ranges };
  const steps = (list: unknown[]) => list.map((step) => ({ keys: Object.keys(step as object), ins: ds((step as Step).insertions), del: ds((step as Step).deletions) }));
  const stacks = undo ? { undo: steps(undo.undoStack), redo: steps(undo.redoStack) } : null;
  console.log('KEEPDBG dump ' + label + ' ' + JSON.stringify({ items, stacks, flag: (at.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace }));
}

/** KEEPDBG: where a copy her undo made stands: its pieces' references, the server's answer, Ben's copy, Lexical's view. */
async function probeCopy(label: string, opened: Opened, ada: Pane, ben: Pane, seen: number): Promise<void> {
  const root = ada.doc.get('root', Y.XmlText);
  const ref = (id: Y.ID | null) => {
    if (!id) return null;
    if (Y.getState(ada.doc.store, id.client) <= id.clock) return { id: [id.client % 1000, id.clock], missing: true };
    const struct = Y.getItem(ada.doc.store, id) as Y.Item | Y.GC;
    const parent = struct instanceof Y.Item && struct.parent instanceof Y.AbstractType ? struct.parent._item : null;
    return { id: [id.client % 1000, id.clock], kind: struct.constructor.name, deleted: struct instanceof Y.Item ? struct.deleted : null, parent: parent ? [parent.id.client % 1000, parent.id.clock, parent.deleted ? 'D' : 'L'] : 'root' };
  };
  const copies: unknown[] = [];
  for (let item = root._start; item; item = item.right) {
    if (item.deleted || !(item.content instanceof Y.ContentType) || item.id.clock === 0) continue;
    const type = item.content.type as Y.XmlText;
    const kids: unknown[] = [];
    for (let kid = type._start; kid; kid = kid.right) kids.push({ id: [kid.id.client % 1000, kid.id.clock], c: kid.content.constructor.name, d: kid.deleted, o: ref(kid.origin), ro: ref(kid.rightOrigin) });
    const onBen = Y.getState(ben.doc.store, item.id.client) > item.id.clock ? !(Y.getItem(ben.doc.store, item.id) as Y.Item).deleted : 'absent';
    copies.push({ id: [item.id.client % 1000, item.id.clock], o: ref(item.origin), ro: ref(item.rightOrigin), attrs: [...type._map.keys()], kids, onBen });
  }
  const binding = ada.lexical.binding as unknown as { root: { _children: unknown[] } };
  const lexical = ada.editor.getEditorState().read(() => $getRoot().getChildren().map((node) => node.getType() + ':' + node.getTextContent()));
  const events = ada.socket.events.slice(seen).filter((event) => event.t !== 'mark');
  console.log('KEEPDBG probe ' + label + ' ' + JSON.stringify({ copies, rootLive: root.length, collabChildren: binding.root._children.length, lexical, events, closed: ada.socket.closed, server: await opened.dobj.exportMarkdown() }));
}

/** KEEPDBG: every deleted block's attribute entries, oldest value first. */
function attrsOf(label: string, at: Pane): void {
  const root = at.doc.get('root', Y.XmlText);
  const out: unknown[] = [];
  for (let item = root._start; item; item = item.right) {
    if (!(item.content instanceof Y.ContentType)) continue;
    const type = item.content.type as Y.XmlText;
    const keys: unknown[] = [];
    type._map.forEach((entry, key) => {
      const chain: unknown[] = [];
      for (let at2: Y.Item | null = entry; at2; at2 = at2.left) chain.push([at2.id.client % 1000, at2.id.clock, at2.content.constructor.name.replace('Content', ''), at2.deleted ? 'D' : 'L', at2.info]);
      keys.push([key, chain]);
    });
    out.push({ id: [item.id.client % 1000, item.id.clock], d: item.deleted, info: item.info, keys });
  }
  console.log('KEEPDBG attrs ' + label + ' ' + JSON.stringify(out));
}
const block = (index: number) => $getRoot().getChildAtIndex(index) as ElementNode;

describe('the deleter\'s undo with a co-editor in the note, over the server', () => {
  it('j01-keep: her undo and redo of her new line (Enter, then typing) before his words in it arrive: one line', async () => {
    const opened = await note('Intro line.\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    ada.step(() => $getRoot().append($createParagraphNode()));
    ada.step(() => block(1).append($createTextNode('Alpha')));
    await both(ada.at, ben.at, 'Intro line.\n\nAlpha', 'her line reaches him');
    typeAfter(ben.at.editor, 'Alpha', WORDS);
    ben.at.lexical.flush();
    const steps = ada.undo.undoStack.length;
    ada.press('undo', steps);
    await ada.at.sync();
    ada.press('redo', steps);
    await ada.at.sync();
    expect.soft(ada.at.text(), 'her redo brings her line back').toBe('Intro line.\n\nAlpha');
    await both(ada.at, ben.at, 'Intro line.\n\nAlpha' + WORDS, 'her word and his words, once each, in one line');
  });

  it('j01-keep-undo: her Cmd+Z puts "Alpha" back in front of his unseen words; her Cmd+Shift+Z deletes only what she deleted', async () => {
    const opened = await note('Intro line.\n\nAlpha\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    typeAfter(ben.at.editor, 'Alpha', ' BEN');
    ben.at.lexical.flush();
    removeHolding(ada.at.editor, 'Alpha', 'line');
    ada.undo.stopCapturing();
    await ada.at.sync();
    await both(ada.at, ben.at, 'Intro line.\n\n BEN', 'the line comes back holding only his words');
    ada.press('undo');
    await both(ada.at, ben.at, 'Intro line.\n\nAlpha BEN', 'her Cmd+Z: one line');
    ada.press('redo');
    await both(ada.at, ben.at, 'Intro line.\n\n BEN', 'her Cmd+Shift+Z deletes only what she deleted');
    ada.press('undo');
    await both(ada.at, ben.at, 'Intro line.\n\nAlpha BEN', 'her Cmd+Z again');
  });

  it('j01-keep-undo: his second Cmd+Z takes his kept words, and the line with them', async () => {
    const opened = await note('Intro line.\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    ada.step(() => (block(0).getFirstChild() as TextNode).spliceText(11, 0, ' ada'));
    ada.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
    await both(ada.at, ben.at, 'Intro line. ada\n\nAlpha', 'her line reaches him');
    ben.step(() => (block(1).getFirstChild() as TextNode).spliceText(5, 0, WORDS));
    ada.press('undo');
    await ada.at.sync();
    const kept = 'Intro line. ada\n\n' + WORDS;
    await both(ada.at, ben.at, kept, 'his words are kept where her line was');
    ben.step(() => { const text = block(1).getLastChild() as TextNode; text.spliceText(text.getTextContentSize(), 0, '!'); });
    await both(ada.at, ben.at, kept + '!', 'his next key');
    ben.press('undo');
    await both(ada.at, ben.at, kept, 'his first Cmd+Z takes his last key');
    ben.press('undo');
    await both(ada.at, ben.at, 'Intro line. ada', 'his second Cmd+Z takes his kept words, and the line with them');
    ben.press('redo');
    await both(ada.at, ben.at, kept, 'his Cmd+Shift+Z brings them back');
  });

  it('j01-undo col-3: a line she created and deleted whole, paragraph and all, within one step keeps his words through her Cmd+Z', async () => {
    const opened = await note('Intro line.\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    edit(ada.at.editor, () => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
    await both(ada.at, ben.at, 'Intro line.\n\nAlpha', 'her line reaches him');
    ben.step(() => (block(1).getFirstChild() as TextNode).spliceText(0, 0, 'BEN '));
    await both(ada.at, ben.at, 'Intro line.\n\nBEN Alpha', 'his words reach her');
    edit(ada.at.editor, () => { const text = block(1).getLastChild() as TextNode; text.spliceText(text.getTextContentSize(), 0, 'x'); });
    edit(ada.at.editor, () => block(1).remove());
    await both(ada.at, ben.at, 'Intro line.', 'her delete');
    dump('after delete', ada.at, ada.undo);
    expect.soft(ada.undo.undoStack.length, 'one step').toBe(1);
    ada.undo.stopCapturing();
    ada.press('undo');
    dump('after undo, local', ada.at, ada.undo);
    await both(ada.at, ben.at, 'Intro line.\n\nBEN ', 'her Cmd+Z keeps his words');
    dump('after undo, synced', ada.at, ada.undo);
    ada.press('redo');
    dump('after redo, local', ada.at, ada.undo);
    await both(ada.at, ben.at, 'Intro line.', 'redo replays her delete');
    dump('after redo, synced', ada.at, ada.undo);
    ada.press('undo');
    dump('after second undo, local', ada.at, ada.undo);
    await both(ada.at, ben.at, 'Intro line.\n\nBEN ', 'a second undo keeps his words');
  });

  it('j01-undo col-3, the server releasing the line after her redo: her second Cmd+Z still keeps his words', async () => {
    const opened = await note('Intro line.\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    edit(ada.at.editor, () => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
    await both(ada.at, ben.at, 'Intro line.\n\nAlpha', 'her line reaches him');
    ben.step(() => (block(1).getFirstChild() as TextNode).spliceText(0, 0, 'BEN '));
    await both(ada.at, ben.at, 'Intro line.\n\nBEN Alpha', 'his words reach her');
    edit(ada.at.editor, () => { const text = block(1).getLastChild() as TextNode; text.spliceText(text.getTextContentSize(), 0, 'x'); });
    edit(ada.at.editor, () => block(1).remove());
    await both(ada.at, ben.at, 'Intro line.', 'her delete');
    attrsOf('after delete', ada.at);
    dump('late release, after delete', ada.at, ada.undo);
    expect.soft(ada.undo.undoStack.length, 'one step').toBe(1);
    ada.undo.stopCapturing();
    ada.press('undo');
    dump('late release, after undo, local', ada.at, ada.undo);
    await both(ada.at, ben.at, 'Intro line.\n\nBEN ', 'her Cmd+Z keeps his words');
    dump('late release, after undo, synced', ada.at, ada.undo);
    attrsOf('after undo', ada.at);
    ada.press('redo');
    dump('late release, after redo, local', ada.at, ada.undo);
    await both(ada.at, ben.at, 'Intro line.', 'redo replays her delete');
    for (let round = 0; round < 4; round += 1) {
      vi.advanceTimersByTime(2_000);
      await ada.at.sync(); await ben.at.sync();
      if (ben.at.marks().length) await ben.at.seen();
      if (ada.at.marks().length) await ada.at.seen();
      await ada.at.release();
    }
    console.log('KEEPDBG released after redo ' + JSON.stringify(ada.at.socket.events.filter((event) => event.t === 'release')));
    dump('late release, after redo, synced', ada.at, ada.undo);
    attrsOf('after redo', ada.at);
    attrsOf('after release', ada.at);
    const seenEvents = ada.at.socket.events.length;
    ada.press('undo');
    dump('late release, after second undo, local', ada.at, ada.undo);
    await probeCopy('before sync', opened, ada.at, ben.at, seenEvents);
    attrsOf('after second undo', ada.at);
    await ada.at.up();
    await probeCopy('after her push', opened, ada.at, ben.at, seenEvents);
    await ben.at.down();
    await probeCopy('after he pulls', opened, ada.at, ben.at, seenEvents);
    await both(ada.at, ben.at, 'Intro line.\n\nBEN ', 'a second undo keeps his words, released after the redo');
  });

  it('j01-undo col-3, once the server released the line to her: her Cmd+Z still keeps his words', async () => {
    const opened = await note('Intro line.\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    edit(ada.at.editor, () => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
    await both(ada.at, ben.at, 'Intro line.\n\nAlpha', 'her line reaches him');
    ben.step(() => (block(1).getFirstChild() as TextNode).spliceText(0, 0, 'BEN '));
    await both(ada.at, ben.at, 'Intro line.\n\nBEN Alpha', 'his words reach her');
    edit(ada.at.editor, () => { const text = block(1).getLastChild() as TextNode; text.spliceText(text.getTextContentSize(), 0, 'x'); });
    edit(ada.at.editor, () => block(1).remove());
    await both(ada.at, ben.at, 'Intro line.', 'her delete');
    for (let round = 0; round < 4; round += 1) {
      vi.advanceTimersByTime(2_000);
      await ada.at.sync(); await ben.at.sync();
      if (ben.at.marks().length) await ben.at.seen();
      if (ada.at.marks().length) await ada.at.seen();
      await ada.at.release();
    }
    console.log('KEEPDBG released ' + JSON.stringify([ada.at.socket.events.filter((event) => event.t === 'release' || event.t === 'mark'), ben.at.socket.events.filter((event) => event.t === 'release' || event.t === 'mark')]));
    ada.undo.stopCapturing();
    ada.press('undo');
    await both(ada.at, ben.at, 'Intro line.\n\nBEN ', 'her Cmd+Z keeps his words, after the release');
    ada.press('redo');
    await both(ada.at, ben.at, 'Intro line.', 'redo replays her delete, after the release');
    ada.press('undo');
    await both(ada.at, ben.at, 'Intro line.\n\nBEN ', 'a second undo keeps his words, after the release');
    console.log('KEEPDBG refusals ' + JSON.stringify([ada.at.socket.events.filter((event) => event.t === 'write-refused'), ada.at.socket.closed]));
  });
});
