// T9.57 judge probe (throwaway branch, never merged). Yjs here is the keep-at-merge prototype with the undo repair and
// the storage step's collect flag (a doc flagged _collectKept collects deleted blocks as published Yjs does). It asks
// three questions of the two design steps and prints JUDGE lines; it asserts nothing.
// 1. Does the storage step's late-frame check flag a co-editor's first characters into an EMPTY line that the server
//    has collected (the item's origins are null, so only its parent names the collected block)?
// 2. Is a redo into a kept line that the server has since collected flagged, and what does each copy read after it?
// 3. Does the check, or a stricter form of it, flag ordinary frames: typing, a new line beside a collected block, and an
//    undo of a line delete by a person alone (the server collected the line at once)?
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode } from 'lexical';
import { describe, it } from 'vitest';
import * as Y from 'yjs';
import { importBody, serverWrite } from './server-doc.ts';

type Flagged = Y.Doc & { _collectKept?: boolean };
const REMOTE = 'remote';

function copyOf(doc: Y.Doc, collect = false): Flagged {
  const copy = new Y.Doc() as Flagged;
  copy._collectKept = collect;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc), REMOTE);
  return copy;
}
function collectInPlace(doc: Flagged): void {
  doc._collectKept = true;
  try {
    Y.transact(doc, (transaction) => {
      transaction.deleteSet = Y.createDeleteSetFromStructStore(doc.store);
    });
  } finally {
    doc._collectKept = false;
  }
}
function structAt(doc: Y.Doc, id: Y.ID): Y.Item | Y.GC | null {
  const list = doc.store.clients.get(id.client);
  if (!list || Y.getState(doc.store, id.client) <= id.clock) return null;
  return list[Y.findIndexSS(list, id.clock)] as Y.Item | Y.GC;
}
/** The storage step's check, as written in keep-storage.measure.test.ts on x/T9.57-storage-1. */
function stepCheck(doc: Y.Doc, update: Uint8Array): boolean {
  const { structs } = Y.decodeUpdate(update);
  const collected = (id: Y.ID | null): boolean => id !== null && structAt(doc, id) instanceof Y.GC;
  return structs.some((s) => s instanceof Y.Item && (collected(s.origin) || collected(s.rightOrigin) || (s.parent instanceof Y.ID && collected(s.parent))));
}
/** A stricter form: also flags an item whose parent is a block the server collected (an Item whose type is gone). */
function stricterCheck(doc: Y.Doc, update: Uint8Array): boolean {
  const { structs } = Y.decodeUpdate(update);
  const gc = (id: Y.ID | null): boolean => id !== null && structAt(doc, id) instanceof Y.GC;
  const parentGone = (id: Y.ID): boolean => {
    const at = structAt(doc, id);
    return at instanceof Y.GC || (at instanceof Y.Item && !(at.content instanceof Y.ContentType));
  };
  return structs.some((s) => s instanceof Y.Item && (gc(s.origin) || gc(s.rightOrigin) || (s.parent instanceof Y.ID && parentGone(s.parent))));
}
function describeItems(doc: Y.Doc, update: Uint8Array): unknown[] {
  const { structs } = Y.decodeUpdate(update);
  const name = (id: Y.ID | null) => {
    if (id === null) return null;
    const at = structAt(doc, id);
    if (at === null) return 'absent';
    if (at instanceof Y.GC) return 'GC';
    return `Item(${at.content.constructor.name}${at.deleted ? ', deleted' : ''})`;
  };
  return structs.filter((s): s is Y.Item => s instanceof Y.Item).map((s) => ({
    origin: name(s.origin), rightOrigin: name(s.rightOrigin), parent: s.parent instanceof Y.ID ? name(s.parent) : typeof s.parent === 'string' ? `root:${s.parent}` : null,
    content: s.content.constructor.name,
  }));
}
function take(doc: Y.Doc, act: () => void): Uint8Array[] {
  const out: Uint8Array[] = [];
  const listen = (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) out.push(update);
  };
  doc.on('update', listen);
  try {
    act();
  } finally {
    doc.off('update', listen);
  }
  return out;
}
const apply = (doc: Y.Doc, updates: Uint8Array[]) => {
  for (const update of updates) Y.applyUpdate(doc, update, REMOTE);
};
const relayed = (doc: Y.Doc, updates: Uint8Array[]): Uint8Array[] => {
  const out: Uint8Array[] = [];
  const listen = (update: Uint8Array) => {
    out.push(update);
  };
  doc.on('update', listen);
  try {
    apply(doc, updates);
  } finally {
    doc.off('update', listen);
  }
  return out;
};
const text = (doc: Y.Doc) => copyOf(doc).get('root', Y.XmlText).toString();
const log = (label: string, value: unknown) => console.log(`JUDGE ${label} ${JSON.stringify(value)}`);

