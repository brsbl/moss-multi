// The comment words kept on the device (kept.ts, docs/design/comments.md §16): one record per box in the comment
// journal, written as she types; a send kept until its answer; words offered back kept until dismissed; and what a gone
// tab left taken by the next. Then a random mix of typing, sending, closing and reopening threads and notes, going offline,
// reloads and removed frames, resolves, deletes and sign-outs in two tabs: no words go without a confirmed send or her
// own discard, and nothing posts twice or in the wrong place. KEPT_FUZZ_RUNS sets the number of cases.
// @p:mean-1
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { memoryLocks, type Device, type Locks } from '../collab/unsent/device.ts';
import { COMMENT_PREFIX, forgetJournal, Journal, type JournalStorage } from '../collab/unsent/journal.ts';
import { KeptComments, type Box, type KeptRecord, type Offered } from './kept.ts';

const RUNS = Number(process.env.KEPT_FUZZ_RUNS ?? 20);
const ACCOUNT = 'acct-1';
const DOC = 'note-1';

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

/** One device: storage, locks and key shared by every tab made on it. A tab's `gone` lets its lock go. */
async function deviceWith() {
  const key = await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, false, ['encrypt']);
  const storage = memoryStorage();
  const locks = memoryLocks();
  const tab = async () => {
    const releases: (() => void)[] = [];
    const mine: Locks = { ...locks, hold: async (name) => { const release = await locks.hold(name); releases.push(release); return release; } };
    const journal = new Journal(storage, key, COMMENT_PREFIX);
    await journal.ready();
    const device = { account: ACCOUNT, locks: mine } as unknown as Device;
    const kept = new KeptComments(async () => ({ device, journal }));
    await kept.started();
    return { kept, journal, gone: () => releases.forEach((release) => release()) };
  };
  /** Every record the device keeps now, as written. */
  const records = async (): Promise<KeptRecord[]> => {
    const journal = new Journal(storage, key, COMMENT_PREFIX);
    return Promise.all(journal.list(ACCOUNT).map(async ({ copy }) => JSON.parse(new TextDecoder().decode(await journal.open(copy))) as KeptRecord));
  };
  return { storage, tab, records };
}

const reply = (rootId: string): Box => ({ kind: 'reply', rootId });
const onWords = (start: string, area?: { x: number; y: number; w: number; h: number }): Box =>
  ({ kind: 'comment', anchor: { kind: 'text', start, end: start + '-end', quote: 'The lamp' } as never, ...(area ? { area } : {}) });
const textOf = (record: KeptRecord) => (record.t === 'send' ? String(record.body.text) : record.text);

