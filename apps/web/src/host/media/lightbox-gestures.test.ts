// @vitest-environment jsdom
// A zoomed picture in the full view moves under one finger, but never off the screen, and comes back within bounds
// when the screen turns; a swipe on a whole picture reads no layout.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { panned, useLightboxGestures } from './lightbox-gestures.ts';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Viewed() {
  const gestures = useLightboxGestures('picture', 'picture.png', () => undefined);
  const { style, ...handlers } = gestures;
  return createElement('div', { 'data-picture': '', style, ...handlers });
}

let root: Root;
let container: HTMLElement;
let size = { width: 400, height: 300 };
let reads = 0;
const picture = () => container.querySelector<HTMLElement>('[data-picture]')!;
const touch = (type: string, id: number, x: number, y: number) => {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
  Object.defineProperties(event, { pointerType: { value: 'touch' }, pointerId: { value: id }, isPrimary: { value: id === 1 } });
  act(() => { picture().dispatchEvent(event); });
};
const offset = () => /translate\((-?[\d.]+)px, (-?[\d.]+)px\)/.exec(picture().style.transform)?.slice(1).map(Number) ?? [0, 0];

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  act(() => root.render(createElement(Viewed)));
  reads = 0;
  Object.defineProperty(picture(), 'offsetWidth', { get: () => { reads += 1; return size.width; } });
  Object.defineProperty(picture(), 'offsetHeight', { get: () => { reads += 1; return size.height; } });
});
it("takes the picture's shape when it loads, so a finger's full view can size it to the screen, and forgets it for the next", () => {
  function Shown({ src, slide = src }: { src: string; slide?: string }) {
    return createElement('img', { 'data-shown': '', src, ...useLightboxGestures(slide, src) });
  }
  const host = document.body.appendChild(document.createElement('div'));
  const shown = createRoot(host);
  const img = () => host.querySelector<HTMLImageElement>('[data-shown]')!;
  const ratio = () => img().style.getPropertyValue('--picture-ratio');
  act(() => shown.render(createElement(Shown, { src: 'wide.png' })));
  expect(ratio(), 'unknown before it loads').toBe('');
  Object.defineProperties(img(), { naturalWidth: { value: 320 }, naturalHeight: { value: 180 } });
  act(() => { img().dispatchEvent(new Event('load')); });
  expect(Number(ratio())).toBeCloseTo(320 / 180);
  // Another slide on the same file, a copy of it or the same picture moved along by one that arrived before it: the
  // browser loads nothing new, so the shape it has stays.
  act(() => shown.render(createElement(Shown, { src: 'wide.png', slide: '1:wide.png' })));
  expect(Number(ratio()), 'a copy of the picture keeps its shape').toBeCloseTo(320 / 180);
  act(() => shown.render(createElement(Shown, { src: 'tall.png' })));
  expect(ratio(), 'the next picture starts unknown').toBe('');
  act(() => shown.unmount());
  host.remove();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  size = { width: 400, height: 300 };
});

describe('useLightboxGestures', () => {
  it('reads no layout during a swipe on a whole picture', () => {
    touch('pointerdown', 1, 300, 150);
    for (let x = 290; x > 100; x -= 10) touch('pointermove', 1, x, 150);
    touch('pointerup', 1, 100, 150);
    expect(reads).toBe(0);
  });

  it('brings a zoomed picture back within bounds when the screen turns', () => {
    touch('pointerdown', 1, 190, 150);
    touch('pointerdown', 2, 210, 150);
    touch('pointermove', 2, 290, 150);
    touch('pointermove', 1, 110, 150);
    touch('pointerup', 2, 290, 150);
    touch('pointerup', 1, 110, 150);
    touch('pointerdown', 1, 100, 100);
    touch('pointermove', 1, 5_000, 100);
    touch('pointerup', 1, 5_000, 100);
    const [before] = offset();
    expect(before, 'dragged to the edge of its zoom').toBeGreaterThan(200);
    size = { width: 100, height: 300 };
    act(() => { window.dispatchEvent(new Event('resize')); });
    const scale = Number(/scale\(([\d.]+)\)/.exec(picture().style.transform)![1]);
    expect(offset()[0]).toBeLessThanOrEqual(((scale - 1) * 100) / 2);
  });
});

describe('panned', () => {
  it("moves a zoomed picture no further than its zoom's overhang", () => {
    const zoomed = { scale: 2, x: 0, y: 0 };
    expect(panned(zoomed, 30, -20, 400, 300)).toEqual({ scale: 2, x: 30, y: -20 });
    expect(panned(zoomed, 5000, -5000, 400, 300)).toEqual({ scale: 2, x: 200, y: -150 });
    expect(panned({ scale: 1, x: 0, y: 0 }, 80, 80, 400, 300)).toEqual({ scale: 1, x: 0, y: 0 });
  });
});
