// moss's comment UI over CRDT comments (docs/design/comments.md §12). At the pin moss finds comments by walking the
// tree for MarkNodes and decorator `__commentIds`; a bound note has neither, so each walk site reads one of these
// through a `moss-multi seam: comments` instead. Positions come from the painter's ranges, identities from the doc's
// model, and every write goes through the REST API. An editor with no binding (the file-backed editor bundle) keeps
// moss's own path: each seam asks `bound` first, and the readers answer null for it.
import type { PictureArea } from '@moss-multi/protocol/picture-area';
import { can } from '@moss-multi/protocol/roles';
import { $getSelection, $isRangeSelection, type LexicalEditor } from 'lexical';
import { useSyncExternalStore } from 'react';
import { knownRole, useDocRole, useKnownRole } from '../access.ts';
import { terminalOf, useTerminal } from '../collab/terminal.ts';
import {
  carrying, createComment, deleteComment, draftOf, dropAll, dropFailed, editComment, editNeedsSave, failedDrafts, failedUnder, onDraftFailed,
  reactTo, replyTo, resolveThread, type Completion, type DraftSlot,
} from './api.ts';
import { handBack as hold, type HeldCause } from './held.ts';
import { $mintNode, mintCurrent, type Minted } from './mint.ts';
import { areaRect, draftArea, draftPicture, pictureElement, startPick, subscribeAreas } from './areas.ts';
import { pictureAreasOn } from './areas-switch.ts';
import {
  commentsAtPoint, isShared, noteBound, painterOf, pictureChangedFor, setActive, setHover, sharedDocOf, subscribeAnyPaint, subscribePaint,
  trackCommentHover,
} from './paint.ts';
import { myPrincipalId } from './people.ts';

export { commentsAtPoint, isShared as bound, setActive, setHover, subscribePaint, trackCommentHover };
export { carrying, editNeedsSave, onDraftFailed };
export { followOpen, heldControl, lostUnder, stillConfirming } from './held.ts';

/** An open area's edge (§15): pressing or focusing it reshapes the open thread's area, so it is not a click away. */
export const areaControl = (target: EventTarget | null): boolean =>
  target instanceof Element && target.closest('[data-area-edge]') !== null;
export type { Completion, DraftSlot };

/** Whether an editor in this tab is bound to `noteId`, as React state (a binding's start and end both repaint). */
export function useNoteBound(noteId: string): boolean {
  return useSyncExternalStore(subscribeAnyPaint, () => noteBound(noteId));
}

/**
 * What the composer opened on, per editor: the selection minted at open (null when that minted nothing), or a block.
 * Every open replaces it, and a submit leaves it, so a resubmit from the same composer (a retry or a revision) comments
 * on the same words or the same block, and peers' edits meanwhile cannot move it.
 */
type Target = { text: Minted | null } | { block: string };
const stashed = new WeakMap<LexicalEditor, Target>();
/** The editor each note's composer last opened in, for the words it keeps on the device (kept-boxes.ts). */
const openedIn = new Map<string, LexicalEditor>();

/** The composer is opening on the current selection: mint it now (comments.md §4 "mints at open"). */
export function stashCommentSelection(editor: LexicalEditor): void {
  const painter = painterOf(editor);
  stashed.set(editor, { text: painter ? mintCurrent(editor, painter.binding) : null });
  if (painter) openedIn.set(painter.docId, editor);
}

/** The composer is opening on the block `nodeKey` (a block header's Add comment). */
export function stashCommentBlock(editor: LexicalEditor, nodeKey: string): void {
  stashed.set(editor, { block: nodeKey });
  const painter = painterOf(editor);
  if (painter) openedIn.set(painter.docId, editor);
}

/** What note `noteId`'s new-comment box is on now: the words minted at open, or the block and its part. */
export function composerTarget(noteId: string): { anchor: Minted; area?: PictureArea } | null {
  const editor = openedIn.get(noteId);
  const painter = editor && painterOf(editor);
  const target = editor && stashed.get(editor);
  if (!editor || !painter || painter.docId !== noteId || !target) return null;
  if ('text' in target) return target.text ? { anchor: target.text } : null;
  const anchor = editor.getEditorState().read(() => $mintNode(painter.binding, target.block));
  if (!anchor) return null;
  const area = draftArea(editor, target.block);
  return area ? { anchor, area } : { anchor };
}

