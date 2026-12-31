// T9.57 (docs/ARCHITECTURE.md §10.12, doc/persistence.ts): the keep rule changes nothing in how a note is stored. A
// note stored before it reads as it was stored and opening it writes no row; an edit is a log row like any other,
// and words kept in a removed block are in the rows, so they survive a compaction and a restart. An edit whose row
// cannot be stored is never acknowledged: the instance goes, and the window sends it again.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { DocStore, STATE_CHUNK_BYTES } from '../../src/doc/persistence.ts';
import * as Y from 'yjs';
import { exportDocMarkdown } from '../../src/server-doc.ts';
import { type Backing, openDoc, start, wake, type Opened } from './do-harness.ts';
import { LiveClient } from './live-client.ts';
import { ADA, BEN, removeHolding, rowCount, settle, typeAfter } from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const LINES = 'One.\n\nTwo is here.\n\nThree.\n';
const WORDS = ' BEN WORDS';
const KEPT = WORDS.trim();

const storageOf = (opened: Opened) => opened.state.storage as unknown as DurableObjectStorage;

async function note(markdown = LINES): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown });
  return opened;
}

async function client(opened: Opened, who: typeof ADA): Promise<LiveClient> {
  const made = await LiveClient.open(opened, who);
  onTestFinished(() => made.dispose());
  return made;
}

/** The note's rows: state chunks and log rows, as stored. */
const rows = (backing: Backing) => ({
  ystate: backing.query('SELECT idx, data FROM ystate ORDER BY idx'),
  yupdates: backing.query('SELECT seq, data FROM yupdates ORDER BY seq'),
});

describe('storage under the keep rule', () => {
  it('a note stored before it reads as stored, and opening and reading it writes no row', async () => {
    const opened = await note();
    const ada = await client(opened, ADA);
    removeHolding(ada.editor, 'Two is here.');
    await ada.sync();
    await ada.socket.drop(1000);
    new DocStore(storageOf(opened)).compact(opened.dobj.document);
    const backing = opened.backing;
    for (const table of ['keep_windows', 'keep_skeletons']) backing.db.exec('DROP TABLE IF EXISTS ' + table);
    backing.commit();
    const before = rows(backing);
    const woken = await start(wake(opened));
    const md = await woken.dobj.exportMarkdown();
    expect(md).toBe('One.\n\nThree.');
    const ben = await client(woken, BEN);
    expect(exportDocMarkdown(ben.doc), 'a window reads the same').toBe(md);
    expect(rows(backing), 'nothing is written').toEqual(before);
  });

  it('words kept in a removed line are in the rows: they survive a compaction and a restart', async () => {
    const opened = await note();
    const ada = await client(opened, ADA);
    const ben = await client(opened, BEN);
    typeAfter(ben.editor, 'Two is here.', WORDS);
    await ben.settle();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    await ben.up();
    await settle(ada, ben);
    expect(await opened.dobj.exportMarkdown()).toContain(KEPT);
    expect(rowCount(opened.backing, 'yupdates'), 'each edit is a log row').toBeGreaterThan(0);
    new DocStore(storageOf(opened)).compact(opened.dobj.document);
    opened.backing.commit();
    const woken = await start(wake(opened));
    expect(await woken.dobj.exportMarkdown()).toContain(KEPT);
  });

  it('a window that reconnects after words were kept writes no row', async () => {
    const opened = await note();
    const ada = await client(opened, ADA);
    const ben = await client(opened, BEN);
    typeAfter(ben.editor, 'Two is here.', WORDS);
    await ben.settle();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    await ben.up();
    await settle(ada, ben);
    expect(await opened.dobj.exportMarkdown()).toContain(KEPT);
    const before = rows(opened.backing);
    for (let i = 0; i < 3; i += 1) {
      await ben.reconnect();
      await ada.reconnect();
      await settle(ada, ben);
    }
    expect(rows(opened.backing), 'nothing is written').toEqual(before);
  });

  it('an update too large for a row still moves the position on, and the note reopens as it was', async () => {
    const opened = await note();
    const md = await opened.dobj.exportMarkdown();
    const store = new DocStore(storageOf(opened));
    store.load(new Y.Doc());
    const before = store.lastSeq;
    store.record(new Uint8Array(STATE_CHUNK_BYTES + 1));
    expect(store.lastSeq, 'a position of its own').toBe(before + 1);
    opened.backing.commit();
    const woken = await start(wake(opened));
    expect(await woken.dobj.exportMarkdown()).toBe(md);
  });

  it('an edit whose row cannot be stored is never acknowledged: the note opens as stored, and the window sends it again', async () => {
    const opened = await note();
    const ben = await client(opened, BEN);
    await ben.sync();
    const acks = () => ben.socket.events.filter((event) => event.t === 'ack').length;
    const before = acks();
    vi.spyOn(DocStore.prototype, 'record').mockImplementation(() => {
      throw new Error('storage is down');
    });
    typeAfter(ben.editor, 'One.', ' Kept?');
    await ben.sync().catch(() => undefined);
    await vi.advanceTimersByTimeAsync(5_000).catch(() => undefined);
    expect(opened.state.alive, 'the instance is dropped').toBe(false);
    expect(acks(), 'no ack for the edit').toBe(before);
    vi.restoreAllMocks();
    const woken = await start(wake(opened));
    expect(await woken.dobj.exportMarkdown(), 'the note as it was stored').toBe('One.\n\nTwo is here.\n\nThree.');
    await ben.reconnect(woken);
    await ben.sync();
    expect(await woken.dobj.exportMarkdown(), 'the window sent it again').toBe('One. Kept?\n\nTwo is here.\n\nThree.');
  });
});
