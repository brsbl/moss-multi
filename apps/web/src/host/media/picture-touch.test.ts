// @vitest-environment jsdom
// A picture under a finger (deviation 48): which pictures the full view goes between and takes in when one arrives,
// what brings the bar back for a mouse or a key, what puts it away, the menus a long press keeps away, the one set of
// listeners the page's pictures share, and the one observer the table rows share.
import { getDefaultStore } from 'jotai';
import { act, createElement, useRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CANVAS_LIGHTBOX_SCOPE_ATTR, lightboxSrcAtom } from '@moss-desktop/renderer/editor/components/ImageLightbox';
import { FINGER_ATTR, notePictures, refreshCarousel, usePictureTouch, watchRow } from './picture-touch.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Picture() {
  const image = useRef<HTMLImageElement>(null);
  const block = useRef<HTMLDivElement>(null);
  const touch = usePictureTouch(image, block);
  return createElement('div', { ref: block, ...touch.handlers, 'data-block': '' },
    touch.barHost(createElement('div', { 'data-media-node-header': '' }, createElement('button', null, 'Delete'))),
    createElement('img', { ref: image, alt: 'picture', 'data-note-picture': '' }));
}

const pointer = (type: string, pointerType: string, target: Element) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true });
  Object.defineProperties(event, { pointerType: { value: pointerType }, isPrimary: { value: true }, pointerId: { value: 1 } });
  act(() => { target.dispatchEvent(event); });
};
const img = () => document.querySelector('img')!;
const touched = () => document.documentElement.hasAttribute(FINGER_ATTR);
const bar = () => document.querySelector('[data-picture-bar-layer]');

let root: Root;
let container: HTMLElement;
beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  act(() => root.render(createElement(Picture)));
});
afterEach(() => {
  pointer('pointermove', 'mouse', document.body);
  vi.restoreAllMocks();
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
});

describe('usePictureTouch', () => {
  it('brings the bar back for a mouse after a finger', () => {
    pointer('pointerdown', 'touch', img());
    expect(touched()).toBe(true);
    pointer('pointermove', 'mouse', img());
    expect(touched()).toBe(false);
  });

  it('brings the bar back for a key after a finger', () => {
    pointer('pointerdown', 'touch', img());
    act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true })); });
    expect(touched()).toBe(false);
  });

  it('puts the bar away when the screen turns', () => {
    vi.useFakeTimers();
    pointer('pointerdown', 'touch', img());
    act(() => { vi.advanceTimersByTime(500); });
    expect(bar()).not.toBeNull();
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(bar()).toBeNull();
  });

  it('puts the bar away when the page moves under it', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] });
    let top = 100;
    vi.spyOn(img(), 'getBoundingClientRect').mockImplementation(() => ({ top, left: 0, bottom: top + 50, right: 50, width: 50, height: 50 }) as DOMRect);
    pointer('pointerdown', 'touch', img());
    act(() => { vi.advanceTimersByTime(500); });
    act(() => { vi.advanceTimersByTime(100); });
    expect(bar(), 'the bar stays while its picture stays').not.toBeNull();
    top = 340;
    act(() => { vi.advanceTimersByTime(50); });
    expect(bar()).toBeNull();
  });

  it('shares one set of listeners however many pictures a finger presses', () => {
    const added = [vi.spyOn(document, 'addEventListener'), vi.spyOn(window, 'addEventListener')];
    for (let i = 0; i < 5; i += 1) {
      pointer('pointerdown', 'touch', img());
      pointer('pointerup', 'touch', img());
      act(() => { document.body.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true })); });
    }
    const kinds = added.flatMap((spy) => spy.mock.calls.map(([type]) => type));
    expect(kinds.filter((type) => type === 'keydown' || type === 'contextmenu' || type === 'pointermove')).toEqual([]);
  });

  it("keeps the phone's menu and the image menu away from a finger's long press", () => {
    const imageMenu = vi.fn();
    document.addEventListener('contextmenu', imageMenu, true);
    pointer('pointerdown', 'touch', img());
    const menu = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    img().dispatchEvent(menu);
    document.removeEventListener('contextmenu', imageMenu, true);
    expect(menu.defaultPrevented).toBe(true);
    expect(imageMenu).not.toHaveBeenCalled();
  });
});

describe('notePictures', () => {
  it("goes between the note's pictures, not a video's thumbnail or a link's icon", () => {
    const note = document.createElement('div');
    note.setAttribute('data-lexical-editor', 'true');
    note.innerHTML = [
      '<div data-block-decorator-key="1"><img data-note-picture="" src="https://example.com/a.png"></div>',
      '<div data-block-decorator-key="2"><img src="https://example.com/video-thumbnail.jpg"></div>',
      '<div data-block-decorator-key="3"><span><img src="https://example.com/icon.png"></span></div>',
      '<div data-block-decorator-key="4"><img data-note-picture="" src="https://example.com/b.png"></div>',
    ].join('');
    const second = note.querySelectorAll('img')[3]!;
    expect(notePictures(second)).toEqual({ sources: ['https://example.com/a.png', 'https://example.com/b.png'], index: 1 });
  });
});

describe('refreshCarousel', () => {
  it('takes in a picture that arrived while the full view is open, staying on the one shown', () => {
    const note = document.body.appendChild(document.createElement('div'));
    note.setAttribute(CANVAS_LIGHTBOX_SCOPE_ATTR, 'canvas:note');
    note.innerHTML = '<img data-note-picture="" src="https://example.com/a.png"><img data-note-picture="" src="https://example.com/b.png">';
    const store = getDefaultStore();
    store.set(lightboxSrcAtom, { kind: 'carousel', sources: ['https://example.com/b.png'], index: 0, scope: 'canvas:note' });
    refreshCarousel();
    expect(store.get(lightboxSrcAtom)).toEqual({ kind: 'carousel', sources: ['https://example.com/a.png', 'https://example.com/b.png'], index: 1, scope: 'canvas:note' });
    store.set(lightboxSrcAtom, null);
    note.remove();
  });
});

describe('watchRow', () => {
  it("watches every table row with one observer and tells a row's pictures once it nears", () => {
    const made: { observed: Element[]; near: (entries: { target: Element; isIntersecting: boolean }[]) => void }[] = [];
    vi.stubGlobal('IntersectionObserver', class {
      observed: Element[] = [];
      constructor(near: (entries: { target: Element; isIntersecting: boolean }[]) => void) { made.push(Object.assign(this, { near })); }
      observe(row: Element) { this.observed.push(row); }
      unobserve(row: Element) { this.observed = this.observed.filter((r) => r !== row); }
    });
    const [first, second] = [document.createElement('tr'), document.createElement('tr')];
    const [a, b, c] = [vi.fn(), vi.fn(), vi.fn()];
    watchRow(first, a);
    watchRow(first, b);
    watchRow(second, c);
    expect(made).toHaveLength(1);
    expect(made[0]!.observed).toEqual([first, second]);
    made[0]!.near([{ target: first, isIntersecting: true }]);
    expect([a.mock.calls.length, b.mock.calls.length, c.mock.calls.length]).toEqual([1, 1, 0]);
    expect(made[0]!.observed).toEqual([second]);
    vi.unstubAllGlobals();
  });
});
