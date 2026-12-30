// A picture under a finger (pointer type touch). A tap opens moss's full view (ImageLightbox) on the note's pictures,
// at the one tapped, where a swipe or the arrows go between them and a pinch zooms (useLightboxGestures). A long press
// shows the picture's bar (Add comment, Fullscreen, Delete) whole on the screen, below the picture or above it when
// there is no room, never over it, until a press elsewhere, a scroll or one of its buttons. A mouse or a
// pen keeps moss's own click. An editor with no canvas lightbox (the embedded editor and viewer) keeps moss's own
// full view of the one picture.
import { useSetAtom } from 'jotai';
import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode, type RefObject,
} from 'react';
import { createPortal } from 'react-dom';
import { CANVAS_LIGHTBOX_SCOPE_ATTR, lightboxSrcAtom, type LightboxScope } from '@moss-desktop/renderer/editor/components/ImageLightbox';

/** The room between the picture and its bar, and between the bar and the screen's edges. */
const BAR_GAP = 8;

/** How long a press must hold still to be a long press, and how far it may move. */
const LONG_PRESS_MS = 500;
const TOUCH_SLOP = 10;

/** How soon after a long press's release its click comes, at most. */
const CLICK_AFTER_UP = 400;

/**
 * Stops the click a long press's release sends, before any listener of the page sees it: it would open the full view
 * over the bar the press just showed.
 */
function swallowNextClick(): void {
  const at = performance.now();
  const stop = (event: MouseEvent) => {
    done();
    if (event.timeStamp - at > CLICK_AFTER_UP) return;
    event.stopPropagation();
    event.preventDefault();
  };
  const done = () => {
    window.removeEventListener('click', stop, true);
    clearTimeout(timer);
  };
  window.addEventListener('click', stop, true);
  const timer = setTimeout(done, CLICK_AFTER_UP);
}

/** The note's pictures, as shown, in reading order, and where `image` stands among them. */
function notePictures(image: HTMLImageElement): { sources: string[]; index: number } {
  const root = image.closest('[data-lexical-editor]') ?? image.ownerDocument;
  const images = [...root.querySelectorAll<HTMLImageElement>('[data-block-decorator-key] img')].filter((img) => img.closest('[data-media-node-header]') === null);
  const index = Math.max(0, images.indexOf(image));
  return { sources: images.map((img) => img.currentSrc || img.src), index };
}

export interface PictureTouch {
  /** Whether a finger last pressed the picture: the bar then shows only on a long press (styles.css). */
  touch: boolean;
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
  const [touch, setTouch] = useState(false);
  const [place, setPlace] = useState<{ top: number; left: number } | null>(null);
  const layer = useRef<HTMLDivElement | null>(null);
  const press = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> | null; long: boolean } | null>(null);
  const touched = useRef(false);

  const clearTimer = () => {
    if (press.current?.timer) clearTimeout(press.current.timer);
    if (press.current) press.current.timer = null;
  };

  useEffect(() => () => clearTimer(), []);

  // A press anywhere outside the block, or a scroll, puts the bar away.
  useEffect(() => {
    if (!bar) return;
    const away = (event: PointerEvent) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target || (!block.current?.contains(target) && !layer.current?.contains(target))) setBar(false);
    };
    const scrolled = () => setBar(false);
    document.addEventListener('pointerdown', away, true);
    window.addEventListener('scroll', scrolled, true);
    return () => {
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('scroll', scrolled, true);
    };
  }, [bar, block]);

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
    touched.current = event.pointerType === 'touch';
    setTouch(touched.current);
    clearTimer();
    press.current = null;
    if (!touched.current || !event.isPrimary || !image.current?.contains(event.target as Node)) return;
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
    if (!touched.current) return false;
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

  // One of the bar's buttons was pressed: it does its work and the bar goes.
  const onClickCapture = useCallback((event: ReactMouseEvent) => {
    if (bar && (event.target as Element).closest?.('[data-media-node-header] button')) setBar(false);
  }, [bar]);

  return {
    touch,
    barHost,
    tapped,
    handlers: { onPointerDown, onPointerMove, onPointerUp, onPointerCancel: clearTimer, onClickCapture },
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
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        setEager(true);
        observer.disconnect();
      }
    }, { rootMargin: '600px 0px' });
    observer.observe(row);
    return () => observer.disconnect();
  }, [image, eager]);
  return eager ? 'eager' : 'lazy';
}
