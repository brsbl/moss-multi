// A cut picture's comments follow it only to where that cut is pasted back (docs/design/comments.md §15): the tab ties
// each picture its cut took to the one its first paste of that clipboard put in, by place in the cut and source. A
// copy, another clipboard, a second paste or a paste that puts back other pictures moves nothing.
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { CommentsModel } from './model.ts';

const position = (item: Y.Item) => toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));

/** A note of one line holding pictures of \`srcs\`, each with a comment c<i>, and its comments model. */
function board(...srcs: string[]) {
  const doc = new Y.Doc();
  const root = doc.get('root', Y.XmlText);
  const line = new Y.XmlText();
  const pictures: Y.XmlElement[] = [];
  doc.transact(() => {
    root.insertEmbed(0, line);
    for (const src of srcs) {
      const picture = new Y.XmlElement('image');
      line.insertEmbed(line.length, picture);
      picture.setAttribute('__type', 'image');
      picture.setAttribute('__src', src);
      pictures.push(picture);
    }
  });
  const comments = doc.getMap<unknown>('comments');
  doc.transact(() => {
    pictures.forEach((picture, i) => {
      const at = position(picture._item!);
      comments.set(`c:c${i}`, { id: `c${i}`, author: 'ada', text: 'On it', createdAt: 1 });
      comments.set(`a:c${i}`, { kind: 'block', start: at, end: at, status: 'anchored', quote: '' });
    });
  }, 'server');
  const model = new CommentsModel(doc);
  /** Cuts the pictures at \`indexes\` as one write, with \`clip\` on the clipboard. */
  const cut = (clip: string, ...indexes: number[]) => {
    model.cutting();
    doc.transact(() => { for (const i of [...indexes].sort((x, y) => y - x)) line.delete(i, 1); });
    model.cutting(clip);
  };
  /** Pastes \`clip\`, putting in pictures of \`put\` at the line's end; returns the new pictures. */
  const paste = (clip: string, ...put: string[]) => {
    model.pasting(clip);
    const made: Y.XmlElement[] = [];
    doc.transact(() => {
      for (const src of put) {
        const picture = new Y.XmlElement('image');
        line.insertEmbed(line.length, picture);
        picture.setAttribute('__type', 'image');
        picture.setAttribute('__src', src);
        made.push(picture);
      }
    });
    return made.map((picture) => position(picture._item!));
  };
  return { doc, line, model, cut, paste, comments };
}

it('ties each cut picture to the one its first paste put back, the same picture twice each to its own', () => {
  const b = board('a.png', 'twin.png', 'twin.png');
  b.cut('CLIP', 0, 1, 2);
  const at = b.paste('CLIP', 'a.png', 'twin.png', 'twin.png');
  expect([...b.model.follows]).toEqual([['c0', at[0]], ['c1', at[1]], ['c2', at[2]]]);
});

it('moves nothing on a copy, another clipboard, a second paste or a paste of other pictures', () => {
  const b = board('a.png', 'b.png');
  // Copied and pasted first, then the original cut: only the paste of the cut takes it.
  const copy = b.paste('COPY', 'a.png');
  b.cut('CLIP', 0);
  expect(b.model.pasting('COPY'), 'another clipboard').toBe(false);
  const moved = b.paste('CLIP', 'a.png');
  expect([...b.model.follows]).toEqual([['c0', moved[0]]]);
  expect(moved[0]).not.toBe(copy[0]);
  b.model.follows.clear();
  b.paste('CLIP', 'a.png');
  expect(b.model.follows.size, 'the second paste').toBe(0);
  b.cut('CUT', 0);
  b.paste('CUT', 'c.png');
  expect(b.model.follows.size, 'other pictures').toBe(0);
});

it('lets a moved comment go once the server attaches it, or it is deleted', () => {
  const b = board('a.png', 'b.png');
  b.cut('CLIP', 0, 1);
  const at = b.paste('CLIP', 'a.png', 'b.png');
  b.doc.transact(() => {
    b.comments.set('a:c0', { kind: 'block', start: at[0], end: at[0], status: 'anchored', quote: '' });
    b.comments.delete('c:c1');
    b.comments.delete('a:c1');
  }, 'server');
  expect(b.model.follows.size).toBe(0);
});

it('takes nothing from a cut whose write took no picture, so a later delete is no cut', () => {
  const b = board('a.png');
  b.model.cutting();
  b.doc.transact(() => b.doc.getMap('other').set('x', 1));
  b.model.cutting('CLIP');
  b.doc.transact(() => b.line.delete(0, 1));
  b.paste('CLIP', 'a.png');
  expect(b.model.follows.size).toBe(0);
});
