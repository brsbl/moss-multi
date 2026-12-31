// A picture under a finger (pointer type touch). A tap opens moss's full view (ImageLightbox) on the note's pictures,
// at the one tapped, where a swipe or the arrows go between them and a pinch zooms (useLightboxGestures). A long press
// shows the picture's bar (Add comment, Fullscreen, Delete) whole on the screen, below the picture or above it when
// there is no room, never over it, until a press elsewhere, a scroll or one of its buttons. A mouse or a
// pen keeps moss's own click. An editor with no canvas lightbox (the embedded editor and viewer) keeps moss's own
// full view of the one picture.
import { getDefaultStore, useSetAtom } from 'jotai';
import type { LexicalEditor } from 'lexical';
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { swallowNextClick } from '@moss-multi/host/media/release-click';
import { CANVAS_LIGHTBOX_SCOPE_ATTR, lightboxSrcAtom, type LightboxScope, type LightboxState } from '@moss-desktop/renderer/editor/components/ImageLightbox';

/** The room between the picture and its bar, and between the bar and the screen's edges. */
const BAR_GAP = 8;

/** How long a press must hold still to be a long press, and how far it may move. */
const LONG_PRESS_MS = 500;
const TOUCH_SLOP = 10;

/**
 * The note's pictures, as shown, in reading order, and where `image` stands among them: the picture blocks' own
 * pictures (ImageNode.view's `data-note-picture`), not a video's thumbnail or a link's icon.
 */
export function notePictures(image: HTMLImageElement): { sources: string[]; index: number } {
  const root = image.closest('[data-lexical-editor]') ?? image.ownerDocument;
  const images = [...root.querySelectorAll<HTMLImageElement>('img[data-note-picture]')];
  const index = Math.max(0, images.indexOf(image));
  return { sources: slidesFrom(images), index };
}

/** A slide of the full view: the picture block it was opened on (its editor and node key), and the picture it showed. */
export interface Slide { editor: LexicalEditor; nodeKey: string; src: string }
/** Each list of sources the full view goes between, with the block each one came from: a swipe keeps the list. */
const slides = new WeakMap<readonly string[], (Slide | null)[]>();

function slideOf(img: HTMLImageElement): Slide | null {
  const block = img.closest('[data-block-decorator-key]');
  const root = block?.closest('[data-lexical-editor]') as (Element & { __lexicalEditor?: LexicalEditor }) | null | undefined;
  const nodeKey = block?.getAttribute('data-block-decorator-key');
  return root?.__lexicalEditor && nodeKey ? { editor: root.__lexicalEditor, nodeKey, src: img.currentSrc || img.src } : null;
}

/** `images`' sources, kept with the block each came from. */
function slidesFrom(images: HTMLImageElement[]): string[] {
  const sources = images.map((img) => img.currentSrc || img.src);
  slides.set(sources, images.map(slideOf));
  return sources;
}

/** The block the full view's picture came from, as it was when the view opened or took in an arrival; never a guess. */
export function shownSlide(state: LightboxState): Slide | null {
  return state?.kind === 'carousel' ? slides.get(state.sources)?.[state.index] ?? null : null;
}

/**
 * Whether a finger made the page's last press: every picture's bar then shows only on a long press (pictures.css reads
 * the root's attribute). One set of listeners for the page: a mouse moving or a key brings hover back, and a finger's
 * long press on a picture opens neither the phone's own menu nor the image menu a right-click opens (ImageContextMenu
 * listens on the document; this listens on the window, before it).
 */
export const FINGER_ATTR = 'data-picture-finger';
let finger = false;
let listening = false;

function setFinger(next: boolean): void {
  if (next === finger) return;
  finger = next;
  document.documentElement.toggleAttribute(FINGER_ATTR, next);
}

function listen(): void {
  if (listening || typeof window === 'undefined') return;
  listening = true;
  document.addEventListener('pointerdown', (event) => setFinger(event.pointerType === 'touch'), true);
  document.addEventListener('pointermove', (event) => { if (event.pointerType !== 'touch') setFinger(false); }, true);
  document.addEventListener('keydown', () => setFinger(false), true);
  window.addEventListener('contextmenu', (event) => {
    if (!finger || !(event.target instanceof Element) || !event.target.closest('img[data-note-picture]')) return;
    event.preventDefault();
    event.stopPropagation();
  }, true);
}

