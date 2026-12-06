// The title field's binding to Y.Text('title') (A§10.4; R2, R3): the doc's title is the only name a note has.
//
// One TitleField per pane, stable across the notes the pane shows. moss's contenteditable stays moss's: its input,
// paste, drop and emoji paths call write(), which lands a minimal diff in the doc under TITLE_LOCAL_ORIGIN only while
// the field is open and bound to the note it titles (identity, never liveness: L§4.4). A peer's change is rendered,
// not adjudicated: it merges into Y.Text at once and repaints with the caret remapped through the change's delta,
// except mid-composition, when the repaint waits for compositionend. Every change, local or a peer's, projects the
// name moss shows everywhere else (sidebar, breadcrumb, tabs) as `title.trim() || 'Untitled'`.
import { observeField, readField, writeField, type FieldChange } from '@moss-multi/core/doc-fields';
import { diffText, mapOffset } from '@moss-multi/core/text-diff';
import { UndoManager, Doc, applyUpdate, encodeStateAsUpdate, encodeStateVector } from 'yjs';
import { useSyncExternalStore } from 'react';
import { OPENING_NOTE } from '../opening-guard.ts';
import { refuseInput } from '../refusal.ts';
import { registerUndoClear } from './undo.ts';

/** Local title writes; the title's own undo manager (T1.6) tracks this origin. */
export const TITLE_LOCAL_ORIGIN = Symbol('moss-multi:title-local');

/** moss's display name for a note whose title is empty; never authored into the doc (A§5.1). */
export const UNTITLED = 'Untitled';

export const displayTitle = (text: string): string => text.trim() || UNTITLED;

/** The tab's bound titles by doc id, for metadata the bridge serves while a doc is open (A§9 overlay). */
const bound = new Map<string, TitleField>();
const fieldListeners = new Set<() => void>();
const changed = () => { for (const listener of fieldListeners) listener(); };
export function useFieldWritable(docId: string): boolean {
  return useSyncExternalStore((listener) => { fieldListeners.add(listener); return () => { fieldListeners.delete(listener); }; },
    () => bound.get(docId)?.writable ?? false, () => false);
}

/** Whether a pane of this tab has bound the doc (its first sync came), so its fields show the doc, not a placeholder. */
export function useFieldBound(docId: string): boolean {
  return useSyncExternalStore((listener) => { fieldListeners.add(listener); return () => { fieldListeners.delete(listener); }; },
    () => bound.has(docId), () => false);
}

/** The doc's title as its binding holds it now, or null when no pane of this tab binds it. */
export function liveTitle(docId: string): string | null {
  return bound.get(docId)?.text ?? null;
}

/** A rename through the bridge (`notes.update({title})`) lands in the bound doc; false when none is bound. */
export function writeLiveTitle(docId: string, text: string): boolean {
  const field = bound.get(docId);
  return field ? field.writeText(text) : false;
}

interface Selection {
  start: number;
  end: number;
}

function selectionIn(el: HTMLElement): Selection | null {
  const selection = el.ownerDocument.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
  const offset = (node: Node, at: number) => {
    const before = el.ownerDocument.createRange();
    before.setStart(el, 0);
    before.setEnd(node, at);
    return before.toString().length;
  };
  return { start: offset(range.startContainer, range.startOffset), end: offset(range.endContainer, range.endOffset) };
}

