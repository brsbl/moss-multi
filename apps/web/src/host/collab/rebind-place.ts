// A refused write (close code 4409) discards this window's Y.Doc and binds the note afresh (A§10.6). The body is
// closed meanwhile, which takes the keyboard out of it. This keeps the person's place across that rebind (T9.58d):
// the caret as every place it could go back to, nearest first, and the keys typed until it is back, which are never
// typed back by the product: they are offered back with the text the refused session had not saved.
import {
  $getNodeByKey, $getRoot, $getSelection, $isDecoratorNode, $isElementNode, $isRangeSelection, $isRootNode, $isTextNode, SKIP_SCROLL_INTO_VIEW_TAG,
  type LexicalEditor, type LexicalNode,
} from 'lexical';
import * as Y from 'yjs';
import type { Binding } from '@lexical/yjs';
import type { NodeKey } from 'lexical';
import { bindingOf } from './binding-registry.ts';

// Lexical nodes to Yjs items through the bound editor's binding (@lexical/yjs V1): a text node is its property map
// embedded in the parent's XmlText followed by its characters; an element is its own XmlText; a decorator an XmlElement.
// (From m5 these are suggest/chars.ts.)
interface CollabLike {
  _key: NodeKey;
  _map?: Y.Map<unknown>;
  _text?: string;
  _xmlText?: Y.XmlText;
  _xmlElem?: Y.XmlElement;
}

const collabOf = (binding: Binding, key: NodeKey): CollabLike | undefined => binding.collabNodeMap.get(key) as unknown as CollabLike | undefined;

/** The ids of a text node's characters, in order; null when the binding holds no text node for `key`. */
function textIds(binding: Binding, key: NodeKey): Y.ID[] | null {
  const collab = collabOf(binding, key);
  if (!collab || typeof collab._text !== 'string' || !(collab._map instanceof Y.Map)) return null;
  const start = collab._map._item;
  if (!start) return null;
  const ids: Y.ID[] = [];
  for (let item = start.right; item; item = item.right) {
    if (item.deleted) continue;
    if (item.content instanceof Y.ContentString) {
      for (let i = 0; i < item.length; i += 1) ids.push(Y.createID(item.id.client, item.id.clock + i));
      continue;
    }
    if (item.content instanceof Y.ContentFormat) continue;
    break;
  }
  return ids.length === collab._text.length ? ids : null;
}

/** The Yjs item behind an element or decorator node. */
function sharedItem(binding: Binding, key: NodeKey): Y.Item | null {
  const collab = collabOf(binding, key);
  return (collab?._xmlText ?? collab?._xmlElem ?? collab?._map)?._item ?? null;
}

const idKey = (id: { client: number; clock: number }): string => `${id.client}:${id.clock}`;

/** Every text character by id, plus each element's item id (offset -1). O(text). */
function charIndex(binding: Binding): Map<string, { key: NodeKey; offset: number }> {
  const index = new Map<string, { key: NodeKey; offset: number }>();
  for (const [key, collab] of binding.collabNodeMap as unknown as Map<NodeKey, CollabLike>) {
    if (typeof collab._text === 'string') {
      const ids = textIds(binding, key);
      if (collab._map?._item) index.set(idKey(collab._map._item.id), { key, offset: 0 });
      if (ids) ids.forEach((id, offset) => index.set(idKey(id), { key, offset }));
      continue;
    }
    const item = (collab._xmlText ?? collab._xmlElem)?._item;
    if (item) index.set(idKey(item.id), { key, offset: -1 });
  }
  return index;
}

/** One place the caret can go back to: after a character, or at the start or the end of a block. */
export interface PlaceMark {
  client: number;
  clock: number;
  at: 'after' | 'start' | 'end';
}

/**
 * The walk goes back to the start of the note, at most this many places (more than a note can hold blocks). It does
 * not stop at places the server is known to hold: a rolled-back paste's landed part was acknowledged and is deleted
 * in the fresh note all the same (observed: with a stop after eight acknowledged places the caret went to the start
 * of the note), and another writer may have deleted any of them.
 */
const MOST = 200_000;

/**
 * The caret as the places before it in document order, nearest first: the characters before it in its text, the
 * blocks before it by their ends, each block around it by its start, and so on up to the start of the note. The fresh
 * binding holds every saved one of them, so the first it holds is the nearest place the note still has.
 */
