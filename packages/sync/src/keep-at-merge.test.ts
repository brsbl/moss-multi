// T9.57 prototype (throwaway branch, never merged): KEEP_AT_MERGE, the rule in the patched Yjs. A delete removes what
// its author's copy held and nothing else: a block that is deleted while it holds, or later receives, text its deleter
// never saw stays (or comes back) holding that text, on every copy, whatever order the updates arrive in.
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { exportDocMarkdown, importBody, serverWrite } from './server-doc.ts';

const REMOTE = 'remote';

/** A block as the binding stores it: a text holding a text node's map, then that node's characters. */
function block(text: string, type = 'paragraph'): Y.XmlText {
  const xml = new Y.XmlText();
  xml.setAttribute('__type', type);
  const map = new Y.Map<unknown>();
  map.set('__type', 'text');
  xml.insertEmbed(0, map);
  xml.insert(1, text);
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
const embeds = (text: Y.XmlText): Y.XmlText[] => (text.toDelta() as Op[]).map(op => op.insert).filter((value): value is Y.XmlText => value instanceof Y.XmlText);
const chars = (text: Y.XmlText): string => (text.toDelta() as Op[]).map(op => (typeof op.insert === 'string' ? op.insert : op.insert instanceof Y.XmlText ? `[${chars(op.insert)}]` : '')).join('');
/** The index in `text` of its character number `at`, counting the embeds before it. */
function indexOfChar(text: Y.XmlText, at: number): number {
  let index = 0;
  for (const op of text.toDelta() as Op[]) {
    if (typeof op.insert !== 'string') { index += 1; continue; }
    if (at < op.insert.length) return index + at;
    at -= op.insert.length; index += op.insert.length;
  }
  throw new Error('no such character');
}
/** Each live block's characters, nested blocks in brackets. */
const read = (doc: Y.Doc): string[] => embeds(rootOf(doc)).map(chars);
const types = (doc: Y.Doc): unknown[] => embeds(rootOf(doc)).map(xml => xml.getAttribute('__type'));
function fork(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc), REMOTE);
  return copy;
}
/** The updates `doc` makes itself while `act` runs. */
function made(doc: Y.Doc, act: () => void): Uint8Array[] {
  const updates: Uint8Array[] = [];
  const listen = (update: Uint8Array, origin: unknown) => { if (origin !== REMOTE) updates.push(update); };
  doc.on('update', listen);
  try { act(); } finally { doc.off('update', listen); }
  return updates;
}
/** What a relay sends on: the updates `doc` emits while it applies `updates`. */
function relayed(doc: Y.Doc, updates: Uint8Array[]): Uint8Array[] {
  const out: Uint8Array[] = [];
  const listen = (update: Uint8Array) => { out.push(update); };
  doc.on('update', listen);
  try { for (const update of updates) Y.applyUpdate(doc, update, REMOTE); } finally { doc.off('update', listen); }
  return out;
}
const apply = (doc: Y.Doc, updates: Uint8Array[]) => { for (const update of updates) Y.applyUpdate(doc, update, REMOTE); };
function same(...docs: Y.Doc[]) {
  for (const doc of docs.slice(1)) {
    expect(read(doc), 'every copy reads the same').toEqual(read(docs[0]));
    expect(Y.equalSnapshots(Y.snapshot(doc), Y.snapshot(docs[0])), 'every copy holds the same structs and names the same deletes').toBe(true);
  }
}

