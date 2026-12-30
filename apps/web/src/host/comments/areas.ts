// Comments on part of a picture (docs/design/comments.md §15), the state the painter and the picture's overlay share:
// which picture is waiting for a drag after its bar's Add comment, the area being written about while the composer is
// open, and an area its author is reshaping until the server's record has it. Nothing here reaches the doc: the area
// is sent with the comment, and the DocDO writes it into the record.
import { commentDraftAtom, type CommentDraft } from '@moss-desktop/renderer/editor/plugins/CommentPlugin';
import type { getDefaultStore } from 'jotai';
import { $getNodeByKey, type LexicalEditor } from 'lexical';
import { pictureKey, sameArea, type PictureArea } from '@moss-multi/protocol/picture-area';

type Store = ReturnType<typeof getDefaultStore>;

/** The picture key a pending comment's area carries until the server's record names the picture it was drawn on. */
export const PENDING_PICTURE = 'pending';

const listeners = new Set<() => void>();

/** Calls `listener` after any paint, hover, open or pick change; returns the unsubscriber. */
export function subscribeAreas(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function notifyAreas(): void {
  for (const listener of [...listeners]) listener();
}

/** The picture's own box: the picture element inside a block's wrapper, which its bar and border surround. */
export function pictureElement(block: HTMLElement): HTMLImageElement | null {
  return block.querySelector<HTMLImageElement>('img[data-picture-areas-image]') ?? block.querySelector<HTMLImageElement>('img');
}

/** An area's box in viewport coordinates, or null while its picture has no size (loading, collapsed). */
export function areaRect(block: HTMLElement, area: PictureArea): DOMRect | null {
  const picture = pictureElement(block);
  const rect = picture?.getBoundingClientRect();
  if (!rect || rect.width === 0 || rect.height === 0) return null;
  return new DOMRect(rect.left + area.x * rect.width, rect.top + area.y * rect.height, area.w * rect.width, area.h * rect.height);
}

// ---- Picking: Add comment on a picture's bar waits for a click (the whole picture) or a drag (an area) ----

interface Pick {
  nodeKey: string;
  /** Opens moss's comment box on the picture, as Add comment does today. */
  open: () => void;
  /** The picture shown when the drag or the keyboard pick began (shownPicture): what the part is drawn on. */
  picture?: string | null;
}

const picks = new Map<LexicalEditor, Pick>();

export const pickingOn = (editor: LexicalEditor): string | null => picks.get(editor)?.nodeKey ?? null;

export function startPick(editor: LexicalEditor, nodeKey: string, open: () => void): void {
  picks.set(editor, { nodeKey, open });
  drafts.delete(editor);
  notifyAreas();
}

/** A drag or a keyboard pick begins on the waiting picture: the part is drawn on the picture shown now. */
export function pickBegins(editor: LexicalEditor): void {
  const pick = picks.get(editor);
  if (pick && pick.picture === undefined) pick.picture = shownPicture(editor, pick.nodeKey);
}

export function cancelPick(editor: LexicalEditor): void {
  if (picks.delete(editor)) notifyAreas();
}

/**
 * The pick ends: with an area, the comment box opens on it and the area shows while the box is open; with none, the
 * box opens on the whole picture, as today.
 */
export function finishPick(editor: LexicalEditor, area: PictureArea | null, words?: { store: Store; noteId: string }): void {
  const pick = picks.get(editor);
  if (!pick) return;
  picks.delete(editor);
  if (words) keepWordsWithTheirPart(words.store, words.noteId, pick.nodeKey, area);
  if (area) holdDraft(editor, pick.nodeKey, area, pick.picture !== undefined ? pick.picture : shownPicture(editor, pick.nodeKey));
  else drafts.delete(editor);
  notifyAreas();
  pick.open();
}

// ---- Unsent words, each with its own part ----

/**
 * moss keeps a closed box's unsent words per block (`<note>:node:<key>`, CommentPlugin's getDraftKey under the
 * note's id in CommentInputPopover), so on a picture they
 * would come back on whatever part is picked next. Each part keeps its own: before the box opens on `area`, the words
 * moss holds for another part are set aside with that part, and any set aside for this one come back.
 */
const wordsPart = new Map<string, PictureArea | null>();
const setAside = new Map<string, { area: PictureArea | null; draft: CommentDraft }[]>();

function keepWordsWithTheirPart(store: Store, noteId: string, nodeKey: string, area: PictureArea | null): void {
  const key = `${noteId}:node:${nodeKey}`;
  const held = store.get(commentDraftAtom);
  const current = held.get(key);
  const owner = wordsPart.get(nodeKey) ?? null;
  const aside = setAside.get(nodeKey) ?? [];
  const next = new Map(held);
  if (current && !sameArea(owner, area)) {
    aside.push({ area: owner, draft: current });
    next.delete(key);
  }
  if (!next.has(key)) {
    const at = aside.findIndex((entry) => sameArea(entry.area, area));
    if (at >= 0) next.set(key, aside.splice(at, 1)[0]!.draft);
  }
  if (aside.length > 0) setAside.set(nodeKey, aside);
  else setAside.delete(nodeKey);
  wordsPart.set(nodeKey, area);
  if (next.get(key) !== current || next.size !== held.size) store.set(commentDraftAtom, next);
}

/** The part whose unsent words were set aside last on `nodeKey`: the pick starts on it, so Enter brings them back. */
export function setAsidePart(nodeKey: string): PictureArea | null {
  const aside = setAside.get(nodeKey);
  for (let i = (aside?.length ?? 0) - 1; i >= 0; i -= 1) if (aside![i]!.area) return aside![i]!.area;
  return null;
}

/**
 * The key of the picture block `nodeKey` shows in `editor` now: what a part drawn there is drawn on, sent with it so
 * the server refuses it if the picture is replaced before it lands (comments.md §15).
 */
export function shownPicture(editor: LexicalEditor, nodeKey: string): string | null {
  return editor.getEditorState().read(() => {
    const node = $getNodeByKey(nodeKey) as { getSrc?: () => unknown } | null;
    const src = node?.getSrc?.();
    return typeof src === 'string' ? pictureKey(src) : null;
  });
}

// ---- The area the open comment box is about ----

const drafts = new Map<LexicalEditor, { nodeKey: string; area: PictureArea; picture: string | null }>();

/** The picture the open box's part was drawn on (shownPicture when the pick ended), if the box has a part. */
export function draftPicture(editor: LexicalEditor, nodeKey: string): string | undefined {
  const draft = drafts.get(editor);
  return draft && draft.nodeKey === nodeKey ? draft.picture ?? undefined : undefined;
}

export function draftOn(editor: LexicalEditor, nodeKey: string): PictureArea | null {
  const draft = drafts.get(editor);
  return draft && draft.nodeKey === nodeKey ? draft.area : null;
}

/** The area a new comment on `nodeKey` covers, when its box was opened by a drag. */
export const draftArea = (editor: LexicalEditor, nodeKey: string): PictureArea | undefined => draftOn(editor, nodeKey) ?? undefined;

const OPEN_ATTR = 'data-moss-comment-ui-open';

/** Keeps the draft while moss's comment box is open; it goes when the box closes (sent or cancelled). */
function holdDraft(editor: LexicalEditor, nodeKey: string, area: PictureArea, picture: string | null): void {
  drafts.set(editor, { nodeKey, area, picture });
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
  const html = document.documentElement;
  let opened = html.hasAttribute(OPEN_ATTR);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    if (drafts.get(editor)?.area === area) {
      drafts.delete(editor);
      notifyAreas();
    }
  };
  const observer = new MutationObserver(() => {
    if (html.hasAttribute(OPEN_ATTR)) opened = true;
    else if (opened) stop();
  });
  observer.observe(html, { attributes: true, attributeFilter: [OPEN_ATTR] });
  // A box that never opened (the picture went, the editor closed) leaves no area behind.
  const timer = setTimeout(() => {
    if (!opened && !html.hasAttribute(OPEN_ATTR)) stop();
  }, 2000);
}

// ---- Reshaping: the author drags an edge; the dragged shape shows until the record has it ----

const shapes = new Map<string, { area: PictureArea; until: number }>();
const SHAPE_HOLD_MS = 10_000;

export function pendingShape(id: string): PictureArea | undefined {
  const shape = shapes.get(id);
  if (!shape) return undefined;
  if (shape.until < Date.now()) {
    shapes.delete(id);
    return undefined;
  }
  return shape.area;
}

/** Shows `area` for comment `id` now, until `settle` (the record has it, or the save failed). */
export function holdShape(id: string, area: PictureArea): void {
  shapes.set(id, { area, until: Date.now() + SHAPE_HOLD_MS });
}

export function settleShape(id: string): void {
  shapes.delete(id);
}
