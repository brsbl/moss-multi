// The bridge's trash (T2.3; A§9, A§10.6): a trash first closes the doc to writes and waits for its acks through the
// guard, then DELETEs, retrying a 503 from a DocDO that did not close; a refusal reaches moss as a sentence. The
// owner's trashed notes come from the listing in seconds, read their content on the one trashed-doc read path, and
// restore through REST.
import { formatRelativeTime } from '@moss-desktop/renderer/panels/notesPanelUtils';
import { expect, it, onTestFinished, vi } from 'vitest';
import { clearTerminal, setTerminal } from '../collab/terminal.ts';
import { createBridge, WORKSPACE } from './index.ts';

interface Call { method: string; path: string }
const DAY = 86_400_000;

function fakeServer() {
  const calls: Call[] = [];
  const now = Date.now();
  const state = {
    docs: [
      { id: 'd1', title: 'One', createdAt: now - 3 * DAY, updatedAt: now - 2 * DAY, role: 'owner', folderPath: 'Notes', trashedAt: null as number | null },
      { id: 'd2', title: 'Two', createdAt: now - 3 * DAY, updatedAt: now - 2 * DAY, role: 'owner', folderPath: 'Notes/Plans', trashedAt: null as number | null },
      { id: 'old', title: 'Old plan', createdAt: now - 9 * DAY, updatedAt: now - 3 * DAY, role: 'owner', folderPath: 'Notes', trashedAt: now - 2 * DAY },
    ],
    folders: [{ id: 'f-plans', name: 'Plans', path: 'Notes/Plans', surfaced: false, createdAt: now, noteCount: 1, role: 'owner' }],
    answers: new Map<string, (() => Response | Promise<Response>)[]>(),
  };
  const fetch = vi.fn<typeof globalThis.fetch>(async (input, init = {}) => {
    const url = new URL(String(input), 'http://localhost');
    const method = init.method ?? 'GET';
    calls.push({ method, path: url.pathname });
    const queued = state.answers.get(`${method} ${url.pathname}`);
    if (queued?.length) return queued.shift()!();
    if (url.pathname === '/api/workspace') {
      return Response.json({ vault: { id: 'home', name: 'Home', role: 'owner', owned: true }, docs: state.docs, folders: state.folders });
    }
    if (method === 'DELETE' && url.pathname.startsWith('/api/docs/')) {
      const id = url.pathname.split('/').pop();
      state.docs = state.docs.map((doc) => doc.id === id ? { ...doc, trashedAt: Date.now() } : doc);
      return Response.json({ doc: { id }, action: 'trashed', restorable: true, retentionDays: 30 });
    }
    if (method === 'DELETE' && url.pathname.startsWith('/api/folders/')) {
      state.folders = [];
      state.docs = state.docs.map((doc) => doc.folderPath.startsWith('Notes/Plans') ? { ...doc, trashedAt: Date.now() } : doc);
      return Response.json({ trashBatchId: 'b', docIds: ['d2'], folderIds: ['f-plans'], action: 'trashed', restorable: true, retentionDays: 30 });
    }
    if (method === 'POST' && url.pathname.endsWith('/restore')) {
      const id = url.pathname.split('/')[3];
      state.docs = state.docs.map((doc) => doc.id === id ? { ...doc, trashedAt: null, folderPath: 'Notes' } : doc);
      return Response.json({ doc: { id, folderId: 'home' } });
    }
    if (method === 'GET' && url.pathname.startsWith('/api/trash/')) {
      const id = url.pathname.split('/').pop();
      const doc = state.docs.find((row) => row.id === id && row.trashedAt !== null);
      return doc ? Response.json({ doc, markdown: `The body of ${doc.title}\n` }) : Response.json({ error: 'not-found' }, { status: 404 });
    }
    return Response.json({ error: 'not-found' }, { status: 404 });
  });
  return { calls, state, fetch };
}

