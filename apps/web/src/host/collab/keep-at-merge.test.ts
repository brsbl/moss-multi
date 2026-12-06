// T9.57 prototype (throwaway branch, never merged): KEEP_AT_MERGE through the real binding. Editors wired as the vendored
// collaboration plugin wires them, joined through a relay that behaves as the DocDO's document does: it applies each
// client's update and sends on what its own copy emits. A link can hold its frames in flight, or drop and reconnect.
import * as current from '@lexical/yjs';
import type { Provider } from '@lexical/yjs';
import { $createParagraphNode, $createTextNode, $getRoot, type ElementNode, type TextNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { excludedPropertiesFor } from '@moss-multi/sync/excluded-properties';
import { bindRegisters } from '@moss-multi/sync/registers';
import * as published from '../../../../../packages/sync/test/fixtures/lexical-yjs-v1/index.mjs';
import { isOwnOrigin, syncUnderOrigin } from './origins.ts';
import { createBindingUndoManager } from './undo.ts';

const noop = () => {};
const provider = {
  awareness: { getLocalState: () => null, getStates: () => new Map(), on: noop, off: noop, setLocalState: noop, setLocalStateField: noop },
  connect: noop, disconnect: noop, on: noop, off: noop,
} as unknown as Provider;
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
/** The origin of everything a client applies from the relay. */
const LINK = Symbol('link');

/** `earlier`: a tab still on the binding as published, before this change. */
function peer(seed?: Y.Doc, earlier = false) {
  const { createBinding, syncLexicalUpdateToYjs, syncYjsChangesToLexical } = earlier ? published as typeof current : current;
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
  if (seed) Y.applyUpdate(doc, Y.encodeStateAsUpdate(seed), LINK);
  editor.update(noop, { discrete: true });
  const undo = createBindingUndoManager(binding);
  const text = () => editor.getEditorState().read(() => $getRoot().getTextContent());
  const edit = (fn: () => void) => editor.update(fn, { discrete: true });
  const step = (fn: () => void) => { edit(fn); undo.stopCapturing(); };
  return { doc, editor, undo, text, edit, step, dispose: () => { undo.destroy(); stop(); stopRegisters(); root.unobserveDeep(observer); doc.destroy(); } };
}
type Peer = ReturnType<typeof peer>;
interface Link { peer: Peer; up: Uint8Array[]; down: Uint8Array[]; holdUp: boolean; holdDown: boolean; dropped: boolean }

/** A note on a relay, and the people who open it. */
async function session(build: () => void) {
  const seeder = peer();
  seeder.editor.update(build, { discrete: true });
  const server = new Y.Doc();
  Y.applyUpdate(server, Y.encodeStateAsUpdate(seeder.doc));
  const links: Link[] = [];
  server.on('update', (update: Uint8Array, origin: unknown) => {
    for (const link of links) if (origin !== link && !link.dropped) link.down.push(update);
  });
  const open = (earlier = false) => {
    const joined = peer(server, earlier);
    const link: Link = { peer: joined, up: [], down: [], holdUp: false, holdDown: false, dropped: false };
    joined.doc.on('update', (update: Uint8Array, origin: unknown) => { if (origin !== LINK && !link.dropped) link.up.push(update); });
    links.push(link);
    return link;
  };
  /** Delivers everything not held, until nothing moves. */
  const flush = async () => {
    for (let round = 0; round < 6; round++) {
      for (const link of links) {
        if (link.dropped) continue;
        if (!link.holdUp) for (const update of link.up.splice(0)) Y.applyUpdate(server, update, link);
        if (!link.holdDown) for (const update of link.down.splice(0)) Y.applyUpdate(link.peer.doc, update, LINK);
      }
      await settle();
    }
  };
  /** The socket drops: nothing is sent or heard, and what was in flight is gone. */
  const drop = (link: Link) => { link.dropped = true; link.up.length = 0; link.down.length = 0; };
  /** The socket is back: each side sends the other what it lacks, the client's part first, as the DocDO applies them. */
  const reconnect = async (link: Link) => {
    link.dropped = false;
    const clientPart = Y.encodeStateAsUpdate(link.peer.doc, Y.encodeStateVector(server));
    const serverPart = Y.encodeStateAsUpdate(server, Y.encodeStateVector(link.peer.doc));
    Y.applyUpdate(server, clientPart, link);
    Y.applyUpdate(link.peer.doc, serverPart, LINK);
    await flush();
  };
  /** Everyone reads `want`, and so does someone who opens the note now. */
  const expectAll = async (want: string, message: string) => {
    await flush();
    for (const [index, link] of links.entries()) expect(link.peer.text(), `${message}: person ${index + 1}`).toBe(want);
    const later = peer(server);
    try { await settle(); expect(later.text(), `${message}: someone who opens the note now`).toBe(want); } finally { later.dispose(); }
    for (const link of links) {
      expect(Y.equalSnapshots(Y.snapshot(link.peer.doc), Y.snapshot(server)), `${message}: every copy holds the same structs and names the same deletes`).toBe(true);
    }
  };
  return { server, open, flush, drop, reconnect, expectAll, dispose: () => { for (const link of links) link.peer.dispose(); server.destroy(); seeder.dispose(); } };
}

const paragraph = (index: number) => $getRoot().getChildAtIndex(index) as ElementNode;
const textAt = (index: number) => paragraph(index).getFirstChild() as TextNode;
const typeAt = (index: number, offset: number, text: string) => () => textAt(index).spliceText(offset, 0, text);
const intro = () => $getRoot().append($createParagraphNode().append($createTextNode('Intro.')));
const newLine = () => $getRoot().append($createParagraphNode().append($createTextNode('Alpha')));

describe('KEEP_AT_MERGE: a co-editor\'s words survive the undo or delete of the line they were typed into', () => {
  it('the line undone while his words are in flight: they stay, in a line of their own', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open(); const carol = note.open();
      ada.peer.step(newLine);
      await note.expectAll('Intro.\n\nAlpha', 'the new line');
      ben.holdUp = true;
      ben.peer.edit(typeAt(1, 5, ' BEN'));
      await note.flush();
      ada.peer.undo.undo();
      await note.flush();
      expect(ada.peer.text(), 'Ada\'s Cmd+Z takes her line').toBe('Intro.');
      expect(carol.peer.text()).toBe('Intro.');
      expect(ben.peer.text(), 'Ben keeps his words when her undo reaches him').toBe('Intro.\n\n BEN');
      ben.holdUp = false;
      await note.expectAll('Intro.\n\n BEN', 'his words arrive');
      // He types on; his words get a text node of their own.
      ben.peer.edit(typeAt(1, 4, ' more'));
      await note.expectAll('Intro.\n\n BEN more', 'he types on');
      // Her redo puts her word back beside his.
      ada.peer.undo.redo();
      await note.flush();
      for (const link of [ada, ben, carol]) {
        expect(link.peer.text(), 'her redo').toContain('Alpha');
        expect(link.peer.text(), 'her redo').toContain(' BEN more');
      }
      await note.expectAll(ada.peer.text(), 'after her redo');
    } finally { note.dispose(); }
  });

  it('the word undone (the line stays) while his words are in flight: they stay in the line', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open(); const carol = note.open();
      ada.peer.step(() => $getRoot().append($createParagraphNode()));
      ada.peer.step(() => paragraph(1).append($createTextNode('Alpha')));
      await note.expectAll('Intro.\n\nAlpha', 'the new line and word');
      ben.holdUp = true;
      ben.peer.edit(typeAt(1, 5, ' BEN'));
      await note.flush();
      ada.peer.undo.undo();
      await note.flush();
      expect(ada.peer.text(), 'Ada\'s Cmd+Z takes her word').toBe('Intro.\n\n');
      expect(ben.peer.text(), 'Ben keeps his words').toBe('Intro.\n\n BEN');
      ben.holdUp = false;
      await note.expectAll('Intro.\n\n BEN', 'his words arrive');
      expect(carol.peer.text()).toBe('Intro.\n\n BEN');
      ben.peer.edit(typeAt(1, 4, '!'));
      await note.expectAll('Intro.\n\n BEN!', 'he types on');
    } finally { note.dispose(); }
  });

  it('undo, then redo, before his words arrive: her word is back and his words are kept', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open();
      ada.peer.step(newLine);
      await note.expectAll('Intro.\n\nAlpha', 'the new line');
      ben.holdUp = true;
      ben.peer.edit(typeAt(1, 5, ' BEN'));
      await note.flush();
      ada.peer.undo.undo(); await note.flush();
      ada.peer.undo.redo(); await note.flush();
      expect(ada.peer.text()).toBe('Intro.\n\nAlpha');
      ben.holdUp = false;
      await note.flush();
      expect(ada.peer.text()).toContain('Alpha');
      expect(ada.peer.text()).toContain(' BEN');
      expect(ada.peer.text().split('Alpha').length, 'her word once').toBe(2);
      await note.expectAll(ada.peer.text(), 'after his words arrive');
    } finally { note.dispose(); }
  });

  it('her socket is down, he types into her line, she undoes it and reconnects: his words are kept', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open();
      ada.peer.step(newLine);
      await note.expectAll('Intro.\n\nAlpha', 'the new line');
      note.drop(ada);
      ben.peer.edit(typeAt(1, 5, ' BEN-MEANWHILE'));
      await note.flush();
      ada.peer.undo.undo();
      await settle();
      expect(ada.peer.text()).toBe('Intro.');
      await note.reconnect(ada);
      await note.expectAll('Intro.\n\n BEN-MEANWHILE', 'after she reconnects');
    } finally { note.dispose(); }
  });

  it('the line deleted by hand while his words are in flight, and while her delete is in flight: they stay', async () => {
    for (const held of ['his words', 'her delete'] as const) {
      const note = await session(intro);
      try {
        const ada = note.open(); const ben = note.open();
        ada.peer.step(newLine);
        await note.expectAll('Intro.\n\nAlpha', 'the new line');
        if (held === 'his words') {
          ben.holdUp = true;
          ben.peer.edit(typeAt(1, 5, ' BEN'));
          await note.flush();
          ada.peer.edit(() => paragraph(1).remove());
          await note.flush();
          expect(ben.peer.text(), 'Ben keeps his words when her delete reaches him').toBe('Intro.\n\n BEN');
          ben.holdUp = false;
        } else {
          // She deletes the line before his words reach her; her delete reaches the server after them.
          ada.holdUp = true; ada.holdDown = true;
          ben.peer.edit(typeAt(1, 5, ' BEN'));
          await note.flush();
          ada.peer.edit(() => paragraph(1).remove());
          await settle();
          expect(ada.peer.text()).toBe('Intro.');
          ada.holdDown = false;
          await note.flush();
          expect(ada.peer.text(), 'his words reach her under the line she deleted').toBe('Intro.\n\n BEN');
          ada.holdUp = false;
        }
        await note.expectAll('Intro.\n\n BEN', `${held} held`);
      } finally { note.dispose(); }
    }
  });

  it('words the deleter had seen go with the line (the control)', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open();
      ada.peer.step(newLine);
      await note.flush();
      ben.peer.edit(typeAt(1, 5, ' BEN'));
      await note.expectAll('Intro.\n\nAlpha BEN', 'his words reach her');
      ada.peer.edit(() => paragraph(1).remove());
      await note.expectAll('Intro.', 'she deletes the line she can see');
    } finally { note.dispose(); }
  });

  it('the word undone, he types on, she redoes: her word and his words, each once, on every copy', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open(); const carol = note.open();
      ada.peer.step(() => $getRoot().append($createParagraphNode()));
      ada.peer.step(() => paragraph(1).append($createTextNode('Alpha')));
      await note.expectAll('Intro.\n\nAlpha', 'the new line and word');
      ben.holdUp = true;
      ben.peer.edit(typeAt(1, 5, ' BEN'));
      await note.flush();
      ada.peer.undo.undo();
      await note.flush();
      ben.peer.edit(typeAt(1, 4, '!'));
      ben.holdUp = false;
      await note.expectAll('Intro.\n\n BEN!', 'his words arrive, with the ones he typed after her undo reached him');
      ada.peer.undo.redo();
      await note.flush();
      const text = ada.peer.text();
      expect(text.split('Alpha').length, 'her word once').toBe(2);
      expect(text.split(' BEN!').length, 'his words once').toBe(2);
      await note.expectAll(text, 'after her redo');
      // And everyone can still type in that line.
      carol.peer.edit(() => paragraph(1).getLastDescendant()!.selectEnd().insertText(' CAROL'));
      ada.peer.edit(() => $getRoot().append($createParagraphNode().append($createTextNode('Tail.'))));
      await note.expectAll(`${text} CAROL\n\nTail.`, 'later typing');
    } finally { note.dispose(); }
  });

  it('a kept line that someone empties goes away; a line typed into again stays', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open(); const carol = note.open();
      ada.peer.step(newLine);
      await note.expectAll('Intro.\n\nAlpha', 'the new line');
      ben.holdUp = true;
      ben.peer.edit(typeAt(1, 5, ' BEN'));
      await note.flush();
      ada.peer.undo.undo();
      await note.flush();
      ben.holdUp = false;
      await note.expectAll('Intro.\n\n BEN', 'his words arrive');
      carol.peer.edit(() => textAt(1).remove());
      await note.expectAll('Intro.', 'the kept line goes with its last character');
    } finally { note.dispose(); }
  });

  it('observed, not wanted: a tab still on the earlier binding deletes the kept words of the word case for everyone', async () => {
    const note = await session(intro);
    try {
      const ada = note.open(); const ben = note.open(); const old = note.open(true);
      ada.peer.step(() => $getRoot().append($createParagraphNode()));
      ada.peer.step(() => paragraph(1).append($createTextNode('Alpha')));
      await note.flush();
      ben.holdUp = true;
      ben.peer.edit(typeAt(1, 5, ' BEN'));
      await note.flush();
      ada.peer.undo.undo();
      await note.flush();
      ben.holdUp = false;
      await note.flush();
      console.log(`MIXED ${JSON.stringify({ ada: ada.peer.text(), ben: ben.peer.text(), old: old.peer.text() })}`);
      expect(old.peer.text(), 'the earlier binding does not show them').not.toContain('BEN');
      expect(ada.peer.text(), 'and its delete reaches everyone').not.toContain('BEN');
      expect(ben.peer.text()).not.toContain('BEN');
    } finally { note.dispose(); }
  });
});

