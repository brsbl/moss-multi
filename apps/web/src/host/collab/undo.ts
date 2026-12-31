// Seam (a) of the vendored plugin (A§10.2, A§10.8): the body's one Cmd+Z stack over the note's UndoManager, which
// tracks only this client's binding, and one UndoManager per held payload doc, which tracks this client's field
// edits (A§10.10). Cmd+Z never undoes a peer's or the server's writes. A step ends where Moss's own history (Lexical's
// HistoryPlugin) would start a new entry (T9.13), and otherwise after a pause of the capture window.
import { createEmptyHistoryState, registerHistory } from '@lexical/history';
import {
  COLLABORATION_TAG, UNDO_COMMAND, REDO_COMMAND, type EditorState, type LexicalEditor, type NodeKey,
} from 'lexical';
import type { Binding } from '@lexical/yjs';
import {
  ContentString, ContentType, Item, Map as YMap, UndoManager, XmlText, findIndexSS, getItem, isDeleted, type AbstractType, type Doc, type Transaction,
} from 'yjs';
import { keepLeanDefault } from '@moss-multi/sync/lean-defaults';
import { BodyUndo, lexicalAction, payloadDocsFor } from '@moss-multi/sync/payload-docs';

import { REGISTER_LOCAL_ORIGIN } from '@moss-multi/sync/registers';
import { UNTRACKED_TAG } from './origins.ts';
import { sheetWidthsMap } from '@moss-multi/sync/sheet-widths';
import { bindingCarets, noteCaretBefore } from './undo-caret.ts';

export const UNDO_CAPTURE_TIMEOUT_MS = 1_000;
/** The merge window of Moss's HistoryPlugin: @lexical/react's useHistory default. */
export const MOSS_HISTORY_DELAY_MS = 1_000;
/** Copy-list entries read, written or compared; tests hold a large undo to O(K log K). */
export const copyBookkeeping = { work: 0 };
/** The items and delete ranges the undo steps' text-map tidy looks at (T9.57), for its cost tests. */
export const tidyBookkeeping = { work: 0 };
type StackItem = UndoManager['undoStack'][number];

/**
 * The undo stacks bound to each note's Y.Doc: the body's (its block fields with it) and the title's. A restore clears
 * them (T9.4): their steps describe items the restore replaced, so replaying one would write text in no version.
 */
const undoStacks = new WeakMap<Doc, Set<() => void>>();

/** Registers a stack's clear for the doc's restores; returns the unregistration. */
export function registerUndoClear(doc: Doc, clear: () => void): () => void {
  const set = undoStacks.get(doc) ?? new Set<() => void>();
  undoStacks.set(doc, set);
  set.add(clear);
  return () => { set.delete(clear); };
}

/** Empties every undo and redo stack bound to the doc. */
export function clearUndoOf(doc: Doc): void {
  for (const clear of [...(undoStacks.get(doc) ?? [])]) clear();
}

/** The plugin drives it as it would the root UndoManager: undo, redo, clear, the stacks' lengths and their events. */
export function createBindingUndoManager(binding: Binding): UndoManager {
  // A setter and an attribute written in one Lexical update undo together.
  const stack = new BodyUndo(createRootUndoManager(binding), binding.editor ? lexicalAction(binding.editor) : undefined);
  if (binding.editor) {
    stepRules.set(binding, { stack, rule: lexicalStepRule(binding.editor) });
    stack.carets = bindingCarets(binding);
  }
  const unregister = registerUndoClear(binding.doc, () => stack.clear());
  const destroy = stack.destroy.bind(stack);
  stack.destroy = () => {
    unregister();
    if (stepRules.get(binding)?.stack === stack) stepRules.delete(binding);
    destroy();
  };
  const payloads = payloadDocsFor(binding.doc);
  for (const doc of payloads.docs.values()) stack.trackPayload(doc, REGISTER_LOCAL_ORIGIN, UNDO_CAPTURE_TIMEOUT_MS);
  payloads.onHold((_id, doc) => { stack.trackPayload(doc, REGISTER_LOCAL_ORIGIN, UNDO_CAPTURE_TIMEOUT_MS); });
  return stack as unknown as UndoManager;
}

