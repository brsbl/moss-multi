// The formula index follows other notes' changes (T9.92): after a workspace event's metadata call, the bridge names the
// listed notes whose content changed, so moss's MathCalculationPlugin reads them again. It never names a new, trashed
// or removed note, and the boot read and a vault switch name nothing. A note named while its read is on the wire is
// named again once that read settles; one whose read failed is named at the next listing that lists it.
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

/** A bridge whose content reads the test answers one by one, over a listing it edits; the workspace push in hand. */
async function reading(home: Row[], leaving?: Parameters<typeof createBridge>[0]['leaving']) {
  let receive!: Receive;
  const answers: { id: string; answer: (response: Response | Error) => void }[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const content = /^\/api\/docs\/([^/]+)\/content$/.exec(url.pathname);
    if (content) {
      return new Promise<Response>((resolve, reject) => {
        const entry = { id: content[1], answer: (response: Response | Error) => (response instanceof Error ? reject(response) : resolve(response)) };
        answers.push(entry);
        init.signal?.addEventListener('abort', () => {
          answers.splice(answers.indexOf(entry), 1);
          reject(new DOMException('The request was aborted.', 'AbortError'));
        });
      });
    }
    const ids = url.searchParams.getAll('ids');
    const docs = home.map((doc) => row(doc.id, doc.updatedAt, doc.trashedAt ?? null));
    return Response.json({ vault: { id: 'home', name: 'home' }, docs: ids.length ? docs.filter((doc) => ids.includes(doc.id)) : docs });
  });
  const bridge = createBridge({ pathname: () => '/', fetch, leaving, subscribeWorkspace: (cb) => { receive = cb; return () => undefined; } });
  const calls: [string[], string[]][] = [];
  onTestFinished(bridge.notes.onDiskChange((ids, content) => calls.push([ids, content])));
  await bridge.notes.getAll();
  const listings = () => fetch.mock.calls.filter(([input]) => String(input).startsWith('/api/workspace')).length;
  const push = async (event: Parameters<Receive>[0]) => {
    const before = listings();
    receive(event);
    await vi.waitFor(() => expect(listings()).toBeGreaterThan(before));
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  /** Answers the oldest unanswered read of `id`. */
  const answer = async (id: string, response: Response | Error) => {
    await vi.waitFor(() => expect(answers.some((entry) => entry.id === id)).toBe(true));
    const at = answers.findIndex((entry) => entry.id === id);
    answers.splice(at, 1)[0].answer(response);
  };
  const sent = (id: string) => fetch.mock.calls.filter(([input]) => String(input) === `/api/docs/${id}/content`).length;
  return { bridge, calls, answer, sent, meta: (...docIds: string[]) => push({ type: 'meta', docIds, folderIds: [] }), full: () => push({ type: 'vaults' }) };
}

describe('a read on the wire, or a failed read, is named again', () => {
  it('names a note named while its read is on the wire once more, after that read settles and its continuations ran', async () => {
    const { bridge, calls, answer, meta } = await reading([{ id: 'a', updatedAt: 1000 }]);
    const order: string[] = [];
    const read = bridge.notes.getContent('a');
    // moss's own continuations of the read (MathCalculationPlugin's then, catch, then, finally).
    void read.then(() => order.push('then 1')).then(() => order.push('then 2')).then(() => order.push('then 3'));
    onTestFinished(bridge.notes.onDiskChange((_ids, content) => { if (content.length) order.push(`named ${content.join()}`); }));
    await meta('a');
    expect(named(calls)).toEqual([[['a'], ['a']]]);
    await answer('a', new Response('Price {{7|7}}.'));
    await vi.waitFor(() => expect(named(calls)).toHaveLength(2));
    expect(order).toEqual(['named a', 'then 1', 'then 2', 'then 3', 'named a']);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(named(calls), 'exactly once more').toHaveLength(2);
  });

  it('does not name again a note whose read was still queued in the limiter when it was named', async () => {
    const { bridge, calls, answer, sent, meta } = await reading(['a', 'b', 'c', 'd'].map((id) => ({ id, updatedAt: 1000 })));
    const reads = ['b', 'c', 'd', 'a'].map((id) => bridge.notes.getContent(id));
    await vi.waitFor(() => expect(sent('d')).toBe(1));
    expect(sent('a'), 'queued behind three reads').toBe(0);
    await meta('a');
    for (const id of ['b', 'c', 'd']) await answer(id, new Response(''));
    await answer('a', new Response(''));
    await Promise.all(reads);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(named(calls)).toEqual([[['a'], ['a']]]);
  });

  for (const [what, failure] of [['a 500', () => new Response('', { status: 500 })], ['a network error', () => new TypeError('Failed to fetch')]] as const) {
    it(`names a note whose read failed with ${what} at the next listing that lists it`, async () => {
      const { bridge, calls, answer, full } = await reading([{ id: 'a', updatedAt: 1000 }, { id: 'b', updatedAt: 1000 }]);
      const read = bridge.notes.getContent('a');
      const settled = read.then(() => 'answered', () => 'failed');
      await answer('a', failure());
      expect(await settled).toBe('failed');
      await full();
      expect(named(calls)).toEqual([[['a'], ['a']]]);
      await full();
      expect(named(calls), 'once').toHaveLength(1);
    });
  }

  it('names a note whose read a leave cut off at the next listing that lists it', async () => {
    const controller = new AbortController();
    let stay = () => undefined as void;
    const leave = { signal: controller.signal, stayed: new Promise<void>((resolve) => { stay = resolve; }) };
    const { bridge, calls, answer, sent, full } = await reading([{ id: 'a', updatedAt: 1000 }], () => leave);
    const read = bridge.notes.getContent('a');
    await vi.waitFor(() => expect(sent('a')).toBe(1));
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 0));
    stay();
    // The leave ended: reads after it go out under no leave.
    leave.signal = new AbortController().signal;
    await vi.waitFor(() => expect(sent('a'), 'sent again once the page stayed').toBe(2));
    await answer('a', new Response('Price {{7|7}}.'));
    await read;
    await full();
    expect(named(calls)).toEqual([[['a'], ['a']]]);
  });

  for (const status of [401, 403, 404]) {
    it(`does not name a note whose read was refused with ${status}`, async () => {
      const { bridge, calls, answer, full } = await reading([{ id: 'a', updatedAt: 1000 }]);
      const read = bridge.notes.getContent('a');
      await answer('a', new Response('', { status }));
      expect(await read).toBeUndefined();
      await full();
      expect(named(calls)).toEqual([]);
    });
  }

  it('does not name again a note that left the listing while its read was on the wire', async () => {
    const home: Row[] = [{ id: 'a', updatedAt: 1000 }];
    const { bridge, calls, answer, meta } = await reading(home);
    const read = bridge.notes.getContent('a');
    await meta('a');
    home.splice(0, 1);
    await meta('a');
    await answer('a', new Response(''));
    await read;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(named(calls)).toEqual([[['a'], ['a']]]);
  });
});
