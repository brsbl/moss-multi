// T9.63 (T9.58 addendum 2, ruling 10): before an edit of a note's body leaves the window, the window counts what the
// note would hold after it, as the DocDO counts (A§5.1 Limits; `#size` and `#limitMet` in doc-do.ts), and refuses
// there an edit the DocDO would have to refuse, with the sentence its refusal shows (DOC_LIMIT_NOTICE). A refused edit
// never reaches Yjs: no write, no caret move, no scroll. It never refuses an edit the DocDO would admit: text is
// counted exactly as the DocDO counts it, and structs by a floor of its count (`structFloor`).
//
// A refused edit counts as one refused key. A Backspace typed while refused keys are counted is aimed at one of them:
// it removes nothing, spends one (a word or line deletion spends all) and shows the sentence again. A click, a caret
// key or a key that lands clears the count; time never does.
import type { Binding } from '@lexical/yjs';
import { DIRTY_TRACKER_DERIVED_TAGS } from '@moss-desktop/renderer/editor/utils/editorUpdateTags';
import { STRUCT_CAP, TEXT_CHAR_CAP } from '@moss-multi/protocol/limits';
import { DOC_LIMIT_NOTICE, type DocLimit } from '@moss-multi/protocol/sync';
import { payloadSize, structCount, structFloor, TextCount } from '@moss-multi/sync/note-size';
import { applyDeletes, type Ranges } from '@moss-multi/sync/paste-rollback';
import { namedPayloadIds, payloadDocsFor } from '@moss-multi/sync/payload-docs';
import {
  $createRangeSelectionFromDom, $getSelection, $isRangeSelection, $setSelection, COLLABORATION_TAG, COMMAND_PRIORITY_NORMAL,
  ElementNode, SELECTION_CHANGE_COMMAND, SKIP_COLLAB_TAG, SKIP_SCROLL_INTO_VIEW_TAG, TextNode, type BaseSelection, type EditorState,
  type LexicalEditor, type LexicalNode,
} from 'lexical';
import * as Y from 'yjs';
import { coveredField } from '../opening-guard.ts';
import { refuseInput } from '../refusal.ts';
import { isSessionDoc } from './doc-session.ts';
import { isLanding } from './landing.ts';
import { LIMIT_ORIGIN } from './origins.ts';

export type Limit = Exclude<DocLimit, 'state'>;

/** A note's size as the DocDO counts it: characters, and structs (here a floor of the DocDO's count). */
export interface Held {
  chars: number;
  structs: number;
}

/** Within this of a limit, the payloads and the struct floor are counted afresh inside a key's handling. */
const NEAR_CHARS = 20_000;
const NEAR_STRUCTS = 4_000;
/** Far from a limit, the payloads and the floor are counted again off the key path at most this often. */
const REFRESH_MS = 1_000;

interface Tally {
  text: TextCount;
  /**
   * The named payloads' characters, kept exact as each payload's transactions apply, and their struct floors, as last
   * counted plus each payload's struct growth since (an estimate, counted exactly again near a limit).
   */
  payloads: Held;
  /** The payload ids the note named at the last count, and each held payload's size as last read. */
  named: Set<string>;
  sizes: WeakMap<Y.Doc, Held>;
  /** The note's structs less its floor, as last counted. */
  apart: number;
  at: number;
  stale: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}
const tallies = new WeakMap<Y.Doc, Tally>();

function recount(doc: Y.Doc, tally: Tally): void {
  const payloads: Held = { chars: 0, structs: 0 };
  const docs = payloadDocsFor(doc);
  const named = namedPayloadIds(doc);
  // A payload the note no longer names counts nothing, as the DocDO stops counting it.
  for (const id of named) {
    const payload = docs.get(id);
    if (!payload) continue;
    const size = payloadSize(payload);
    tally.sizes.set(payload, size);
    payloads.chars += size.chars;
    payloads.structs += structFloor(payload);
  }
  tally.payloads = payloads;
  tally.named = named;
  tally.apart = structCount(doc) - structFloor(doc);
  tally.at = performance.now();
  tally.stale = false;
}

/**
 * A payload's write (a field's edit, a co-editor's, its state arriving) moves the count by what it changed, before any
 * later check reads it: a check never decides on a count that misses what this window already wrote to a field.
 */
