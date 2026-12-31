// A random agent edit over a board of pictures with comments on them and on their parts, while she types offline
// (docs/design/comments.md §15): the agent swaps, renames, moves, copies, replaces and removes pictures, in the note
// and in a table's cells, and edits and removes captions. Every comment ends on its own file's picture or detached and
// still readable, never on another picture (a picture replaced in place keeps them, marked), and what she typed stays unless its block was removed.
// PICTURE_FUZZ_RUNS sets the number of cases (a few in CI; thousands by hand).
// @p:mean-1 @p:agt-1
import fc from 'fast-check';
import { $getRoot, $isElementNode, $isTextNode, type LexicalNode, type TextNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { COMMENTS_CLIENT_META, DocComments, listComments } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { payloadDocsFor } from './payload-docs.ts';
import { bodyState, reconcileBody, ReconcileRefused } from './reconcile.ts';
import { exportDocMarkdown, importBody, serverWrite } from './server-doc.ts';

const RUNS = Number(process.env.PICTURE_FUZZ_RUNS ?? 25);

function storeFor(): DocStore {
  const meta = new Map([[COMMENTS_CLIENT_META, '']]);
  return { meta: (key: string) => meta.get(key) ?? null, setMeta: (key: string, value: string) => void meta.set(key, value) } as unknown as DocStore;
}

function share(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
  const target = payloadDocsFor(to);
  for (const [id, doc] of payloadDocsFor(from).docs) {
    const held = target.hold(id);
    Y.applyUpdate(held, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(held)), 'remote');
  }
}

function pictures(doc: Y.Doc): Y.Item[] {
  const out: Y.Item[] = [];
  const visit = (type: Y.AbstractType<unknown>): void => {
    for (let item = type._start; item; item = item.right) {
      if (item.deleted || !(item.content instanceof Y.ContentType)) continue;
      const inner = item.content.type;
      if (inner instanceof Y.XmlElement && inner.getAttribute('__type') === 'image') out.push(item);
      visit(inner as Y.AbstractType<unknown>);
    }
  };
  visit(doc.get('root', Y.XmlText) as unknown as Y.AbstractType<unknown>);
  return out;
}

const srcOf = (item: Y.Item) => String(((item.content as Y.ContentType).type as Y.XmlElement).getAttribute('__src'));

function on(item: Y.Item) {
  const at = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
  return { kind: 'block' as const, start: at, end: at };
}

function $textNode(node: LexicalNode, text: string): TextNode | null {
  if ($isTextNode(node)) return node.getTextContent() === text ? node : null;
  if ($isElementNode(node)) for (const child of node.getChildren()) {
    const found = $textNode(child, text);
    if (found) return found;
  }
  return null;
}

// ---- The board: blocks in the note, and a table of two columns whose cells hold a picture or words ----

interface Picture { kind: 'pic'; file: string; alt: string }
interface Caption { kind: 'cap'; id: number; text: string }
type Cell = Picture | { kind: 'text'; text: string };
interface Board { blocks: (Picture | Caption)[]; rows: [Cell, Cell][] }

const FILES = ['a', 'b', 'c', 'd', 'e'].map((name) => `assets/${name}.png`);

const render = (board: Board): string => {
  const cell = (c: Cell) => (c.kind === 'pic' ? `![${c.alt}](${c.file})` : c.text);
  const parts = board.blocks.map((b) => (b.kind === 'pic' ? `![${b.alt}](${b.file})` : b.text));
  if (board.rows.length) parts.push(['| Left | Right |', '| --- | --- |', ...board.rows.map(([l, r]) => `| ${cell(l)} | ${cell(r)} |`)].join('\n'));
  parts.push('The end.');
  return parts.join('\n\n');
};