/** The full view open on a note's pictures takes in one that arrived since, staying on the picture it shows. */
export function refreshCarousel(): void {
  const store = getDefaultStore();
  const open = store.get(lightboxSrcAtom);
  if (open?.kind !== 'carousel') return;
  const scope = [...document.querySelectorAll(`[${CANVAS_LIGHTBOX_SCOPE_ATTR}]`)].find((element) => element.getAttribute(CANVAS_LIGHTBOX_SCOPE_ATTR) === open.scope);
  if (!scope) return;
  const images = [...scope.querySelectorAll<HTMLImageElement>('img[data-note-picture]')];
  if (images.map((img) => img.currentSrc || img.src).join('\n') === open.sources.join('\n')) return;
  // The picture shown is found by its block, so a copy of it elsewhere in the note never takes its place.
  const was = shownSlide(open);
  const sources = slidesFrom(images);
  const index = was ? slides.get(sources)!.findIndex((slide) => slide?.editor === was.editor && slide.nodeKey === was.nodeKey) : sources.indexOf(open.sources[open.index] ?? '');
  if (index < 0) return;
  store.set(lightboxSrcAtom, { ...open, sources, index });
}

export interface PictureTouch {
  /**
   * Where the picture's bar renders: in place, or after a long press in a layer on the page's body beside the picture
   * (a table's sideways scroller clips what is inside it), until a press elsewhere, a scroll or one of its buttons.
   */
  barHost: (bar: ReactNode) => ReactNode;
  /** The picture's click: true when it came from a finger and was handled here (a tap's full view, a long press's end). */
  tapped: (event: ReactMouseEvent) => boolean;
  /** For the picture's block. */
  handlers: {
    onPointerDown: (event: ReactPointerEvent) => void;
    onPointerMove: (event: ReactPointerEvent) => void;
    onPointerUp: () => void;
    onPointerCancel: () => void;
    onClickCapture: (event: ReactMouseEvent) => void;
  };
}