function payloadChanged(tally: Tally, payload: Y.Doc): void {
  if (!tally.named.has(payload.guid)) return;
  const size = payloadSize(payload);
  const last = tally.sizes.get(payload) ?? { chars: 0, structs: 0 };
  tally.sizes.set(payload, size);
  tally.payloads.chars += size.chars - last.chars;
  tally.payloads.structs += size.structs - last.structs;
  // The floors are counted exactly again off the key path.
  tally.stale = true;
}

/** The note's running count: its body's and its payloads' characters kept exact per transaction, the rest counted when asked. */
function tallyOf(doc: Y.Doc): Tally {
  const known = tallies.get(doc);
  if (known) return known;
  const text = new TextCount(doc);
  const made: Tally = {
    text, payloads: { chars: 0, structs: 0 }, named: new Set(), sizes: new WeakMap(), apart: 0, at: 0, stale: true, timer: null,
  };
  tallies.set(doc, made);
  recount(doc, made);
  doc.on('afterTransaction', () => {
    made.stale = true;
  });
  const docs = payloadDocsFor(doc);
  const watch = (payload: Y.Doc): void => {
    payload.on('afterTransaction', () => payloadChanged(made, payload));
  };
  for (const payload of docs.docs.values()) watch(payload);
  const stopHold = docs.onHold((_id, payload) => {
    watch(payload);
    // Held with the state it loaded, which no transaction of its own reports.
    payloadChanged(made, payload);
  });
  doc.on('destroy', () => {
    text.dispose();
    stopHold();
    if (made.timer) clearTimeout(made.timer);
  });
  return made;
}

/**
 * The note's characters and its struct floor, as the DocDO counts them: its body's text, the text of every payload it
 * names, and the structs of the note and those payloads less what this window holds apart for its undo. `adds` is
 * what the edit being checked would add, so a check near a limit counts everything afresh.
 */
export function heldCount(doc: Y.Doc, adds = 0): Held {
  const tally = tallyOf(doc);
  const count = (): Held => ({
    chars: tally.text.chars + tally.payloads.chars,
    structs: structCount(doc) - tally.apart + tally.payloads.structs,
  });
  let held = count();
  if (TEXT_CHAR_CAP - held.chars - Math.max(0, adds) < NEAR_CHARS || STRUCT_CAP - held.structs < NEAR_STRUCTS) {
    recount(doc, tally);
    held = count();
  } else if ((tally.stale || performance.now() - tally.at > REFRESH_MS) && !tally.timer) {
    tally.timer = setTimeout(() => {
      tally.timer = null;
      recount(doc, tally);
    }, 0);
  }
  return held;
}

/** What an edit does to the note, read before it reaches Yjs. */
export interface Change {
  /** Characters added less characters removed, exactly as the binding writes them as Yjs text. */
  chars: number;
  /** It makes something the note lacks (text, a node). */
  inserts: boolean;
  /** It removes something (text, a node): Yjs may then merge structs, so its growth has no floor above 0. */
  removes: boolean;
}

/**
 * The limit the change would pass in a note holding `held`, or null: text when it adds characters past
 * TEXT_CHAR_CAP (exact), structure when it inserts, removes nothing and the note is already at STRUCT_CAP.
 */
export function limitOf(held: Held, change: Change): Limit | null {
  if (change.chars > 0 && held.chars + change.chars > TEXT_CHAR_CAP) return 'text';
  if (change.inserts && !change.removes && held.structs >= STRUCT_CAP) return 'structure';
  return null;
}

const textOf = (node: LexicalNode | undefined): string | null => (node instanceof TextNode ? node.__text : null);

const payloadIdOf = (node: LexicalNode | undefined): string | null => {
  const id = (node as { __regId?: unknown } | undefined)?.__regId;
  return typeof id === 'string' && id ? id : null;
};

/**
 * The change a Lexical update makes, from the nodes it marked dirty; a removed subtree is walked in the state before. A
 * removed block whose payload no node names after the update takes that payload's characters with it, as the DocDO
 * stops counting a payload no element names: `payloadChars` gives them.
 */
