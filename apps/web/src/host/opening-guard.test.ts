// @vitest-environment jsdom
// The "+ Note" opening guard (A§9, R2): from the click until a live field takes focus, a key aimed at nothing is
// consumed and announced, however long the create takes; only a bind that never follows a finished create gives the
// page its keys back.
import { BODY_BINDING_ATTR, EDITOR_PANE_ATTR, HISTORY_VIEW_ATTR, OVERLAY_SURFACE_ATTR } from '@moss-multi/protocol/dom-contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as openingGuard from './opening-guard.ts';
import { armOpeningGuard, OPENING_NOTE } from './opening-guard.ts';
import { refusalMessage } from './refusal.ts';

/** A keydown aimed at the page (focus on <body>); true when the guard consumed it. */
function press(key: string): boolean {
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
  document.body.dispatchEvent(event);
  return event.defaultPrevented;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the opening guard', () => {
  it('refuses keys aimed at nothing for as long as the create is pending, however long it takes', () => {
    const opening = armOpeningGuard();
    vi.advanceTimersByTime(60_000);
    expect(press('q'), 'a key typed while the create is still pending is consumed').toBe(true);
    expect(refusalMessage()).toBe(OPENING_NOTE);
    opening.disarm();
    expect(press('q'), 'a create that fails gives the page its keys back at once').toBe(false);
  });

  it('gives the page its keys back when a created note never binds', () => {
    const opening = armOpeningGuard();
    opening.created();
    vi.advanceTimersByTime(29_000);
    expect(press('q'), 'the bind may still come').toBe(true);
    vi.advanceTimersByTime(1_000);
    expect(press('q'), 'a bind that never comes leaves typing to the page').toBe(false);
  });

  it('disarms when a live field takes focus', () => {
    const opening = armOpeningGuard();
    opening.created();
    const field = document.createElement('div');
    field.setAttribute(BODY_BINDING_ATTR, 'live');
    field.tabIndex = 0;
    document.body.appendChild(field);
    field.focus();
    field.blur();
    expect(press('q'), 'the guard let go once the note was live').toBe(false);
    field.remove();
  });
});

