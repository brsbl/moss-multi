// Comments on part of a picture through the real DocDO (docs/design/comments.md §15): the area a root covers is one
// field on its record, written and checked by the server; agents name a picture by its source; only the author
// reshapes it; a promoted reply keeps it; a replaced picture keeps the comment, marked; a sidecar import keeps it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import type { Anchor } from '@moss-multi/core/anchor-frame';
import { picturesWithSource } from '@moss-multi/core/picture-comment';
import { pictureKey } from '@moss-multi/protocol/picture-area';
import { sha256Hex } from '../../src/doc/bases.ts';
import { listComments, type CommentRecord } from '../../src/doc/comments.ts';
import { connect, openDoc, start, type Opened } from './do-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const NOTE = 'A mood board.\n\n![The site](assets/site.png)\n\nSome words to comment on.\n\n![The tiles](assets/tiles.png)';
const AREA = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };

async function board(markdown = NOTE, comments?: unknown): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown, ...(comments ? { comments } : {}) } as never);
  return opened;
}
const record = (opened: Opened, id: string) => opened.dobj.document.getMap('comments').get(`c:${id}`) as CommentRecord | undefined;
const anchorOf = (opened: Opened, id: string) => opened.dobj.document.getMap('comments').get(`a:${id}`) as Anchor | undefined;
const row = (opened: Opened, id: string) => listComments(opened.dobj.document).find((comment) => comment.id === id);
const onPicture = (picture: string) => ({ kind: 'block' as const, picture });

