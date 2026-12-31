// Comments on part of a picture (docs/design/comments.md §15), the state the painter and the picture's overlay share:
// which picture is waiting for a drag after its bar's Add comment, the area being written about while the composer is
// open, and an area its author is reshaping until the server's record has it. Nothing here reaches the doc: the area
// is sent with the comment, and the DocDO writes it into the record.
import { commentDraftAtom } from '@moss-desktop/renderer/editor/plugins/CommentPlugin';
import type { getDefaultStore } from 'jotai';
import { $getNodeByKey, type LexicalEditor } from 'lexical';
import { coerceArea, pictureKey, type PictureArea } from '@moss-multi/protocol/picture-area';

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

let version = 0;

/** Counts area changes: a layer reads its picture again only when it moved. */
export const areasVersion = (): number => version;

export function notifyAreas(): void {
  version += 1;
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

/** Weak, so an editor that goes with a pick still waiting keeps nothing here. */
const picks = new WeakMap<LexicalEditor, Pick>();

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

/** Stops the pick, or with nodeKey only a pick on that picture (its layer went). */
export function cancelPick(editor: LexicalEditor, nodeKey?: string): void {
  if (nodeKey !== undefined && picks.get(editor)?.nodeKey !== nodeKey) return;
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
  const picture = pick.picture !== undefined ? pick.picture : shownPicture(editor, pick.nodeKey);
  if (area) holdDraft(editor, pick.nodeKey, area, picture, words?.noteId);
  else drafts.delete(editor);
  if (words) wordsFromReplacedPicture(words.store, words.noteId, pick.nodeKey, area, picture);
  notifyAreas();
  pick.open();
}

// ---- Unsent words, each with its own part ----

/**
 * moss keeps a closed box's unsent words per block (CommentPlugin's getDraftKey, under the note's id in
 * CommentInputPopover). On a picture the key also names the part the open box is on and the picture it was drawn on,
 * so each part keeps its own words, a success on one part clears only its own, and a box opened on the whole picture
 * (the switch off included) shows only the whole picture's.
 */
const PART_MARK = ':area:';
/** The part each open box is on, by its block's draft key (note:node:key): set as it opens, gone as it closes. */
const boxParts = new Map<string, { area: PictureArea; picture: string | null }>();

const partKey = (base: string, area: PictureArea, picture: string | null) =>
  base + PART_MARK + [area.x, area.y, area.w, area.h].join(',') + ':' + (picture ?? '');

/** The draft key of the box on moss's key in noteId: moss's, plus the part when the box is on one. */
export function draftKeyOf(noteId: string, key: string): string {
  const base = noteId + ':' + key;
  const part = boxParts.get(base);
  return part ? partKey(base, part.area, part.picture) : base;
}

/** The draft key of a box on part area of the picture nodeKey in noteId, drawn on the picture shown now. */
export function partDraftKey(editor: LexicalEditor, noteId: string, nodeKey: string, area: PictureArea): string {
  return partKey(noteId + ':node:' + nodeKey, area, shownPicture(editor, nodeKey));
}

/** Each part of the picture nodeKey with unsent words, newest first. */
function partsWithWords(store: Store, noteId: string, nodeKey: string): { key: string; area: PictureArea; picture: string | null }[] {
  const prefix = noteId + ':node:' + nodeKey + PART_MARK;
  const out: { key: string; area: PictureArea; picture: string | null; at: number }[] = [];
  for (const [key, draft] of store.get(commentDraftAtom)) {
    if (!key.startsWith(prefix) || !(draft.text.trim() || draft.imageUrls?.length)) continue;
    const rest = key.slice(prefix.length);
    const split = rest.indexOf(':');
    const [x, y, w, h] = rest.slice(0, split).split(',').map(Number);
    const area = coerceArea({ x, y, w, h });
    if (area) out.push({ key, area, picture: rest.slice(split + 1) || null, at: draft.savedAt });
  }
  return out.sort((a, b) => b.at - a.at);
}

/** The newest part of the picture shown now with unsent words: the keyboard pick starts on it, so Enter brings them back. */
export function partWithWords(store: Store, noteId: string, nodeKey: string, picture: string | null): PictureArea | null {
  return partsWithWords(store, noteId, nodeKey).find((part) => part.picture === picture)?.area ?? null;
}

/**
 * Words written on a part of a picture replaced since were on a part she can no longer see: they come back on the part
 * she marks now (or the whole picture) when it has none of its own, sent with the picture shown now.
 */
function wordsFromReplacedPicture(store: Store, noteId: string, nodeKey: string, area: PictureArea | null, picture: string | null): void {
  const base = noteId + ':node:' + nodeKey;
  const key = area ? partKey(base, area, picture) : base;
  const held = store.get(commentDraftAtom);
  if (held.has(key)) return;
  const stale = partsWithWords(store, noteId, nodeKey).find((part) => part.picture !== picture);
  if (!stale) return;
  const next = new Map(held);
  next.set(key, held.get(stale.key)!);
  next.delete(stale.key);
  store.set(commentDraftAtom, next);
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

const drafts = new WeakMap<LexicalEditor, { nodeKey: string; area: PictureArea; picture: string | null }>();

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
function holdDraft(editor: LexicalEditor, nodeKey: string, area: PictureArea, picture: string | null, noteId?: string): void {
  drafts.set(editor, { nodeKey, area, picture });
  const base = noteId === undefined ? null : noteId + ':node:' + nodeKey;
  const part = { area, picture };
  if (base) boxParts.set(base, part);
  if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
  const html = document.documentElement;
  let opened = html.hasAttribute(OPEN_ATTR);
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    if (base && boxParts.get(base) === part) boxParts.delete(base);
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

/** Each comment's shape being saved, by note and comment: the newest save's, with its generation. */
const shapes = new Map<string, { area: PictureArea; until: number; generation: number; timer: ReturnType<typeof setTimeout> }>();
const SHAPE_HOLD_MS = 10_000;
let generations = 0;
let shapeGone: () => void = () => {};

/** Calls gone when a held shape expires unread, so the stored one paints again (the painter repaints). */
export function onShapeGone(gone: () => void): void {
  shapeGone = gone;
}

const shapeKey = (docId: string, id: string) => docId + '\n' + id;

export function pendingShape(docId: string, id: string): PictureArea | undefined {
  const shape = shapes.get(shapeKey(docId, id));
  return shape && shape.until >= Date.now() ? shape.area : undefined;
}

/** Shows area for comment id of docId now, until settled; returns the generation a later settle names. */
export function holdShape(docId: string, id: string, area: PictureArea): number {
  const key = shapeKey(docId, id);
  clearTimeout(shapes.get(key)?.timer);
  const generation = ++generations;
  const timer = setTimeout(() => {
    if (shapes.get(key)?.generation !== generation) return;
    shapes.delete(key);
    shapeGone();
  }, SHAPE_HOLD_MS);
  shapes.set(key, { area, until: Date.now() + SHAPE_HOLD_MS, generation, timer });
  return generation;
}

/** The record has the shape, or the save of generation failed: a later save's shape stays. */
export function settleShape(docId: string, id: string, generation?: number): void {
  const key = shapeKey(docId, id);
  const shape = shapes.get(key);
  if (!shape || (generation !== undefined && shape.generation !== generation)) return;
  clearTimeout(shape.timer);
  shapes.delete(key);
}
