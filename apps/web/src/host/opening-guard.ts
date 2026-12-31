// The "+ Note" opening guard (A§9, R2). Moss awaits the create round trip with focus still on its trigger, then
// focuses the body once it binds, so keys typed in between went to the button (Space or Enter made another note) or
// nowhere. The App seam arms this as "+ Note" runs: the trigger is blurred, and until a live field takes focus every
// printable key, Space, Enter and Backspace aimed at no editable is consumed and announced as "Opening note…".

import { BODY_BINDING_ATTR, EDITOR_PANE_ATTR, HISTORY_VIEW_ATTR, OVERLAY_SURFACE_ATTR, TITLE_BINDING_ATTR } from '@moss-multi/protocol/dom-contract';
import { refuseInput, settleRefusal } from './refusal.ts';

export const OPENING_NOTE = 'Opening note…';
/** After the create, a bind that never comes leaves typing to the page again; the doc state says why (T1.3). */
const MAX_UNBOUND_MS = 30_000;
const LIVE_FIELD = `[${BODY_BINDING_ATTR}="live"], [${TITLE_BINDING_ATTR}="live"]`;

let current: (() => void) | null = null;

const isLiveField = (target: EventTarget | null): boolean => target instanceof Element && target.closest(LIVE_FIELD) !== null;

/** An input, textarea or editable root still takes its own keys (the notes search, a live field). */
const isEditable = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

const isTyping = (event: KeyboardEvent): boolean =>
  !event.metaKey && !event.ctrlKey && !event.altKey && (event.key.length === 1 || event.key === 'Enter' || event.key === 'Backspace');

export interface OpeningGuard {
  /** The create failed or was abandoned: keys go back to the page now. */
  disarm(): void;
  /** The note exists and is opening: the guard holds until a live field takes focus, or MAX_UNBOUND_MS. */
  created(): void;
}

/** Arms the guard (replacing an earlier one); it holds for as long as the create is pending. Navigation (A§9) arms
 * it too, while a notice opens a note or the page leaves for a folder, announcing `message`. */
export function armOpeningGuard(message = OPENING_NOTE): OpeningGuard {
  current?.();
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) active.blur();

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.isComposing || !isTyping(event) || isEditable(event.target)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    refuseInput(message);
  };
  const onFocusIn = (event: FocusEvent): void => {
    if (isLiveField(event.target)) disarm();
  };
  let timer: ReturnType<typeof setTimeout> | null = null;
  function disarm(): void {
    if (current !== disarm) return;
    current = null;
    if (timer) clearTimeout(timer);
    window.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('focusin', onFocusIn, true);
    settleRefusal(message);
  }

  window.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('focusin', onFocusIn, true);
  current = disarm;
  return {
    disarm,
    created() {
      if (current === disarm && !timer) timer = setTimeout(disarm, MAX_UNBOUND_MS);
    },
  };
}

/** Lets go of an armed guard whose create can no longer finish (the session ended under it, T9.17). */
export function disarmOpeningGuard(): void {
  current?.();
}

/** Browsers must never interpret Backspace outside an editable as history navigation. */
export function installBackspaceGuard(): () => void {
  const guard = (event: KeyboardEvent) => {
    if (event.key === 'Backspace' && !event.metaKey && !event.ctrlKey && !event.altKey && !isEditable(event.target)) event.preventDefault();
  };
  window.addEventListener('keydown', guard, true);
  return () => window.removeEventListener('keydown', guard, true);
}

/** Moss marks every blocking dialog with this, and reads it the same way to take its web surfaces out from under one,
 * skipping one that is aria-hidden (RemoteWebSurface). */
const BLOCKING_DIALOG = '[data-remote-web-surface-blocking-dialog="true"]';
/** An open menu of Moss's menu primitives (More actions, a row's menu): its portal carries the overlay seam. */
const OPEN_MENU = `[${OVERLAY_SURFACE_ATTR}] [role="menu"][data-state="open"]`;