/**
 * CREATE_COMMENT_COMMAND (CommentPlugin's seam), inside the command's update: a block comment on `nodeKey` or the block
 * the composer opened on, else a text comment on the selection minted at open (else the current one). True when the
 * comment was sent; null for an editor with no binding (moss's own path then runs). The server's answer reaches the
 * composer through `submitted(noteId, 'root')`.
 */
export function createFromCommand(editor: LexicalEditor, payload: { text: string; nodeKey?: string }): boolean | null {
  if (!isShared(editor)) return null;
  const painter = painterOf(editor);
  if (!painter) return false;
  if (!payload.text.trim() || !canComment(painter.docId)) return false;
  const target = stashed.get(editor);
  const nodeKey = payload.nodeKey ?? (target && 'block' in target ? target.block : undefined);
  const minted = nodeKey
    ? $mintNode(painter.binding, nodeKey)
    : ((target && 'text' in target ? target.text : null) ?? mintCurrent(editor, painter.binding));
  if (!minted) return false;
  createComment(painter.docId, painter.binding.doc, minted, payload.text, nodeKey ? draftArea(editor, nodeKey) : undefined, nodeKey ? draftPicture(editor, nodeKey) : undefined);
  if (!nodeKey && editor.isEditable()) editor.update($collapseToFocus);
  return true;
}

/**
 * Whether thread `id` of `noteId` covers part of a picture that was replaced after its area was drawn (comments.md
 * §15): its card says so.
 */
export function usePictureChanged(noteId: string, id: string | undefined): boolean {
  return useSyncExternalStore(subscribeAreas, () => (id ? pictureChangedFor(noteId, id) : false), () => false);
}

/**
 * OPEN_BLOCK_COMMENT_COMMAND's seam (comments.md §15): Add comment on a picture's bar, in a bound note, first waits
 * on the picture for a click (the whole picture, as today) or a drag (an area); `reopen` then opens moss's comment
 * box. True when the command waits for that pick; false lets moss open the box now (any other block, an unbound
 * editor, or the pick's own reopen).
 */
export function pickPictureArea(editor: LexicalEditor, payload: { nodeKey: string; picked?: boolean }, reopen: () => void): boolean {
  if (payload.picked || !pictureAreasOn() || !isShared(editor) || !painterOf(editor)) return false;
  const block = editor.getRootElement()?.querySelector<HTMLElement>(`[data-block-decorator-key="${CSS.escape(payload.nodeKey)}"]`);
  if (!block || !block.querySelector('[data-picture-areas]') || !pictureElement(block)) return false;
  startPick(editor, payload.nodeKey, reopen);
  return true;
}

/**
 * Moss's mark wrap leaves the caret after a forward selection and before a backward one; a comment here adds no
 * MarkNode, so collapse to the focus the same way, or the next keystroke replaces the commented words.
 */
function $collapseToFocus(): void {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || selection.isCollapsed()) return;
  const { key, offset, type } = selection.focus;
  selection.anchor.set(key, offset, type);
}

/**
 * Roots with an anchor record, attached or detached: what moss's comment list counts (CommentAnchorTrackerPlugin).
 * Null for an editor with no binding (moss's MarkNode walk then runs).
 */
export function liveAnchorIds(editor: LexicalEditor): string[] | null {
  if (!isShared(editor)) return null;
  return painterOf(editor)?.model.anchoredRoots() ?? [];
}

/**
 * Gutter rows: each painted root at the top of its first line, relative to the editor root (CommentGutter). Null for
 * an editor with no binding (moss's MarkNode walk then runs).
 */
export function targets(editor: LexicalEditor): { commentId: string; top: number }[] | null {
  if (!isShared(editor)) return null;
  const painter = painterOf(editor);
  const root = editor.getRootElement();
  if (!painter || !root) return [];
  const origin = root.getBoundingClientRect().top;
  const out: { commentId: string; top: number }[] = [];
  for (const [commentId, entry] of painter.painted) {
    const element = entry.block ?? (entry.ranges[0]?.startContainer.parentElement ?? null);
    if (element?.closest('.heading-collapsed-content')) continue;
    // A comment on part of a picture stands at its area's height (comments.md §15).
    const rect = entry.block
      ? ((entry.area && areaRect(entry.block, entry.area)) || entry.block.getBoundingClientRect())
      : entry.ranges[0]?.getClientRects()[0];
    if (!rect || rect.height === 0) continue;
    out.push({ commentId, top: rect.top - origin });
  }
  return out;
}

