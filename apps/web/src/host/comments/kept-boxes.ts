// The comment boxes' side of the words kept on the device (kept.ts, docs/design/comments.md §16): what each box
// keeps as she types, and, once a note's body is bound, what a closed tab left put back: the newest box opens where it
// was with her words in it, the others' words come back when she opens their box (moss's own drafts for a new comment,
// the thread's reply or edit box), and words whose comment, thread or place is gone are offered back to copy (held.ts).
// Sends a page left unconfirmed go again then, and whenever the connection comes back.
import { BODY_BINDING_ATTR } from '@moss-multi/protocol/dom-contract';
import { commentDraftAtom, OPEN_BLOCK_COMMENT_COMMAND } from '@moss-desktop/renderer/editor/plugins/CommentPlugin';
import { OPEN_COMMENT_THREAD_EVENT } from '@moss-desktop/renderer/editor/utils/comment-entry-point';
import { getDefaultStore } from 'jotai';
import { KEY_DOWN_COMMAND, type LexicalEditor } from 'lexical';
import { useEffect } from 'react';
import { editNeedsSave } from './api.ts';
import { draftArea, finishPick, partDraftKey, startPick } from './areas.ts';
import { canComment, composerOpenedOn, isMine, releaseComposer } from './adapter.ts';
import { resendKept } from './kept-sends.ts';
import { handBack, showOffered, type HeldCause } from './held.ts';
import { kept, type Box, type KeptRecord } from './kept.ts';
import { $mintNode } from './mint.ts';
import { modelFor } from './model.ts';
import { noteBound, painterOf } from './paint.ts';

/** The box note noteId's new-comment composer is on now: the words minted at open, or the block and its part. */
function composerBox(noteId: string): Box | null {
  const opened = composerOpenedOn(noteId);
  const painter = opened && painterOf(opened.editor);
  if (!opened || !painter || painter.docId !== noteId) return null;
  const { editor, target } = opened;
  if ('text' in target) return target.text ? { kind: 'comment', anchor: target.text } : null;
  const anchor = editor.getEditorState().read(() => $mintNode(painter.binding, target.block));
  if (!anchor) return null;
  const area = draftArea(editor, target.block);
  return { kind: 'comment', anchor, ...(area ? { area } : {}) };
}

/** A new comment's box in note noteId holds text now; empty, it lets its words go. */
export function keepNewComment(noteId: string, text: string): void {
  if (!noteBound(noteId)) return;
  const box = composerBox(noteId);
  if (box) kept.keep(noteId, box, text);
}

/** The reply box of thread rootId holds text now. */
export function keepReply(noteId: string, rootId: string, text: string): void {
  if (noteBound(noteId)) kept.keep(noteId, { kind: 'reply', rootId }, text);
}

/** The reply words thread rootId's box kept, to put back in it. */
export const keptReply = (noteId: string, rootId: string): string | null => kept.draft(noteId, { kind: 'reply', rootId });

/** Thread rootId's boxes handed their words back (held.ts keeps them now): the boxes' own words go. */
export function handedBackThread(noteId: string, rootId: string, editingId?: string | null): void {
  kept.keep(noteId, { kind: 'reply', rootId }, '');
  if (editingId) kept.keep(noteId, { kind: 'edit', commentId: editingId }, '');
}

/** A thread view (CommentPopover), opened, starts the edit of her comment that kept one. */
export function useKeptThread<T extends { id: string }>(
  noteId: string, shared: boolean, open: boolean, root: T, replies: readonly T[], editingId: string | null, startEdit: (entry: T) => void,
): void {
  useEffect(() => {
    if (!open || !shared || editingId) return;
    const edited = [root, ...replies].find((entry) => isMine(entry) && keptEdit(noteId, entry.id) !== null);
    if (edited) startEdit(edited);
    // Once per open thread: the records and startEdit change with every render.
  }, [open, shared, root.id]);
}

/** Comment commentId's edit box holds text, stored as `was`: kept while it still needs a save. */
export function keepEdit(noteId: string, commentId: string, text: string, was: string): void {
  if (!noteBound(noteId)) return;
  kept.keep(noteId, { kind: 'edit', commentId }, editNeedsSave(noteId, commentId, text.trim(), was) ? text : '');
}

/** The edit was saved as text, or (text null) she discarded it with Cancel. */
export function doneEdit(noteId: string, commentId: string, text: string | null): void {
  const box: Box = { kind: 'edit', commentId };
  if (text === null || kept.draft(noteId, box)?.trim() === text.trim()) kept.keep(noteId, box, '');
}

/** The edit words comment commentId's box kept, to start its edit from. */
export const keptEdit = (noteId: string, commentId: string): string | null => kept.draft(noteId, { kind: 'edit', commentId });

/** Opens moss's comment box on the selected words, as its shortcut does (MarkdownEditor's Cmd+Shift+A). */
function openOnSelection(editor: LexicalEditor): void {
  const mac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform);
  editor.dispatchCommand(KEY_DOWN_COMMAND, new KeyboardEvent('keydown', { key: 'a', shiftKey: true, metaKey: mac, ctrlKey: !mac, cancelable: true }));
}

/**
 * moss's draft for a new comment's box, under the key its box opens with (CommentInputPopover, getDraftKey, under the
 * note's id); on a part of a picture, the part's own key (areas.ts draftKeyOf).
 */
function seedComposer(noteId: string, key: string, text: string, part?: string): void {
  const store = getDefaultStore();
  const drafts = new Map(store.get(commentDraftAtom));
  drafts.set(part ?? noteId + ':' + key, { text, savedAt: Date.now() });
  store.set(commentDraftAtom, drafts);
}

