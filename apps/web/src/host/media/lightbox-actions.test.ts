// @vitest-environment jsdom
// The full view's Comment (comments.md §15) acts on the block its picture came from: through an arrival before it, a
// copy of the same picture elsewhere, an agent replacing it while open, a picture still loading after a swipe, a
// pinch, and a reader, who gets no Comment.
import { getDefaultStore } from 'jotai';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CANVAS_LIGHTBOX_SCOPE_ATTR, lightboxSrcAtom } from '@moss-desktop/renderer/editor/components/ImageLightbox';
import { LightboxActions } from './lightbox-actions.tsx';
import { notePictures, refreshCarousel, shownSlide } from './picture-touch.tsx';

let commenter = true;
vi.mock('../comments/adapter.ts', () => ({ useBlockCanComment: () => commenter }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
Element.prototype.scrollIntoView = () => undefined;
const store = getDefaultStore();
const A = 'https://example.com/a.png';
const B = 'https://example.com/b.png';

/** A note of picture blocks (key, source), whose editor finds each block by its key. */
function note(pictures: [string, string][]) {
  const root = document.body.appendChild(document.createElement('div'));
  root.setAttribute('data-lexical-editor', '');
  root.setAttribute(CANVAS_LIGHTBOX_SCOPE_ATTR, 'canvas:note');
  const updates = new Set<() => void>();
  const editor = {
    getElementByKey: (key: string) => root.querySelector<HTMLElement>('[data-block-decorator-key="' + key + '"]'),
    isEditable: () => true,
    dispatchCommand: vi.fn(),
    registerUpdateListener: (listener: () => void) => { updates.add(listener); return () => updates.delete(listener); },
  };
  Object.assign(root, { __lexicalEditor: editor });
  const block = (key: string, src: string) => {
    const element = document.createElement('div');
    element.setAttribute('data-block-decorator-key', key);
    element.innerHTML = '<img data-note-picture="" src="' + src + '">';
    return element;
  };
  for (const [key, src] of pictures) root.appendChild(block(key, src));
  const changed = () => act(() => { for (const listener of [...updates]) listener(); });
  return { root, editor, block, changed, img: (key: string) => editor.getElementByKey(key)!.querySelector('img')! };
}

let shown: (src: string) => void = () => undefined;
let redrawParent: () => void = () => undefined;
/** The full view's column: the picture shown, then the actions row. */
function Column() {
  const [src, setSrc] = useState('');
  const [, setCount] = useState(0);
  shown = setSrc;
  redrawParent = () => setCount((count) => count + 1);
  return createElement('div', null, createElement('img', { src }), createElement(LightboxActions));
}

let container: HTMLElement;
let view: Root;
beforeEach(() => {
  commenter = true;
  container = document.body.appendChild(document.createElement('div'));
  view = createRoot(container);
  act(() => view.render(createElement(Column)));
});
afterEach(() => {
  act(() => { store.set(lightboxSrcAtom, null); view.unmount(); });
  document.body.innerHTML = '';
});

/** Opens the full view on block \`key\`'s picture as a tap does, and shows \`on\` on screen, loaded unless \`loading\`. */
function open(made: ReturnType<typeof note>, key: string, on = made.img(key).src, loading = false) {
  act(() => store.set(lightboxSrcAtom, { kind: 'carousel', ...notePictures(made.img(key)), scope: 'canvas:note' }));
  onScreen(on, loading);
}
function onScreen(src: string, loading = false) {
  act(() => shown(src));
  const img = container.querySelector('img')!;
  Object.defineProperties(img, { complete: { value: !loading, configurable: true }, naturalWidth: { value: loading ? 0 : 10, configurable: true } });
  act(() => { img.dispatchEvent(new Event('load')); });
}
const comment = () => container.querySelector<HTMLButtonElement>('[data-lightbox-comment]');

it('comments on the copy it was opened on, through a picture arriving before it', () => {
  const made = note([['1', A], ['2', B], ['3', A]]);
  open(made, '3');
  made.root.insertBefore(made.block('0', B), made.root.firstChild);
  refreshCarousel();
  expect(shownSlide(store.get(lightboxSrcAtom))?.nodeKey, 'the second copy, not the first with its address').toBe('3');
  act(() => comment()!.click());
  expect(made.editor.dispatchCommand).toHaveBeenCalledWith(expect.anything(), { nodeKey: '3' });
  expect(store.get(lightboxSrcAtom), 'the full view closes').toBeNull();
});

it('hides Comment and keeps the view open when an agent replaces the picture or its block goes', () => {
  const made = note([['1', A], ['2', B]]);
  open(made, '2');
  expect(comment()).not.toBeNull();
  const button = comment()!;
  made.img('2').src = A;
  act(() => button.click());
  expect(made.editor.dispatchCommand, 'nothing else is aimed at').not.toHaveBeenCalled();
  expect(store.get(lightboxSrcAtom), 'the view stays').not.toBeNull();
  expect(comment(), 'and Comment goes').toBeNull();
  made.img('2').src = B;
  made.changed();
  expect(comment()).not.toBeNull();
  made.editor.getElementByKey('2')!.remove();
  made.changed();
  expect(comment(), 'a block that is gone takes no comment').toBeNull();
});

it('waits after a swipe until the picture on screen is the one Comment is for', () => {
  const made = note([['1', A], ['2', B]]);
  open(made, '1');
  act(() => store.set(lightboxSrcAtom, (state) => (state?.kind === 'carousel' ? { ...state, index: 1 } : state)));
  onScreen(A);
  expect(comment(), 'the previous picture still shows').toBeNull();
  onScreen(B, true);
  expect(comment(), 'the next is loading').toBeNull();
  onScreen(B);
  act(() => comment()!.click());
  expect(made.editor.dispatchCommand).toHaveBeenCalledWith(expect.anything(), { nodeKey: '2' });
});

it('stays above a zoomed picture, and a pinch looks nothing up on the board', () => {
  const made = note([['1', A]]);
  open(made, '1');
  expect(comment()!.parentElement!.className).toMatch(/\brelative\b.*\bz-10\b/);
  const looks = [vi.spyOn(document, 'querySelectorAll'), vi.spyOn(Element.prototype, 'querySelectorAll'), vi.spyOn(Element.prototype, 'querySelector')];
  for (let pinch = 0; pinch < 5; pinch += 1) act(() => redrawParent());
  expect(looks.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
  expect(comment()).not.toBeNull();
  for (const spy of looks) spy.mockRestore();
});

it('offers a reader no Comment', () => {
  commenter = false;
  const made = note([['1', A]]);
  open(made, '1');
  expect(comment()).toBeNull();
});
