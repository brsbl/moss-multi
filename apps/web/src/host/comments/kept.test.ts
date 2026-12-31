// Comment words kept on the device (kept.ts, docs/design/comments.md §16): a record per box and page in the comment
// journal, written as she types; a send kept until the server confirms it; what a gone page left, or a box no longer
// shows, offered back once as the note opens, never put in a box or sent. Then a random mix of typing, sending, answers
// lost or refused, closed pages, reloads, opened notes, dismissals and sign-outs in two pages: no words go without a
// confirmed send, her own discard or a dismissed card. KEPT_FUZZ_RUNS sets the number of cases.
// @p:mean-1
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { memoryLocks, type Device, type Locks } from '../collab/unsent/device.ts';
import { COMMENT_BYTES, COMMENT_PREFIX, forgetJournal, Journal, type JournalStorage } from '../collab/unsent/journal.ts';
import { KeptWords, landedIn, type Kept, type Offer } from './kept.ts';

const RUNS = Number(process.env.KEPT_FUZZ_RUNS ?? 20);
const ACCOUNT = 'acct-1';
const DOC = 'note-1';
const ME = 'me';

function memoryStorage(): JournalStorage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (name) => items.get(name) ?? null,
    setItem: (name, value) => { items.set(name, value); },
    removeItem: (name) => { items.delete(name); },
  };
}

/** One device: storage, locks and key every page made on it shares. A page's `gone` lets its lock go. */
async function deviceWith() {
  const key = await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, false, ['encrypt']);
  const storage = memoryStorage();
  const locks = memoryLocks();
  const page = async () => {
    const releases: (() => void)[] = [];
    const mine: Locks = { ...locks, hold: async (name) => { const release = await locks.hold(name); releases.push(release); return release; } };
    const comments = new Journal(storage, key, COMMENT_PREFIX, COMMENT_BYTES);
    await comments.ready();
    const kept = new KeptWords(Promise.resolve({ account: ACCOUNT, locks: mine, comments } as unknown as Device));
    await kept.started;
    return { kept, gone: () => releases.forEach((release) => release()) };
  };
  /** Every record the device keeps now. */
  const probe = new Journal(storage, key, COMMENT_PREFIX);
  const records = async (): Promise<Kept[]> => {
    const journal = probe;
    return Promise.all(journal.list(ACCOUNT).map(async ({ copy }) => JSON.parse(new TextDecoder().decode(await journal.open(copy))) as Kept));
  };
  return { storage, page, records };
}

/** The server's comments, by id. */
type Server = Map<string, { author: string; text: string }>;
const landed = (server: Server) => (words: Kept) => landedIn((id) => server.get(id), ME, words);
const texts = (offers: Offer[]) => offers.map((offer) => offer.text);