// The binding's layout at the Yjs level, as in keep-at-merge.test.ts.
function block(content: string, type = 'paragraph'): Y.XmlText {
  const xml = new Y.XmlText();
  xml.setAttribute('__type', type);
  const map = new Y.Map<unknown>();
  map.set('__type', 'text');
  xml.insertEmbed(0, map);
  xml.insert(1, content);
  return xml;
}
function note(...lines: string[]): Y.Doc {
  const doc = new Y.Doc();
  const root = doc.get('root', Y.XmlText);
  doc.transact(() => lines.forEach((line, index) => root.insertEmbed(index, block(line))));
  return doc;
}
const rootOf = (doc: Y.Doc) => doc.get('root', Y.XmlText);
type Op = { insert?: unknown };
const embeds = (t: Y.XmlText): Y.XmlText[] => (t.toDelta() as Op[]).map((op) => op.insert).filter((v): v is Y.XmlText => v instanceof Y.XmlText);
const chars = (t: Y.XmlText): string => (t.toDelta() as Op[]).map((op) => (typeof op.insert === 'string' ? op.insert : op.insert instanceof Y.XmlText ? `[${chars(op.insert)}]` : '')).join('');
const read = (doc: Y.Doc): string[] => embeds(rootOf(doc)).map(chars);

