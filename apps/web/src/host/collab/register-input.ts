import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from 'react';
import { COLLABORATION_TAG, REDO_COMMAND, UNDO_COMMAND, type Klass, type LexicalEditor, type LexicalNode } from 'lexical';
import * as Y from 'yjs';
import {
  mapRegisterWritable, onRegisterChange, payloadTextOf, registerDoc, registerPayloads, registerState, REGISTER_LOCAL_ORIGIN, writeRegisterEdit,
} from '@moss-multi/sync/registers';
import { payloadText } from '@moss-multi/sync/payload-docs';
import { applyOps, diffText, mapOffset, rebaseOps, type Delta } from '@moss-multi/core/text-diff';
import { refuseInput } from '../refusal.ts';
import { deltaOps } from './formula-merge.ts';
import { fieldKeyDown, refuseFieldEdit } from './limit-gate.ts';

type Input = HTMLInputElement | HTMLTextAreaElement;
/** The payload text behind a node: its own payload doc's (A§10.10), held now. */
export { payloadTextOf as nodeRegister } from '@moss-multi/sync/registers';

/** Shown when a peer removes the block whose field is open (or a server dedupe drops its copy). */
export const FIELD_REMOVED = 'The block you were editing was removed.';

interface OpenField { start: number; end: number; claimed: boolean }
/** The open field of each payload, so a field survives its node being recreated (a V1 move). */
const openFields = new WeakMap<LexicalEditor, Map<string, OpenField>>();
/** Selections a recreated node's field restores, by node key. */
const resumed = new WeakMap<LexicalEditor, Map<string, OpenField>>();

/**
 * Whether node `key` opens its field at mount: the field on its payload was open when the node holding it was
 * recreated, as a peer's move does. Called once from the view's initial state.
 */
export function resumeField(editor: LexicalEditor, key: string): boolean {
  const id = registerState(editor, key)?.id;
  const open = id ? openFields.get(editor)?.get(id) : undefined;
  if (!open || open.claimed) return false;
  open.claimed = true;
  let byKey = resumed.get(editor);
  if (!byKey) resumed.set(editor, (byKey = new Map()));
  byKey.set(key, open);
  return true;
}

function useRegisterState(editor: LexicalEditor, key: string): { id: string | undefined; ready: boolean } {
  const subscribe = useCallback((notify: () => void) => {
    const stopUpdates = editor.registerUpdateListener(notify);
    const stopChanges = onRegisterChange(editor, notify);
    return () => { stopUpdates(); stopChanges(); };
  }, [editor]);
  const read = () => {
    const state = registerState(editor, key);
    return state ? `${state.ready ? 1 : 0}${state.id}` : '';
  };
  const snapshot = useSyncExternalStore(subscribe, read, read);
  return { id: snapshot.slice(1) || undefined, ready: snapshot.startsWith('1') };
}

/** Whether node `key`'s field may take input: always off a bound note, else once its payload has arrived. */
export function useRegisterWritable(editor: LexicalEditor, key: string): boolean {
  const { ready } = useRegisterState(editor, key);
  return !registerDoc(editor) || ready;
}

/** Whether a chart's or canvas's controls may write: off a bound note, a new block, or once its payload arrived. */
export function useMapRegisterWritable(editor: LexicalEditor, key: string): boolean {
  const subscribe = useCallback((notify: () => void) => {
    const stopUpdates = editor.registerUpdateListener(notify);
    const stopChanges = onRegisterChange(editor, notify);
    return () => { stopUpdates(); stopChanges(); };
  }, [editor]);
  const read = () => mapRegisterWritable(editor, key);
  return useSyncExternalStore(subscribe, read, read);
}

/**
 * Moss keeps its field and keyboard behavior; on a bound note the field edits its node's payload, resolved by id on
 * every write and every change of id. Each input is written as the edit it made against the payload as it is now
 * (`writeRegisterEdit`), never as the field's whole value. Returns the text to show, the writer, and whether the field
 * may take input: until its payload has arrived it shows the node's render cache, read-only.
 */
