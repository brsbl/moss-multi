import { describe, expect, it } from 'vitest';
import { memoryLocks, sealerFor, type Device, type Locks } from '../collab/unsent/device.ts';
import { MemoryEditStore } from '../collab/unsent/store.ts';
import { KEPT_MAX_AGE_MS, KeptDrafts, MemoryDraftStore, type KeptTarget } from './kept.ts';

/** One device: its store and locks shared by every tab made on it; tab(i).gone() lets that tab's lock go. */
async function deviceWith() {
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const base = memoryLocks();
  const releases = new Map<string, () => void>();
  const locks: Locks = {
    ...base,
    async hold(name) {
      const release = await base.hold(name);
      releases.set(name, release);
      return release;
    },
  };
  const device: Device = { account: 'acct-1', store: new MemoryEditStore(), locks, framed: false, ...sealerFor(key) };
  const store = new MemoryDraftStore();
  const tab = () => {
    const drafts = new KeptDrafts(async () => ({ device, store }));
    return Object.assign(drafts, { gone: () => releases.get('moss-multi:comment-drafts:owner:' + drafts.tab)?.() });
  };
  return { device, store, tab };
}

const reply: KeptTarget = { kind: 'reply', rootId: 'root-1' };
const onWords: KeptTarget = { kind: 'comment', anchor: { kind: 'text', start: 's', end: 'e' } as never };

describe('kept comment drafts', () => {
  it('keeps the words sealed as they are typed, the newest text of a box last', async () => {
    const { store, tab } = await deviceWith();
    const one = tab();
    one.keep('doc-1', reply, 'Th');
    one.keep('doc-1', reply, 'The light');
    await one.flushed();
    const rows = [...store.rows.values()];
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toContain('light');
    one.gone();
    const two = tab();
    const taken = await two.take('doc-1');
    expect(taken.map((draft) => [draft.key, draft.text])).toEqual([['reply:root-1', 'The light']]);
  });

  it('leaves the rows of a tab still open, and takes them once it has gone', async () => {
    const { tab } = await deviceWith();
    const one = tab();
    one.keep('doc-1', onWords, 'Half a wor');
    await one.flushed();
    const two = tab();
    expect(await two.take('doc-1')).toEqual([]);
    one.gone();
    const taken = await two.take('doc-1');
    expect(taken).toHaveLength(1);
    expect(taken[0]!.target).toEqual(onWords);
    expect(two.shown('doc-1', taken[0]!.key)?.text).toBe('Half a wor');
  });

  it('brings two tabs’ words for one box back together, the newer first', async () => {
    const { store, tab } = await deviceWith();
    const one = tab();
    const two = tab();
    one.keep('doc-1', reply, 'From the first tab');
    await one.flushed();
    await new Promise((resolve) => setTimeout(resolve, 5));
    two.keep('doc-1', reply, 'From the second tab');
    await two.flushed();
    expect(store.rows.size).toBe(2);
    one.gone();
    two.gone();
    const three = tab();
    const [draft] = await three.take('doc-1');
    expect(draft!.text).toBe('From the second tab\n\nFrom the first tab');
    expect(store.rows.size).toBe(1);
  });

  it('lets a box go when it is emptied, or sent with nothing typed since', async () => {
    const { store, tab } = await deviceWith();
    const one = tab();
    one.keep('doc-1', reply, 'Sent words');
    one.keep('doc-1', { kind: 'edit', commentId: 'c-1' }, 'An edit');
    await one.flushed();
    one.forgetIf('doc-1', 'reply:root-1', 'Other words');
    await one.flushed();
    expect(store.rows.size).toBe(2);
    one.forgetIf('doc-1', 'reply:root-1', 'Sent words');
    one.keep('doc-1', { kind: 'edit', commentId: 'c-1' }, '   ');
    await one.flushed();
    expect(store.rows.size).toBe(0);
    expect(one.shownIn('doc-1')).toEqual([]);
  });

  it('drops words untouched for 30 days and rows it cannot read', async () => {
    const { store, tab } = await deviceWith();
    const one = tab();
    one.keep('doc-1', reply, 'Old words');
    await one.flushed();
    const [row] = [...store.rows.values()];
    store.rows.set(row!.id, { ...row!, at: Date.now() - KEPT_MAX_AGE_MS - 1 });
    store.rows.set('broken', { ...row!, id: 'broken', owner: 'gone-tab', sealed: { ...row!.sealed, data: new Uint8Array(4) } as never });
    one.gone();
    expect(await tab().take('doc-1')).toEqual([]);
    expect(store.rows.size).toBe(0);
  });

  it('keeps a sent comment, apart from its box, until it is let go; a tab that took it holds it alone', async () => {
    const { store, tab } = await deviceWith();
    const one = tab();
    const body = { text: 'Sent offline', parentId: 'root-1' };
    one.keep('doc-1', reply, 'Sent offline');
    one.keep('doc-1', { kind: 'sent', id: 'c-9', body }, 'Sent offline');
    one.forgetIf('doc-1', 'reply:root-1', 'Sent offline');
    await one.flushed();
    expect(store.rows.size, 'the box let its words go to the sent row').toBe(1);
    one.gone();
    const two = tab();
    const [sent] = await two.take('doc-1');
    expect(sent!.target).toEqual({ kind: 'sent', id: 'c-9', body });
    expect(await tab().take('doc-1'), 'another tab does not take it while this one is open').toEqual([]);
    two.forget('doc-1', 'sent:c-9');
    await two.flushed();
    expect(store.rows.size, 'confirmed, it goes').toBe(0);
  });

  it('never takes its own boxes again: a note bound again in the same tab offers nothing twice', async () => {
    const { tab } = await deviceWith();
    const one = tab();
    one.keep('doc-1', reply, 'Still in its box');
    await one.flushed();
    expect(await one.take('doc-1')).toEqual([]);
    expect(one.shown('doc-1', 'reply:root-1')?.text).toBe('Still in its box');
  });

  it('a discard lets every box go and keeps nothing after', async () => {
    const { store, tab } = await deviceWith();
    const one = tab();
    one.keep('doc-1', reply, 'Gone at sign-out');
    await one.flushed();
    const two = tab();
    await two.discard();
    expect(store.rows.size).toBe(0);
    two.keep('doc-1', reply, 'Typed after');
    await two.flushed();
    expect(store.rows.size, 'nothing is kept after it').toBe(0);
  });

  it('a discard before the device is known does not wait for it: the tab has kept nothing', async () => {
    const drafts = new KeptDrafts(() => new Promise(() => undefined), () => false);
    await expect(drafts.discard()).resolves.toBeUndefined();
  });

  it('keeps each note’s boxes apart', async () => {
    const { tab } = await deviceWith();
    const one = tab();
    one.keep('doc-1', reply, 'On the first note');
    one.keep('doc-2', reply, 'On the second note');
    await one.flushed();
    one.gone();
    const two = tab();
    expect((await two.take('doc-2')).map((draft) => draft.text)).toEqual(['On the second note']);
  });
});
