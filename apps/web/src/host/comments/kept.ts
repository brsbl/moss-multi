// Words typed in comment boxes, kept on this device as they are typed (docs/design/comments.md §16): a new comment's,
// a reply's or an edit's, a comment or reply sent and not yet confirmed, and words offered back to copy. Each is one
// record in the comment journal (unsent/journal.ts, device.comments), sealed and written to localStorage in the same
// moment as the keystroke, so a page torn down at once (a frame removed, a phone closing it, a reload) loses none of
// it. There is no other store. A record goes only when the server confirms it, when she empties or discards its box
// or dismisses what was offered, or once a sign-out has succeeded (device.ts discardKept). Each tab owns the records it
// wrote, under its owner lock; a tab that has gone leaves them for the next tab that opens the note.
import type { PictureArea } from '@moss-multi/protocol/picture-area';
import { deviceReady, isDiscarded, onDiscard, ownerLock, type Device } from '../collab/unsent/device.ts';
import type { Journal } from '../collab/unsent/journal.ts';
import type { HeldCause, HeldKind, Stamped } from './held.ts';
import type { Minted } from './mint.ts';

/** A comment box: a new comment's on its place (words, or a block and the part of its picture), a reply's, an edit's. */
export type Box =
  | { kind: 'comment'; anchor: Minted; area?: PictureArea }
  | { kind: 'reply'; rootId: string }
  | { kind: 'edit'; commentId: string };

/** A box's identity in its note: two boxes never share one, so the same words in two boxes stay apart. */
export function boxKey(box: Box): string {
  if (box.kind === 'reply') return 'reply:' + box.rootId;
  if (box.kind === 'edit') return 'edit:' + box.commentId;
  const { area } = box;
  return 'comment:' + box.anchor.kind + ':' + box.anchor.start + ':' + box.anchor.end + (area ? ':' + [area.x, area.y, area.w, area.h].join(',') : '');
}

/** What is kept: a box's words, a send waiting for its answer, or words offered back until she dismisses them. */
export type KeptRecord =
  | { t: 'draft'; box: Box; text: string; at: number }
  | { t: 'send'; id: string; box: Box; body: Record<string, unknown>; under?: Stamped; at: number }
  | { t: 'offered'; oid: string; kind: HeldKind; cause: HeldCause; text: string; at: number };

export type Offered = Extract<KeptRecord, { t: 'offered' }>;

const keyOf = (record: KeptRecord): string =>
  record.t === 'draft' ? 'draft:' + boxKey(record.box) : record.t === 'send' ? 'send:' + record.id : 'offered:' + record.oid;

/** The format a record is written in, as the journal entry's protocol: one this build cannot read is left alone. */
export const RECORD_VERSION = 1;

export interface KeptPlace {
  device: Device;
  journal: Journal;
}

/** What another tab, gone now, left for a note: drafts for its boxes, words to offer back, sends to send again. */
export interface Taken {
  drafts: Extract<KeptRecord, { t: 'draft' }>[];
  offered: Offered[];
  sends: Extract<KeptRecord, { t: 'send' }>[];
}

interface Held {
  record: KeptRecord;
  /** Its copy in the journal; null until one is written. */
  name: string | null;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const textOf = (record: KeptRecord): string => (record.t === 'send' ? (typeof record.body.text === 'string' ? record.body.text : '') : record.text);
const heldKind = (box: Box): HeldKind => (box.kind === 'reply' ? 'reply' : box.kind === 'edit' ? 'edit' : 'comment');
const claimLock = (account: string, doc: string): string => 'moss-multi:comment-journal:claim:' + account + ':' + doc;

/** One tab's kept comment words, by note. */
export class KeptComments {
  #tab: string | null = null;
  /** This tab's id, made on first use: the server's render loads this module, and a Worker makes no random value then. */
  get tab(): string {
    return (this.#tab ??= crypto.randomUUID());
  }
  readonly #notes = new Map<string, Map<string, Held>>();
  #place: KeptPlace | null = null;
  #starting: Promise<KeptPlace | null> | null = null;
  #stopped = false;
  #seq = 0;
  /** Records whose newest version is not written yet: the next change, or a key stream made, writes them. */
  readonly #unwritten = new Set<Held>();

  constructor(private readonly placeOf: () => Promise<KeptPlace | null>) {
    // A sign-out that succeeded, in this tab or another: nothing more is kept (device.ts clears the journal).
    onDiscard(() => this.stop());
  }

  /** Resolves once this tab can write: its owner lock is held and every change made before is written. */
  started(): Promise<KeptPlace | null> {
    this.#starting ??= this.placeOf().then(async (place) => {
      if (!place) return null;
      await place.device.locks.hold(ownerLock(this.tab)).catch(() => undefined);
      this.#place = place;
      for (const [doc, held] of this.#notes) for (const entry of held.values()) if (!entry.name) this.#write(doc, entry);
      return place;
    }).catch(() => null);
    return this.#starting;
  }

