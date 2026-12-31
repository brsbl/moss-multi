// @vitest-environment jsdom
// Comments on part of a picture, in the browser (docs/design/comments.md §15): unsent words stay with their note,
// picture and part; a comment's reshapes save one at a time, in order, and only the newest shape shows; a drag starts
// from a nudge still waiting to save and moves an edge by as much as the pointer moves; hover and click pick the same
// comment; a picture that loads late moves its comments' boxes; and with the switch off a picture runs nothing.
import { createLexicalComposerContext, LexicalComposerContext } from '@lexical/react/LexicalComposerContext';
import type { Binding } from '@lexical/yjs';
import { commentDraftAtom } from '@moss-desktop/renderer/editor/plugins/CommentPlugin';
import { toBase64 } from '@moss-multi/core/tree-anchor';
import { pictureKey, type PictureArea } from '@moss-multi/protocol/picture-area';
import { getDefaultStore } from 'jotai';
import { createEditor, type LexicalEditor } from 'lexical';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { reshapeArea } from './api.ts';
import {
  cancelPick, draftKeyOf, draftPicture, finishPick, holdShape, partWithWords, pendingShape, pickingOn, settleShape, startPick, subscribeAreas,
} from './areas.ts';
import { setPictureAreasSource } from './areas-switch.ts';
import { bindCommentPaint, commentsAtPoint, painterOf, setActive, subscribePaint } from './paint.ts';
import { setMyPrincipalId } from './people.ts';
import { PictureAreas } from './PictureAreas.tsx';

let frames: (FrameRequestCallback | null)[] = [];
function flushFrames(): void {
  for (let round = 0; round < 5 && frames.length; round += 1) {
    const due = frames;
    frames = [];
    for (const callback of due) callback?.(0);
  }
}

let switchOn = true;
const switchListeners = new Set<() => void>();
function turn(on: boolean): void {
  switchOn = on;
  for (const listener of [...switchListeners]) listener();
}
setPictureAreasSource({
  on: (id) => id === 'picture-areas' && switchOn,
  subscribe: (listener) => {
    switchListeners.add(listener);
    return () => switchListeners.delete(listener);
  },
});

/** Every element's box, by element; the rest are 100 by 100 at the origin. */
const boxes = new Map<Element, DOMRect>();
const rect = (left: number, top: number, width: number, height: number) => new DOMRect(left, top, width, height);
let observers: { callback: ResizeObserverCallback; targets: Element[] }[] = [];

/** The PATCHes the server took, each answered when its gate opens (at once without one). */
let patches: { id: string; area: Record<string, unknown> }[] = [];
let gates: (() => void)[] = [];
let gated = false;
let refuse = new Set<number>();

beforeEach(() => {
  frames = [];
  patches = [];
  gates = [];
  gated = false;
  refuse = new Set();
  observers = [];
  boxes.clear();
  turn(true);
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', (handle: number) => {
    frames[handle - 1] = null;
  });
  vi.stubGlobal('CSS', { escape: (value: string) => value, highlights: new Map() });
  vi.stubGlobal('Highlight', class extends Set<Range> {});
  vi.stubGlobal('ResizeObserver', class {
    readonly entry: { callback: ResizeObserverCallback; targets: Element[] };
    constructor(callback: ResizeObserverCallback) {
      this.entry = { callback, targets: [] };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.push(target);
    }
    disconnect() {
      this.entry.targets = [];
    }
  });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const at = patches.length;
    const body = JSON.parse(String(init?.body ?? '{}')) as { area: Record<string, unknown> };
    patches.push({ id: decodeURIComponent(String(input).split('/').pop() ?? ''), area: body.area });
    if (gated) await new Promise<void>((resolve) => gates.push(resolve));
    return refuse.has(at) ? Response.json({ error: 'rate-limited' }, { status: 429 }) : Response.json({}, { status: 200 });
  });
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    return boxes.get(this) ?? rect(0, 0, 100, 100);
  });
  Element.prototype.setPointerCapture = () => undefined;
  setMyPrincipalId('ada');
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

const SRC = 'assets/collar.jpg';
const KEY = 'k-collar';