describe('comment words kept on the device @p:mean-1', () => {
  it('writes each change as it is typed; a page gone leaves them, offered once in the next page until dismissed', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'Half a rep');
    // No await: the record is written in the same moment as the keystroke.
    expect((await device.records()).map((kept) => kept.text)).toEqual(['Half a rep']);
    a.kept.keep(DOC, 'reply:r1', 'Half a reply');
    expect((await device.records()).map((kept) => kept.text), 'one record per box').toEqual(['Half a reply']);
    a.gone();
    const b = await device.page();
    const offers = await b.kept.take(DOC, landed(new Map()));
    expect(texts(offers)).toEqual(['Half a reply']);
    expect(texts(await b.kept.take(DOC, landed(new Map()))), 'once').toEqual([]);
    b.gone();
    const c = await device.page();
    const again = await c.kept.take(DOC, landed(new Map()));
    expect(texts(again), 'not dismissed, offered again after a reload').toEqual(['Half a reply']);
    c.kept.dismiss(DOC, again[0]!.oid);
    expect(await device.records(), 'dismissed, the device lets them go').toEqual([]);
  });

  it("never offers a live page's words in another page; a page's own boxes are offered once its note opens again", async () => {
    const device = await deviceWith();
    const a = await device.page();
    const b = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'From the first page');
    b.kept.keep(DOC, 'reply:r1', 'From the second page');
    expect(texts(await b.kept.take(DOC, landed(new Map()))), 'only its own').toEqual(['From the second page']);
    expect((await device.records()).map((kept) => kept.text).sort(), 'the other page keeps its record').toEqual(['From the first page', 'From the second page']);
  });

  it('lets a box emptied by her go, and keeps the same words in two boxes apart', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'Gone again');
    a.kept.keep(DOC, 'reply:r1', '');
    a.kept.keep(DOC, 'new:k1', 'Same words');
    a.kept.keep(DOC, 'new:k2', 'Same words');
    expect((await device.records()).map((kept) => kept.box).sort()).toEqual(['new:k1', 'new:k2']);
  });

  it('keeps a send until the server confirms it, with its box', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'Sent at once');
    a.kept.sent(DOC, 's1', 'reply:r1', 'c1', 'Sent at once');
    expect((await device.records()).length).toBe(2);
    a.kept.settled(DOC, 's1');
    expect(await device.records(), 'confirmed, nothing stays').toEqual([]);
    a.kept.keep(DOC, 'new:k1', 'A new comment');
    a.kept.sent(DOC, 's2', 'root', 'c2', 'A new comment');
    a.kept.settled(DOC, 's2');
    expect(await device.records(), "a new comment's box goes with its send").toEqual([]);
  });

  it('keeps words typed in the box after a send when the send is confirmed', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'First');
    a.kept.sent(DOC, 's1', 'reply:r1', 'c1', 'First');
    a.kept.keep(DOC, 'reply:r1', 'Second');
    a.kept.settled(DOC, 's1');
    expect((await device.records()).map((kept) => kept.text)).toEqual(['Second']);
  });

  it('offers a send whose answer never came once, and not at all when the note has it', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'Lost answer');
    a.kept.sent(DOC, 's1', 'reply:r1', 'c1', 'Lost answer');
    a.kept.keep(DOC, 'reply:r2', 'Never arrived');
    a.kept.sent(DOC, 's2', 'reply:r2', 'c2', 'Never arrived');
    a.kept.keep(DOC, 'edit:c9', 'Edit that landed');
    a.kept.sent(DOC, 's3', 'edit:c9', 'c9', 'Edit that landed');
    a.gone();
    const server: Server = new Map([['c1', { author: ME, text: 'Lost answer' }], ['c9', { author: ME, text: 'Edit that landed' }]]);
    const b = await device.page();
    expect(texts(await b.kept.take(DOC, landed(server))), 'the one that never arrived, once').toEqual(['Never arrived']);
    server.set('c2', { author: 'someone else', text: 'Never arrived' });
    expect(landedIn((id) => server.get(id), ME, { box: 'reply:r2', text: 'Never arrived', id: 'c2' }), 'only a comment of hers').toBe(false);
  });

  it('keeps within its own share of storage, and a refused write keeps the copy it had', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'Small');
    a.kept.keep(DOC, 'reply:r1', 'x'.repeat(COMMENT_BYTES + 1));
    expect((await device.records()).map((kept) => kept.text), 'too large: the last copy stays').toEqual(['Small']);
    device.storage.setItem = () => { throw new Error('QuotaExceededError'); };
    a.kept.keep(DOC, 'reply:r1', 'Small and more');
    expect((await device.records()).map((kept) => kept.text), 'full: the last copy stays').toEqual(['Small']);
  });

  it('is cleared by a sign-out, with the note text journal', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', 'Words');
    forgetJournal(device.storage, ACCOUNT);
    expect(await device.records()).toEqual([]);
  });
});

type Step =
  | { a: 'type'; page: number; box: number }
  | { a: 'empty'; page: number; box: number }
  | { a: 'send'; page: number; box: number }
  | { a: 'answer'; send: number; how: 'ok' | 'lost' | 'refused' }
  | { a: 'open'; page: number }
  | { a: 'dismiss'; page: number; offer: number }
  | { a: 'reload'; page: number }
  | { a: 'signOut' };
const BOXES = ['new:k1', 'reply:r1', 'reply:r2', 'edit:c9'];

