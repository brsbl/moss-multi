// Comments on copies of one picture, and on a picture replaced while its part was drawn (docs/design/comments.md
// §15). The listing says which copy a comment is on, in reading order, so an agent can tell them apart; a part whose
// author drew it on a picture since replaced is refused, so it never lands on a picture its author did not see; and
// no edit but a reshape changes a part.
// @p:mean-1 @p:agt-1
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { pictureCopy } from '@moss-multi/core/picture-comment';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { pictureKey } from '@moss-multi/protocol/picture-area';
import { COMMENTS_CLIENT_META, DocComments, listComments, type CommentRecord } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { bodyState, reconcileBody } from './reconcile.ts';
import { exportDocMarkdown, importBody } from './server-doc.ts';

function storeFor(): DocStore {
  const meta = new Map([[COMMENTS_CLIENT_META, '']]);
  return { meta: (key: string) => meta.get(key) ?? null, setMeta: (key: string, value: string) => void meta.set(key, value) } as unknown as DocStore;
}

/** The note's picture items in reading order. */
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

/** A tab's block anchor on the picture item, as it mints one. */
function on(item: Y.Item) {
  const at = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
  return { kind: 'block' as const, start: at, end: at };
}

const AREA = { x: 0.1, y: 0.2, w: 0.3, h: 0.4 };

describe('copies of one picture @p:mean-1 @p:agt-1', () => {
  it('the listing says which copy each comment is on, in reading order; a picture with no copies says nothing', () => {
    const doc = new Y.Doc();
    importBody(doc, 'A board.\n\n![A tile](assets/tile.png)\n\n![A tile](assets/tile.png)\n\n![Other](assets/other.png)\n\n![A tile](assets/tile.png)');
    const comments = new DocComments(doc, storeFor());
    const [first, second, other, third] = pictures(doc);
    expect(comments.create({ author: 'ada', id: 'second', text: 'The middle one.', anchor: on(second!) })).toMatchObject({ ok: true });
    expect(comments.create({ author: 'ada', id: 'third', text: 'The last one.', anchor: on(third!), area: AREA })).toMatchObject({ ok: true });
    expect(comments.create({ author: 'ada', id: 'first', text: 'The first one.', anchor: on(first!) })).toMatchObject({ ok: true });
    expect(comments.create({ author: 'ada', id: 'other', text: 'The only other.', anchor: on(other!) })).toMatchObject({ ok: true });
    comments.flush();
    const picture = (id: string) => listComments(doc).find((row) => row.id === id)?.picture;
    expect(picture('first')).toEqual({ src: 'assets/tile.png', alt: 'A tile', copy: 1, copies: 3 });
    expect(picture('second')).toEqual({ src: 'assets/tile.png', alt: 'A tile', copy: 2, copies: 3 });
    expect(picture('third')).toEqual({ src: 'assets/tile.png', alt: 'A tile', copy: 3, copies: 3 });
    expect(picture('other'), 'a picture with no copies').toEqual({ src: 'assets/other.png', alt: 'Other' });
  });

  it('one walk of the note serves a whole listing: the first copy asked for indexes every picture', () => {
    const doc = new Y.Doc();
    importBody(doc, 'A board.\n\n![A tile](assets/tile.png)\n\n![Other](assets/other.png)\n\n![A tile](assets/tile.png)');
    const [first] = pictures(doc);
    const seen = new Map<string, Y.Item[]>();
    expect(pictureCopy(doc, on(first!), seen)).toEqual({ copy: 1, copies: 2 });
    expect([...seen.keys()].sort()).toEqual(['assets/other.png', 'assets/tile.png']);
  });
});