/** A committed Lexical update, as an update listener receives it. */
export interface LexicalUpdate {
  prevEditorState: EditorState;
  editorState: EditorState;
  dirtyLeaves: Set<NodeKey>;
  dirtyElements: Map<NodeKey, boolean>;
  tags: Set<string>;
}

const noop = () => {};
const stepRules = new WeakMap<Binding, { stack: BodyUndo; rule: (update: LexicalUpdate) => 'push' | 'merge' | 'none' }>();

/**
 * Lexical's own history rule, imported rather than copied: registerHistory runs on a stand-in editor that hands back
 * its update listener and ignores its commands, over a history of its own. Each update it pushes for is where Moss's
 * Cmd+Z stack starts a new entry; one it merges joins the entry before it. Its stacks are dropped as they grow.
 */
function lexicalStepRule(editor: LexicalEditor): (update: LexicalUpdate) => 'push' | 'merge' | 'none' {
  const history = createEmptyHistoryState();
  let listener: ((update: LexicalUpdate) => void) | null = null;
  const standIn = {
    registerCommand: () => noop,
    registerUpdateListener: (next: (update: LexicalUpdate) => void) => { listener = next; return noop; },
    dispatchCommand: () => false,
    isComposing: () => editor.isComposing(),
  } as unknown as LexicalEditor;
  registerHistory(standIn, history, MOSS_HISTORY_DELAY_MS);
  return (update) => {
    const before = history.current;
    listener?.(update);
    const pushed = history.undoStack.length > 0 || before === null;
    history.undoStack.length = 0;
    history.redoStack.length = 0;
    if (history.current === before) return 'none';
    return pushed ? 'push' : 'merge';
  };
}

/**
 * Editors suggesting (suggest/routing.ts): their steps stay bursts within the capture window. A strike's undo and redo
 * count on the binding step its native edit makes joining the keys around it (routing's `native`, `depth`), and Moss
 * has no Suggest mode to follow.
 */
