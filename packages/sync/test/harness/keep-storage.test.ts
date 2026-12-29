// T9.57 (docs/ARCHITECTURE.md §10.12, doc/persistence.ts): dual write. A note is stored as the earlier build stored
// it (ystate, yupdates) until its first edit after the update; that edit first saves an 'auto' version of the note as
// it stood, then sets keep-form and stores the note in the new form (kstate, kupdates), with an old-form copy written
// beside it in the same storage transaction. The copy, read by a plain Y.Doc, reads as the live note does, kept words
// as ordinary text. A revived block marks the copy behind and it is rebuilt, after the frame or at the next load; a
// copy the earlier build wrote since (its fingerprint no longer matches) is read as the note, which switches again.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { encodePosition, liveUnits } from '@moss-multi/core/anchor-frame';
import { STRUCT_CAP, TEXT_CHAR_CAP } from '@moss-multi/protocol/limits';
import { DocStore, KEEP_FORM } from '../../src/doc/persistence.ts';
import { encodeOldFormState } from '../../src/keep-rule.ts';
import { exportDocMarkdown } from '../../src/server-doc.ts';
import { Backing, openDoc, start, wake, type Opened } from './do-harness.ts';
import { LiveClient } from './live-client.ts';
import {
  ADA, ADA_REVIEWER, agentPush, BEN, connectWindow, metaOf, removeHolding, rowCount, settle, storedBytes, typeAfter,
} from './keep-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const LINES = 'One.\n\nTwo is here.\n\nThree.\n';
const LEGACY = '---\ntags: [alpha]\n---\nOne.\n\nGone soon.\n\nTwo is here.\n\nThree.\n\nFour.\n';
const WORDS = ' BEN WORDS';
const KEPT = WORDS.trim();
const STALE = 'old-copy-stale';
/** The tables only this build writes. */
const NEW_TABLES = ['kstate', 'kupdates', 'keep_windows', 'keep_skeletons', 'keep_agent_writes', 'keep_agent_notices', 'keep_handback'];

const storageOf = (opened: Opened) => opened.state.storage as unknown as DurableObjectStorage;

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

/** What the earlier build reads: the ystate chunks, then the yupdates rows, into a plain Y.Doc. */
function readOld(backing: Backing): Y.Doc {
  const doc = new Y.Doc();
  const state = backing.query<{ data: ArrayBuffer }>('SELECT data FROM ystate ORDER BY idx').map((row) => new Uint8Array(row.data));
  if (state.length) Y.applyUpdate(doc, concat(state));
  for (const row of backing.query<{ data: ArrayBuffer }>('SELECT data FROM yupdates ORDER BY seq')) Y.applyUpdate(doc, new Uint8Array(row.data));
  onTestFinished(() => doc.destroy());
  return doc;
}

/** DocStore.oldCopy() read by a plain Y.Doc. */
function oldCopy(opened: Opened): Y.Doc {
  const bytes = new DocStore(storageOf(opened)).oldCopy();
  if (!bytes) throw new Error('no old-form copy: the note has not switched');
  const doc = new Y.Doc();
  Y.applyUpdate(doc, bytes);
  onTestFinished(() => doc.destroy());
  return doc;
}

/** How each of the live note's shared types reads in `doc`: text as text, the rest as JSON. */
function reads(doc: Y.Doc, live: Y.Doc): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, type] of live.share) {
    const theirs = doc.get(name, type.constructor as never) as Y.AbstractType<unknown>;
    out[name] = theirs instanceof Y.Text ? theirs.toString() : JSON.stringify(theirs.toJSON());
  }
  return out;
}

/** The block of `doc` whose text holds `needle`. */
function blockWith(doc: Y.Doc, needle: string): { block: Y.XmlText; index: number } {
  const delta = doc.get('root', Y.XmlText).toDelta() as { insert: unknown }[];
  const index = delta.findIndex((op) => op.insert instanceof Y.XmlText && op.insert.toString().includes(needle));
  if (index < 0) throw new Error(`no block holds "${needle}"`);
  return { block: delta[index]!.insert as Y.XmlText, index };
}

