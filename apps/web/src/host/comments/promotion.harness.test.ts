// Which root a root delete promoted (comments.md §12), as a tab's comments model reads it from the records the real
// DocDO writes. A tab that was cut off gets everything it missed in one update: a reply and its root's delete arrive
// together, and so can a whole thread's delete with a new thread on the same words. Only the first is the same thread.
import { encodePosition, liveUnits, type Anchor } from '@moss-multi/core/anchor-frame';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { openDoc, start, type Opened } from '../../../../../packages/sync/test/harness/do-harness.ts';
import { CommentsModel } from './model.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const later = () => vi.setSystemTime(Date.now() + 2_000);

/** A note with Ada's thread "root" on "brown fox", and a tab that has it. */
async function note(): Promise<{ opened: Opened; anchor: Pick<Anchor, 'kind' | 'start' | 'end'>; tab: Y.Doc; model: CommentsModel }> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown: 'The quick brown fox jumps over the lazy dog.' });
  const { text, units } = liveUnits(opened.dobj.document);
  const at = text.indexOf('brown fox');
  const anchor = { kind: 'text' as const, start: encodePosition(units[at]!, 0), end: encodePosition(units[at + 'brown fox'.length - 1]!, -1) };
  expect(await opened.dobj.createComment({ author: 'ada', id: 'root', text: 'root', anchor })).toMatchObject({ ok: true });
  const tab = new Y.Doc();
  Y.applyUpdate(tab, Y.encodeStateAsUpdate(opened.dobj.document));
  return { opened, anchor, tab, model: new CommentsModel(tab) };
}

/** What the tab missed, in one update, as a reconnect's sync delivers it. */
const catchUp = (tab: Y.Doc, opened: Opened) => Y.applyUpdate(tab, Y.encodeStateAsUpdate(opened.dobj.document, Y.encodeStateVector(tab)));