const suggesting = new WeakMap<LexicalEditor, number>();
export function keepCaptureSteps(editor: LexicalEditor): () => void {
  suggesting.set(editor, (suggesting.get(editor) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const left = (suggesting.get(editor) ?? 1) - 1;
    if (left > 0) suggesting.set(editor, left); else suggesting.delete(editor);
  };
}

/**
 * Called by the binding before it writes a local update to the note (seam a): an update Moss's history would push
 * starts a new undo step. A peer's update reaches the editor tagged as collaboration and leaves the rule as it was, so
 * typing around a peer's keystrokes stays one step, as it would alone.
 */
export function markUndoStep(binding: Binding, update: LexicalUpdate): void {
  // An untracked update is no step, so it ends none.
  if (update.tags.has(COLLABORATION_TAG) || update.tags.has(UNTRACKED_TAG)) return;
  const entry = stepRules.get(binding);
  if (!entry) return;
  // The caret a step starting with this update returns to on undo (T9.14).
  noteCaretBefore(binding, update);
  if (suggesting.has(binding.editor)) return;
  const kind = entry.rule(update);
  // A selection change merges in Lexical and writes nothing, so it holds no step open.
  if (kind === 'push' || (kind === 'merge' && (update.dirtyLeaves.size > 0 || update.dirtyElements.size > 0))) entry.stack.boundary(kind);
}

/**
 * Undo deletes only this client's items, but deleting a container deletes everything in it, and peers type into
 * containers this client created: a paragraph (Y.XmlText), and a text node's property map, which in @lexical/yjs owns
 * the characters after it up to the next embed (deleting the map left them dangling, and the binding then deleted
 * them for everyone). So undo keeps a container while it holds a peer's live characters, together with the
 * properties it was created with; only this client's own characters go. Undoing a delete restores the deleted items
 * as copies under this client's id (yjs redoItem), so a copy keeps the author of the item it restores. Yjs never
 * restores what a step both created and deleted, so a peer's characters deleted in the step that created their line
 * would come back without their paragraph or text node; those containers are restored with them.
 */
/** A text node's map: the Y.Map a run of a block's characters follows, as the binding writes it. */
const isTextMap = (item: Item): boolean => !item.deleted && item.parentSub === null && item.content instanceof ContentType
  && item.content.type instanceof YMap && (item.content.type as YMap<unknown>).get('__type') === 'text';
const propsOf = (item: Item): string => {
  const json = ((item.content as ContentType).type as YMap<unknown>).toJSON();
  return JSON.stringify(Object.keys(json).sort().map((key) => [key, json[key]]));
};
/** The transaction's delete ranges by client, sorted and merged once (its delete set is not sorted yet). */
type DeleteIndex = Map<number, { starts: number[]; ends: number[] }>;
function deleteIndex(transaction: Transaction): DeleteIndex {
  const index: DeleteIndex = new Map();
  transaction.deleteSet.clients.forEach((ranges, client) => {
    const sorted = ranges.map((range) => [range.clock, range.clock + range.len] as const).sort((a, b) => a[0] - b[0]);
    const starts: number[] = []; const ends: number[] = [];
    for (const [start, end] of sorted) {
      if (ends.length && start <= ends[ends.length - 1]!) ends[ends.length - 1] = Math.max(ends[ends.length - 1]!, end);
      else { starts.push(start); ends.push(end); }
    }
    index.set(client, { starts, ends });
  });
  return index;
}
/** Whether the transaction wrote or deleted the item. */
const changedIn = (transaction: Transaction, index: DeleteIndex, item: Item): boolean => {
  if (item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0)) return true;
  const ranges = index.get(item.id.client);
  if (!ranges) return false;
  // The first range that ends past the item's start.
  let low = 0; let high = ranges.ends.length;
  while (low < high) {
    tidyBookkeeping.work += 1;
    const mid = (low + high) >> 1;
    if (ranges.ends[mid]! <= item.id.clock) low = mid + 1; else high = mid;
  }
  return low < ranges.starts.length && ranges.starts[low]! < item.id.clock + item.length;
};
const isNew = (transaction: Transaction, item: Item): boolean => item.id.clock >= (transaction.beforeState.get(item.id.client) ?? 0);

/**
 * Run inside each undo and redo step (T9.57), on the blocks it changed, as Lexical would normalize the text nodes after
 * it: a text node's map whose characters the step emptied goes with them, and a map the step left right after a run of
 * characters with the same properties goes, so the two runs are one text node. The map may be another client's (a
 * binding gives bare text its map when its properties change), which no step of this client holds. Done in the step,
 * the stack item holds it; Lexical doing it after would write under the binding's origin and clear the other stack.
 */
function tidyTextMaps(transaction: Transaction): void {
  let index: DeleteIndex | null = null;
  const changed = (item: Item) => changedIn(transaction, index ??= deleteIndex(transaction), item);
  transaction.changed.forEach((_keys, type) => {
    // The note's root holds blocks only, never a run of characters.
    if (!(type instanceof XmlText) || type._item === null) return;
    let map: Item | null = null; let live = false; let touched = false;
    const close = () => { if (map && !live && touched && !isNew(transaction, map)) map.delete(transaction); };
    for (let item = type._start; item; item = item.right) {
      tidyBookkeeping.work += 1;
      if (item.content instanceof ContentString) {
        if (!item.deleted) live = true;
        if (changed(item)) touched = true;
        continue;
      }
      if (item.deleted) { if (changed(item)) touched = true; continue; }
      if (!item.countable) continue;
      if (isTextMap(item)) {
        if (map && live && (touched || changed(item)) && propsOf(map) === propsOf(item)) {
          item.delete(transaction);
          touched = true;
          continue;
        }
        close();
        map = item; live = false; touched = changed(item);
        continue;
      }
      close();
      map = null; live = false; touched = false;
    }
    close();
  });
}

