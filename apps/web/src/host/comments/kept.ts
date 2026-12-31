// Words typed in a comment box, kept on the device as they are typed (docs/design/comments.md §16): a sealed record per
// opening of a box and page in the comment journal (collab/unsent/journal.ts), written in the same moment as the
// keystroke, each over its own copy. A send is a record of its own until the server confirms it. Nothing here puts words
// in a box or sends them: what a gone page left, or a box of this page no longer shows, is offered back in the note's
// held card when she opens the note again (held.ts), until she dismisses it.
import { deviceReady, onDiscard, onJournalFull, type Device } from '../collab/unsent/device.ts';

/**
 * A record: an opening's words (`rid` names it across pages, `rev` counts its changes); a send of them under comment
 * `id` (`from` and `rev` the opening and change it took, `failed` once refused); or words offered back. `at`: when written.
 */
export interface Kept { box: string; text: string; at: number; rid?: string; rev?: number; id?: string; from?: string; failed?: true; offered?: true }
/** Offered words, with the id dismissing them takes; none when the device could not keep them again. */
export interface Offer { oid?: string; box: string; text: string; at: number }

const pageLock = (page: string) => 'moss-multi:comments:page:' + page;
/** A box's slot, as the comment calls name it: a new comment's is 'root', whichever box it was typed in. */
const slotOf = (box: string) => (box.startsWith('new:') ? 'root' : box);

export class KeptWords {
  readonly page = crypto.randomUUID();
  #device: Device | null = null;
  #stopped = false;
  #seq = 0;
  #openings = 0;
  /** Each record this page keeps, by key: its stable seq, and whether the device has it as it is now. */
  readonly #records = new Map<string, { doc: string; kept: Kept; seq: number; saved: boolean }>();
  /** The opening each slot of each note was last typed in, for the send it makes. */
  readonly #active = new Map<string, string>();
  /** Resolves once the page keeps words on the device, or knows it cannot. */
  readonly started: Promise<void>;
  /** Told when a record's copy on the device goes or comes back (held.ts's leave guard). */
  changed: () => void = () => undefined;

