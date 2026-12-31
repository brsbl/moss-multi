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
import { copyBookkeeping, createBindingUndoManager, tidyBookkeeping } from './undo.ts';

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

describe('Cmd+Z undoes only your own edits and never removes a peer\'s characters @p:col-3', () => {
  it('interleaved typing: undoing a new line the peer added to keeps the peer\'s words; redo restores both', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha.'))));
      await exchange(ada, ben);
      ben.step(typeAt(1, 6, ' Beta.'));
      await exchange(ada, ben);
      ada.step(typeAt(1, 12, ' Gamma.'));
      await exchange(ada, ben);
      expect(ada.text()).toBe('Intro.\n\nAlpha. Beta. Gamma.');
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha. Beta.'));
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'Ada\'s Cmd+Z must leave Ben\'s text').toBe('Intro.\n\n Beta.'));
      ada.undo.redo(); ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha. Beta. Gamma.'));
    } finally { dispose(); }
  });

  it('after Ada deletes the peer\'s words and undoes that, her next Cmd+Z still keeps them', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
      await exchange(ada, ben);
      ben.step(typeAt(1, 5, ' BEN'));
      await exchange(ada, ben);
      ada.step(() => textAt(1).spliceText(5, 4, ''));
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha'));
      // Two rounds: the second restores copies of the copies the first restored.
      for (let round = 1; round <= 2; round++) {
        ada.undo.undo();
        await expectBoth(ada, ben, text => expect(text, `round ${round}: undoing the delete restores Ben's words`).toBe('Intro.\n\nAlpha BEN'));
        ada.undo.undo();
        await expectBoth(ada, ben, text => expect(text, `round ${round}: Ada's Cmd+Z must leave Ben's text`).toBe('Intro.\n\n BEN'));
        ada.undo.redo();
        await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha BEN'));
        ada.undo.redo();
        await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha'));
      }
    } finally { dispose(); }
  });

  it('after Ada deletes her whole text node holding the peer\'s words and undoes that, her next Cmd+Z keeps them', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
      await exchange(ada, ben);
      ben.step(typeAt(1, 5, ' BEN'));
      await exchange(ada, ben);
      // Selecting the line and pressing Backspace deletes the text node, so its property map is restored as a copy.
      ada.step(() => textAt(1).remove());
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\n'));
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'undoing the delete restores the line').toBe('Intro.\n\nAlpha BEN'));
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'Ada\'s Cmd+Z must leave Ben\'s text').toBe('Intro.\n\n BEN'));
      for (const actor of [ada, ben]) {
        expect(actor.editor.getEditorState().read(() => textAt(1).getType()), 'the kept text node keeps its properties').toBe('text');
      }
      ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha BEN'));
      ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\n'));
    } finally { dispose(); }
  });

  it('a line Ada created and deleted the peer\'s words from in one capture window keeps them through her undo', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.edit(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
      await exchange(ada, ben);
      ben.step(typeAt(1, 5, ' BEN'));
      await exchange(ada, ben);
      ada.edit(() => textAt(1).spliceText(5, 4, ''));
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha'));
      expect(ada.undo.undoStack, 'creating the line and deleting Ben\'s words are one step').toHaveLength(1);
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'Ada\'s Cmd+Z must leave Ben\'s text').toBe('Intro.\n\n BEN'));
      ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha'));
    } finally { dispose(); }
  });

  for (const [what, remove] of [
    ['text node', () => textAt(1).remove()],
    ['paragraph', () => paragraph(1).remove()],
  ] as const) {
    it(`a line Ada created and deleted her whole ${what} from in one capture window keeps the peer's words through her undo`, async () => {
      const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
      try {
        ada.edit(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha'))));
        await exchange(ada, ben);
        ben.step(typeAt(1, 0, 'BEN '));
        await exchange(ada, ben);
        ada.edit(() => textAt(1).spliceText(9, 0, 'x'));
        // Properties changed before the delete come back with the restored containers.
        ada.edit(() => { textAt(1).setFormat('bold'); paragraph(1).setFormat('center'); });
        ada.edit(remove);
        const deleted = what === 'paragraph' ? 'Intro.' : 'Intro.\n\n';
        await expectBoth(ada, ben, text => expect(text).toBe(deleted));
        expect(ada.undo.undoStack, `creating the line and deleting its ${what} are one step`).toHaveLength(1);
        const restored = (actor: Peer, when: string) => expect(actor.editor.getEditorState().read(() => ({
          type: textAt(1).getType(), bold: textAt(1).hasFormat('bold'), align: paragraph(1).getFormatType(),
        })), `${when}: the restored line keeps its latest properties`).toEqual({ type: 'text', bold: true, align: 'center' });
        for (const round of ['undo', 'second undo']) {
          ada.undo.undo();
          await expectBoth(ada, ben, text => expect(text, `${round}: Ada's Cmd+Z must leave Ben's text`).toBe('Intro.\n\nBEN '));
          const reopened = peer(ben.doc);
          try { await settle(); for (const actor of [ada, ben, reopened]) restored(actor, round); } finally { reopened.dispose(); }
          if (round === 'undo') {
            ada.undo.redo();
            await expectBoth(ada, ben, text => expect(text, 'redo replays Ada\'s delete').toBe(deleted));
          }
        }
      } finally { dispose(); }
    });
  }

  it('redoing Ada\'s delete of the peer\'s paragraph deletes it again', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ben.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Ben line.'))));
      await exchange(ada, ben);
      ada.step(() => paragraph(1).remove());
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.'));
      for (let round = 1; round <= 2; round++) {
        ada.undo.undo();
        await expectBoth(ada, ben, text => expect(text, `round ${round}: undo restores Ben's paragraph`).toBe('Intro.\n\nBen line.'));
        ada.undo.redo();
        await expectBoth(ada, ben, text => expect(text, `round ${round}: redo deletes it again`).toBe('Intro.'));
      }
    } finally { dispose(); }
  });

  for (const [what, remove] of [
    ['text node', () => textAt(1).remove()],
    ['paragraph', () => paragraph(1).remove()],
  ] as const) {
    it(`redoing Ada's delete of the peer's ${what} keeps what the peer typed into it after her undo`, async () => {
      const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
      try {
        ben.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Ben line'))));
        await exchange(ada, ben);
        ada.step(remove);
        await expectBoth(ada, ben, text => expect(text).toBe(what === 'paragraph' ? 'Intro.' : 'Intro.\n\n'));
        ada.undo.undo();
        await expectBoth(ada, ben, text => expect(text, 'undo restores Ben\'s line').toBe('Intro.\n\nBen line'));
        ben.step(typeAt(1, 8, ' NEW'));
        await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nBen line NEW'));
        ada.undo.redo();
        await expectBoth(ada, ben, text => expect(text, 'Ada\'s Cmd+Shift+Z must leave Ben\'s new words').toBe('Intro.\n\n NEW'));
        ada.undo.undo();
        await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nBen line NEW'));
      } finally { dispose(); }
    });
  }

  it('a peer typing inside a word Ada is editing keeps those characters through her undo', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Alphabet'))));
      await exchange(ada, ben);
      ben.step(typeAt(1, 4, 'BEN'));
      await exchange(ada, ben);
      expect(ada.text()).toBe('Intro.\n\nAlphBENabet');
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'Ada\'s Cmd+Z must leave Ben\'s text').toBe('Intro.\n\nBEN'));
      ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlphBENabet'));
    } finally { dispose(); }
  });

  it('an older text node\'s format is still undone while it holds the peer\'s characters', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.step(() => $getRoot().append($createParagraphNode().append($createTextNode('Alpha.'))));
      await exchange(ada, ben);
      ben.step(typeAt(1, 6, ' Beta.'));
      await exchange(ada, ben);
      ada.step(() => textAt(1).setFormat('bold'));
      await exchange(ada, ben);
      const bold = (actor: Peer) => actor.editor.getEditorState().read(() => textAt(1).hasFormat('bold'));
      expect(bold(ben)).toBe(true);
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text).toBe('Intro.\n\nAlpha. Beta.'));
      for (const actor of [ada, ben]) expect(bold(actor), 'the format change is Ada\'s to undo').toBe(false);
    } finally { dispose(); }
  });

  it('undoing a paragraph split keeps what the peer typed into the new paragraph', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('HelloWorld'))));
    try {
      ada.step(enterAt(0, 5));
      await exchange(ada, ben);
      expect(ben.text()).toBe('Hello\n\nWorld');
      ben.step(typeAt(1, 2, 'BEN'));
      await exchange(ada, ben);
      ada.undo.undo();
      await expectBoth(ada, ben, text => { expect(text).toContain('HelloWorld'); expect(text, 'Ada\'s Cmd+Z must leave Ben\'s text').toContain('BEN'); });
      ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toContain('BEN'));
    } finally { dispose(); }
  });

  it('undoing a paragraph merge keeps what the peer typed into the merged paragraph', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append(
      $createParagraphNode().append($createTextNode('One.')), $createParagraphNode().append($createTextNode('Two.')),
    ));
    try {
      ada.step(mergeInto(1));
      await exchange(ada, ben);
      expect(ben.text()).toBe('One.Two.');
      ben.step(typeAt(0, 6, 'BEN'));
      await exchange(ada, ben);
      ada.undo.undo();
      await expectBoth(ada, ben, text => { expect(text).toContain('Two'); expect(text, 'Ada\'s Cmd+Z must leave Ben\'s text').toContain('BEN'); });
      ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toContain('BEN'));
    } finally { dispose(); }
  });

  it('a peer\'s split and merge survive Ada undoing her typing in the same paragraphs', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append(
      $createParagraphNode().append($createTextNode('One.')), $createParagraphNode().append($createTextNode('Two.')),
    ));
    try {
      ada.step(typeAt(0, 4, ' Ada.'));
      await exchange(ada, ben);
      ben.step(mergeInto(1));
      await exchange(ada, ben);
      expect(ada.text()).toBe('One. Ada.Two.');
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'Ben\'s merge stays').toBe('One.Two.'));
      ada.undo.redo();
      await expectBoth(ada, ben, text => expect(text).toBe('One. Ada.Two.'));
      // Ben's Enter moves the text after his caret into a new paragraph of his own.
      ben.step(enterAt(0, 9));
      await exchange(ada, ben);
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'Ben\'s split stays').toBe('One.\n\nTwo.'));
    } finally { dispose(); }
  });

  it('an undo that skips a step it must keep whole still keeps the peer\'s text in the older step', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.step(() => $getRoot().append($createParagraphNode()));
      ada.step(() => paragraph(1).append($createTextNode('One')));
      ada.step(() => $getRoot().append($createParagraphNode()));
      await exchange(ada, ben);
      ben.step(() => { textAt(1).setTextContent('One B1'); paragraph(2).append($createTextNode('B2')); });
      await exchange(ada, ben);
      expect(ada.text()).toBe('Intro.\n\nOne B1\n\nB2');
      // The newest step (the paragraph Ben typed B2 into) is kept whole, so Yjs moves on to Ada's 'One'.
      ada.undo.undo();
      await expectBoth(ada, ben, text => expect(text, 'Ada\'s Cmd+Z must leave Ben\'s text').toBe('Intro.\n\n B1\n\nB2'));
    } finally { dispose(); }
  });

  it('repeated Cmd+Z and Cmd+Shift+Z keep the peer\'s text and leave both peers converged', async () => {
    const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
    try {
      ada.step(enterAt(0, 6));
      ada.step(() => textAt(1) ? textAt(1).spliceText(0, 0, 'Alpha') : paragraph(1).append($createTextNode('Alpha')));
      await exchange(ada, ben);
      ben.step(typeAt(1, 5, ' BEN'));
      await exchange(ada, ben);
      ada.step(typeAt(1, 9, ' more'));
      await exchange(ada, ben);
      const full = ada.text();
      expect(full).toBe('Intro.\n\nAlpha BEN more');
      for (let round = 0; round < 3; round++) {
        for (let i = 0; i < 4; i++) {
          ada.undo.undo();
          await expectBoth(ada, ben, text => expect(text, `undo ${i + 1} of round ${round + 1}`).toContain('BEN'));
        }
        for (let i = 0; i < 4; i++) {
          ada.undo.redo();
          await expectBoth(ada, ben, text => expect(text, `redo ${i + 1} of round ${round + 1}`).toContain('BEN'));
        }
        expect(ada.text()).toBe(full);
      }
    } finally { dispose(); }
  });
});

