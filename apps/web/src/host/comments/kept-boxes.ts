// The comment boxes' side of the words kept on the device (kept.ts, docs/design/comments.md §16): what each box
// keeps as she types, what it lets go of when its words are sent or emptied, and, once a note's body is bound again,
// the box put back where it was with her words in it. Only the newest box opens; the others' words come back when she
// opens that box (moss's own drafts for a new comment, the thread's reply or edit box). Words whose comment, thread or
// passage is gone are offered back to copy (held.ts), and the device keeps them until she dismisses them.
import { BODY_BINDING_ATTR } from '@moss-multi/protocol/dom-contract';
import { commentDraftAtom, OPEN_BLOCK_COMMENT_COMMAND } from '@moss-desktop/renderer/editor/plugins/CommentPlugin';
import { OPEN_COMMENT_THREAD_EVENT } from '@moss-desktop/renderer/editor/utils/comment-entry-point';
import { getDefaultStore } from 'jotai';
import { KEY_DOWN_COMMAND, type LexicalEditor } from 'lexical';
import { useEffect, useRef } from 'react';
import type { PictureArea } from '@moss-multi/protocol/picture-area';
import { draftArea, finishPick, partDraftKey, startPick } from './areas.ts';
import { canComment, composerOpenedOn, isMine } from './adapter.ts';
import { resendKept } from './kept-sends.ts';
import { handBack, type HeldCause } from './held.ts';
import { kept, type KeptDraft } from './kept.ts';
import { $mintNode, type Minted } from './mint.ts';
import { modelFor } from './model.ts';
import { noteBound, painterOf } from './paint.ts';

/** What note noteId's new-comment box is on now: the words minted at open, or the block and its part. */
function composerTarget(noteId: string): { anchor: Minted; area?: PictureArea } | null {
  const opened = composerOpenedOn(noteId);
  const painter = opened && painterOf(opened.editor);
  if (!opened || !painter || painter.docId !== noteId) return null;
  const { editor, target } = opened;
  if ('text' in target) return target.text ? { anchor: target.text } : null;
  const anchor = editor.getEditorState().read(() => $mintNode(painter.binding, target.block));
  if (!anchor) return null;
  const area = draftArea(editor, target.block);
  return area ? { anchor, area } : { anchor };
}

/** A new comment's box in note noteId holds text now. */
export function keepNewComment(noteId: string, text: string): void {
  if (!noteBound(noteId)) return;
  const target = composerTarget(noteId);
  if (target) kept.keep(noteId, { kind: 'comment', ...target }, text);
}

/** The server took a new comment with text: the box that held it lets its words go, if it still holds them. */
export function sentNewComment(noteId: string, text: string): void {
  for (const draft of kept.shownIn(noteId)) if (draft.target.kind === 'comment') kept.forgetIf(noteId, draft.key, text);
}

/** The reply box of thread rootId holds text now. */
export function keepReply(noteId: string, rootId: string, text: string): void {
  if (noteBound(noteId)) kept.keep(noteId, { kind: 'reply', rootId }, text);
}

/** The server took the reply text: the box lets it go, unless something else has been typed in it since. */
export function sentReply(noteId: string, rootId: string, text: string): void {
  kept.forgetIf(noteId, 'reply:' + rootId, text);
}

/**
 * Thread rootId closed, or handed its words back (held.ts): its reply box and edit are cleared, as moss clears them,
 * so the device lets their words go too. Only a page that goes with the thread open leaves them to come back.
 */
export function closedThread(noteId: string, rootId: string, editingId?: string | null): void {
  kept.forget(noteId, 'reply:' + rootId);
  if (editingId) kept.forget(noteId, 'edit:' + editingId);
}

/**
 * A thread view's kept boxes (CommentPopover): opened, it starts the edit of her comment that kept one; gone, or giving
 * way to another thread, it clears its boxes as moss does, and the device lets their words go. A page that goes with
 * the thread open runs none of this, so its words stay to come back.
 */
