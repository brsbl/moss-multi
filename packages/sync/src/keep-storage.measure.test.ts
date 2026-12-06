// T9.57 storage measurement (throwaway branch, never merged). With the keep-at-merge rule a deleted block keeps its
// skeleton so a co-editor's late words can still find it. This file measures, through the patched Yjs and the real
// importer and binding: what a kept block costs in structs and stored bytes, shape by shape; what the same block costs
// once collected (published Yjs's cost, the cost today); how many kept blocks a heavily edited note accumulates; and
// whether a frame that arrives for a block collected meanwhile can be told apart before it is applied. Printed as
// STORAGE lines; asserted only where a figure would otherwise be wrong.
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, $parseSerializedNode, type ElementNode, type SerializedLexicalNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { structCount } from './note-size.ts';
import { importBody, serverWrite } from './server-doc.ts';

/** The patched Yjs of this branch reads this flag: a doc that has it collects deleted blocks as published Yjs does. */
type Flagged = Y.Doc & { _collectKept?: boolean };
const REMOTE = 'remote';

const size = (doc: Y.Doc) => ({ structs: structCount(doc), bytes: Y.encodeStateAsUpdate(doc).byteLength });

function copyOf(doc: Y.Doc, collect = false): Flagged {
  const copy = new Y.Doc() as Flagged;
  copy._collectKept = collect;
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc), REMOTE);
  return copy;
}

/** A block of the note: a text type embedded in its parent (a paragraph, a list item, a table row, a link). */
const isBlock = (struct: Y.Item | Y.GC): struct is Y.Item =>
  struct instanceof Y.Item && struct.parentSub === null && struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlText;

function deadBlocks(doc: Y.Doc): number {
  let dead = 0;
  for (const structs of doc.store.clients.values()) for (const struct of structs) if (isBlock(struct) && struct.deleted) dead += 1;
  return dead;
}

/**
 * Collects every kept dead block in place, as a server would once its time has passed: the doc is flagged and a local
 * transaction names every deleted range again, so the transaction's cleanup collects and merges them. Returns the bytes
 * of the update that transaction emitted (a build would send none).
 */
function collectInPlace(doc: Flagged): number {
  let emitted = 0;
  const listen = (update: Uint8Array) => {
    emitted += update.byteLength;
  };
  doc.on('update', listen);
  doc._collectKept = true;
  try {
    Y.transact(doc, (transaction) => {
      transaction.deleteSet = Y.createDeleteSetFromStructStore(doc.store);
    });
  } finally {
    doc._collectKept = false;
    doc.off('update', listen);
  }
  return emitted;
}

/** Whether `update` inserts under a block `doc` has collected: an item whose origin, right origin or parent is a GC struct there. */
function insertsUnderCollected(doc: Y.Doc, update: Uint8Array): boolean {
  const { structs } = Y.decodeUpdate(update);
  const collected = (id: Y.ID | null): boolean => {
    if (id === null) return false;
    const list = doc.store.clients.get(id.client);
    if (!list || Y.getState(doc.store, id.client) <= id.clock) return false;
    return list[Y.findIndexSS(list, id.clock)] instanceof Y.GC;
  };
  return structs.some((struct) => struct instanceof Y.Item && (collected(struct.origin) || collected(struct.rightOrigin) || (struct.parent instanceof Y.ID && collected(struct.parent))));
}

type Op = { insert?: unknown };
/** The index in `type` of each embedded block or decorator, in order. */
function unitIndexes(type: Y.XmlText): number[] {
  const out: number[] = [];
  let index = 0;
  for (const op of type.toDelta() as Op[]) {
    if (typeof op.insert === 'string') {
      index += op.insert.length;
      continue;
    }
    if (op.insert instanceof Y.XmlText || op.insert instanceof Y.XmlElement) out.push(index);
    index += 1;
  }
  return out;
}
function firstBlockOfType(root: Y.XmlText, type: string): Y.XmlText {
  for (const op of root.toDelta() as Op[]) if (op.insert instanceof Y.XmlText && op.insert.getAttribute('__type') === type) return op.insert;
  throw new Error(`no ${type} block`);
}

interface Shape {
  name: string;
  markdown: (count: number) => string;
  /** The type whose units are deleted: the root, or the first block of a type (a list's items, a table's rows). */
  container: string | null;
}