function guard(answer = true) {
  const log: string[] = [];
  return {
    log,
    prepare: vi.fn(async (ids: string[]) => {
      log.push(`prepare ${ids.join(',')}`);
      return answer;
    }),
    release: vi.fn((ids: string[]) => { log.push(`release ${ids.join(',')}`); }),
  };
}

it('lists the owner’s trashed notes in seconds: a note trashed two days ago reads "2 days ago", never "Just now"', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  const notes = await bridge.notes.getAll();
  const old = notes.find((note) => note.id === 'old');
  expect(old?.trashedAt).toBe(Math.floor(server.state.docs[2].trashedAt! / 1000));
  expect(formatRelativeTime(old!.trashedAt!)).toBe('2 days ago');
  expect(formatRelativeTime(old!.updatedAt)).toBe('3 days ago');
  expect(notes.find((note) => note.id === 'd1')?.trashedAt).toBeNull();
  expect(formatRelativeTime(notes.find((note) => note.id === 'd1')!.updatedAt)).not.toBe('Just now');
});

it('closes the note to writes and waits through the guard before the DELETE, then lists it as trashed', async () => {
  const server = fakeServer();
  const trash = guard();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch, trashGuard: trash });
  await bridge.notes.getAll();
  server.fetch.mockClear();
  server.calls.length = 0;
  trash.prepare.mockImplementation(async (ids: string[]) => {
    trash.log.push(`prepare ${ids.join(',')}`);
    expect(server.calls.filter((call) => call.method === 'DELETE'), 'nothing is sent while edits may be unacked').toEqual([]);
    return true;
  });
  expect(await bridge.notes.delete('d1')).toBe(true);
  expect(trash.log).toEqual(['prepare d1', 'release d1']);
  expect(server.calls).toContainEqual({ method: 'DELETE', path: '/api/docs/d1' });
  expect((await bridge.notes.getAll()).find((note) => note.id === 'd1')?.trashedAt).toEqual(expect.any(Number));
});

it('sends nothing when the guard is cancelled, and moss keeps the note', async () => {
  const server = fakeServer();
  const trash = guard(false);
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch, trashGuard: trash });
  await bridge.notes.getAll();
  expect(await bridge.notes.delete('d1')).toBe(false);
  expect(server.calls.filter((call) => call.method === 'DELETE')).toEqual([]);
  expect(trash.log).toEqual(['prepare d1', 'release d1']);
});

it('retries a 503 from a DocDO that did not close, and passes a refusal’s sentence through', async () => {
  const server = fakeServer();
  const trash = guard();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch, trashGuard: trash });
  await bridge.notes.getAll();
  const unavailable = () => Response.json({ error: 'unavailable', message: 'The note is in Trash, but it hasn’t closed for everyone yet. Try again.' }, { status: 503 });
  server.state.answers.set('DELETE /api/docs/d1', [unavailable]);
  expect(await bridge.notes.delete('d1')).toBe(true);
  expect(server.calls.filter((call) => call.method === 'DELETE' && call.path === '/api/docs/d1')).toHaveLength(2);

  server.state.answers.set('DELETE /api/docs/d2', [() => Response.json({ error: 'forbidden', message: 'Only the note’s owner can move it to Trash.' }, { status: 403 })]);
  await expect(bridge.notes.delete('d2')).rejects.toThrow('Only the note’s owner can move it to Trash.');
  expect(trash.log.at(-1)).toBe('release d2');
});

it('reads a trashed note’s content on the one trashed-doc read path, and binds nothing for it', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  const record = await bridge.notes.getById('old');
  expect(record).toMatchObject({ id: 'old', content: 'The body of Old plan\n', trashedAt: expect.any(Number) });
  expect(server.calls).toContainEqual({ method: 'GET', path: '/api/trash/old' });
  expect((await bridge.notes.getById('d1'))?.content, 'a live note’s content comes from its binding').toBe('');
});