const picture = fc.record({ kind: fc.constant('pic' as const), file: fc.constantFrom(...FILES), alt: fc.constantFrom('One', 'Two', 'Three') });
const board: fc.Arbitrary<Board> = fc.record({
  blocks: fc.array(fc.oneof(picture, fc.constant(null)), { minLength: 2, maxLength: 8 }),
  rows: fc.array(fc.tuple(fc.oneof(picture, fc.constant(null)), fc.oneof(picture, fc.constant(null))), { maxLength: 3 }),
}).map(({ blocks, rows }) => {
  let caption = 0;
  let words = 0;
  return {
    blocks: blocks.map((b) => b ?? { kind: 'cap' as const, id: caption, text: `Caption ${caption++} of the board.` }),
    rows: rows.map((row) => row.map((c) => c ?? { kind: 'text' as const, text: `cell ${words++}` }) as [Cell, Cell]),
  };
});

type Op =
  | { op: 'rename' | 'replace' | 'remove'; pick: number }
  | { op: 'swap'; pick: number; other: number }
  | { op: 'move' | 'copy'; pick: number; to: number }
  | { op: 'edit-caption' | 'remove-caption'; pick: number };
const op: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ op: fc.constantFrom('rename' as const, 'replace' as const, 'remove' as const), pick: fc.nat() }),
  fc.record({ op: fc.constant('swap' as const), pick: fc.nat(), other: fc.nat() }),
  fc.record({ op: fc.constantFrom('move' as const, 'copy' as const), pick: fc.nat(), to: fc.nat() }),
  fc.record({ op: fc.constantFrom('edit-caption' as const, 'remove-caption' as const), pick: fc.nat() }),
);

/** Each picture's place: a block's index, or a table cell. */
type Place = { block: number } | { row: number; col: 0 | 1 };

function placesOf(b: Board): Place[] {
  const out: Place[] = [];
  b.blocks.forEach((block, i) => { if (block.kind === 'pic') out.push({ block: i }); });
  b.rows.forEach((row, r) => row.forEach((cell, c) => { if (cell.kind === 'pic') out.push({ row: r, col: c as 0 | 1 }); }));
  return out;
}

const at = (b: Board, p: Place): Picture => ('block' in p ? b.blocks[p.block] : b.rows[p.row]![p.col]) as Picture;
const setAt = (b: Board, p: Place, v: Picture | null) => {
  if ('block' in p) {
    if (v) b.blocks[p.block] = v;
    else b.blocks.splice(p.block, 1);
  } else b.rows[p.row]![p.col] = v ?? { kind: 'text', text: 'emptied' };
};

let fresh = 0;
function apply(start: Board, ops: Op[]): Board {
  const b: Board = structuredClone(start);
  for (const o of ops) {
    const places = placesOf(b);
    const captions = b.blocks.map((block, i) => [block, i] as const).filter(([block]) => block.kind === 'cap');
    if (o.op === 'edit-caption' || o.op === 'remove-caption') {
      if (!captions.length) continue;
      const [block, i] = captions[o.pick % captions.length]!;
      if (o.op === 'remove-caption') b.blocks.splice(i, 1);
      else b.blocks[i] = { ...(block as Caption), text: `${(block as Caption).text} More words.` };
      continue;
    }
    if (!places.length) continue;
    const p = places[o.pick % places.length]!;
    const pic = at(b, p);
    if (o.op === 'rename') setAt(b, p, { ...pic, alt: `${pic.alt} renamed` });
    else if (o.op === 'replace') setAt(b, p, { ...pic, file: `assets/new-${fresh++}.png` });
    else if (o.op === 'remove') setAt(b, p, null);
    else if (o.op === 'swap') {
      const q = places[o.other % places.length]!;
      const other = at(b, q);
      setAt(b, p, { ...pic, file: other.file });
      setAt(b, q, { ...other, file: pic.file });
    } else if (o.op === 'move' || o.op === 'copy') {
      // A move or a copy, to a block's place in the note or into a cell.
      const cells = b.rows.length * 2;
      const blocks = b.blocks.length;
      const to = o.to % (blocks + 1 + cells);
      if (o.op === 'move') setAt(b, p, null);
      if (to <= blocks) b.blocks.splice(Math.min(to, b.blocks.length), 0, { ...pic });
      else {
        const k = to - blocks - 1;
        b.rows[Math.floor(k / 2)]![(k % 2) as 0 | 1] = { ...pic };
      }
    }
  }
  return b;
}

