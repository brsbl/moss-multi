// T9.57 (docs/ARCHITECTURE.md §10.12, doc/keep-room.ts): receipts, not a timer. A dead block keeps its insides while
// another editor window could still type into it, and is collected once every such window has answered the
// server's {t:'mark', n} with {t:'seen', n}. Windows and dead blocks are stored and survive a restart; a window that
// closed cleanly is waited for no longer, one that dropped is given up after KEEP_CUTOFF_MS (an hour); the deleter's own window
// holds its blocks until it answers their release; past the ceiling on what kept blocks hold the oldest go first.
import { $createParagraphNode, $createTextNode, $getRoot } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { CLOSE, CUSTOM_PREFIX } from '@moss-multi/protocol/sync';
import { DocDO, type DocLimits } from '../../src/doc-do.ts';
import { KEEP_CUTOFF_MS, KEPT_WINDOWS_MAX, KeepRoom } from '../../src/doc/keep-room.ts';
import { skeletonsOf } from '../../src/keep-rule.ts';
import { Backing, openDoc, start, wake, type Opened } from './do-harness.ts';
import {
  ADA, BEN, connectWindow, edit, Pane, refusals, removeHolding, skeletonRows, storedBytes, typeAfter, windowRows,
} from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const CY = { id: 'cy', name: 'Cy', role: 'editor' };
const LINES = 'One.\n\nTwo is here.\n\nThree.\n';
const MINUTE = 60_000;

async function note(markdown = LINES, backing = new Backing(), Doc: typeof DocDO = DocDO): Promise<Opened> {
  const opened = await start(openDoc(backing, Doc as never));
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown });
  return opened;
}

async function pane(opened: Opened, who: typeof ADA, window: string): Promise<Pane> {
  const made = await Pane.open(opened, who, window);
  onTestFinished(() => made.doc.destroy());
  return made;
}

const skeletons = (opened: Opened): number => skeletonsOf(opened.dobj.document).length;
const structsOf = (doc: Y.Doc): number => [...doc.store.clients.values()].reduce((sum, structs) => sum + structs.length, 0);
const idOf = (row: { client: number; clock: number }) => `${row.client}:${row.clock}`;

describe('the cutoff', () => {
  it('is an hour', () => {
    expect(KEEP_CUTOFF_MS).toBe(60 * MINUTE);
  });
});