describe('a large undo of peer-authored lines keeps its authorship bookkeeping O(K log K) @p:col-3', () => {
  // Ada deletes K lines a peer wrote; undo restores them as her copies, redo deletes those again, undo restores them.
  const work = async (lines: number) => {
    const { ada, ben, dispose } = await pair(() => {
      for (let i = 0; i < lines; i++) $getRoot().append($createParagraphNode().append($createTextNode(`Line ${i}.`)));
    });
    try {
      const full = ada.text();
      ada.step(() => { for (const line of $getRoot().getChildren().slice(1)) line.remove(); });
      copyBookkeeping.work = 0;
      ada.undo.undo(); ada.undo.redo(); ada.undo.undo();
      const spent = copyBookkeeping.work;
      await expectBoth(ada, ben, text => expect(text).toBe(full));
      return spent;
    } finally { dispose(); }
  };
  it('restoring, deleting and restoring 2,000 lines stays within K log K', async () => {
    // Each line is a paragraph, its text node's property map and its characters; undo looks each up a few times.
    const spent = new Map<number, number>();
    for (const lines of [500, 2_000]) {
      const items = lines * 3;
      spent.set(lines, await work(lines));
      expect(spent.get(lines), `${lines} lines`).toBeLessThanOrEqual(16 * items * Math.log2(items));
    }
    // Four times the lines: about 4.8 times the work at K log K, 16 times when quadratic.
    expect(spent.get(2_000)! / spent.get(500)!, 'growth from 500 to 2,000 lines').toBeLessThan(6);
  }, 120_000);
});