it('a Trash read answered 404 for a note this window still counts as trashed gives nothing, as before', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  await bridge.notes.getAll();
  server.state.answers.set('GET /api/trash/old', [() => Response.json({ error: 'not-found' }, { status: 404 })]);
  expect(await bridge.notes.getById('old')).toBeUndefined();
});

/** An answer the test gives later. */
function later() {
  let give!: (response: Response) => void;
  let fail!: (error: unknown) => void;
  const answer = new Promise<Response>((resolve, reject) => { give = resolve; fail = reject; });
  return { answer: () => answer, give, fail };
}

const sent = (server: ReturnType<typeof fakeServer>, method: string, path: string) =>
  vi.waitFor(() => expect(server.calls).toContainEqual({ method, path }));

// T9.91: what a Trash read answers counts only while the window still counts the note as trashed.
it('a Trash read answered 404 after this window restored the note gives the live note, never nothing', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  await bridge.notes.getAll();
  const read = later();
  server.state.answers.set('GET /api/trash/old', [read.answer]);
  const reading = bridge.notes.getById('old');
  await sent(server, 'GET', '/api/trash/old');
  await bridge.notes.restore('old');
  read.give(Response.json({ error: 'not-found' }, { status: 404 }));
  expect(await reading, 'the live note, which binds').toMatchObject({ id: 'old', content: '', trashedAt: null });
});

it('a Trash read answered while this window’s restore of the note is on its way waits for it: the live note, or its own answer when the restore is refused', async () => {
  for (const refused of [false, true]) {
    const server = fakeServer();
    const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
    await bridge.notes.getAll();
    const restoreAnswer = later();
    server.state.answers.set('POST /api/docs/old/restore', [async () => {
      const response = await restoreAnswer.answer();
      if (response.ok) server.state.docs = server.state.docs.map((doc) => doc.id === 'old' ? { ...doc, trashedAt: null } : doc);
      return response;
    }]);
    // The read answers the note's content, as the server gave it before the restore was committed.
    const readAnswer = later();
    server.state.answers.set('GET /api/trash/old', [readAnswer.answer]);
    const order: string[] = [];
    const restoring = bridge.notes.restore('old').then(() => 'restored', () => 'refused');
    await sent(server, 'POST', '/api/docs/old/restore');
    const reading = bridge.notes.getById('old').finally(() => { order.push('read answered'); });
    await sent(server, 'GET', '/api/trash/old');
    let consumed = false;
    const answer = Response.json({ doc: { id: 'old' }, markdown: 'The body of Old plan\n' });
    const json = answer.json.bind(answer);
    answer.json = async () => { const body: unknown = await json(); consumed = true; return body; };
    readAnswer.give(answer);
    // The first check runs at once and fails; the next runs on a timer, after every continuation of the read's
    // answer has run: by then the read has either answered or is waiting.
    await vi.waitFor(() => expect(consumed).toBe(true));
    expect(order, 'the read waits for the restore’s answer').toEqual([]);
    order.push('restore answered');
    restoreAnswer.give(refused
      ? Response.json({ error: 'note-cap', message: 'You have 10,000 notes, the limit. Move some to Trash to restore this one.' }, { status: 409 })
      : Response.json({ doc: { id: 'old', folderId: 'home' } }));
    expect(await restoring).toBe(refused ? 'refused' : 'restored');
    expect(await reading).toMatchObject(refused
      ? { id: 'old', content: 'The body of Old plan\n', trashedAt: expect.any(Number) }
      : { id: 'old', content: '', trashedAt: null });
    expect(order).toEqual(['restore answered', 'read answered']);
  }
});

it('a Trash read that fails for a note this window restored meanwhile gives the live note', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  await bridge.notes.getAll();
  const read = later();
  server.state.answers.set('GET /api/trash/old', [read.answer]);
  const reading = bridge.notes.getById('old');
  await sent(server, 'GET', '/api/trash/old');
  await bridge.notes.restore('old');
  read.fail(new TypeError('Failed to fetch'));
  expect(await reading).toMatchObject({ id: 'old', content: '', trashedAt: null });
});