describe('receipts', () => {
  it('a dead block stays while another window could type into it, and goes once every other window answers the mark', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    const cy = await pane(opened, CY, 'cy-window-001');
    const held = skeletons(opened);
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    const [row] = skeletonRows(opened.backing);
    expect(skeletonRows(opened.backing), 'one dead block is listed').toHaveLength(1);
    expect(row!.window).toBe('ada-window-01');
    expect(skeletons(opened), 'its insides are still held').toBe(held + 1);
    vi.advanceTimersByTime(1_000);
    await ben.down();
    await cy.down();
    const n = ben.marks().at(-1);
    expect(n, 'Ben is sent a mark').toBeDefined();
    expect(n!).toBeGreaterThanOrEqual(row!.died);
    expect(cy.marks().at(-1), 'Cy is sent the same mark').toBe(n);
    await ben.seen(n);
    expect(skeletonRows(opened.backing), 'Cy has not answered').toHaveLength(1);
    await cy.seen(n! + 1_000);
    expect(skeletonRows(opened.backing), 'a receipt past the newest write confirms nothing').toHaveLength(1);
    await cy.seen(n);
    expect(skeletonRows(opened.backing), 'every other window answered; her own has not answered its release').toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    expect(skeletonRows(opened.backing), 'every other window answered, and hers its release').toEqual([]);
    expect(skeletons(opened), 'collected').toBe(held);
    expect(windowRows(opened.backing).find((w) => w.id === 'ben-window-01')?.seen).toBe(n);
  });

  it('her answer to a mark does not stand for her answer to the release at the same position', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    vi.advanceTimersByTime(1_000);
    await ben.down();
    await ben.seen();
    vi.advanceTimersByTime(1_000);
    await ada.down();
    const release = ada.socket.events.filter((event) => event.t === 'release').at(-1) as { n: number; r: number } | undefined;
    expect(release, 'her window is sent a release').toBeDefined();
    // A receipt that names only the position, as an answer to a mark there would.
    await ada.seen(release!.n);
    expect(skeletonRows(opened.backing), 'the line waits for her answer to the release').toHaveLength(1);
    await ada.release();
    expect(skeletonRows(opened.backing), 'and goes once she gives it').toEqual([]);
  });

  it('only a window\'s own principal answers for it or ends it', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    vi.advanceTimersByTime(1_000);
    await ben.down();
    const n = ben.marks().at(-1)!;
    const before = windowRows(opened.backing).find((w) => w.id === 'ben-window-01')!.seen;
    expect(before).toBeLessThan(n);
    // Cy opens with Ben's window id and answers for it, then leaves.
    const cy = await pane(opened, CY, 'ben-window-01');
    await cy.seen(n);
    expect(windowRows(opened.backing).find((w) => w.id === 'ben-window-01'), 'still Ben\'s, unanswered').toMatchObject({ principal: BEN.id, seen: before });
    await cy.socket.drop(1000);
    expect(windowRows(opened.backing).map((w) => w.id), 'and still there').toContain('ben-window-01');
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    expect(skeletonRows(opened.backing), 'the line waits for Ben').toHaveLength(1);
    await ben.seen(n);
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    expect(skeletonRows(opened.backing), 'and goes once he answers').toEqual([]);
  });

  it('windows and dead blocks survive a restart, and the words a window typed before it still find their block', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    const held = skeletons(opened);
    typeAfter(ben.editor, 'Two is here.', ' LATE WORDS');
    ben.lexical.flush();
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    expect(skeletonRows(opened.backing)).toHaveLength(1);
    // A hibernation wake: the sockets stay.
    const woken = await start(wake(opened));
    ada.rebind(woken);
    ben.rebind(woken);
    expect(skeletonRows(woken.backing), 'the dead block is still listed').toHaveLength(1);
    expect(skeletons(woken), 'and still held').toBe(held + 1);
    expect(windowRows(woken.backing).map((w) => [w.id, w.open])).toEqual([['ada-window-01', 1], ['ben-window-01', 1]]);
    await ben.up();
    await ben.down();
    await ada.down();
    const md = await woken.dobj.exportMarkdown();
    expect(md, 'Ben\'s words are kept').toContain('LATE WORDS');
    expect(ada.markdown()).toBe(md);
    expect(ben.markdown()).toBe(md);
  });

  it('a restart that loses the sockets counts their windows as dropped then, and a window that comes back still finds its block', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    typeAfter(ben.editor, 'Two is here.', ' LATE WORDS');
    ben.lexical.flush();
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    const restartAt = Date.now() + MINUTE;
    vi.setSystemTime(restartAt);
    opened.backing.sockets.length = 0;
    const woken = await start(wake(opened));
    expect(windowRows(woken.backing).map((w) => [w.id, w.open, w.dropped_at !== null])).toEqual([['ada-window-01', 0, true], ['ben-window-01', 0, true]]);
    expect(skeletonRows(woken.backing)).toHaveLength(1);
    await ben.attach(woken);
    await ada.attach(woken);
    await ben.sync();
    expect(refusals(ben.socket)).toEqual([]);
    const md = await woken.dobj.exportMarkdown();
    expect(md).toContain('LATE WORDS');
    expect(ada.markdown()).toBe(md);
  });

  it('a window that dropped is waited for KEEP_CUTOFF_MS, then given up: its block goes and its late words are refused', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    const held = skeletons(opened);
    await ben.socket.drop(1006);
    const dropped = windowRows(opened.backing).find((w) => w.id === 'ben-window-01');
    expect(dropped).toMatchObject({ open: 0, dropped_at: expect.any(Number) });
    const droppedAt = dropped!.dropped_at!;
    typeAfter(ben.editor, 'Two is here.', ' LATE WORDS');
    ben.lexical.flush();
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    expect(skeletonRows(opened.backing), 'kept for the dropped window').toHaveLength(1);
    expect(opened.backing.alarm, 'an alarm is due by the cutoff').not.toBeNull();
    expect(opened.backing.alarm!).toBeLessThanOrEqual(droppedAt + KEEP_CUTOFF_MS);
    vi.setSystemTime(droppedAt + KEEP_CUTOFF_MS - MINUTE);
    await opened.dobj.alarm();
    expect(skeletonRows(opened.backing), 'a minute before the cutoff it is still kept').toHaveLength(1);
    vi.setSystemTime(droppedAt + KEEP_CUTOFF_MS + 1);
    await opened.dobj.alarm();
    await ada.down();
    await ada.release();
    expect(skeletonRows(opened.backing), 'past the cutoff it goes, once her window has answered its release').toEqual([]);
    expect(skeletons(opened)).toBe(held);
    expect(windowRows(opened.backing).map((w) => w.id), 'Ben\'s window is given up').not.toContain('ben-window-01');
    await ben.attach();
    expect(refusals(ben.socket)).toContainEqual({ t: 'write-refused', reason: 'unresolved' });
    expect(ben.socket.closed?.code).toBe(CLOSE.writeRefused);
    expect(await opened.dobj.exportMarkdown()).not.toContain('LATE');
  });

  it('a window back after the cutoff, before the alarm has run, does not get its hold back: its block goes and its late words are refused', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    await ben.socket.drop(1006);
    const droppedAt = windowRows(opened.backing).find((w) => w.id === 'ben-window-01')!.dropped_at!;
    typeAfter(ben.editor, 'Two is here.', ' LATE WORDS');
    ben.lexical.flush();
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    await ada.socket.drop(1000);
    expect(skeletonRows(opened.backing), 'kept for the dropped window').toHaveLength(1);
    // Past the cutoff, and the alarm has not run yet.
    vi.setSystemTime(droppedAt + KEEP_CUTOFF_MS + 1);
    await ben.attach();
    expect(refusals(ben.socket)).toContainEqual({ t: 'write-refused', reason: 'unresolved' });
    expect(await opened.dobj.exportMarkdown()).not.toContain('LATE');
    expect(skeletonRows(opened.backing)).toEqual([]);
  });

  it('her delete of a line the server spared is acked when she replays it after a lost ack', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    typeAfter(ben.editor, 'Two is here.', ' BEN WORDS');
    await ben.up();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    expect(await opened.dobj.exportMarkdown(), 'the line is spared').toContain('BEN WORDS');
    // The socket drops inside the ack window: the drop cancels its ack.
    await ada.socket.drop(1006);
    await vi.advanceTimersByTimeAsync(250);
    await ada.attach();
    await vi.advanceTimersByTimeAsync(250);
    await ada.down();
    const acks = ada.socket.events.filter((event) => event.t === 'ack');
    expect(acks, 'the replayed delete is acked').not.toHaveLength(0);
  });

  it('a page that said goodbye (a clean close) holds nothing: after a reload, a line she removes alone goes in one round', async () => {
    const opened = await note();
    const first = await pane(opened, ADA, 'ada-tab-first');
    await first.socket.drop(CLOSE.normal);
    const ada = await pane(opened, ADA, 'ada-tab-second');
    const held = skeletons(opened);
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    expect(windowRows(opened.backing).map((w) => w.id)).toEqual(['ada-tab-second']);
    expect(skeletonRows(opened.backing)).toEqual([]);
    expect(skeletons(opened)).toBe(held);
  });

  it('a window counts only once its access is checked: a socket refused then leaves no window behind', async () => {
    class Checked extends DocDO {
      static override access = () => ({
        stamp: (_docId: string, sessions: string[], agents: string[]) => Promise.resolve({ key: 'owner:1', sessions: new Set(sessions), agents: new Set(agents) }),
        resolve: (_docId: string, who: { principalId: string }) => Promise.resolve(who.principalId === 'ben' ? null : { role: 'editor' as const, presence: true }),
      });
    }
    const opened = await note(LINES, new Backing(), Checked);
    await pane(opened, ADA, 'ada-window-01');
    const ben = await connectWindow(opened, BEN, { window: 'ben-window-01' });
    await vi.advanceTimersByTimeAsync(0);
    expect(ben.closed?.code, 'his access is gone').toBe(CLOSE.revoked);
    expect(windowRows(opened.backing).map((w) => w.id)).toEqual(['ada-window-01']);
  });

  it('overlapping release rounds both finish: a number given out stays good until it is answered', async () => {
    const opened = await note('One.\n\nTwo is here.\n\nThree is here.\n\nFour.\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    const held = skeletons(opened);
    const releases = () => ada.socket.events.filter((event) => event.t === 'release');
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    vi.advanceTimersByTime(1_000);
    await ada.down();
    const first = releases().at(-1) as { n: number; r: number };
    expect(first, 'the first round').toBeDefined();
    removeHolding(ada.editor, 'Three is here.');
    await ada.sync();
    vi.advanceTimersByTime(1_000);
    await ada.down();
    // Her answer to the first round arrives after the second was sent.
    await ada.socket.deliver(CUSTOM_PREFIX + JSON.stringify({ t: 'seen', n: first.n, r: first.r }));
    expect(skeletonRows(opened.backing), 'the first round finishes').toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    expect(skeletonRows(opened.backing), 'and the second').toEqual([]);
    const sent = releases().length;
    vi.advanceTimersByTime(10_000);
    await ada.down();
    expect(releases(), 'nothing more is sent').toHaveLength(sent);
    expect(skeletons(opened)).toBe(held);
  });

  it('a release number is never given out twice, even after the block it named came back', async () => {
    const opened = await note();
    const sql = opened.state.storage.sql as unknown as SqlStorage;
    const doc = new Y.Doc();
    onTestFinished(() => doc.destroy());
    const root = doc.get('root', Y.XmlText);
    const lines = [new Y.XmlText('a'), new Y.XmlText('b')];
    root.insertEmbed(0, lines[0]!);
    root.insertEmbed(1, lines[1]!);
    const [a, b] = lines.map((line) => line._item!);
    root.delete(0, 2);
    const room = new KeepRoom(sql, doc);
    room.opened('deleter-window', 'ada', 0, null);
    room.died([a!], 1, Date.now(), 'deleter-window');
    const firstR = room.releasable().get('deleter-window')!.r;
    room.revived(a!);
    room.died([b!], 2, Date.now(), 'deleter-window');
    expect(room.releasable().get('deleter-window')!.r, 'a new number').toBeGreaterThan(firstR);
    expect(new KeepRoom(sql, doc).releasable().get('deleter-window')!.r, 'kept across a restart: the outstanding one is sent again').toBe(firstR + 1);
  });

  it('alone in a note a dead block is held for its deleter\'s undo until her window answers its release, and no mark is sent', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const held = skeletons(opened);
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    expect(skeletonRows(opened.backing), 'held until her window is told').toHaveLength(1);
    vi.advanceTimersByTime(1_000);
    await ada.down();
    expect(ada.marks(), 'her own deaths ask no mark of her').toEqual([]);
    expect(ada.socket.events.filter((event) => event.t === 'release'), 'a release names the line').toHaveLength(1);
    await ada.release();
    expect(skeletonRows(opened.backing)).toEqual([]);
    expect(skeletons(opened)).toBe(held);
  });

  it('a window that closed cleanly holds nothing: the block goes once its deleter\'s window ends', async () => {
    const opened = await note();
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    await ben.socket.drop(1000);
    expect(windowRows(opened.backing).map((w) => w.id)).toEqual(['ada-window-01']);
    const held = skeletons(opened);
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    await ada.socket.drop(1000);
    expect(skeletonRows(opened.backing)).toEqual([]);
    expect(skeletons(opened)).toBe(held);
  });
});