it('a promotion the tab watched names the root it took over from', async () => {
  const { opened, tab, model } = await note();
  later();
  expect(await opened.dobj.createComment({ author: 'ben', id: 'r1', text: 'reply', parentId: 'root' })).toMatchObject({ ok: true });
  catchUp(tab, opened);
  expect(await opened.dobj.deleteComment({ id: 'root', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'r1' });
  catchUp(tab, opened);
  expect(model.promotedFrom('r1')).toBe('root');
});

it('a reply and its root delete that arrive together are the same thread, also when written to afterwards', async () => {
  for (const after of ['nothing', 'edit', 'reaction'] as const) {
    const { opened, tab, model } = await note();
    later();
    expect(await opened.dobj.createComment({ author: 'ada', id: 'r1', text: 'reply', parentId: 'root' })).toMatchObject({ ok: true });
    expect(await opened.dobj.deleteComment({ id: 'root', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'r1' });
    if (after === 'edit') expect(await opened.dobj.editComment({ id: 'r1', author: 'ada', text: 'edited' })).toMatchObject({ ok: true });
    if (after === 'reaction') expect(await opened.dobj.reactComment({ id: 'r1', principal: 'ben', emoji: '👍', on: true })).toMatchObject({ ok: true });
    catchUp(tab, opened);
    expect(model.promotedFrom('r1'), `then ${after}`).toBe('root');
  }
});

it('a new thread on the same words, after the whole thread was deleted, is never taken for its promoted reply', async () => {
  for (const after of ['nothing', 'edit', 'reaction'] as const) {
    const { opened, anchor, tab, model } = await note();
    later();
    expect(await opened.dobj.createComment({ author: 'ben', id: 'r1', text: 'reply', parentId: 'root' })).toMatchObject({ ok: true });
    catchUp(tab, opened);
    expect(await opened.dobj.deleteComment({ id: 'root', author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
    later();
    expect(await opened.dobj.createComment({ author: 'cara', id: 'other', text: 'another thread', anchor })).toMatchObject({ ok: true });
    if (after === 'edit') expect(await opened.dobj.editComment({ id: 'other', author: 'cara', text: 'edited' })).toMatchObject({ ok: true });
    if (after === 'reaction') expect(await opened.dobj.reactComment({ id: 'other', principal: 'ben', emoji: '👍', on: true })).toMatchObject({ ok: true });
    catchUp(tab, opened);
    const map = tab.getMap('comments');
    expect(map.has('c:root') || map.has('c:r1'), 'the thread is gone').toBe(false);
    expect((map.get('a:other') as Anchor).start, 'on the same words').toBe(anchor.start);
    expect(model.promotedFrom('other'), `then ${after}`).toBeUndefined();
  }
});

/** Ada's second thread "twin" on the same words as "root", which the tab has too. */
async function twins(): Promise<Awaited<ReturnType<typeof note>>> {
  const made = await note();
  expect(await made.opened.dobj.createComment({ author: 'ada', id: 'twin', text: 'twin', anchor: made.anchor })).toMatchObject({ ok: true });
  catchUp(made.tab, made.opened);
  return made;
}

it('two threads on the same words, one promoted and one deleted whole while the tab was cut off: a reply it never saw is named for neither', async () => {
  for (const [promoted, whole] of [['root', 'twin'], ['twin', 'root']] as const) {
    for (const order of ['promotion first', 'whole delete first'] as const) {
      const { opened, tab, model } = await twins();
      later();
      expect(await opened.dobj.createComment({ author: 'ben', id: 'r1', text: 'reply', parentId: promoted })).toMatchObject({ ok: true });
      const promote = async () => expect(await opened.dobj.deleteComment({ id: promoted, author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'r1' });
      const remove = async () => expect(await opened.dobj.deleteComment({ id: whole, author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
      if (order === 'promotion first') await promote().then(remove);
      else await remove().then(promote);
      catchUp(tab, opened);
      expect(tab.getMap('comments').has('c:root') || tab.getMap('comments').has('c:twin'), 'both roots are gone').toBe(false);
      expect(model.promotedFrom('r1'), `${promoted} promoted, ${whole} deleted whole, ${order}`).toBeUndefined();
    }
  }
});

it('two threads on the same words, one promoted and one deleted whole: a reply the tab saw names its own root', async () => {
  for (const [promoted, whole] of [['root', 'twin'], ['twin', 'root']] as const) {
    const { opened, tab, model } = await twins();
    later();
    expect(await opened.dobj.createComment({ author: 'ben', id: 'r1', text: 'reply', parentId: promoted })).toMatchObject({ ok: true });
    catchUp(tab, opened);
    expect(await opened.dobj.deleteComment({ id: promoted, author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'r1' });
    expect(await opened.dobj.deleteComment({ id: whole, author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
    catchUp(tab, opened);
    expect(model.promotedFrom('r1'), `${promoted} promoted, ${whole} deleted whole`).toBe(promoted);
  }
});

it('two threads on the same words, both promoted: replies the tab never saw are named for neither, replies it saw each for its own', async () => {
  for (const seen of [false, true]) {
    const { opened, tab, model } = await twins();
    later();
    expect(await opened.dobj.createComment({ author: 'ben', id: 'r1', text: 'reply', parentId: 'root' })).toMatchObject({ ok: true });
    expect(await opened.dobj.createComment({ author: 'ben', id: 'r2', text: 'reply', parentId: 'twin' })).toMatchObject({ ok: true });
    if (seen) catchUp(tab, opened);
    expect(await opened.dobj.deleteComment({ id: 'root', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'r1' });
    expect(await opened.dobj.deleteComment({ id: 'twin', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'r2' });
    catchUp(tab, opened);
    expect(model.promotedFrom('r1'), seen ? 'seen' : 'never seen').toBe(seen ? 'root' : undefined);
    expect(model.promotedFrom('r2'), seen ? 'seen' : 'never seen').toBe(seen ? 'twin' : undefined);
  }
});