/**
 * How draft comes back in editor: a function that opens its box with its words, or the reason it cannot. A box that
 * is not opened now still gets its words when she opens it.
 */
function placeOf(editor: LexicalEditor, noteId: string, draft: Extract<KeptRecord, { t: 'draft' }>): { open: () => void } | { gone: HeldCause } {
  const painter = painterOf(editor);
  if (!painter) return { gone: 'gone' };
  if (!canComment(noteId)) return { gone: 'read-only' };
  const target = draft.box;
  const model = modelFor(painter.binding.doc);
  if (target.kind === 'reply' || target.kind === 'edit') {
    const id = target.kind === 'reply' ? target.rootId : target.commentId;
    const record = model.record(id);
    if (!record || (target.kind === 'reply' && record.parentId !== undefined) || (target.kind === 'edit' && !isMine(record))) return { gone: 'gone' };
    const thread = record.parentId ?? id;
    return { open: () => window.dispatchEvent(new CustomEvent(OPEN_COMMENT_THREAD_EVENT, { detail: { noteId, commentId: thread } })) };
  }
  const placed = painter.place({ ...target.anchor, status: 'anchored' } as never);
  if (!placed) return { gone: 'gone' };
  if (placed.block) {
    const nodeKey = placed.key;
    const part = () => (target.area ? partDraftKey(editor, noteId, nodeKey, target.area) : undefined);
    seedComposer(noteId, 'node:' + nodeKey, draft.text, part());
    const openBox = () => {
      seedComposer(noteId, 'node:' + nodeKey, draft.text, part());
      editor.dispatchCommand(OPEN_BLOCK_COMMENT_COMMAND, { nodeKey, picked: true } as { nodeKey: string });
    };
    return {
      open: () => {
        placed.block?.scrollIntoView({ block: 'center' });
        if (!target.area) return openBox();
        // The part comes back drawn, as a pick of it leaves it, and the box opens on it.
        startPick(editor, nodeKey, openBox);
        finishPick(editor, target.area, { store: getDefaultStore(), noteId });
      },
    };
  }
  const range = placed.ranges[0];
  if (!range) return { gone: 'gone' };
  seedComposer(noteId, 'text:' + range.toString().slice(0, 50), draft.text);
  return {
    open: () => {
      const root = editor.getRootElement();
      const selection = window.getSelection();
      if (!root || !selection) return;
      root.focus({ preventScroll: true });
      range.startContainer.parentElement?.scrollIntoView({ block: 'center' });
      selection.removeAllRanges();
      selection.addRange(range);
      // moss keys the box's draft by the words selected: the ones now selected, which the box reads as it opens.
      seedComposer(noteId, 'text:' + selection.toString().slice(0, 50), draft.text);
      openOnSelection(editor);
    },
  };
}

/**
 * Takes what tabs no longer open left for this note and puts it back in editor: the newest box opens, words whose place
 * is gone are offered back, and kept sends go again.
 */
async function restore(editor: LexicalEditor, noteId: string, live: () => boolean): Promise<void> {
  const taken = await kept.take(noteId);
  if (!live()) return;
  showOffered(noteId, taken.offered);
  let opened = false;
  for (const draft of taken.drafts) {
    const place = placeOf(editor, noteId, draft);
    if ('gone' in place) {
      const kind = draft.box.kind;
      // Offered first, then the box lets go: the words are kept all along.
      handBack(noteId, place.gone, kind === 'reply' ? draft.text : '', kind === 'edit' ? draft.text : '', kind === 'comment' ? draft.text : '');
      kept.keep(noteId, draft.box, '');
      continue;
    }
    if (!opened) {
      opened = true;
      place.open();
    }
  }
  const doc = painterOf(editor)?.binding.doc;
  if (doc) void resendKept(noteId, doc);
}

/** The bound notes' editors, whose kept sends go again when the connection comes back. */
const boundNotes = new Map<string, LexicalEditor>();

function resendAll(): void {
  for (const [noteId, editor] of boundNotes) {
    const doc = painterOf(editor)?.binding.doc;
    if (doc) void resendKept(noteId, doc);
  }
}

if (typeof window !== 'undefined') window.addEventListener('online', resendAll);

/**
 * Once editor's body for noteId is bound (synced, and live or read-only), puts back what this note kept; each time it
 * is bound again, as after a reconnect, sends again what is still kept. Called as the painter starts; returns the stop,
 * which also lets go of the editor.
 */
export function restoreWhenBound(editor: LexicalEditor, noteId: string): () => void {
  let stopped = false;
  let restored = false;
  let wasBound = false;
  let observer: MutationObserver | null = null;
  const look = () => {
    if (stopped) return;
    const state = editor.getRootElement()?.getAttribute(BODY_BINDING_ATTR);
    const bound = (state === 'live' || state === 'readonly') && noteBound(noteId);
    if (bound && !wasBound) {
      boundNotes.set(noteId, editor);
      if (!restored) {
        restored = true;
        // A frame for the body's first layout, so a box opens beside words that are on the page.
        requestAnimationFrame(() => {
          if (!stopped) void restore(editor, noteId, () => !stopped && painterOf(editor) !== undefined);
        });
      } else resendAll();
    }
    wasBound = bound;
  };
  const unroot = typeof MutationObserver === 'undefined' ? () => undefined : editor.registerRootListener((root) => {
    observer?.disconnect();
    observer = null;
    if (!root) return;
    observer = new MutationObserver(look);
    observer.observe(root, { attributes: true, attributeFilter: [BODY_BINDING_ATTR] });
    look();
  });
  return () => {
    stopped = true;
    observer?.disconnect();
    unroot();
    if (boundNotes.get(noteId) === editor) boundNotes.delete(noteId);
    releaseComposer(editor);
  };
}
