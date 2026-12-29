// A random test of the keep rule (T9.57): three copies type, delete characters and blocks, convert lines, add lists,
// nest them and tables, undo and redo, and go offline and reconnect, their updates delivered in random orders. Once
// everything is delivered the three read the same, and no character is gone unless a copy that showed it deleted it.
// A fourth copy, on published Yjs (test/fixtures/yjs-published), receives every update too: it loses words the
// patched copies keep, which shows the check can fail. Every failure names its seed; KEEP_RANDOM_SEED moves the range.
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import * as published from '../test/fixtures/yjs-published/yjs.mjs';
import { addBlock, allText, blocksUnder, indexIn, newDoc, ownText, read, REMOTE, rootOf } from './keep-test-support.ts';
// keep-api:start
import { encodeOldFormState } from './keep-rule.ts';
// keep-api:end

/** Published Yjs, typed as the installed one: the same API. */
const PY = published as unknown as typeof Y;

const SCHEDULES = 200;
const STEPS = 60;
const FIRST_SEED = Number(process.env.KEEP_RANDOM_SEED ?? 1);
/** Every character a copy types is new: one code point each, from here up. */
const FIRST_CHAR = 0x4e00;
const TEXT_BLOCKS = new Set(['paragraph', 'heading', 'listitem']);

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Peer {
  name: string;
  doc: Y.Doc;
  root: Y.XmlText;
  undo: Y.UndoManager;
  online: boolean;
  inbox: Uint8Array[];
}

/** The typed characters `root` shows. */
function shown(root: Y.XmlText): Set<string> {
  const out = new Set<string>();
  for (const char of allText(root)) if (char.codePointAt(0)! >= FIRST_CHAR) out.add(char);
  return out;
}