/** Where a thread's anchor is, for opening and revealing it (CommentUIWrapper's inline anchor). */
export function anchorTarget(editor: LexicalEditor, commentId: string): { element: HTMLElement; nodeKey: string } | null {
  const entry = painterOf(editor)?.painted.get(commentId);
  if (!entry) return null;
  const element = entry.block ?? editor.getElementByKey(entry.key);
  return element ? { element, nodeKey: entry.key } : null;
}

/** Block comments on the decorator `nodeKey` (a click on a commented block opens its newest thread). */
export function commentsOnDecorator(editor: LexicalEditor, nodeKey: string, at?: { clientX: number; clientY: number }): string[] {
  const painter = painterOf(editor);
  if (!painter) return [];
  const on = [...painter.painted].filter(([, entry]) => entry.block && entry.key === nodeKey);
  if (!at) return on.map(([id]) => id);
  // A click on a picture opens the smallest area under it, or else the comments on the whole picture (§15).
  const hits = on.flatMap(([id, entry]) => {
    const rect = entry.area && entry.block ? areaRect(entry.block, entry.area) : null;
    return rect && at.clientX >= rect.left && at.clientX <= rect.right && at.clientY >= rect.top && at.clientY <= rect.bottom
      ? [{ id, size: rect.width * rect.height }] : [];
  });
  if (hits.length > 0) return [hits.sort((a, b) => a.size - b.size)[0]!.id];
  return on.filter(([, entry]) => !entry.area).map(([id]) => id);
}

/** About how wide moss's thread card opens (CommentPopover), to tell whether it would cover a part of a picture. */
const CARD_WIDTH = 360;
/** The least room under a part for the card to open there rather than where moss puts it. */
const CARD_ROOM = 220;

/**
 * Where a gutter icon's thread card opens (CommentUIWrapper): moss's place, under the icon, unless that covers the
 * part of the picture the comment is on, as in a narrow panel or on a phone; then just below the part, when there is
 * room for the card there (comments.md §15).
 */
export function clearOfArea(editor: LexicalEditor, id: string, icon: DOMRect): DOMRect {
  const entry = painterOf(editor)?.painted.get(id);
  const rect = entry?.area && entry.block ? areaRect(entry.block, entry.area) : null;
  if (!rect || typeof window === 'undefined') return icon;
  const covers = icon.right - CARD_WIDTH < rect.right && icon.bottom < rect.bottom;
  const room = window.innerHeight - rect.bottom >= CARD_ROOM;
  return covers && room ? new DOMRect(icon.x, rect.bottom + 4, icon.width, 0) : icon;
}

/** A detached thread has no place in the text; its popover opens at the top of the note's text column. */
export function detachedRect(editor: LexicalEditor): { x: number; y: number; width: number; height: number } | null {
  const root = editor.getRootElement();
  if (!root) return null;
  const rect = root.getBoundingClientRect();
  return { x: rect.right, y: Math.max(rect.top, 0), width: 0, height: 0 };
}

/**
 * Whether this tab may comment on, reply to and resolve threads on `noteId`: a commenter or above, while the note is
 * not terminal (A§10.6: a trashed or revoked note keeps its threads readable and nothing else). A viewer only reads.
 */
export function canComment(noteId: string): boolean {
  const role = knownRole(noteId);
  return role !== null && can(role, 'comment') && terminalOf(noteId) === null;
}

/** canComment as React state: a role change or a terminal note re-renders the thread without its write controls. */
export function useCanComment(noteId: string): boolean {
  const role = useDocRole(noteId);
  const terminal = useTerminal(noteId);
  return role !== null && can(role, 'comment') && terminal === null;
}

/**
 * Whether a block header offers Add comment. On a bound note it is canComment, so a commenter comments on blocks in a
 * read-only body; an unbound editor (the file-backed bundle, the viewer) keeps moss's gate, `editable`. It reads the
 * role the pane already holds and never asks the server, so a role this tab forgot (an unknown one) stays forgotten.
 */