/** The update of one change to `doc`, as the earlier build would store it in yupdates. */
function changeOf(doc: Y.Doc, change: () => void): Uint8Array {
  const updates: Uint8Array[] = [];
  const take = (update: Uint8Array) => updates.push(update);
  doc.on('update', take);
  change();
  doc.off('update', take);
  return Y.mergeUpdates(updates);
}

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

async function versionsOf(opened: Opened) {
  const listed = await opened.dobj.listVersions({ reviewer: ADA_REVIEWER });
  if (!listed.ok) throw new Error(listed.reason);
  return listed.versions;
}

async function versionText(opened: Opened, id: string): Promise<string> {
  const got = await opened.dobj.getVersion({ id, reviewer: ADA_REVIEWER });
  if (!got.ok) throw new Error(got.reason);
  return got.version.markdown;
}

/**
 * A note as the earlier build left it: a title, frontmatter, a comment, an open suggestion and a line deleted and
 * collected, all in one ystate; then a row in yupdates that deletes another line. Nothing of the new form.
 */
async function legacyNote(): Promise<Backing> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', title: 'Legacy note', markdown: LEGACY });
  const doc = opened.dobj.document;
  const ada = await LiveClient.open(opened, ADA);
  // Alone in the note, so the line is collected as the earlier build collected deleted lines.
  removeHolding(ada.editor, 'Gone soon.');
  await ada.sync();
  const { text, units } = liveUnits(doc);
  const at = text.indexOf('One');
  const anchor = { kind: 'text' as const, start: encodePosition(units[at]!, 0), end: encodePosition(units[at + 2]!, -1) };
  expect(await opened.dobj.createComment({ author: 'ada', id: 'c1', text: 'About one', anchor })).toMatchObject({ ok: true });
  expect(await agentPush(opened, (pulled) => pulled.replace('Three.', 'Three, maybe.'), true)).toMatchObject({ ok: true, suggestionId: expect.any(String) });
  await ada.sync();
  await ada.socket.drop(1000);
  ada.dispose();
  // One state in ystate, in the old form, and no log; then the new form's tables and marks go.
  new DocStore(storageOf(opened)).compact(doc);
  opened.state.alive = false;
  vi.clearAllTimers();
  const backing = opened.backing;
  for (const table of NEW_TABLES) backing.db.exec(`DROP TABLE IF EXISTS ${table}`);
  backing.db.exec("DELETE FROM meta WHERE key IN ('keep-form', 'old-copy-hash', 'old-copy-seq', 'old-copy-stale')");
  backing.db.exec('DELETE FROM versions');
  backing.db.exec('DELETE FROM version_staged');
  const old = readOld(backing);
  const removal = changeOf(old, () => old.get('root', Y.XmlText).delete(blockWith(old, 'Four.').index, 1));
  backing.db.prepare('INSERT INTO yupdates (data) VALUES (?)').run(removal);
  backing.commit();
  return backing;
}