describe('the ceiling on what kept blocks hold', () => {
  /** Ada removes each line at its time (ms after t0) while Ben's window stays open and never answers. */
  async function deaths(opened: Opened, times: [needle: string, at: number][]): Promise<Pane> {
    const ada = await pane(opened, ADA, 'ada-window-01');
    await pane(opened, BEN, 'ben-window-01');
    const t0 = Date.now();
    for (const [needle, at] of times) {
      vi.setSystemTime(t0 + at);
      removeHolding(ada.editor, needle);
      await ada.sync();
    }
    expect(skeletonRows(opened.backing)).toHaveLength(times.length);
    return ada;
  }

  it('past the ceiling on what kept blocks hold, the oldest go whatever their age, even while her window is open', async () => {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const lines = Array.from({ length: 12 }, (_, i) => 'Line ' + i + ' with **bold** and *slanted* words.');
    const opened = await note('Keep.\n\n' + lines.join('\n\n') + '\n\nTail.\n', new Backing(), Capped);
    const ada = await deaths(opened, lines.map((_, i): [string, number] => ['Line ' + i + ' with', i * 1_000]));
    const room = new KeepRoom(opened.state.storage.sql as unknown as SqlStorage, opened.dobj.document);
    const held = room.heldStructs();
    const newest = skeletonRows(opened.backing).at(-1)!;
    expect(held).toBeGreaterThan(0);
    limits.heldStructCap = Math.floor(held / 2);
    edit(ada.editor, () => {
      $getRoot().getLastChildOrThrow().insertAfter($createParagraphNode().append($createTextNode('One more.')));
    });
    await ada.sync();
    expect(refusals(ada.socket), 'her line is admitted').toEqual([]);
    const after = new KeepRoom(opened.state.storage.sql as unknown as SqlStorage, opened.dobj.document);
    expect(after.heldStructs(), 'within the ceiling').toBeLessThanOrEqual(limits.heldStructCap);
    expect(skeletonRows(opened.backing).length, 'some went, though her window is open').toBeLessThan(lines.length);
    expect(skeletonRows(opened.backing).map(idOf), 'the oldest first').toContain(idOf(newest));
    expect(await opened.dobj.exportMarkdown()).toContain('One more.');
  });
});

