// What the DocDO remembers of a removed picture for its comments to follow (docs/design/comments.md §15) is bounded by
// the live comments: it goes once a comment's thread is gone, or the comment has a place again.
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { picturesWithSource } from '@moss-multi/core/picture-comment';
import { BLOCK_CHAR } from '@moss-multi/core/tree-anchor';
import { COMMENTS_CLIENT_META, DocComments } from './doc/comments.ts';
import type { DocStore } from './doc/persistence.ts';
import { importBody } from './server-doc.ts';

function storeFor(): DocStore {
  const meta = new Map<string, string>([[COMMENTS_CLIENT_META, '']]);
  return { meta: (key: string) => meta.get(key) ?? null, setMeta: (key: string, value: string) => void meta.set(key, value) } as unknown as DocStore;
}

/** Removes picture `src` as ada's frame does. */
function remove(doc: Y.Doc, comments: DocComments, src: string): void {
  const [item] = picturesWithSource(doc, src);
  const parent = item!.parent as Y.XmlText;
  let index = 0;
  for (let at = parent._start; at && at !== item; at = at.right) if (!at.deleted && at.countable) index += at.length;
  comments.removing('ada:laptop');
  doc.transact(() => parent.delete(index, 1), 'client');
  comments.removing(null);
  comments.flush();
}

it('forgets a removed picture once its comment\'s thread is gone, or it has a place again @p:mean-1', () => {
  const doc = new Y.Doc();
  importBody(doc, 'A board.\n\n![The collar](assets/collar.jpg)\n\nWords.\n\n![The cuff](assets/cuff.jpg)\n\nThe end.');
  const comments = new DocComments(doc, storeFor());
  for (const [id, picture] of [['gone', 'assets/collar.jpg'], ['placed', 'assets/cuff.jpg']]) {
    expect(comments.create({ author: 'ada', id: id!, text: id!, anchor: { kind: 'block', picture: picture! } })).toMatchObject({ ok: true });
  }
  comments.flush();
  remove(doc, comments, 'assets/collar.jpg');
  remove(doc, comments, 'assets/cuff.jpg');
  expect(comments.remembered, 'both removals remembered').toBe(2);
  expect(comments.remove('gone', 'ada', 'thread')).toMatchObject({ ok: true });
  expect(comments.remembered, 'the thread gone').toBe(1);
  // A version restored puts the cuff back, and re-mints its comment on it.
  const fresh = new Y.XmlElement('image');
  doc.transact(() => {
    doc.get('root', Y.XmlText).insertEmbed(0, fresh);
    fresh.setAttribute('__type', 'image');
    fresh.setAttribute('__src', 'assets/cuff.jpg');
  }, 'client');
  comments.reanchor({ placed: [fresh._item!.id, fresh._item!.id, 'block', BLOCK_CHAR] });
  comments.flush();
  expect(comments.remembered, 'placed again').toBe(0);
});
