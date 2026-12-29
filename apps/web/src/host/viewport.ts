// The phone shell (T2.7, deviation 11): below 640 px, Tailwind's `sm` breakpoint, the notes panel overlays the
// canvas instead of sharing the row with it. CSS-only yields use `sm:` classes; this is the same line for code.
import { useSyncExternalStore } from 'react';

export const NARROW_QUERY = '(max-width: 639.98px)';
/** Below Tailwind's `md`, where moss's actions panel has no room in the row (ActionsPanelWrapper). */
export const BELOW_MD_QUERY = '(max-width: 767.98px)';

/**
 * The actions panel below `md` (T9.30): it overlays the note from the right edge, as the notes panel does from the
 * left below 640 px, so its top-bar toggle stays at every width.
 */
export const COMPACT_ACTIONS_PANEL_CLASS =
  'max-md:fixed max-md:inset-y-0 max-md:right-0 max-md:z-40 max-md:flex max-md:max-w-[calc(100vw-2rem)] max-md:border-l max-md:border-border-subtle/50 max-md:shadow-[0_8px_24px_var(--ink-shadow-soft)]';

const query = (media: string): MediaQueryList | null => (typeof window === 'undefined' || !window.matchMedia ? null : window.matchMedia(media));

function useMedia(media: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const list = query(media);
      list?.addEventListener('change', onChange);
      return () => list?.removeEventListener('change', onChange);
    },
    () => query(media)?.matches ?? false,
    () => false,
  );
}

/** True while the viewport is narrower than 640 px. */
export function useNarrow(): boolean {
  return useMedia(NARROW_QUERY);
}

/** True while the viewport is narrower than 768 px. */
export function useBelowMd(): boolean {
  return useMedia(BELOW_MD_QUERY);
}

/** True while the device's main pointer is a finger: no hover, coarse aim. */
export const TOUCH_QUERY = '(hover: none) and (pointer: coarse)';

// The on-screen keyboard (phone shell): what of the layout viewport's bottom the keyboard covers, in CSS px. iOS
// Safari keeps the layout viewport and only shrinks the visual one, so a control fixed to the bottom would sit under
// the keyboard; Android Chrome resizes the layout viewport itself (interactive-widget, set below), so it is 0
// there. Published as --keyboard-inset on the root for the phone rules in styles.css, and to React below.
let keyboardInset = 0;
const insetListeners = new Set<() => void>();

/** What the keyboard covers of the screen's bottom, ignoring a pinch zoom (which also shrinks the visual viewport). */
export function coveredByKeyboard(view: { innerHeight: number; height: number; offsetTop: number; scale: number }): number {
  if (Math.abs(view.scale - 1) > 0.01) return 0;
  return Math.max(0, Math.round(view.innerHeight - view.height - view.offsetTop));
}

/**
 * Tracks the keyboard on a touch phone, and keeps iOS Safari from zooming the page in when a field with text under
 * 16 px takes focus (a comment's reply box), which cut the note's left edge off and pushed the box off screen. iOS
 * still lets a person pinch to zoom with maximum-scale set. On Android the keyboard resizes the page instead of
 * covering its bottom (interactive-widget, which WebKit does not know and logs as an error, so only there). Returns
 * the uninstall.
 */
export function installPhoneViewport(): () => void {
  if (typeof window === 'undefined' || !window.matchMedia(TOUCH_QUERY).matches) return () => {};
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const content = meta?.content ?? null;
  if (meta && ios && !/maximum-scale/.test(meta.content)) meta.content = `${meta.content}, maximum-scale=1`;
  if (meta && /Android/.test(navigator.userAgent) && !/interactive-widget/.test(meta.content)) meta.content = `${meta.content}, interactive-widget=resizes-content`;
  const view = window.visualViewport;
  const root = document.documentElement;
  const update = () => {
    const next = view ? coveredByKeyboard({ innerHeight: window.innerHeight, height: view.height, offsetTop: view.offsetTop, scale: view.scale }) : 0;
    if (next === keyboardInset) return;
    keyboardInset = next;
    if (next > 0) root.style.setProperty('--keyboard-inset', `${next}px`);
    else root.style.removeProperty('--keyboard-inset');
    for (const listener of insetListeners) listener();
  };
  view?.addEventListener('resize', update);
  view?.addEventListener('scroll', update);
  update();
  return () => {
    view?.removeEventListener('resize', update);
    view?.removeEventListener('scroll', update);
    if (meta && content !== null) meta.content = content;
    keyboardInset = 0;
    root.style.removeProperty('--keyboard-inset');
  };
}

/** What the on-screen keyboard covers of the screen's bottom right now, in CSS px; 0 with no keyboard up. */
export function useKeyboardInset(): number {
  return useSyncExternalStore(
    (onChange) => {
      insetListeners.add(onChange);
      return () => { insetListeners.delete(onChange); };
    },
    () => keyboardInset,
    () => 0,
  );
}