export function useRegisterDraft(
  editor: LexicalEditor, key: string, initial: string,
  element: RefObject<HTMLTextAreaElement | null>, editing: boolean,
): [string, (text: string) => void, boolean] {
  const [value, display] = useState(initial);
  const bound = !!registerDoc(editor);
  const { id, ready } = useRegisterState(editor, key);
  const live = bound && ready && !!id;
  // The text the field shows: the payload's as of its last change, or the cache while it is not live.
  const painted = useRef(initial);
  const composing = useRef<{ doc: Y.Doc } | null>(null);
  const write = useCallback((next: string) => {
    if (!registerDoc(editor)) { display(next); return; }
    if (!editor.isEditable()) return;
    const draft = composing.current;
    if (draft) {
      const text = payloadText(draft.doc);
      draft.doc.transact(() => text.applyDelta(diffText(text.toString(), next)), REGISTER_LOCAL_ORIGIN);
      display(next);
      return;
    }
    const input = element.current;
    // An edit the note has no room for is refused in the field (T9.63): it shows what it showed, its caret kept.
    if (refuseFieldEdit(registerDoc(editor), ...sizeOf(painted.current, next), input)) {
      if (input && input.value !== painted.current) repaint(input, painted.current, diffText(input.value, painted.current));
      return;
    }
    const focused = !!input && input.value === next && input.ownerDocument.activeElement === input;
    const caret = focused ? input.selectionEnd ?? undefined : undefined;
    const result = writeRegisterEdit(editor, key, painted.current, next, caret);
    if (result === null) {
      // Not live: the field keeps what it showed.
      if (input && input.value !== painted.current) repaint(input, painted.current, null);
      return;
    }
    painted.current = result;
    if (input && input.value !== result) repaint(input, result, diffText(input.value, result));
    display(result);
  }, [editor, key, element]);
  useLayoutEffect(() => {
    if (!bound) return;
    const input = element.current;
    if (!live) {
      painted.current = initial;
      if (input && input.value !== initial) repaint(input, initial, null);
      display(initial);
      return;
    }
    const text = payloadTextOf(editor, key);
    if (!text) return;
    const show = (delta: Y.YTextEvent['delta'] | null) => {
      const next = text.toString();
      painted.current = next;
      const field = element.current;
      if (field && field.value !== next) repaint(field, next, delta ?? diffText(field.value, next));
      display(next);
    };
    // The payload replaces what the field showed before it arrived: a caret at the end of that stays at the end.
    const field = element.current;
    const atEnd = !!field && field.ownerDocument.activeElement === field && field.selectionStart === field.value.length && field.selectionEnd === field.value.length;
    show(null);
    if (field && atEnd) field.setSelectionRange(field.value.length, field.value.length);
    const changed = (event: Y.YTextEvent, transaction: Y.Transaction) => {
      if (composing.current) return;
      // A local edit is already in the field; a rebased one is repainted by its difference.
      show(transaction.origin === REGISTER_LOCAL_ORIGIN ? null : event.delta);
    };
    text.observe(changed);
    return () => { text.unobserve(changed); };
    // The cache shows only while the field is not live, so a cache change matters only then.
  }, [editor, key, element, bound, live, id, live ? '' : initial]);
  useLayoutEffect(() => {
    const input = element.current;
    const text = live ? payloadTextOf(editor, key) : undefined;
    const doc = text?.doc;
    if (!editing || !input || !doc || !text) return;
    const payloadId = registerState(editor, key)?.id;
    const keyboard = (event: KeyboardEvent) => {
      if (fieldKeyDown(event, input)) return;
      const key = event.key.toLowerCase();
      if (!(event.metaKey || event.ctrlKey) || event.altKey || (key !== 'z' && key !== 'y')) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (editor.isEditable() && !composing.current) editor.dispatchCommand(event.shiftKey || key === 'y' ? REDO_COMMAND : UNDO_COMMAND, undefined);
    };
    const start = () => {
      if (!editor.isEditable()) return;
      const draft = new Y.Doc(); Y.applyUpdate(draft, Y.encodeStateAsUpdate(doc));
      composing.current = { doc: draft };
    };
    const end = () => {
      const draft = composing.current;
      if (!draft) return;
      write(input.value);
      if (editor.isEditable()) {
        // The composition merges with what arrived meanwhile, then lands as an edit under the bound doc's own client:
        // the draft's client is unleased in Suggest mode, where the payload doc is the fork's.
        const merged = composedText(doc, draft.doc);
        // The composition is in the draft until now, so a refused one was never sent: the field shows the payload again.
        if (merged !== text.toString() && !refuseFieldEdit(registerDoc(editor), ...sizeOf(text.toString(), merged), input)) {
          doc.transact(() => text.applyDelta(diffText(text.toString(), merged)), REGISTER_LOCAL_ORIGIN);
        }
      }
      composing.current = null;
      draft.doc.destroy();
      const next = text.toString(); painted.current = next; repaint(input, next, diffText(input.value, next)); display(next);
    };
    input.addEventListener('keydown', keyboard, true);
    input.addEventListener('compositionstart', start);
    input.addEventListener('compositionend', end);
    return () => {
      input.removeEventListener('keydown', keyboard, true);
      input.removeEventListener('compositionstart', start);
      input.removeEventListener('compositionend', end);
      // Unmounted mid-composition (a peer's move recreates the node): the preedit goes to the payload, which the field
      // that follows it shows. compositionend has already applied and cleared a finished one.
      const draft = composing.current;
      composing.current = null;
      if (!draft) return;
      const target = (payloadId && registerPayloads(editor)?.get(payloadId)) || doc;
      if (editor.isEditable()) {
        // As at compositionend: merged with what arrived, then written under the target doc's own client.
        Y.applyUpdate(draft.doc, Y.encodeStateAsUpdate(target, Y.encodeStateVector(draft.doc)));
        const merged = payloadText(draft.doc).toString();
        const targetText = payloadText(target);
        if (merged !== targetText.toString()) {
          target.transact(() => targetText.applyDelta(diffText(targetText.toString(), merged)), REGISTER_LOCAL_ORIGIN);
        }
      }
      draft.doc.destroy();
    };
  }, [editor, key, element, editing, write, live]);
  useOpenField(editor, key, id, element, editing && bound);
  return [value, write, !bound || live];
}

