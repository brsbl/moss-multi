// A cut picture's comments follow it to where its cut is pasted back (docs/design/comments.md §15). The cut detaches them
// as any removal does, and the DocDO remembers who removed each picture, which one, and its source. The tab that cut it,
// having pasted that cut back once, names each comment, the picture now holding it and the one the cut took; the DocDO
// moves them, in one write, only for the person and sign-in session that removed it, for that very removal, once, while
// still detached and not deleted, and only onto a live picture with the very same source that person put in.
import { $getRoot, $isElementNode, $parseSerializedNode, type LexicalNode, type SerializedLexicalNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { picturesWithSource } from '@moss-multi/core/picture-comment';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { encodeFollowFrame, encodeFollowFrames, FOLLOW_MAX, type PictureFollow } from '@moss-multi/protocol/sync';
import { sha256Hex } from '../../src/doc/bases.ts';
import { listComments } from '../../src/doc/comments.ts';
import { scene, type Peer, type Scene } from './comments-scene.ts';

const BOARD = 'A board.\n\n![The collar](assets/collar.jpg)\n\nWords.\n\n![The cuff](assets/cuff.jpg)\n\nThe end.';
const AREA = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };
const ADA = { role: 'editor', id: 'ada', session: 'ada-laptop' };

function $pictures(): LexicalNode[] {
  const out: LexicalNode[] = [];
  const visit = (node: LexicalNode) => {
    if (node.getType() === 'image') out.push(node);
    if ($isElementNode(node)) for (const child of node.getChildren()) visit(child);
  };
  visit($getRoot());
  return out;
}

const altOf = (node: LexicalNode) => (node.exportJSON() as { altText?: string }).altText;
const positionOf = (item: Y.Item) => toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));

async function sent(peer: Peer): Promise<void> {
  for (const verdict of await peer.send()) expect(verdict.refused).toBeNull();
}

/** Cuts the pictures \`alts\` in \`peer\` in one edit, as a cut removes them, and returns what the clipboard holds. */
async function cut(peer: Peer, ...alts: string[]): Promise<SerializedLexicalNode[]> {
  const json: SerializedLexicalNode[] = [];
  peer.edit(() => {
    for (const node of $pictures().filter((one) => alts.includes(altOf(one)!))) {
      json.push(node.exportJSON());
      node.remove();
    }
  });
  await sent(peer);
  return json;
}

/** Pastes \`json\` after the line \`after\` in \`peer\`; returns the new pictures' positions on the server, in order. */
async function paste(s: Scene, peer: Peer, json: SerializedLexicalNode[], after: string): Promise<string[]> {
  const before = new Set(json.flatMap((one) => picturesWithSource(s.server, (one as unknown as { src: string }).src)));
  peer.edit(() => {
    let at = $getRoot().getChildren().find((node) => node.getTextContent() === after)!;
    for (const one of json) {
      const node = $parseSerializedNode(one);
      at.insertAfter(node);
      at = node;
    }
  });
  await sent(peer);
  const found = [...new Set(json.flatMap((one) => picturesWithSource(s.server, (one as unknown as { src: string }).src)))].filter((one) => !before.has(one));
  expect(found, 'the pasted pictures are on the server').toHaveLength(json.length);
  return found.map(positionOf);
}

async function comments(s: Scene): Promise<void> {
  s.who = ADA;
  const create = (id: string, picture: string, area?: typeof AREA) =>
    s.opened.dobj.createComment({ author: 'ada', id, text: `On ${id}`, anchor: { kind: 'block', picture }, ...(area ? { area } : {}) });
  expect(await create('part', 'assets/collar.jpg', AREA)).toMatchObject({ ok: true });
  expect(await create('whole', 'assets/collar.jpg')).toMatchObject({ ok: true });
  expect(await create('cuff', 'assets/cuff.jpg')).toMatchObject({ ok: true });
  s.pullAll();
}

const row = (s: Scene, id: string) => listComments(s.server).find((one) => one.id === id);
/** Where each comment's anchor names its picture, read before a cut: what a follow names as the removal. */
const was = (s: Scene, ...ids: string[]): Record<string, string> => Object.fromEntries(ids.map((id) => [id, s.anchor(id)!.start]));

