// Two editors wired as the vendored collaboration plugin wires them (A§10.2): Cmd+Z undoes only this client's edits
// and never deletes a peer's characters, whatever container (paragraph, text node) they were typed into.
import { createBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical, type Provider } from '@lexical/yjs';
import {
  $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isRangeSelection, type ElementNode, type TextNode,
} from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { excludedPropertiesFor } from '@moss-multi/sync/excluded-properties';
import { bindRegisters } from '@moss-multi/sync/registers';
import { isOwnOrigin, syncUnderOrigin } from './origins.ts';
import { copyBookkeeping, createBindingUndoManager } from './undo.ts';

const noop = () => {};
const provider = {
  awareness: { getLocalState: () => null, getStates: () => new Map(), on: noop, off: noop, setLocalState: noop, setLocalStateField: noop },
  connect: noop, disconnect: noop, on: noop, off: noop,
} as unknown as Provider;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));

function peer(seed?: Y.Doc) {
  const doc = new Y.Doc(); const editor = createConverterEditor();
  const binding = createBinding(editor, provider, 'root', doc, new Map([['root', doc]]), excludedPropertiesFor(editor));
  const stopRegisters = bindRegisters(editor, doc);
  const stop = editor.registerUpdateListener(({ prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags }) => {
    syncUnderOrigin(binding, tags, () => syncLexicalUpdateToYjs(binding, provider, prevEditorState, editorState, dirtyElements, dirtyLeaves, normalizedNodes, tags));
  });
  const root = binding.root.getSharedType();
  const observer: Parameters<typeof root.observeDeep>[0] = (events, transaction) => {
    if (!isOwnOrigin(transaction.origin, binding)) syncYjsChangesToLexical(binding, provider, events as never, transaction.origin instanceof Y.UndoManager, noop);
  };
  root.observeDeep(observer);
  if (seed) Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed));
  editor.update(noop, { discrete: true });
  const undo = createBindingUndoManager(binding);
  const text = () => editor.getEditorState().read(() => $getRoot().getTextContent());
  const edit = (fn: () => void) => editor.update(fn, { discrete: true });
  const step = (fn: () => void) => { edit(fn); undo.stopCapturing(); };
  return { doc, editor, undo, text, edit, step, dispose: () => { undo.destroy(); stop(); stopRegisters(); root.unobserveDeep(observer); doc.destroy(); } };
}
type Peer = ReturnType<typeof peer>;

async function exchange(...peers: Peer[]) {
  for (let round = 0; round < 3; round++) {
    for (const from of peers) for (const to of peers) if (from !== to) Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)));
    await settle();
  }
}
/** Ada and Ben, both opened on a note seeded by a third client, so neither owns the seed. */
async function pair(build: () => void) {
  const seeder = peer();
  seeder.editor.update(build, { discrete: true });
  const ada = peer(seeder.doc); const ben = peer(seeder.doc);
  await settle();
  return { ada, ben, dispose: () => { ada.dispose(); ben.dispose(); seeder.dispose(); } };
}
const paragraph = (index: number) => $getRoot().getChildAtIndex(index) as ElementNode;
const textAt = (index: number) => paragraph(index).getFirstChild() as TextNode;
/** Inserts at an offset of a paragraph's first text node, as typing there does. */
const typeAt = (index: number, offset: number, text: string) => () => textAt(index).spliceText(offset, 0, text);
/** Enter at an offset of a paragraph's first text node. */
const enterAt = (index: number, offset: number) => () => {
  textAt(index).select(offset, offset);
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) throw new Error('no range selection');
  selection.insertParagraph();
};
/** Backspace at the start of a paragraph: its children join the previous one. */
const mergeInto = (index: number) => () => {
  const merged = paragraph(index);
  paragraph(index - 1).append(...merged.getChildren());
  merged.remove();
};

async function expectBoth(ada: Peer, ben: Peer, check: (text: string) => void) {
  await exchange(ada, ben);
  expect(ada.text(), 'the peers converge').toBe(ben.text());
  check(ada.text());
  const reopened = peer(ben.doc);
  try { await settle(); expect(reopened.text(), 'a later reader sees the same text').toBe(ben.text()); } finally { reopened.dispose(); }
}

const live = (at: Peer) => { (at.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = true; };
const KEEPDBG = (label: string, ...peers: Peer[]) => console.log('KEEPDBG ' + label + ' ' + JSON.stringify(peers.map(p => p.text())));

describe('KEEPDBG in place: her window sees a co-editor', () => {
  for (const [what, remove] of [
    ['text node', () => textAt(1).remove()],
    ['paragraph', () => paragraph(1).remove()],
  ] as const) {
    it('col-3 ' + what + ': a line she created and deleted in one step keeps his words through her undo', async () => {
      const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
      try {
        live(ada); live(ben);
        ada.edit(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
        await exchange(ada, ben);
        ben.step(typeAt(1, 0, 'BEN '));
        await exchange(ada, ben);
        ada.edit(() => textAt(1).spliceText(9, 0, 'x'));
        ada.edit(remove);
        await exchange(ada, ben);
        KEEPDBG(what + ' deleted', ada, ben);
        ada.undo.undo();
        KEEPDBG(what + ' undone, local', ada, ben);
        await exchange(ada, ben);
        KEEPDBG(what + ' undone, exchanged', ada, ben);
        expect(ada.text()).toBe('Intro.\n\nBEN ');
        expect(ben.text()).toBe('Intro.\n\nBEN ');
      } finally { dispose(); }
    });
  }

  for (const separate of [false, true]) {
    it('j01-keep: her undo and redo of her new line before his words arrive; one line' + (separate ? ' (Enter and typing as two steps)' : ''), async () => {
      const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
      try {
        live(ada); live(ben);
        if (separate) {
          ada.step(() => $getRoot().append($createParagraphNode()));
          ada.step(() => paragraph(1).append($createTextNode('Alpha')));
        } else {
          ada.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
        }
        await exchange(ada, ben);
        ben.step(typeAt(1, 5, ' BEN'));
        const steps = ada.undo.undoStack.length;
        for (let i = 0; i < steps; i++) ada.undo.undo();
        KEEPDBG('undone ' + steps, ada, ben);
        for (let i = 0; i < steps; i++) ada.undo.redo();
        KEEPDBG('redone', ada, ben);
        await exchange(ada, ben);
        KEEPDBG('exchanged', ada, ben);
        expect(ada.text()).toBe('Intro.\n\nAlpha BEN');
      } finally { dispose(); }
    });
  }
});