/** The bridge with a `liveAgain` spy that logs beside moss's disk listener. */
function liveAgainBridge(server: ReturnType<typeof fakeServer>) {
  const log: string[] = [];
  let receive!: Parameters<NonNullable<Parameters<typeof createBridge>[0]['subscribeWorkspace']>>[0];
  const liveAgain = vi.fn((ids: string[]) => { log.push(`liveAgain ${ids.join(',')}`); });
  // Passed through a cast while the option is new.
  const bridge = createBridge({
    pathname: () => '/', fetch: server.fetch, subscribeWorkspace: (cb) => { receive = cb; return () => undefined; }, liveAgain,
  } as Parameters<typeof createBridge>[0]);
  const stop = bridge.notes.onDiskChange(() => { log.push('disk'); });
  onTestFinished(stop);
  const event = async (docIds: string[]) => {
    const before = log.filter((entry) => entry === 'disk').length;
    receive({ type: 'meta', docIds, folderIds: [] });
    await vi.waitFor(() => expect(log.filter((entry) => entry === 'disk').length).toBe(before + 1));
  };
  return { bridge, log, liveAgain, event };
}

it('tells the doc sessions a note is live again once this window’s restore is answered', async () => {
  const server = fakeServer();
  const { bridge, liveAgain } = liveAgainBridge(server);
  await bridge.notes.getAll();
  await bridge.notes.getById('d1');
  expect(liveAgain, 'never for a note that was live').not.toHaveBeenCalled();
  await bridge.notes.restore('old');
  expect(liveAgain.mock.calls).toEqual([[['old']]]);
});

it('tells the doc sessions a note is live again when a listing shows it live, before moss hears of it', async () => {
  const server = fakeServer();
  const { bridge, log, liveAgain, event } = liveAgainBridge(server);
  await bridge.notes.getAll();
  await event(['old', 'd1']);
  expect(liveAgain, 'never for a note that stays trashed or was live').not.toHaveBeenCalled();
  // Another window restores it.
  server.state.docs = server.state.docs.map((doc) => doc.id === 'old' ? { ...doc, trashedAt: null } : doc);
  log.length = 0;
  await event(['old', 'd1']);
  expect(log).toEqual(['liveAgain old', 'disk']);
});

it('tells the doc sessions a note is live again when a whole listing read shows it live, before moss hears of it', async () => {
  const server = fakeServer();
  const { bridge, log, liveAgain } = liveAgainBridge(server);
  await bridge.notes.getAll();
  await bridge[WORKSPACE].switchVault('home');
  expect(liveAgain).not.toHaveBeenCalled();
  server.state.docs = server.state.docs.map((doc) => doc.id === 'old' ? { ...doc, trashedAt: null } : doc);
  log.length = 0;
  await bridge[WORKSPACE].switchVault('home');
  expect(log).toEqual(['liveAgain old', 'disk']);
});

it('restores through REST and gives moss the record back where it now lives', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  await bridge.notes.getAll();
  const record = await bridge.notes.restore('old');
  expect(server.calls).toContainEqual({ method: 'POST', path: '/api/docs/old/restore' });
  expect(record).toMatchObject({ id: 'old', trashedAt: null, folderPath: 'Notes' });
});

