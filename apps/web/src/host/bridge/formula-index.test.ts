// The formula index follows other notes' changes (T9.92): after a workspace event's metadata call, the bridge names the
// listed notes whose content changed, so moss's MathCalculationPlugin reads them again. It never names a new, trashed
// or removed note, and the boot read and a vault switch name nothing.
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { changedContent, createBridge, WORKSPACE, type ApiDoc } from './index.ts';

type Receive = Parameters<NonNullable<Parameters<typeof createBridge>[0]['subscribeWorkspace']>>[0];
type Row = Pick<ApiDoc, 'id' | 'updatedAt' | 'trashedAt'>;

const row = (id: string, updatedAt: number, trashedAt: number | null = null): ApiDoc =>
  ({ id, title: id, createdAt: 1, updatedAt, folderPath: 'Notes', role: 'owner', trashedAt });

/** A bridge over listings the test edits by vault, with the workspace push in hand. */
async function open(vaults: Record<string, Row[]>) {
  let receive!: Receive;
  const listings: string[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname !== '/api/workspace') return new Response(null, { status: 404 });
    listings.push(url.search);
    const vault = url.searchParams.get('vault') ?? 'home';
    const ids = url.searchParams.getAll('ids');
    const docs = (vaults[vault] ?? []).map((doc) => row(doc.id, doc.updatedAt, doc.trashedAt ?? null));
    return Response.json({ vault: { id: vault, name: vault }, docs: ids.length ? docs.filter((doc) => ids.includes(doc.id)) : docs });
  });
  const bridge = createBridge({ pathname: () => '/', fetch, subscribeWorkspace: (cb) => { receive = cb; return () => undefined; } });
  const calls: [string[], string[]][] = [];
  onTestFinished(bridge.notes.onDiskChange((ids, content) => calls.push([ids, content])));
  await bridge.notes.getAll();
  const settle = async (before: number) => {
    await vi.waitFor(() => expect(listings.length).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  const meta = async (...docIds: string[]) => {
    const before = listings.length;
    receive({ type: 'meta', docIds, folderIds: [] });
    await settle(before);
  };
  const vaultsEvent = async () => {
    const before = listings.length;
    receive({ type: 'vaults' });
    await settle(before);
  };
  return { bridge, calls, meta, vaultsEvent };
}

/** The calls that named content. */
const named = (calls: [string[], string[]][]) => calls.filter(([, content]) => content.length > 0);

describe('the bridge names changed content to moss', () => {
  it('names a listed note an event named, after the metadata call and in a call of its own', async () => {
    const home = [{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 1000 }];
    const { calls, meta } = await open({ home });
    expect(calls, 'the boot read names nothing').toEqual([]);
    home[0].updatedAt = 2000;
    await meta('a');
    expect(calls).toEqual([[['a'], []], [['a'], ['a']]]);
  });

  it('names a note an event named even when its updatedAt did not move', async () => {
    const { calls, meta } = await open({ home: [{ id: 'a', updatedAt: 1000 }] });
    await meta('a');
    expect(calls).toEqual([[['a'], []], [['a'], ['a']]]);
  });

  it('never names a newly listed note, a note in Trash, a note no longer listed, or a restored one', async () => {
    const home: Row[] = [{ id: 'a', updatedAt: 1000 }, { id: 'gone', updatedAt: 1000 }, { id: 'trash', updatedAt: 1000 }];
    const { calls, meta } = await open({ home });
    home.push({ id: 'new', updatedAt: 3000 });
    await meta('new');
    home.splice(home.findIndex((doc) => doc.id === 'gone'), 1);
    await meta('gone');
    home.find((doc) => doc.id === 'trash')!.trashedAt = 4000;
    home.find((doc) => doc.id === 'trash')!.updatedAt = 4000;
    await meta('trash');
    home.find((doc) => doc.id === 'trash')!.trashedAt = null;
    home.find((doc) => doc.id === 'trash')!.updatedAt = 5000;
    await meta('trash');
    expect(named(calls)).toEqual([]);
    expect(calls.map(([ids]) => ids)).toEqual([['new'], ['gone'], ['trash'], ['trash']]);
    // Each of them is followed from here on.
    await meta('new', 'trash');
    expect(named(calls)).toEqual([[['trash', 'new'], ['trash', 'new']]]);
  });

  it('a full refresh names exactly the listed notes whose updatedAt moved since they were last named or first listed', async () => {
    const home = [{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 1000 }, { id: 'c', updatedAt: 1000 }];
    const { calls, meta, vaultsEvent } = await open({ home });
    home[0].updatedAt = 2000;
    await meta('a');
    home[1].updatedAt = 2000;
    await vaultsEvent();
    expect(named(calls)).toEqual([[['a'], ['a']], [['b'], ['b']]]);
    expect(calls.at(-2), 'after the metadata call').toEqual([[], []]);
    await vaultsEvent();
    expect(named(calls), 'nothing moved since').toHaveLength(2);
  });

  it('a vault switch names nothing, nor does a switch back', async () => {
    const home = [{ id: 'a', updatedAt: 1000 }];
    const { bridge, calls } = await open({ home, other: [{ id: 'b', updatedAt: 1000 }] });
    await bridge[WORKSPACE].switchVault('other');
    home[0].updatedAt = 2000;
    await bridge[WORKSPACE].switchVault('home');
    expect(named(calls)).toEqual([]);
    expect(calls).toEqual([[[], []], [[], []]]);
  });
});

describe('changedContent', () => {
  it('records a newly listed note without naming it', () => {
    const contentAt = new Map<string, number>();
    expect(changedContent(contentAt, [row('a', 1), row('b', 2)], { whole: true, named: [] })).toEqual([]);
    expect([...contentAt]).toEqual([['a', 1], ['b', 2]]);
  });

  it('names a note whose updatedAt moved, or that was named, and records its updatedAt', () => {
    const contentAt = new Map([['a', 1], ['b', 1], ['c', 1]]);
    expect(changedContent(contentAt, [row('a', 2), row('b', 1), row('c', 1)], { whole: false, named: ['b'] })).toEqual(['a', 'b']);
    expect([...contentAt]).toEqual([['a', 2], ['b', 1], ['c', 1]]);
    expect(changedContent(contentAt, [row('a', 2), row('b', 1), row('c', 1)], { whole: true, named: [] })).toEqual([]);
  });

  it('names a note whose recorded updatedAt is unknown (NaN) at the next listing that lists it', () => {
    const contentAt = new Map([['a', Number.NaN]]);
    expect(changedContent(contentAt, [row('a', 1)], { whole: true, named: [] })).toEqual(['a']);
    expect(contentAt.get('a')).toBe(1);
  });

  it('forgets a note in Trash and one the listing covers but no longer lists, and keeps the rest', () => {
    const contentAt = new Map([['trashed', 1], ['gone', 1], ['kept', 1], ['other', 1]]);
    expect(changedContent(contentAt, [row('trashed', 2, 2), row('kept', 1)], { whole: false, named: ['trashed', 'gone', 'kept'] })).toEqual(['kept']);
    expect([...contentAt.keys()]).toEqual(['kept', 'other']);
    expect(changedContent(contentAt, [row('kept', 1)], { whole: true, named: [] })).toEqual([]);
    expect([...contentAt.keys()]).toEqual(['kept']);
  });

  it('records a restored note as newly listed', () => {
    const contentAt = new Map([['a', 1]]);
    changedContent(contentAt, [row('a', 2, 2)], { whole: true, named: [] });
    expect(changedContent(contentAt, [row('a', 3)], { whole: true, named: [] })).toEqual([]);
    expect(contentAt.get('a')).toBe(3);
  });
});