function select(el: HTMLElement, { start, end }: Selection): void {
  const text = el.firstChild;
  const range = el.ownerDocument.createRange();
  if (text?.nodeType === Node.TEXT_NODE) {
    const length = text.textContent?.length ?? 0;
    range.setStart(text, Math.min(start, length));
    range.setEnd(text, Math.min(end, length));
  } else {
    range.selectNodeContents(el);
    range.collapse(true);
  }
  const selection = el.ownerDocument.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

interface Binding {
  docId: string;
  doc: Doc;
  stop: () => void;
}

export class TitleField {
  #element: { current: HTMLElement | null } | null = null;
  #display: ((text: string) => void) | null = null;
  #binding: Binding | null = null;
  /** The note the pane shows now. */
  #noteId: string | null = null;
  #open = false;
  /** A focus asked for while the field was closed, for this note. */
  #pendingFocus: string | null = null;
  #composing = false;
  #composition: { doc: Doc; base: Uint8Array } | null = null;
  /** A refused write closed the field with the caret in it (T9.58d): the note, the caret and the text shown then. */
  #kept: { noteId: string | null; selection: Selection | null; text: string } | null = null;
  /** Told once the kept caret is back in the field or given up: the focus event alone does not say so (WebKit can leave the focus on a closed field, and focusing it again fires nothing). */
  #placed: (() => void) | null = null;
  /** Keys are held after a refused write (T9.63): the kept caret waits for the person to act before it goes back. */
  #deferred = false;

  constructor(private readonly project: (docId: string, title: string) => void) {}

  /** CanvasAreaContent's field and display setter, handed over on every render. */
  connect(element: { current: HTMLElement | null }, display: (text: string) => void): void {
    this.#element = element;
    this.#display = display;
  }

  /** The note the pane shows: writes land only in its own doc. */
  show(noteId: string | null): void {
    if (noteId !== this.#noteId) {
      this.#kept = null;
      this.#deferred = false;
    }
    this.#noteId = noteId;
  }

  /** Called before a refused write's rebind closes the field (T9.58d): true when the keyboard is in it, and its caret is kept. */
  keepPlace(): boolean {
    const el = this.#element?.current;
    if (!el || !this.#open || el.ownerDocument.activeElement !== el) return false;
    this.#kept = { noteId: this.#noteId, selection: selectionIn(el), text: el.textContent ?? '' };
    // Closed from this tick, not from the commit that follows: a key typed in between would go into the session that
    // was refused, and vanish with it.
    this.#open = false;
    changed();
    return true;
  }

  /** The keyboard does not go back into the field. */
  dropPlace(): void {
    this.#kept = null;
    this.#placed = null;
  }

  /** `done` runs once, when the kept caret has gone back with the field's next opening, or could not. */
  whenPlaced(done: () => void): void {
    this.#placed = done;
  }

  /** The kept caret waits for `release` instead of going back as the field opens. */
  deferPlace(): void {
    this.#deferred = true;
  }

  /** The person acted while keys were held: the caret goes back (now, or as the field opens), or is dropped. */
  release(place: boolean): void {
    this.#deferred = false;
    if (!place) {
      this.#kept = null;
      this.#placed = null;
      return;
    }
    if (this.#open) this.#placeBack();
  }

  /** `element` is this title field. */
  owns(element: Element): boolean {
    return this.#element?.current === element;
  }

  /** `node` is inside this title field. */
  contains(node: Node): boolean {
    return this.#element?.current?.contains(node) ?? false;
  }

  /** `element` is this field while it is closed: WebKit leaves the focus on it for a moment after it closes. */
  isClosedField(element: Element): boolean {
    return !this.#open && this.#element?.current === element;
  }

  /** The field is open again: the caret goes back, remapped onto the saved title, unless the keyboard is elsewhere now. */
  #placeBack(): void {
    const kept = this.#kept;
    const done = this.#placed;
    this.#kept = null;
    this.#placed = null;
    const el = this.#element?.current;
    const doc = el?.ownerDocument;
    const active = doc?.activeElement ?? null;
    if (kept && el && doc && kept.noteId === this.#noteId && (!active || active === doc.body || active === el)) {
      const text = el.textContent ?? '';
      const delta = diffText(kept.text, text);
      const at = Math.min(mapOffset((kept.selection ?? { start: kept.text.length, end: kept.text.length }).end, delta), text.length);
      el.focus();
      select(el, { start: at, end: at });
    }
    done?.();
  }

  get writable(): boolean { return this.#open && this.#binding?.docId === this.#noteId; }

  get text(): string | null {
    return this.#binding ? readField(this.#binding.doc, 'title') : null;
  }

  /** At first sync, before the field opens: the doc's title is rendered and every later change observed. */
  bind(docId: string, doc: Doc): void {
    if (this.#binding?.doc === doc) return;
    this.unbind();
    const stopObserving = observeField(doc, 'title', (text, change) => {
      this.project(docId, text);
      if (change.origin !== TITLE_LOCAL_ORIGIN) this.#render(text, change.delta);
    });
    const onCompositionStart = (event: Event) => {
      if (!this.#owns(event.target) || !this.#open) return;
      this.#composing = true;
      const draft = new Doc();
      applyUpdate(draft, encodeStateAsUpdate(doc));
      this.#composition = { doc: draft, base: encodeStateVector(draft) };
    };
    const onCompositionEnd = (event: Event) => {
      if (!this.#owns(event.target)) return;
      const draft = this.#composition;
      const el = this.#element?.current;
      if (draft && el && this.#open) {
        writeField(draft.doc, 'title', el.textContent ?? '', TITLE_LOCAL_ORIGIN);
        applyUpdate(doc, encodeStateAsUpdate(draft.doc, draft.base), TITLE_LOCAL_ORIGIN);
      }
      this.#composing = false;
      this.#composition = null;
      draft?.doc.destroy();
      const text = readField(doc, 'title');
      this.#render(text, diffText(el?.textContent ?? '', text));
    };
    const undo = new UndoManager(doc.getText('title'), {
      trackedOrigins: new Set([TITLE_LOCAL_ORIGIN]), captureTimeout: 1_000,
    });
    const unregisterUndo = registerUndoClear(doc, () => undo.clear());
    const onKeyDown = (event: KeyboardEvent) => {
      if (!this.#owns(event.target) || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      if (key !== 'z' && !(key === 'y' && event.ctrlKey)) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!this.writable || this.#composing) return;
      if (event.shiftKey || key === 'y') undo.redo(); else undo.undo();
    };
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('compositionstart', onCompositionStart, true);
    document.addEventListener('compositionend', onCompositionEnd, true);
    this.#binding = {
      docId,
      doc,
      stop: () => {
        stopObserving();
        unregisterUndo();
        undo.destroy();
        document.removeEventListener('keydown', onKeyDown, true);
        document.removeEventListener('compositionstart', onCompositionStart, true);
        document.removeEventListener('compositionend', onCompositionEnd, true);
      },
    };
    bound.set(docId, this);
    const text = readField(doc, 'title');
    this.#render(text, null);
    this.project(docId, text);
    changed();
  }

  /** The doc this pane bound is gone; only that binding's own release unbinds. */
  unbind(doc?: Doc): void {
    const binding = this.#binding;
    if (!binding || (doc && binding.doc !== doc)) return;
    binding.stop();
    if (bound.get(binding.docId) === this) bound.delete(binding.docId);
    this.#binding = null;
    this.#open = false;
    this.#composing = false;
    this.#composition?.doc.destroy();
    this.#composition = null;
    changed();
  }

  /** Open: bound, synced, editable and not terminal (A§10.4). A focus asked for while closed runs now. */
  setOpen(open: boolean): void {
    this.#open = open && this.#binding !== null && this.#binding.docId === this.#noteId;
    changed();
    if (this.#open && !this.#deferred) this.#placeBack();
    if (!this.#open || this.#pendingFocus === null) return;
    const wanted = this.#pendingFocus;
    this.#pendingFocus = null;
    if (wanted !== this.#noteId) return;
    const el = this.#element?.current;
    if (!el) return;
    el.focus();
    select(el, { start: 0, end: el.textContent?.length ?? 0 });
  }

  /** moss's focusTitle, Rename and ⌘T: true when the field is closed, so the focus waits for it to open. */
  deferFocus(): boolean {
    if (this.#open) return false;
    this.#pendingFocus = this.#noteId;
    return true;
  }

  /** The field's text after a local input, paste, drop or emoji pick. A closed field's input is refused out loud. */
  write(text: string): void {
    const binding = this.#binding;
    if (!binding || !this.#open || binding.docId !== this.#noteId) {
      refuseInput(OPENING_NOTE);
      if (binding) this.#render(readField(binding.doc, 'title'), null);
      return;
    }
    writeField(this.#composition?.doc ?? binding.doc, 'title', text, TITLE_LOCAL_ORIGIN);
  }

  /** A rename from outside the field (the bridge): rendered as a peer's change would be. */
  writeText(text: string): boolean {
    const binding = this.#binding;
    if (!binding || !this.#open || binding.docId !== this.#noteId) return false;
    const before = readField(binding.doc, 'title');
    if (!writeField(binding.doc, 'title', text, TITLE_LOCAL_ORIGIN)) return true;
    this.#render(text, diffText(before, text));
    return true;
  }

  #owns(target: EventTarget | null): boolean {
    const el = this.#element?.current;
    return !!el && target instanceof Node && el.contains(target);
  }

  #render(text: string, delta: FieldChange['delta'] | null): void {
    const el = this.#element?.current;
    if (el && el.textContent !== text) {
      if (this.#composing) {
        return;
      }
      const focused = el.ownerDocument.activeElement === el;
      const selection = focused ? selectionIn(el) : null;
      el.textContent = text;
      if (selection) {
        const remap = (offset: number) => Math.min(delta ? mapOffset(offset, delta) : offset, text.length);
        select(el, { start: remap(selection.start), end: remap(selection.end) });
      }
    }
    if (el && !this.#composing && el.ownerDocument.activeElement !== el) {
      // A field nobody is in holds no caret, whether or not its text changed: WebKit types at a selection left in it.
      const stray = el.ownerDocument.getSelection();
      if (stray?.anchorNode && el.contains(stray.anchorNode)) stray.removeAllRanges();
    }
    this.#display?.(text);
  }
}