describe('at the note limits', () => {
  it('words that bring a kept block back are held to the limit with the block counted in full again', async () => {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const opened = await note('One.\n\nTwo is here with **bold** and *slanted* words.\n\nThree.\n', new Backing(), Capped);
    const ada = await pane(opened, ADA, 'ada-window-01');
    const ben = await pane(opened, BEN, 'ben-window-01');
    typeAfter(ben.editor, 'words.', ' LATE');
    ben.lexical.flush();
    removeHolding(ada.editor, 'Two is here');
    await ada.sync();
    const room = new KeepRoom(opened.state.storage.sql as unknown as SqlStorage, opened.dobj.document);
    const counted = structsOf(opened.dobj.document) - room.heldStructs();
    expect(room.heldStructs(), 'the line holds more than his words add').toBeGreaterThan(3);
    // Room for his words alone, not for the line they bring back.
    limits.structCap = counted + 2;
    await ben.up();
    await ben.socket.pump();
    expect(refusals(ben.socket), 'refused at the limit').toContainEqual(expect.objectContaining({ t: 'write-refused' }));
    const after = new KeepRoom(opened.state.storage.sql as unknown as SqlStorage, opened.dobj.document);
    expect(structsOf(opened.dobj.document) - after.heldStructs(), 'the note stays within it').toBeLessThanOrEqual(limits.structCap);
  });

  it('counts a kept block inside another kept block once', async () => {
    const opened = await note('- Top item\n  - Deep item\n\nAfter.\n');
    const ada = await pane(opened, ADA, 'ada-window-01');
    // Ben's window could still type into the list, so it is kept.
    await pane(opened, BEN, 'ben-window-01');
    edit(ada.editor, () => $getRoot().getFirstChild()!.remove());
    await ada.sync();
    const homes = skeletonsOf(opened.dobj.document);
    const ids = new Set(homes.map((home) => idOf(home.id)));
    expect(homes.some((home) => {
      for (let at = (home.parent as Y.AbstractType<unknown>)._item; at; at = (at.parent as Y.AbstractType<unknown>)._item) if (ids.has(idOf(at.id))) return true;
      return false;
    }), 'one kept block sits inside another').toBe(true);
    // Every struct inside the kept blocks, each once.
    const inside = new Set<string>();
    const walk = (type: Y.AbstractType<unknown>) => {
      for (let child = type._start; child; child = child.right) {
        inside.add(idOf(child.id));
        if (child.content instanceof Y.ContentType) walk(child.content.type as Y.AbstractType<unknown>);
      }
      for (const entry of type._map.values()) for (let at: Y.Item | null = entry; at; at = at.left) inside.add(idOf(at.id));
    };
    for (const home of homes) {
      inside.add(idOf(home.id));
      walk((home.content as Y.ContentType).type as Y.AbstractType<unknown>);
    }
    const room = new KeepRoom(opened.state.storage.sql as unknown as SqlStorage, opened.dobj.document);
    expect(room.heldStructs()).toBeGreaterThan(0);
    expect(room.heldStructs(), 'no more than the structs the kept blocks hold').toBeLessThanOrEqual(inside.size);
  });

  it('measures the memory and storage of many dead lines kept for a dropped window until the cutoff', { timeout: 600_000 }, async () => {
    // Real clocks for the timings; only Date is faked, for the cutoff.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'] });
    const COUNT = 27_000;
    const markdown = `${Array.from({ length: COUNT }, (_, i) => `Line ${String(i).padStart(5, '0')} kept.`).join('\n\n')}\n`;
    const opened = await note(markdown);
    const doc = opened.dobj.document;
    const ada = await connectWindow(opened, ADA, { window: 'ada-window-01' });
    await ada.hello();
    const ben = await connectWindow(opened, BEN, { window: 'ben-window-01' });
    await ben.hello();
    await ben.drop(1006);
    const mb = (bytes: number) => (bytes / 1_048_576).toFixed(1);
    const ms = (from: bigint) => Number(process.hrtime.bigint() - from) / 1e6;
    const structs0 = structsOf(doc);
    const heap0 = process.memoryUsage().heapUsed;
    const root = ada.doc.get('root', Y.XmlText);
    let started = process.hrtime.bigint();
    ada.doc.transact(() => root.delete(1, root.length - 1));
    await ada.flush();
    const deleteMs = ms(started);
    const kept = skeletonRows(opened.backing).length;
    const structs1 = structsOf(doc);
    const heap1 = process.memoryUsage().heapUsed;
    started = process.hrtime.bigint();
    await opened.dobj.onSave();
    const saveMs = ms(started);
    const stored = { kstate: storedBytes(opened.backing, 'kstate'), ystate: storedBytes(opened.backing, 'ystate') };
    vi.setSystemTime(Date.now() + KEEP_CUTOFF_MS + 1);
    started = process.hrtime.bigint();
    await opened.dobj.alarm();
    // Her window answers the release the alarm sends it.
    await ada.pump();
    const release = ada.events.filter((event) => event.t === 'release').at(-1);
    expect(release, 'her window is told the lines may go').toBeDefined();
    await ada.deliver(CUSTOM_PREFIX + JSON.stringify({ t: 'seen', n: (release as { n: number }).n, r: (release as { r: number }).r }));
    const collectMs = ms(started);
    const structs2 = structsOf(doc);
    const heap2 = process.memoryUsage().heapUsed;
    console.log([
      `dead lines kept for a dropped window at the structure limit (${COUNT} lines, ${structs0} structs before)`,
      '| measure | value |',
      '| --- | --- |',
      `| lines kept (keep_skeletons rows) | ${kept} |`,
      `| structs held while kept | ${structs1} |`,
      `| heap while kept, MB (delta) | ${mb(heap1)} (${mb(heap1 - heap0)}) |`,
      `| stored new form / old-form copy, MB | ${mb(stored.kstate)} / ${mb(stored.ystate)} |`,
      `| the delete frame, ms | ${deleteMs.toFixed(0)} |`,
      `| the save (both forms), ms | ${saveMs.toFixed(0)} |`,
      `| collection past the cutoff, ms | ${collectMs.toFixed(0)} |`,
      `| structs after collection | ${structs2} |`,
      `| heap after collection, MB | ${mb(heap2)} |`,
    ].join('\n'));
    expect(kept).toBe(COUNT - 1);
    expect(skeletonRows(opened.backing)).toEqual([]);
    expect(structs2).toBeLessThan(structs1);
    expect(heap1 - heap0, 'a generous bound on the heap the kept lines take').toBeLessThan(512 * 1_048_576);
    expect(deleteMs + saveMs + collectMs).toBeLessThan(120_000);
  });
});