describe('a cut picture keeps its comments where its cut is pasted back @p:mean-1', () => {
  it('pasted into another place, the picture takes back its comments and their parts, in one write', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const w = was(s, 'part', 'whole');
    const clipboard = await cut(a, 'The collar');
    expect(s.status('part'), 'the cut detaches them, as any removal does').toBe('orphaned');
    const [at] = await paste(s, a, clipboard, 'The end.');
    let writes = 0;
    const count = () => { writes += 1; };
    s.server.on('update', count);
    await s.message(encodeFollowFrame([['part', at!, w.part!], ['whole', at!, w.whole!]]));
    s.server.off('update', count);
    expect(writes, 'both written together').toBe(1);
    expect(row(s, 'part')).toMatchObject({ status: 'anchored', picture: { src: 'assets/collar.jpg', alt: 'The collar' }, area: AREA, pictureChanged: false });
    expect(row(s, 'whole')).toMatchObject({ status: 'anchored', picture: { src: 'assets/collar.jpg' } });
    expect(row(s, 'cuff')).toMatchObject({ status: 'anchored', picture: { src: 'assets/cuff.jpg' } });
  }, BOARD));

  it('moved in one edit, as a column move does, the comments follow it in that edit, with nothing to ask', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    a.edit(() => {
      const node = $pictures().find((one) => altOf(one) === 'The collar')!;
      const json = node.exportJSON();
      node.remove();
      $getRoot().getChildren().find((one) => one.getTextContent() === 'The end.')!.insertAfter($parseSerializedNode(json));
    });
    await sent(a);
    const [moved] = picturesWithSource(s.server, 'assets/collar.jpg');
    expect(row(s, 'part')).toMatchObject({ status: 'anchored', area: AREA, picture: { src: 'assets/collar.jpg' } });
    expect(s.anchor('part')?.start).toBe(positionOf(moved!));
  }, BOARD));

  it('takes it only from who removed it, in that sign-in session, after a reconnect too', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const w = was(s, 'part');
    const [at] = await paste(s, a, await cut(a, 'The collar'), 'The end.');
    await s.message(encodeFollowFrame([['part', at!, w.part!]]), { role: 'editor', id: 'ben', session: 'ben-1' });
    expect(s.status('part'), 'another editor').toBe('orphaned');
    await s.message(encodeFollowFrame([['part', at!, w.part!]]), { ...ADA, session: 'ada-phone' });
    expect(s.status('part'), 'her other sign-in').toBe('orphaned');
    await s.message(encodeFollowFrame([['part', at!, w.part!]]), ADA);
    expect(s.status('part'), 'her tab, on a new socket').toBe('anchored');
  }, BOARD));

  it('refuses another picture, a copy someone else put in, an address with the same key, a second paste, and a comment deleted since', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const w = was(s, 'part', 'whole');
    const clipboard = await cut(a, 'The collar');
    // An agent puts in a copy of the same picture: not hers.
    const pulled = await s.opened.dobj.exportMarkdown();
    const next = pulled.replace('Words.', 'Words.\n\n![The collar again](assets/collar.jpg)');
    expect(await s.opened.dobj.push({ newText: next, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: { id: 'agent', role: 'editor' } })).toMatchObject({ ok: true });
    s.pullAll();
    const [theirs] = picturesWithSource(s.server, 'assets/collar.jpg');
    const cuff = await paste(s, a, await (async () => { let j: SerializedLexicalNode | null = null; a.editor.getEditorState().read(() => { j = $pictures().find((one) => altOf(one) === 'The cuff')!.exportJSON(); }); return [j!]; })(), 'A board.');
    await s.message(encodeFollowFrame([['part', positionOf(theirs!), w.part!], ['whole', cuff[0]!, w.whole!]]));
    expect([s.status('part'), s.status('whole')], 'a copy not hers, and a picture with another source').toEqual(['orphaned', 'orphaned']);
    // Each is asked once: the first ask spent them.
    const [mine] = await paste(s, a, clipboard, 'The end.');
    await s.message(encodeFollowFrame([['part', mine!, w.part!], ['whole', mine!, w.whole!]]));
    expect([s.status('part'), s.status('whole')], 'spent').toEqual(['orphaned', 'orphaned']);
  }, BOARD));

  it('compares the whole address, not its key, and keeps a deleted comment deleted', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const w = was(s, 'part', 'whole');
    await cut(a, 'The collar');
    const json = { type: 'image', version: 1, src: 'assets/collar.jpg?v=2', altText: 'The collar', width: 0, height: 0, maxWidth: 800, showCaption: false, caption: undefined } as unknown as SerializedLexicalNode;
    const [other] = await paste(s, a, [json], 'The end.');
    await s.message(encodeFollowFrame([['part', other!, w.part!]]));
    expect(s.status('part'), 'another address').toBe('orphaned');
    expect(await s.opened.dobj.deleteComment({ id: 'whole', author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
    await s.message(encodeFollowFrame([['whole', other!, w.whole!]]));
    expect(row(s, 'whole'), 'a deleted comment stays deleted').toBeUndefined();
  }, BOARD));

  it('keeps who removed it when the emptied row goes before the paste, which detaches it again', () => scene(async (s) => {
    s.who = ADA;
    const [cell] = picturesWithSource(s.server, 'assets/collar.jpg');
    expect(await s.opened.dobj.createComment({ author: 'ada', id: 'part', text: 'On it', anchor: { kind: 'block', start: positionOf(cell!), end: positionOf(cell!) }, area: AREA })).toMatchObject({ ok: true });
    s.pullAll();
    const a = s.peer();
    const w = was(s, 'part');
    const clipboard = await cut(a, 'The collar');
    const cutAt = s.anchor('part');
    a.edit(() => {
      const rows: LexicalNode[] = [];
      const visit = (node: LexicalNode) => {
        if (node.getType() === 'tablerow' && node.getTextContent().includes('x')) rows.push(node);
        if ($isElementNode(node)) for (const child of node.getChildren()) visit(child);
      };
      visit($getRoot());
      rows[0]!.remove();
    });
    await sent(a);
    expect(s.anchor('part')).toMatchObject({ status: 'orphaned' });
    expect(s.anchor('part'), 'detached again, from the row').not.toEqual(cutAt);
    const [at] = await paste(s, a, clipboard, 'The end.');
    await s.message(encodeFollowFrame([['part', at!, w.part!]]));
    expect(row(s, 'part')).toMatchObject({ status: 'anchored', area: AREA });
  }, 'A board.\n\n| One | Two |\n| --- | --- |\n| ![The collar](assets/collar.jpg) | x |\n| y | z |\n\nThe end.'));

  it('an undo puts the comment back where it was, and a later ask moves nothing', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const w = was(s, 'part');
    const clipboard = await cut(a, 'The collar');
    a.undo();
    await sent(a);
    expect(row(s, 'part'), 'undo reattaches, as for words').toMatchObject({ status: 'anchored', area: AREA });
    const before = s.anchor('part');
    const [at] = await paste(s, a, clipboard, 'The end.');
    await s.message(encodeFollowFrame([['part', at!, w.part!]]));
    expect(s.anchor('part'), 'attached since: not moved').toEqual(before);
  }, BOARD));

  it('undoing the paste and then the cut puts the comments back on the picture where it was', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const w = was(s, 'part', 'whole');
    const [at] = await paste(s, a, await cut(a, 'The collar'), 'The end.');
    await s.message(encodeFollowFrame([['part', at!, w.part!], ['whole', at!, w.whole!]]));
    expect(s.anchor('part')?.start, 'moved').toBe(at);
    a.undo();
    await sent(a);
    expect(s.status('part'), 'the paste undone: detached again').toBe('orphaned');
    a.undo();
    await sent(a);
    const [back] = picturesWithSource(s.server, 'assets/collar.jpg');
    expect(row(s, 'part'), 'the cut undone: back on the picture').toMatchObject({ status: 'anchored', area: AREA, picture: { src: 'assets/collar.jpg' } });
    expect([s.anchor('part')?.start, s.anchor('whole')?.start], 'on the picture where it was').toEqual([positionOf(back!), positionOf(back!)]);
  }, BOARD));

  it('takes only the removal the follow names: an undone cut, pasted after the picture went again, moves nothing', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const w = was(s, 'part');
    const clipboard = await cut(a, 'The collar');
    a.undo();
    await sent(a);
    expect(s.status('part'), 'the cut undone').toBe('anchored');
    await cut(a, 'The collar');
    const [at] = await paste(s, a, clipboard, 'The end.');
    await s.message(encodeFollowFrame([['part', at!, w.part!]]));
    expect(s.status('part'), 'the first cut was undone: its id is no longer good').toBe('orphaned');
  }, BOARD));

  it('moves a hundred pictures with comments, the same picture twice each to its own copy, in frames of FOLLOW_MAX', () => scene(async (s) => {
    s.who = ADA;
    const ids = Array.from({ length: 100 }, (_, i) => `p${i}`);
    for (const [i, id] of ids.entries()) {
      const pictures = picturesWithSource(s.server, i < 2 ? 'assets/twin.jpg' : `assets/${id}.jpg`);
      const result = await s.opened.dobj.createComment({ author: 'ada', id, text: id, anchor: { kind: 'block', start: positionOf(pictures[i < 2 ? i : 0]!), end: positionOf(pictures[i < 2 ? i : 0]!) } });
      expect(result).toMatchObject({ ok: true });
    }
    s.pullAll();
    const a = s.peer();
    const w = was(s, ...ids);
    const clipboard = await cut(a, ...ids.map((id) => `Picture ${id}`));
    expect(ids.every((id) => s.status(id) === 'orphaned')).toBe(true);
    const at = await paste(s, a, clipboard, 'The end.');
    const follows: PictureFollow[] = ids.map((id, i) => [id, at[i]!, w[id]!]);
    const frames = encodeFollowFrames(follows);
    expect(frames).toHaveLength(Math.ceil(100 / FOLLOW_MAX));
    for (const frame of frames) await s.message(frame);
    expect(ids.filter((id) => s.status(id) !== 'anchored'), 'every comment follows').toEqual([]);
    expect([s.anchor('p0')?.start, s.anchor('p1')?.start], 'the same picture twice: each to its own copy').toEqual([at[0], at[1]]);
  }, ['A board.', ...Array.from({ length: 100 }, (_, i) => `![Picture p${i}](assets/${i < 2 ? 'twin' : `p${i}`}.jpg)`), 'The end.'].join('\n\n')));
});