describe('an existing note before its first edit', () => {
  it('reads exactly as the earlier build stored it, old deletions included, and nothing is written', async () => {
    const backing = await legacyNote();
    const ystate = backing.query('SELECT idx, data FROM ystate ORDER BY idx');
    const yupdates = backing.query('SELECT seq, data FROM yupdates ORDER BY seq');
    const plain = readOld(backing);
    const opened = await start(openDoc(backing));
    const live = opened.dobj.document;
    const md = await opened.dobj.exportMarkdown();
    expect(md).toBe(exportDocMarkdown(plain));
    expect(md).toContain('One.');
    expect(md).toContain('tags:');
    expect(md, 'the line deleted in ystate').not.toContain('Gone soon.');
    expect(md, 'the line deleted in yupdates').not.toContain('Four.');
    for (const name of ['root', 'title', 'comments']) expect(live.share.has(name), name).toBe(true);
    expect(reads(plain, live)).toEqual(reads(live, live));
    const ben = await client(opened, BEN);
    expect(exportDocMarkdown(ben.doc), 'a window reads the same').toBe(md);
    expect(metaOf(backing, KEEP_FORM), 'opening and reading is not an edit').toBeNull();
    expect(rowCount(backing, 'kstate') + rowCount(backing, 'kupdates')).toBe(0);
    expect(backing.query('SELECT idx, data FROM ystate ORDER BY idx')).toEqual(ystate);
    expect(backing.query('SELECT seq, data FROM yupdates ORDER BY seq')).toEqual(yupdates);
    expect(await versionsOf(opened)).toEqual([]);
  });

  it('its first edit saves one auto version of the note as it stood and sets keep-form; later edits save none', async () => {
    const backing = await legacyNote();
    const opened = await start(openDoc(backing));
    const before = await opened.dobj.exportMarkdown();
    const ben = await client(opened, BEN);
    typeAfter(ben.editor, 'Two is here.', ' Ben was here.');
    await ben.sync();
    expect(metaOf(backing, KEEP_FORM)).toBe('2');
    const versions = await versionsOf(opened);
    expect(versions.map((version) => version.kind)).toEqual(['auto']);
    const saved = await versionText(opened, versions[0]!.id);
    expect(saved, 'the note as it stood').not.toContain('Ben was here.');
    expect(saved).toContain('Two is here.');
    expect(saved.trim(), 'the note as it stood, exactly').toBe(before.trim());
    expect(await opened.dobj.exportMarkdown()).toContain('Ben was here.');
    typeAfter(ben.editor, 'One.', ' Again.');
    await ben.sync();
    expect(await versionsOf(opened)).toHaveLength(1);
  });
});