export function useKeptThread<T extends { id: string }>(
  noteId: string, shared: boolean, open: boolean, root: T, replies: readonly T[], editingId: string | null, startEdit: (entry: T) => void,
): void {
  const was = useRef({ shared, noteId, rootId: root.id, editingId });
  useEffect(() => {
    const before = was.current;
    if (before.shared && before.rootId !== root.id) closedThread(before.noteId, before.rootId, before.editingId);
    was.current = { shared, noteId, rootId: root.id, editingId };
  });
  useEffect(() => () => {
    const before = was.current;
    if (before.shared) closedThread(before.noteId, before.rootId, before.editingId);
  }, []);
  useEffect(() => {
    if (!open || !shared || editingId) return;
    const edited = [root, ...replies].find((entry) => isMine(entry) && keptEdit(noteId, entry.id) !== null);
    if (edited) startEdit(edited);
    // Once per open thread: the records and startEdit change with every render.
  }, [open, shared, root.id]);
}

/** The reply words thread rootId's box kept, to put back in it. */
export const keptReply = (noteId: string, rootId: string): string | null => kept.shown(noteId, 'reply:' + rootId)?.text ?? null;

/** Comment commentId's edit box holds text, the comment's own text being was. */
export function keepEdit(noteId: string, commentId: string, text: string, was: string): void {
  if (!noteBound(noteId)) return;
  if (text.trim() === was.trim()) kept.forget(noteId, 'edit:' + commentId);
  else kept.keep(noteId, { kind: 'edit', commentId }, text);
}

/** The edit was saved as text, or (text null) discarded with Cancel. */
export function doneEdit(noteId: string, commentId: string, text: string | null): void {
  if (text === null) kept.forget(noteId, 'edit:' + commentId);
  else kept.forgetIf(noteId, 'edit:' + commentId, text);
}

/** The edit words comment commentId's box kept, to start its edit from. */
export const keptEdit = (noteId: string, commentId: string): string | null => kept.shown(noteId, 'edit:' + commentId)?.text ?? null;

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
function placeOf(editor: LexicalEditor, noteId: string, draft: KeptDraft): { open: () => void } | { gone: HeldCause } {
  const painter = painterOf(editor);
  if (!painter) return { gone: 'gone' };
  if (!canComment(noteId)) return { gone: 'read-only' };
  const target = draft.target;
  if (target.kind === 'sent') return { gone: 'gone' };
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

/** Takes the boxes this note kept and puts them back in editor: the newest opens, the gone ones are offered back. */
async function restore(editor: LexicalEditor, noteId: string, live: () => boolean): Promise<void> {
  const drafts = await kept.take(noteId);
  if (!live() || !drafts.length) return;
  // What a page sent and the server never confirmed goes again, each once, under its own id.
  const doc = painterOf(editor)?.binding.doc;
  for (const draft of drafts) if (draft.target.kind === 'sent' && doc) void resendKept(noteId, doc, draft.target.id, draft.target.body);
  let opened = false;
  for (const draft of drafts) {
    if (draft.target.kind === 'sent') continue;
    const place = placeOf(editor, noteId, draft);
    if ('gone' in place) {
      const kind = draft.target.kind;
      handBack(noteId, place.gone, kind === 'reply' ? draft.text : '', kind === 'edit' ? draft.text : '', kind === 'comment' ? draft.text : '', () => kept.forget(noteId, draft.key));
      continue;
    }
    if (!opened) {
      opened = true;
      place.open();
    }
  }
}

/**
 * Once editor's body for noteId is bound (synced, and live or read-only), puts back the boxes this note kept. Called
 * as the painter starts; returns the stop.
 */
export function restoreWhenBound(editor: LexicalEditor, noteId: string): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const bound = () => {
    const state = editor.getRootElement()?.getAttribute(BODY_BINDING_ATTR);
    return (state === 'live' || state === 'readonly') && noteBound(noteId);
  };
  const look = (tries: number) => {
    timer = null;
    if (stopped) return;
    if (!bound()) {
      if (tries > 0) timer = setTimeout(() => look(tries - 1), 100);
      return;
    }
    // A frame for the body's first layout, so a box opens beside words that are on the page.
    requestAnimationFrame(() => {
      if (!stopped) void restore(editor, noteId, () => !stopped && painterOf(editor) !== undefined);
    });
  };
  if (typeof window !== 'undefined') look(300);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