export function changeOf(
  prev: EditorState, next: EditorState, dirtyLeaves: Set<string>, dirtyElements: Map<string, boolean>,
  payloadChars: (id: string) => number = () => 0,
): Change {
  const before = prev._nodeMap;
  const after = next._nodeMap;
  const change: Change = { chars: 0, inserts: false, removes: false };
  const seen = new Set<string>();
  // The payload ids the nodes after the update name, read once a removed block asks.
  let named: Set<string> | undefined;
  const namedAfter = (): Set<string> => {
    if (named) return named;
    const ids = new Set<string>();
    for (const kept of after.values()) {
      const id = payloadIdOf(kept);
      if (id) ids.add(id);
    }
    return (named = ids);
  };
  const lost = new Set<string>();
  const dropPayload = (node: LexicalNode): void => {
    const id = payloadIdOf(node);
    if (!id || lost.has(id) || namedAfter().has(id)) return;
    lost.add(id);
    change.chars -= payloadChars(id);
  };
  const leaf = (key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    const was = textOf(before.get(key));
    const now = textOf(after.get(key));
    if (was === now) return;
    if (was === null) {
      change.chars += now!.length;
      if (now!.length) change.inserts = true;
      return;
    }
    if (now === null) {
      change.chars -= was.length;
      if (was.length) change.removes = true;
      return;
    }
    let head = 0;
    while (head < was.length && head < now.length && was.charCodeAt(head) === now.charCodeAt(head)) head += 1;
    let tail = 0;
    while (tail < was.length - head && tail < now.length - head && was.charCodeAt(was.length - 1 - tail) === now.charCodeAt(now.length - 1 - tail)) tail += 1;
    const removed = was.length - head - tail;
    const added = now.length - head - tail;
    change.chars += added - removed;
    if (added > 0) change.inserts = true;
    if (removed > 0) change.removes = true;
  };
  // Everything under a removed element that is not in the note after it is removed with it.
  const gone = (key: string): void => {
    const node = before.get(key);
    if (!node || after.has(key)) return;
    if (node instanceof ElementNode) {
      change.removes = true;
      for (let child = node.__first; child; child = before.get(child)?.__next ?? null) gone(child);
    } else {
      if (!(node instanceof TextNode)) {
        change.removes = true;
        dropPayload(node);
      }
      leaf(key);
    }
  };
  for (const key of dirtyLeaves) {
    if (!before.has(key) && after.has(key) && !(after.get(key) instanceof TextNode)) change.inserts = true;
    if (before.has(key) && !after.has(key)) gone(key);
    else leaf(key);
  }
  for (const key of dirtyElements.keys()) {
    if (!before.has(key) && after.has(key)) change.inserts = true;
    else if (before.has(key) && !after.has(key)) gone(key);
  }
  return change;
}

/** A Lexical update as the vendored plugin's update listener sees it. */
export interface Update {
  prevEditorState: EditorState;
  editorState: EditorState;
  dirtyLeaves: Set<string>;
  dirtyElements: Map<string, boolean>;
  tags: Set<string>;
}

export interface LimitGate {
  /** True when the update is refused: it must not reach Yjs. The gate sets the editor back itself. */
  refuses(update: Update): boolean;
  dispose(): void;
}

interface Gate {
  editor: LexicalEditor;
  doc: Y.Doc;
  root: HTMLElement | null;
  /** Where the note was scrolled when the edit being handled reached the window (near a limit only). */
  view: { scroller: Element; top: number } | null;
  /** This window's own clock in the note when an input method's composition started, and whether it was refused. */
  composing: { from: number; refused: boolean } | null;
  /**
   * The selection a refused edit was set back to. The refused edit moved the window's selection and the revert moved it
   * back, so the selection change the window hears next is no move: Moss's own listeners do not hear it (they would
   * scroll the caret they think moved into view). The editor's (a table's selection) still do.
   */
  settled: BaseSelection | null;
}

const gates = new Map<HTMLElement, Gate>();
/** Keys refused in the body since the last click, caret key or key that landed. */
let refused = 0;
/** The limit the last refused key met: a Backspace spent on refused keys says it again. */
let lastLimit: Limit = 'text';

/** How many refused keys the body counts now. */
export const refusedKeys = (): number => refused;