describe('the old-form copy', () => {
  it('reads as the live note does in every shared type, kept words included as ordinary text', async () => {
    const backing = await legacyNote();
    const opened = await start(openDoc(backing));
    const ada = await client(opened, ADA);
    const ben = await client(opened, BEN);
    typeAfter(ada.editor, 'One.', ' Ada.');
    await settle(ada, ben);
    expect(metaOf(backing, KEEP_FORM)).toBe('2');
    // Words that arrive after their line died (the block comes back) ...
    typeAfter(ben.editor, 'Two is here.', WORDS);
    await ben.settle();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    await ben.up();
    await settle(ada, ben);
    // ... and words that reach the server before a delete that never saw them (the block is spared).
    typeAfter(ben.editor, 'Three.', ' SPARED WORDS');
    removeHolding(ada.editor, 'Three.');
    await ben.up();
    await ada.up();
    await settle(ada, ben);
    const live = opened.dobj.document;
    const md = await opened.dobj.exportMarkdown();
    expect(md).toContain(KEPT);
    expect(md).toContain('SPARED WORDS');
    const copy = oldCopy(opened);
    expect(exportDocMarkdown(copy)).toBe(md);
    expect(reads(copy, live)).toEqual(reads(live, live));
    expect(metaOf(backing, STALE)).toBeNull();
    expect(reads(readOld(backing), live), 'what the earlier build would open').toEqual(reads(live, live));
  });

  it('a revived block marks the copy behind, and the copy is rebuilt after the frame', async () => {
    const opened = await note();
    const ada = await client(opened, ADA);
    const ben = await client(opened, BEN);
    const rebuilds = vi.spyOn(DocStore.prototype, 'rebuildOld');
    typeAfter(ben.editor, 'Two is here.', WORDS);
    await ben.settle();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    expect(rebuilds, 'a death alone is said in the old form').not.toHaveBeenCalled();
    await ben.up();
    expect(rebuilds, 'the revival is not, so the copy is rebuilt').toHaveBeenCalled();
    await settle(ada, ben);
    expect(metaOf(opened.backing, STALE)).toBeNull();
    const copy = oldCopy(opened);
    expect(exportDocMarkdown(copy)).toBe(await opened.dobj.exportMarkdown());
    expect(exportDocMarkdown(copy)).toContain(KEPT);
    expect(reads(copy, opened.dobj.document)).toEqual(reads(opened.dobj.document, opened.dobj.document));
  });

  it('a crash between the revived block and the rebuild leaves the copy marked behind, and the next load rebuilds it', async () => {
    const opened = await note();
    const ada = await client(opened, ADA);
    const ben = await client(opened, BEN);
    const rebuilds = vi.spyOn(DocStore.prototype, 'rebuildOld').mockImplementation(() => undefined);
    typeAfter(ben.editor, 'Two is here.', WORDS);
    await ben.settle();
    removeHolding(ada.editor, 'Two is here.');
    await ada.up();
    await ben.up();
    expect(rebuilds).toHaveBeenCalled();
    expect(metaOf(opened.backing, STALE), 'marked behind in the same write').toBe('1');
    expect(exportDocMarkdown(oldCopy(opened)), 'the copy lacks the revived block').not.toContain(KEPT);
    rebuilds.mockRestore();
    const woken = await start(wake(opened));
    expect(metaOf(woken.backing, STALE)).toBeNull();
    const copy = oldCopy(woken);
    const md = await woken.dobj.exportMarkdown();
    expect(md).toContain(KEPT);
    expect(exportDocMarkdown(copy)).toBe(md);
    expect(reads(copy, woken.dobj.document)).toEqual(reads(woken.dobj.document, woken.dobj.document));
  });

  for (const how of ['a row in yupdates', 'a compacted ystate'] as const) {
    it(`written by the earlier build since (${how}): the note reads the copy and switches again at its next edit`, async () => {
      const opened = await note();
      const ben = await client(opened, BEN);
      typeAfter(ben.editor, 'One.', ' Ben.');
      await ben.sync();
      expect(metaOf(opened.backing, KEEP_FORM)).toBe('2');
      if (how === 'a compacted ystate') await opened.dobj.onSave();
      await ben.socket.drop(1000);
      const backing = opened.backing;
      // The earlier build serves the note: it opens the copy and stores a change to it.
      const old = readOld(backing);
      const change = changeOf(old, () => {
        const { block } = blockWith(old, 'Two is here.');
        block.insert(block.length, ' EARLIER BUILD');
      });
      if (how === 'a row in yupdates') backing.db.prepare('INSERT INTO yupdates (data) VALUES (?)').run(change);
      else {
        backing.db.exec('DELETE FROM ystate');
        backing.db.exec('DELETE FROM yupdates');
        backing.db.prepare('INSERT INTO ystate (idx, data) VALUES (0, ?)').run(Y.encodeStateAsUpdate(old));
      }
      backing.commit();
      const earlier = (await versionsOf(opened)).map((version) => version.id);
      const woken = await start(wake(opened));
      expect(metaOf(backing, KEEP_FORM), 'the new form is set aside').toBeNull();
      expect(rowCount(backing, 'kstate') + rowCount(backing, 'kupdates')).toBe(0);
      const md = await woken.dobj.exportMarkdown();
      expect(md).toContain('EARLIER BUILD');
      expect(md).toContain('One. Ben.');
      const ada = await client(woken, ADA);
      expect(exportDocMarkdown(ada.doc)).toBe(md);
      typeAfter(ada.editor, 'Three.', ' Ada.');
      await ada.sync();
      expect(metaOf(backing, KEEP_FORM), 'switched again').toBe('2');
      const versions = await versionsOf(woken);
      expect(versions).toHaveLength(earlier.length + 1);
      const newest = versions.find((version) => !earlier.includes(version.id));
      expect(newest?.kind, 'a new auto version').toBe('auto');
      const saved = await versionText(woken, newest!.id);
      expect(saved).toContain('EARLIER BUILD');
      expect(saved).not.toContain('Ada.');
      const copy = oldCopy(woken);
      expect(exportDocMarkdown(copy)).toBe(await woken.dobj.exportMarkdown());
    });
  }
});

