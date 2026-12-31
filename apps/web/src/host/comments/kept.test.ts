// Comment words kept on the device (kept.ts, docs/design/comments.md §16): a record per opening of a box and page in the
// comment journal, written over its own copy as she types; a send kept until the server confirms it, matched to its
// opening by page and revision, never by its words; what a gone page left, or a box no longer shows, offered back once
// as the note opens, never put in a box or sent. Then a random mix of typing, reopening boxes, the same words twice,
// sending, lost and refused answers, full storage, slow starts, reloads, opened notes, dismissals and sign-outs in two
// pages: no words go without a confirmed send, her own discard or a dismissed card. KEPT_FUZZ_RUNS sets the cases.
// @p:mean-1
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';
import { memoryLocks, type Device, type Locks } from '../collab/unsent/device.ts';
import { COMMENT_BYTES, COMMENT_PREFIX, forgetJournal, Journal, type JournalStorage } from '../collab/unsent/journal.ts';
import { KeptWords, landedIn, type Kept, type Offer } from './kept.ts';

const RUNS = Number(process.env.KEPT_FUZZ_RUNS ?? 20);
const ACCOUNT = 'acct-1';
const DOC = 'note-1';
const ME = 'me';

/** Storage holding at most `room` characters, as a browser's quota does; `calls` counts what was asked of it. */
function memoryStorage(room = Infinity) {
  const items = new Map<string, string>();
  const calls = { set: 0, remove: 0, get: 0 };
  const size = () => [...items].reduce((sum, [name, value]) => sum + name.length + value.length, 0);
  const storage: JournalStorage & { room: number } = {
    room,
    get length() { return items.size; },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (name) => { calls.get += 1; return items.get(name) ?? null; },
    setItem(name, value) {
      calls.set += 1;
      if (size() - (items.get(name)?.length ?? 0) + name.length + value.length > this.room) throw new Error('QuotaExceededError');
      items.set(name, value);
    },
    removeItem: (name) => { calls.remove += 1; items.delete(name); },
  };
  return { storage, calls };
}

/**
 * One device: storage, locks, key and the sign-out signal every page made on it shares. A page's `gone` lets its lock
 * go; `slow` holds its device back until `ready`. `note` is the note text journal, which comment copies give way to.
 */
async function deviceWith(room = Infinity) {
  const key = await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, false, ['encrypt']);
  const { storage, calls } = memoryStorage(room);
  const locks = memoryLocks();
  const discards = new Set<() => void>();
  const freers = new Set<() => boolean>();
  const note = new Journal(storage, key);
  note.onFull = () => [...freers].map((free) => free()).some(Boolean);
  await note.ready();
  const page = async (slow = false) => {
    const releases: (() => void)[] = [];
    const mine: Locks = { ...locks, hold: async (name) => { const release = await locks.hold(name); releases.push(release); return release; } };
    const comments = new Journal(storage, key, COMMENT_PREFIX, COMMENT_BYTES, true);
    await comments.ready();
    let ready: () => void = () => undefined;
    const device = new Promise<Device>((resolve) => { ready = () => resolve({ account: ACCOUNT, locks: mine, comments } as unknown as Device); });
    const kept = new KeptWords(device, (listener) => { discards.add(listener); return () => discards.delete(listener); }, (free) => { freers.add(free); return () => freers.delete(free); });
    if (!slow) {
      ready();
      await kept.started;
    }
    return { kept, ready: async () => { ready(); await kept.started; }, gone: () => releases.forEach((release) => release()) };
  };
  const probe = new Journal(storage, key, COMMENT_PREFIX, COMMENT_BYTES, true);
  /** Every record the device keeps now. */
  const records = async (): Promise<Kept[]> =>
    Promise.all(probe.list(ACCOUNT).map(async ({ copy }) => JSON.parse(new TextDecoder().decode(await probe.open(copy))) as Kept));
  /** A sign-out that succeeded: every page stops keeping, and the device lets go of what it kept. */
  const signOut = () => {
    for (const listener of [...discards]) listener();
    forgetJournal(storage, ACCOUNT);
  };
  return { storage, calls, note, page, records, signOut };
}

/** The server's comments, by id. */
type Server = Map<string, { author: string; text: string }>;
const landed = (server: Server) => (words: Kept) => landedIn((id) => server.get(id), ME, words);
const texts = (offers: Offer[]) => offers.map((offer) => offer.text).sort();
const NONE: Server = new Map();

