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
// the keyboard; Android Chrome resizes the layout viewport itself (interactive-widget, VIEWPORT_SCRIPT), so it is 0
// there. Published as --keyboard-inset and data-keyboard-up on the root for styles.css, and to React below.
let keyboardInset = 0;
const insetListeners = new Set<() => void>();

/**
 * What the keyboard covers of the screen's bottom. A pinch zoom also shrinks the visual viewport, without any
 * keyboard, and does not move one: while zoomed the inset stays what it was (`held`).
 */
export function coveredByKeyboard(view: { innerHeight: number; height: number; offsetTop: number; scale: number }, held = 0): number {
  if (Math.abs(view.scale - 1) > 0.01) return held;
  return Math.max(0, Math.round(view.innerHeight - view.height - view.offsetTop));
}

/** Whether the focus is where the on-screen keyboard types: a text field or an editable note. */
const typing = (): boolean => {
  const active = document.activeElement as HTMLElement | null;
  return !!active && (active.isContentEditable || active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && !/^(button|checkbox|radio|submit|reset|file|image|range|color)$/.test((active as HTMLInputElement).type)));
};

/**
 * The viewport tag's phone settings, set in the document's head before the first paint so every page has them, the
 * sign-in card's fields too (root route). iOS Safari zooms the page in when a field with text under 16 px takes
 * focus (a comment's reply box, the sign-in fields), which cut the note's left edge off; maximum-scale=1 stops that
 * and iOS still lets a person pinch to zoom. On Android the keyboard resizes the page instead of covering its bottom
 * (interactive-widget, which WebKit does not know and logs as an error, so only there).
 */
export const VIEWPORT_SCRIPT =
  "!function(){var m=document.querySelector('meta[name=viewport]');if(!m)return;var u=navigator.userAgent;" +
  "if((/iPhone|iPad|iPod/.test(u)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1))&&!/maximum-scale/.test(m.content))m.content+=', maximum-scale=1';" +
  "if(/Android/.test(u)&&!/interactive-widget/.test(m.content))m.content+=', interactive-widget=resizes-content'}()";

/** Tracks the keyboard on a touch phone through the visual viewport. Returns the uninstall. */
export function installPhoneViewport(): () => void {
  if (typeof window === 'undefined' || !window.matchMedia(TOUCH_QUERY).matches) return () => {};
  const view = window.visualViewport;
  const root = document.documentElement;
  const publish = (next: number) => {
    if (next === keyboardInset) return;
    keyboardInset = next;
    if (next > 0) {
      root.style.setProperty('--keyboard-inset', next + 'px');
      root.setAttribute(KEYBOARD_UP_ATTR, '');
    } else {
      root.style.removeProperty('--keyboard-inset');
      root.removeAttribute(KEYBOARD_UP_ATTR);
    }
    for (const listener of insetListeners) listener();
  };
  const update = () => {
    if (!view) return;
    // A keyboard dismissed while zoomed in leaves no field focused: nothing is held then.
    publish(coveredByKeyboard({ innerHeight: window.innerHeight, height: view.height, offsetTop: view.offsetTop, scale: view.scale }, typing() ? keyboardInset : 0));
  };
  view?.addEventListener('resize', update);
  view?.addEventListener('scroll', update);
  document.addEventListener('focusout', update);
  update();
  return () => {
    view?.removeEventListener('resize', update);
    view?.removeEventListener('scroll', update);
    document.removeEventListener('focusout', update);
    publish(0);
  };
}

/** Set on the root while the keyboard covers part of the screen (styles.css). */
export const KEYBOARD_UP_ATTR = 'data-keyboard-up';

/** Moss's rows that scroll sideways when they are wider than the screen or panel (styles.css). */
export const SIDEWAYS_ROWS = '[data-floating-selection-toolbar], [data-top-bar] > div';

/**
 * A wheel turned over a row that scrolls only sideways scrolls it, as a trackpad's sideways swipe does: a mouse's
 * wheel reaches every control of a toolbar wider than a narrow panel. Rows that fit are left alone. Returns the
 * uninstall.
 */
export function installSidewaysRows(): () => void {
  if (typeof window === 'undefined') return () => {};
  const onWheel = (event: WheelEvent) => {
    if (event.ctrlKey || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
    const row = (event.target as Element | null)?.closest?.<HTMLElement>(SIDEWAYS_ROWS);
    if (!row || row.scrollWidth <= row.clientWidth || !/auto|scroll/.test(getComputedStyle(row).overflowX)) return;
    const next = Math.min(row.scrollWidth - row.clientWidth, Math.max(0, row.scrollLeft + event.deltaY));
    if (next === row.scrollLeft) return;
    row.scrollLeft = next;
    event.preventDefault();
  };
  window.addEventListener('wheel', onWheel, { passive: false });
  return () => window.removeEventListener('wheel', onWheel);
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