const COUNT = 300;
const SHAPES: Shape[] = [
  { name: 'one-line paragraph', markdown: (n) => Array.from({ length: n }, (_, i) => `Line ${i} with a few words in it.`).join('\n\n'), container: null },
  { name: 'formatted paragraph (bold, italic, code, link)', markdown: (n) => Array.from({ length: n }, (_, i) => `Line ${i} with **bold**, *italic*, \`code\` and a [link](https://example.invalid/${i}).`).join('\n\n'), container: null },
  { name: 'heading', markdown: (n) => Array.from({ length: n }, (_, i) => `## Heading ${i}`).join('\n\n'), container: null },
  { name: 'quote', markdown: (n) => Array.from({ length: n }, (_, i) => `> Quote ${i} with a few words.`).join('\n\n'), container: null },
  { name: 'list item', markdown: (n) => Array.from({ length: n }, (_, i) => `- Item ${i} with a few words`).join('\n'), container: 'list' },
  { name: 'task item', markdown: (n) => Array.from({ length: n }, (_, i) => `- [ ] Task ${i} with a few words`).join('\n'), container: 'list' },
  { name: 'list item with a nested item', markdown: (n) => Array.from({ length: n }, (_, i) => `- Item ${i}\n  - Child ${i}`).join('\n'), container: 'list' },
  { name: 'table row (two cells)', markdown: (n) => ['| Name | Value |', '| --- | --- |', ...Array.from({ length: n }, (_, i) => `| row ${i} | value ${i} |`)].join('\n'), container: 'table' },
  { name: 'whole two-by-two table', markdown: (n) => Array.from({ length: n }, (_, i) => `| A${i} | B${i} |\n| --- | --- |\n| c${i} | d${i} |`).join('\n\n'), container: null },
  { name: 'code block (a payload block, not kept by the rule)', markdown: (n) => Array.from({ length: n }, (_, i) => `\`\`\`\ncode ${i}\n\`\`\``).join('\n\n'), container: null },
];