describe('comment words kept on the device @p:mean-1', () => {
  it('writes each keystroke once, over its own copy; a page gone leaves them, offered once until dismissed', async () => {
    const device = await deviceWith();
    const a = await device.page();
    const box = a.kept.opening();
    const before = { ...device.calls };
    for (const text of ['H', 'Ha', 'Half', 'Half a reply']) a.kept.keep(DOC, 'reply:r1', box, text);
    expect([device.calls.set - before.set, device.calls.remove - before.remove], 'one write a keystroke').toEqual([4, 0]);
    // No await: the record is written in the same moment as the keystroke.
    expect((await device.records()).map((kept) => kept.text)).toEqual(['Half a reply']);
    a.gone();
    const b = await device.page();
    const offers = await b.kept.take(DOC, b.kept.mark(), landed(NONE));
    expect(texts(offers)).toEqual(['Half a reply']);
    expect(offers[0]!.at, 'when she wrote them').toBeLessThanOrEqual(Date.now());
    expect(texts(await b.kept.take(DOC, b.kept.mark(), landed(NONE))), 'once').toEqual([]);
    b.gone();
    const c = await device.page();
    const again = await c.kept.take(DOC, c.kept.mark(), landed(NONE));
    expect(texts(again), 'not dismissed, offered again after a reload').toEqual(['Half a reply']);
    c.kept.dismiss(DOC, again[0]!.oid!);
    expect(await device.records(), 'dismissed, the device lets them go').toEqual([]);
  });

  it('keeps each opening of a box apart: typing in a reopened box leaves the earlier words to offer', async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', a.kept.opening(), 'Before closing it');
    a.kept.keep(DOC, 'reply:r1', a.kept.opening(), 'After opening it again');
    a.gone();
    const b = await device.page();
    expect(texts(await b.kept.take(DOC, b.kept.mark(), landed(NONE)))).toEqual(['After opening it again', 'Before closing it']);
  });

  it('settles a send by its own opening and revision, never by its words', async () => {
    const device = await deviceWith();
    const a = await device.page();
    const b = await device.page();
    const sent = a.kept.opening();
    a.kept.keep(DOC, 'reply:r1', sent, 'Same words');
    b.kept.keep(DOC, 'reply:r1', b.kept.opening(), 'Same words');
    a.kept.keep(DOC, 'reply:r2', a.kept.opening(), 'Same words');
    a.kept.keep(DOC, 'reply:r1', sent, 'Same words');
    a.kept.sent(DOC, 's1', 'reply:r1', 'c1', 'Same words');
    a.kept.settled(DOC, 's1');
    expect((await device.records()).length, 'the other box, and the other page, keep theirs').toBe(2);
    const typed = a.kept.opening();
    a.kept.keep(DOC, 'reply:r1', typed, 'Sent');
    a.kept.sent(DOC, 's2', 'reply:r1', 'c2', 'Sent');
    a.kept.keep(DOC, 'reply:r1', typed, 'Typed after sending');
    a.kept.settled(DOC, 's2');
    expect((await device.records()).map((kept) => kept.text)).toContain('Typed after sending');
  });

  it('offers a send whose answer never came once, and not at all when the note has it', async () => {
    const device = await deviceWith();
    const a = await device.page();
    for (const [box, id, text] of [['reply:r1', 'c1', 'Lost answer'], ['reply:r2', 'c2', 'Never arrived'], ['edit:c9', 'c9', 'Edit that landed']] as const) {
      a.kept.keep(DOC, box, a.kept.opening(), text);
      a.kept.sent(DOC, 's-' + id, box, id, text);
    }
    a.gone();
    const server: Server = new Map([['c1', { author: ME, text: 'Lost answer' }], ['c9', { author: ME, text: 'Edit that landed' }]]);
    const b = await device.page();
    expect(texts(await b.kept.take(DOC, b.kept.mark(), landed(server))), 'the one that never arrived, once').toEqual(['Never arrived']);
    expect(landedIn((id) => new Map([['c2', { author: 'someone else', text: 'x' }]]).get(id), ME, { box: 'reply:r2', text: 'x', at: 0, id: 'c2' }), 'only a comment of hers').toBe(false);
  });

  it('lets a failed send go with the box she empties or the edit she cancels; one still failed comes back', async () => {
    const device = await deviceWith();
    const a = await device.page();
    for (const [box, id] of [['edit:c9', 'c9'], ['reply:r1', 'c1'], ['reply:r2', 'c2']] as const) {
      const opening = a.kept.opening();
      a.kept.keep(DOC, box, opening, 'Failed ' + box);
      a.kept.sent(DOC, 's-' + id, box, id, 'Failed ' + box);
      a.kept.failed(DOC, 's-' + id);
      if (box !== 'reply:r2') a.kept.keep(DOC, box, opening, '');
    }
    a.gone();
    const b = await device.page();
    expect(texts(await b.kept.take(DOC, b.kept.mark(), landed(NONE)))).toEqual(['Failed reply:r2']);
  });

  it("offers a note opened before the device was ready, without taking what she types meanwhile, and never a live page's", async () => {
    const device = await deviceWith();
    const a = await device.page();
    a.kept.keep(DOC, 'reply:r1', a.kept.opening(), 'From a page that went');
    a.gone();
    const live = await device.page();
    live.kept.keep(DOC, 'reply:r1', live.kept.opening(), 'From a live page');
    const b = await device.page(true);
    const mark = b.kept.mark();
    const taking = b.kept.take(DOC, mark, landed(NONE));
    b.kept.keep(DOC, 'reply:r2', b.kept.opening(), 'Typed while it starts');
    await b.ready();
    expect(texts(await taking)).toEqual(['From a page that went']);
    expect((await device.records()).map((kept) => kept.text)).toEqual(expect.arrayContaining(['From a live page', 'Typed while it starts']));
  });

  it('keeps the copy it had when storage refuses, offered words included, and says the card is in memory alone', async () => {
    const device = await deviceWith();
    const a = await device.page();
    const box = a.kept.opening();
    a.kept.keep(DOC, 'reply:r1', box, 'Small');
    a.kept.keep(DOC, 'reply:r1', box, 'x'.repeat(COMMENT_BYTES + 1));
    expect((await device.records()).map((kept) => kept.text), 'too large: the last copy stays').toEqual(['Small']);
    a.gone();
    const b = await device.page();
    device.storage.room = 0;
    const [offer] = await b.kept.take(DOC, b.kept.mark(), landed(NONE));
    expect(offer, 'offered from memory, with nothing to dismiss on the device').toMatchObject({ text: 'Small', oid: undefined });
    expect((await device.records()).map((kept) => kept.text), 'and the original stays').toEqual(['Small']);
  });

  it('gives way to note text when storage is full, and tells the card its words are in memory alone', async () => {
    const device = await deviceWith(6_000);
    const a = await device.page();
    const changed = vi.fn();
    a.kept.changed = changed;
    a.kept.keep(DOC, 'reply:r1', a.kept.opening(), 'w'.repeat(1_500));
    a.kept.keep(DOC, 'reply:r2', a.kept.opening(), 'w'.repeat(1_500));
    const entry = { account: ACCOUNT, doc: DOC, owner: 'session', seq: 1, at: Date.now(), protocol: 1 };
    expect(device.note.write(entry, new Uint8Array(2_000)), "the note's keystroke is kept").not.toBeNull();
    expect(changed).toHaveBeenCalled();
  });

  it('stops keeping in every page once a sign-out succeeds', async () => {
    const device = await deviceWith();
    const a = await device.page();
    const b = await device.page();
    const box = b.kept.opening();
    b.kept.keep(DOC, 'reply:r1', box, 'Before');
    device.signOut();
    b.kept.keep(DOC, 'reply:r1', box, 'Before and after');
    a.kept.keep(DOC, 'reply:r2', a.kept.opening(), 'After');
    expect(await device.records()).toEqual([]);
    expect(await a.kept.take(DOC, a.kept.mark(), landed(NONE))).toEqual([]);
  });

  it("reads only the note's own records when it opens", async () => {
    const device = await deviceWith();
    const a = await device.page();
    for (let note = 0; note < 10; note += 1) a.kept.keep('other-' + note, 'reply:r1', a.kept.opening(), 'Elsewhere');
    a.kept.keep(DOC, 'reply:r1', a.kept.opening(), 'Here');
    a.gone();
    const b = await device.page();
    const reads = device.calls.get;
    expect(texts(await b.kept.take(DOC, b.kept.mark(), landed(NONE)))).toEqual(['Here']);
    expect(device.calls.get - reads).toBe(1);
  });
});