it('a restore that brought the note’s vault back switches the window to that vault', async () => {
  const server = fakeServer();
  const listed: string[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input), 'http://localhost');
    if (url.pathname === '/api/workspace') {
      listed.push(url.searchParams.get('vault') ?? '');
      if (url.searchParams.get('vault') === 'trip') {
        return Response.json({ vault: { id: 'trip', name: 'Trip', role: 'owner', owned: true },
          vaults: [{ id: 'home', name: 'Home', role: 'owner', owned: true }, { id: 'trip', name: 'Trip', role: 'owner', owned: true }],
          docs: [{ ...server.state.docs[2], trashedAt: null, folderPath: 'Notes' }], folders: [] });
      }
    }
    if ((init?.method ?? 'GET') === 'POST' && url.pathname === '/api/docs/old/restore') {
      return Response.json({ doc: { id: 'old', folderId: 'trip' }, vaultId: 'trip', vaultRestored: true, role: 'owner' });
    }
    return server.fetch(input, init);
  };
  const bridge = createBridge({ pathname: () => '/', fetch });
  await bridge.notes.getAll();
  const disk = vi.fn();
  onTestFinished(bridge.notes.onDiskChange(disk));
  const record = await bridge.notes.restore('old');
  expect(listed.at(-1), 'the listing read after the restore is the returned vault’s').toBe('trip');
  expect(bridge[WORKSPACE].getSnapshot()?.vault.id).toBe('trip');
  expect(disk, 'moss re-reads its notes, as on a vault switch').toHaveBeenCalled();
  expect(record).toMatchObject({ id: 'old', trashedAt: null, folderPath: 'Notes' });
});

it('a restored note opens live at once, even when the listing after the restore has not landed', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  await bridge.notes.getAll();
  server.state.answers.set('GET /api/workspace', [() => Response.json({ error: 'unavailable' }, { status: 503 })]);
  await bridge.notes.restore('old');
  const record = await bridge.notes.getById('old');
  expect(record, 'the restored note binds').toMatchObject({ id: 'old', content: '', trashedAt: null });
  expect(server.calls, 'never the Trash view’s read path').not.toContainEqual({ method: 'GET', path: '/api/trash/old' });
});

it('reads backlinks for a live note, never for a trashed one the Trash view opens (T3.4 with T2.3)', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  await bridge.notes.getAll();
  await bridge.notes.getById('old');
  await bridge.system.setFocusedNoteId('old');
  await bridge.notes.getById('d1');
  await vi.waitFor(() => expect(server.calls).toContainEqual({ method: 'GET', path: '/api/docs/d1/backlinks' }));
  expect(server.calls, 'a trashed note has no backlinks route').not.toContainEqual({ method: 'GET', path: '/api/docs/old/backlinks' });
});

// On staging a trash closes the doc before D1 records it, so a listing read in between still has the note live; the
// session's terminal reason already says it is gone, and its backlinks would 404 into the console (j05; T3.B27).
it('reads no backlinks for a note its session closed as deleted or revoked, though the listing still has it', async () => {
  const server = fakeServer();
  // Live notes have backlinks, so a refresh would read them again.
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await server.fetch(input, init);
    return new URL(String(input), 'http://localhost').pathname.endsWith('/backlinks') ? Response.json({ backlinks: [] }) : response;
  };
  let receive!: Parameters<NonNullable<Parameters<typeof createBridge>[0]['subscribeWorkspace']>>[0];
  const bridge = createBridge({ pathname: () => '/', fetch, subscribeWorkspace: (cb) => { receive = cb; return () => undefined; } });
  const stop = bridge.notes.onDiskChange(vi.fn());
  onTestFinished(stop);
  const reads = (id: string) => server.calls.filter((call) => call.path === `/api/docs/${id}/backlinks`).length;
  const listings = () => server.calls.filter((call) => call.path === '/api/workspace').length;
  await bridge.notes.getAll();
  await bridge.notes.getById('d1');
  await bridge.notes.getById('d2');
  await vi.waitFor(() => expect(reads('d1') + reads('d2')).toBe(2));
  setTerminal('d1', 'deleted');
  setTerminal('d2', 'revoked');
  try {
    const before = listings();
    receive({ type: 'meta', docIds: ['d1', 'd2'], folderIds: [] });
    await vi.waitFor(() => expect(listings()).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    await bridge.notes.getById('d1');
    await bridge.system.setFocusedNoteId('d2');
    expect([reads('d1'), reads('d2')], 'no read of a closed note, from a refresh, an open or a focus').toEqual([1, 1]);
  } finally {
    clearTerminal('d1');
    clearTerminal('d2');
  }
  await bridge.notes.getById('d1');
  await vi.waitFor(() => expect(reads('d1'), 'live again: read again').toBe(2));
});