describe('near the note limits', () => {
  const textNote = (): string => {
    const filler = 'the quick brown fox jumps over the lazy dog and keeps on running far away ';
    return `${Array.from({ length: 2_500 }, (_, i) => `P${String(i).padStart(4, '0')} ${filler.repeat(6).slice(0, 394)}`).join('\n\n')}\n`;
  };
  const structureNote = (): string => `${Array.from({ length: 27_000 }, (_, i) => `Line ${String(i).padStart(5, '0')} kept.`).join('\n\n')}\n`;

  it('measures the old-form copy\'s size, memory and write cost', { timeout: 600_000 }, async () => {
    // Real clocks for the timings; only Date is faked, for the cutoff.
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'] });
    const mb = (bytes: number) => (bytes / 1_048_576).toFixed(2);
    const since = (from: bigint) => Number(process.hrtime.bigint() - from) / 1e6;
    const table = [
      'old-form copy near the note limits',
      '| note | chars (of cap) | structs (of cap) | new form MB | copy MB | copy in memory MB | encode new ms | encode old ms | keystroke ms | save ms |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    ];
    for (const [label, markdown] of [['text', textNote()], ['structure', structureNote()]] as const) {
      const opened = await note(markdown);
      const doc = opened.dobj.document;
      const size = await opened.dobj.noteSize();
      await opened.dobj.onSave();
      const newBytes = storedBytes(opened.backing, 'kstate') + storedBytes(opened.backing, 'kupdates');
      const copyBytes = storedBytes(opened.backing, 'ystate') + storedBytes(opened.backing, 'yupdates');
      let started = process.hrtime.bigint();
      Y.encodeStateAsUpdate(doc);
      const encodeNew = since(started);
      started = process.hrtime.bigint();
      encodeOldFormState(doc);
      const encodeOld = since(started);
      const heap0 = process.memoryUsage().heapUsed;
      const copy = new Y.Doc();
      Y.applyUpdate(copy, new DocStore(storageOf(opened)).oldCopy()!);
      const heap = process.memoryUsage().heapUsed - heap0;
      copy.destroy();
      const typist = await connectWindow(opened, ADA, { window: 'ada-window-01' });
      await typist.hello();
      const rows = [rowCount(opened.backing, 'kupdates'), rowCount(opened.backing, 'yupdates')];
      const first = typist.doc.get('root', Y.XmlText).toDelta()[0] as { insert: Y.XmlText };
      first.insert.insert(first.insert.length, 'x');
      started = process.hrtime.bigint();
      await typist.flush();
      const keystroke = since(started);
      expect([rowCount(opened.backing, 'kupdates'), rowCount(opened.backing, 'yupdates')], 'one row in each form').toEqual([rows[0]! + 1, rows[1]! + 1]);
      started = process.hrtime.bigint();
      await opened.dobj.onSave();
      const save = since(started);
      const { chars, structs } = size;
      table.push(`| ${label} | ${chars} (${((100 * chars) / TEXT_CHAR_CAP).toFixed(0)}%) | ${structs} (${((100 * structs) / STRUCT_CAP).toFixed(0)}%) | ${mb(newBytes)} | ${mb(copyBytes)} | ${mb(heap)} | ${encodeNew.toFixed(0)} | ${encodeOld.toFixed(0)} | ${keystroke.toFixed(0)} | ${save.toFixed(0)} |`);
      expect(copyBytes, 'the copy is about the note\'s size').toBeLessThanOrEqual(newBytes * 1.5 + 65_536);
      expect(heap, 'a generous bound on the copy in memory').toBeLessThan(1_024 * 1_048_576);
      expect(keystroke, 'a keystroke writes both forms quickly').toBeLessThan(5_000);
      expect(save, 'a save of both forms and the copy check').toBeLessThan(60_000);
    }
    console.log(table.join('\n'));
  });
});
