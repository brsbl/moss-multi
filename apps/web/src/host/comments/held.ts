// Text a person typed in a comment thread that the thread could not keep (docs/design/comments.md §12): a reply being
// typed, or an edit not yet saved, when the comment it was typed under stops being the same comment, or the person
// can no longer comment. The thread view hands the text here before anything clears it, and the pane offers it back
// until the person dismisses it. Nothing here puts held text anywhere: it reaches a thread only by the person's own
// paste, into the thread they choose. It lives in this window's memory alone; nothing is stored or sent.
import { splitCommentMentionSegments } from '@moss-desktop/renderer/editor/utils/comment-mentions';
import { COMMENT_HELD_ATTR } from '@moss-multi/protocol/dom-contract';
import { useSyncExternalStore } from 'react';
import { markKept } from '../collab/unacked.ts';

/** Why a thread could not keep a text: its first comment is gone, or the person can no longer comment. */
export type HeldCause = 'deleted' | 'read-only';
export type HeldKind = 'reply' | 'edit';
export interface HeldText { id: number; kind: HeldKind; cause: HeldCause; text: string; at: number }

/**
 * What tells one comment record from another: its id, its author, and the marks the DocDO gave it when it wrote it. An
 * edit, a reaction, a resolve, a reopen and a promotion keep these; a record written again under a deleted id gets its
 * own.
 */
export interface Stamped { id: string; createdAt: number; author?: string; seq?: number }

/** A comment as a thread reads it: its first comment carries the thread's id (T9.66). */
interface Threaded extends Stamped { parentId?: string; thread?: string }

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

/** The id a thread's first comment carries (T9.66), or undefined. */
export function threadOf(comment: object | undefined): string | undefined {
  const thread = (comment as { thread?: unknown } | undefined)?.thread;
  return typeof thread === 'string' && thread.length > 0 ? thread : undefined;
}

/**
 * The one first comment in `comments` that carries the thread id `thread`; undefined when `thread` is undefined, when
 * none carries it, or when two do (a catch-up cut into pieces, until its last piece removes the old one).
 */
export function threadHead<T extends Threaded>(thread: string | undefined, comments: Readonly<Record<string, T>>): T | undefined {
  if (thread === undefined) return undefined;
  let head: T | undefined;
  for (const comment of Object.values(comments)) {
    if (comment.parentId !== undefined || threadOf(comment) !== thread) continue;
    if (head) return undefined;
    head = comment;
  }
  return head;
}

/**
 * Where a thread's failed replies are kept for its reply box: under its thread id when its first comment carries one,
 * so they follow the thread through a promotion, else under the first comment's id. A comment id never holds `:`, so
 * the two forms never meet.
 */
export function replySlot(root: { id: string; thread?: unknown }): `reply:${string}` {
  const thread = threadOf(root);
  return thread !== undefined ? `reply:t:${thread}` : `reply:${root.id}`;
}

/**
 * What a thread view does with its texts when the records change (T9.66), `led` being its first comment as the previous
 * commit's records had it: null to keep them; `follow` when that comment is no longer the same record but the first
 * comment that now carries its thread id leads the same thread, and the person can still comment; else `handBack`, with
 * the cause lostUnder gives. Only the server's thread id says that two first comments are one thread.
 */
export function threadChange<T extends Threaded>(
  led: T | undefined, now: Readonly<Record<string, T>>, could: boolean, can: boolean,
): { follow: T } | { handBack: HeldCause } | null {
  const lowered = could && !can;
  if (!led || sameRecord(led, now[led.id])) return lowered ? { handBack: 'read-only' } : null;
  const head = followedHead(led, now);
  if (!head) return { handBack: 'deleted' };
  return lowered ? { handBack: 'read-only' } : { follow: head };
}

/**
 * The first comment that leads the thread of `led` in `now`, when `led` (a first comment as the previous commit's
 * records had it) is no longer the same record there: the one first comment carrying its thread id. Undefined while it
 * is the same record, or when none or two carry the id. A thread view draws this one in the commit that brings the
 * change, so its messages never go without their first comment for a commit.
 */
export function followedHead<T extends Threaded>(led: T | undefined, now: Readonly<Record<string, T>>): T | undefined {
  if (!led || sameRecord(led, now[led.id])) return undefined;
  return threadHead(threadOf(led), now);
}

/**
 * Whether a delete confirmation opened on the comment `opened` may still delete: the record under its id is still that
 * record. A comment written again under its id, even by the same author, is another record, so the confirmation closes.
 */
export const stillConfirming = (opened: Stamped, now: Stamped | undefined): boolean => sameRecord(opened, now);

/**
 * Where an open thread goes when the records change, `activeId` being the comment it is open on: null to stay (that
 * comment is still the record it was, or the previous records did not have it); else the first comment that now
 * carries the thread id its first comment had (T9.66); without one, the oldest reply it had that is still the same
 * record (a root delete promotes it under its own id), else its parent if that is still the same record, else 'close'.
 * Every step compares a record with itself or reads the server's thread id, so a record written again under an id it
 * had, as another comment, is never followed.
 */
export function followOpen<T extends Threaded>(
  previous: Readonly<Record<string, T>>, now: Readonly<Record<string, T>>, activeId: string,
): T | 'close' | null {
  const was = previous[activeId];
  if (!was || sameRecord(was, now[activeId])) return null;
  const first = was.parentId === undefined ? was : previous[was.parentId];
  const head = threadHead(threadOf(first), now);
  if (head) return head.id === activeId ? null : head;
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
export function handBack(docId: string, cause: HeldCause, reply: string, edit: string): boolean {
  const taken: HeldText[] = [];
  const at = Date.now();
  if (edit.trim()) taken.push({ id: nextId++, kind: 'edit', cause, text: edit, at });
  if (reply.trim()) taken.push({ id: nextId++, kind: 'reply', cause, text: reply, at });
  if (!taken.length) return false;
  held.set(docId, [...(held.get(docId) ?? []), ...taken]);
  // Only this window has it: a reload or a closed tab asks first, as for a closed suggestion's text.
  markKept(keptKey(docId), true);
  notify();
  return true;
}

/** The key under which a note's offered texts hold the leave-site guard (unacked.ts). */
export const keptKey = (docId: string): string => `comment-held:${docId}`;

/** The person dismisses one offered text; nothing else discards it. */
export function dismissHeld(docId: string, id: number): void {
  const all = held.get(docId) ?? [];
  const left = all.filter((entry) => entry.id !== id);
  if (left.length === all.length) return;
  if (left.length) held.set(docId, left);
  else {
    held.delete(docId);
    markKept(keptKey(docId), false);
  }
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
  },
  'read-only': {
    reply: 'You can’t comment on this note now, so your reply was not added.',
    edit: 'You can’t comment on this note now, so your changes to your comment were not saved.',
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
 * Whether a press landed on an offered text or its controls. It is the person's way back into the thread they have
 * open, so the thread does not take it for a click away.
 */
export function heldControl(target: EventTarget | null): boolean {
  return typeof Element !== 'undefined' && target instanceof Element && target.closest(`[${COMMENT_HELD_ATTR}]`) !== null;
}
