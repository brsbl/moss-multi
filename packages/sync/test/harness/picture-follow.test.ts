// A cut or moved picture's comments follow it (docs/design/comments.md §15). The removal detaches them as any removal
// does, and the DocDO writes a token for that removal and the picture's key on each detached anchor. A socket that
// then puts in a picture with the same source names it with the token, and the DocDO moves the comments onto it:
// only comments that removal detached and nothing has deleted or attached since, only onto a live picture with the
// same source, and only one that socket's own writes put in.
import { $getRoot, $isElementNode, $parseSerializedNode, type LexicalNode, type SerializedLexicalNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { picturesWithSource } from '@moss-multi/core/picture-comment';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { encodeFollowFrame } from '@moss-multi/protocol/sync';
import { sha256Hex } from '../../src/doc/bases.ts';
import { listComments } from '../../src/doc/comments.ts';
import { scene, type Peer, type Scene } from './comments-scene.ts';

const BOARD = 'A board.\n\n![The collar](assets/collar.jpg)\n\nWords.\n\n![The cuff](assets/cuff.jpg)\n\nThe end.';
const AREA = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };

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

async function sent(peer: Peer): Promise<void> {
  for (const verdict of await peer.send()) expect(verdict.refused).toBeNull();
}

/** Cuts the picture `alt` in `peer`, as a cut removes it, and returns what the clipboard holds. */
async function cut(peer: Peer, alt: string): Promise<SerializedLexicalNode> {
  let json: SerializedLexicalNode | null = null;
  peer.edit(() => {
    const node = $pictures().find((one) => altOf(one) === alt)!;
    json = node.exportJSON();
    node.remove();
  });
  await sent(peer);
  return json!;
}

/** Pastes `json` after the line `after` in `peer`; returns the new picture's position on the server. */
async function paste(s: Scene, peer: Peer, json: SerializedLexicalNode, after: string): Promise<string> {
  const src = (json as unknown as { src: string }).src;
  const before = new Set(picturesWithSource(s.server, src));
  peer.edit(() => {
    $getRoot().getChildren().find((node) => node.getTextContent() === after)!.insertAfter($parseSerializedNode(json));
  });
  await sent(peer);
  const item = picturesWithSource(s.server, src).find((one) => !before.has(one))!;
  expect(item, 'the pasted picture is on the server').toBeDefined();
  return toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
}

async function comments(s: Scene): Promise<void> {
  const create = (id: string, picture: string, area?: typeof AREA) =>
    s.opened.dobj.createComment({ author: 'ada', id, text: `On ${id}`, anchor: { kind: 'block', picture }, ...(area ? { area } : {}) });
  expect(await create('part', 'assets/collar.jpg', AREA)).toMatchObject({ ok: true });
  expect(await create('whole', 'assets/collar.jpg')).toMatchObject({ ok: true });
  expect(await create('cuff', 'assets/cuff.jpg')).toMatchObject({ ok: true });
  s.pullAll();
}

const row = (s: Scene, id: string) => listComments(s.server).find((one) => one.id === id);
const token = (s: Scene, id: string) => s.anchor(id)?.follow?.token ?? '';