describe('T9.57 judge probe', () => {
  it('Q1: first characters into an empty line the server collected, through the real binding', () => {
    const seed = new Y.Doc();
    importBody(seed, 'Intro.\n\nAlpha');
    const kept = copyOf(seed);
    const later = copyOf(seed);
    const ada = copyOf(seed);
    const ben = copyOf(seed);
    // Ada presses Enter at the end: an empty line. Everyone receives it.
    const made = take(ada, () => serverWrite(ada, 'ada', () => { $getRoot().append($createParagraphNode()); }));
    for (const doc of [kept, later, ben]) apply(doc, made);
    // Ada deletes the empty line. Ben has not seen that.
    const deleted = take(ada, () => serverWrite(ada, 'ada', () => { $getRoot().getLastChildOrThrow().remove(); }));
    apply(kept, deleted);
    apply(later, deleted);
    collectInPlace(later);
    // Ben types into the empty line.
    const typed = take(ben, () => serverWrite(ben, 'ben', () => {
      const line = $getRoot().getLastChild();
      if (!$isElementNode(line)) throw new Error('no line');
      line.append($createTextNode('BEN first words'));
    }));
    const items = typed.map((u) => describeItems(later, u));
    const flagged = { step: typed.some((u) => stepCheck(later, u)), stricter: typed.some((u) => stricterCheck(later, u)), stepOnKept: typed.some((u) => stepCheck(kept, u)), stricterOnKept: typed.some((u) => stricterCheck(kept, u)) };
    // Ordinary frames on the collected copy: typing into a live line, and a new line after the collected block.
    const ordinaryTyping = take(ada, () => serverWrite(ada, 'ada', () => {
      const first = $getRoot().getFirstChild();
      if (!$isElementNode(first)) throw new Error('no line');
      first.append($createTextNode(' more'));
    }));
    const ordinaryLine = take(ada, () => serverWrite(ada, 'ada', () => { $getRoot().append($createParagraphNode().append($createTextNode('Omega'))); }));
    const ordinary = [...ordinaryTyping, ...ordinaryLine];
    const falseAlarm = { step: ordinary.some((u) => stepCheck(later, u)), stricter: ordinary.some((u) => stricterCheck(later, u)), ordinaryItems: ordinaryLine.map((u) => describeItems(later, u)) };
    apply(kept, typed);
    apply(later, typed);
    apply(ada, typed);
    log('Q1 empty line', { items, flagged, falseAlarm, keptReads: text(kept), collectedReads: text(later), benReads: text(ben), adaReads: text(ada) });
  });

  it('Q2: his redo into a kept line the server has since collected (after W, or taken back at the limit)', () => {
    const seed = note('Intro.', 'Alpha');
    const ada = copyOf(seed);
    const ben = copyOf(seed);
    const kept = copyOf(seed);
    const later = copyOf(seed);
    const undo = new Y.UndoManager(rootOf(ben), { captureTimeout: 0, trackedOrigins: new Set(['ben']) });
    const typed = take(ben, () => ben.transact(() => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, ' BEN'); }, 'ben'));
    const deleted = take(ada, () => rootOf(ada).delete(1, 1));
    const fromKept = [...relayed(kept, deleted), ...relayed(kept, typed)];
    apply(later, deleted);
    apply(later, typed);
    apply(ben, deleted);
    apply(ada, fromKept.slice());
    const before = { ada: read(ada), ben: read(ben), kept: read(kept), later: read(later) };
    const undone = take(ben, () => { undo.undo(); });
    apply(kept, undone);
    apply(later, undone);
    apply(ada, undone);
    const afterUndo = { ben: read(ben), kept: read(kept), later: read(later) };
    collectInPlace(later); // W has passed, or the limit took it back
    const redone = take(ben, () => { undo.redo(); });
    const flagged = { step: redone.some((u) => stepCheck(later, u)), stricter: redone.some((u) => stricterCheck(later, u)), stepOnKept: redone.some((u) => stepCheck(kept, u)) };
    const items = redone.map((u) => describeItems(later, u));
    apply(kept, redone);
    apply(later, redone);
    log('Q2 redo after collection', { before, afterUndo, flagged, items, after: { ben: read(ben), kept: read(kept), collected: read(later), collectedReopened: read(copyOf(later)) } });
    undo.destroy();
  });

  it('Q3: a person alone deletes a line or a list and undoes it; the server collected at once', () => {
    for (const shape of ['line', 'list'] as const) {
      const seed = note('Intro.', 'Alpha', 'Omega');
      if (shape === 'list') {
        const list = new Y.XmlText();
        list.setAttribute('__type', 'list');
        rootOf(seed).insertEmbed(1, list);
        list.insertEmbed(0, block('one', 'listitem'));
        list.insertEmbed(1, block('two', 'listitem'));
      }
      const ada = copyOf(seed);
      const server = copyOf(seed, true); // alone: collected at once
      const undo = new Y.UndoManager(rootOf(ada), { captureTimeout: 0, trackedOrigins: new Set(['ada']) });
      const deleted = take(ada, () => ada.transact(() => rootOf(ada).delete(1, 1), 'ada'));
      apply(server, deleted);
      const undone = take(ada, () => { undo.undo(); });
      const flaggedUndo = { step: undone.some((u) => stepCheck(server, u)), stricter: undone.some((u) => stricterCheck(server, u)) };
      apply(server, undone);
      const afterUndo = { ada: read(ada), server: read(server) };
      const redone = take(ada, () => { undo.redo(); });
      const flaggedRedo = { step: redone.some((u) => stepCheck(server, u)), stricter: redone.some((u) => stricterCheck(server, u)) };
      apply(server, redone);
      const undoneAgain = take(ada, () => { undo.undo(); });
      const flaggedUndoAgain = { step: undoneAgain.some((u) => stepCheck(server, u)), stricter: undoneAgain.some((u) => stricterCheck(server, u)) };
      apply(server, undoneAgain);
      log(`Q3 alone ${shape}`, { flaggedUndo, afterUndo, flaggedRedo, afterRedo: read(server), flaggedUndoAgain, afterUndoAgain: { ada: read(ada), server: read(server) } });
      undo.destroy();
    }
  });

  it('Q4: alone, a word typed into a new line, then two undos (word, line) and two redos; the server collected at once', () => {
    const seed = note('Intro.');
    const ada = copyOf(seed);
    const server = copyOf(seed, true);
    const undo = new Y.UndoManager(rootOf(ada), { captureTimeout: 0, trackedOrigins: new Set(['ada']) });
    const steps: Uint8Array[][] = [];
    steps.push(take(ada, () => ada.transact(() => rootOf(ada).insertEmbed(1, (() => { const x = new Y.XmlText(); x.setAttribute('__type', 'paragraph'); return x; })()), 'ada')));
    steps.push(take(ada, () => ada.transact(() => { const line = embeds(rootOf(ada))[1]; const map = new Y.Map<unknown>(); map.set('__type', 'text'); line.insertEmbed(0, map); line.insert(1, 'Alpha'); }, 'ada')));
    for (const s of steps) apply(server, s);
    const flags: Record<string, unknown> = {};
    for (const [label, act] of [['undo word', () => undo.undo()], ['undo line', () => undo.undo()], ['redo line', () => undo.redo()], ['redo word', () => undo.redo()]] as const) {
      const out = take(ada, () => { act(); });
      flags[label] = { step: out.some((u) => stepCheck(server, u)), stricter: out.some((u) => stricterCheck(server, u)) };
      apply(server, out);
      flags[`${label} reads`] = { ada: read(ada), server: read(server) };
    }
    log('Q4 alone two steps', flags);
    undo.destroy();
  });
});
