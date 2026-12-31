// T9.57 (docs/ARCHITECTURE.md §10.12, doc/keep-room.ts): receipts, not a timer. A dead block keeps its insides while
// another editor window could still type into it, and is collected once every such window has answered the
// server's {t:'mark', n} with {t:'seen', n}. Windows and dead blocks are stored and survive a restart; a window that
// dropped is given up after KEEP_CUTOFF_MS; the deleter's own window holds its blocks until it ends; under the structure limit the
// oldest dead blocks are taken back first, never one younger than TAKE_BACK_FLOOR_MS.
import { $createParagraphNode, $createTextNode, $getRoot, type ElementNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { CLOSE, CUSTOM_PREFIX } from '@moss-multi/protocol/sync';
import { DocDO, type DocLimits } from '../../src/doc-do.ts';
import { KEEP_CUTOFF_MS, KEPT_WINDOWS_MAX, KeepRoom, TAKE_BACK_FLOOR_MS } from '../../src/doc/keep-room.ts';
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
const heldIds = (opened: Opened): string[] => skeletonsOf(opened.dobj.document).map((home) => idOf(home.id));

describe('the cutoff and the floor', () => {
  it('are 30 days and 5 minutes', () => {
    expect(KEEP_CUTOFF_MS).toBe(30 * 24 * 60 * MINUTE);
    expect(TAKE_BACK_FLOOR_MS).toBe(5 * MINUTE);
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
    // Her own socket is past its age by then: the alarm closes it and her window reconnects, as a client does.
    expect(ada.socket.closed, 'her socket is aged out').not.toBeNull();
    await ada.attach();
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

describe('take-back under the structure limit', () => {
  const OLD = 'Keep.\n\nOld one words.\n\nOld two words.\n\nYoung three words.\n\nTail.\n';

  /** Ada removes each line at its time (ms after t0) while Ben's window stays open and never answers. */
  async function deaths(opened: Opened, times: [needle: string, at: number][]): Promise<{ ada: Pane; t0: number }> {
    const ada = await pane(opened, ADA, 'ada-window-01');
    await pane(opened, BEN, 'ben-window-01');
    const t0 = Date.now();
    for (const [needle, at] of times) {
      vi.setSystemTime(t0 + at);
      removeHolding(ada.editor, needle);
      await ada.sync();
    }
    expect(skeletonRows(opened.backing)).toHaveLength(times.length);
    return { ada, t0 };
  }

  it('a write past the structure limit takes back the dead blocks older than the floor, oldest first, never a younger one', async () => {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const opened = await note(OLD, new Backing(), Capped);
    const { ada, t0 } = await deaths(opened, [['Old one', 0], ['Old two', 10 * MINUTE], ['Young three', 28 * MINUTE]]);
    const young = skeletonRows(opened.backing).at(-1)!;
    vi.setSystemTime(t0 + 30 * MINUTE);
    limits.structCap = structsOf(opened.dobj.document) + 2;
    edit(ada.editor, () => {
      $getRoot().getLastChildOrThrow().insertAfter($createParagraphNode().append($createTextNode('A new line past the limit.')));
    });
    await ada.sync();
    vi.advanceTimersByTime(1_000);
    await ada.down();
    await ada.release();
    expect(skeletonRows(opened.backing).map(idOf), 'only the one younger than the floor is left').toEqual([idOf(young)]);
    expect(heldIds(opened), 'and it keeps its insides').toContain(idOf(young));
  });

  it('past the ceiling on what kept blocks hold, the oldest go whatever their age, even while her window is open', async () => {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const lines = Array.from({ length: 12 }, (_, i) => 'Line ' + i + ' with **bold** and *slanted* words.');
    const opened = await note('Keep.\n\n' + lines.join('\n\n') + '\n\nTail.\n', new Backing(), Capped);
    const { ada } = await deaths(opened, lines.map((_, i): [string, number] => ['Line ' + i + ' with', i * 1_000]));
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
    expect(skeletonRows(opened.backing).length, 'some went, though every one is younger than the floor').toBeLessThan(lines.length);
    expect(skeletonRows(opened.backing).map(idOf), 'the oldest first').toContain(idOf(newest));
    expect(await opened.dobj.exportMarkdown()).toContain('One more.');
  });

  it('frames past the limit while every block is still protected do not look through the blocks again', async () => {
    const limits = { ...DocDO.limits } as DocLimits;
    class Capped extends DocDO {
      static override limits = limits;
    }
    const opened = await note(OLD, new Backing(), Capped);
    const { ada } = await deaths(opened, [['Old one', 0], ['Old two', 1_000], ['Young three', 2_000]]);
    limits.structCap = structsOf(opened.dobj.document) - 1;
    const sql = opened.state.storage.sql as unknown as { exec: (query: string, ...rest: unknown[]) => unknown };
    const exec = sql.exec.bind(sql);
    let scans = 0;
    sql.exec = (query: string, ...rest: unknown[]) => {
      if (query.startsWith('SELECT client, clock, died, at, window, released, asked FROM keep_skeletons')) scans += 1;
      return exec(query, ...rest);
    };
    onTestFinished(() => { sql.exec = exec; });
    for (let i = 0; i < 5; i += 1) {
      vi.advanceTimersByTime(1_000);
      edit(ada.editor, () => {
        const last = $getRoot().getLastChildOrThrow() as ElementNode;
        last.append($createTextNode(' x'));
      });
      await ada.sync();
    }
    expect(skeletonRows(opened.backing), 'every block is still protected').toHaveLength(3);
    // Once for the take-back, once to count what they hold.
    expect(scans, 'looked through once, not on every frame').toBeLessThanOrEqual(2);
    // Past the floor, a frame takes them back.
    vi.advanceTimersByTime(TAKE_BACK_FLOOR_MS);
    await ada.socket.drop(1000);
    const ada2 = await pane(opened, ADA, 'ada-window-02');
    edit(ada2.editor, () => {
      const last = $getRoot().getLastChildOrThrow() as ElementNode;
      last.append($createTextNode(' y'));
    });
    await ada2.sync();
    expect(skeletonRows(opened.backing).length, 'once past the floor they go').toBeLessThan(3);
  });

  it('takes the oldest first, as many as asked for, and none younger than TAKE_BACK_FLOOR_MS', async () => {
    const opened = await note(OLD);
    const { ada, t0 } = await deaths(opened, [['Old one', 0], ['Old two', MINUTE], ['Young three', 2 * MINUTE]]);
    // Her window ends, so only the floor and Ben, who never answers, hold the blocks.
    await ada.socket.drop(1000);
    const [first, second, third] = skeletonRows(opened.backing).map(idOf);
    const room = new KeepRoom(opened.state.storage.sql as unknown as SqlStorage, opened.dobj.document);
    expect(room.takeBack(t0 + 4 * MINUTE), 'every one younger than the floor: none goes').toBe(0);
    expect(skeletonRows(opened.backing).map(idOf)).toEqual([first, second, third]);
    room.takeBack(t0 + 5 * MINUTE + 30_000);
    expect(skeletonRows(opened.backing).map(idOf), 'only the one past the floor goes').toEqual([second, third]);
    expect(heldIds(opened)).not.toContain(first);
    room.takeBack(t0 + 10 * MINUTE, 1);
    expect(skeletonRows(opened.backing).map(idOf), 'asked for one: the oldest goes').toEqual([third]);
    expect(heldIds(opened)).toContain(third);
  });
});

describe('at the note limits', () => {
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

  it('measures the memory and storage of many dead lines kept for a dropped window under the 30-day cutoff', { timeout: 600_000 }, async () => {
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
    // Her socket is past its age by then: the alarm closes it, her window reconnects and answers the release it is sent.
    expect(ada.closed, 'her socket is aged out').not.toBeNull();
    const back = await connectWindow(opened, ADA, { window: 'ada-window-01' });
    await back.hello();
    await back.pump();
    const release = back.events.filter((event) => event.t === 'release').at(-1);
    expect(release, 'her window is told the lines may go').toBeDefined();
    await back.deliver(CUSTOM_PREFIX + JSON.stringify({ t: 'seen', n: (release as { n: number }).n, r: (release as { r: number }).r }));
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
  it('the browser closing as the page goes (1001) leaves the window dropped, not ended; a clean close ends it', async () => {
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