/**
 * Remembers an open field by payload id. A recreated node with the same id (a peer's move) reopens it with its
 * selection; a node removed with nothing recreating its id closes it with a notice.
 */
function useOpenField(editor: LexicalEditor, key: string, id: string | undefined, element: RefObject<HTMLTextAreaElement | null>, open: boolean): void {
  useEffect(() => {
    const input = element.current;
    if (!open || !id || !input) return;
    let fields = openFields.get(editor);
    if (!fields) openFields.set(editor, (fields = new Map()));
    const restore = resumed.get(editor)?.get(key);
    resumed.get(editor)?.delete(key);
    const field: OpenField = { start: restore?.start ?? input.selectionStart, end: restore?.end ?? input.selectionEnd, claimed: false };
    fields.set(id, field);
    // After the view's own focus effect, which puts the caret at the end.
    if (restore) queueMicrotask(() => { input.focus(); input.setSelectionRange(field.start, field.end); });
    const track = () => { field.start = input.selectionStart; field.end = input.selectionEnd; };
    const events = ['select', 'input', 'keyup', 'mouseup'] as const;
    for (const name of events) input.addEventListener(name, track);
    // Whether the update that removed the node was a peer's; the user's own removal (an undo) needs no notice. Mutation
    // listeners run before the decorator re-render that unmounts this field.
    let byPeer = false;
    const klass = editor.getEditorState()._nodeMap.get(key)?.constructor as Klass<LexicalNode> | undefined;
    const stopUpdates = klass ? editor.registerMutationListener(klass, (mutations, { updateTags }) => {
      if (mutations.get(key) === 'destroyed') byPeer = updateTags.has(COLLABORATION_TAG);
    }, { skipInitialization: true }) : () => {};
    return () => {
      stopUpdates();
      for (const name of events) input.removeEventListener(name, track);
      const removed = editor.getRootElement() !== null && !editor.getEditorState()._nodeMap.has(key);
      if (!removed || field.claimed || !byPeer) {
        if (fields.get(id) === field && !field.claimed) fields.delete(id);
        return;
      }
      // The node is gone; a node recreated with this id in the same commit has claimed the field already.
      setTimeout(() => {
        if (fields.get(id) !== field || field.claimed) return;
        fields.delete(id);
        refuseInput(FIELD_REMOVED);
      }, 0);
    };
  }, [editor, key, id, element, open]);
}