/** A bound note holding one picture, rendered as its block with the picture inside. */
function note(docId: string) {
  const doc = new Y.Doc();
  const element = new Y.XmlElement('decorator');
  element.setAttribute('__type', 'image');
  element.setAttribute('__src', SRC);
  doc.getXmlFragment('root').insert(0, [element]);
  (element as unknown as { _collabNode: { _key: string } })._collabNode = { _key: KEY };
  const root = document.createElement('div');
  const block = document.createElement('div');
  block.setAttribute('data-block-decorator-key', KEY);
  const image = document.createElement('img');
  image.setAttribute('data-picture-areas-image', '');
  const holder = document.createElement('div');
  block.appendChild(image);
  block.appendChild(holder);
  root.appendChild(block);
  document.body.appendChild(root);
  const editor = createEditor();
  vi.spyOn(editor, 'getRootElement').mockReturnValue(root);
  const item = element._item!;
  const at = toBase64(Y.encodeRelativePosition(Y.createRelativePositionFromJSON({ type: null, tname: null, item: { client: item.id.client, clock: item.id.clock }, assoc: 0 })));
  const comments = doc.getMap('comments');
  const write = (id: string, area?: PictureArea, createdAt = 1) => doc.transact(() => {
    comments.set('c:' + id, { author: 'ada', text: id, createdAt, updatedAt: createdAt, source: 'user', reactions: {}, ...(area ? { area: { ...area, picture: pictureKey(SRC) } } : {}) });
    comments.set('a:' + id, { kind: 'block', start: at, end: at, status: 'anchored', quote: '' });
  });
  const stop = bindCommentPaint(editor, { doc, id: docId } as unknown as Binding);
  const paint = () => painterOf(editor)!.paint();
  return { doc, editor, root, block, image, holder, write, paint, stop };
}

let reactRoot: Root | null = null;
async function render(editor: LexicalEditor, holder: HTMLElement, image: HTMLImageElement): Promise<void> {
  reactRoot = createRoot(holder);
  const context = createLexicalComposerContext(null, undefined);
  await act(async () => reactRoot!.render(createElement(LexicalComposerContext.Provider, { value: [editor, context] },
    createElement(PictureAreas, { nodeKey: KEY, image: { current: image } }))));
}
async function unmount(): Promise<void> {
  if (reactRoot) await act(async () => reactRoot!.unmount());
  reactRoot = null;
}
afterEach(unmount);

const settle = () => act(async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
});

function pointer(target: Element, type: string, clientX: number, clientY: number): void {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, clientY, button: 0 });
  Object.defineProperty(event, 'pointerType', { value: 'mouse' });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  target.dispatchEvent(event);
}

const PART: PictureArea = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
const OTHER: PictureArea = { x: 0.5, y: 0.5, w: 0.3, h: 0.3 };

// ---- Unsent words per note, picture and part ----