const MEASURE = 'moss-limit-gate';
let measures = 0;
/** The time a check took, as a User Timing entry, for a refusal and for every check near a limit. */
function measure(started: number, detail: Record<string, unknown>): void {
  // A long session keeps a bounded timeline.
  if ((measures += 1) % 1_000 === 0) performance.clearMeasures(MEASURE);
  performance.measure(MEASURE, { start: started, detail });
}

const nearLimit = (held: Held, chars: number): boolean =>
  TEXT_CHAR_CAP - held.chars - Math.max(0, chars) < NEAR_CHARS || STRUCT_CAP - held.structs < NEAR_STRUCTS;

/**
 * The gate whose editable root holds `target` in its own text, unless a dialog or a menu covers it (the covered-note
 * guard's case). A field inside the body (a code or HTML block's text area) is not the body's text: its edits are its own.
 */
function gateAt(target: EventTarget | null): Gate | null {
  if (!(target instanceof Node) || coveredField(target)) return null;
  const element = target instanceof Element ? target : target.parentElement;
  if (!element || element.closest('textarea, input, [contenteditable="false"]')) return null;
  for (const [root, gate] of gates) {
    if (!root.contains(target)) continue;
    return gate.editor.isEditable() && isSessionDoc(gate.doc) ? gate : null;
  }
  return null;
}

const collapsed = (editor: LexicalEditor): boolean =>
  editor.getEditorState().read(() => {
    const selection = $getSelection();
    return $isRangeSelection(selection) && selection.isCollapsed();
  });

function refuseKey(limit: Limit): void {
  refused += 1;
  lastLimit = limit;
  refuseInput(DOC_LIMIT_NOTICE[limit]);
}

const INSERTS = new Set(['insertText', 'insertReplacementText', 'insertParagraph', 'insertLineBreak']);
const MODIFIERS = new Set(['Shift', 'Alt', 'Control', 'Meta', 'AltGraph', 'CapsLock', 'Fn', 'OS', 'Hyper', 'Super']);
/** Keys an input method or a dead key sends before its text: they neither land nor move the caret. */
const PENDING = new Set(['Process', 'Dead', 'Unidentified']);

/** A printable character, typed without a command modifier. */
const isCharacter = (event: KeyboardEvent): boolean => [...event.key].length === 1 && !event.ctrlKey && !event.metaKey;

/** The cheap path: a key, a space or a line break at a collapsed caret, refused before Lexical applies it. */
/** The element that scrolls the note, if any. */
function scrollerOf(root: HTMLElement): Element | null {
  for (let element: Element | null = root; element; element = element.parentElement) {
    if (element.scrollHeight > element.clientHeight && /(auto|scroll)/.test(getComputedStyle(element).overflowY)) return element;
  }
  return null;
}

/**
 * Near a limit, before an edit that Lexical applies itself (a paste, a drop, an input the cheap path leaves to it):
 * the editor's selection is made the one the window shows, as its next selectionchange would make it, and the scroll
 * is noted. Lexical reads a paste's place from its last selection, which can trail the caret by a key; a refused edit
 * is set back to the state before it, so the caret and the scroll stay where she sees them.
 */
function prepare(gate: Gate): void {
  if (gate.composing || !nearLimit(heldCount(gate.doc), 0)) return;
  const { editor, root } = gate;
  editor.update(() => {
    const shown = $createRangeSelectionFromDom(getSelection(), editor);
    const current = $getSelection();
    if (!shown || ($isRangeSelection(current) && current.anchor.is(shown.anchor) && current.focus.is(shown.focus))) return;
    $setSelection(shown);
  }, { discrete: true, tag: SKIP_SCROLL_INTO_VIEW_TAG });
  const scroller = root ? scrollerOf(root) : null;
  gate.view = scroller ? { scroller, top: scroller.scrollTop } : null;
  // The edit is applied in this task: a later one notes its own.
  setTimeout(() => {
    gate.view = null;
  }, 0);
}

function onEdit(event: Event): void {
  const gate = gateAt(event.target);
  if (gate) prepare(gate);
}

