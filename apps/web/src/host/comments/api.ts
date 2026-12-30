// The comment REST calls (docs/design/comments.md §4, §12). A new comment or reply shows at once as pending in the
// doc's model, under the id the composer proposed, until the server's record arrives over the doc socket. An
// `anchor-pending` answer means the server lacks an item the selection names (an edit not yet acked): the call waits
// for this tab's acks and retries, at most 3 times. Any other refusal drops the pending comment and says why, and the
// submit stays as a draft (its text, proposed id and anchor, parent or comment) for the composer to retry. A reply
// whose thread is gone, or whose parent id holds another record than the one it was sent under, is not kept for any
// reply box: its text is offered back to the person (held.ts).
import type { Anchor } from '@moss-multi/core/anchor-frame';
import type { PictureArea } from '@moss-multi/protocol/picture-area';
import type { Doc } from 'yjs';
import { shareToken } from '../media/web-asset-url.ts';
import { refuseInput } from '../refusal.ts';
import { holdShape, PENDING_PICTURE, settleShape } from './areas.ts';
import { handBack, sameRecord, type HeldCause, type Stamped } from './held.ts';
import { kept } from './kept.ts';
import type { Minted } from './mint.ts';
import { modelFor, type CommentRecord } from './model.ts';
import { myPrincipalId } from './people.ts';

const RETRIES = 3;
const ACK_WAIT_MS = 10_000;

/** The doc sessions' ack wait, set by the pane so this module stays free of the socket layer. */
let waitDocsAcked: (docIds: string[], timeoutMs: number) => Promise<boolean> = () => Promise.resolve(true);
export function setAckWaiter(wait: typeof waitDocsAcked): void {
  waitDocsAcked = wait;
}

const REFUSED: Record<string, string> = {
  'anchor-gone': 'The text you commented on is no longer there, so the comment was not added.',
  'anchor-pending': "Your comment couldn't be added yet. Try again in a moment.",
  'too-many-overlapping': 'Too many comments already cover this text.',
  'comment-cap': 'This note has as many comments as it can hold.',
  'doc-cap': 'This note is at its size limit, so the comment was not added.',
  'text-too-long': 'This comment is too long.',
  'quote-too-long': 'That selection is too long to comment on.',
  'parent-missing': 'That thread is gone, so the reply was not added.',
  'rate-limited': "You're commenting faster than this note allows. Try again in a minute.",
  'not-author': 'Only its author can change this comment.',
  'too-many-reactions': 'This comment has as many reactions as it can hold.',
  'not-a-picture': 'That picture is no longer there, so the comment was not changed.',
  'bad-area': "That part of the picture couldn't be used. Try again.",
  'picture-changed': 'The picture was replaced while you were marking it, so nothing was saved. Your words are kept: mark the part again.',
  unauthenticated: 'Sign in to comment.',
  forbidden: "You can't comment on this note.",
};
const FAILED = "Your comment couldn't be saved. Try again.";