describe('KEEP_AT_MERGE: a delete removes what its author saw, and nothing else', () => {
  it('text that reaches a block after its delete revives the block, as itself, on every copy and in either order', () => {
    const seed = note('Intro.', 'Alpha');
    const [ada, ben, server, other] = [fork(seed), fork(seed), fork(seed), fork(seed)];
    const typed = made(ben, () => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, ' BEN'); });
    const deleted = made(ada, () => rootOf(ada).delete(1, 1));
    expect(read(ada)).toEqual(['Intro.']);
    // The server hears the delete first, then the text; it relays what its own copy emits.
    const relayDelete = relayed(server, deleted);
    expect(read(server)).toEqual(['Intro.']);
    const relayText = relayed(server, typed);
    expect(read(server)).toEqual(['Intro.', ' BEN']);
    expect(types(server), 'the block is back as what it was').toEqual(['paragraph', 'paragraph']);
    // The typist hears the delete over his own text: his words stay.
    apply(ben, relayDelete);
    expect(read(ben)).toEqual(['Intro.', ' BEN']);
    expect(types(ben)).toEqual(['paragraph', 'paragraph']);
    // The deleter hears the text: the block comes back holding it.
    apply(ada, relayText);
    expect(read(ada)).toEqual(['Intro.', ' BEN']);
    // A copy that hears them the other way round, and one opened later.
    apply(other, typed); apply(other, deleted);
    expect(read(other)).toEqual(['Intro.', ' BEN']);
    same(server, ada, ben, other, fork(server));
    // And a copy rebuilt from each one's whole state.
    same(server, fork(ada), fork(ben), fork(other));
  });

  it('text the deleter had seen goes with the block (the control)', () => {
    const seed = note('Intro.', 'Alpha');
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const typed = made(ben, () => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, ' BEN'); });
    apply(ada, relayed(server, typed));
    const deleted = made(ada, () => rootOf(ada).delete(1, 1));
    apply(ben, relayed(server, deleted));
    for (const doc of [ada, ben, server]) expect(read(doc)).toEqual(['Intro.']);
    same(server, ada, ben, fork(server));
  });

  it('a nested block revives with the blocks above it; its deleted siblings stay deleted', () => {
    const seed = new Y.Doc();
    const list = new Y.XmlText(); list.setAttribute('__type', 'list');
    rootOf(seed).insertEmbed(0, block('Intro.'));
    rootOf(seed).insertEmbed(1, list);
    list.insertEmbed(0, block('one', 'listitem')); list.insertEmbed(1, block('two', 'listitem')); list.insertEmbed(2, block('three', 'listitem'));
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const typed = made(ben, () => { const item = embeds(embeds(rootOf(ben))[1])[1]; item.insert(item.length, 'BEN'); });
    const deleted = made(ada, () => rootOf(ada).delete(1, 1));
    const relayDelete = relayed(server, deleted);
    const relayText = relayed(server, typed);
    apply(ben, relayDelete); apply(ada, relayText);
    for (const doc of [ada, ben, server]) {
      expect(read(doc)).toEqual(['Intro.', '[BEN]']);
      const again = embeds(rootOf(doc))[1];
      expect(again.getAttribute('__type')).toBe('list');
      expect(embeds(again).map(item => item.getAttribute('__type'))).toEqual(['listitem']);
    }
    same(server, ada, ben, fork(server));
  });

  it('a revived block goes when its last kept character is deleted, on every copy', () => {
    const seed = note('Intro.', 'Alpha');
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const typed = made(ben, () => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, 'BEN'); });
    const deleted = made(ada, () => rootOf(ada).delete(1, 1));
    apply(ben, relayed(server, deleted)); apply(ada, relayed(server, typed));
    const carol = fork(server);
    expect(read(carol)).toEqual(['Intro.', 'BEN']);
    const emptied = made(carol, () => { const line = embeds(rootOf(carol))[1]; line.delete(0, line.length); });
    expect(read(carol), 'the copy that deleted the characters').toEqual(['Intro.']);
    const relay = relayed(server, emptied);
    apply(ada, relay); apply(ben, relay);
    for (const doc of [ada, ben, server]) expect(read(doc)).toEqual(['Intro.']);
    same(server, ada, ben, carol, fork(server));
  });

  it('a redo after the block was revived restores the deleter\'s block beside the one that holds the kept text', () => {
    const seed = note('Intro.');
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const undo = new Y.UndoManager(rootOf(ada), { captureTimeout: 0 });
    const created = made(ada, () => rootOf(ada).insertEmbed(1, block('Alpha')));
    apply(ben, relayed(server, created));
    const typed = made(ben, () => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, ' BEN'); });
    const undone = made(ada, () => undo.undo());
    expect(read(ada)).toEqual(['Intro.']);
    apply(ben, relayed(server, undone));
    apply(ada, relayed(server, typed));
    for (const doc of [ada, ben, server]) expect(read(doc)).toEqual(['Intro.', ' BEN']);
    const redone = made(ada, () => undo.redo());
    apply(ben, relayed(server, redone));
    for (const doc of [ada, ben, server]) expect(read(doc)).toEqual(['Intro.', 'Alpha', ' BEN']);
    same(server, ada, ben, fork(server));
    undo.destroy();
  });

  it('the server\'s export and a server write read a note that holds kept text, and write nothing to delete it', () => {
    for (const how of ['line', 'word'] as const) {
      const live = new Y.Doc();
      importBody(live, 'Intro.\n\nAlpha');
      const [ada, ben] = [fork(live), fork(live)];
      const typed = made(ben, () => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, 'BEN'); });
      const deleted = made(ada, () => {
        if (how === 'line') rootOf(ada).delete(1, 1);
        else { const line = embeds(rootOf(ada))[1]; line.delete(0, line.length); }
      });
      apply(live, deleted); apply(live, typed);
      expect(read(live), how).toEqual(['Intro.', 'BEN']);
      expect(exportDocMarkdown(live, 'note').trim(), `${how}: the export shows the kept text`).toBe('Intro.\n\nBEN');
      serverWrite(live, 'test', () => { $getRoot().append($createParagraphNode().append($createTextNode('Tail.'))); });
      expect(exportDocMarkdown(live, 'note').trim(), `${how}: a server write keeps it`).toBe('Intro.\n\nBEN\n\nTail.');
      apply(ada, [Y.encodeStateAsUpdate(live, Y.encodeStateVector(ada))]);
      apply(ben, [Y.encodeStateAsUpdate(live, Y.encodeStateVector(ben))]);
      apply(ben, deleted);
      same(live, ada, ben, fork(live));
    }
  });

  it('random edits, deletes and deliveries: every copy ends the same, and a character is gone only if a delete named it', () => {
    for (let seed = 1; seed <= 150; seed++) {
      let state = seed * 2654435761 >>> 0;
      const random = (below: number) => {
        state = state + 0x6d2b79f5 >>> 0;
        let t = state;
        t = Math.imul(t ^ t >>> 15, t | 1);
        t ^= t + Math.imul(t ^ t >>> 7, t | 61);
        return Math.floor(((t ^ t >>> 14) >>> 0) / 4294967296 * below);
      };
      const start = note('', '', '');
      const server = fork(start);
      const peers = [0, 1, 2].map(() => ({ doc: fork(start), up: [] as Uint8Array[], down: [] as Uint8Array[] }));
      for (const peer of peers) peer.doc.on('update', (update: Uint8Array, origin: unknown) => { if (origin !== REMOTE) peer.up.push(update); });
      server.on('update', (update: Uint8Array, origin: unknown) => { for (const peer of peers) if (peer !== origin) peer.down.push(update); });
      const typed = new Set<string>(); const named = new Set<string>();
      let next = 0;
      for (let step = 0; step < 80; step++) {
        const peer = peers[random(peers.length)];
        const root = rootOf(peer.doc);
        const lines = embeds(root);
        const pick = random(10);
        if (pick < 4 && lines.length > 0) {
          const line = lines[random(lines.length)];
          const char = String.fromCharCode(0x4e00 + next++);
          typed.add(char);
          line.insert(random(line.length + 1), char);
        } else if (pick < 5 && lines.length > 0) {
          const index = random(lines.length);
          for (const char of chars(lines[index])) named.add(char);
          root.delete(index, 1);
        } else if (pick < 6) {
          root.insertEmbed(random(lines.length + 1), block(''));
        } else if (pick < 7 && lines.length > 0) {
          const line = lines[random(lines.length)];
          const text = chars(line);
          if (text.length > 0) {
            const at = random(text.length);
            named.add(text[at]);
            line.delete(indexOfChar(line, at), 1);
          }
        } else if (pick < 9) {
          for (const update of peer.up.splice(0, 1 + random(3))) Y.applyUpdate(server, update, peer);
        } else {
          for (const update of peer.down.splice(0, 1 + random(3))) Y.applyUpdate(peer.doc, update, REMOTE);
        }
      }
      for (let round = 0; round < 4; round++) {
        for (const peer of peers) {
          for (const update of peer.up.splice(0)) Y.applyUpdate(server, update, peer);
          for (const update of peer.down.splice(0)) Y.applyUpdate(peer.doc, update, REMOTE);
        }
      }
      const expected = [...typed].filter(char => !named.has(char)).sort().join('');
      const reopened = fork(server);
      for (const [index, doc] of [server, reopened, ...peers.map(peer => peer.doc)].entries()) {
        const held = read(doc).join('').replace(/[[\]]/g, '');
        expect([...held].sort().join(''), `seed ${seed}, copy ${index}: exactly the characters no delete named, each once`).toBe(expected);
        expect(read(doc), `seed ${seed}, copy ${index}: reads as the server does`).toEqual(read(server));
        expect(Y.equalSnapshots(Y.snapshot(doc), Y.snapshot(server)), `seed ${seed}, copy ${index}: same structs and names`).toBe(true);
      }
    }
  });
});