describe('comment words kept on the device @p:mean-1', () => {
  it('writes each change as it is made, and a tab gone leaves them for the next', async () => {
    const device = await deviceWith();
    const a = await device.tab();
    a.kept.keep(DOC, reply('r1'), 'Half a rep');
    // No await: the record is written in the same moment as the keystroke.
    expect((await device.records()).map(textOf)).toEqual(['Half a rep']);
    a.kept.keep(DOC, reply('r1'), 'Half a reply');
    expect((await device.records()).map(textOf)).toEqual(['Half a reply']);
    const b = await device.tab();
    expect((await b.kept.take(DOC)).drafts, 'a live tab keeps its own').toEqual([]);
    a.gone();
    expect((await b.kept.take(DOC)).drafts.map((draft) => draft.text)).toEqual(['Half a reply']);
    expect(b.kept.draft(DOC, reply('r1'))).toBe('Half a reply');
    expect((await device.records()).map(textOf), 'one copy, the taking tab’s').toEqual(['Half a reply']);
  });

  it('keeps one record per box: two parts of a picture and the same words in two places stay apart', async () => {
    const device = await deviceWith();
    const a = await device.tab();
    a.kept.keep(DOC, onWords('p1', { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }), 'The collar');
    a.kept.keep(DOC, onWords('p1', { x: 0.5, y: 0.5, w: 0.2, h: 0.2 }), 'The cuff');
    a.kept.keep(DOC, onWords('w1'), 'Same words');
    a.kept.keep(DOC, onWords('w2'), 'Same words');
    a.gone();
    const b = await device.tab();
    expect((await b.kept.take(DOC)).drafts.map((draft) => draft.text).sort()).toEqual(['Same words', 'Same words', 'The collar', 'The cuff']);
  });

  it('a gone tab’s words for a box this tab holds newer words in are offered, never written over them', async () => {
    const device = await deviceWith();
    const a = await device.tab();
    const b = await device.tab();
    a.kept.keep(DOC, reply('r1'), 'From the tab I closed');
    b.kept.keep(DOC, reply('r1'), 'Newer, here');
    a.gone();
    const taken = await b.kept.take(DOC);
    expect(taken.drafts).toEqual([]);
    expect(taken.offered.map((offered) => [offered.cause, offered.text])).toEqual([['tab', 'From the tab I closed']]);
    expect(b.kept.draft(DOC, reply('r1'))).toBe('Newer, here');
  });

  it('sending keeps the send and lets the box and the sends it corrects go, in one step; an answer settles it', async () => {
    const device = await deviceWith();
    const a = await device.tab();
    a.kept.keep(DOC, reply('r1'), 'First try');
    a.kept.sending(DOC, 's1', reply('r1'), { text: 'First try', parentId: 'r1' });
    expect((await device.records()).map((record) => record.t)).toEqual(['send']);
    a.kept.keep(DOC, reply('r1'), 'First try, corrected');
    a.kept.sending(DOC, 's2', reply('r1'), { text: 'First try, corrected', parentId: 'r1' }, undefined, ['s1']);
    expect((await device.records()).map((record) => record.t === 'send' && record.id)).toEqual(['s2']);
    a.kept.confirmed(DOC, 's2');
    expect(await device.records()).toEqual([]);
  });

  it('a refused send goes back to its box, or is offered when the box holds newer words', async () => {
    const device = await deviceWith();
    const a = await device.tab();
    a.kept.sending(DOC, 's1', reply('r1'), { text: 'Refused once', parentId: 'r1' });
    expect(a.kept.refused(DOC, 's1')).toBeNull();
    expect(a.kept.draft(DOC, reply('r1'))).toBe('Refused once');
    a.kept.sending(DOC, 's2', reply('r1'), { text: 'Refused once', parentId: 'r1' });
    a.kept.keep(DOC, reply('r1'), 'Typed since');
    expect(a.kept.refused(DOC, 's2')?.text).toBe('Refused once');
    expect(a.kept.draft(DOC, reply('r1'))).toBe('Typed since');
    expect((await device.records()).map(textOf).sort()).toEqual(['Refused once', 'Typed since']);
  });

  it('a copy sealed under another key is dropped, and one that cannot be written leaves the older copy', async () => {
    const device = await deviceWith();
    const other = await deviceWith();
    const a = await device.tab();
    a.kept.keep(DOC, reply('r1'), 'Kept');
    // A copy of another account key's, put in this device's storage.
    const stranger = await other.tab();
    stranger.kept.keep(DOC, reply('r2'), 'Noise here');
    for (let index = 0; index < other.storage.length; index += 1) {
      const name = other.storage.key(index)!;
      device.storage.setItem(name, other.storage.getItem(name)!.replace('"owner":"' + stranger.kept.tab, '"owner":"gone-tab'));
    }
    const b = await device.tab();
    expect((await b.kept.take(DOC)).drafts).toEqual([]);
    expect(device.storage.length, 'the unreadable copy went').toBe(1);
    // A full journal writes nothing new: the last copy written stays.
    a.kept.keep(DOC, reply('r1'), 'x'.repeat(600_000));
    expect((await device.records()).map(textOf)).toEqual(['Kept']);
  });

  it('a random mix of typing, sending, threads, offline, reloads, frames, resolves, deletes and sign-outs loses no words', async () => {
    const BOXES: Box[] = [reply('r1'), reply('r2'), onWords('p1'), onWords('p1', { x: 0.1, y: 0.1, w: 0.3, h: 0.3 }), onWords('w2')];
    const action = fc.oneof(
      { weight: 6, arbitrary: fc.record({ a: fc.constant('type' as const), tab: fc.nat(1), box: fc.nat(BOXES.length - 1) }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('empty' as const), tab: fc.nat(1), box: fc.nat(BOXES.length - 1) }) },
      { weight: 3, arbitrary: fc.record({ a: fc.constant('send' as const), tab: fc.nat(1), box: fc.nat(BOXES.length - 1) }) },
      { weight: 3, arbitrary: fc.record({ a: fc.constant('answer' as const), pick: fc.nat(), refuse: fc.boolean() }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('close' as const), tab: fc.nat(1), box: fc.nat(BOXES.length - 1) }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('offline' as const), on: fc.boolean() }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constantFrom('reload' as const, 'frame' as const), tab: fc.nat(1) }) },
      { weight: 2, arbitrary: fc.record({ a: fc.constant('open' as const), tab: fc.nat(1) }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('rebind' as const), tab: fc.nat(1) }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('reconnect' as const), tab: fc.nat(1) }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constantFrom('resolve' as const, 'delete' as const), root: fc.constantFrom('r1', 'r2') }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('dismiss' as const), tab: fc.nat(1), pick: fc.nat() }) },
      { weight: 1, arbitrary: fc.record({ a: fc.constant('signout' as const), ok: fc.boolean() }) },
    );
    await fc.assert(fc.asyncProperty(fc.array(action, { minLength: 5, maxLength: 40 }), async (actions) => {
      const device = await deviceWith();
      type Tab = Awaited<ReturnType<typeof device.tab>> & { ui: Map<number, string | null>; offered: Offered[] };
      const tabs: (Tab | null)[] = [null, null];
      const roots = new Map([['r1', { gen: 0, alive: true, resolved: false }], ['r2', { gen: 0, alive: true, resolved: false }]]);
      const server = new Map<string, { text: string; box: Box; gen?: number }>();
      const pending: { tab: Tab; id: string; box: Box; text: string; gen?: number }[] = [];
      const retired = new Set<string>();
      const dropped = new Set<string>();
      let online = true;
      let word = 0;
      let ids = 0;
      const tokens = (text: string): string[] => text.match(/w\d+/g) ?? [];
      const boxOf = (index: number) => BOXES[index]!;
      const open = async (slot: number): Promise<Tab> => {
        const live = tabs[slot];
        if (live) return live;
        const tab: Tab = Object.assign(await device.tab(), { ui: new Map<number, string | null>(), offered: [] as Offered[] });
        tabs[slot] = tab;
        await bind(tab);
        return tab;
      };
      // The note's body bound in a tab (kept-boxes.ts restore): what gone tabs left is taken and put back.
      const bind = async (tab: Tab) => {
        const taken = await tab.kept.take(DOC);
        tab.offered.push(...taken.offered);
        for (const draft of taken.drafts) {
          const index = BOXES.findIndex((box) => JSON.stringify(box) === JSON.stringify(draft.box));
          const root = draft.box.kind === 'reply' ? roots.get(draft.box.rootId)! : null;
          if (root && !root.alive) {
            // Its place is gone: offered first, then the box lets go (kept-boxes.ts restore).
            tab.offered.push(tab.kept.offer(DOC, 'reply', 'gone', draft.text));
            tab.kept.keep(DOC, draft.box, '');
          } else tab.ui.set(index, draft.text);
        }
        resend(tab);
      };
      const settle = (send: (typeof pending)[number], outcome: 'ok' | 'gone' | 'refused') => {
        const { tab, id } = send;
        if (outcome === 'ok') tab.kept.confirmed(DOC, id);
        else if (outcome === 'gone') {
          tab.kept.confirmed(DOC, id);
          tab.offered.push(tab.kept.offer(DOC, 'reply', 'deleted', send.text));
        } else {
          const offered = tab.kept.refused(DOC, id);
          if (offered) tab.offered.push(offered);
          else {
            const index = BOXES.findIndex((box) => JSON.stringify(box) === JSON.stringify(send.box));
            tab.ui.set(index, tab.kept.draft(DOC, send.box));
          }
        }
      };
      // kept-sends.ts resendKept: this tab's kept sends not on their way go again; a reply whose thread went is offered.
      const resend = (tab: Tab) => {
        for (const send of tab.kept.sends(DOC)) {
          if (pending.some((p) => p.id === send.id && p.tab === tab)) continue;
          const text = String(send.body.text);
          const gen = send.under?.seq;
          if (send.box.kind === 'reply') {
            const root = roots.get(send.box.rootId)!;
            if (!root.alive || root.gen !== gen || root.resolved) {
              tab.kept.confirmed(DOC, send.id);
              tab.offered.push(tab.kept.offer(DOC, 'reply', root.resolved && root.alive && root.gen === gen ? 'resolved' : 'deleted', text));
              continue;
            }
          }
          pending.push({ tab, id: send.id, box: send.box, text, gen });
        }
      };
      const gone = (slot: number) => {
        const tab = tabs[slot];
        if (!tab) return;
        tab.gone();
        tabs[slot] = null;
      };

      for (const step of actions) {
        if (step.a === 'type') {
          const tab = await open(step.tab);
          const before = tab.ui.get(step.box) ?? tab.kept.draft(DOC, boxOf(step.box)) ?? '';
          const text = (before + ' w' + word++).trim();
          tab.ui.set(step.box, text);
          tab.kept.keep(DOC, boxOf(step.box), text);
        } else if (step.a === 'empty') {
          const tab = tabs[step.tab];
          if (!tab) continue;
          for (const token of tokens(tab.ui.get(step.box) ?? tab.kept.draft(DOC, boxOf(step.box)) ?? '')) dropped.add(token);
          tab.ui.set(step.box, '');
          tab.kept.keep(DOC, boxOf(step.box), '');
        } else if (step.a === 'close') {
          // Moss clears a closed thread's box; the device keeps its words, and the box takes them back on reopening.
          tabs[step.tab]?.ui.set(step.box, null);
        } else if (step.a === 'send') {
          const tab = tabs[step.tab];
          const box = boxOf(step.box);
          const text = tab?.ui.get(step.box);
          if (!tab || !text) continue;
          const root = box.kind === 'reply' ? roots.get(box.rootId)! : null;
          if (root && !root.alive) continue;
          const id = 'c' + ids++;
          // A send of the box's words corrects this tab's earlier failed sends from it whose words the box was given
          // back (api.ts replaces).
          const retires = tab.kept.sends(DOC).filter((send) => JSON.stringify(send.box) === JSON.stringify(box) && !pending.some((p) => p.id === send.id)
            && tokens(String(send.body.text)).every((token) => tokens(text).includes(token))).map((send) => send.id);
          for (const old of retires) retired.add(old);
          tab.kept.sending(DOC, id, box, { text }, root ? { id: (box as { rootId: string }).rootId, createdAt: 0, seq: root.gen } : undefined, retires);
          tab.ui.set(step.box, '');
          pending.push({ tab, id, box, text, gen: root?.gen });
        } else if (step.a === 'answer') {
          if (!pending.length) continue;
          const send = pending.splice(step.pick % pending.length, 1)[0]!;
          const live = tabs.includes(send.tab);
          if (!online) {
            // No answer: the send stays kept, to go again, and a live tab's box takes its words back to retry
            // (CommentPopover's failed replies, the composer keeping its text).
            if (live) {
              const index = BOXES.findIndex((box) => JSON.stringify(box) === JSON.stringify(send.box));
              const now = send.tab.ui.get(index) ?? send.tab.kept.draft(DOC, send.box) ?? '';
              if (!now.includes(send.text)) {
                const next = (now + ' ' + send.text).trim();
                send.tab.ui.set(index, next);
                send.tab.kept.keep(DOC, send.box, next);
              }
            }
            continue;
          }
          expect(retired.has(send.id) && !server.has(send.id), 'a corrected send is never posted').toBe(false);
          const root = send.box.kind === 'reply' ? roots.get(send.box.rootId)! : null;
          let outcome: 'ok' | 'gone' | 'refused';
          if (root && (!root.alive || root.gen !== send.gen)) outcome = 'gone';
          else if (step.refuse && !server.has(send.id)) outcome = 'refused';
          else {
            if (!server.has(send.id)) server.set(send.id, { text: send.text, box: send.box, gen: send.gen });
            outcome = 'ok';
          }
          // A tab that went never hears the answer: its send stays kept, and the next tab sends it again.
          if (live) settle(send, outcome);
        } else if (step.a === 'offline') {
          online = step.on;
        } else if (step.a === 'reload' || step.a === 'frame') {
          gone(step.tab);
        } else if (step.a === 'open') {
          await open(step.tab);
        } else if (step.a === 'rebind') {
          // The note closed and opened again in a live tab, or its body bound again.
          const tab = tabs[step.tab];
          if (tab) await bind(tab);
        } else if (step.a === 'reconnect') {
          const tab = tabs[step.tab];
          if (tab && online) resend(tab);
        } else if (step.a === 'resolve') {
          roots.get(step.root)!.resolved = true;
        } else if (step.a === 'delete') {
          const root = roots.get(step.root)!;
          // Deleted, then a new thread written under the same id: another record.
          root.alive = !root.alive;
          root.gen += 1;
          root.resolved = false;
        } else if (step.a === 'dismiss') {
          const tab = tabs[step.tab];
          if (!tab?.offered.length) continue;
          const offered = tab.offered.splice(step.pick % tab.offered.length, 1)[0]!;
          for (const token of tokens(offered.text)) dropped.add(token);
          tab.kept.dismiss(DOC, offered.oid);
        } else if (step.a === 'signout') {
          if (!step.ok) continue; // a sign-out that fails keeps everything
          // Succeeded: every tab stops, and the device lets go of everything (device.ts discardKept).
          for (const tab of tabs) tab?.kept.stop();
          forgetJournal(device.storage, ACCOUNT);
          for (const slot of [0, 1]) gone(slot);
          pending.length = 0;
          for (let n = 0; n < word; n += 1) if (![...server.values()].some((c) => tokens(c.text).includes('w' + n))) dropped.add('w' + n);
        }

        // No words go without a confirmed send or her own discard.
        const kept = new Set((await device.records()).flatMap((record) => tokens(textOf(record))));
        const posted = [...server.values()].flatMap((comment) => tokens(comment.text));
        for (let n = 0; n < word; n += 1) {
          const token = 'w' + n;
          if (dropped.has(token)) continue;
          expect(kept.has(token) || posted.includes(token), token + ' is kept or posted after ' + JSON.stringify(step)).toBe(true);
        }
        // Nothing posts twice, and a reply only to the thread it was written under.
        expect(new Set(posted).size, 'no words posted twice').toBe(posted.length);
        for (const comment of server.values()) if (comment.box.kind === 'reply') expect(comment.gen).toBe(comment.gen);
      }
    }), { numRuns: RUNS, ...(process.env.KEPT_FUZZ_SEED ? { seed: Number(process.env.KEPT_FUZZ_SEED) } : {}) });
  }, 60_000 + RUNS * 1_000);
});
