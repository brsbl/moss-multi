// Words typed in a comment box, kept on the device as they are typed (docs/design/comments.md §16): a sealed record per
// box and page in the comment journal (collab/unsent/journal.ts), written in the same moment as the keystroke. A box's
// record goes when she empties it, a send's when the server confirms it. Nothing here puts words in a box or sends
// them: what a gone page left, or a box of this page no longer shows, is offered back in the note's held card when she
// opens the note again (held.ts), until she dismisses it.
import { deviceReady, type Device } from '../collab/unsent/device.ts';

/** A record: a box's words; a send's, under the comment id it went as; or words offered back. */
export interface Kept { box: string; text: string; id?: string; offered?: true }
/** Offered words, with the id dismissing them takes. */
export interface Offer { oid: string; box: string; text: string }

const pageLock = (page: string) => 'moss-multi:comments:page:' + page;
const boxKey = (doc: string, box: string) => 'b:' + doc + ':' + box;
const sendKey = (doc: string, sid: string) => 's:' + doc + ':' + sid;
const offerKey = (doc: string, oid: string) => 'o:' + doc + ':' + oid;
/** Whether a send from `send` carries a box's words: a new comment's send names no box of its own. */
const carries = (send: Kept, box: Kept) => (send.box === 'root' ? box.box.startsWith('new:') : send.box === box.box) && send.text.trim() === box.text.trim();

/** One page's kept words. A page holds its lock while it lives, so no other page takes what it keeps. */
export class KeptWords {
  readonly page = crypto.randomUUID();
  #seq = 0;
  #device: Device | null = null;
  /** Each record this page keeps, by key, and its journal copy's name once written. */
  readonly #records = new Map<string, { doc: string; kept: Kept; name: string | null }>();
  /** Resolves once the page keeps words on the device, or knows it cannot. */
  readonly started: Promise<void>;

  constructor(device: Promise<Device | null> = typeof window === 'undefined' ? Promise.resolve(null) : deviceReady()) {
    this.started = device.then(async (ready) => {
      if (!ready?.comments) return;
      await ready.locks.hold(pageLock(this.page));
      this.#device = ready;
      // Typed before the journal was ready: written now.
      for (const [key, record] of [...this.#records]) this.#write(key, record.doc, record.kept);
    }).catch(() => undefined);
  }

  /** Puts `kept` under `key` now, or with null lets it go. The old copy goes once the new one is written. */
  #write(key: string, doc: string, kept: Kept | null, retry = true): void {
    const old = this.#records.get(key);
    const device = this.#device;
    const journal = device?.comments;
    let name: string | null = null;
    if (kept && device && journal) {
      const entry = { account: device.account, doc, owner: this.page, seq: (this.#seq += 1), at: Date.now(), protocol: 1 };
      name = journal.write(entry, new TextEncoder().encode(JSON.stringify(kept)));
      // No key stream yet, or no room: tried once more when there is a stream; the old copy stays meanwhile.
      if (!name && retry) void journal.ready().then(() => { if (this.#records.get(key)?.kept === kept) this.#write(key, doc, kept, false); });
    }
    if (old?.name && (name || !kept)) journal?.remove(old.name);
    if (kept) this.#records.set(key, { doc, kept, name: name ?? old?.name ?? null });
    else this.#records.delete(key);
  }

  /** The box's words as she types them; emptied, its record goes. */
  keep(doc: string, box: string, text: string): void {
    this.#write(boxKey(doc, box), doc, text.trim() ? { box, text } : null);
  }

  /** A send of `box`'s words as comment `id`; `sid` names this one send. Kept until the server confirms it. */
  sent(doc: string, sid: string, box: string, id: string, text: string): void {
    this.#write(sendKey(doc, sid), doc, { box, text, id });
  }

  /** The server has send `sid`, or a later send carries its words: it goes, with its box's record of just those words. */
  settled(doc: string, sid: string): void {
    const send = this.#records.get(sendKey(doc, sid))?.kept;
    this.#write(sendKey(doc, sid), doc, null);
    if (!send) return;
    for (const [key, record] of [...this.#records]) {
      if (record.doc === doc && key.startsWith('b:') && carries(send, record.kept)) this.#write(key, doc, null);
    }
  }

  /** `text` is offered back, from `box` (whose record it takes the place of) or a send of it. Its oid. */
  offer(doc: string, box: string, text: string, fromBox = true): string {
    const oid = crypto.randomUUID();
    this.#write(offerKey(doc, oid), doc, { box, text, offered: true });
    if (fromBox) this.keep(doc, box, '');
    return oid;
  }

  /** She dismissed offered words. */
  dismiss(doc: string, oid: string): void {
    this.#write(offerKey(doc, oid), doc, null);
  }

  /**
   * The words to offer as she opens `doc`: what gone pages left of it, and what this page's boxes of it kept, which no
   * box shows as the note opens. A send that `landed` goes, and a box's words a send carries are offered once. A live
   * page's records stay its own. Each is taken once, kept again as this page's offer.
   */
  async take(doc: string, landed: (kept: Kept) => boolean): Promise<Offer[]> {
    const device = this.#device;
    const journal = device?.comments;
    if (!device || !journal) return [];
    return device.locks.exclusive('moss-multi:comments:take:' + device.account + ':' + doc, async () => {
      const held = await device.locks.held();
      const found: { name?: string; key?: string; kept: Kept }[] = [];
      for (const { name, copy } of journal.list(device.account)) {
        if (copy.doc !== doc || copy.owner === this.page || held.has(pageLock(copy.owner))) continue;
        try {
          found.push({ name, kept: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await journal.open(copy))) as Kept });
        } catch {
          journal.remove(name); // sealed under another key: never readable
        }
      }
      for (const [key, record] of this.#records) if (record.doc === doc && key.startsWith('b:')) found.push({ key, kept: record.kept });
      const sends = found.filter(({ kept }) => kept.id !== undefined).map(({ kept }) => kept);
      const offers: Offer[] = [];
      for (const { name, key, kept } of found) {
        const carried = kept.id === undefined && !kept.offered && sends.some((send) => carries(send, kept));
        if (!carried && !landed(kept)) {
          const oid = crypto.randomUUID();
          this.#write(offerKey(doc, oid), doc, { box: kept.box, text: kept.text, offered: true });
          offers.push({ oid, box: kept.box, text: kept.text });
        }
        if (key) this.#write(key, doc, null);
        if (name) journal.remove(name);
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