describe('T4.B3 comments on part of a picture @p:mean-1', () => {
  it('a block comment on a picture stores its area and the picture it was drawn on; the listing names both', async () => {
    const opened = await board();
    expect(await opened.dobj.createComment({ author: 'ada', id: 'part', text: 'This part.', anchor: onPicture('assets/site.png'), area: AREA })).toMatchObject({ ok: true });
    expect(record(opened, 'part')?.area).toEqual({ ...AREA, picture: pictureKey('assets/site.png') });
    expect(anchorOf(opened, 'part')).toMatchObject({ kind: 'block', status: 'anchored' });
    expect(row(opened, 'part')).toMatchObject({ picture: { src: 'assets/site.png', alt: 'The site' }, area: AREA, pictureChanged: false });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'whole', text: 'All of it.', anchor: onPicture('assets/tiles.png') })).toMatchObject({ ok: true });
    expect(record(opened, 'whole')).not.toHaveProperty('area');
    const whole = row(opened, 'whole');
    expect(whole).toMatchObject({ picture: { src: 'assets/tiles.png', alt: 'The tiles' } });
    expect(whole).not.toHaveProperty('area');
    expect(whole).not.toHaveProperty('pictureChanged');
  });

  it('refuses an area that is not one, on a reply, or off a picture; and a picture that is not one picture', async () => {
    const opened = await board();
    const before = opened.dobj.document.getMap('comments').toJSON();
    expect(await opened.dobj.createComment({ author: 'ada', id: 'a1', text: 't', anchor: onPicture('assets/site.png'), area: { x: 0.9, y: 0, w: 0.5, h: 1 } })).toMatchObject({ ok: false, status: 400, error: 'bad-area' });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'a2', text: 't', anchor: { quote: 'words to comment' }, area: AREA })).toMatchObject({ ok: false, status: 400, error: 'not-a-picture' });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'a3', text: 't', anchor: onPicture('assets/none.png'), area: AREA })).toMatchObject({ ok: false, status: 409, error: 'picture-not-found' });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'a4', text: 't', anchor: onPicture(''), area: AREA })).toMatchObject({ ok: false, status: 409, error: 'picture-ambiguous' });
    expect(opened.dobj.document.getMap('comments').toJSON(), 'nothing was written').toEqual(before);
    expect(await opened.dobj.createComment({ author: 'ada', id: 'root', text: 't', anchor: onPicture('assets/site.png') })).toMatchObject({ ok: true });
    expect(await opened.dobj.createComment({ author: 'ben', id: 'r1', text: 't', parentId: 'root', area: AREA })).toMatchObject({ ok: false, status: 400, error: 'bad-area' });

    const single = await board('Words.\n\n![Only](assets/only.png)');
    expect(await single.dobj.createComment({ author: 'ada', id: 'only', text: 't', anchor: onPicture(''), area: AREA }), "an empty source names the note's only picture").toMatchObject({ ok: true });
    expect(row(single, 'only')).toMatchObject({ picture: { src: 'assets/only.png' }, area: AREA });
  });

  it("reshaping is the author's alone, on a comment on a picture; a whole-picture comment can take an area", async () => {
    const opened = await board();
    expect(await opened.dobj.createComment({ author: 'ada', id: 'part', text: 't', anchor: onPicture('assets/site.png'), area: AREA })).toMatchObject({ ok: true });
    const next = { x: 0.5, y: 0.5, w: 0.25, h: 0.25 };
    expect(await opened.dobj.editComment({ id: 'part', author: 'ben', area: next })).toEqual({ ok: false, status: 403, error: 'not-author' });
    expect(await opened.dobj.editComment({ id: 'part', author: 'ada', area: { x: 0, y: 0, w: 0, h: 0 } })).toMatchObject({ ok: false, status: 400, error: 'bad-area' });
    expect(record(opened, 'part')?.area).toMatchObject(AREA);
    expect(await opened.dobj.editComment({ id: 'part', author: 'ada', area: next })).toMatchObject({ ok: true });
    expect(row(opened, 'part')).toMatchObject({ area: next, text: 't' });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'words', text: 't', anchor: { quote: 'words to comment' } })).toMatchObject({ ok: true });
    expect(await opened.dobj.editComment({ id: 'words', author: 'ada', area: next })).toMatchObject({ ok: false, status: 409, error: 'not-a-picture' });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'whole', text: 't', anchor: onPicture('assets/tiles.png') })).toMatchObject({ ok: true });
    expect(await opened.dobj.editComment({ id: 'whole', author: 'ada', area: next })).toMatchObject({ ok: true });
    expect(row(opened, 'whole')).toMatchObject({ area: next, pictureChanged: false });
  });

  it('a promoted reply keeps the thread on its part of the picture', async () => {
    const opened = await board();
    expect(await opened.dobj.createComment({ author: 'ada', id: 'root', text: 'root', anchor: onPicture('assets/site.png'), area: AREA })).toMatchObject({ ok: true });
    vi.setSystemTime(Date.now() + 2_000);
    expect(await opened.dobj.createComment({ author: 'ben', id: 'reply', text: 'reply', parentId: 'root' })).toMatchObject({ ok: true });
    expect(await opened.dobj.deleteComment({ id: 'root', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true });
    const promoted = listComments(opened.dobj.document).filter((comment) => comment.parentId === null);
    expect(promoted).toHaveLength(1);
    expect(promoted[0]).toMatchObject({ text: 'reply', area: AREA, picture: { src: 'assets/site.png' } });
  });

  it('replacing the picture keeps the comment, marked; drawing it again on the new picture clears the mark', async () => {
    const opened = await board();
    expect(await opened.dobj.createComment({ author: 'ada', id: 'part', text: 't', anchor: onPicture('assets/site.png'), area: AREA })).toMatchObject({ ok: true });
    const client = await connect(opened, { role: 'editor' });
    await client.hello();
    const [item] = picturesWithSource(client.doc, 'assets/site.png');
    client.doc.transact(() => ((item!.content as Y.ContentType).type as Y.XmlElement).setAttribute('__src', 'assets/site-2.png'));
    await client.flush();
    await client.pump();
    expect(row(opened, 'part')).toMatchObject({ status: 'anchored', picture: { src: 'assets/site-2.png' }, area: AREA, pictureChanged: true });
    expect(await opened.dobj.editComment({ id: 'part', author: 'ada', area: AREA }), 'the same part again is no change').toMatchObject({ ok: true });
    expect(row(opened, 'part')).toMatchObject({ pictureChanged: true });
    const moved = { ...AREA, x: 0.15 };
    expect(await opened.dobj.editComment({ id: 'part', author: 'ada', area: moved })).toMatchObject({ ok: true });
    expect(row(opened, 'part')).toMatchObject({ area: moved, pictureChanged: false });
  });

  it("a sidecar import keeps each comment's area, and the picture it was drawn on when the sidecar names it", async () => {
    const drawnOn = pictureKey('assets/older.png');
    const opened = await board('Words.\n\n%%m:k1:start%%\n![The site](assets/site.png)\n%%m:k1:end%%\n\n%%m:k2:start%%\n![The tiles](assets/tiles.png)\n%%m:k2:end%%', {
      k1: { text: 'kept', createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user', area: AREA },
      k2: { text: 'drawn on an older picture', createdAt: 1_700_000_001, updatedAt: 1_700_000_001, source: 'user', area: { ...AREA, picture: drawnOn } },
    });
    expect(anchorOf(opened, 'k1')).toMatchObject({ kind: 'block', status: 'anchored' });
    expect(row(opened, 'k1')).toMatchObject({ area: AREA, picture: { src: 'assets/site.png' }, pictureChanged: false });
    expect(record(opened, 'k2')?.area).toEqual({ ...AREA, picture: drawnOn });
    expect(row(opened, 'k2')).toMatchObject({ area: AREA, pictureChanged: true });
  });

  it('a sidecar import keeps the picture name it was given; a renamed picture then removed is still named so', async () => {
    const opened = await board('Words.\n\n%%m:k1:start%%\n![The tiles, renamed](assets/tiles.png)\n%%m:k1:end%%\n\nTail.', {
      k1: { text: 'kept', createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user', area: AREA, pictureLabel: 'The tiles' },
    });
    expect(record(opened, 'k1')?.pictureLabel).toBe('The tiles');
    const pulled = await opened.dobj.exportMarkdown();
    expect(await opened.dobj.push({ newText: 'Words.\n\nTail.', baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: { id: 'ada', role: 'editor' } })).toMatchObject({ ok: true });
    expect(row(opened, 'k1')).toMatchObject({ status: 'orphaned', pictureLabel: 'The tiles', area: AREA });
  });

  it('the listing names a long picture source by its first characters only', async () => {
    const long = 'assets/' + 'x'.repeat(30_000) + '.png';
    const opened = await board(`Words.\n\n![Long](${long})`);
    for (let i = 0; i < 20; i += 1) expect(await opened.dobj.createComment({ author: 'ada', id: `c${i}`, text: 't', anchor: onPicture('') })).toMatchObject({ ok: true });
    const rows = listComments(opened.dobj.document);
    expect(rows).toHaveLength(20);
    expect(Math.max(...rows.map((r) => r.picture!.src.length))).toBeLessThanOrEqual(10_000);
    expect(JSON.stringify(rows).length, 'a bounded list').toBeLessThan(300_000);
  });

  it('names the picture a comment is on, so a detached thread can say which; a promoted reply keeps the name', async () => {
    const opened = await board('Words.\n\n![The site](assets/site.png)\n\n![](assets/a%20tile.png?v=2)');
    expect(await opened.dobj.createComment({ author: 'ada', id: 'named', text: 't', anchor: onPicture('assets/site.png'), area: AREA })).toMatchObject({ ok: true });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'file', text: 't', anchor: onPicture('assets/a%20tile.png?v=2') })).toMatchObject({ ok: true });
    expect(record(opened, 'named')?.pictureLabel).toBe('The site');
    expect(record(opened, 'file')?.pictureLabel, 'no alt text: the file name').toBe('a tile.png');
    vi.setSystemTime(Date.now() + 2_000);
    expect(await opened.dobj.createComment({ author: 'ben', id: 'reply', text: 'r', parentId: 'named' })).toMatchObject({ ok: true });
    expect(record(opened, 'reply')).not.toHaveProperty('pictureLabel');
    expect(await opened.dobj.deleteComment({ id: 'named', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true });
    expect(record(opened, 'reply')).toMatchObject({ pictureLabel: 'The site', area: { ...AREA, picture: pictureKey('assets/site.png') } });

    const imported = await board('Words.\n\n%%m:k1:start%%\n![The tiles](assets/tiles.png)\n%%m:k1:end%%', {
      k1: { text: 'kept', createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user' },
    });
    expect(record(imported, 'k1')?.pictureLabel).toBe('The tiles');
  });

  it("an agent's push that renames a picture keeps its comments on it; one that swaps the picture leaves them detached, never on another", async () => {
    const opened = await board();
    expect(await opened.dobj.createComment({ author: 'ada', id: 'part', text: 't', anchor: onPicture('assets/site.png'), area: AREA })).toMatchObject({ ok: true });
    expect(await opened.dobj.createComment({ author: 'ada', id: 'tiles', text: 't', anchor: onPicture('assets/tiles.png') })).toMatchObject({ ok: true });
    const push = async (edit: (text: string) => string) => {
      const pulled = await opened.dobj.exportMarkdown();
      const next = edit(pulled);
      expect(next).not.toBe(pulled);
      return opened.dobj.push({ newText: next, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: { id: 'ada', role: 'editor' } });
    };
    expect(await push((text) => text.replace('![The site]', '![The studio site]'))).toMatchObject({ ok: true });
    expect(row(opened, 'part'), 'new alt text').toMatchObject({ status: 'anchored', picture: { src: 'assets/site.png', alt: 'The studio site' }, area: AREA, pictureChanged: false });
    expect(await push((text) => text.replace('(assets/site.png)', '(assets/site-2.png)'))).toMatchObject({ ok: true });
    expect(row(opened, 'part'), 'new source: kept, marked').toMatchObject({ status: 'anchored', picture: { src: 'assets/site-2.png' }, area: AREA, pictureChanged: true });
    expect(await push((text) => text.replace('![The studio site](assets/site-2.png)', '![Another shot](assets/other.png)'))).toMatchObject({ ok: true });
    expect(row(opened, 'part'), 'both changed: another picture, still named with its part').toMatchObject({ status: 'orphaned', pictureLabel: 'The site', area: AREA });
    expect(row(opened, 'part')).not.toHaveProperty('picture');
    expect(row(opened, 'tiles'), 'the other picture keeps only its own').toMatchObject({ status: 'anchored', picture: { src: 'assets/tiles.png' } });
  });
});