function createRootUndoManager(binding: Binding): UndoManager {
  const { doc } = binding;
  const trackedOrigins = new Set<unknown>([binding]);
  // This client's ids: the doc's own, plus any merged in under a tracked origin.
  const own = new Set([doc.clientID]);
  const noteOwn = (transaction: Transaction) => {
    if (!trackedOrigins.has(transaction.origin)) return;
    transaction.afterState.forEach((clock, client) => { if ((transaction.beforeState.get(client) ?? 0) < clock) own.add(client); });
  };
  // Restored copies: id ranges of this client's items whose characters another client wrote, sorted by clock.
  type Copy = { clock: number; len: number; author: number };
  const copies = new Map<number, Copy[]>();
  const authorsOf = (client: number, clock: number, len: number) => {
    const known = copies.get(client);
    if (!known) return [{ clock, len, author: client }];
    // The first copy ending after `clock`.
    let low = 0; let high = known.length;
    while (low < high) {
      copyBookkeeping.work++;
      const mid = (low + high) >>> 1;
      if (known[mid]!.clock + known[mid]!.len <= clock) low = mid + 1; else high = mid;
    }
    const found: Copy[] = [];
    let at = clock;
    for (let i = low; i < known.length && known[i]!.clock < clock + len; i++) {
      copyBookkeeping.work++;
      const copy = known[i]!;
      const from = Math.max(at, copy.clock); const to = Math.min(clock + len, copy.clock + copy.len);
      if (from >= to) continue;
      if (from > at) found.push({ clock: at, len: from - at, author: client });
      found.push({ clock: from, len: to - from, author: copy.author });
      at = to;
    }
    if (at < clock + len) found.push({ clock: at, len: clock + len - at, author: client });
    return found;
  };
  const byPeer = (item: Item) => authorsOf(item.id.client, item.id.clock, item.length).some(({ author }) => !own.has(author));
  // The step being undone or redone. One undo() pops past steps that change nothing, so this follows the stack.
  let stack: StackItem[] | null = null;
  let popped: StackItem[] = [];
  const current = () => (stack ? popped[stack.length] : undefined);
  // Characters the step inserted are deleted by it whoever wrote them, so they do not keep a container.
  const doomed = (item: Item) => {
    const step = current();
    return !!step && !(item.content instanceof ContentType) && isDeleted(step.insertions, item.id);
  };
  const isPeers = (item: Item) => !item.deleted && !doomed(item) && byPeer(item);
  // Every item overlapping a delete set's ranges, read without splitting.
  const eachItem = (set: StackItem['deletions'], visit: (item: Item) => void) => set.clients.forEach((ranges, client) => {
    const structs = doc.store.clients.get(client);
    if (!structs) return;
    const end = structs.at(-1)!.id.clock + structs.at(-1)!.length;
    for (const { clock, len } of ranges) {
      if (clock >= end) continue;
      for (let i = findIndexSS(structs, clock); i < structs.length && structs[i]!.id.clock < clock + len; i++) {
        const struct = structs[i]!;
        if (struct instanceof Item) visit(struct);
      }
    }
  });
  // Each deleted item a step restored points (`redone`) at its copy; the copy keeps the original's author.
  const rememberCopies = (step: StackItem) => {
    const found = new Map<number, Copy[]>();
    eachItem(step.deletions, original => {
      const { redone } = original;
      if (!redone) return;
      for (const part of authorsOf(original.id.client, original.id.clock, original.length)) {
        if (part.author === redone.client) continue;
        let group = found.get(redone.client);
        if (!group) found.set(redone.client, group = []);
        group.push({ ...part, clock: redone.clock + part.clock - original.id.clock });
      }
    });
    for (const [client, group] of found) {
      group.sort((a, b) => { copyBookkeeping.work++; return a.clock - b.clock; });
      const known = copies.get(client);
      if (!known) { copies.set(client, group); continue; }
      const last = known.at(-1)!;
      // Copies take fresh clocks, so a step's copies usually follow the earlier ones; otherwise merge the two.
      if (last.clock + last.len <= group[0]!.clock) {
        for (const copy of group) { copyBookkeeping.work++; known.push(copy); }
        continue;
      }
      const merged: Copy[] = [];
      let i = 0; let j = 0;
      while (i < known.length || j < group.length) {
        copyBookkeeping.work++;
        merged.push(j >= group.length || (i < known.length && known[i]!.clock <= group[j]!.clock) ? known[i++]! : group[j++]!);
      }
      copies.set(client, merged);
    }
  };
  // The containers a step created, as they are now: undoing a delete replaced some of them with restored copies.
  const createdBy = (step: StackItem) => {
    const created = new Set<Item>();
    eachItem(step.insertions, item => {
      if (!(item.content instanceof ContentType)) return;
      let current = item;
      while (current.redone) current = getItem(doc.store, current.redone) as Item;
      created.add(current);
    });
    return created;
  };
  const holdsNested = (item: Item | null): boolean =>
    !!item && !item.deleted && item.content instanceof ContentType && holdsPeers(item.content.type as AbstractType<unknown>);
  // A peer's live item in the sequence, or in a nested type at any depth (a property value is not content).
  const holdsPeers = (type: AbstractType<unknown>): boolean => {
    for (let item = type._start; item; item = item.right) if (isPeers(item) || holdsNested(item)) return true;
    for (const item of type._map.values()) if (holdsNested(item)) return true;
    return false;
  };
  // Kept while it holds a peer's live characters, whoever wrote the container: redoing a delete of a peer's restored
  // line removes only what the step restored, not what the peer typed into it since.
  const keeps = (item: Item): boolean => {
    if (item.deleted || !(item.content instanceof ContentType)) return false;
    const type = item.content.type as AbstractType<unknown>;
    if (item.parent instanceof XmlText && item.parentSub === null && type instanceof YMap) {
      for (let next = item.right; next; next = next.right) {
        if (next.deleted) continue;
        if (!(next.content instanceof ContentString)) return false;
        if (isPeers(next)) return true;
      }
      return false;
    }
    return holdsPeers(type);
  };
  const prepared = new Map<StackItem, Set<Item>>();
  // Yjs restores a step's deletions before it filters its insertions, so authorship of the copies is known first.
  const prepare = (step: StackItem) => {
    let created = prepared.get(step);
    if (!created) { rememberCopies(step); created = createdBy(step); prepared.set(step, created); }
    return created;
  };
  const deleteFilter = (item: Item): boolean => {
    const step = current();
    const created = step ? prepare(step) : null;
    if (item.parentSub === null) return !keeps(item);
    // A property goes with its container: kept while the container the step created is kept.
    const owner = (item.parent as AbstractType<unknown>)._item;
    if (owner && created?.has(owner)) return !keeps(owner);
    // A first assignment goes: the key was absent before the step (a lean doc's property at its default, A§10.11, or an
    // optional one such as a callout's level). Yjs links a key's next value after its tombstones, so a value undone
    // earlier, or a peer's concurrent value, proves nothing: the step replaced a value only if it deleted one it did
    // not write itself. A lean default takes its place, so a client on the earlier binding reads no empty key.
    let replaced = false;
    for (let left = item.left; left && step && !replaced; left = left.left) {
      replaced = isDeleted(step.deletions, left.id) && !isDeleted(step.insertions, left.id);
    }
    if (!replaced) { keepLeanDefault(binding, item); return true; }
    // Yjs has already restored the value the step replaced, where it could. When a peer rewrote the key meanwhile it
    // cannot, and deleting the step's value would leave the key empty: Lexical hands every peer `undefined` for a
    // property its node never allows to be unset (a formula's `__commentIds`, which Lexical rewrites on every clone).
    return (item.parent as AbstractType<unknown>)._map.get(item.parentSub) !== item;
  };
  // Run as yjs pops a step, before it restores the step's deletions. A peer's deleted item needs the containers it
  // sat in and, for characters, the text node's property map in front of them, with their latest properties. Those
  // the step created and deleted leave its insertions, so yjs restores them along with the peer's item.
  const restoreStructure = (step: StackItem) => {
    const { insertions } = step;
    const restore = new Set<Item>();
    const need = (item: Item | null) => {
      if (!item || restore.has(item) || !item.deleted || !(item.content instanceof ContentType) || !isDeleted(insertions, item.id)) return;
      restore.add(item);
      for (const value of (item.content.type as AbstractType<unknown>)._map.values()) if (isDeleted(insertions, value.id)) restore.add(value);
      need((item.parent as AbstractType<unknown>)._item);
    };
    eachItem(step.deletions, item => {
      if (item.parentSub !== null || isDeleted(insertions, item.id) || !byPeer(item)) return;
      need((item.parent as AbstractType<unknown>)._item);
      if (!(item.content instanceof ContentString)) return;
      let left = item.left;
      while (left?.content instanceof ContentString) left = left.left;
      if (left?.content instanceof ContentType && left.content.type instanceof YMap) need(left);
    });
    for (const item of restore) {
      const ranges = insertions.clients.get(item.id.client);
      if (!ranges) continue;
      const from = item.id.clock; const to = from + item.length;
      const kept = ranges.flatMap(range => {
        const end = range.clock + range.len;
        if (end <= from || range.clock >= to) return [range];
        return [{ clock: range.clock, len: from - range.clock }, { clock: to, len: end - to }].filter(part => part.len > 0);
      });
      if (kept.length) insertions.clients.set(item.id.client, kept as typeof ranges); else insertions.clients.delete(item.id.client);
    }
  };
  // A Sheet's shared column widths (docs/design/sheet-page.md) undo with the body: a resize is a step.
  const undo = new UndoManager([binding.root.getSharedType(), sheetWidthsMap(doc)], {
    trackedOrigins,
    captureTimeout: UNDO_CAPTURE_TIMEOUT_MS,
    deleteFilter,
  });
  (undo as UndoManager & { _tidy?: (transaction: Transaction) => void })._tidy = tidyTextMaps;
  const following = (read: () => StackItem[], run: () => StackItem | null) => () => {
    const steps = stack = read(); popped = stack.slice();
    steps.pop = () => { const step = Array.prototype.pop.call(steps) as StackItem | undefined; if (step) restoreStructure(step); return step; };
    try { return run(); } finally {
      Reflect.deleteProperty(steps, 'pop');
      for (const step of popped.slice(steps.length)) prepare(step);
      stack = null; popped = []; prepared.clear();
    }
  };
  undo.undo = following(() => undo.undoStack, undo.undo.bind(undo));
  undo.redo = following(() => undo.redoStack, undo.redo.bind(undo));
  doc.on('afterTransaction', noteOwn);
  const destroy = undo.destroy.bind(undo);
  undo.destroy = () => { doc.off('afterTransaction', noteOwn); destroy(); };
  return undo;
}

let focusedBody: LexicalEditor | null = null;
export function trackUndoFocus(editor: LexicalEditor): () => void {
  const focus = () => { focusedBody = editor; };
  const stop = editor.registerRootListener((root, previous) => {
    previous?.removeEventListener('focusin', focus);
    root?.addEventListener('focusin', focus);
  });
  return () => { stop(); if (focusedBody === editor) focusedBody = null; };
}
export function undoFromEmptyPrompt(event: { key: string; metaKey: boolean; ctrlKey: boolean; shiftKey: boolean; altKey: boolean; preventDefault(): void; stopPropagation(): void }): void {
  if (!(event.metaKey || event.ctrlKey) || event.altKey || event.key.toLowerCase() !== 'z' || !focusedBody?.isEditable()) return;
  event.preventDefault(); event.stopPropagation();
  focusedBody.dispatchCommand(event.shiftKey ? REDO_COMMAND : UNDO_COMMAND, undefined);
}
