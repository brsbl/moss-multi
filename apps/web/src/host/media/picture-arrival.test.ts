// @vitest-environment jsdom
// A picture whose file has not reached the server yet (deviation 51): which answers wait for it, how long by the clock,
// one download once it is there, the shape held until that download loads, asks withdrawn with their picture, and
// shared asks a few at a time, the pictures near the screen first.
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLeaving } from '../leave.ts';
import { ARRIVAL_GAPS, ARRIVAL_MS, CHECKS_AT_ONCE, PictureLoading, arrivalOf, usePictureArrival } from './picture-arrival.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const url = (name: string) => `/api/docs/doc-1/assets/${name}`;

function Picture({ src, selected = false }: { src: string; selected?: boolean }) {
  const [version, setVersion] = useState(0);
  const [missing, setMissing] = useState(false);
  const arrival = usePictureArrival(src, () => setVersion((v) => v + 1), () => setMissing(true));
  const shown = version ? `${src}?v=${version}` : src;
  if (missing) return createElement('p', { 'data-src': src }, 'could not be found');
  if (arrival.waiting) return createElement(PictureLoading, { arrival, src: shown, nodeKey: src, selected, onClick: () => undefined });
  return createElement('img', { src: shown, alt: src, 'data-shown': '', onError: arrival.failed });
}

let root: Root;
let container: HTMLElement;
let fetchMock: ReturnType<typeof vi.fn>;
const render = (...pictures: { src: string; selected?: boolean }[]) =>
  act(() => root.render(createElement('div', null, ...pictures.map((p, i) => createElement(Picture, { key: `${i}`, ...p })))));