function onBeforeInput(event: InputEvent): void {
  if (formulaInput(event.target)) {
    onFormulaInput(event, event.target as HTMLInputElement);
    return;
  }
  if (!INSERTS.has(event.inputType)) {
    if (!event.isComposing) onEdit(event);
    return;
  }
  const gate = gateAt(event.target);
  // An input method's text is checked as Lexical applies it, so a refusal can take out what it already wrote.
  if (!gate || event.isComposing || gate.composing) return;
  if (!collapsed(gate.editor)) {
    prepare(gate);
    return;
  }
  const started = performance.now();
  const text = event.inputType === 'insertText' || event.inputType === 'insertReplacementText'
    ? (event.data ?? event.dataTransfer?.getData('text/plain') ?? '') : '';
  const change: Change = { chars: text.length, inserts: true, removes: false };
  const held = heldCount(gate.doc, change.chars);
  const limit = limitOf(held, change);
  if (!limit) {
    refused = 0;
    if (nearLimit(held, change.chars)) measure(started, { refused: false, chars: held.chars, structs: held.structs });
    return;
  }
  event.preventDefault();
  event.stopImmediatePropagation();
  measure(started, { refused: limit, chars: held.chars, structs: held.structs });
  refuseKey(limit);
}

/** The Backspace rule, on the keydown Lexical deletes on; and every other key that clears the count. */
function onKeyDown(event: KeyboardEvent): void {
  for (const gate of gates.values()) gate.settled = null;
  const formula = formulaInput(event.target);
  if (formula) {
    fieldKeyDown(event, formula);
    return;
  }
  if (event.isComposing || PENDING.has(event.key)) return;
  if (event.key === 'Backspace') {
    if (refused === 0) return;
    const gate = gateAt(event.target);
    // A selection is what a Backspace removes then, and a selection is made by a click or a caret key.
    if (!gate || !collapsed(gate.editor)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    refused = event.altKey || event.ctrlKey || event.metaKey ? 0 : refused - 1;
    refuseInput(DOC_LIMIT_NOTICE[lastLimit]);
    return;
  }
  if (isCharacter(event) || event.key === 'Enter' || MODIFIERS.has(event.key)) return;
  refused = 0;
}

function onPointerDown(event: PointerEvent): void {
  refused = 0;
  fieldRefused.clear();
  for (const gate of gates.values()) gate.settled = null;
  if (!(event.target instanceof Node)) return;
  for (const [root, gate] of gates) if (root.contains(event.target)) lastGate = gate;
}

/** Refused keys of each field inside a body (a code or HTML block's text area, a formula's input), each its own. */
const fieldRefused = new Map<Element, { keys: number; limit: Limit }>();
/** The note a click last went to: the formula popover, outside the body, edits that note's formula. */
let lastGate: Gate | null = null;

/**
 * The rule for an edit of a field inside the body, a code or HTML block's text or a formula, adding `added` characters
 * and removing `removed`, before it is written to its payload: true when the note has no room for it. The notice then
 * says so and `field` counts one more refused key.
 */
export function refuseFieldEdit(noteDoc: Y.Doc | undefined, added: number, removed: number, field: Element | null): boolean {
  if (!noteDoc || !isSessionDoc(noteDoc) || added === 0) return false;
  const started = performance.now();
  const change: Change = { chars: added - removed, inserts: true, removes: removed > 0 };
  const held = heldCount(noteDoc, change.chars);
  const limit = limitOf(held, change);
  if (!limit) {
    if (field) fieldRefused.delete(field);
    if (nearLimit(held, change.chars)) measure(started, { refused: false, field: true, chars: held.chars, structs: held.structs });
    return false;
  }
  measure(started, { refused: limit, field: true, chars: held.chars, structs: held.structs });
  if (field) fieldRefused.set(field, { keys: (fieldRefused.get(field)?.keys ?? 0) + 1, limit });
  refuseInput(DOC_LIMIT_NOTICE[limit]);
  return true;
}

/**
 * The Backspace rule in a field, from its own capturing keydown: a Backspace at a collapsed caret while the field counts
 * refused keys removes nothing, spends one (a word or line deletion spends all) and says the sentence again; true then.
 * A key that is no character, Enter, Backspace or a modifier clears the field's count.
 */
export function fieldKeyDown(event: KeyboardEvent, field: HTMLInputElement | HTMLTextAreaElement): boolean {
  if (event.isComposing || PENDING.has(event.key)) return false;
  const counted = fieldRefused.get(field);
  if (event.key === 'Backspace') {
    if (!counted || field.selectionStart !== field.selectionEnd) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.altKey || event.ctrlKey || event.metaKey || counted.keys <= 1) fieldRefused.delete(field);
    else counted.keys -= 1;
    refuseInput(DOC_LIMIT_NOTICE[counted.limit]);
    return true;
  }
  if (!isCharacter(event) && event.key !== 'Enter' && !MODIFIERS.has(event.key)) fieldRefused.delete(field);
  return false;
}

