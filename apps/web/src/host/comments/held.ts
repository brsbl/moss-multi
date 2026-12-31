// Text a person typed in a comment thread that the thread could not keep (docs/design/comments.md §12): a reply being
// typed, or an edit not yet saved, when the comment it was typed under stops being the same comment, or the person
// can no longer comment. The thread view hands the text here before anything clears it, and the pane offers it back
// until the person dismisses it. Nothing here puts held text anywhere: it reaches a thread only by the person's own
// paste, into the thread they choose. Words the device kept (kept.ts) are offered here too, and stay on the device
// until she dismisses them; the rest lives in this window's memory alone. Nothing here is sent.
import { splitCommentMentionSegments } from '@moss-desktop/renderer/editor/utils/comment-mentions';
import { COMMENT_HELD_ATTR, KEEPS_THREAD_ATTR } from '@moss-multi/protocol/dom-contract';
import { useSyncExternalStore } from 'react';
import { markKept } from '../collab/unacked.ts';
import { kept, type Offer } from './kept.ts';

/**
 * Why a thread could not keep a text: its first comment is gone, or the person can no longer comment; or the device
 * kept it from a box that went without sending it or without the server's answer.
 */
export type HeldCause = 'deleted' | 'read-only' | 'kept';
export type HeldKind = 'reply' | 'edit' | 'comment';
/** `oid`: the device keeps it too, until she dismisses it (kept.ts). */
export interface HeldText { id: number; kind: HeldKind; cause: HeldCause; text: string; at: number; oid?: string }

/**
 * What tells one comment record from another: its id, its author, and the marks the DocDO gave it when it wrote it. An
 * edit, a reaction, a resolve, a reopen and a promotion keep these; a record written again under a deleted id gets its
 * own.
 */
export interface Stamped { id: string; createdAt: number; author?: string; seq?: number }

/** A comment this window proposed and the server has not written yet carries no write order (atoms.ts). */
const unwritten = (comment: Stamped): boolean => comment.seq === undefined || comment.seq === Number.MAX_SAFE_INTEGER;

/** Whether `now` is the record `was`: the same id and author, and the same write unless `was` was not written yet. */
export function sameRecord(was: Stamped, now: Stamped | undefined): boolean {
  if (!now || now.id !== was.id || now.author !== was.author) return false;
  return unwritten(was) || (now.seq === was.seq && now.createdAt === was.createdAt);
}

/**
 * Whether a thread view's texts must be handed back now, and why. `led` is the thread's first comment as the previous
 * commit's records had it (none if they did not have it), `now` the record under that id now, `could` and `can`
 * whether the person could and can comment. It compares one record with itself at two moments, and never asks which
 * thread a text belongs to.
 */
export function lostUnder(led: Stamped | undefined, now: Stamped | undefined, could: boolean, can: boolean): HeldCause | null {
  if (led && !sameRecord(led, now)) return 'deleted';
  if (could && !can) return 'read-only';
  return null;
}

/**
 * Whether a delete confirmation opened on the comment `opened` may still delete: the record under its id is still that
 * record. A comment written again under its id, even by the same author, is another record, so the confirmation closes.
 */
export const stillConfirming = (opened: Stamped, now: Stamped | undefined): boolean => sameRecord(opened, now);

interface Threaded extends Stamped { parentId?: string }

/**
 * Where an open thread goes when the records change, `activeId` being the comment it is open on: null to stay (that
 * comment is still the record it was, or the previous records did not have it), else the oldest reply it had that is
 * still the same record (a root delete promotes it under its own id), else its parent if that is still the same
 * record, else 'close'. Every step compares a record with itself, so a record written again under an id it had, as
 * another comment, is never followed.
 */
export function followOpen<T extends Threaded>(
  previous: Readonly<Record<string, T>>, now: Readonly<Record<string, T>>, activeId: string,
): T | 'close' | null {
  const was = previous[activeId];
  if (!was || sameRecord(was, now[activeId])) return null;
  const order = (c: T) => c.seq ?? 0;
  const reply = Object.values(previous)
    .filter((c) => c.parentId === activeId && sameRecord(c, now[c.id]))
    .sort((a, b) => a.createdAt - b.createdAt || order(a) - order(b))[0];
  if (reply) return now[reply.id]!;
  const parent = was.parentId === undefined ? undefined : previous[was.parentId];
  if (parent && sameRecord(parent, now[parent.id])) return now[parent.id]!;
  return 'close';
}