async function post(path: string, body: unknown, method = 'POST', keepalive = false): Promise<{ ok: boolean; error?: string }> {
  const share = shareToken();
  try {
    const response = await fetch(path, {
      method,
      // A save made as the page goes (a reshape's last nudge on pagehide) outlives the page.
      ...(keepalive ? { keepalive: true } : {}),
      credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...(share ? { 'x-moss-share': share } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (response.ok) return { ok: true };
    const answer = (await response.json().catch(() => ({}))) as { error?: unknown };
    return { ok: false, error: typeof answer.error === 'string' ? answer.error : String(response.status) };
  } catch {
    return { ok: false, error: 'network' };
  }
}

const now = () => Math.floor(Date.now() / 1000);

function pendingRecord(text: string, parentId?: string): CommentRecord {
  return { author: myPrincipalId() ?? '', text, createdAt: now(), updatedAt: now(), source: 'user', ...(parentId ? { parentId } : {}), reactions: {} };
}

/** The server's answer to a bound composer's submit. */
export type Completion = { ok: true } | { ok: false; error: string };
/** Where a bound composer's draft lives in a doc: the new-comment composer, a thread's reply box, or a comment's edit. */
export type DraftSlot = 'root' | `reply:${string}` | `edit:${string}`;
/**
 * A bound composer's submit, kept until the server takes it: its text, the id it proposed (the edited comment's for an
 * edit), and the minted anchor or the parent. A failure marks it `failed` and keeps it for a retry.
 */
export interface Draft {
  id: string; text: string; anchor?: Minted; parentId?: string; failed?: string; done: Promise<Completion>;
  /** The part of the picture a root covers (comments.md §15), kept with the draft so a retry covers it too. */
  area?: PictureArea;
  /** A reply's: the record under `parentId` when it was sent (comments.md §12), to tell it from another one later. */
  under?: { doc: Doc; record: Stamped | undefined };
}

/**
 * Whether a reply draft's parent id still holds the record the reply was sent under. Any other draft, and a reply sent
 * where the doc showed no record under that id, has nothing to compare and is taken as still under it.
 */
export function stillUnder(draft: Draft): boolean {
  if (!draft.under?.record || draft.parentId === undefined) return true;
  const now = modelFor(draft.under.doc).record(draft.parentId);
  return sameRecord(draft.under.record, now && { id: draft.parentId, ...now });
}

/** Drops `slot`'s failed drafts that `ids` names: their text has gone somewhere else (handed back with a box's text). */
export function dropFailed(docId: string, slot: DraftSlot, ids: Iterable<string>): void {
  const names = new Set(ids);
  for (const draft of failedDrafts(docId, slot)) if (names.has(draft.id)) place(docId, slot, draft, true);
}

/**
 * Drops every draft of `slot`, failed or on its way: an edit box's text was handed back, so none of its saves is
 * given to an edit box again, now or when it fails later.
 */
export function dropAll(docId: string, slot: DraftSlot): void {
  for (const draft of held(docId, slot)) place(docId, slot, draft, true);
}

/**
 * Takes `slot`'s failed replies whose parent id no longer holds the record they were sent under out of the slot and
 * hands their text back (held.ts), so no box under another record is ever given them. Returns the ones still under it.
 */
export function failedUnder(docId: string, slot: DraftSlot): Draft[] {
  const kept: Draft[] = [];
  for (const draft of failedDrafts(docId, slot)) {
    if (stillUnder(draft)) kept.push(draft);
    else {
      place(docId, slot, draft, true);
      handBack(docId, 'deleted', draft.text, '');
    }
  }
  return kept;
}

/** Each slot's submits, oldest first: in flight, or failed and kept until a retry or a later submit replaces them. */
const drafts = new Map<string, Draft[]>();
const draftKey = (docId: string, slot: DraftSlot) => `${docId}\n${slot}`;
const held = (docId: string, slot: DraftSlot): Draft[] => drafts.get(draftKey(docId, slot)) ?? [];

/** The slot's latest submit still held: in flight, or failed. */
export function draftOf(docId: string, slot: DraftSlot): Draft | undefined {
  return held(docId, slot).at(-1);
}

/** The slot's failed submits, oldest first. */
export function failedDrafts(docId: string, slot: DraftSlot): Draft[] {
  return held(docId, slot).filter((draft) => draft.failed !== undefined);
}

/** Who is told when a submit in a slot fails: the composer open on it, whichever instance sent the submit. */
const failureListeners = new Map<string, Set<() => void>>();

/** Calls `listener` each time a submit in `slot` fails; returns the unsubscribe. */
export function onDraftFailed(docId: string, slot: DraftSlot, listener: () => void): () => void {
  const key = draftKey(docId, slot);
  const set = failureListeners.get(key) ?? new Set();
  set.add(listener);
  failureListeners.set(key, set);
  return () => {
    set.delete(listener);
    if (!set.size && failureListeners.get(key) === set) failureListeners.delete(key);
  };
}

/** Puts `entry` last in its slot (the latest submit, whose answer the composer waits on), or with `remove` drops it. */
function place(docId: string, slot: DraftSlot, entry: Draft, remove = false): void {
  const list = held(docId, slot).filter((draft) => draft !== entry);
  if (!remove) list.push(entry);
  if (list.length) drafts.set(draftKey(docId, slot), list);
  else drafts.delete(draftKey(docId, slot));
}

/**
 * Holds `draft` in `slot` while `write` runs: a success clears it and a failure marks it. The slot's failed drafts that
 * `replaces` matches are dropped first, as this submit carries what the composer now holds in their place.
 */
function submit(
  docId: string, slot: DraftSlot, draft: Omit<Draft, 'done' | 'failed'>, write: () => Promise<Completion>, replaces: (old: Draft) => boolean,
): Draft {
  for (const old of failedDrafts(docId, slot)) if (replaces(old)) place(docId, slot, old, true);
  const entry: Draft = { ...draft, done: Promise.resolve<Completion>({ ok: true }) };
  place(docId, slot, entry);
  entry.done = write().then((result) => {
    if (result.ok) place(docId, slot, entry, true);
    else if (entry.parentId !== undefined && (result.error === 'parent-missing' || !stillUnder(entry))) {
      // A reply whose thread is gone, or whose parent id now holds another record: its text goes back to the person
      // (held.ts), and no reply box is told of it.
      place(docId, slot, entry, true);
      handBack(docId, 'deleted', entry.text, '');
    } else {
      entry.failed = result.error;
      for (const listener of [...(failureListeners.get(draftKey(docId, slot)) ?? [])]) listener();
    }
    return result;
  });
  return entry;
}

/**
 * A comment or reply on its way is kept on the device until the server confirms it (comments.md §16): a page that goes
 * before the answer, offline or with the answer lost, leaves it to be sent again, once, under the same id, when the
 * note opens next (resendKept). The box it came from lets its words go: they are in this.
 */
function keepSent(docId: string, id: string, body: Record<string, unknown>): void {
  const text = typeof body.text === 'string' ? body.text : '';
  kept.keep(docId, { kind: 'sent', id, body }, text);
  if (typeof body.parentId === 'string') kept.forgetIf(docId, 'reply:' + body.parentId, text);
  else for (const draft of kept.shownIn(docId)) if (draft.target.kind === 'comment') kept.forgetIf(docId, draft.key, text);
}

/** The answer to a kept send: confirmed, it goes; refused, its words go back to its box, or are offered back. */
function settleSent(docId: string, id: string, body: Record<string, unknown>, result: Completion): void {
  if (!result.ok && result.error === 'network') return;
  kept.forget(docId, 'sent:' + id);
  if (result.ok) return;
  const text = typeof body.text === 'string' ? body.text : '';
  const anchor = body.anchor as Minted | undefined;
  if (typeof body.parentId === 'string') kept.keep(docId, { kind: 'reply', rootId: body.parentId }, text);
  else if (anchor) kept.keep(docId, { kind: 'comment', anchor: anchor as Minted, ...(body.area ? { area: body.area as PictureArea } : {}) }, text);
}

const causeOf = (error: string): HeldCause => (error === 'forbidden' || error === 'unauthenticated' ? 'read-only' : 'gone');

/**
 * Sends again, once, a comment or reply a page left kept before the server confirmed it. The server keeps each
 * proposed id once, so one that landed before the page went answers `exists` and lands nothing more. Refused, its
 * words are offered back to copy; with no network, it stays kept for the next open.
 */
export async function resendKept(docId: string, doc: Doc, id: string, body: Record<string, unknown>): Promise<Completion> {
  const text = typeof body.text === 'string' ? body.text : '';
  const parentId = typeof body.parentId === 'string' ? body.parentId : undefined;
  const raw = body.anchor as Minted | undefined;
  if (!modelFor(doc).record(id)) {
    const anchor: Anchor | undefined = raw ? { kind: raw.kind, start: raw.start, end: raw.end, status: 'anchored', quote: raw.quote } : undefined;
    modelFor(doc).addPending(id, pendingRecord(text, parentId), anchor);
  }
  const result = await send(docId, doc, id, body);
  if (!result.ok && result.error !== 'network') {
    // send kept the words for its box; a box nobody has open offers them back instead.
    if (parentId) kept.forget(docId, 'reply:' + parentId);
    else for (const draft of kept.shownIn(docId)) if (draft.target.kind === 'comment' && draft.text === text) kept.forget(docId, draft.key);
    handBack(docId, causeOf(result.error), parentId ? text : '', '', parentId ? '' : text);
  }
  return result;
}

async function send(docId: string, doc: Doc, id: string, body: Record<string, unknown>): Promise<Completion> {
  const model = modelFor(doc);
  keepSent(docId, id, body);
  const result = await sendOnce(docId, id, body, model);
  settleSent(docId, id, body, result);
  return result;
}

async function sendOnce(docId: string, id: string, body: Record<string, unknown>, model: ReturnType<typeof modelFor>): Promise<Completion> {
  for (let attempt = 0; ; attempt += 1) {
    const result = await post(`/api/docs/${encodeURIComponent(docId)}/comments`, { id, ...body });
    // A lost answer to a write that landed: the record is already here.
    if (result.ok || result.error === 'exists') return { ok: true };
    if (result.error === 'anchor-pending' && attempt < RETRIES && (await waitDocsAcked([docId], ACK_WAIT_MS))) {
      // Acked here can still be in flight to the DocDO's store; give it a beat.
      await new Promise((resolve) => setTimeout(resolve, 250 * (attempt + 1)));
      continue;
    }
    model.dropPending(id);
    // A reply refused because its thread is gone is offered back in one sentence of its own (held.ts) instead.
    if (!(body.parentId !== undefined && result.error === 'parent-missing')) refuseInput(REFUSED[result.error ?? ''] ?? FAILED);
    return { ok: false, error: result.error ?? 'failed' };
  }
}

const sameAnchor = (a: Minted, b: Minted) => a.kind === b.kind && a.start === b.start && a.end === b.end;
const sameArea = (a: PictureArea | undefined, b: PictureArea | undefined) =>
  a === b || (!!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h);

/** A part as sent: with the key of the picture it was drawn on, so a picture replaced meanwhile refuses it. */
const drawn = (area: PictureArea, drawnOn: string | undefined) => (drawnOn ? { ...area, picture: drawnOn } : area);

/**
 * Creates a root comment on `minted`; it paints at once. A resubmit of the same text on the same anchor is the same
 * comment: one still in flight is not sent again, and a failed one is retried under its proposed id, so a write whose
 * answer was lost lands once. Any other text is a new comment, and replaces the anchor's failed drafts.
 */
export function createComment(docId: string, doc: Doc, minted: Minted, text: string, area?: PictureArea, drawnOn?: string): string {
  const onAnchor = (draft: Draft) => draft.anchor !== undefined && sameAnchor(draft.anchor, minted) && sameArea(draft.area, area);
  const same = held(docId, 'root').filter((draft) => onAnchor(draft) && draft.text === text);
  const inFlight = same.find((draft) => draft.failed === undefined);
  if (inFlight) {
    place(docId, 'root', inFlight);
    return inFlight.id;
  }
  const id = same[0]?.id ?? crypto.randomUUID();
  const anchor: Anchor = { kind: minted.kind, start: minted.start, end: minted.end, status: 'anchored', quote: minted.quote };
  // A pending area has no picture key yet: it paints as drawn, never as "picture changed".
  modelFor(doc).addPending(id, { ...pendingRecord(text), ...(area ? { area: { ...area, picture: PENDING_PICTURE } } : {}) }, anchor);
  submit(docId, 'root', { id, text, anchor: minted, ...(area ? { area } : {}) }, () =>
    send(docId, doc, id, { text, anchor: { kind: minted.kind, start: minted.start, end: minted.end, quote: minted.quote }, ...(area ? { area: drawn(area, drawnOn) } : {}) }), onAnchor);
  return id;
}

/**
 * Changes the part of the picture the caller's own comment covers (comments.md §15). The new shape shows at once and
 * stays until the record has it; a refused save puts the stored one back and says why.
 */
export async function reshapeArea(docId: string, id: string, area: PictureArea, drawnOn?: string): Promise<Completion> {
  holdShape(id, area);
  const result = await post(commentPath(docId, id), { area: drawn(area, drawnOn) }, 'PATCH', true);
  if (result.ok) return { ok: true };
  settleShape(id);
  refuseInput(REFUSED[result.error ?? ''] ?? "That comment couldn't be changed. Try again.");
  return { ok: false, error: result.error ?? 'failed' };
}

/** The failed drafts a reply box holds (it was offered their text), per thread, while its submit runs: `carrying`. */
const carried = new Map<string, ReadonlySet<string>>();

/** Runs `send` with the reply box of `parentId` holding the failed drafts `ids`, so the reply it sends replaces them. */
export function carrying<T>(docId: string, parentId: string, ids: Iterable<string>, send: () => T): T {
  const key = draftKey(docId, `reply:${parentId}`);
  carried.set(key, new Set(ids));
  try {
    return send();
  } finally {
    carried.delete(key);
  }
}

/**
 * Adds a reply to the thread `parentId`; it shows at once. Each submit is its own reply, even while an earlier one is
 * in flight. A resubmit of a failed reply's exact text retries it under its proposed id. It replaces only that draft
 * and the failed drafts its reply box holds (`carrying`); any other failed reply stays to be offered.
 */
export function replyTo(docId: string, doc: Doc, parentId: string, text: string): string {
  const slot: DraftSlot = `reply:${parentId}`;
  const holds = carried.get(draftKey(docId, slot)) ?? new Set<string>();
  const failed = failedDrafts(docId, slot).filter((draft) => draft.text === text);
  const id = (failed.find((draft) => holds.has(draft.id)) ?? failed[0])?.id ?? crypto.randomUUID();
  const parent = modelFor(doc).record(parentId);
  const under = { doc, record: parent && { id: parentId, author: parent.author, seq: parent.seq, createdAt: parent.createdAt } };
  modelFor(doc).addPending(id, pendingRecord(text, parentId));
  submit(docId, slot, { id, text, parentId, under }, () => send(docId, doc, id, { text, parentId }), (old) => old.id === id || holds.has(old.id));
  return id;
}

/** Resolves or reopens a thread; the change arrives with the record. */
export async function resolveThread(docId: string, rootId: string, resolved: boolean): Promise<void> {
  const result = await post(`/api/docs/${encodeURIComponent(docId)}/comments/${encodeURIComponent(rootId)}/resolve`, { resolved });
  if (!result.ok) refuseInput(REFUSED[result.error ?? ''] ?? "That thread couldn't be updated. Try again.");
}

const commentPath = (docId: string, id: string) => `/api/docs/${encodeURIComponent(docId)}/comments/${encodeURIComponent(id)}`;

/** Each comment's last edit save, which the next one waits for: the server keeps whichever text arrives last. */
const editTail = new Map<string, Promise<Completion>>();
/** Each comment's text as this tab's last landed save left it. */
const landedEdit = new Map<string, string>();

/**
 * Whether saving `text` over comment `id`, stored as `stored`, needs a write: it differs from the stored text, from
 * the text this tab's saves in flight (else its last landed one) leave, or a save of it failed and waits for a retry.
 */
export function editNeedsSave(docId: string, id: string, text: string, stored: string): boolean {
  const key = draftKey(docId, `edit:${id}`);
  const list = held(docId, `edit:${id}`);
  if (text !== stored || list.some((draft) => draft.failed !== undefined)) return true;
  const leaves = list.filter((draft) => draft.failed === undefined).at(-1)?.text ?? landedEdit.get(key);
  return leaves !== undefined && leaves !== text;
}

/**
 * Rewrites the caller's own comment; the new text arrives with the record. Saves of one comment go out one at a time, in
 * the order they were made, so an older revision never lands after a newer one, and a save that lands supersedes the
 * comment's earlier failed ones.
 */
export function editComment(docId: string, id: string, text: string): Promise<Completion> {
  const slot: DraftSlot = `edit:${id}`;
  const key = draftKey(docId, slot);
  const before = editTail.get(key);
  const { done } = submit(docId, slot, { id, text }, async () => {
    if (before) await before;
    const result = await post(commentPath(docId, id), { text }, 'PATCH');
    if (result.ok) {
      landedEdit.set(key, text);
      for (const old of failedDrafts(docId, slot)) place(docId, slot, old, true);
      return { ok: true };
    }
    refuseInput(REFUSED[result.error ?? ''] ?? "That comment couldn't be edited. Try again.");
    return { ok: false, error: result.error ?? 'failed' };
  }, () => true);
  editTail.set(key, done);
  void done.then(() => {
    if (editTail.get(key) === done) editTail.delete(key);
  });
  return done;
}

/** Deletes the caller's own comment, or with `thread` their whole thread; the deletion arrives with the records. */
export async function deleteComment(docId: string, id: string, scope: 'comment' | 'thread'): Promise<void> {
  const result = await post(`${commentPath(docId, id)}${scope === 'thread' ? '?scope=thread' : ''}`, undefined, 'DELETE');
  if (!result.ok) refuseInput(REFUSED[result.error ?? ''] ?? "That comment couldn't be deleted. Try again.");
}

/** Adds (`on`) or removes the caller's reaction `emoji`. */
export async function reactTo(docId: string, id: string, emoji: string, on: boolean): Promise<void> {
  const result = await post(`${commentPath(docId, id)}/reactions`, { emoji, on });
  if (!result.ok) refuseInput(REFUSED[result.error ?? ''] ?? "That reaction couldn't be saved. Try again.");
}