// A note's own edits change no note's links to it, yet each edit's updated_at touch re-read its backlinks, from the
// refresh and from moss re-opening the record: a read in flight as a peer trashed it 404ed (j05, WebKit; T3.B27).
it("re-reads a watched note's backlinks when another note changes or it is renamed, not on its own edits", async () => {
  const server = fakeServer();
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const response = await server.fetch(input, init);
    return new URL(String(input), 'http://localhost').pathname.endsWith('/backlinks') ? Response.json({ backlinks: [] }) : response;
  };
  let receive!: Parameters<NonNullable<Parameters<typeof createBridge>[0]['subscribeWorkspace']>>[0];
  const bridge = createBridge({ pathname: () => '/', fetch, subscribeWorkspace: (cb) => { receive = cb; return () => undefined; } });
  const stop = bridge.notes.onDiskChange(vi.fn());
  onTestFinished(stop);
  const reads = () => server.calls.filter((call) => call.path === '/api/docs/d1/backlinks').length;
  const listings = () => server.calls.filter((call) => call.path === '/api/workspace').length;
  const event = async (docIds: string[]) => {
    const before = listings();
    receive({ type: 'meta', docIds, folderIds: [] });
    await vi.waitFor(() => expect(listings()).toBe(before + 1));
    await new Promise((resolve) => setTimeout(resolve, 20));
  };
  await bridge.notes.getAll();
  await bridge.notes.getById('d1');
  await vi.waitFor(() => expect(reads()).toBe(1));

  server.state.docs = server.state.docs.map((doc) => doc.id === 'd1' ? { ...doc, updatedAt: Date.now() } : doc);
  await event(['d1']);
  await bridge.notes.getById('d1');
  await bridge.system.setFocusedNoteId('d1');
  expect(reads(), 'its own edit: no read, from the refresh, a re-open or a focus').toBe(1);

  server.state.docs = server.state.docs.map((doc) => doc.id === 'd1' ? { ...doc, title: 'One, renamed' } : doc);
  await event(['d1']);
  await vi.waitFor(() => expect(reads(), 'a rename changes which links name it').toBe(2));
  await event(['d2']);
  await vi.waitFor(() => expect(reads(), "another note's links may now name it").toBe(3));
});

it('searches trashed notes only in the trash view', async () => {
  const server = fakeServer();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch });
  // The index holds live docs only (T3.4); the live search's title matches skip the trashed note.
  server.state.answers.set('GET /api/search', [() => Response.json({ results: [] })]);
  expect((await bridge.notes.search({ query: 'plan' })).map((hit) => hit.id)).toEqual([]);
  expect((await bridge.notes.search({ query: 'plan', searchTrashed: true })).map((hit) => hit.id)).toEqual(['old']);
});

it('closes a folder’s open notes to writes before its trash, and retries a 503', async () => {
  const server = fakeServer();
  const trash = guard();
  const bridge = createBridge({ pathname: () => '/', fetch: server.fetch, trashGuard: trash });
  await bridge.notes.getAll();
  server.state.answers.set('DELETE /api/folders/f-plans', [() => Response.json({ error: 'unavailable', message: 'Try again.' }, { status: 503 })]);
  expect(await bridge.folders.delete({ path: 'Notes/Plans', moveNotesTo: 'trash' })).toBe(true);
  expect(trash.log).toEqual(['prepare d2', 'release d2']);
  expect(server.calls.filter((call) => call.method === 'DELETE' && call.path === '/api/folders/f-plans')).toHaveLength(2);
});