export function usePictureTouch(image: RefObject<HTMLImageElement | null>, block: RefObject<HTMLElement | null>): PictureTouch {
  const setLightbox = useSetAtom(lightboxSrcAtom);
  const [bar, setBar] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const layer = useRef<HTMLDivElement | null>(null);
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> | null; long: boolean } | null>(null);

  const clearTimer = () => {
    if (press.current?.timer) clearTimeout(press.current.timer);
    if (press.current) press.current.timer = null;
  };

  useEffect(() => {
    listen();
    return clearTimer;
  }, []);

  // A press anywhere outside the block, a scroll, or the screen turning or resizing puts the bar away.
  useEffect(() => {
    if (!bar) return;
    const away = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || (!block.current?.contains(target) && !layer.current?.contains(target))) setBar(false);
    };
    const moved = () => setBar(false);
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('scroll', moved, true);
    window.addEventListener('resize', moved);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('scroll', moved, true);
      window.removeEventListener('resize', moved);
    };
  }, [bar, block]);

  // The page moving under the bar (a picture above it arriving, a row growing) puts it away, so Delete never stands
  // beside another picture.
  useEffect(() => {
    const img = image.current;
    if (!bar || !img) return;
    const at = img.getBoundingClientRect();
    let frame = requestAnimationFrame(function watch() {
      const now = img.getBoundingClientRect();
      if (Math.abs(now.top - at.top) > 1 || Math.abs(now.left - at.left) > 1) setBar(false);
      else frame = requestAnimationFrame(watch);
    });
    return () => cancelAnimationFrame(frame);
  }, [bar, image]);

  // The bar stands clear of the picture, whole on the screen: below the picture, or above it when the screen has no
  // room below, from the picture's left edge.
  useLayoutEffect(() => {
    const img = image.current;
    const shown = layer.current;
    if (!bar || !img || !shown) {
      setPlace(null);
      return;
    }
    const picture = img.getBoundingClientRect();
    const { offsetWidth: width, offsetHeight: height } = shown;
    const below = picture.bottom + BAR_GAP + height + BAR_GAP <= window.innerHeight;
    const top = below ? picture.bottom + BAR_GAP : Math.max(BAR_GAP, picture.top - BAR_GAP - height);
    const left = Math.max(BAR_GAP, Math.min(picture.left, window.innerWidth - width - BAR_GAP));
    setPlace({ top: Math.round(top), left: Math.round(left) });
  }, [bar, image]);

  const barHost = useCallback((node: ReactNode): ReactNode => {
    if (!bar || typeof document === 'undefined') return node;
    return createPortal(
      <div
        ref={layer}
        data-picture-bar-layer=""
        className="fixed z-tooltip"
        style={place ? { top: place.top, left: place.left } : { top: 0, left: 0, visibility: 'hidden' }}
      >
        {node}
      </div>,
      document.body,
    );
  }, [bar, place]);

  const onPointerDown = useCallback((event: ReactPointerEvent) => {
    clearTimer();
    press.current = null;
    if (event.pointerType !== 'touch' || !event.isPrimary || !image.current?.contains(event.target as Node)) return;
    const state = { x: event.clientX, y: event.clientY, timer: null as ReturnType<typeof setTimeout> | null, long: false };
    state.timer = setTimeout(() => {
      state.timer = null;
      state.long = true;
      setBar(true);
    }, LONG_PRESS_MS);
    press.current = state;
  }, [image]);

  const onPointerUp = useCallback(() => {
    clearTimer();
    if (press.current?.long) {
      press.current = null;
      swallowNextClick();
    }
  }, []);

  const onPointerMove = useCallback((event: ReactPointerEvent) => {
    const state = press.current;
    if (state?.timer && Math.hypot(event.clientX - state.x, event.clientY - state.y) > TOUCH_SLOP) clearTimer();
  }, []);

  const tapped = useCallback((event: ReactMouseEvent) => {
    if (!finger) return false;
    clearTimer();
    press.current = null;
    event.preventDefault();
    const img = image.current;
    const scope = img?.closest(`[${CANVAS_LIGHTBOX_SCOPE_ATTR}]`)?.getAttribute(CANVAS_LIGHTBOX_SCOPE_ATTR);
    if (!img || !scope) return false;
    setBar(false);
    setLightbox({ kind: 'carousel', ...notePictures(img), scope: scope as LightboxScope });
    return true;
  }, [image, setLightbox]);

  // One of the bar's buttons was pressed: it does its work and the bar goes, after the click. Put away in this capture
  // phase, the bar would leave with the button before the click reached it.
  const onClickCapture = useCallback((event: ReactMouseEvent) => {
    if (bar && (event.target as Element).closest?.('[data-media-node-header] button')) setTimeout(() => setBar(false));
  }, [bar]);

  return {
    barHost,
    tapped,
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: clearTimer, onClickCapture },
  };
}

/** The table rows whose pictures wait for them to near the screen, and the one observer that watches them all. */
const rowWatchers = new Map<Element, Set<() => void>>();
let rowObserver: IntersectionObserver | null = null;

/** Calls `near` once `row` nears the screen; the returned function stops waiting. */
export function watchRow(row: Element, near: () => void): () => void {
  rowObserver ??= new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const watchers = rowWatchers.get(entry.target);
      rowWatchers.delete(entry.target);
      rowObserver?.unobserve(entry.target);
      watchers?.forEach((watcher) => watcher());
    }
  }, { rootMargin: '600px 0px' });
  let watchers = rowWatchers.get(row);
  if (!watchers) {
    watchers = new Set();
    rowWatchers.set(row, watchers);
    rowObserver.observe(row);
  }
  watchers.add(near);
  return () => {
    const left = rowWatchers.get(row);
    if (!left?.delete(near) || left.size > 0) return;
    rowWatchers.delete(row);
    rowObserver?.unobserve(row);
  };
}

/**
 * The picture's `loading`: lazy, until its table row nears the screen. A picture past a table's right edge is clipped
 * by the table's sideways scroller, so the browser's lazy loading never sees it near the screen and never requests
 * it; its row does come near. A picture outside a table stays lazy.
 */
export function usePictureLoading(image: RefObject<HTMLImageElement | null>): 'lazy' | 'eager' {
  const [eager, setEager] = useState(false);
  useEffect(() => {
    const row = image.current?.closest('tr');
    if (eager || !row || typeof IntersectionObserver === 'undefined') return;
    return watchRow(row, () => setEager(true));
  }, [image, eager]);
  return eager ? 'eager' : 'lazy';
}