// Undo is never worse than m9 (T9.57): a person alone near the structure cap who removes a large part and presses
// Cmd+Z gets it back, whether the server still holds what she removed or has let it go; alone, it comes back as a
// copy, as published Yjs puts it back. Kept blocks are left out of the limits, as m9 never has them.
describe('undo near the structure limit, alone', () => {
  const PASSAGE = Array.from({ length: 120 }, (_, i) => 'Passage line ' + i + ' with a few words.').join('\n\n');
  const NOTE = 'Keep this first.\n\n' + PASSAGE + '\n\nKeep this last.\n';

  /** Her Cmd+Z: the body's undo of the binding's writes. */
  const undoOf = (pane: Pane) => new Y.UndoManager(pane.doc.get('root', Y.XmlText), { trackedOrigins: new Set([pane.lexical.binding]), captureTimeout: 0 });

  async function nearTheCap(cap: number | null): Promise<{ opened: Opened; ada: Pane; before: string; limits: DocLimits; undo: Y.UndoManager }> {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const opened = await note(NOTE, new Backing(), Capped);
    const ada = await pane(opened, ADA, 'ada-window-01');
    const undo = undoOf(ada);
    onTestFinished(() => undo.destroy());
    const before = await opened.dobj.exportMarkdown();
    // Exactly the room m9 needs to admit her Cmd+Z (as published Yjs puts the passage back, a copy): a held copy of what
    // she removed must not take any of it.
    if (cap !== null) limits.structCap = cap;
    edit(ada.editor, () => {
      const lines = $getRoot().getChildren();
      for (const line of lines.slice(1, -1)) line.remove();
    });
    await ada.sync();
    expect(await opened.dobj.exportMarkdown()).not.toContain('Passage line');
    return { opened, ada, before, limits, undo };
  }

  /**
   * The structures the note holds after her Cmd+Z once the server has let the passage go, as m9 holds them: the
   * smallest cap under which m9 admits it (m9-undo-cap.test.ts on m9 finds the same count; m9 refuses it below).
   */
  async function m9Needs(): Promise<number> {
    const { opened, ada, undo } = await nearTheCap(null);
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    const mine = structsOf(ada.doc);
    undo.undo();
    await ada.sync();
    expect(refusals(ada.socket)).toEqual([]);
    const needs = structsOf(opened.dobj.document);
    console.log('KEEP-CAP her Cmd+Z of the passage needs a structure cap of ' + needs + '; her copy grew ' + mine + ' -> ' + structsOf(ada.doc));
    return needs;
  }

  it('let go early (her window answered its release), her Cmd+Z puts the passage back as a copy, refused nothing', async () => {
    const { opened, ada, before, undo } = await nearTheCap(await m9Needs());
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    expect(skeletonRows(opened.backing), 'the server has let the passage go').toEqual([]);
    undo.undo();
    await ada.sync();
    expect(refusals(ada.socket)).toEqual([]);
    expect(ada.socket.closed).toBeNull();
    expect(await opened.dobj.exportMarkdown()).toBe(before);
    expect(ada.markdown()).toBe(before);
  });

  it('still held (Cmd+Z before the release arrives), her Cmd+Z puts the passage back, refused nothing', async () => {
    const cap = await m9Needs();
    const { opened, ada, before, undo } = await nearTheCap(cap);
    expect(skeletonRows(opened.backing).length, 'held for her undo').toBeGreaterThan(0);
    const room = new KeepRoom(opened.state.storage.sql as unknown as SqlStorage, opened.dobj.document);
    const counted = () => structsOf(opened.dobj.document) + ' structs, ' + room.heldStructs() + ' held';
    const was = counted();
    const mine = structsOf(ada.doc);
    undo.undo();
    console.log('KEEP-CAP still held: her copy grew ' + mine + ' -> ' + structsOf(ada.doc));
    await ada.sync();
    console.log('KEEP-CAP still held, cap ' + cap + ': before her Cmd+Z ' + was + '; after ' + counted() + '; refusals ' + JSON.stringify(refusals(ada.socket)));
    expect(refusals(ada.socket)).toEqual([]);
    expect(ada.socket.closed).toBeNull();
    expect(await opened.dobj.exportMarkdown()).toBe(before);
  });

  it('a release that crosses her Cmd+Z in flight is harmless: the undo lands in place before her answer', async () => {
    const { opened, ada, before, undo } = await nearTheCap(await m9Needs());
    vi.advanceTimersByTime(1_000);
    undo.undo();
    ada.lexical.flush();
    await ada.socket.push();
    await ada.down();
    await ada.release();
    expect(refusals(ada.socket)).toEqual([]);
    expect(await opened.dobj.exportMarkdown()).toBe(before);
  });
});