/** Moss's picture full view, a blocking dialog whose own handler on the document goes between pictures on these keys. */
const MEDIA_LIGHTBOX = '[data-moss-media-lightbox]';
const LIGHTBOX_KEYS = new Set(['ArrowLeft', 'ArrowRight']);

/** The keys that move the caret; with Shift they widen the selection. */
const CARET_KEYS = new Set(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

const isSelectAll = (event: KeyboardEvent): boolean =>
  (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a';

/** Whether a dialog or a menu is open over `field` without holding it, or History stands in its pane in its place. */
function isCovered(field: Element): boolean {
  for (const dialog of document.querySelectorAll<HTMLElement>(BLOCKING_DIALOG)) {
    if (dialog.dataset.state !== 'closed' && dialog.getAttribute('aria-hidden') !== 'true' && !dialog.contains(field)) return true;
  }
  for (const menu of document.querySelectorAll(OPEN_MENU)) {
    if (!menu.contains(field)) return true;
  }
  // The History view takes the pane and the note stays mounted under it, hidden (HistoryView).
  return field.closest(`[${EDITOR_PANE_ATTR}]`)?.querySelector(`[${HISTORY_VIEW_ATTR}]`) != null;
}

/** The live note field `node` is in, when a dialog or a menu is open over it (the covered-note guard's own test). */
export function coveredField(node: EventTarget | Node | null): Element | null {
  const element = node instanceof Element ? node : node instanceof Node ? node.parentElement : null;
  const field = element?.closest(LIVE_FIELD) ?? null;
  return field && isCovered(field) ? field : null;
}

/**
 * While a dialog, a menu or History is open over a note, no key changes the note behind it (T9.58e; DEVIATIONS 43).
 * The surface takes the focus and the note keeps its caret. WebKit goes on editing where the caret is, and a caret key
 * there puts the focus in the note under the surface. A cut is aimed at the caret and an undo at the page's last undo entry, in
 * every engine; both arrive at the note and are caught by their target. So, for a live field that is covered and only
 * then:
 *  - an edit aimed at it, by its target or (from a control that is no text field) by the caret, is dropped;
 *  - a key aimed at it is kept from the editor, which edits on keydown. Its browser action is left alone (an edit
 *    follows as a beforeinput and is dropped), except a caret key and select-all, which are cancelled. Escape is the
 *    surface's;
 *  - select-all, and Shift with a caret key, aimed at it by the caret from a control that is no text field, are
 *    cancelled, so nothing in the note is selected unseen;
 *  - over the picture full view, ArrowLeft and ArrowRight still reach it on the document, aimed there, not at the note.
 * Nothing is said, and with nothing open nothing is touched: a key after the surface has closed does what it did.
 */
export function installCoveredNoteGuard(): () => void {
  const byCaret = (event: Event): Element | null =>
    isEditable(event.target) ? null : coveredField(document.getSelection()?.anchorNode ?? null);
  const onEdit = (event: Event): void => {
    if (!coveredField(event.target) && !byCaret(event)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const onKeyDown = (event: KeyboardEvent): void => {
    if (coveredField(event.target)) {
      if (event.key === 'Escape') return;
      event.stopImmediatePropagation();
      if (CARET_KEYS.has(event.key) || isSelectAll(event)) event.preventDefault();
      // The full view still goes between its pictures: its arrow is handed to the document, past the note.
      const bare = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
      if (bare && LIGHTBOX_KEYS.has(event.key) && document.querySelector(MEDIA_LIGHTBOX)) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: event.key, bubbles: true, cancelable: true }));
      }
      return;
    }
    if ((isSelectAll(event) || (event.shiftKey && CARET_KEYS.has(event.key))) && byCaret(event)) event.preventDefault();
  };
  const edits = ['beforeinput', 'paste', 'cut'] as const;
  for (const type of edits) window.addEventListener(type, onEdit, true);
  window.addEventListener('keydown', onKeyDown, true);
  return () => {
    for (const type of edits) window.removeEventListener(type, onEdit, true);
    window.removeEventListener('keydown', onKeyDown, true);
  };
}