/**
 * The formula popover's input that edits the formula's payload text (moss's FormulaPlugin writes it as the input
 * changes): a formula's expression, or a variable's name. A formula's name and a variable's value are properties of
 * its node, which the note's size does not count.
 */
export function formulaInput(target: EventTarget | null): HTMLInputElement | null {
  if (!(target instanceof HTMLInputElement)) return null;
  const popover = target.closest('[data-formula-edit-popover]');
  if (!popover) return null;
  const variable = popover.querySelector('input[aria-label="Variable value"]') !== null;
  return target.getAttribute('aria-label') === (variable ? 'Formula name' : 'Formula expression') ? target : null;
}

/** A formula input's edit, checked before the input takes it: its text less the selection it replaces. */
function onFormulaInput(event: InputEvent, input: HTMLInputElement): void {
  if (!event.inputType.startsWith('insert') || event.isComposing || !lastGate || input.readOnly) return;
  const text = event.data ?? event.dataTransfer?.getData('text/plain') ?? '';
  const selected = Math.abs((input.selectionEnd ?? 0) - (input.selectionStart ?? 0));
  if (!refuseFieldEdit(lastGate.doc, text.length, selected, input)) return;
  event.preventDefault();
  event.stopImmediatePropagation();
}

let listening = false;
function listen(): void {
  if (listening) return;
  listening = true;
  window.addEventListener('beforeinput', onBeforeInput, true);
  window.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('paste', onEdit, true);
  window.addEventListener('drop', onEdit, true);
}

const COLLAB_UNDO_MANAGER = Symbol.for('@lexical/yjs/UndoManager');

/**
 * Takes out a refused composition: every character this window wrote in the note since it started (an input method
 * writes its provisional text as it goes), as deletions only, under an origin the undo stack does not track. Never
 * another client's characters, a property or an element, with one exception: a text node this window made in the
 * composition (Lexical makes one for text composed in an empty line) goes with its characters when none is left in it,
 * as the window's editor drops a text node with no text; left in the note, it would part the editor from the note. The
 * body's undo stacks are cleared, as a rebind clears them, so an undo never pops past the emptied steps.
 */
export function takeOutComposition(editor: LexicalEditor, doc: Y.Doc, from: number): void {
  const client = doc.clientID;
  const structs = doc.store.clients.get(client) ?? [];
  const ranges: Ranges = [];
  const made: Y.Item[] = [];
  if (Y.getState(doc.store, client) > from) {
    for (let i = Math.max(0, Y.findIndexSS(structs, from)); i < structs.length; i += 1) {
      const struct = structs[i];
      if (!(struct instanceof Y.Item) || struct.deleted) continue;
      if (struct.content instanceof Y.ContentType && struct.content.type instanceof Y.Map && struct.parent instanceof Y.XmlText) {
        if (struct.id.clock >= from) made.push(struct);
        continue;
      }
      if (!(struct.content instanceof Y.ContentString)) continue;
      const start = Math.max(struct.id.clock, from);
      const end = struct.id.clock + struct.length;
      if (end > start) ranges.push([client, start, end - start]);
    }
  }
  // A text node's characters follow its property map up to the next node; one taken out whole goes with them.
  const taken = (item: Y.Item): boolean => item.id.client === client && item.id.clock >= from;
  for (const map of made) {
    let kept = false;
    for (let item = map.right; item && (item.deleted || item.content instanceof Y.ContentString); item = item.right) {
      if (!item.deleted && !taken(item)) {
        kept = true;
        break;
      }
    }
    if (!kept) ranges.push([client, map.id.clock, 1]);
  }
  if (ranges.length) applyDeletes(doc, ranges, LIMIT_ORIGIN);
  (editor as LexicalEditor & Record<symbol, { clear(): void } | undefined>)[COLLAB_UNDO_MANAGER]?.clear();
}