describe('a cut or moved picture keeps its comments @p:mean-1', () => {
  it('cut and pasted into another place, the picture takes back its comments and their parts', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const clipboard = await cut(a, 'The collar');
    expect(s.status('part'), 'the cut detaches them, as any removal does').toBe('orphaned');
    expect(s.anchor('part')?.follow?.token, 'with a token for that removal').toMatch(/^[A-Za-z0-9+/]{16}$/);
    expect(s.anchor('cuff')?.follow, 'a picture still there has none').toBeUndefined();

    const at = await paste(s, a, clipboard, 'The end.');
    await s.message(encodeFollowFrame([['part', at, token(s, 'part')], ['whole', at, token(s, 'whole')]]));
    expect(row(s, 'part')).toMatchObject({ status: 'anchored', picture: { src: 'assets/collar.jpg', alt: 'The collar' }, area: AREA, pictureChanged: false });
    expect(row(s, 'whole')).toMatchObject({ status: 'anchored', picture: { src: 'assets/collar.jpg' } });
    expect(s.anchor('part')?.follow, 'the token is spent').toBeUndefined();
    expect(row(s, 'cuff')).toMatchObject({ status: 'anchored', picture: { src: 'assets/cuff.jpg' } });
  }, BOARD));

  it('moved in one edit, as a column move does, the comments follow it in that edit, with no token to spend', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    let json: SerializedLexicalNode | null = null;
    a.edit(() => {
      const node = $pictures().find((one) => altOf(one) === 'The collar')!;
      json = node.exportJSON();
      node.remove();
      $getRoot().getChildren().find((one) => one.getTextContent() === 'The end.')!.insertAfter($parseSerializedNode(json));
    });
    await sent(a);
    // Its file was found once before the edit and once after it: the same picture, so the edit itself moves them.
    const [moved] = picturesWithSource(s.server, 'assets/collar.jpg');
    const at = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: moved!.id.client, clock: moved!.id.clock }, assoc: 0 })));
    expect(row(s, 'part')).toMatchObject({ status: 'anchored', area: AREA, picture: { src: 'assets/collar.jpg' } });
    expect(row(s, 'whole')).toMatchObject({ status: 'anchored', picture: { src: 'assets/collar.jpg' } });
    expect(s.anchor('part')?.start).toBe(at);
    expect(s.anchor('part')?.follow, 'no token: nothing was detached').toBeUndefined();
  }, BOARD));

  it('refuses a wrong token, another picture, a picture this socket did not put in, and a comment deleted since', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const clipboard = await cut(a, 'The collar');
    // An agent puts in a copy of the same picture: not this socket's.
    const pulled = await s.opened.dobj.exportMarkdown();
    const next = pulled.replace('Words.', 'Words.\n\n![The collar again](assets/collar.jpg)');
    expect(await s.opened.dobj.push({ newText: next, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: { id: 'ada', role: 'editor' } })).toMatchObject({ ok: true });
    s.pullAll();
    const [agents] = picturesWithSource(s.server, 'assets/collar.jpg');
    const theirs = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: agents!.id.client, clock: agents!.id.clock }, assoc: 0 })));
    const at = await paste(s, a, clipboard, 'The end.');
    const cuffCopy = await paste(s, a, (() => { let j: SerializedLexicalNode | null = null; a.editor.getEditorState().read(() => { j = $pictures().find((one) => altOf(one) === 'The cuff')!.exportJSON(); }); return j!; })(), 'A board.');
    await s.message(encodeFollowFrame([['part', at, 'not-the-token'], ['part', cuffCopy, token(s, 'part')], ['whole', theirs, token(s, 'whole')]]));
    expect(s.status('part'), 'a wrong token, or a picture with another source').toBe('orphaned');
    expect(s.status('whole'), 'a picture that was there before').toBe('orphaned');
    const spent = token(s, 'whole');
    expect(await s.opened.dobj.deleteComment({ id: 'whole', author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
    await s.message(encodeFollowFrame([['whole', at, spent]]));
    expect(row(s, 'whole'), 'a deleted comment stays deleted').toBeUndefined();
    expect(s.anchor('whole')).toBeUndefined();
  }, BOARD));

  it('an undo puts the comment back where it was, and its old token moves nothing after', () => scene(async (s) => {
    await comments(s);
    const a = s.peer();
    const clipboard = await cut(a, 'The collar');
    const old = token(s, 'part');
    a.undo();
    await sent(a);
    expect(row(s, 'part'), 'undo reattaches, as for words').toMatchObject({ status: 'anchored', area: AREA });
    expect(s.anchor('part')?.follow).toBeUndefined();
    const at = await paste(s, a, clipboard, 'The end.');
    const before = s.anchor('part');
    await s.message(encodeFollowFrame([['part', at, old]]));
    expect(s.anchor('part'), 'attached since: not moved').toEqual(before);
  }, BOARD));
});