describe('the covered-note guard (T9.58e)', () => {
  // Looked up by name, so that this file runs before the guard exists.
  const installCoveredNoteGuard = (openingGuard as Record<string, unknown>).installCoveredNoteGuard as () => () => void;
  /** An event aimed at `target`; whether the guard dropped it, and whether a listener on the target still saw it. */
  function aim(event: Event, target: Element): { dropped: boolean; seen: boolean } {
    let seen = false;
    const listener = (): void => { seen = true; };
    target.addEventListener(event.type, listener);
    target.dispatchEvent(event);
    target.removeEventListener(event.type, listener);
    return { dropped: event.defaultPrevented, seen };
  }
  const edit = (type: string): Event => new Event(type, { bubbles: true, cancelable: true });
  const key = (name: string, init: KeyboardEventInit = {}): KeyboardEvent => new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init });
  const EDITS = ['beforeinput', 'paste', 'cut'];
  const THROUGH = { dropped: false, seen: true };
  const DROPPED = { dropped: true, seen: false };
  /** Kept from every later listener (the editor), its default left to the browser. */
  const KEPT = { dropped: false, seen: false };

  it('drops what is aimed at a live note only while a dialog or a menu is open over it', () => {
    vi.useRealTimers();
    const uninstall = installCoveredNoteGuard();
    const field = document.createElement('div');
    field.setAttribute(BODY_BINDING_ATTR, 'live');
    field.tabIndex = 0;
    const inner = document.createElement('p');
    inner.textContent = 'words';
    field.appendChild(inner);
    const button = document.createElement('button');
    const input = document.createElement('input');
    const dialog = document.createElement('div');
    dialog.setAttribute('data-remote-web-surface-blocking-dialog', 'true');
    dialog.dataset.state = 'open';
    const portal = document.createElement('div');
    portal.setAttribute(OVERLAY_SURFACE_ATTR, '');
    const menu = document.createElement('div');
    menu.setAttribute('role', 'menu');
    menu.dataset.state = 'open';
    portal.appendChild(menu);
    for (const element of [field, button, input]) document.body.appendChild(element);
    const caretInNote = (): void => { document.getSelection()?.selectAllChildren(inner); };
    try {
      // Nothing open: the guard touches nothing, wherever the focus is. A cut or an undo from a top-bar button still acts.
      button.focus();
      caretInNote();
      for (const type of EDITS) expect(aim(edit(type), inner), `${type}, nothing open, the focus on a button`).toEqual(THROUGH);
      expect(aim(edit('beforeinput'), button), 'an input method, nothing open').toEqual(THROUGH);
      expect(aim(key('a', { ctrlKey: true }), button).dropped, 'select-all, nothing open').toBe(false);
      expect(aim(key('ArrowLeft', { shiftKey: true }), button).dropped, 'Shift+ArrowLeft, nothing open').toBe(false);
      field.focus();
      expect(aim(key('Backspace'), field), 'a key in the note, nothing open').toEqual(THROUGH);
      expect(aim(key('ArrowLeft'), field), 'a caret key in the note, nothing open').toEqual(THROUGH);
      expect(aim(key('a', { ctrlKey: true }), field), 'select-all in the note, nothing open').toEqual(THROUGH);

      for (const [name, cover, close] of [
        ['dialog', dialog, () => { dialog.dataset.state = 'closed'; }],
        ['menu', portal, () => { menu.dataset.state = 'closed'; }],
      ] as const) {
        document.body.appendChild(cover);
        // By its target, whatever holds the focus.
        for (const type of EDITS) expect(aim(edit(type), inner), `${type} under an open ${name}`).toEqual(DROPPED);
        // By the caret, from a control that is no text field (Chromium aims an input method's beforeinput at the focus).
        button.focus();
        caretInNote();
        expect(aim(edit('beforeinput'), button), `an input method's text under an open ${name}`).toEqual(DROPPED);
        expect(aim(edit('beforeinput'), input), `the ${name}'s own text field keeps its edits`).toEqual(THROUGH);
        // The note holding the focus under the surface: the editor gets no key, and the browser's own action for it is
        // left alone (its edit follows as a beforeinput, dropped above); a caret key and select-all are cancelled, so
        // nothing moves or is selected in it; Escape is the surface's.
        field.focus();
        expect(aim(key('Backspace'), field), `Backspace in the note under an open ${name}`).toEqual(KEPT);
        expect(aim(key('z', { ctrlKey: true }), field), `undo in the note under an open ${name}`).toEqual(KEPT);
        expect(aim(key('q'), field), `a letter in the note under an open ${name}`).toEqual(KEPT);
        expect(aim(key('r', { ctrlKey: true }), field), `a browser key in the note under an open ${name}`).toEqual(KEPT);
        expect(aim(key('Tab'), field), `Tab under an open ${name}`).toEqual(KEPT);
        for (const caret of ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']) {
          expect(aim(key(caret), field), `${caret} in the note under an open ${name}`).toEqual(DROPPED);
          expect(aim(key(caret, { shiftKey: true }), field), `Shift+${caret} in the note under an open ${name}`).toEqual(DROPPED);
        }
        expect(aim(key('a', { ctrlKey: true }), field), `select-all in the note under an open ${name}`).toEqual(DROPPED);
        expect(aim(key('Escape'), field), `Escape under an open ${name}`).toEqual(THROUGH);
        // Select-all aimed by the caret; a text field's own select-all is its own.
        button.focus();
        caretInNote();
        expect(aim(key('a', { ctrlKey: true }), button).dropped, `select-all under an open ${name}`).toBe(true);
        expect(aim(key('a', { metaKey: true }), button).dropped, `Cmd+A under an open ${name}`).toBe(true);
        expect(aim(key('a', { ctrlKey: true }), input).dropped, `select-all in the ${name}'s own field`).toBe(false);
        // A key that would widen the selection in the covered note; a plain caret key is left to the surface.
        expect(aim(key('ArrowLeft', { shiftKey: true }), button).dropped, `Shift+ArrowLeft under an open ${name}`).toBe(true);
        expect(aim(key('Home', { shiftKey: true, ctrlKey: true }), button).dropped, `Ctrl+Shift+Home under an open ${name}`).toBe(true);
        expect(aim(key('ArrowDown'), button).dropped, `ArrowDown under an open ${name} stays the surface's`).toBe(false);
        expect(aim(key('ArrowLeft', { shiftKey: true }), input).dropped, `Shift+ArrowLeft in the ${name}'s own field`).toBe(false);
        expect(aim(key('Backspace'), input), `Backspace in the ${name}'s own field`).toEqual(THROUGH);
        // On its way out the surface no longer covers the note.
        close();
        expect(aim(edit('beforeinput'), inner), `a closing ${name}`).toEqual(THROUGH);
        cover.remove();
      }

      // A marked dialog that is aria-hidden is not open over anything (Moss's own reader skips it the same way).
      dialog.dataset.state = 'open';
      dialog.setAttribute('aria-hidden', 'true');
      document.body.appendChild(dialog);
      expect(aim(edit('beforeinput'), inner), 'a marked dialog that is aria-hidden').toEqual(THROUGH);
      field.focus();
      expect(aim(key('Backspace'), field), 'a key in the note under an aria-hidden dialog').toEqual(THROUGH);
      dialog.removeAttribute('aria-hidden');
      // A note open to read is not the guard's: it takes no edit, and its own refusal says so (DEVIATIONS 37).
      field.setAttribute(BODY_BINDING_ATTR, 'readonly');
      expect(aim(edit('paste'), inner), 'a paste aimed at a note open to read').toEqual(THROUGH);
      field.setAttribute(BODY_BINDING_ATTR, 'live');
      // A note inside the dialog (a popped-out note) is not covered by it.
      dialog.appendChild(field);
      expect(aim(edit('beforeinput'), inner), 'a note inside the dialog').toEqual(THROUGH);
      uninstall();
      document.body.appendChild(field);
      expect(aim(edit('beforeinput'), inner), 'uninstalled').toEqual(THROUGH);
    } finally {
      uninstall();
      for (const element of [field, button, input, dialog, portal]) element.remove();
    }
  });

  it('drops what is aimed at a live note while History stands in its pane, and nothing once it has gone', () => {
    const uninstall = installCoveredNoteGuard();
    const pane = document.createElement('div');
    pane.setAttribute(EDITOR_PANE_ATTR, '');
    const field = document.createElement('div');
    field.setAttribute(BODY_BINDING_ATTR, 'live');
    field.tabIndex = 0;
    const inner = document.createElement('p');
    inner.textContent = 'words';
    field.appendChild(inner);
    pane.appendChild(field);
    const other = document.createElement('div');
    other.setAttribute(EDITOR_PANE_ATTR, '');
    const history = document.createElement('div');
    history.setAttribute(HISTORY_VIEW_ATTR, 'ready');
    document.body.appendChild(pane);
    document.body.appendChild(other);
    try {
      other.appendChild(history);
      expect(aim(edit('beforeinput'), inner), 'History in the other pane covers nothing here').toEqual(THROUGH);
      pane.appendChild(history);
      for (const type of EDITS) expect(aim(edit(type), inner), `${type} under History`).toEqual(DROPPED);
      field.focus();
      expect(aim(key('z', { ctrlKey: true }), field), 'undo in the note under History').toEqual(KEPT);
      history.remove();
      expect(aim(edit('beforeinput'), inner), 'History gone').toEqual(THROUGH);
    } finally {
      uninstall();
      pane.remove();
      other.remove();
    }
  });

  it('lets the picture full view over a note go between its pictures on the arrow keys, and nothing else', () => {
    const uninstall = installCoveredNoteGuard();
    const field = document.createElement('div');
    field.setAttribute(BODY_BINDING_ATTR, 'live');
    field.tabIndex = 0;
    const lightbox = document.createElement('div');
    lightbox.setAttribute('data-remote-web-surface-blocking-dialog', 'true');
    lightbox.setAttribute('data-moss-media-lightbox', '');
    document.body.appendChild(field);
    document.body.appendChild(lightbox);
    const reached: string[] = [];
    const onDocument = (event: KeyboardEvent): void => { if (event.target === document) reached.push(event.key); };
    document.addEventListener('keydown', onDocument);
    try {
      field.focus();
      expect(aim(key('ArrowRight'), field), 'the note keeps none of it').toEqual(DROPPED);
      expect(aim(key('ArrowLeft'), field)).toEqual(DROPPED);
      expect(aim(key('a'), field), 'a typed key').toEqual(KEPT);
      expect(aim(key('ArrowRight', { shiftKey: true }), field)).toEqual(DROPPED);
      expect(aim(key('ArrowDown'), field)).toEqual(DROPPED);
      expect(reached, 'only the bare arrows reach the full view').toEqual(['ArrowRight', 'ArrowLeft']);
    } finally {
      document.removeEventListener('keydown', onDocument);
      uninstall();
      field.remove();
      lightbox.remove();
    }
  });

  it('exports its own test of an event target, which answers as the guard decides (T9.63)', () => {
    vi.useRealTimers();
    // Looked up by name, so that this file runs before the test is exported.
    const coveredField = (openingGuard as Record<string, unknown>).coveredField as (node: EventTarget | Node | null) => Element | null;
    expect(typeof coveredField, 'the test is exported').toBe('function');
    const uninstall = installCoveredNoteGuard();
    const field = document.createElement('div');
    field.setAttribute(BODY_BINDING_ATTR, 'live');
    const inner = document.createElement('p');
    const words = document.createTextNode('words');
    inner.appendChild(words);
    field.appendChild(inner);
    const elsewhere = document.createElement('button');
    const dialog = document.createElement('div');
    dialog.setAttribute('data-remote-web-surface-blocking-dialog', 'true');
    dialog.dataset.state = 'open';
    document.body.appendChild(field);
    document.body.appendChild(elsewhere);
    try {
      expect(coveredField(inner), 'nothing open: the note is not covered').toBeNull();
      expect(aim(edit('beforeinput'), inner), 'nothing open: the guard drops nothing').toEqual(THROUGH);
      document.body.appendChild(dialog);
      expect(coveredField(inner), 'a dialog open over the note: its field').toBe(field);
      expect(coveredField(words), 'a text node in it: its field').toBe(field);
      expect(aim(edit('beforeinput'), inner), 'the guard drops what is aimed at it').toEqual(DROPPED);
      expect(coveredField(elsewhere), 'a target in no note').toBeNull();
      expect(coveredField(null), 'no target').toBeNull();
      field.setAttribute(BODY_BINDING_ATTR, 'readonly');
      expect(coveredField(inner), 'a note open to read is not the guard\'s').toBeNull();
      expect(aim(edit('beforeinput'), inner), 'the guard leaves it alone').toEqual(THROUGH);
    } finally {
      uninstall();
      for (const element of [field, elsewhere, dialog]) element.remove();
    }
  });
});
