// @vitest-environment jsdom
// The picture-areas switch's way back (packages/protocol/src/experiments.ts, 'picture-areas'): comments made on part of
// a picture with the switch on, then read and answered with it off, and the switch turned on again. Off, each comment
// still paints, on the whole picture, as any comment on it; nothing in it changes; on again, every part shows where it
// was drawn. The stored half, a board edited with the switch off and on the build before the switch, is
// packages/sync/src/picture-areas-way-back.test.ts.
import type { Binding } from '@lexical/yjs';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { pictureKey } from '@moss-multi/protocol/picture-area';
import { createEditor } from 'lexical';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { buildCommentMetadata } from '@moss-desktop/renderer/editor/utils/comment-export';
import { hydrateComments } from '@moss-desktop/renderer/editor/utils/comment-import';
import { setPictureAreasSource } from './areas-switch.ts';
import { areasOn, bindCommentPaint, painterOf } from './paint.ts';

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('CSS', { escape: (value: string) => value, highlights: new Map() });
  vi.stubGlobal('Highlight', class extends Set<Range> {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

/** The person's switches, as the app's boot hands them to the comment code. */
function switches() {
  let on = false;
  const listeners = new Set<() => void>();
  setPictureAreasSource({
    on: (id) => id === 'picture-areas' && on,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  });
  return (next: boolean) => {
    on = next;
    for (const listener of [...listeners]) listener();
  };
}

const SRC = ['assets/collar.jpg', 'assets/cuff.jpg'];
const KEYS = ['k-collar', 'k-cuff'];
const PART = { x: 0.25, y: 0.1, w: 0.5, h: 0.3 };
const OTHER = { x: 0.6, y: 0.5, w: 0.3, h: 0.4 };

/** A bound editor whose note holds two pictures, as the collaboration binding renders them. */
function board() {
  const doc = new Y.Doc();
  const pictures = SRC.map((src, index) => {
    const element = new Y.XmlElement('decorator');
    element.setAttribute('__type', 'image');
    element.setAttribute('__src', src);
    element.setAttribute('__altText', index === 0 ? 'Shirt collar' : 'Coat cuff');
    return element;
  });
  doc.getXmlFragment('root').insert(0, pictures);
  pictures.forEach((element, index) => {
    (element as unknown as { _collabNode: { _key: string } })._collabNode = { _key: KEYS[index]! };
  });
  const root = document.createElement('div');
  for (const key of KEYS) {
    const block = document.createElement('div');
    block.setAttribute('data-block-decorator-key', key);
    root.appendChild(block);
  }
  document.body.appendChild(root);
  const editor = createEditor();
  vi.spyOn(editor, 'getRootElement').mockReturnValue(root);
  const at = (index: number) => {
    const item = pictures[index]!._item!;
    return toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
  };
  const comments = doc.getMap('comments');
  /** A comment as the server writes it: a root on picture index, with its part, or a reply under parentId. */
  const write = (id: string, text: string, { picture, area, parentId }: { picture?: number; area?: typeof PART; parentId?: string }) => doc.transact(() => {
    const record: Record<string, unknown> = { author: 'ada', text, createdAt: 1, updatedAt: 1, source: 'user', reactions: {} };
    if (parentId) record.parentId = parentId;
    if (picture !== undefined) {
      record.pictureLabel = picture === 0 ? 'Shirt collar' : 'Coat cuff';
      if (area) record.area = { ...area, picture: pictureKey(SRC[picture]!) };
      comments.set('a:' + id, { kind: 'block', start: at(picture), end: at(picture), status: 'anchored', quote: '' });
    }
    comments.set('c:' + id, record);
  });
  const stop = bindCommentPaint(editor, { doc, id: 'way-back' } as unknown as Binding);
  const paint = () => painterOf(editor)!.paint();
  /** What the person sees: each painted comment, the block it is on, and the part it shows there. */
  const seen = () => {
    paint();
    return [...painterOf(editor)!.painted].map(([id, entry]) => ({ id, block: entry.key, area: entry.area ?? null })).sort((a, b) => a.id.localeCompare(b.id));
  };
  const parts = () => KEYS.flatMap((key) => areasOn(editor, key).map((view) => ({ id: view.id, key, area: view.area })));
  return { doc, write, seen, parts, stop };
}

it('comments on part of a picture stay readable and unchanged with the switch off, and their parts come back on @p:mean-1', () => {
  const turn = switches();
  turn(true);
  const { doc, write, seen, parts, stop } = board();
  write('collar', 'This collar.', { picture: 0, area: PART });
  write('cuff', 'The cuff, lower right.', { picture: 1, area: OTHER });
  write('whole', 'All of this cuff.', { picture: 1 });
  const on = [
    { id: 'collar', block: KEYS[0], area: PART },
    { id: 'cuff', block: KEYS[1], area: OTHER },
    { id: 'whole', block: KEYS[1], area: null },
  ];
  expect(seen(), 'on: each part shows where it was drawn').toEqual(on);
  const stored = structuredClone(doc.getMap('comments').toJSON());

  turn(false);
  expect(seen(), 'off: every comment still paints, on its whole picture').toEqual(on.map((entry) => ({ ...entry, area: null })));
  expect(parts(), 'off: no part shows').toEqual([]);
  expect(doc.getMap('comments').toJSON(), 'off: reading them changes nothing').toEqual(stored);
  // Off, the thread is answered and its words edited, as on any comment; the server keeps the part on its record.
  write('reply', 'The left one?', { parentId: 'collar' });
  doc.transact(() => {
    const record = doc.getMap('comments').get('c:collar') as Record<string, unknown>;
    doc.getMap('comments').set('c:collar', { ...record, text: 'This collar, the soft roll.', updatedAt: 2 });
  });
  expect(seen().map((entry) => entry.id), 'off: the reply joins the thread, which still paints').toEqual(['collar', 'cuff', 'whole']);

  turn(true);
  expect(seen(), 'on again: every part is back').toEqual(on);
  expect(parts(), 'on again: the parts are on their pictures').toEqual([
    { id: 'collar', key: KEYS[0], area: PART },
    { id: 'cuff', key: KEYS[1], area: OTHER },
  ]);
  const after = doc.getMap('comments').toJSON() as Record<string, { text?: string; area?: unknown }>;
  expect(after['c:collar']?.area, 'the part on its record, on the picture it was drawn on').toEqual({ ...PART, picture: pictureKey(SRC[0]!) });
  expect(after['c:collar']?.text).toBe('This collar, the soft roll.');
  expect(after['c:reply']?.text).toBe('The left one?');
  expect(after['c:cuff'], 'the comment nobody touched is as it was').toEqual(stored['c:cuff']);
  stop();
});

it("a file-backed note's comments keep their part and picture name through moss's read and save @p:mean-1", () => {
  const area = { ...PART, picture: pictureKey(SRC[0]!) };
  const read = hydrateComments({
    part: { text: 'This collar.', createdAt: 1, updatedAt: 1, source: 'user', area, pictureLabel: 'Shirt collar' },
    whole: { text: 'All of it.', createdAt: 2, updatedAt: 2, source: 'user', pictureLabel: 'Coat cuff' },
  });
  // moss edits a comment by copying it with new words, as its thread view does.
  const edited = { ...read, part: { ...read.part!, text: 'This collar, the soft roll.', updatedAt: 3 } };
  const saved = buildCommentMetadata(edited);
  expect(saved.part).toMatchObject({ text: 'This collar, the soft roll.', area, pictureLabel: 'Shirt collar' });
  expect(saved.whole).toMatchObject({ pictureLabel: 'Coat cuff' });
  expect(saved.whole).not.toHaveProperty('area');
});