describe('a picture replaced while its part was drawn @p:mean-1', () => {
  it('a part naming the picture it was drawn on lands only on that picture; one drawn on a picture since replaced is refused', () => {
    const doc = new Y.Doc();
    importBody(doc, 'A board.\n\n![The site](assets/site.png)');
    const comments = new DocComments(doc, storeFor());
    const [item] = pictures(doc);
    const before = structuredClone(doc.getMap('comments').toJSON());
    // An agent replaced the picture after she drew the part on the old one.
    doc.transact(() => ((item!.content as Y.ContentType).type as Y.XmlElement).setAttribute('__src', 'assets/site-2.png'));
    const drawnOnOld = { ...AREA, picture: pictureKey('assets/site.png') };
    expect(comments.create({ author: 'ada', id: 'part', text: 'This part.', anchor: on(item!), area: drawnOnOld })).toMatchObject({ ok: false, status: 409, error: 'picture-changed' });
    expect(doc.getMap('comments').toJSON(), 'nothing was written').toEqual(before);
    const drawnOnNew = { ...AREA, picture: pictureKey('assets/site-2.png') };
    expect(comments.create({ author: 'ada', id: 'part', text: 'This part.', anchor: on(item!), area: drawnOnNew })).toMatchObject({ ok: true });
    // Her reshape drawn on the picture before another replacement is refused too, and the part stays as it was.
    doc.transact(() => ((item!.content as Y.ContentType).type as Y.XmlElement).setAttribute('__src', 'assets/site-3.png'));
    const moved = { x: 0.5, y: 0.5, w: 0.2, h: 0.2 };
    expect(comments.reshape('part', 'ada', { ...moved, picture: pictureKey('assets/site-2.png') })).toMatchObject({ ok: false, status: 409, error: 'picture-changed' });
    expect((doc.getMap('comments').get('c:part') as CommentRecord).area).toEqual(drawnOnNew);
    expect(comments.reshape('part', 'ada', { ...moved, picture: pictureKey('assets/site-3.png') })).toMatchObject({ ok: true });
    // A part that names no picture is drawn on the one there now, as before.
    expect(comments.reshape('part', 'ada', AREA)).toMatchObject({ ok: true });
  });

  it('no write but a reshape changes a part: an edit of its words, a resolve, a reply and a reopen keep it', () => {
    const doc = new Y.Doc();
    importBody(doc, 'A board.\n\n![The site](assets/site.png)');
    const comments = new DocComments(doc, storeFor());
    const [item] = pictures(doc);
    expect(comments.create({ author: 'ada', id: 'part', text: 'This part.', anchor: on(item!), area: AREA })).toMatchObject({ ok: true });
    const area = (doc.getMap('comments').get('c:part') as CommentRecord).area;
    expect(comments.edit('part', 'ada', 'This part, the sky.')).toMatchObject({ ok: true });
    expect(comments.resolve('part', true, 'agent')).toMatchObject({ ok: true });
    expect(comments.create({ author: 'ben', id: 'reply', text: 'Yes.', parentId: 'part' })).toMatchObject({ ok: true });
    expect(comments.resolve('part', false, 'user')).toMatchObject({ ok: true });
    expect((doc.getMap('comments').get('c:part') as CommentRecord).area).toEqual(area);
  });
});

describe('a comment stays on its picture through an agent edit, found by its file @p:mean-1 @p:agt-1', () => {
  const TABLE = (left: string, right: string) => `A table.\n\n| Before | After |\n| --- | --- |\n| ${left} | ${right} |\n\nTail.`;
  const cases: [string, string, string][] = [
    ['a new alt text and a caption right below it', 'Intro.\n\n![The site](assets/site.png)\n\nTail.', 'Intro.\n\n![The studio site](assets/site.png)\n\nThe site, as it opened in May.\n\nTail.'],
    ['a move to another table cell', TABLE('![The site](assets/site.png)', 'Notes'), TABLE('Notes, moved', '![The site](assets/site.png)')],
    ['a move to another table cell with a new alt text', TABLE('![The site](assets/site.png)', 'Empty'), TABLE('Empty', '![The studio site](assets/site.png)')],
    [
      'a new alt text, a caption below, and a move to another table cell',
      TABLE('![The site](assets/site.png)', 'Empty'),
      `${TABLE('Empty', '![The studio site](assets/site.png)')}\n\nThe site, as it opened in May.`,
    ],
    ['a move out of a table to the note under it', TABLE('![The site](assets/site.png)', 'Empty'), `${TABLE('Empty', 'Empty')}\n\n![The site](assets/site.png)`],
  ];
  for (const [what, note, edited] of cases) {
    it(what, () => {
      const doc = new Y.Doc();
      importBody(doc, note);
      const comments = new DocComments(doc, storeFor());
      const [item] = pictures(doc);
      expect(comments.create({ author: 'ada', id: 'whole', text: 'The whole picture.', anchor: on(item!) })).toMatchObject({ ok: true });
      expect(comments.create({ author: 'ada', id: 'part', text: 'This part.', anchor: on(item!), area: AREA })).toMatchObject({ ok: true });
      comments.flush();
      const target = new Y.Doc();
      importBody(target, edited);
      expect(reconcileBody(doc, bodyState(target), 'agent-push')).toBe(true);
      expect(exportDocMarkdown(doc)).toBe(exportDocMarkdown(target));
      comments.flush();
      const [now] = pictures(doc);
      for (const id of ['whole', 'part']) {
        const row = listComments(doc).find((r) => r.id === id)!;
        expect(row.status, `${what}: ${id} stays`).toBe('anchored');
        expect(row.picture?.src).toBe('assets/site.png');
        expect((doc.getMap('comments').get(`a:${id}`) as { start: string }).start).toBe(on(now!).start);
      }
      expect((doc.getMap('comments').get('c:part') as CommentRecord).area, 'the part is kept').toMatchObject(AREA);
    });
  }

  it('a file found twice after the edit is not guessed at: the comment detaches', () => {
    const doc = new Y.Doc();
    importBody(doc, TABLE('![The site](assets/site.png)', 'Empty'));
    const comments = new DocComments(doc, storeFor());
    const [item] = pictures(doc);
    expect(comments.create({ author: 'ada', id: 'whole', text: 'The whole picture.', anchor: on(item!) })).toMatchObject({ ok: true });
    comments.flush();
    const target = new Y.Doc();
    importBody(target, `${TABLE('Empty', '![The studio site](assets/site.png)')}\n\n![The site](assets/site.png)`);
    expect(reconcileBody(doc, bodyState(target), 'agent-push')).toBe(true);
    comments.flush();
    expect(listComments(doc).find((r) => r.id === 'whole')!.status).toBe('orphaned');
  });
});