const fire = (element: Element | null, type: 'error' | 'load') => act(() => { element!.dispatchEvent(new Event(type)); });
const settle = () => act(async () => { for (let i = 0; i < 5; i += 1) await Promise.resolve(); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const answer = (status: number) => Promise.resolve(new Response(null, { status }));
const shown = () => container.querySelector('img[data-shown]');
const hidden = () => container.querySelector('img[hidden]');
const shape = () => container.querySelector('[data-picture-loading]');
const message = () => container.textContent?.includes('could not be found') ?? false;

beforeEach(() => {
  vi.useFakeTimers();
  // A page that never leaves.
  const stays = { signal: new AbortController().signal, stayed: new Promise<void>(() => undefined) };
  setLeaving(() => stays);
  fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setLeaving(null);
});

describe('arrivalOf', () => {
  it('waits on a 404 or no answer, shows on a file, and gives up on any other answer at once', () => {
    expect(arrivalOf(404)).toBe('not-yet');
    expect(arrivalOf('offline')).toBe('not-yet');
    expect(arrivalOf(200)).toBe('arrived');
    expect(arrivalOf(304)).toBe('arrived');
    expect(arrivalOf(403)).toBe('missing');
    expect(arrivalOf(500)).toBe('missing');
  });

  it('asks after longer gaps, for about two minutes', () => {
    expect(ARRIVAL_GAPS.every((gap, i) => i === 0 || gap >= ARRIVAL_GAPS[i - 1]!)).toBe(true);
    expect(ARRIVAL_MS).toBe(120_000);
  });
});

describe('usePictureArrival', () => {
  it('shows the shape at once and keeps it until the arrived picture has loaded', async () => {
    let arrive: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(answer(404)).mockReturnValueOnce(new Promise<Response>((done) => { arrive = done; }));
    render({ src: url('late.png') });
    fire(shown(), 'error');
    expect(shape(), 'the shape shows on the failure, before any answer').not.toBeNull();
    await settle();
    await advance(ARRIVAL_GAPS[0]!);
    await act(async () => { arrive(new Response(null, { status: 200 })); });
    await settle();
    expect(shape(), 'the shape stays while the picture downloads').not.toBeNull();
    expect(hidden()?.getAttribute('src')).toBe(`${url('late.png')}?v=1`);
    fire(hidden(), 'load');
    expect(shape()).toBeNull();
    expect(shown()?.getAttribute('src')).toBe(`${url('late.png')}?v=1`);
  });

  it('downloads a picture the server holds but that does not load once, then shows the message', async () => {
    fetchMock.mockImplementation(() => answer(200));
    render({ src: url('damaged.png') });
    fire(shown(), 'error');
    await settle();
    fire(hidden(), 'error');
    expect(message()).toBe(true);
    await advance(ARRIVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('withdraws an ask still out when the picture changes, and its late answer changes nothing', async () => {
    let late: (response: Response) => void = () => undefined;
    fetchMock.mockReturnValueOnce(new Promise<Response>((done) => { late = done; }));
    render({ src: url('old.png') });
    fire(shown(), 'error');
    await settle();
    expect(fetchMock, 'the ask is out').toHaveBeenCalledTimes(1);
    render({ src: url('new.png') });
    await act(async () => { late(new Response(null, { status: 404 })); });
    await advance(ARRIVAL_MS);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(shown()?.getAttribute('src')).toBe(url('new.png'));
    expect(message()).toBe(false);
  });

  it('lets a picture asking for a file whose last ask was just withdrawn start its own', async () => {
    fetchMock.mockImplementation((_: string, init: RequestInit) => new Promise((done, fail) => {
      init.signal?.addEventListener('abort', () => fail(new DOMException('withdrawn', 'AbortError')));
      if (fetchMock.mock.calls.length > 1) done(new Response(null, { status: 200 }));
    }));
    render({ src: url('shared.png') }, { src: url('other.png') });
    fire(container.querySelector(`img[src="${url('shared.png')}"]`), 'error');
    await settle();
    render({ src: url('moved.png') }, { src: url('other.png') });
    render({ src: url('moved.png') }, { src: url('shared.png') });
    fire(container.querySelector(`img[src="${url('shared.png')}"]`), 'error');
    await settle();
    expect(fetchMock, 'a fresh ask for the file').toHaveBeenCalledTimes(2);
    expect(hidden()?.getAttribute('src'), 'and its answer arrives').toBe(`${url('shared.png')}?v=1`);
  });

  it('shows the message about two minutes after the failure by the clock, a stalled ask included', async () => {
    fetchMock.mockImplementation((_: string, init: RequestInit) => new Promise((_, fail) => {
      init.signal?.addEventListener('abort', () => fail(new DOMException('stalled', 'AbortError')));
    }));
    render({ src: url('stalled.png') });
    fire(shown(), 'error');
    await advance(ARRIVAL_MS - 1_000);
    expect(message()).toBe(false);
    await advance(2_000);
    expect(message()).toBe(true);
  });

  it('asks once per file, a few at a time, the pictures near the screen first', async () => {
    fetchMock.mockImplementation((asked: string) => asked === url('board-0.png') ? answer(200) : new Promise(() => undefined));
    const names = Array.from({ length: 200 }, (_, i) => url(`board-${i}.png`));
    // The board's first photo twice: one ask serves both.
    render(...names.map((src) => ({ src })), { src: url('board-0.png') });
    const far = { top: 10_000, bottom: 10_300 } as DOMRect;
    const near = { top: 100, bottom: 400 } as DOMRect;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      return this.dataset.blockDecoratorKey === url('board-150.png') ? near : far;
    });
    for (const img of [...container.querySelectorAll('img[data-shown]')]) fire(img, 'error');
    await settle();
    const asked = fetchMock.mock.calls.map(([to]) => to as string);
    expect(asked, 'a few at a time: the answered ask frees one place').toHaveLength(CHECKS_AT_ONCE + 1);
    expect(asked[0], 'the picture on the screen first').toBe(url('board-150.png'));
    expect(asked.filter((to) => to === url('board-0.png')), 'one ask for the photo shown twice').toHaveLength(1);
    expect(container.querySelectorAll('img[hidden]'), 'and both of its places download it').toHaveLength(2);
  });

  it('frames the shape when it is selected, so a key never deletes a picture that looks unselected', () => {
    fetchMock.mockImplementation(() => new Promise(() => undefined));
    render({ src: url('selected.png'), selected: true });
    fire(shown(), 'error');
    expect(container.querySelector('.editor-block-selection-outline')).not.toBeNull();
  });
});