export function capturePlace(editor: LexicalEditor): PlaceMark[] | null {
  const binding = bindingOf(editor);
  if (!binding) return null;
  return editor.getEditorState().read(() => {
    const selection = $getSelection();
    if (!$isRangeSelection(selection)) return null;
    const marks: PlaceMark[] = [];
    const full = () => marks.length >= MOST;
    const push = (id: { client: number; clock: number }, at: PlaceMark['at']) => {
      marks.push({ client: id.client, clock: id.clock, at });
    };
    const chars = (key: string, upTo: number) => {
      const ids = textIds(binding, key);
      if (!ids) return;
      for (let i = Math.min(upTo, ids.length) - 1; i >= 0 && !full(); i -= 1) push(ids[i], 'after');
    };
    /** A node that lies wholly before the caret: its characters, or its end. */
    const whole = (node: LexicalNode) => {
      if ($isTextNode(node)) {
        chars(node.getKey(), Number.MAX_SAFE_INTEGER);
        return;
      }
      // A line break has no place of its own to go back to.
      const item = $isElementNode(node) || $isDecoratorNode(node) ? sharedItem(binding, node.getKey()) : null;
      if (item) push(item.id, 'end');
    };
    const point = selection.focus;
    let node: LexicalNode = point.getNode();
    x958debug.capture = { type: point.type, offset: point.offset, node: node.getType(), parent: node.getParent()?.getType() ?? null, ids: point.type === 'text' ? (textIds(binding, point.key)?.length ?? null) : null, text: point.type === 'text' ? node.getTextContentSize() : null };
    if (point.type === 'text') chars(point.key, point.offset);
    else if ($isElementNode(node)) {
      const children = node.getChildren();
      for (let i = Math.min(point.offset, children.length) - 1; i >= 0 && !full(); i -= 1) whole(children[i]);
      const item = $isRootNode(node) ? null : sharedItem(binding, node.getKey());
      if (item && !full()) push(item.id, 'start');
    }
    while (!full() && !$isRootNode(node)) {
      for (let before = node.getPreviousSibling(); before && !full(); before = before.getPreviousSibling()) whole(before);
      const parent: LexicalNode | null = node.getParent();
      if (!parent || $isRootNode(parent)) break;
      const item = sharedItem(binding, parent.getKey());
      if (item && !full()) push(item.id, 'start');
      node = parent;
    }
    return marks;
  });
}

/** Throwaway: what the last capture and restore did, for the probe to print. */
export const x958debug: Record<string, unknown> = {};

/** Whether `doc` holds the item, undeleted. */
export function holds(doc: Y.Doc, id: { client: number; clock: number }): boolean {
  if (Y.getState(doc.store, id.client) <= id.clock) return false;
  const structs = doc.store.clients.get(id.client);
  if (!structs) return false;
  const struct = structs[Y.findIndexSS(structs, id.clock)];
  return struct instanceof Y.Item && !struct.deleted;
}

/** The first of `marks` the fresh note holds; null when it holds none (the caret then goes to the start of the note). */
export const choosePlace = (doc: Y.Doc, marks: readonly PlaceMark[]): PlaceMark | null => marks.find((mark) => holds(doc, mark)) ?? null;

/**
 * Puts the caret at `mark` (the start of the note for null) and gives the body the focus; false while the root cannot
 * take it or the editor does not hold the mark yet. The caret is set first, in an update of its own that commits at
 * once: the binding then records it as this window's cursor, so the next remote change keeps it (@lexical/yjs puts the
 * local selection back from that record after every remote change), and the focus that follows finds the caret
 * already in place instead of leaving one at the top of the note. `scroll` false: the pane keeps its scroll (a
 * rolled-back paste).
 */
export function restorePlace(editor: LexicalEditor, mark: PlaceMark | null, scroll: boolean): boolean {
  const root = editor.getRootElement();
  const binding = bindingOf(editor);
  if (!root || !binding || !editor.isEditable() || !root.isContentEditable) return false;
  const place = mark ? charIndex(binding).get(idKey(mark)) : null;
  x958debug.restore = { mark: mark ? `${mark.client}:${mark.clock}:${mark.at}` : null, place: place ? `${place.key}:${place.offset}` : null };
  if (mark && !place) return false;
  editor.update(() => {
    if (!mark || !place) {
      $getRoot().selectStart();
      return;
    }
    const node = $getNodeByKey(place.key);
    x958debug.node = node ? node.getType() : null;
    if (!node) return;
    if (place.offset < 0 || mark.at !== 'after') {
      if ($isElementNode(node)) {
        if (mark.at === 'end') node.selectEnd();
        else node.selectStart();
      } else node.selectNext(0, 0);
      return;
    }
    if (!$isTextNode(node)) return;
    const offset = Math.min(place.offset + 1, node.getTextContentSize());
    node.select(offset, offset);
  }, { discrete: true, tag: SKIP_SCROLL_INTO_VIEW_TAG });
  root.focus({ preventScroll: true });
  writeDomCaret(editor, root);
  if (scroll) {
    const anchor = root.ownerDocument.getSelection()?.anchorNode ?? null;
    const element = anchor instanceof Element ? anchor : anchor?.parentElement;
    if (element && root.contains(element)) element.scrollIntoView({ block: 'nearest' });
  }
  return true;
}