// T9.57 repair 1: Cmd+Z and Cmd+Shift+Z in a kept line, through the body's undo stack (undo.ts).
/** Ada made a line (after an earlier step of hers when `earlier`); Ben's words in it were in flight when she undid it. */
async function keptLine(note: Awaited<ReturnType<typeof session>>, earlier = false) {
  const ada = note.open(); const ben = note.open(); const carol = note.open();
  if (earlier) ada.peer.step(typeAt(0, 6, ' ada'));
  const top = earlier ? 'Intro. ada' : 'Intro.';
  ada.peer.step(newLine);
  await note.expectAll(`${top}\n\nAlpha`, 'the new line');
  ben.holdUp = true;
  ben.peer.step(typeAt(1, 5, ' BEN'));
  await note.flush();
  ada.peer.undo.undo();
  await note.flush();
  ben.holdUp = false;
  await note.expectAll(`${top}\n\n BEN`, 'his words are kept');
  return { ada, ben, carol, top };
}

describe('KEEP_AT_MERGE repair 1: undo and redo in a kept line', () => {
  it('his own Cmd+Z takes his kept words and the line; his Cmd+Shift+Z brings both back, on every copy', async () => {
    const note = await session(intro);
    try {
      const { ben } = await keptLine(note);
      expect(ben.peer.undo.undo(), 'his Cmd+Z undoes something').not.toBeNull();
      await note.expectAll('Intro.', 'his Cmd+Z: the kept line goes with his words');
      expect(ben.peer.undo.redo(), 'his Cmd+Shift+Z redoes something').not.toBeNull();
      await note.expectAll('Intro.\n\n BEN', 'his Cmd+Shift+Z: his words are back, in their line');
      ben.peer.undo.undo();
      await note.expectAll('Intro.', 'his Cmd+Z again');
      ben.peer.undo.redo();
      await note.expectAll('Intro.\n\n BEN', 'his Cmd+Shift+Z again');
      ben.peer.step(typeAt(1, 4, '!'));
      await note.expectAll('Intro.\n\n BEN!', 'he types on in the line that came back');
    } finally { note.dispose(); }
  });

  it('whoever deletes the kept words gets them back, in their line, with Cmd+Z', async () => {
    for (const who of ['ada', 'ben', 'carol'] as const) {
      const note = await session(intro);
      try {
        const people = await keptLine(note, true);
        const person = people[who];
        person.peer.step(() => textAt(1).remove());
        await note.expectAll('Intro. ada', `${who} deletes the kept words; the line goes with them`);
        expect(person.peer.undo.undo(), `${who}'s Cmd+Z undoes the delete`).not.toBeNull();
        await note.expectAll('Intro. ada\n\n BEN', `${who}'s Cmd+Z: the words are back, in their line`);
        person.peer.undo.redo();
        await note.expectAll('Intro. ada', `${who}'s Cmd+Shift+Z deletes them again`);
        person.peer.undo.undo();
        await note.expectAll('Intro. ada\n\n BEN', `${who}'s second Cmd+Z`);
      } finally { note.dispose(); }
    }
  });

  it('her Cmd+Z after his words came back takes only her own earlier step', async () => {
    const note = await session(intro);
    try {
      const { ada } = await keptLine(note, true);
      ada.peer.undo.undo();
      await note.expectAll('Intro.\n\n BEN', 'her Cmd+Z takes her earlier word and leaves his line');
      ada.peer.undo.undo();
      await note.expectAll('Intro.\n\n BEN', 'nothing of hers is left: her Cmd+Z changes nothing');
      ada.peer.undo.redo(); ada.peer.undo.redo();
      await note.expectAll('Intro. ada\n\nAlpha\n\n BEN', 'her two Cmd+Shift+Z: her word, then her line above his');
    } finally { note.dispose(); }
  });

  it('redo after both: his words and her line come back, each once, whichever redoes first', async () => {
    for (const first of ['ada', 'ben'] as const) {
      const note = await session(intro);
      try {
        const { ada, ben } = await keptLine(note);
        ben.peer.undo.undo();
        await note.expectAll('Intro.', 'his Cmd+Z');
        for (const person of first === 'ada' ? [ada, ben] : [ben, ada]) {
          expect(person.peer.undo.redo(), `${first} first: each redo restores something`).not.toBeNull();
          await note.flush();
        }
        await note.expectAll('Intro.\n\nAlpha\n\n BEN', `both redo, ${first} first`);
        // Then each undoes again: her line goes, his words go, nothing else.
        ada.peer.undo.undo();
        await note.expectAll('Intro.\n\n BEN', `${first} first: her Cmd+Z takes her line`);
        ben.peer.undo.undo();
        await note.expectAll('Intro.', `${first} first: his Cmd+Z takes his words`);
      } finally { note.dispose(); }
    }
  });

  it('both redo at the same moment, each unseen by the other: her line and his words, each once, on every copy', async () => {
    const note = await session(intro);
    try {
      const { ada, ben } = await keptLine(note);
      ben.peer.undo.undo();
      await note.expectAll('Intro.', 'his Cmd+Z');
      ada.holdUp = true; ada.holdDown = true;
      ben.peer.undo.redo();
      ada.peer.undo.redo();
      await note.flush();
      ada.holdUp = false; ada.holdDown = false;
      await note.expectAll('Intro.\n\nAlpha\n\n BEN', 'both redo at once');
    } finally { note.dispose(); }
  });
});