/**
 * Follows an open field that lives outside its node's view (the formula popover) by payload id: when an update destroys
 * node `key` and another node now holds its payload (a peer's move recreates it), `moved` gets that node's key; when
 * none does and the update was a peer's, `removed` closes the field and the notice says why.
 */
export function useFollowRegister(editor: LexicalEditor, key: string | null, moved: (key: string) => void, removed: () => void): void {
  const handlers = useRef({ moved, removed });
  handlers.current = { moved, removed };
  useEffect(() => {
    const id = key && registerDoc(editor) ? registerState(editor, key)?.id : undefined;
    const klass = key ? editor.getEditorState()._nodeMap.get(key)?.constructor as Klass<LexicalNode> | undefined : undefined;
    if (!key || !id || !klass) return;
    return editor.registerMutationListener(klass, (mutations, { updateTags }) => {
      if (mutations.get(key) !== 'destroyed') return;
      for (const [next, node] of editor.getEditorState()._nodeMap) {
        if ((node as { __regId?: string }).__regId === id) { handlers.current.moved(next); return; }
      }
      if (!updateTags.has(COLLABORATION_TAG)) return;
      handlers.current.removed();
      refuseInput(FIELD_REMOVED);
    }, { skipInitialization: true });
  }, [editor, key]);
}

/**
 * A peer's change to a field's payload, `base` to `next` (`change`, the change itself, when known), merged into what
 * the field shows, which may hold text it has not written (an unfinished formula): the field keeps its own characters
 * and its caret. Returns the merged text.
 */
export function mergeIntoField(input: Input | null, base: string, next: string, change?: Delta): string {
  if (!input) return next;
  const delta = rebaseOps(base, deltaOps(change, base, next) ?? diffText(base, next), input.value);
  const merged = applyOps(input.value, delta);
  repaint(input, merged, delta);
  return merged;
}

/** The text a field's composition leaves in its payload `doc`: the composition's draft, with what reached `doc` meanwhile. */
export function composedText(doc: Y.Doc, draft: Y.Doc): string {
  Y.applyUpdate(draft, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(draft)));
  return payloadText(draft).toString();
}

/** The characters an edit from `before` to `after` adds and removes. */
function sizeOf(before: string, after: string): [added: number, removed: number] {
  let added = 0;
  let removed = 0;
  for (const op of diffText(before, after)) {
    if ('insert' in op) added += op.insert.length;
    else if ('delete' in op) removed += op.delete;
  }
  return [added, removed];
}

export function repaint(input: Input, next: string, delta: Y.YTextEvent['delta'] | null): void {
  const start = input.selectionStart ?? 0; const end = input.selectionEnd ?? start;
  input.value = next;
  if (input.ownerDocument.activeElement === input) {
    input.setSelectionRange(delta ? mapOffset(start, delta) : start, delta ? mapOffset(end, delta) : end);
  }
}