/**
 * Scrolls the note to `mark` without taking the focus or setting a caret (T9.63: keys are held, and a selection in the
 * body would let WebKit type there); false while the editor does not hold the mark yet.
 */
export function revealPlace(editor: LexicalEditor, mark: PlaceMark | null): boolean {
  const root = editor.getRootElement();
  const binding = bindingOf(editor);
  if (!root || !binding) return false;
  if (!mark) return true;
  const place = charIndex(binding).get(idKey(mark));
  if (!place) return false;
  const element = editor.getElementByKey(place.key);
  if (element && root.contains(element)) element.scrollIntoView({ block: 'nearest' });
  return true;
}

/**
 * Writes the editor's caret into the DOM when the commit did not: an update still pending in the same tick shares its
 * tags with this one, and the pane's own layout restore carries skip-dom-selection (observed: the caret was set in the
 * editor, never written, and the focus left one at the top of the note, which the editor then read back).
 */
function writeDomCaret(editor: LexicalEditor, root: HTMLElement): void {
  const point = editor.getEditorState().read(() => {
    const selection = $getSelection();
    return $isRangeSelection(selection) ? { key: selection.anchor.key, offset: selection.anchor.offset, type: selection.anchor.type } : null;
  });
  const element = point ? editor.getElementByKey(point.key) : null;
  const domSelection = root.ownerDocument.getSelection();
  if (!point || !element || !domSelection) return;
  let node: Node = element;
  let offset = Math.min(point.offset, element.childNodes.length);
  if (point.type === 'text') {
    const text = root.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode();
    if (!text) return;
    node = text;
    offset = Math.min(point.offset, text.textContent?.length ?? 0);
  }
  x958debug.dom = { wrote: !(domSelection.anchorNode === node && domSelection.anchorOffset === offset), was: `${domSelection.anchorNode?.nodeName}:${domSelection.anchorOffset}`, to: `${node.nodeName}:${offset}` };
  if (domSelection.isCollapsed && domSelection.anchorNode === node && domSelection.anchorOffset === offset) return;
  domSelection.setBaseAndExtent(node, offset, node, offset);
}

/** Text the refused session wrote and no acknowledgement covered; `block`: a new block began here. */
export interface PendingText {
  client: number;
  clock: number;
  text: string;
  block: boolean;
}

/** What of `runs` the fresh note does not hold (all of it for null), as blocks of text in the order written. */
export function unsavedBlocks(runs: readonly PendingText[], fresh: Y.Doc | null): string[] {
  const blocks: string[] = [];
  let current = '';
  for (const run of runs) {
    if (run.block) {
      if (current) blocks.push(current);
      current = '';
      continue;
    }
    const from = fresh ? Math.max(0, Y.getState(fresh.store, run.client) - run.clock) : 0;
    if (from < run.text.length) current += run.text.slice(from);
  }
  if (current) blocks.push(current);
  return blocks;
}

/** A text key: a character, Enter or Backspace, with no Cmd, Ctrl or Alt and outside a composition. */
function textKey(event: KeyboardEvent): string | null {
  if (event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return null;
  const { key } = event;
  return key === 'Enter' || key === 'Backspace' || [...key].length === 1 ? key : null;
}

/** The held keys as text: Enter is a new line, and a Backspace takes back the held character before it. */
export function heldText(keys: readonly string[]): string {
  let out = '';
  for (const key of keys) {
    if (key === 'Enter') out += '\n';
    else if (key === 'Backspace') out = [...out].slice(0, -1).join('');
    else out += key;
  }
  return out;
}

export interface KeyHold {
  readonly keys: string[];
  /** Stops holding; idempotent. */
  stop(): void;
}

/**
 * Holds the text keys typed while the keyboard is nowhere (the page itself has the focus, or `closed` says the
 * focused element is this pane's own closed field), until `stop` or until anything takes the focus, which calls
 * `ended`. A key typed into a field, a dialog or another pane is theirs and is not touched.
 */
export function holdKeys(doc: Document, closed: (element: Element) => boolean, ended: () => void): KeyHold {
  const keys: string[] = [];
  const view = doc.defaultView;
  let on = true;
  const onKey = (event: KeyboardEvent): void => {
    const key = textKey(event);
    const focused = doc.activeElement;
    if (key === null || (focused && focused !== doc.body && !closed(focused))) return;
    keys.push(key);
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  const stop = (): void => {
    if (!on) return;
    on = false;
    view?.removeEventListener('keydown', onKey, true);
    view?.removeEventListener('focusin', onFocus, true);
  };
  function onFocus(): void {
    if (!on) return;
    stop();
    ended();
  }
  view?.addEventListener('keydown', onKey, true);
  view?.addEventListener('focusin', onFocus, true);
  return { keys, stop };
}