describe('a large undo keeps its text-map tidy O(K log K) (T9.57) @p:col-3', () => {
  const work = async (lines: number) => {
    const { ada, ben, dispose } = await pair(() => {
      for (let i = 0; i < lines; i++) $getRoot().append($createParagraphNode().append($createTextNode('Line ' + i + '.')));
    });
    try {
      const full = ada.text();
      // A line removed and a character cut from each line kept: delete ranges of their own, in blocks the step changed.
      ada.step(() => {
        $getRoot().getChildren().forEach((line, i) => {
          if (i % 2 === 1) line.remove();
          else ((line as ElementNode).getFirstChild() as TextNode).spliceText(0, 1, '');
        });
      });
      tidyBookkeeping.work = 0;
      ada.undo.undo(); ada.undo.redo(); ada.undo.undo();
      const spent = tidyBookkeeping.work;
      await expectBoth(ada, ben, text => expect(text).toBe(full));
      return spent;
    } finally { dispose(); }
  };
  it('undo, redo and undo of cutting into 2,000 lines stays within K log K', async () => {
    const spent = new Map<number, number>();
    for (const lines of [500, 2_000]) {
      spent.set(lines, await work(lines));
      expect(spent.get(lines), 'the tidy looks at the lines it changed').toBeGreaterThan(lines);
      const items = lines * 3;
      expect(spent.get(lines), lines + ' lines').toBeLessThanOrEqual(16 * items * Math.log2(items));
    }
    expect(spent.get(2_000)! / spent.get(500)!, 'growth from 500 to 2,000 lines').toBeLessThan(6);
  }, 120_000);
});

describe('with a co-editor in the note, her redo puts her line back in place (T9.57) @p:col-3', () => {
  const live = (...peers: Peer[]) => { for (const at of peers) (at.doc as Y.Doc & { _redoInPlace?: boolean })._redoInPlace = true; };
  for (const separate of [false, true]) {
    it('her undo and redo of her new line before his words in it arrive: one line holds both' + (separate ? ', Enter and typing two steps' : ''), async () => {
      const { ada, ben, dispose } = await pair(() => $getRoot().append($createParagraphNode().append($createTextNode('Intro.'))));
      try {
        live(ada, ben);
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
        await settle();
        expect(ada.text(), 'her undo takes her line').toBe('Intro.');
        for (let i = 0; i < steps; i++) ada.undo.redo();
        await settle();
        expect(ada.text(), 'her redo brings it back').toBe('Intro.\n\nAlpha');
        await expectBoth(ada, ben, text => expect(text, 'his words join her line').toBe('Intro.\n\nAlpha BEN'));
        for (let i = 0; i < steps; i++) ada.undo.undo();
        await expectBoth(ada, ben, text => expect(text, 'her undo again takes only her own words').toBe('Intro.\n\n BEN'));
      } finally { dispose(); }
    });
  }
});