describe('dropped windows', () => {
  it('a close that is not clean (the browser\'s own 1001, a page gone without its goodbye) leaves the window dropped; a clean close ends it', async () => {
    const opened = await note();
    const gone = await connectWindow(opened, BEN, { window: 'ben-window-01' });
    await gone.hello();
    await gone.drop(1001);
    expect(windowRows(opened.backing).find((w) => w.id === 'ben-window-01')).toMatchObject({ open: 0, dropped_at: expect.any(Number) });
    const clean = await connectWindow(opened, BEN, { window: 'ben-window-02' });
    await clean.hello();
    await clean.drop(CLOSE.normal);
    expect(windowRows(opened.backing).map((w) => w.id)).not.toContain('ben-window-02');
  });

  it('are capped per note: past KEPT_WINDOWS_MAX the oldest dropped one goes first', async () => {
    const opened = await note();
    for (let i = 0; i < KEPT_WINDOWS_MAX + 5; i += 1) {
      vi.setSystemTime(Date.now() + 1_000);
      const socket = await connectWindow(opened, BEN, { window: 'ben-window-' + String(i).padStart(3, '0') });
      await socket.hello();
      await socket.drop(CLOSE.leftUnsent);
    }
    const rows = windowRows(opened.backing);
    expect(rows, 'at most the cap waits').toHaveLength(KEPT_WINDOWS_MAX);
    expect(rows.map((row) => row.id), 'the oldest dropped went first').not.toContain('ben-window-004');
    expect(rows.map((row) => row.id)).toContain('ben-window-005');
  });

  it('a dropped window is given up at the cutoff by the alarm even when no block is held', async () => {
    const opened = await note();
    const socket = await connectWindow(opened, BEN, { window: 'ben-window-01' });
    await socket.hello();
    await socket.drop(CLOSE.leftUnsent);
    const dropped = windowRows(opened.backing).find((w) => w.id === 'ben-window-01');
    expect(dropped).toMatchObject({ open: 0 });
    expect(skeletonRows(opened.backing), 'nothing is held').toHaveLength(0);
    expect(opened.backing.alarm, 'an alarm is due by the cutoff').not.toBeNull();
    expect(opened.backing.alarm!).toBeLessThanOrEqual(dropped!.dropped_at! + KEEP_CUTOFF_MS);
    vi.setSystemTime(dropped!.dropped_at! + KEEP_CUTOFF_MS + 1);
    await opened.dobj.alarm();
    expect(windowRows(opened.backing).map((w) => w.id), 'given up').not.toContain('ben-window-01');
  });
});
