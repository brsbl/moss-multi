// Comments on part of a picture going back (packages/protocol/src/experiments.ts, 'picture-areas'): a board made here,
// with a comment on part of a picture, is edited as an app with the switch off edits it, then on the build before the
// switch, and read here again. Its words, pictures and comments are all where they were, and the part each comment
// covers is still on its record. scripts/ci/picture-areas-way-back.mjs runs this file's make and back phases around
// picture-areas-way-back.old.test.ts on the old build; without PICTURE_AREAS_WAY_BACK_DIR only the round trip runs.
// @p:mean-1 @p:agt-1
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { pictureKey } from '@moss-multi/protocol/picture-area';
import { COMMENTS_CLIENT_META, DocComments, listComments, type CommentRecord } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { exportDocMarkdown, importBody } from './server-doc.ts';

/** A small board as an agent writes one: a table of pictures, each with a note under it. */
export const BOARD = [
  '| Collars | Cuffs |',
  '| --- | --- |',
  '| ![Shirt collar](assets/collar.jpg)\\n\\nThe soft roll. | ![Coat cuff](assets/cuff.jpg)\\n\\nThe turned-back cuff. |',
  '',
].join('\n');
export const PICTURES = ['assets/collar.jpg', 'assets/cuff.jpg'];
export const NOTE = 'picture-areas-way-back';
/** The part of the collar picture the first comment covers. */
export const PART = { x: 0.25, y: 0.1, w: 0.5, h: 0.3 };

const DIR = process.env.PICTURE_AREAS_WAY_BACK_DIR;
const PHASE = process.env.PICTURE_AREAS_WAY_BACK_PHASE;

function storeFor(r: string): DocStore {
  const meta = new Map([[COMMENTS_CLIENT_META, r]]);
  return { meta: (key: string) => meta.get(key) ?? null, setMeta: (key: string, value: string) => void meta.set(key, value) } as unknown as DocStore;
}

const recordOf = (doc: Y.Doc, id: string) => doc.getMap('comments').get(`c:${id}`) as CommentRecord | undefined;
/** What must come back: each comment's words, place, and the part and picture name on its root. */
const kept = (doc: Y.Doc) => listComments(doc).map(({ id, parentId, text, status, area, picture, pictureLabel }) =>
  ({ id, parentId, text, status, area, src: picture?.src, pictureLabel }));

/** The board made here, with the switch on, and then edited as an app with the switch off edits it. */
function made(): { doc: Y.Doc; r: string } {
  const doc = new Y.Doc();
  importBody(doc, BOARD);
  const store = storeFor('');
  const comments = new DocComments(doc, store);
  const ok = { ok: true };
  expect(comments.create({ author: 'ada', id: 'part', text: 'This collar.', anchor: { kind: 'block', picture: PICTURES[0] }, area: PART })).toMatchObject(ok);
  expect(comments.create({ author: 'ada', id: 'whole', text: 'All of this cuff.', anchor: { kind: 'block', picture: PICTURES[1] } })).toMatchObject(ok);
  expect(comments.create({ author: 'ben', id: 'words', text: 'Yes.', anchor: { quote: 'soft roll' } })).toMatchObject(ok);
  // Off: the comment shows on the whole picture; its author edits its words and someone replies, as anywhere.
  expect(comments.edit('part', 'ada', 'This collar, the soft roll.')).toMatchObject(ok);
  expect(comments.create({ author: 'ben', id: 'reply', text: 'The left one?', parentId: 'part' })).toMatchObject(ok);
  expect(comments.resolve('whole', true, 'user')).toMatchObject(ok);
  comments.flush();
  return { doc, r: String(store.meta(COMMENTS_CLIENT_META)) };
}

describe('a board with a comment on part of a picture, edited with the switch off @p:mean-1', () => {
  it('keeps the part on its record and every word, picture and comment', () => {
    const { doc } = made();
    const file = exportDocMarkdown(doc, NOTE);
    for (const picture of PICTURES) expect(file).toContain(picture);
    expect(recordOf(doc, 'part')?.area).toEqual({ ...PART, picture: pictureKey(PICTURES[0]!) });
    expect(kept(doc)).toEqual([
      { id: 'part', parentId: null, text: 'This collar, the soft roll.', status: 'anchored', area: PART, src: PICTURES[0], pictureLabel: 'Shirt collar' },
      { id: 'reply', parentId: 'part', text: 'The left one?', status: null, area: undefined, src: undefined, pictureLabel: undefined },
      { id: 'whole', parentId: null, text: 'All of this cuff.', status: 'anchored', area: undefined, src: PICTURES[1], pictureLabel: 'Coat cuff' },
      { id: 'words', parentId: null, text: 'Yes.', status: 'anchored', area: undefined, src: undefined, pictureLabel: undefined },
    ]);
  });
});

describe.runIf(DIR && PHASE === 'make')('going back: the board as this build stores it', () => {
  it('is written for the old build', () => {
    const { doc, r } = made();
    mkdirSync(DIR!, { recursive: true });
    writeFileSync(join(DIR!, 'made.bin'), Y.encodeStateAsUpdate(doc));
    writeFileSync(join(DIR!, 'made.json'), JSON.stringify({ r, file: exportDocMarkdown(doc, NOTE), kept: kept(doc) }));
  });
});

describe.runIf(DIR && PHASE === 'back')('going back and forward again', () => {
  it('this build reads what the old one wrote: every word, picture and comment, and the part', () => {
    const old = JSON.parse(readFileSync(join(DIR!, 'old.json'), 'utf8')) as { r: string };
    const made = JSON.parse(readFileSync(join(DIR!, 'made.json'), 'utf8')) as { kept: ReturnType<typeof kept> };
    const doc = new Y.Doc();
    Y.applyUpdate(doc, readFileSync(join(DIR!, 'old.bin')), 'persistence');
    new DocComments(doc, storeFor(old.r)).flush();
    const file = exportDocMarkdown(doc, NOTE);
    for (const picture of PICTURES) expect(file).toContain(picture);
    expect(file).toContain('The turned-back cuff, as worn.');
    const want = made.kept.map((row) => (row.id === 'part' ? { ...row, text: 'This collar, the soft roll, on the left.' } : row));
    want.splice(2, 0, { id: 'reply-2', parentId: 'part', text: 'Yes, the left.', status: null, area: undefined, src: undefined, pictureLabel: undefined });
    expect(JSON.parse(JSON.stringify(kept(doc)))).toEqual(JSON.parse(JSON.stringify(want)));
    expect(recordOf(doc, 'part')?.area, 'the part, on the picture it was drawn on').toEqual({ ...PART, picture: pictureKey(PICTURES[0]!) });
  });
});
