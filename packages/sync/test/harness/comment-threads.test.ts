// A comment thread's own id (T9.66; docs/design/comments.md §2, §12): the DocDO keeps one on each first comment's
// `c:` record, never the same twice, and a root delete hands it to the reply it promotes in the same write. First
// comments stored without one are given one at the next start, in one write that marks nothing edited.
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { DocDO } from '../../src/doc-do.ts';
import { COMMENT_ORIGIN } from '../../src/doc/comments-guard.ts';
import { COMMENT_STATE_SHARE, entryBytes } from '../../src/doc/comments.ts';
import { connect, counts, openDoc, start, wake, type Opened } from './do-harness.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const MARKDOWN = 'The quick brown fox jumps over the lazy dog.\n\nA second line for the peer.';
const SEED = 'The %%m:c1:start%%quick brown%%m:c1:end%% fox jumps over the %%m:c2:start%%lazy dog%%m:c2:end%%.';
const SIDECAR = {
  c1: { text: 'first', createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user' },
  c2: { text: 'second', createdAt: 1_700_000_001, updatedAt: 1_700_000_001, source: 'user' },
  r1: { text: 'a reply', createdAt: 1_700_000_002, updatedAt: 1_700_000_002, source: 'user', parentId: 'c1' },
};

type Rec = Record<string, unknown> & { parentId?: string; thread?: unknown };
const records = (doc: Y.Doc): Map<string, Rec> => {
  const out = new Map<string, Rec>();
  for (const [key, value] of doc.getMap<Rec>('comments')) if (key.startsWith('c:') && value && typeof value === 'object') out.set(key.slice(2), value);
  return out;
};
const record = (opened: Opened, id: string): Rec | undefined => records(opened.dobj.document).get(id);
const threadOf = (opened: Opened, id: string): unknown => record(opened, id)?.thread;
/** The live first comments carrying `thread`. */
const carriers = (doc: Y.Doc, thread: unknown): string[] =>
  [...records(doc)].filter(([, value]) => value.parentId === undefined && value.thread === thread).map(([id]) => id);
const isThreadId = (value: unknown): boolean => typeof value === 'string' && value.length > 0;
const metaOf = (opened: Opened, key: string) => opened.backing.query<{ value: string }>('SELECT value FROM meta WHERE key = ?', key)[0]?.value ?? null;
const setMeta = (opened: Opened, key: string, value: string) => {
  opened.backing.query('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)', key, value);
};

/** Changes DocDO.limits for the rest of the test. */
function withLimits(change: Partial<typeof DocDO.limits>): void {
  const limits = DocDO.limits;
  DocDO.limits = { ...limits, ...change } as typeof limits;
  onTestFinished(() => {
    DocDO.limits = limits;
  });
}

async function note(markdown = MARKDOWN): Promise<Opened> {
  const opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown });
  return opened;
}

const root = (opened: Opened, id: string, quote: string, author = 'ada') =>
  opened.dobj.createComment({ author, id, text: `${id} says`, anchor: { quote } });
const reply = (opened: Opened, id: string, parentId: string, author = 'ben') =>
  opened.dobj.createComment({ author, id, text: `${id} says`, parentId });

/**
 * Rewrites every first comment without its thread id, as the reserved writer: the records a server before this change
 * stored. Nothing else of each record changes.
 */
function strip(opened: Opened): void {
  const doc = opened.dobj.document;
  const r = Number(metaOf(opened, 'commentsClient'));
  const comments = doc.getMap<Rec>('comments');
  const own = doc.clientID;
  doc.clientID = r;
  try {
    doc.transact(() => {
      for (const [key, value] of [...comments]) {
        if (!key.startsWith('c:') || value.parentId !== undefined || !('thread' in value)) continue;
        const bare = { ...value };
        delete bare.thread;
        comments.set(key, bare);
      }
    }, COMMENT_ORIGIN);
  } finally {
    doc.clientID = own;
  }
  for (const [, value] of records(doc)) expect(value.thread, 'stored without a thread id').toBeUndefined();
}