export function useBlockCanComment(editor: LexicalEditor, editable: boolean): boolean {
  const docId = useSyncExternalStore(subscribeAnyPaint, () => sharedDocOf(editor), () => null);
  const role = useKnownRole(docId);
  const terminal = useTerminal(docId);
  if (docId === null) return editable;
  return role !== null && can(role, 'comment') && terminal === null;
}

/** Whether this tab's principal wrote `comment` (moss's NoteComment as projected, which carries `author`). */
export function isMine(comment: unknown): boolean {
  const me = myPrincipalId();
  return me !== null && (comment as { author?: unknown } | null)?.author === me;
}

/**
 * The thread's writes: a reply, resolve or reopen, and the author's edit and delete (the server refuses anyone else's
 * with 403; comments.md §12).
 */
export type CommentMutation =
  | { type: 'reply'; parentId: string; text: string }
  | { type: 'resolve'; rootId: string; resolved: boolean }
  | { type: 'edit'; id: string; text: string }
  | { type: 'delete'; id: string; scope: 'comment' | 'thread' };

export function mutate(editor: LexicalEditor, op: CommentMutation): boolean {
  const painter = painterOf(editor);
  if (!painter || !canComment(painter.docId)) return false;
  switch (op.type) {
    case 'reply':
      if (!op.text.trim()) return false;
      replyTo(painter.docId, painter.binding.doc, op.parentId, op.text);
      return true;
    case 'resolve':
      void resolveThread(painter.docId, op.rootId, op.resolved);
      return true;
    case 'edit':
      if (!op.text.trim()) return false;
      void editComment(painter.docId, op.id, op.text);
      return true;
    case 'delete':
      void deleteComment(painter.docId, op.id, op.scope);
      return true;
  }
}

/** Adds or removes this tab's reaction on a comment of `noteId`. */
export function react(noteId: string, commentId: string, emoji: string, on: boolean): void {
  if (canComment(noteId)) void reactTo(noteId, commentId, emoji, on);
}

/**
 * The server's answer to the submit a bound composer just made in `slot` (CREATE_COMMENT_COMMAND or `mutate`), or
 * null when none is in flight. The composer keeps its text until the answer is a success, so a refused or lost write
 * leaves the draft in place and a resubmit of the same text retries it under the same id.
 */
export function submitted(noteId: string, slot: DraftSlot): Promise<Completion> | null {
  const draft = draftOf(noteId, slot);
  return draft && draft.failed === undefined ? draft.done : null;
}

/**
 * The text of `slot`'s failed submits, for a composer to offer again (a reply box that opens, an edit that starts): a
 * thread's failed replies together, a comment's latest failed edit. Null when none failed.
 */
export function failedDraftText(noteId: string, slot: DraftSlot): string | null {
  const failed = slot.startsWith('reply:') ? failedUnder(noteId, slot) : failedDrafts(noteId, slot);
  if (!failed.length) return null;
  return slot.startsWith('edit:') ? failed.at(-1)!.text : failed.map((draft) => draft.text).join('\n\n');
}

/**
 * `slot`'s failed submits, oldest first, by proposed id, for a reply box to take back each one once: only those whose
 * thread's first comment is still the record they were sent under. The others are handed back to the person here and
 * leave the slot, so a box under another record with the same id is never given them (comments.md §12).
 */
export function failedReplies(noteId: string, slot: DraftSlot): { id: string; text: string }[] {
  return failedUnder(noteId, slot).map(({ id, text }) => ({ id, text }));
}

/**
 * A thread view hands its reply box's text and its edit's unsaved text back (held.ts). `rootId` is its first comment's
 * id as last shown and `offered` the failed replies the box was given: their text is in the box's, so they leave the
 * slot and are never offered or handed back again. `editId` is the comment its edit mode was open on: its saves, failed
 * or on their way, carry what the edit box held, so they leave too and Edit opened again starts from the stored text.
 */
export function handBack(
  docId: string, cause: HeldCause, reply: string, edit: string, rootId?: string, offered: Iterable<string> = [], editId?: string,
): boolean {
  if (rootId !== undefined) dropFailed(docId, `reply:${rootId}`, offered);
  if (editId !== undefined) dropAll(docId, `edit:${editId}`);
  return hold(docId, cause, reply, edit);
}