/** The gate for `editor` bound to `binding` (the vendored plugin's `limits` seam). */
export function bindLimitGate(editor: LexicalEditor, binding: Binding): LimitGate {
  const doc = binding.doc;
  const gate: Gate = { editor, doc, root: null, view: null, composing: null, settled: null };
  // Counted now, so no key pays for the first count.
  tallyOf(doc);
  listen();
  let root: HTMLElement | null = null;
  let ending: ReturnType<typeof setTimeout> | null = null;
  const onCompositionStart = (): void => {
    if (ending) clearTimeout(ending);
    ending = null;
    gate.composing = { from: Y.getState(doc.store, doc.clientID), refused: false };
  };
  // Lexical applies the composed text on compositionend and the input after it: the record outlives both.
  const onCompositionEnd = (): void => {
    if (ending) clearTimeout(ending);
    ending = setTimeout(() => {
      ending = null;
      gate.composing = null;
    }, 0);
  };
  const stopRoot = editor.registerRootListener((next, previous) => {
    previous?.removeEventListener('compositionstart', onCompositionStart, true);
    previous?.removeEventListener('compositionend', onCompositionEnd, true);
    if (root && gates.get(root) === gate) gates.delete(root);
    root = next;
    gate.root = next;
    if (!root) return;
    gates.set(root, gate);
    root.addEventListener('compositionstart', onCompositionStart, true);
    root.addEventListener('compositionend', onCompositionEnd, true);
  });
  const stopSettled = editor.registerCommand(SELECTION_CHANGE_COMMAND, () => {
    const settled = gate.settled;
    if (!settled) return false;
    gate.settled = null;
    const selection = $getSelection();
    return selection !== null && selection.is(settled);
  }, COMMAND_PRIORITY_NORMAL);
  /** Set back to this state; every local update until then is refused too (it was made on top of the refused one). */
  let reverting: EditorState | null = null;
  return {
    refuses({ prevEditorState, editorState, dirtyLeaves, dirtyElements, tags }) {
      if (reverting) return true;
      if (tags.has(COLLABORATION_TAG) || tags.has(SKIP_COLLAB_TAG)) return false;
      for (const tag of DIRTY_TRACKER_DERIVED_TAGS) if (tags.has(tag)) return false;
      if (dirtyLeaves.size === 0 && dirtyElements.size === 0) return false;
      if (!isSessionDoc(doc) || !editor.isEditable() || isLanding(editor)) return false;
      const started = performance.now();
      const change = changeOf(prevEditorState, editorState, dirtyLeaves, dirtyElements, (id) => {
        const payload = payloadDocsFor(doc).get(id);
        return payload ? payloadSize(payload).chars : 0;
      });
      if (change.chars <= 0 && !change.inserts) return false;
      const held = heldCount(doc, change.chars);
      const limit = limitOf(held, change);
      if (!limit) {
        refused = 0;
        if (nearLimit(held, change.chars)) measure(started, { refused: false, chars: held.chars, structs: held.structs });
        return false;
      }
      reverting = prevEditorState;
      const composition = gate.composing;
      // Out of the update listeners, before any socket message (a task): the editor goes back to the state before
      // the refused update, its selection included.
      const view = gate.view;
      queueMicrotask(() => {
        const back = reverting;
        reverting = null;
        if (back) {
          editor.setEditorState(back, { tag: SKIP_COLLAB_TAG });
          gate.settled = back.read(() => $getSelection());
        }
        if (composition) takeOutComposition(editor, doc, composition.from);
        // The refused edit scrolled its caret into view; the note goes back to where it was scrolled.
        if (view) view.scroller.scrollTop = view.top;
      });
      measure(started, { refused: limit, chars: held.chars, structs: held.structs });
      // A composition is one refused key, however many of its updates are refused.
      if (composition?.refused) refuseInput(DOC_LIMIT_NOTICE[limit]);
      else refuseKey(limit);
      if (composition) composition.refused = true;
      return true;
    },
    dispose() {
      stopRoot();
      stopSettled();
      if (ending) clearTimeout(ending);
      if (lastGate === gate) lastGate = null;
      if (root) {
        root.removeEventListener('compositionstart', onCompositionStart, true);
        root.removeEventListener('compositionend', onCompositionEnd, true);
        if (gates.get(root) === gate) gates.delete(root);
      }
      root = null;
    },
  };
}