const held = new Map<string, HeldText[]>();
const listeners = new Set<() => void>();
const NONE: HeldText[] = [];
let nextId = 1;

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/**
 * Takes a thread view's texts: the reply box's and an edit's that still needs a save, each kept as typed unless it is
 * blank. True when it took anything.
 */
export function handBack(docId: string, cause: HeldCause, reply: string, edit: string, oids: { reply?: string | undefined; edit?: string | undefined } = {}): boolean {
  const taken: HeldText[] = [];
  const at = Date.now();
  if (edit.trim()) taken.push({ id: nextId++, kind: 'edit', cause, text: edit, at, oid: oids.edit });
  if (reply.trim()) taken.push({ id: nextId++, kind: 'reply', cause, text: reply, at, oid: oids.reply });
  return show(docId, taken);
}

/** Offers the words the device kept for `docId` (kept.ts's take). */
export function offerKept(docId: string, offers: readonly Offer[]): boolean {
  const kind = (box: string): HeldKind => (box.startsWith('reply:') ? 'reply' : box.startsWith('edit:') ? 'edit' : 'comment');
  return show(docId, offers.map(({ oid, box, text, at }) => ({ id: nextId++, kind: kind(box), cause: 'kept', text, at, oid })));
}

function show(docId: string, taken: HeldText[]): boolean {
  if (!taken.length) return false;
  held.set(docId, [...(held.get(docId) ?? []), ...taken]);
  guard(docId);
  notify();
  return true;
}

/** What only this window has, the device not keeping it, asks first at a reload or a closed tab, as a closed suggestion's text does. */
const guard = (docId: string) => markKept(keptKey(docId), (held.get(docId) ?? []).some((entry) => !entry.oid || !kept.saved(docId, entry.oid)));
kept.changed = () => { for (const docId of held.keys()) guard(docId); };

/** The key under which a note's offered texts hold the leave-site guard (unacked.ts). */
export const keptKey = (docId: string): string => `comment-held:${docId}`;

/** The person dismisses one offered text; nothing else discards it. */
export function dismissHeld(docId: string, id: number): void {
  const all = held.get(docId) ?? [];
  const left = all.filter((entry) => entry.id !== id);
  if (left.length === all.length) return;
  const oid = all.find((entry) => entry.id === id)?.oid;
  if (oid) kept.dismiss(docId, oid);
  if (left.length) held.set(docId, left);
  else held.delete(docId);
  guard(docId);
  notify();
}

export const heldOf = (docId: string): HeldText[] => held.get(docId) ?? NONE;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useHeld(docId: string | null): HeldText[] {
  return useSyncExternalStore(subscribe, () => (docId ? heldOf(docId) : NONE), () => NONE);
}

const BECAUSE: Record<HeldCause, Record<HeldKind, string>> = {
  deleted: {
    reply: 'The comment you were replying to was deleted, so your reply was not added.',
    edit: 'A comment in this thread was deleted while you were editing, so your changes were not saved.',
    comment: 'What you were commenting on was deleted, so your comment was not added.',
  },
  'read-only': {
    reply: 'You can’t comment on this note now, so your reply was not added.',
    edit: 'You can’t comment on this note now, so your changes to your comment were not saved.',
    comment: 'You can’t comment on this note now, so your comment was not added.',
  },
  kept: {
    reply: 'You didn’t send this reply.',
    edit: 'You didn’t save this edit.',
    comment: 'You didn’t send this comment.',
  },
};

/** The one sentence an offered text is shown under. */
export const heldNotice = (entry: Pick<HeldText, 'cause' | 'kind'>): string => BECAUSE[entry.cause][entry.kind];

/**
 * The text as a person reads it: a mention as its "@Name", without the marks and the id the stored form carries, and
 * each space as a space (WebKit's editing can leave a typed space in a reply box as a no-break space).
 */
export function shownText(text: string): string {
  return splitCommentMentionSegments(text).map((segment) => segment.value).join('').replace(/\u00a0/g, ' ');
}

/**
 * Whether a press landed on an offered text or its controls, or anywhere inside a notice of the notice stack. Neither
 * is a click away from the thread the person has open, so the thread stays open with what is typed in it.
 */
export function heldControl(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element && target.closest(`[${COMMENT_HELD_ATTR}], [${KEEPS_THREAD_ATTR}]`) !== null;
}