describe('a random agent edit over a board of commented pictures @p:mean-1 @p:agt-1', () => {
  it('every comment stays on its own file or detaches, readable; her words stay unless their block went', () => {
    let refused = 0;
    let landed = 0;
    let typing = 0;
    fc.assert(fc.property(board, fc.array(op, { minLength: 1, maxLength: 4 }), fc.nat(), fc.boolean(), (before, ops, typeSeed, parts) => {
      const after = apply(before, ops);
      const doc = new Y.Doc();
      importBody(doc, render(before));
      const comments = new DocComments(doc, storeFor());
      const files = new Map<string, string>();
      const known = new Set(pictures(doc).map(srcOf));
      pictures(doc).forEach((item, i) => {
        const id = `c${i}`;
        files.set(id, srcOf(item));
        const area = parts && i % 2 ? { area: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 } } : {};
        expect(comments.create({ author: 'ada', id, text: `On picture ${i}.`, anchor: on(item), ...area })).toMatchObject({ ok: true });
      });
      comments.flush();

      // She types into one caption, offline, while the agent's edit lands.
      const captions = before.blocks.filter((b): b is Caption => b.kind === 'cap');
      const typed = captions.length ? captions[typeSeed % captions.length]! : null;
      const peer = new Y.Doc();
      share(doc, peer);
      if (typed) serverWrite(peer, 'peer', () => { $textNode($getRoot(), typed.text)!.setTextContent(`${typed.text} PEER`); });

      const target = new Y.Doc();
      importBody(target, render(after));
      const was = exportDocMarkdown(doc);
      try {
        // False when the edit changes nothing.
        reconcileBody(doc, bodyState(target), 'agent-push');
      } catch (error) {
        if (!(error instanceof ReconcileRefused)) throw error;
        // A push refused changes nothing.
        expect(exportDocMarkdown(doc)).toBe(was);
        refused += 1;
        return;
      }
      landed += 1;
      expect(exportDocMarkdown(doc)).toBe(exportDocMarkdown(target));
      comments.flush();
      share(peer, doc);
      comments.flush();

      const rows = new Map(listComments(doc).map((row) => [row.id, row]));
      for (const [id, file] of files) {
        const row = rows.get(id);
        expect(row, `${id} is listed`).toBeDefined();
        expect(row!.text).toBe(`On picture ${id.slice(1)}.`);
        // On its own file, or on the picture that replaced it in place (marked "Picture changed" when it has a part):
        // never on a picture the note already held.
        if (row!.status === 'anchored' && row!.picture?.src !== file) {
          expect(known.has(row!.picture!.src), `${id} moved onto another picture`).toBe(false);
          if (row!.area) expect(row!.pictureChanged).toBe(true);
        }
        else expect(row!.pictureLabel, `${id} detached, still named`).toBeTruthy();
      }
      // Copies of one file that an edit moves past an edited caption are matched whole and the caption is made anew
      // (a known limit, comments.md §15), so her words are checked on boards without copies.
      const copies = [before, after].some((b) => new Set(placesOf(b).map((p) => at(b, p).file)).size < placesOf(b).length);
      if (typed && !copies && after.blocks.some((b) => b.kind === 'cap' && b.id === typed.id)) {
        typing += 1;
        expect(exportDocMarkdown(doc), 'what she typed stays').toContain('PEER');
      }
    }), { numRuns: RUNS });
    console.log(`picture fuzz: ${landed} edits landed, ${refused} refused, typing checked in ${typing}`);
  }, 60_000 + RUNS * 500);
});