function runSchedule(seed: number) {
  const random = rng(seed);
  const int = (n: number) => Math.floor(random() * n);
  const pick = <T>(list: readonly T[]): T => list[int(list.length)];
  const typed = new Set<string>();
  /** Characters a copy that showed them deleted: they may be gone. */
  const licensed = new Set<string>();
  let nextChar = FIRST_CHAR;
  const fresh = (n: number) => {
    let text = '';
    for (let i = 0; i < n; i += 1) {
      const char = String.fromCodePoint(nextChar++);
      typed.add(char);
      text += char;
    }
    return text;
  };
  const log: string[] = [];
  const observer = newDoc(PY, 100);
  const observerInbox: Uint8Array[] = [];
  const peers: Peer[] = [1, 2, 3].map((client) => {
    const doc = newDoc(Y, client);
    const root = rootOf(Y, doc);
    return { name: 'p' + client, doc, root, undo: new Y.UndoManager(root, { captureTimeout: 0 }), online: true, inbox: [] };
  });
  for (const peer of peers) {
    peer.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE || !peer.online) return;
      for (const other of peers) if (other !== peer) other.inbox.push(update);
      observerInbox.push(update);
    });
  }
  addBlock(Y, peers[0].root, 0, 'paragraph', fresh(4));
  addBlock(Y, peers[0].root, 1, 'paragraph', fresh(4));
  for (const peer of peers.slice(1)) Y.applyUpdate(peer.doc, Y.encodeStateAsUpdate(peers[0].doc), REMOTE);
  for (const peer of peers) peer.inbox.length = 0;
  for (const peer of peers) peer.undo.clear();

  const deliverOne = (): boolean => {
    const ready = peers.filter((peer) => peer.online && peer.inbox.length > 0);
    const choices = ready.length + (observerInbox.length > 0 ? 1 : 0);
    if (choices === 0) return false;
    const choice = int(choices);
    if (choice === ready.length) {
      const [update] = observerInbox.splice(int(observerInbox.length), 1);
      PY.applyUpdate(observer, update, REMOTE);
    } else {
      const peer = ready[choice];
      const [update] = peer.inbox.splice(int(peer.inbox.length), 1);
      Y.applyUpdate(peer.doc, update, REMOTE);
    }
    return true;
  };
  const reconnect = (peer: Peer) => {
    peer.online = true;
    for (const other of peers) {
      if (other === peer || !other.online) continue;
      other.inbox.push(Y.encodeStateAsUpdate(peer.doc, Y.encodeStateVector(other.doc)));
      peer.inbox.push(Y.encodeStateAsUpdate(other.doc, Y.encodeStateVector(peer.doc)));
    }
    observerInbox.push(Y.encodeStateAsUpdate(peer.doc));
  };
  const textBlocks = (peer: Peer) => blocksUnder(peer.root).filter(({ block }) => TEXT_BLOCKS.has(String(block.getAttribute('__type'))));
  const typeOf = (block: Y.XmlText) => String(block.getAttribute('__type'));

  /** One local edit on `peer`; returns what it did. */
  const edit = (peer: Peer, roll: number): string => {
    if (roll < 0.3) {
      const targets = textBlocks(peer);
      if (!targets.length) {
        addBlock(Y, peer.root, int(peer.root.length + 1), 'paragraph', fresh(2));
        return 'adds a line to an empty note';
      }
      const { block } = pick(targets);
      const index = int(block.length + 1);
      block.insert(index, fresh(1 + int(3)));
      return 'types into a ' + typeOf(block) + ' at ' + index;
    }
    if (roll < 0.4) {
      const targets = textBlocks(peer).filter(({ block }) => block.length > 0);
      if (!targets.length) return 'finds nothing to delete';
      const { block } = pick(targets);
      const index = int(block.length);
      const length = 1 + int(Math.min(3, block.length - index));
      block.delete(index, length);
      return 'deletes ' + length + ' from a ' + typeOf(block);
    }
    if (roll < 0.52) {
      const all = blocksUnder(peer.root);
      if (!all.length) return 'finds no block to delete';
      const { block, parent } = pick(all);
      parent.delete(indexIn(parent, block), 1);
      return 'deletes a ' + typeOf(block);
    }
    if (roll < 0.58) {
      const targets = blocksUnder(peer.root).filter(({ block }) => typeOf(block) === 'paragraph' || typeOf(block) === 'heading');
      if (!targets.length) return 'finds nothing to convert';
      const { block, parent } = pick(targets);
      const text = ownText(block);
      const index = indexIn(parent, block);
      const type = typeOf(block) === 'paragraph' ? 'heading' : 'paragraph';
      peer.doc.transact(() => {
        parent.delete(index, 1);
        addBlock(Y, parent, index, type, text);
      });
      return 'converts a line to a ' + type;
    }
    if (roll < 0.66) {
      const index = int(peer.root.length + 1);
      const kind = int(3);
      peer.doc.transact(() => {
        if (kind === 0) addBlock(Y, peer.root, index, 'paragraph', fresh(1 + int(3)));
        else if (kind === 1) addBlock(Y, addBlock(Y, peer.root, index, 'list'), 0, 'listitem', fresh(1 + int(3)));
        else {
          const row = addBlock(Y, addBlock(Y, peer.root, index, 'table'), 0, 'tablerow');
          for (let c = 0; c < 2; c += 1) addBlock(Y, addBlock(Y, row, c, 'tablecell'), 0, 'paragraph', fresh(1 + int(2)));
        }
      });
      return 'adds a ' + ['line', 'list', 'table'][kind] + ' at ' + index;
    }
    if (roll < 0.71) {
      const items = blocksUnder(peer.root).filter(({ block }) => typeOf(block) === 'listitem');
      if (!items.length) return 'finds no list item to nest in';
      const { block } = pick(items);
      peer.doc.transact(() => addBlock(Y, addBlock(Y, block, block.length, 'list'), 0, 'listitem', fresh(1 + int(2))));
      return 'nests a list';
    }
    if (roll < 0.82) return peer.undo.undo() ? 'undoes' : 'has nothing to undo';
    return peer.undo.redo() ? 'redoes' : 'has nothing to redo';
  };

  for (let step = 0; step < STEPS; step += 1) {
    const roll = random();
    const peer = pick(peers);
    if (roll < 0.25) {
      let n = 1 + int(6);
      while (n > 0 && deliverOne()) n -= 1;
      log.push(step + ': delivers');
    } else if (roll < 0.3) {
      if (peer.online) peer.online = false;
      else reconnect(peer);
      log.push(step + ': ' + peer.name + (peer.online ? ' reconnects' : ' goes offline'));
    } else {
      const before = shown(peer.root);
      const did = edit(peer, random());
      const after = shown(peer.root);
      for (const char of before) if (!after.has(char)) licensed.add(char);
      log.push(step + ': ' + peer.name + ' ' + did + (peer.online ? '' : ' (offline)'));
    }
  }
  for (const peer of peers) if (!peer.online) reconnect(peer);
  let delivering = true;
  while (delivering) delivering = deliverOne();
  for (const from of peers) {
    for (const to of peers) if (from !== to) Y.applyUpdate(to.doc, Y.encodeStateAsUpdate(from.doc, Y.encodeStateVector(to.doc)), REMOTE);
  }
  for (const peer of peers) PY.applyUpdate(observer, Y.encodeStateAsUpdate(peer.doc), REMOTE);

  const problems: string[] = [];
  const reads = peers.map((peer) => read(peer.root));
  if (reads[1] !== reads[0] || reads[2] !== reads[0]) problems.push('the copies read differently:\n  ' + reads.join('\n  '));
  const kept = shown(peers[0].root);
  const lost = [...typed].filter((char) => !licensed.has(char) && !kept.has(char));
  if (lost.length) problems.push(lost.length + ' typed characters lost that no copy showing them deleted: ' + lost.join(''));
  const observed = shown(rootOf(PY, observer));
  const publishedLost = [...typed].filter((char) => !licensed.has(char) && !observed.has(char)).length;
  // keep-api:start
  const earlier = newDoc(PY, 101);
  PY.applyUpdate(earlier, encodeOldFormState(peers[0].doc));
  if (read(rootOf(PY, earlier)) !== reads[0]) problems.push('the old form reads differently on published Yjs');
  // keep-api:end
  return { problems, publishedLost, log };
}

it('converges and loses no character that no copy showing it deleted, over ' + SCHEDULES + ' random schedules', () => {
  const failures: string[] = [];
  let publishedLosses = 0;
  for (let i = 0; i < SCHEDULES; i += 1) {
    const seed = FIRST_SEED + i;
    try {
      const { problems, publishedLost, log } = runSchedule(seed);
      if (problems.length) failures.push('seed ' + seed + ': ' + problems.join('; ') + '\n    ' + log.slice(-25).join('\n    '));
      if (publishedLost > 0) publishedLosses += 1;
    } catch (error) {
      failures.push('seed ' + seed + ' threw: ' + (error instanceof Error ? error.stack ?? error.message : String(error)));
    }
  }
  if (failures.length) {
    console.error('keep-random: ' + failures.length + ' of ' + SCHEDULES + ' schedules failed, seeds ' +
      failures.map((failure) => failure.split(/[ :]/)[1]).join(', ') + ' (KEEP_RANDOM_SEED=<seed> starts the range there)');
  }
  expect(failures.slice(0, 3), failures.length + ' of ' + SCHEDULES + ' schedules failed').toEqual([]);
  // The negative control: the same schedules on published Yjs lose words, so the check above can fail.
  expect(publishedLosses).toBeGreaterThan(0);
});