describe('the server gives each thread an id', () => {
  it("a new thread's first comment carries a thread id, a reply none, and two threads two different ids", async () => {
    const opened = await note();
    expect(await root(opened, 'a', 'quick brown')).toMatchObject({ ok: true });
    expect(await reply(opened, 'a1', 'a')).toMatchObject({ ok: true });
    expect(await root(opened, 'b', 'lazy dog')).toMatchObject({ ok: true });
    expect(isThreadId(threadOf(opened, 'a')), 'a first comment carries a thread id').toBe(true);
    expect(isThreadId(threadOf(opened, 'b'))).toBe(true);
    expect(threadOf(opened, 'a'), 'two threads, two ids').not.toBe(threadOf(opened, 'b'));
    expect(record(opened, 'a1'), 'a reply carries none').not.toHaveProperty('thread');
    expect(threadOf(await start(wake(opened)), 'a'), 'stored').toBe(threadOf(opened, 'a'));
  });

  it('an edit, a reaction, a resolve and a reopen keep it', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    const thread = threadOf(opened, 'a');
    expect(isThreadId(thread)).toBe(true);
    expect(await opened.dobj.editComment({ id: 'a', author: 'ada', text: 'edited' })).toMatchObject({ ok: true });
    expect(threadOf(opened, 'a'), 'through an edit').toBe(thread);
    expect(await opened.dobj.reactComment({ id: 'a', principal: 'ben', emoji: '👍', on: true })).toMatchObject({ ok: true });
    expect(threadOf(opened, 'a'), 'through a reaction').toBe(thread);
    expect(await opened.dobj.resolveComment({ id: 'a', resolved: true, by: 'user' })).toMatchObject({ ok: true });
    expect(threadOf(opened, 'a'), 'through a resolve').toBe(thread);
    expect(await opened.dobj.resolveComment({ id: 'a', resolved: false, by: 'user' })).toMatchObject({ ok: true });
    expect(threadOf(opened, 'a'), 'through a reopen').toBe(thread);
  });

  it('a root delete with replies gives it to the promoted reply; replayed update by update, exactly one first comment carries it after each', async () => {
    const opened = await start(openDoc());
    const updates: Uint8Array[] = [];
    opened.dobj.document.on('update', (update: Uint8Array) => updates.push(update));
    await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', markdown: MARKDOWN });
    await root(opened, 'a', 'quick brown');
    vi.setSystemTime(Date.now() + 2_000);
    await reply(opened, 'a1', 'a');
    vi.setSystemTime(Date.now() + 2_000);
    await reply(opened, 'a2', 'a', 'cara');
    const thread = threadOf(opened, 'a');
    expect(await opened.dobj.deleteComment({ id: 'a', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'a1' });
    expect(threadOf(opened, 'a1'), 'the promoted reply carries the thread id').toBe(thread);
    expect(record(opened, 'a2'), 'a reply still carries none').not.toHaveProperty('thread');
    expect(await opened.dobj.deleteComment({ id: 'a1', author: 'ben', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'a2' });
    expect(threadOf(opened, 'a2'), 'and on to the next').toBe(thread);
    expect(carriers(opened.dobj.document, thread)).toEqual(['a2']);

    const replay = new Y.Doc();
    let created = false;
    for (const update of updates) {
      Y.applyUpdate(replay, update);
      const holding = carriers(replay, thread);
      if (holding.length) created = true;
      if (created) expect(holding, 'exactly one first comment carries it').toHaveLength(1);
      for (const [, value] of records(replay)) if (value.parentId !== undefined) expect(value, 'never a reply').not.toHaveProperty('thread');
    }
    expect(created).toBe(true);
    expect(threadOf(await start(wake(opened)), 'a2'), 'stored').toBe(thread);
  });

  it('a thread deleted whole takes it, and a thread written later under the deleted comment id has another', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    await reply(opened, 'a1', 'a');
    const thread = threadOf(opened, 'a');
    expect(await opened.dobj.deleteComment({ id: 'a', author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
    expect(carriers(opened.dobj.document, thread), 'gone with its thread').toEqual([]);
    expect(await root(opened, 'a', 'lazy dog')).toMatchObject({ ok: true });
    expect(isThreadId(threadOf(opened, 'a'))).toBe(true);
    expect(threadOf(opened, 'a'), 'another thread, another id').not.toBe(thread);
  });

  it('a sidecar import gives one to each imported first comment', async () => {
    const opened = await start(openDoc());
    await opened.dobj.create({ folderId: 'folder', ownerId: 'owner', author: 'importer', markdown: SEED, comments: SIDECAR } as never);
    expect(record(opened, 'c1'), 'imported').toBeDefined();
    expect(isThreadId(threadOf(opened, 'c1'))).toBe(true);
    expect(isThreadId(threadOf(opened, 'c2'))).toBe(true);
    expect(threadOf(opened, 'c1')).not.toBe(threadOf(opened, 'c2'));
    expect(record(opened, 'r1'), 'an imported reply carries none').not.toHaveProperty('thread');
  });

  it('first comments stored without one have one after the next start, in one write; a second start writes nothing', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    await reply(opened, 'a1', 'a');
    await root(opened, 'b', 'lazy dog');
    strip(opened);
    const before = new Map([...records(opened.dobj.document)].map(([id, value]) => [id, { ...value }]));
    const rows = counts(opened.backing).updates;

    const woken = await start(wake(opened));
    expect(isThreadId(threadOf(woken, 'a')), 'a first comment stored without one has one').toBe(true);
    expect(isThreadId(threadOf(woken, 'b'))).toBe(true);
    expect(threadOf(woken, 'a')).not.toBe(threadOf(woken, 'b'));
    expect(record(woken, 'a1'), 'a reply gets none').not.toHaveProperty('thread');
    for (const [id, was] of before) {
      const now = { ...record(woken, id) };
      delete now.thread;
      expect(now, `${id}: no other field changes`).toEqual(was);
    }
    expect(counts(woken.backing).updates - rows, 'in one write').toBe(1);

    const vector = Y.encodeStateVector(woken.dobj.document);
    const again = await start(wake(woken));
    expect(Y.encodeStateVector(again.dobj.document), 'a second start writes nothing').toEqual(vector);
    expect(counts(again.backing).updates - rows).toBe(1);
    expect(threadOf(again, 'a')).toBe(threadOf(woken, 'a'));
  });

  it("the stamp's write, measured: ten threads stored without an id take one row of a few hundred bytes", async () => {
    const opened = await note();
    for (let i = 0; i < 10; i += 1) {
      vi.setSystemTime(Date.now() + 1_000);
      await root(opened, `t${i}`, i % 2 === 0 ? 'quick brown' : 'lazy dog');
    }
    strip(opened);
    const was = Number(opened.backing.query<{ seq: number }>('SELECT MAX(seq) AS seq FROM yupdates')[0]?.seq ?? 0);
    const stateBefore = Y.encodeStateAsUpdate(opened.dobj.document).byteLength;
    const woken = await start(wake(opened));
    const rows = woken.backing.query<{ n: number }>('SELECT length(data) AS n FROM yupdates WHERE seq > ?', was);
    expect(rows.length, 'one row').toBe(1);
    const written = Number(rows[0].n);
    const grown = Y.encodeStateAsUpdate(woken.dobj.document).byteLength - stateBefore;
    // Each stamp rewrites its record whole (a Y.Map value is one item), so the row carries ten records with their ids.
    expect(written, 'the row').toBeLessThan(10 * 512);
    console.info(`T9.66 stamp: 10 threads, one row of ${written} bytes; the note's state grew ${grown} bytes`);
  });

  it('a note in Trash is not stamped', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    strip(opened);
    setMeta(opened, 'deleted', '1');
    const vector = Y.encodeStateVector(opened.dobj.document);
    const woken = await start(wake(opened));
    expect(threadOf(woken, 'a')).toBeUndefined();
    expect(Y.encodeStateVector(woken.dobj.document)).toEqual(vector);
  });

  const threeThreads = async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    vi.setSystemTime(Date.now() + 2_000);
    await root(opened, 'b', 'lazy dog');
    vi.setSystemTime(Date.now() + 2_000);
    await root(opened, 'c', 'second line');
    strip(opened);
    return opened;
  };

  it('a note whose comment room is used up stamps none past it, oldest first', async () => {
    // Room for one stamp and a half.
    const bytes = await threeThreads();
    const bare = record(bytes, 'a')!;
    const one = entryBytes('c:a', { ...bare, thread: crypto.randomUUID() }) - entryBytes('c:a', bare);
    const state = Y.encodeStateAsUpdate(bytes.dobj.document).byteLength;
    withLimits({ stateCapBytes: Math.ceil((state + 1.5 * one) / COMMENT_STATE_SHARE) });
    const roomed = await start(wake(bytes));
    expect(isThreadId(threadOf(roomed, 'a')), 'the oldest first comment is stamped').toBe(true);
    expect(threadOf(roomed, 'b'), 'none past the room').toBeUndefined();
    expect(threadOf(roomed, 'c')).toBeUndefined();
  });

  it('a note whose structure headroom is used up stamps none past it, oldest first', async () => {
    const opened = await threeThreads();
    const { structs } = await opened.dobj.noteSize();
    // Headroom for one struct.
    withLimits({ structCap: structs + 1 - DocDO.limits.structHeadroom });
    const woken = await start(wake(opened));
    expect(isThreadId(threadOf(woken, 'a')), 'the oldest first comment is stamped').toBe(true);
    expect(threadOf(woken, 'b'), 'none past the headroom').toBeUndefined();
    expect(threadOf(woken, 'c')).toBeUndefined();
  });

  it('a reply naming the thread its parent carries is written; naming another, or a parent that carries none or is gone, is parent-missing', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    const thread = threadOf(opened, 'a') as string;
    expect(await opened.dobj.createComment({ author: 'ben', id: 'a1', text: 'in its thread', parentId: 'a', thread })).toMatchObject({ ok: true });
    expect(record(opened, 'a1'), 'written, as a reply without a thread id of its own').not.toHaveProperty('thread');
    const missing = { ok: false, status: 409, error: 'parent-missing' };
    expect(await opened.dobj.createComment({ author: 'ben', id: 'a2', text: 'another thread', parentId: 'a', thread: 'another' })).toEqual(missing);
    expect(await opened.dobj.createComment({ author: 'ben', id: 'a3', text: 'gone', parentId: 'nope', thread })).toEqual(missing);
    expect(record(opened, 'a2')).toBeUndefined();
    // The thread deleted whole and an unrelated one written under the same id: a reply naming the old thread is refused.
    expect(await opened.dobj.deleteComment({ id: 'a', author: 'ada', scope: 'thread' })).toMatchObject({ ok: true });
    expect(await root(opened, 'a', 'lazy dog')).toMatchObject({ ok: true });
    expect(await opened.dobj.createComment({ author: 'ben', id: 'a4', text: 'sent to the old thread', parentId: 'a', thread })).toEqual(missing);
    expect(record(opened, 'a4'), 'the unrelated thread gets nothing').toBeUndefined();
    // A parent that carries none: stripped as a previous server stored it.
    strip(opened);
    expect(await opened.dobj.createComment({ author: 'ben', id: 'a5', text: 'no id on the parent', parentId: 'a', thread })).toEqual(missing);
    expect(await opened.dobj.createComment({ author: 'ben', id: 'a6', text: 'naming none', parentId: 'a' }), 'a reply naming none is served as before').toMatchObject({ ok: true });
  });

  it('an id already written answers exists whatever the reply names, so a lost answer lands once', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    const thread = threadOf(opened, 'a') as string;
    expect(await opened.dobj.createComment({ author: 'ben', id: 'a1', text: 'once', parentId: 'a', thread })).toMatchObject({ ok: true });
    expect(await opened.dobj.deleteComment({ id: 'a', author: 'ada', scope: 'comment' })).toMatchObject({ ok: true, promoted: 'a1' });
    for (const names of [thread, 'another', undefined]) {
      expect(await opened.dobj.createComment({ author: 'ben', id: 'a1', text: 'once', parentId: 'a', ...(names ? { thread: names } : {}) })).toEqual({ ok: false, status: 409, error: 'exists' });
    }
  });

  it('the stamp adds no auto version when the last socket leaves, and the version of a later real change holds the thread id', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    strip(opened);
    // As after an auto version: nothing counted since.
    setMeta(opened, 'version-updates', '0');
    const woken = await start(wake(opened));
    const thread = threadOf(woken, 'a');
    expect(isThreadId(thread), 'stamped').toBe(true);
    const listed = async () => {
      const result = await woken.dobj.listVersions({ reviewer: { id: 'owner', role: 'owner' } });
      if (!result.ok) throw new Error(`list refused: ${result.reason}`);
      return result.versions;
    };
    // Someone opens the note and leaves: the last socket leaving after the stamp writes no version.
    const visit = await connect(woken, { id: 'ben', role: 'editor' });
    await visit.hello();
    await visit.drop();
    expect(await listed(), 'the stamp is not a change a version waits for').toEqual([]);
    // A later real change: the auto version its last socket writes holds the thread id.
    const ada = await connect(woken, { id: 'ada', role: 'editor' });
    await ada.hello();
    const title = ada.doc.getText('title');
    title.insert(title.length, 'Plan');
    await ada.flush();
    expect(ada.closed, 'the edit is taken').toBeNull();
    await ada.drop();
    const [auto, ...rest] = await listed();
    expect(rest).toEqual([]);
    expect(auto).toMatchObject({ kind: 'auto', authorIds: ['ada'] });
    const [row] = woken.backing.query<{ comments: string | null }>('SELECT comments FROM versions WHERE id = ?', auto!.id);
    const stored = JSON.parse(row?.comments ?? '{}') as Record<string, Rec>;
    expect(stored['c:a']?.thread, 'the version keeps the thread id').toBe(thread);
  });

  it('the stamp leaves the search-fed meta as it was', async () => {
    const opened = await note();
    await root(opened, 'a', 'quick brown');
    strip(opened);
    setMeta(opened, 'search-fed', '2');
    const woken = await start(wake(opened));
    expect(isThreadId(threadOf(woken, 'a')), 'stamped').toBe(true);
    expect(metaOf(woken, 'search-fed'), 'not marked edited').toBe('2');
  });
});