  constructor(device: Promise<Device | null> = typeof window === 'undefined' ? Promise.resolve(null) : deviceReady(), discards = onDiscard, full = onJournalFull) {
    // A sign-out that succeeded, here or in another tab: nothing more is kept, and what is held goes.
    discards(() => {
      this.#stopped = true;
      this.#records.clear();
    });
    this.started = device.then(async (ready) => {
      if (!ready?.comments || this.#stopped) return;
      await ready.locks.hold(pageLock(this.page));
      this.#device = ready;
      full(() => this.#yield());
      // Typed before the journal was ready: written now.
      for (const key of [...this.#records.keys()]) this.#save(key);
    }).catch(() => undefined);
  }

  /** A new opening of a box: its words are a record of their own. */
  opening(): string {
    return 'k' + (this.#openings += 1);
  }

  /** How many openings this page has made: a note opening offers back only those made before it. */
  mark(): number {
    return this.#openings;
  }

  /** Puts `kept` under `key`, or with null lets it go. True when the device has it as it is now. */
  #put(key: string, doc: string, kept: Kept | null): boolean {
    if (this.#stopped) return false;
    const old = this.#records.get(key);
    if (!kept) {
      this.#records.delete(key);
      if (old) this.#device?.comments?.remove(this.#name(doc, old.seq));
      return true;
    }
    this.#records.set(key, { doc, kept, seq: old?.seq ?? (this.#seq += 1), saved: false });
    return this.#save(key);
  }

  #name(doc: string, seq: number): string {
    return 'moss-multi:comment-journal:' + doc + ':' + this.page + ':' + seq;
  }

  /** Writes record `key` over its own copy, which stays as it was if storage refuses. */
  #save(key: string, retry = true): boolean {
    const record = this.#records.get(key);
    const device = this.#device;
    const journal = device?.comments;
    if (!record || !device || !journal) return false;
    const entry = { account: device.account, doc: record.doc, owner: this.page, seq: record.seq, at: record.kept.at, protocol: 1 };
    const was = record.saved;
    record.saved = journal.write(entry, new TextEncoder().encode(JSON.stringify(record.kept))) !== null;
    // No key stream yet: once there is one. A full storage is not tried again until the next change.
    if (!record.saved && retry && !journal.sealing) void journal.ready().then(() => { if (this.#records.get(key) === record) this.#save(key, false); });
    if (was !== record.saved) this.changed();
    return record.saved;
  }

  /** Note text needs the room: this page's copies go, their words still in its boxes and cards. */
  #yield(): boolean {
    let freed = false;
    for (const record of this.#records.values()) {
      if (!record.saved) continue;
      this.#device?.comments?.remove(this.#name(record.doc, record.seq));
      record.saved = false;
      freed = true;
    }
    if (freed) this.changed();
    return freed;
  }

  /** Whether the device has the record `key` of `doc` as it is now. */
  saved(doc: string, oid: string): boolean {
    return this.#records.get('o:' + doc + ':' + oid)?.saved ?? false;
  }

  /**
   * An opening's words as she types them. Emptied, they go, with the sends from this box that failed: she let go of
   * what it was given back.
   */
  keep(doc: string, box: string, opening: string, text: string): void {
    const key = 'b:' + doc + ':' + opening;
    this.#active.set(doc + ':' + slotOf(box), key);
    if (text.trim()) {
      const rev = (this.#records.get(key)?.kept.rev ?? 0) + 1;
      this.#put(key, doc, { box, text, at: Date.now(), rid: this.page + ':' + key, rev });
      return;
    }
    this.#put(key, doc, null);
    for (const [other, record] of [...this.#records]) {
      if (record.doc === doc && record.kept.failed && slotOf(record.kept.box) === slotOf(box)) this.#put(other, doc, null);
    }
  }

  /** A send from `slot` as comment `id`; `sid` names this one send. Kept until the server confirms it. */
  sent(doc: string, sid: string, slot: string, id: string, text: string): void {
    const from = this.#records.get(this.#active.get(doc + ':' + slot) ?? '');
    this.#put('s:' + doc + ':' + sid, doc, { box: slot, text, at: Date.now(), id, from: from?.kept.rid, rev: from?.kept.rev });
  }

  /** The server refused send `sid`: kept, as one she may let go of. */
  failed(doc: string, sid: string): void {
    const send = this.#records.get('s:' + doc + ':' + sid)?.kept;
    if (send) this.#put('s:' + doc + ':' + sid, doc, { ...send, failed: true });
  }

  /** Send `sid` landed, or its words went elsewhere: it goes, with its opening's record if unchanged since. */
  settled(doc: string, sid: string): void {
    const send = this.#records.get('s:' + doc + ':' + sid)?.kept;
    this.#put('s:' + doc + ':' + sid, doc, null);
    const key = send?.from?.slice(this.page.length + 1) ?? '';
    if (send?.rev !== undefined && this.#records.get(key)?.kept.rev === send.rev) this.#put(key, doc, null);
  }

  /** `text` is offered back, in place of the record `from` if given. Its oid, or none if the device could not keep it. */
  offer(doc: string, box: string, text: string, from?: string, at = Date.now()): string | undefined {
    const oid = crypto.randomUUID();
    const saved = this.#put('o:' + doc + ':' + oid, doc, { box, text, at, offered: true });
    // Kept again, the record it came from goes; else that stays, and so does the card's word in memory alone.
    if (saved && from) this.#put(from, doc, null);
    return saved ? oid : undefined;
  }

  /** The open box `box` of this page gives its words back: offered in place of its record. */
  offerBox(doc: string, box: string, text: string): string | undefined {
    return this.offer(doc, box, text, this.#active.get(doc + ':' + slotOf(box)));
  }

  /** She dismissed offered words. */
  dismiss(doc: string, oid: string): void {
    this.#put('o:' + doc + ':' + oid, doc, null);
  }

  /**
   * The words to offer as she opens `doc`: what gone pages left of it, and what this page kept of it from openings
   * before `mark` and failed sends, which no box shows as the note opens. A send that `landed` goes, and an opening's
   * words a send took unchanged are offered once. A live page's records stay its own. Each is taken once.
   */
  async take(doc: string, mark: number, landed: (kept: Kept) => boolean): Promise<Offer[]> {
    await this.started;
    const device = this.#device;
    const journal = device?.comments;
    if (!device || !journal || this.#stopped) return [];
    return device.locks.exclusive('moss-multi:comments:take:' + device.account + ':' + doc, async () => {
      // Listed before the locks are read: a page that starts after the reading has no records listed yet.
      const listed = journal.list(device.account, doc);
      const held = await device.locks.held();
      const found: { name?: string; key?: string; kept: Kept }[] = [];
      for (const { name, copy } of listed) {
        if (copy.owner === this.page || held.has(pageLock(copy.owner))) continue;
        try {
          found.push({ name, kept: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await journal.open(copy))) as Kept });
        } catch {
          journal.remove(name); // sealed under another key: never readable
        }
      }
      for (const [key, { doc: of, kept }] of this.#records) {
        const before = key.startsWith('b:') && Number(key.slice(key.lastIndexOf(':k') + 2)) <= mark;
        if (of === doc && (before || kept.failed)) found.push({ key, kept });
      }
      const sends = [...found.map((each) => each.kept), ...[...this.#records.values()].filter((record) => record.doc === doc).map((record) => record.kept)];
      const offers: Offer[] = [];
      for (const { name, key, kept } of found) {
        const took = kept.rid !== undefined && sends.some((send) => send.from === kept.rid && send.rev === kept.rev);
        if (took || landed(kept)) {
          if (key) this.#put(key, doc, null);
          if (name) journal.remove(name);
          continue;
        }
        const oid = this.offer(doc, kept.box, kept.text, key, kept.at);
        if (oid && name) journal.remove(name);
        offers.push({ oid, box: kept.box, text: kept.text, at: kept.at });
      }
      return offers;
    });
  }
}

export const kept = new KeptWords();

/**
 * Whether kept words already reached the server, in a note whose records `record` reads: a send under an id that holds
 * a comment of hers (`me`), or an edit's words its comment already holds. Words offered back are never taken as landed.
 */
export function landedIn(record: (id: string) => { author: string; text: string } | undefined, me: string | null, words: Kept): boolean {
  if (words.offered) return false;
  const edited = words.box.startsWith('edit:') ? words.box.slice('edit:'.length) : null;
  const now = record(edited ?? words.id ?? '');
  if (edited) return now?.text.trim() === words.text.trim();
  return words.id !== undefined && now !== undefined && now.author === me;
}
