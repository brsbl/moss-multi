// Fingers on moss's full view (ImageLightbox): a sideways swipe goes to the next or previous picture, two fingers pinch
// to zoom (up to 5 times), and one finger moves a zoomed picture. A mouse or a pen keeps moss's own buttons and keys.
// The picture's shape, once it loads, is its --picture-ratio: under a finger pictures.css sizes it to the screen. The
// shape is the file's: another slide showing the same file (a copy, or the same picture after one arrived before it)
// keeps it, as the browser loads nothing new for it.
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type SyntheticEvent } from 'react';

const SWIPE = 50;
const MAX_SCALE = 5;

export interface View { scale: number; x: number; y: number }
const AT_REST: View = { scale: 1, x: 0, y: 0 };

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high);

/**
 * `view` moved by (dx, dy), no further than its zoom lets the picture still cover its own place: a zoomed picture can't
 * be dragged off the screen. `width` and `height` are the picture's size unzoomed.
 */
export function panned(view: View, dx: number, dy: number, width: number, height: number): View {
  const across = ((view.scale - 1) * width) / 2;
  const down = ((view.scale - 1) * height) / 2;
  return { ...view, x: clamp(view.x + dx, -across, across), y: clamp(view.y + dy, -down, down) };
}

/** The picture's shape as `src` loads, for pictures.css; another `src` starts unknown until it loads. */
export function usePictureShape(src: string): { style: CSSProperties; onLoad: (event: SyntheticEvent<HTMLElement>) => void } {
  const [shape, setShape] = useState<{ src: string; ratio: number } | null>(null);
  return {
    style: (shape?.src === src ? { '--picture-ratio': String(shape.ratio) } : {}) as CSSProperties,
    onLoad: (event) => {
      const picture = event.currentTarget as HTMLImageElement;
      if (picture.naturalWidth > 0 && picture.naturalHeight > 0) setShape({ src: picture.getAttribute('src') ?? '', ratio: picture.naturalWidth / picture.naturalHeight });
    },
  };
}

export interface LightboxGestures {
  style: CSSProperties;
  onPointerDown: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerMove: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerUp: (event: ReactPointerEvent<HTMLElement>) => void;
  onPointerCancel: (event: ReactPointerEvent<HTMLElement>) => void;
  onLoad: (event: SyntheticEvent<HTMLElement>) => void;
}

/**
 * `step(-1)` and `step(1)` go to the previous and next picture; omitted, a swipe does nothing. `key` names the slide
 * shown, `src` its file.
 */
export function useLightboxGestures(key: string, src: string, step?: (by: -1 | 1) => void): LightboxGestures {
  const [view, setView] = useState<View>(AT_REST);
  const shape = usePictureShape(src);
  const fingers = useRef(new Map<number, { x: number; y: number }>());
  const start = useRef<{ view: View; distance: number; x: number; y: number; pinched: boolean } | null>(null);
  const latest = useRef(view);
  latest.current = view;
  /** The picture under the fingers, for its size when the screen turns. */
  const target = useRef<HTMLElement | null>(null);

  // The screen turning or resizing keeps a zoomed picture within its new bounds.
  useEffect(() => {
    const refit = () => {
      const picture = target.current;
      if (!picture || latest.current.scale <= 1) return;
      setView(panned(latest.current, 0, 0, picture.offsetWidth, picture.offsetHeight));
    };
    window.addEventListener('resize', refit);
    return () => window.removeEventListener('resize', refit);
  }, []);

  // Another slide starts whole.
  useEffect(() => {
    setView(AT_REST);
    fingers.current.clear();
    start.current = null;
  }, [key]);

  const begin = () => {
    const points = [...fingers.current.values()];
    const [a, b] = points;
    start.current = {
      view: latest.current,
      distance: a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0,
      x: a?.x ?? 0,
      y: a?.y ?? 0,
      pinched: (start.current?.pinched ?? false) || points.length > 1,
    };
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType !== 'touch') return;
    target.current = event.currentTarget;
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // A pointer the browser no longer holds: its moves still reach the picture under it.
    }
    if (fingers.current.size === 0) start.current = null;
    fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    begin();
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    if (!fingers.current.has(event.pointerId) || !start.current) return;
    fingers.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    const points = [...fingers.current.values()];
    const from = start.current;
    // The picture's size is read only to zoom or move it: a swipe on a whole picture reads no layout.
    const picture = event.currentTarget;
    if (points.length >= 2 && from.distance > 0) {
      const [a, b] = points as [{ x: number; y: number }, { x: number; y: number }];
      const scale = clamp(from.view.scale * (Math.hypot(a.x - b.x, a.y - b.y) / from.distance), 1, MAX_SCALE);
      setView(panned({ ...from.view, scale }, 0, 0, picture.offsetWidth, picture.offsetHeight));
    } else if (points.length === 1 && from.view.scale > 1) {
      const [a] = points as [{ x: number; y: number }];
      setView(panned(from.view, a.x - from.x, a.y - from.y, picture.offsetWidth, picture.offsetHeight));
    }
  };

  const end = (event: ReactPointerEvent<HTMLElement>, cancelled: boolean) => {
    const last = fingers.current.get(event.pointerId);
    if (!last) return;
    fingers.current.delete(event.pointerId);
    const from = start.current;
    if (fingers.current.size > 0) {
      begin();
      return;
    }
    start.current = null;
    if (latest.current.scale <= 1.05) setView(AT_REST);
    // A one-finger sideways swipe on a whole picture.
    if (cancelled || !from || from.pinched || from.view.scale > 1 || !step) return;
    const dx = last.x - from.x;
    const dy = last.y - from.y;
    if (Math.abs(dx) > SWIPE && Math.abs(dx) > Math.abs(dy)) step(dx < 0 ? 1 : -1);
  };

  return {
    style: {
      touchAction: 'none',
      transform: view === AT_REST ? undefined : `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
      ...shape.style,
    } as CSSProperties,
    onLoad: shape.onLoad,
    onPointerDown,
    onPointerMove,
    onPointerUp: (event) => end(event, false),
    onPointerCancel: (event) => end(event, true),
  };
}