/** The comment box moss opens after a pick, as its draft save and restore see it: open, then closed with words. */
function box(noteId: string) {
  const store = getDefaultStore();
  return {
    key: () => draftKeyOf(noteId, 'node:' + KEY),
    close: (key: string, text: string) => store.set(commentDraftAtom, new Map(store.get(commentDraftAtom)).set(key, { text, savedAt: Date.now() })),
    words: (key: string) => store.get(commentDraftAtom).get(key)?.text,
    gone: () => {
      document.documentElement.setAttribute('data-moss-comment-ui-open', '');
      return Promise.resolve().then(() => {
        document.documentElement.removeAttribute('data-moss-comment-ui-open');
        return new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
  };
}

it('words left on a part come back on it: Escape and an immediate reopen starts the keyboard pick there', async () => {
  const { editor, stop } = note('drafts-escape');
  const store = getDefaultStore();
  const composer = box('drafts-escape');
  startPick(editor, KEY, () => undefined);
  finishPick(editor, PART, { store, noteId: 'drafts-escape' });
  const onPart = composer.key();
  composer.close(onPart, 'This collar.');
  await composer.gone();
  expect(composer.key(), 'closed, the box is on the whole picture again').toBe('drafts-escape:node:' + KEY);
  // Reopened at once, the keyboard pick starts on the part with words, and Enter opens the box on it with them.
  const start = partWithWords(store, 'drafts-escape', KEY, null);
  expect(start).toEqual(PART);
  startPick(editor, KEY, () => undefined);
  finishPick(editor, start, { store, noteId: 'drafts-escape' });
  expect(composer.key()).toBe(onPart);
  expect(composer.words(composer.key())).toBe('This collar.');
  stop();
});

it('each part keeps its own words, apart from the whole picture and other notes, the switch off included', async () => {
  const { editor, stop } = note('drafts-parts');
  const store = getDefaultStore();
  const composer = box('drafts-parts');
  const keys: string[] = [];
  for (const area of [PART, OTHER, null]) {
    startPick(editor, KEY, () => undefined);
    finishPick(editor, area, { store, noteId: 'drafts-parts' });
    keys.push(composer.key());
    await composer.gone();
  }
  // A success on part A clears and closes only the box keyed as A's; B's box with the same words is another key.
  expect(new Set(keys).size, 'A, B and the whole picture are three drafts').toBe(3);
  expect(keys[2]).toBe('drafts-parts:node:' + KEY);
  expect(draftKeyOf('another-note', 'node:' + KEY), 'another note').toBe('another-note:node:' + KEY);
  // Off, Add comment opens moss's box at once, with no pick: it is the whole picture's box, never a part's.
  turn(false);
  expect(composer.key()).toBe(keys[2]);
  stop();
});

it("words on a part of a picture replaced since come back on what she marks again, drawn on the new picture", async () => {
  const { editor, stop } = note('drafts-replaced');
  const store = getDefaultStore();
  const composer = box('drafts-replaced');
  let shown = 'p-old';
  vi.spyOn(editor, 'getEditorState').mockReturnValue({ read: () => shown } as never);
  startPick(editor, KEY, () => undefined);
  finishPick(editor, PART, { store, noteId: 'drafts-replaced' });
  const old = composer.key();
  composer.close(old, 'This collar.');
  await composer.gone();
  shown = 'p-new';
  expect(partWithWords(store, 'drafts-replaced', KEY, 'p-new'), 'the old part is not offered on the new picture').toBeNull();
  startPick(editor, KEY, () => undefined);
  finishPick(editor, OTHER, { store, noteId: 'drafts-replaced' });
  expect(draftPicture(editor, KEY), 'the part is drawn on the picture she sees').toBe('p-new');
  expect(composer.words(composer.key())).toBe('This collar.');
  expect(composer.words(old), 'the old part keeps no copy').toBeUndefined();
  stop();
});

// ---- Reshapes ----

it("a comment's reshapes save one at a time, in order, and only the newest shape shows", async () => {
  gated = true;
  const first = reshapeArea('reshape-order', 'c1', { ...PART, w: 0.4 });
  const second = reshapeArea('reshape-order', 'c1', { ...PART, w: 0.5 });
  await settle();
  expect(patches.map((patch) => patch.area.w), 'the second waits for the first').toEqual([0.4]);
  expect(pendingShape('reshape-order', 'c1')?.w).toBe(0.5);
  refuse.add(0);
  gates.shift()!();
  await first;
  await settle();
  expect(pendingShape('reshape-order', 'c1')?.w, 'an older failed save leaves the newer shape').toBe(0.5);
  expect(patches.map((patch) => patch.area.w)).toEqual([0.4, 0.5]);
  gates.shift()!();
  await second;
  holdShape('reshape-other', 'c1', OTHER);
  settleShape('reshape-order', 'c1');
  expect(pendingShape('reshape-other', 'c1'), 'another note is untouched').toEqual(OTHER);
});

it('a held shape that expires unread paints the stored one again', () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const { editor, write, paint, stop } = note('reshape-expiry');
  write('c1', PART);
  holdShape('reshape-expiry', 'c1', OTHER);
  paint();
  expect(painterOf(editor)!.painted.get('c1')?.area).toEqual(OTHER);
  vi.advanceTimersByTime(10_001);
  flushFrames();
  expect(painterOf(editor)!.painted.get('c1')?.area).toEqual(PART);
  stop();
});

// ---- Edges ----

async function editing(docId: string) {
  const fixture = note(docId);
  fixture.write('c1', PART);
  fixture.paint();
  setActive(fixture.editor, 'c1');
  await render(fixture.editor, fixture.holder, fixture.image);
  const edge = (name: string) => fixture.holder.querySelector('[data-area-edge="' + name + '"]')!;
  return { ...fixture, edge };
}

it('a keyboard nudge still waiting to save is saved before a drag starts, and its timer does not fire mid-drag', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const { edge, stop } = await editing('edge-nudge');
  const right = edge('right');
  expect(right).not.toBeNull();
  await act(async () => {
    right.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', shiftKey: true, bubbles: true }));
  });
  await act(async () => pointer(right, 'pointerdown', 65, 40));
  await settle();
  expect(patches.map((patch) => patch.area.w), 'the nudge is saved as the drag starts').toEqual([0.45]);
  await act(async () => pointer(right, 'pointermove', 85, 40));
  await act(async () => {
    vi.advanceTimersByTime(600);
  });
  await settle();
  expect(patches.length, 'nothing saves mid-drag').toBe(1);
  await act(async () => pointer(right, 'pointerup', 85, 40));
  await settle();
  expect(patches.map((patch) => patch.area.w)).toEqual([0.45, 0.65]);
  stop();
});

it('an edge pressed off its centre and brought back to where it was pressed leaves the part as it is', async () => {
  const { edge, stop } = await editing('edge-grab');
  const right = edge('right');
  await act(async () => pointer(right, 'pointerdown', 57, 40));
  await act(async () => pointer(right, 'pointermove', 75, 40));
  await act(async () => pointer(right, 'pointermove', 57, 40));
  await act(async () => pointer(right, 'pointerup', 57, 40));
  await settle();
  expect(patches).toEqual([]);
  stop();
});

// ---- Hover and click ----

it('hover picks the smallest part under the pointer, as a click does, over a newer whole-picture comment', () => {
  const { editor, write, paint, stop } = note('hover-part');
  write('part', PART, 1);
  write('whole', undefined, 2);
  paint();
  expect(commentsAtPoint(editor, 30, 30), 'on the part').toEqual(['part']);
  expect(commentsAtPoint(editor, 90, 90), 'off it, the whole picture').toEqual(['whole']);
  stop();
});

// ---- A picture that loads or resizes late ----

it("a picture that resizes on its own moves its comments' hit boxes and measures the gutter again", async () => {
  const { editor, image, holder, write, paint, stop } = note('late-picture');
  write('c1', PART);
  paint();
  await render(editor, holder, image);
  flushFrames();
  expect(commentsAtPoint(editor, 30, 30)).toEqual(['c1']);
  const measured = vi.fn();
  const unsubscribe = subscribePaint(editor, measured);
  // The picture loads at twice its size; the editor's root does not resize.
  boxes.set(image, rect(0, 0, 200, 200));
  const watcher = observers.find((entry) => entry.targets.includes(image))!;
  await act(async () => watcher.callback([], {} as ResizeObserver));
  flushFrames();
  expect(commentsAtPoint(editor, 30, 30), 'the old place').toEqual([]);
  expect(commentsAtPoint(editor, 60, 60), 'the new one').toEqual(['c1']);
  expect(measured).toHaveBeenCalled();
  unsubscribe();
  stop();
});

// ---- Work per picture ----

it('with the switch off a picture has no layer: nothing subscribes, measures or observes', async () => {
  turn(false);
  const { editor, image, holder, stop } = note('switch-off');
  observers = [];
  const listen = vi.spyOn(image, 'addEventListener');
  await render(editor, holder, image);
  expect(observers).toEqual([]);
  expect(listen).not.toHaveBeenCalled();
  expect(holder.querySelector('[data-picture-areas]')).toBeNull();
  turn(true);
  await act(async () => undefined);
  expect(holder.querySelector('[data-picture-areas]'), 'on again, the layer is back').not.toBeNull();
  stop();
});

it('an edit that leaves every area as it was tells no picture layer', () => {
  const { editor, write, paint, stop } = note('quiet-edit');
  write('c1', PART);
  paint();
  const heard = vi.fn();
  const unsubscribe = subscribeAreas(heard);
  paint();
  paint();
  expect(heard).not.toHaveBeenCalled();
  write('c2', OTHER);
  paint();
  expect(heard).toHaveBeenCalledTimes(1);
  unsubscribe();
  stop();
  void editor;
});

it('a pick whose picture goes ends, keeping nothing', async () => {
  const { editor, image, holder, stop } = note('abandoned-pick');
  await render(editor, holder, image);
  await act(async () => startPick(editor, KEY, () => undefined));
  expect(pickingOn(editor)).toBe(KEY);
  await unmount();
  await settle();
  expect(pickingOn(editor)).toBeNull();
  cancelPick(editor);
  stop();
});