describe('a random mix of typing, sending, lost and refused answers, reloads, opened notes, dismissals and sign-outs @p:mean-1', () => {
  it('loses no words without a confirmed send, her own discard or a dismissed card', async () => {
    const step: fc.Arbitrary<Step> = fc.oneof(
      { weight: 5, arbitrary: fc.record({ a: fc.constant('type' as const), page: fc.nat(1), box: fc.nat(BOXES.length - 1) }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('empty' as const), page: fc.nat(1), box: fc.nat(BOXES.length - 1) }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('send' as const), page: fc.nat(1), box: fc.nat(BOXES.length - 1) }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('answer' as const), send: fc.nat(3), how: fc.constantFrom('ok' as const, 'lost' as const, 'refused' as const) }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('open' as const), page: fc.nat(1) }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('dismiss' as const), page: fc.nat(1), offer: fc.nat(3) }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('reload' as const), page: fc.nat(1) }) },
      { weight: 1, arbitrary: fc.constant({ a: 'signOut' as const }) },
    );
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
      const device = await deviceWith();
      const server: Server = new Map([['c9', { author: ME, text: 'Stored' }]]);
      type Page = Awaited<ReturnType<typeof device.page>> & { boxes: Map<string, string>; offers: Offer[] };
      const make = async (): Promise<Page> => Object.assign(await device.page(), { boxes: new Map<string, string>(), offers: [] as Offer[] });
      const pages: Page[] = [await make(), await make()];
      /** Sends waiting for their answer: the page that sent them, while it lives. */
      let waiting: { page: Page; sid: string; id: string; box: string; text: string }[] = [];
      /** Words she let go of herself, and every word typed. */
      const discarded = new Set<string>();
      const typed: string[] = [];
      let word = 0;
      const words = (text: string) => text.match(/w\d+/g) ?? [];
      for (const s of steps) {
        if (s.a === 'type') {
          const page = pages[s.page]!;
          const box = BOXES[s.box]!;
          const next = ((page.boxes.get(box) ?? '') + ' w' + word).trim();
          typed.push('w' + word);
          word += 1;
          page.boxes.set(box, next);
          page.kept.keep(DOC, box, next);
        } else if (s.a === 'empty') {
          const page = pages[s.page]!;
          const box = BOXES[s.box]!;
          for (const w of words(page.boxes.get(box) ?? '')) discarded.add(w);
          page.boxes.delete(box);
          page.kept.keep(DOC, box, '');
        } else if (s.a === 'send') {
          const page = pages[s.page]!;
          const box = BOXES[s.box]!;
          const text = page.boxes.get(box);
          if (!text) continue;
          const sid = 's' + word + ':' + waiting.length;
          const id = box.startsWith('edit:') ? box.slice(5) : 'c' + sid;
          page.kept.sent(DOC, sid, box === 'new:k1' ? 'root' : box, id, text);
          // A reply box empties at once and a new comment's once answered; neither tells the device (no keystroke).
          page.boxes.delete(box);
          waiting.push({ page, sid, id, box, text });
        } else if (s.a === 'answer') {
          const send = waiting[s.send];
          if (!send) continue;
          waiting = waiting.filter((other) => other !== send);
          if (s.how !== 'refused') server.set(send.id, { author: ME, text: send.text });
          if (s.how === 'ok' && pages.includes(send.page)) send.page.kept.settled(DOC, send.sid);
          // Refused, the words come back in the box to retry, again with no keystroke.
          if (s.how === 'refused' && pages.includes(send.page)) send.page.boxes.set(send.box, ((send.page.boxes.get(send.box) ?? '') + ' ' + send.text).trim());
        } else if (s.a === 'open') {
          const page = pages[s.page]!;
          const others = pages.filter((other) => other !== page).flatMap((other) => [...other.boxes.values()].flatMap(words));
          const offers = await page.kept.take(DOC, landed(server));
          for (const offer of offers) {
            expect(words(offer.text).filter((w) => others.includes(w)), "another live page's words are its own").toEqual([]);
          }
          page.offers.push(...offers);
          // The note opening shows no box: a box is closed when a note opens again.
          page.boxes.clear();
        } else if (s.a === 'dismiss') {
          const page = pages[s.page]!;
          const offer = page.offers[s.offer];
          if (!offer) continue;
          page.offers = page.offers.filter((other) => other !== offer);
          for (const w of words(offer.text)) discarded.add(w);
          page.kept.dismiss(DOC, offer.oid);
        } else if (s.a === 'reload') {
          const page = pages[s.page]!;
          page.gone();
          pages[s.page] = await make();
        } else {
          forgetJournal(device.storage, ACCOUNT);
          for (const w of typed) discarded.add(w);
          for (const page of pages) page.gone();
          pages.splice(0, 2, await make(), await make());
          waiting = [];
        }
        // Every word typed is on the server, let go of by her, in a live page's box or card, or on the device.
        const kept = (await device.records()).flatMap((record) => words(record.text));
        const live = pages.flatMap((page) => [...page.boxes.values(), ...page.offers.map((offer) => offer.text)].flatMap(words));
        const posted = [...server.values()].flatMap((comment) => words(comment.text));
        for (const w of typed) {
          expect(posted.includes(w) || discarded.has(w) || live.includes(w) || kept.includes(w), w + ' is kept after ' + JSON.stringify(s)).toBe(true);
        }
      }
    }), { numRuns: RUNS, ...(process.env.KEPT_FUZZ_SEED ? { seed: Number(process.env.KEPT_FUZZ_SEED) } : {}) });
  }, 600_000);
});
