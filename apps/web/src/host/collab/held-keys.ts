// What a person types after a refused write, held in order (T9.63). From the refusal until the person acts (Esc, an
// arrow key, a press anywhere, or the focus moving elsewhere), every key they type in this pane is kept here, in the
// order typed, and none reaches the note: the note then holds a prefix of what they typed and this record the rest,
// never the two interleaved. So a Backspace typed after a held key takes back a held character and never a saved one.
// The product never types the record back; the pane offers it back as text the person can copy.

/** One held key, as what it does to text typed at the end of the record. */
export type HeldEvent =
  | { kind: 'text'; text: string }
  | { kind: 'back'; word: boolean }
  | { kind: 'forward' }
  /** A key that changes text in a way the record cannot replay (a composition key, a cut, an undo, a format toggle). */
  | { kind: 'other'; key: string };

/**
 * How the person acted: a key or a press outside the note asks for the caret back (the hold goes on until the pane has
 * placed it and stops it); a press in the note or a focus elsewhere ends the hold, and the keyboard is where they put it.
 */
export type Release = 'key' | 'pointer-note' | 'pointer-elsewhere' | 'focus-elsewhere';

/** The keys that move the caret, and Esc: the person asks for the keyboard back where they were. */
const BACK_KEYS = new Set(['Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);

/** Shortcuts that would change the note: held as `other`, never passed on. Cmd/Ctrl+V comes as a paste event. */
const HELD_SHORTCUTS = new Set(['x', 'z', 'y', 'b', 'i', 'u', 'a', 'k', 'backspace', 'delete', 'enter']);

/**
 * `start` with `events` typed at its end: text appended, a Backspace taking back the character (or with Alt or Ctrl the
 * word) before it, a forward Delete taking nothing. `excess` counts the deletions that reached past `start`'s
 * beginning: those were aimed at saved text, and none is applied to the note.
 */
export function applyHeld(start: string, events: readonly HeldEvent[]): { text: string; excess: number } {
  const chars = [...start];
  let excess = 0;
  for (const event of events) {
    if (event.kind === 'text') chars.push(...event.text.replace(/\r\n?/g, '\n'));
    else if (event.kind === 'back') {
      if (chars.length === 0) {
        excess += 1;
        continue;
      }
      if (!event.word) {
        chars.pop();
        continue;
      }
      while (chars.length && /\s/.test(chars[chars.length - 1]!)) chars.pop();
      while (chars.length && !/\s/.test(chars[chars.length - 1]!)) chars.pop();
    }
  }
  return { text: chars.join(''), excess };
}

export interface HeldKeys {
  readonly events: HeldEvent[];
  readonly on: boolean;
  /** Ends the hold without a release of the person's (nothing was held, the note ended, the pane let go); idempotent; `released` is not called. */
  stop(): void;
}

/**
 * Holds every key typed while the focus is on the page or on this pane's own fields (`ours`), until the person acts.
 * `pointerInNote` tells a press in the note's body or title from one elsewhere. `grew` runs after each held key;
 * `released` once, with how the hold ended. A key typed into another field, a dialog or another pane is theirs.
 */
export function holdInOrder(doc: Document, ours: (element: Element) => boolean, pointerInNote: (target: EventTarget | null) => boolean,
  grew: () => void, released: (how: Release) => void): HeldKeys {
  const events: HeldEvent[] = [];
  const view = doc.defaultView;
  let on = true;
  /** The person asked for the caret back (Esc, an arrow key, a press outside the note): keys are still held until it is placed. */
  let asked: Release | null = null;
  /**
   * WebKit fires no paste event with the focus on the page: for Cmd/Ctrl+V the focus goes, in the keydown, to a field
   * of the hold's own that nobody sees, so the paste lands there and is held; it is removed once the paste is read.
   */
  let catcher: HTMLTextAreaElement | null = null;
  const dropCatcher = (): void => {
    catcher?.remove();
    catcher = null;
  };
  const catchPaste = (): void => {
    if (!catcher) {
      catcher = doc.createElement('textarea');
      catcher.setAttribute('aria-hidden', 'true');
      catcher.tabIndex = -1;
      Object.assign(catcher.style, { position: 'fixed', top: '0', left: '0', width: '1px', height: '1px', opacity: '0', pointerEvents: 'none' });
      doc.body.appendChild(catcher);
    }
    catcher.value = '';
    catcher.focus({ preventScroll: true });
  };
  const mine = (): boolean => {
    const active = doc.activeElement;
    return !active || active === doc.body || active === catcher || ours(active);
  };
  const hold = (event: Event, held: HeldEvent | null): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (held) {
      events.push(held);
      grew();
    }
  };
  const onKey = (event: KeyboardEvent): void => {
    if (!on || !mine()) return;
    const { key } = event;
    if (BACK_KEYS.has(key) && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      event.preventDefault();
      event.stopImmediatePropagation();
      ask('key');
      return;
    }
    // Tab moves the focus, which ends the hold; modifiers alone, function keys and the like do nothing.
    if (key === 'Tab') return;
    if (event.isComposing || key === 'Process' || key === 'Unidentified' || key === 'Dead') {
      hold(event, { kind: 'other', key });
      return;
    }
    const command = event.metaKey || (event.ctrlKey && !event.altKey);
    if (command) {
      const name = key.toLowerCase();
      if (name === 'backspace') hold(event, { kind: 'back', word: true });
      else if (HELD_SHORTCUTS.has(name)) hold(event, { kind: 'other', key: name });
      // Cmd/Ctrl+V arrives as the paste event below, in the hold's own field; a copy or any other shortcut is the page's.
      else if (name === 'v') catchPaste();
      return;
    }
    if (key === 'Enter') hold(event, { kind: 'text', text: '\n' });
    else if (key === 'Backspace') hold(event, { kind: 'back', word: event.altKey || event.ctrlKey });
    else if (key === 'Delete') hold(event, { kind: 'forward' });
    // One character, AltGr and Option characters included.
    else if ([...key].length === 1) hold(event, { kind: 'text', text: key });
  };
  const onPaste = (event: ClipboardEvent): void => {
    if (!on || !mine()) return;
    hold(event, { kind: 'text', text: event.clipboardData?.getData('text/plain') ?? '' });
    queueMicrotask(dropCatcher);
  };
  const onEdit = (event: Event): void => {
    if (!on) return;
    const target = event.target;
    if (target === doc.body || (target instanceof Element && ours(target))) hold(event, null);
  };
  const onPointer = (event: PointerEvent): void => {
    if (!on) return;
    if (pointerInNote(event.target)) end('pointer-note');
    else ask('pointer-elsewhere');
  };
  const onFocus = (event: FocusEvent): void => {
    if (!on) return;
    const target = event.target;
    if (target instanceof Element && target !== doc.body && target !== catcher && !ours(target)) end('focus-elsewhere');
  };
  const listeners: [string, (event: never) => void][] = [
    ['keydown', onKey], ['paste', onPaste], ['cut', onEdit], ['beforeinput', onEdit], ['drop', onEdit], ['pointerdown', onPointer], ['focusin', onFocus],
  ];
  for (const [type, listener] of listeners) view?.addEventListener(type, listener as EventListener, true);
  const detach = (): boolean => {
    if (!on) return false;
    on = false;
    for (const [type, listener] of listeners) view?.removeEventListener(type, listener as EventListener, true);
    dropCatcher();
    return true;
  };
  function end(how: Release): void {
    if (detach()) released(how);
  }
  /** Asks once for the caret; the hold goes on until `stop`, so no key between the ask and the caret goes anywhere else. */
  function ask(how: Release): void {
    if (asked) return;
    asked = how;
    released(how);
  }
  return {
    events,
    get on() { return on; },
    stop: () => {
      detach();
    },
  };
}
