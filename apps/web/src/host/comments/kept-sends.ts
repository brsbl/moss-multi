// Comments and replies sent and not yet confirmed, kept on the device (kept.ts, docs/design/comments.md §16) until the
// server answers, and sent again when the note opens or the connection comes back; apart from api.ts so the editor
// bundle, whose notes are files, can leave them out.
import type { Anchor } from '@moss-multi/core/anchor-frame';
import type { Doc } from 'yjs';
import { dropFailed, inFlight, pendingRecord, sendOnce, type Completion } from './api.ts';
import { handBack, sameRecord, showOffered, type Stamped } from './held.ts';
import { kept, type Box, type KeptRecord } from './kept.ts';
import type { Minted } from './mint.ts';
import { modelFor } from './model.ts';

type Send = Extract<KeptRecord, { t: 'send' }>;

/** Sending: kept until the server answers, in the same step that lets go of the box's words and the sends it corrects. */
export function keepSent(docId: string, id: string, body: Record<string, unknown>, box: Box, under?: Stamped, retires: readonly string[] = []): void {
  kept.sending(docId, id, box, body, under, retires);
}

const slotOf = (box: Box) => (box.kind === 'reply' ? (`reply:${box.rootId}` as const) : ('root' as const));
const textOf = (send: Send) => (typeof send.body.text === 'string' ? send.body.text : '');

/**
 * Why a reply can no longer go to its thread: the first comment it was written under is gone or written again, or the
 * thread is resolved; null if it can. One sent where the note showed no such comment is the server's to judge.
 */
function threadLost(doc: Doc, send: Send): 'deleted' | 'resolved' | null {
  if (send.box.kind !== 'reply') return null;
  const rootId = send.box.rootId;
  const root = modelFor(doc).record(rootId);
  if (send.under && (!root || root.parentId !== undefined || !sameRecord(send.under, { ...root, id: rootId }))) return 'deleted';
  return root?.resolvedAt ? 'resolved' : null;
}

/**
 * The answer to a send: confirmed, it goes; with no answer it stays to be sent again; refused, its words go back to
 * its box, or are offered back when the box holds newer words. 'offered' tells api.ts the words went to the offer.
 */
export function settleSent(docId: string, doc: Doc, id: string, result: Completion): Completion {
  if (result.ok) {
    kept.confirmed(docId, id);
    return result;
  }
  if (result.error === 'network') return result;
  const send = kept.send(docId, id);
  if (!send) return result;
  // A reply whose thread is gone: its words are offered back (api.ts, or resendKept), which keeps them on the device.
  if (result.error === 'parent-missing' || threadLost(doc, send) === 'deleted') {
    kept.confirmed(docId, id);
    return { ok: false, error: 'parent-missing' };
  }
  const offered = kept.refused(docId, id);
  if (!offered) return result;
  showOffered(docId, [offered]);
  return { ok: false, error: 'offered' };
}

const MAX_SENDING = 2;
let sending = 0;
const waiting: (() => void)[] = [];
const sendingNow = new Set<string>();

async function turn<T>(run: () => Promise<T>): Promise<T> {
  if (sending >= MAX_SENDING) await new Promise<void>((resolve) => waiting.push(resolve));
  sending += 1;
  try {
    return await run();
  } finally {
    sending -= 1;
    waiting.shift()?.();
  }
}

/**
 * Sends again, once each, this tab's kept sends of note docId that are not on their way: a closed tab's taken when the
 * note opened, and this tab's own after the connection came back. A few at a time. The server keeps each proposed id
 * once, so one that landed before answers `exists`. A reply whose thread was deleted or resolved meanwhile is never
 * posted: its words are offered back.
 */
export async function resendKept(docId: string, doc: Doc): Promise<void> {
  await Promise.all(kept.sends(docId).map(async (send) => {
    if (sendingNow.has(send.id) || inFlight(docId, send.id)) return;
    const lost = threadLost(doc, send);
    if (lost) {
      kept.confirmed(docId, send.id);
      dropFailed(docId, slotOf(send.box), [send.id]);
      handBack(docId, lost, textOf(send), '');
      return;
    }
    sendingNow.add(send.id);
    try {
      const model = modelFor(doc);
      const parentId = send.box.kind === 'reply' ? send.box.rootId : undefined;
      if (!model.record(send.id)) {
        const raw = send.body.anchor as Minted | undefined;
        const anchor: Anchor | undefined = raw ? { kind: raw.kind, start: raw.start, end: raw.end, status: 'anchored', quote: raw.quote } : undefined;
        model.addPending(send.id, pendingRecord(textOf(send), parentId), anchor);
      }
      const result = await turn(() => sendOnce(docId, send.id, send.body, model));
      if (!result.ok && result.error === 'network') return;
      // Its answer is in: the failed draft this tab may still hold for it goes, its words being kept or offered.
      dropFailed(docId, slotOf(send.box), [send.id]);
      const settled = settleSent(docId, doc, send.id, result);
      if (!settled.ok && settled.error === 'parent-missing') handBack(docId, 'deleted', textOf(send), '');
    } finally {
      sendingNow.delete(send.id);
    }
  }));
}