type Step =
  | { a: 'type'; page: number; box: number }
  | { a: 'reopen'; page: number; box: number }
  | { a: 'same'; page: number }
  | { a: 'empty'; page: number; box: number }
  | { a: 'send'; page: number; box: number }
  | { a: 'answer'; send: number; how: 'ok' | 'lost' | 'refused' }
  | { a: 'open'; page: number }
  | { a: 'dismiss'; page: number; offer: number }
  | { a: 'reload'; page: number; slow: boolean }
  | { a: 'full'; on: boolean }
  | { a: 'signOut' };
const BOXES = ['new:k1', 'reply:r1', 'reply:r2', 'edit:c9'];

describe('a random mix of typing, reopening, the same words twice, sending, answers, full storage, slow starts, reloads, opened notes, dismissals and sign-outs @p:mean-1', () => {
  it('loses no words without a confirmed send, her own discard or a dismissed card', async () => {
    const page = fc.nat(1);
    const box = fc.nat(BOXES.length - 1);
    const step: fc.Arbitrary<Step> = fc.oneof(
      { weight: 6, arbitrary: fc.record({ a: fc.constant('type' as const), page, box }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('reopen' as const), page, box }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('same' as const), page }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('empty' as const), page, box }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('send' as const), page, box }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('answer' as const), send: fc.nat(3), how: fc.constantFrom('ok' as const, 'lost' as const, 'refused' as const) }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('open' as const), page }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('dismiss' as const), page, offer: fc.nat(3) }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('reload' as const), page, slow: fc.boolean() }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('full' as const), on: fc.boolean() }) },
      { weight: 1, arbitrary: fc.constant({ a: 'signOut' as const }) },
    );
    await fc.assert(fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
      const device = await deviceWith();
      const server: Server = new Map([['c9', { author: ME, text: 'Stored' }]]);
      type Box = { opening: string; text: string };
      type Page = Awaited<ReturnType<typeof device.page>> & { boxes: Map<string, Box>; offers: Offer[]; closed: string[] };
      const make = async (slow = false): Promise<Page> => Object.assign(await device.page(slow), { boxes: new Map<string, Box>(), offers: [] as Offer[], closed: [] as string[] });
      const pages: Page[] = [await make(), await make()];
      let waiting: { page: Page; sid: string; id: string; box: string; text: string; how?: 'refused' }[] = [];
      /** Words she let go of herself, or that a full storage could only hold in a page that went. */
      const discarded = new Set<string>();
      const typed: string[] = [];
      let everFull = false;
      let word = 0;
      const words = (text: string) => text.match(/w\d+/g) ?? [];
      const boxOf = (p: Page, name: string): Box => {
        let open = p.boxes.get(name);
        if (!open) p.boxes.set(name, (open = { opening: p.kept.opening(), text: '' }));
        return open;
      };
      const type = (p: Page, name: string, text: string) => {
        const open = boxOf(p, name);
        open.text = (open.text + ' ' + text).trim();
        p.kept.keep(DOC, name, open.opening, open.text);
      };
      const onDevice = async () => (await device.records()).flatMap((record) => words(record.text));
      for (const s of steps) {
        if (s.a === 'type' || s.a === 'same') {
          const p = pages[s.page]!;
          const text = 'w' + word;
          typed.push(text);
          word += 1;
          // The same words twice: in two boxes at once.
          if (s.a === 'same') for (const name of ['reply:r1', 'reply:r2']) type(p, name, text);
          else type(p, BOXES[s.box]!, text);
        } else if (s.a === 'reopen') {
          // Closed and opened again: a new opening, empty; what the last one kept stays on the device, or with storage
          // full in this page alone, to offer when the note opens.
          const p = pages[s.page]!;
          p.closed.push(...words(p.boxes.get(BOXES[s.box]!)?.text ?? ''));
          p.boxes.delete(BOXES[s.box]!);
        } else if (s.a === 'empty') {
          const p = pages[s.page]!;
          const open = p.boxes.get(BOXES[s.box]!);
          if (!open) continue;
          for (const w of words(open.text)) discarded.add(w);
          // Her discard lets this box's failed sends go too: their words were given back to it.
          for (const send of waiting.filter((other) => other.page === p && other.box === BOXES[s.box] && other.how === 'refused')) for (const w of words(send.text)) discarded.add(w);
          open.text = '';
          p.kept.keep(DOC, BOXES[s.box]!, open.opening, '');
        } else if (s.a === 'send') {
          const p = pages[s.page]!;
          const name = BOXES[s.box]!;
          const open = p.boxes.get(name);
          if (!open?.text) continue;
          const sid = 's' + word + ':' + waiting.length;
          const id = name.startsWith('edit:') ? name.slice(5) : 'c' + sid;
          p.kept.sent(DOC, sid, name === 'new:k1' ? 'root' : name, id, open.text);
          waiting.push({ page: p, sid, id, box: name, text: open.text });
          // The box empties with no keystroke: the device is not told.
          open.text = '';
        } else if (s.a === 'answer') {
          const send = waiting[s.send];
          if (!send || send.how === 'refused') continue;
          if (s.how !== 'refused') {
            waiting = waiting.filter((other) => other !== send);
            server.set(send.id, { author: ME, text: send.text });
            if (s.how === 'ok' && pages.includes(send.page)) send.page.kept.settled(DOC, send.sid);
          } else if (pages.includes(send.page)) {
            send.how = 'refused';
            send.page.kept.failed(DOC, send.sid);
            // Refused, the words come back in the box to retry, again with no keystroke.
            const open = boxOf(send.page, send.box);
            open.text = (open.text + ' ' + send.text).trim();
          }
        } else if (s.a === 'open') {
          const p = pages[s.page]!;
          const others = pages.filter((other) => other !== p).flatMap((other) => [...other.boxes.values()].flatMap((open) => words(open.text)));
          // The note opening shows no box: each closes, and the next typing is a new opening.
          const mark = p.kept.mark();
          for (const open of p.boxes.values()) p.closed.push(...words(open.text));
          p.boxes.clear();
          const offers = await p.kept.take(DOC, mark, landed(server));
          for (const offer of offers) expect(words(offer.text).filter((w) => others.includes(w)), "another live page's words are its own").toEqual([]);
          p.offers.push(...offers);
          // Its failed sends are offered too: they no longer wait on it.
          waiting = waiting.filter((send) => send.page !== p || send.how !== 'refused');
        } else if (s.a === 'dismiss') {
          const p = pages[s.page]!;
          const offer = p.offers[s.offer];
          if (!offer) continue;
          p.offers = p.offers.filter((other) => other !== offer);
          for (const w of words(offer.text)) discarded.add(w);
          if (offer.oid) p.kept.dismiss(DOC, offer.oid);
        } else if (s.a === 'reload') {
          const p = pages[s.page]!;
          // Words only this page held, storage refusing them, go with it: the leave warning asked first.
          if (everFull) {
            const kept = await onDevice();
            for (const w of [...[...p.boxes.values(), ...p.offers].flatMap((held) => words(held.text)), ...p.closed]) if (!kept.includes(w)) discarded.add(w);
            for (const send of waiting.filter((other) => other.page === p)) for (const w of words(send.text)) if (!kept.includes(w)) discarded.add(w);
          }
          p.gone();
          waiting = waiting.filter((send) => send.page !== p);
          const next = await make(s.slow);
          pages[s.page] = next;
          if (s.slow) {
            // Typed and opened before its device is ready.
            const text = 'w' + word;
            typed.push(text);
            word += 1;
            const mark = next.kept.mark();
            type(next, 'reply:r1', text);
            const taking = next.kept.take(DOC, mark, landed(server));
            await next.ready();
            next.offers.push(...(await taking));
          }
        } else if (s.a === 'full') {
          everFull ||= s.on;
          device.storage.room = s.on ? 0 : Infinity;
        } else {
          device.signOut();
          for (const w of typed) discarded.add(w);
          // The signed-out pages type on, and keep nothing; then the pages are new.
          for (const p of pages) type(p, 'reply:r1', 'late');
          expect(await device.records(), 'nothing after a sign-out').toEqual([]);
          for (const p of pages) p.gone();
          pages.splice(0, 2, await make(), await make());
          waiting = [];
        }
        // Every word typed is on the server, let go of by her, in a live page's box or card, or on the device.
        const kept = await onDevice();
        const live = pages.flatMap((p) => [...[...p.boxes.values(), ...p.offers].flatMap((held) => words(held.text)), ...p.closed]);
        // A send waiting on its answer is in its page too (api.ts keeps it to retry).
        live.push(...waiting.filter((send) => pages.includes(send.page)).flatMap((send) => words(send.text)));
        const posted = [...server.values()].flatMap((comment) => words(comment.text));
        for (const w of typed) {
          expect(posted.includes(w) || discarded.has(w) || live.includes(w) || kept.includes(w), w + ' is kept after ' + JSON.stringify(s)).toBe(true);
        }
      }
    }), { numRuns: RUNS, ...(process.env.KEPT_FUZZ_SEED ? { seed: Number(process.env.KEPT_FUZZ_SEED) } : {}) });
  }, 1_200_000);
});