// T9.57 repair 1, at the level of Yjs: the undo manager tracks only its person's origin, as the binding's does, so the
// transaction in which a kept block dies (origin null) is in nobody's step.
describe('KEEP_AT_MERGE repair 1: undo and redo of the characters a kept block died with', () => {
  it('his undo empties the kept line, which dies; his redo brings it back, as itself, on every copy', () => {
    const seed = note('Intro.', 'Alpha');
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const undo = new Y.UndoManager(rootOf(ben), { captureTimeout: 0, trackedOrigins: new Set(['ben']) });
    const typed = made(ben, () => ben.transact(() => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, ' BEN'); }, 'ben'));
    const deleted = made(ada, () => rootOf(ada).delete(1, 1));
    apply(ben, relayed(server, deleted)); apply(ada, relayed(server, typed));
    for (const doc of [ada, ben, server]) expect(read(doc)).toEqual(['Intro.', ' BEN']);
    const kept = embeds(rootOf(server))[1];
    const undone = made(ben, () => { expect(undo.undo(), 'his undo').not.toBeNull(); });
    apply(ada, relayed(server, undone));
    for (const doc of [ada, ben, server]) expect(read(doc), 'his undo: the line goes').toEqual(['Intro.']);
    const redone = made(ben, () => { expect(undo.redo(), 'his redo').not.toBeNull(); });
    apply(ada, relayed(server, redone));
    for (const doc of [ada, ben, server]) expect(read(doc), 'his redo: the line is back').toEqual(['Intro.', ' BEN']);
    expect(embeds(rootOf(server))[1], 'the same block, not a copy').toBe(kept);
    expect(embeds(rootOf(server))[1].getAttribute('__type'), 'with its attributes').toBe('paragraph');
    same(server, ada, ben, fork(server));
    undo.destroy();
  });

  it('someone deletes the kept text; their undo brings it back in its block, on every copy', () => {
    const seed = note('Intro.', 'Alpha');
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const typed = made(ben, () => { const line = embeds(rootOf(ben))[1]; line.insert(line.length, ' BEN'); });
    const deleted = made(ada, () => rootOf(ada).delete(1, 1));
    apply(ben, relayed(server, deleted)); apply(ada, relayed(server, typed));
    const undo = new Y.UndoManager(rootOf(ada), { captureTimeout: 0, trackedOrigins: new Set(['ada']) });
    const emptied = made(ada, () => ada.transact(() => { const line = embeds(rootOf(ada))[1]; line.delete(0, line.length); }, 'ada'));
    apply(ben, relayed(server, emptied));
    for (const doc of [ada, ben, server]) expect(read(doc), 'emptied: the kept line goes').toEqual(['Intro.']);
    const undone = made(ada, () => { expect(undo.undo(), 'her undo').not.toBeNull(); });
    apply(ben, relayed(server, undone));
    for (const doc of [ada, ben, server]) expect(read(doc), 'her undo: his words are back in their line').toEqual(['Intro.', ' BEN']);
    const redone = made(ada, () => { expect(undo.redo(), 'her redo').not.toBeNull(); });
    apply(ben, relayed(server, redone));
    for (const doc of [ada, ben, server]) expect(read(doc), 'her redo deletes them again').toEqual(['Intro.']);
    same(server, ada, ben, fork(server));
    undo.destroy();
  });

  it('a kept list item: his undo takes the item and the list; his redo brings both back, as themselves', () => {
    const seed = new Y.Doc();
    const list = new Y.XmlText(); list.setAttribute('__type', 'list');
    rootOf(seed).insertEmbed(0, block('Intro.'));
    rootOf(seed).insertEmbed(1, list);
    list.insertEmbed(0, block('one', 'listitem')); list.insertEmbed(1, block('two', 'listitem'));
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const undo = new Y.UndoManager(rootOf(ben), { captureTimeout: 0, trackedOrigins: new Set(['ben']) });
    const typed = made(ben, () => ben.transact(() => { const item = embeds(embeds(rootOf(ben))[1])[1]; item.insert(item.length, 'BEN'); }, 'ben'));
    const deleted = made(ada, () => rootOf(ada).delete(1, 1));
    apply(ben, relayed(server, deleted)); apply(ada, relayed(server, typed));
    for (const doc of [ada, ben, server]) expect(read(doc)).toEqual(['Intro.', '[BEN]']);
    const undone = made(ben, () => { undo.undo(); });
    apply(ada, relayed(server, undone));
    for (const doc of [ada, ben, server]) expect(read(doc), 'his undo: the item and the list go').toEqual(['Intro.']);
    const redone = made(ben, () => { expect(undo.redo(), 'his redo').not.toBeNull(); });
    apply(ada, relayed(server, redone));
    for (const doc of [ada, ben, server]) {
      expect(read(doc), 'his redo: the item and its list are back').toEqual(['Intro.', '[BEN]']);
      const again = embeds(rootOf(doc))[1];
      expect(again.getAttribute('__type')).toBe('list');
      expect(embeds(again).map(item => item.getAttribute('__type'))).toEqual(['listitem']);
    }
    same(server, ada, ben, fork(server));
    undo.destroy();
  });

  it('a judgment, pinned: her redo into a line a peer deleted (never kept) revives that line, holding only her redone text', () => {
    const seed = note('Intro.', 'Beta');
    const [ada, ben, server] = [fork(seed), fork(seed), fork(seed)];
    const undo = new Y.UndoManager(rootOf(ada), { captureTimeout: 0, trackedOrigins: new Set(['ada']) });
    const typed = made(ada, () => ada.transact(() => { const line = embeds(rootOf(ada))[1]; line.insert(line.length, ' ada'); }, 'ada'));
    apply(ben, relayed(server, typed));
    const undone = made(ada, () => { undo.undo(); });
    apply(ben, relayed(server, undone));
    // Ben, who sees "Beta" and no " ada", deletes the line.
    const deleted = made(ben, () => rootOf(ben).delete(1, 1));
    apply(ada, relayed(server, deleted));
    for (const doc of [ada, ben, server]) expect(read(doc)).toEqual(['Intro.']);
    const redone = made(ada, () => { undo.redo(); });
    apply(ben, relayed(server, redone));
    for (const doc of [ada, ben, server]) expect(read(doc), 'her redo revives the line with only her text').toEqual(['Intro.', ' ada']);
    same(server, ada, ben, fork(server));
    undo.destroy();
  });
});