describe('T9.57 storage: what a kept block costs, and what collecting it gives back', () => {
  it('prints structs and bytes per deleted unit, kept and collected, for each shape', () => {
    const results: Record<string, unknown>[] = [];
    for (const shape of SHAPES) {
      const seed = new Y.Doc();
      importBody(seed, shape.markdown(COUNT));
      const kept = copyOf(seed);
      const alone = copyOf(seed, true);
      const client = copyOf(seed);
      client.on('update', (update: Uint8Array, origin: unknown) => {
        if (origin === REMOTE) return;
        Y.applyUpdate(kept, update, REMOTE);
        Y.applyUpdate(alone, update, REMOTE);
      });
      const root = client.get('root', Y.XmlText);
      const container = shape.container === null ? root : firstBlockOfType(root, shape.container);
      const units = unitIndexes(container);
      const full = size(kept);
      // Every unit but the first, one delete each, last first, each its own transaction (as separate deletes are).
      for (const at of units.slice(1).reverse()) container.delete(at, 1);
      const deleted = units.length - 1;
      const keptSize = size(kept);
      const reopenedKept = size(copyOf(kept));
      const collectedAtOnce = size(alone);
      const collectedOnReload = size(copyOf(kept, true));
      const later = copyOf(kept);
      const emitted = collectInPlace(later);
      const collectedLater = size(later);
      const per = (a: { structs: number; bytes: number }, b: { structs: number; bytes: number }) => ({
        structs: Math.round(((a.structs - b.structs) / deleted) * 100) / 100,
        bytes: Math.round(((a.bytes - b.bytes) / deleted) * 10) / 10,
      });
      results.push({
        shape: shape.name, units: units.length, deleted, full, kept: keptSize, reopenedKept, collectedAtOnce, collectedOnReload, collectedLater,
        emittedByInPlaceCollection: emitted,
        livePerUnit: per(full, collectedAtOnce),
        keptPerDeletedUnitBeyondCollected: per(keptSize, collectedAtOnce),
        deadBlocksKept: deadBlocks(kept), deadBlocksAfterCollection: deadBlocks(later),
      });
      expect(alone.get('root', Y.XmlText).toString()).toBe(kept.get('root', Y.XmlText).toString());
    }
    for (const result of results) console.log(`STORAGE shape ${JSON.stringify(result)}`);
  }, 300_000);

  it('a frame for a kept block revives it; for a collected block it is told apart before it applies, and applying it loses the words', () => {
    const seed = new Y.Doc();
    importBody(seed, 'Intro.\n\nAlpha');
    const kept = copyOf(seed);
    const later = copyOf(seed);
    const ada = copyOf(seed);
    const ben = copyOf(seed);
    const take = (from: Y.Doc, act: () => void): Uint8Array[] => {
      const out: Uint8Array[] = [];
      const listen = (update: Uint8Array, origin: unknown) => {
        if (origin !== REMOTE) out.push(update);
      };
      from.on('update', listen);
      try {
        act();
      } finally {
        from.off('update', listen);
      }
      return out;
    };
    const deletes = take(ada, () => ada.get('root', Y.XmlText).delete(unitIndexes(ada.get('root', Y.XmlText))[1], 1));
    for (const update of deletes) {
      Y.applyUpdate(kept, update, REMOTE);
      Y.applyUpdate(later, update, REMOTE);
    }
    collectInPlace(later as Flagged);
    // Ben has not seen the delete: he types after "Alpha".
    const typed = take(ben, () => serverWrite(ben, 'ben', () => {
      const line = $getRoot().getLastChild();
      if (!$isElementNode(line)) throw new Error('no line');
      line.append($createTextNode(' BEN typed this'));
    }));
    const flagged = { kept: typed.some((update) => insertsUnderCollected(kept, update)), collected: typed.some((update) => insertsUnderCollected(later, update)) };
    // An ordinary frame into a live line of the collected copy is not flagged.
    const ordinary = take(ada, () => serverWrite(ada, 'ada', () => {
      const first = $getRoot().getFirstChild();
      if (!$isElementNode(first)) throw new Error('no line');
      first.append($createTextNode(' more'));
    }));
    const falseAlarm = ordinary.some((update) => insertsUnderCollected(later, update));
    for (const update of typed) {
      Y.applyUpdate(kept, update, REMOTE);
      Y.applyUpdate(later, update, REMOTE);
    }
    const text = (doc: Y.Doc) => copyOf(doc).get('root', Y.XmlText).toString().length;
    const result = { flagged, falseAlarm, keptReads: kept.get('root', Y.XmlText).toDelta().length, keptChars: text(kept), collectedChars: text(later) };
    console.log(`STORAGE late ${JSON.stringify(result)}`);
    expect(flagged).toEqual({ kept: false, collected: true });
    expect(falseAlarm).toBe(false);
  }, 120_000);

  it('prints how many kept blocks a heavily edited note accumulates, and what they cost against collecting them at once', () => {
    let seed = 12_345;
    const random = () => (seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648;
    const pick = <T,>(items: T[]): T => items[Math.floor(random() * items.length)];
    const start = new Y.Doc();
    importBody(start, Array.from({ length: 300 }, (_, i) => `Line ${i} of a working draft with some words in it.`).join('\n\n'));
    const kept = copyOf(start);
    const alone = copyOf(start, true);
    const ada = copyOf(start);
    ada.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return;
      Y.applyUpdate(kept, update, REMOTE);
      Y.applyUpdate(alone, update, REMOTE);
    });
    const ops: Record<string, number> = {};
    const checkpoints: Record<string, unknown>[] = [];
    const heading = () => $parseSerializedNode({ type: 'heading', tag: 'h2', children: [], direction: null, format: '', indent: 0, version: 1 } as unknown as SerializedLexicalNode) as ElementNode;
    const write = (mutate: () => void) => serverWrite(ada, 'ada', mutate);
    const TOTAL = 3_000;
    const startedAt = performance.now();
    for (let n = 1; n <= TOTAL; n += 1) {
      const roll = random();
      const kind = roll < 0.4 ? 'type' : roll < 0.55 ? 'split' : roll < 0.7 ? 'merge' : roll < 0.75 ? 'delete' : roll < 0.85 ? 'convert' : 'paste-and-undo';
      ops[kind] = (ops[kind] ?? 0) + 1;
      if (kind === 'paste-and-undo') {
        let at = 0;
        write(() => {
          const blocks = $getRoot().getChildren();
          at = Math.floor(random() * blocks.length);
          let after = blocks[at];
          for (let i = 0; i < 10; i += 1) {
            const p = $createParagraphNode().append($createTextNode(`pasted ${n}.${i}`));
            after.insertAfter(p);
            after = p;
          }
        });
        write(() => {
          for (const block of $getRoot().getChildren().slice(at + 1, at + 11)) block.remove();
        });
      } else {
        write(() => {
          const blocks = $getRoot().getChildren().filter($isElementNode);
          const block = pick(blocks);
          if (kind === 'type') {
            const texts = block.getAllTextNodes();
            if (texts.length === 0) block.append($createTextNode(`w${n}`));
            else {
              const text = texts[texts.length - 1];
              text.setTextContent(`${text.getTextContent()} w${n}`);
            }
          } else if (kind === 'split') {
            const text = block.getAllTextNodes().find((node) => node.getTextContentSize() >= 2);
            if (!text) return;
            const [, right] = text.splitText(Math.floor(text.getTextContentSize() / 2));
            if (!right) return;
            const next = $createParagraphNode();
            block.insertAfter(next);
            next.append(right, ...right.getNextSiblings());
          } else if (kind === 'merge') {
            const prev = block.getPreviousSibling();
            if (!$isElementNode(prev)) return;
            prev.append(...block.getChildren());
            block.remove();
          } else if (kind === 'delete') {
            if (blocks.length > 1) block.remove();
          } else {
            const next = block.getType() === 'paragraph' ? heading() : $createParagraphNode();
            next.append(...block.getChildren());
            block.replace(next);
          }
        });
      }
      if (n % 500 === 0) {
        const keptSize = size(kept);
        const aloneSize = size(alone);
        checkpoints.push({
          ops: n, blocks: kept.get('root', Y.XmlText).toDelta().length, deadBlocks: deadBlocks(kept),
          kept: keptSize, collectedAtOnce: aloneSize, extraStructs: keptSize.structs - aloneSize.structs, extraBytes: keptSize.bytes - aloneSize.bytes,
          collectedOnReload: size(copyOf(kept, true)),
          seconds: Math.round((performance.now() - startedAt) / 100) / 10,
        });
      }
    }
    expect(alone.get('root', Y.XmlText).toString()).toBe(kept.get('root', Y.XmlText).toString());
    console.log(`STORAGE workload ${JSON.stringify({ ops, checkpoints })}`);
  }, 600_000);
});