  #note(doc: string): Map<string, Held> {
    let held = this.#notes.get(doc);
    if (!held) this.#notes.set(doc, (held = new Map()));
    return held;
  }

  /** Writes entry's record now; the copy it replaces goes only once the new one is written. */
  #write(doc: string, entry: Held): void {
    const place = this.#place;
    if (!place || this.#stopped || isDiscarded()) return;
    const { device, journal } = place;
    const name = journal.write({ account: device.account, doc, owner: this.tab, seq: this.#seq++, at: entry.record.at, protocol: RECORD_VERSION }, encoder.encode(JSON.stringify(entry.record)));
    // None could be written (no key stream yet, or full): the older copy stays. It is tried once more when a key
    // stream is ready, and again with the next change.
    if (!name) {
      if (!this.#unwritten.has(entry)) {
        this.#unwritten.add(entry);
        void journal.ready().then(() => {
          if (this.#notes.get(doc)?.get(keyOf(entry.record)) === entry && this.#unwritten.has(entry) && !entry.name) this.#write(doc, entry);
        });
      }
      return;
    }
    this.#unwritten.delete(entry);
    const old = entry.name;
    entry.name = name;
    if (old) journal.remove(old);
  }


  /** Puts record in place of the one under its key (null: lets it go). */
  #set(doc: string, key: string, record: KeptRecord | null): void {
    if (this.#stopped || isDiscarded()) return;
    const held = this.#note(doc);
    const was = held.get(key);
    if (!record) {
      held.delete(key);
      if (was?.name) this.#place?.journal.remove(was.name);
      if (was) this.#unwritten.delete(was);
      return;
    }
    const entry: Held = { record, name: was?.name ?? null };
    if (was) this.#unwritten.delete(was);
    held.set(key, entry);
    this.#write(doc, entry);
    void this.started();
  }

  #get(doc: string, key: string): KeptRecord | undefined {
    return this.#notes.get(doc)?.get(key)?.record;
  }

  /** The box now holds text; blank text is her emptying it, and lets its words go. */
  keep(doc: string, box: Box, text: string): void {
    this.#set(doc, 'draft:' + boxKey(box), text.trim() ? { t: 'draft', box, text, at: Date.now() } : null);
  }

  /** The words this tab keeps for box, if any. */
  draft(doc: string, box: Box): string | null {
    const record = this.#get(doc, 'draft:' + boxKey(box));
    return record?.t === 'draft' ? record.text : null;
  }

  /**
   * Sending the box's words as comment id: in one step the send is kept, the box's words that it carries go, and the
   * sends it corrects (`retires`, earlier versions that failed) go, so none of them is sent again.
   */
  sending(doc: string, id: string, box: Box, body: Record<string, unknown>, under?: Stamped, retires: readonly string[] = []): void {
    const send: KeptRecord = { t: 'send', id, box, body, ...(under ? { under } : {}), at: Date.now() };
    this.#set(doc, keyOf(send), send);
    const draft = this.draft(doc, box);
    if (draft !== null && draft.trim() === textOf(send).trim()) this.keep(doc, box, '');
    for (const old of retires) if (old !== id) this.#set(doc, 'send:' + old, null);
  }

  /** This tab's sends of note doc still waiting for an answer, oldest first. */
  sends(doc: string): Extract<KeptRecord, { t: 'send' }>[] {
    return [...(this.#notes.get(doc)?.values() ?? [])].map((entry) => entry.record)
      .filter((record): record is Extract<KeptRecord, { t: 'send' }> => record.t === 'send').sort((a, b) => a.at - b.at);
  }

  send(doc: string, id: string): Extract<KeptRecord, { t: 'send' }> | undefined {
    const record = this.#get(doc, 'send:' + id);
    return record?.t === 'send' ? record : undefined;
  }

  /** The server has comment id: its send goes. */
  confirmed(doc: string, id: string): void {
    this.#set(doc, 'send:' + id, null);
  }

  /**
   * The server refused send id: its words become its box's draft again when the box holds none, and are offered back
   * when it does, so nothing newer is touched. Returns what was offered, for the pane to show (held.ts showOffered).
   */
  refused(doc: string, id: string): Offered | null {
    const send = this.send(doc, id);
    if (!send) return null;
    const text = textOf(send);
    const newer = this.draft(doc, send.box);
    if (newer === null || !newer.trim()) {
      // The draft is written before the send goes: in one step, with no moment where neither is kept.
      this.keep(doc, send.box, text);
      this.confirmed(doc, id);
      return null;
    }
    const offered = newer.includes(text.trim()) ? null : this.offer(doc, heldKind(send.box), 'refused', text);
    this.confirmed(doc, id);
    return offered;
  }

  /** Words offered back to copy, kept until she dismisses them. */
  offer(doc: string, kind: HeldKind, cause: HeldCause, text: string): Offered {
    const record: Offered = { t: 'offered', oid: crypto.randomUUID(), kind, cause, text, at: Date.now() };
    this.#set(doc, keyOf(record), record);
    return record;
  }

  dismiss(doc: string, oid: string): void {
    this.#set(doc, 'offered:' + oid, null);
  }

  /**
   * Opening note doc: takes what tabs no longer open left for it. A gone tab's draft goes in its box when this tab has
   * no words there; else it is offered back, never written over this tab's newer words. Its sends and offered words
   * become this tab's. Each is written as this tab's before the gone tab's copy goes.
   */
  async take(doc: string): Promise<Taken> {
    const taken: Taken = { drafts: [], offered: [], sends: [] };
    const place = await this.started();
    if (!place || this.#stopped || isDiscarded()) return taken;
    const { device, journal } = place;
    try {
      await device.locks.exclusive(claimLock(device.account, doc), async () => {
        const live = await device.locks.held();
        const found: { name: string; record: KeptRecord }[] = [];
        for (const { name, copy } of journal.list(device.account)) {
          if (copy.doc !== doc || copy.owner === this.tab || live.has(ownerLock(copy.owner))) continue;
          if (copy.protocol > RECORD_VERSION) continue;
          try {
            found.push({ name, record: JSON.parse(decoder.decode(await journal.open(copy))) as KeptRecord });
          } catch {
            // Sealed under a key this account no longer has: it can never be read.
            journal.remove(name);
          }
        }
        found.sort((a, b) => b.record.at - a.record.at);
        for (const { name, record } of found) {
          if (this.#stopped || isDiscarded()) return;
          if (record.t === 'draft') {
            const mine = this.draft(doc, record.box);
            if (mine === null || !mine.trim()) {
              this.#set(doc, keyOf(record), record);
              taken.drafts.push(record);
            } else if (!mine.includes(record.text.trim())) {
              taken.offered.push(this.offer(doc, heldKind(record.box), 'tab', record.text));
            }
          } else if (record.t === 'send') {
            if (!this.send(doc, record.id)) {
              this.#set(doc, keyOf(record), record);
              taken.sends.push(record);
            }
          } else if (!this.#get(doc, keyOf(record))) {
            this.#set(doc, keyOf(record), record);
            taken.offered.push(record);
          }
          journal.remove(name);
        }
        // A box whose words are exactly a send's that goes again (a failed send's words given back to retry it): the
        // send carries them, so the box does not come back with them to be sent twice.
        for (const send of this.sends(doc)) {
          if (this.draft(doc, send.box)?.trim() !== textOf(send).trim()) continue;
          this.keep(doc, send.box, '');
          taken.drafts = taken.drafts.filter((draft) => boxKey(draft.box) !== boxKey(send.box));
        }
      });
    } catch {
      // No lock: the next open takes them.
    }
    return taken;
  }

  /** After a sign-out has succeeded: nothing more is kept in this tab (the journal is cleared by device.ts). */
  stop(): void {
    this.#stopped = true;
    this.#notes.clear();
    this.#unwritten.clear();
  }
}

/** This tab's kept comment words. */
export const kept = new KeptComments(async () => {
  const device = await deviceReady();
  return device?.comments ? { device, journal: device.comments } : null;
});
