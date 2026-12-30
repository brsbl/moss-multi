// Comments and replies sent and not yet confirmed, kept on the device (kept.ts, docs/design/comments.md §16), apart
// from api.ts so the editor bundle, whose notes are files, can leave them out.
import type { Anchor } from '@moss-multi/core/anchor-frame';
import type { PictureArea } from '@moss-multi/protocol/picture-area';
import type { Doc } from 'yjs';
import { pendingRecord, send, type Completion } from './api.ts';
import { handBack, type HeldCause } from './held.ts';
import { kept } from './kept.ts';
import type { Minted } from './mint.ts';
import { modelFor } from './model.ts';

/** The answer to a send, as api.ts's Completion. */
type Answer = { ok: true } | { ok: false; error: string };

/**
 * A comment or reply on its way is kept on the device until the server confirms it (comments.md §16): a page that goes
 * before the answer, offline or with the answer lost, leaves it to be sent again, once, under the same id, when the
 * note opens next (resendKept). The box it came from lets its words go: they are in this.
 */
export function keepSent(docId: string, id: string, body: Record<string, unknown>): void {
  const text = typeof body.text === 'string' ? body.text : '';
  kept.keep(docId, { kind: 'sent', id, body }, text);
  if (typeof body.parentId === 'string') kept.forgetIf(docId, 'reply:' + body.parentId, text);
  else for (const draft of kept.shownIn(docId)) if (draft.target.kind === 'comment') kept.forgetIf(docId, draft.key, text);
}

/** The answer to a kept send: confirmed, it goes; refused, its words go back to its box, or are offered back. */
export function settleSent(docId: string, id: string, body: Record<string, unknown>, result: Answer): void {
  if (!result.ok && result.error === 'network') return;
  kept.forget(docId, 'sent:' + id);
  if (result.ok) return;
  const text = typeof body.text === 'string' ? body.text : '';
  const anchor = body.anchor as Minted | undefined;
  if (typeof body.parentId === 'string') kept.keep(docId, { kind: 'reply', rootId: body.parentId }, text);
  else if (anchor) kept.keep(docId, { kind: 'comment', anchor: anchor as Minted, ...(body.area ? { area: body.area as PictureArea } : {}) }, text);
}

/** A kept send sent again was refused: its words are offered back, so no box keeps them too. */
function refusedResend(docId: string, parentId: string | undefined, text: string): void {
  if (parentId) kept.forget(docId, 'reply:' + parentId);
  else for (const draft of kept.shownIn(docId)) if (draft.target.kind === 'comment' && draft.text === text) kept.forget(docId, draft.key);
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
    refusedResend(docId, parentId, text);
    handBack(docId, causeOf(result.error), parentId ? text : '', '', parentId ? '' : text);
  }
  return result;
}

