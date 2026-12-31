// The suggestion review REST API (BUILDPLAN T5.3; docs/design/suggestions.md §4, §4.7, §8): preview for any reader,
// accept and reject for an editor or above, withdraw for a suggester or above (the DocDO checks authorship), each
// rate-limited per principal and re-authorized by the DocDO, whose verdict passes through; the working export; and
// the bell's row for a new live suggestion, for the people who can review it.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { DOC_LIMIT_NOTICE } from '@moss-multi/protocol/sync';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { BASE, insertAgent, insertDoc, insertFolder, insertGrant, insertLink, SECRET, signedUpUser, type AuthTestEnv, type TestUser } from '../test/principals.ts';
import { handleApi } from './router.ts';
import { notifySuggestion } from './suggestions.ts';

const calls: { op: string; docId: string; input: unknown }[] = [];
let verdict: Record<string, unknown> = { ok: true };
/** Errors the next DocDO calls throw, one per call, as the platform throws them when it resets the object. */
const failures: Error[] = [];
const platformError = (message: string, flags: { retryable?: boolean; overloaded?: boolean }) => Object.assign(new Error(message), flags);

const DocDO = {
  idFromName: (name: string) => ({ name, toString: () => name }),
  get: (id: { name: string }) => {
    const record = (op: string) => async (input: unknown) => {
      calls.push({ op, docId: id.name, input });
      const failure = failures.shift();
      if (failure) throw failure;
      return op === 'preview' && verdict.ok ? { ok: true, hunks: [], hash: 'h', digest: 'd' } : verdict;
    };
    return {
      setName: async () => undefined,
      previewSuggestion: record('preview'),
      acceptSuggestion: record('accept'),
      rejectSuggestion: record('reject'),
      withdrawSuggestion: record('withdraw'),
      pullMarkdown: async () => {
        calls.push({ op: 'export', docId: id.name, input: null });
        return '# clean';
      },
      exportWorking: async () => {
        calls.push({ op: 'working', docId: id.name, input: null });
        return docBound ? '# working' : null;
      },
    };
  },
};

const tokens: string[] = [];
let reviewTokens = Infinity;
let previewBudget = Infinity;
const previewsTaken = new Map<string, number>();
/** Whether the DocDO's per-document bound still admits a computed working export. */
let docBound = true;
const PrincipalDO = {
  idFromName: (name: string) => ({ name, toString: () => name }),
  get: (id: { name: string }) => ({
    setName: async () => undefined,
    takeReviewToken: async () => {
      tokens.push(`review:${id.name}`);
      reviewTokens -= 1;
      return reviewTokens >= 0;
    },
    takePreviewToken: async () => {
      tokens.push(`preview:${id.name}`);
      // One window per name, as each PrincipalDO keeps its own.
      const spent = (previewsTaken.get(id.name) ?? 0) + 1;
      previewsTaken.set(id.name, spent);
      return spent <= previewBudget;
    },
  }),
};

let d1: TestD1;
let env: AuthTestEnv & Parameters<typeof handleApi>[1];
let ada: TestUser;
let ben: TestUser;
let cara: TestUser;
let dan: TestUser;
let eve: TestUser;
let docId: string;

beforeAll(async () => {
  d1 = await migratedD1();
  env = { DB: d1.db, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: BASE, DocDO: DocDO as never, PrincipalDO: PrincipalDO as never };
  ada = await signedUpUser(env, 'suggest-ada', 'Ada');
  ben = await signedUpUser(env, 'suggest-ben', 'Ben');
  cara = await signedUpUser(env, 'suggest-cara', 'Cara');
  dan = await signedUpUser(env, 'suggest-dan', 'Dan');
  eve = await signedUpUser(env, 'suggest-eve', 'Eve');
  docId = await insertDoc(d1.db, ada);
  await insertGrant(d1.db, { docId }, { id: ben.id }, 'suggester');
  await insertGrant(d1.db, { docId }, { id: cara.id }, 'viewer');
  await insertGrant(d1.db, { docId }, { id: eve.id }, 'editor');
}, 60_000);
afterAll(() => d1?.dispose());
beforeEach(() => {
  calls.length = 0;
  tokens.length = 0;
  reviewTokens = Infinity;
  previewBudget = Infinity;
  previewsTaken.clear();
  docBound = true;
  verdict = { ok: true };
  failures.length = 0;
});

const send = (method: string, cookie: string | null, path: string, body?: unknown) =>
  handleApi(
    new Request(`${BASE}${path}`, {
      method,
      headers: { 'content-type': 'application/json', origin: BASE, ...(cookie ? { cookie } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    env,
  );

const path = (action: string, sid = 's1') => `/api/docs/${docId}/suggestions/${sid}/${action}`;

describe('suggestion review routes @p:mean-2 @p:R17', () => {
  it("previews for any reader, accepts and rejects for an editor or owner, withdraws for a suggester, as the caller", async () => {
    const preview = await send('GET', cara.cookie, path('preview'));
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ preview: { hunks: [], hash: 'h', digest: 'd' } });
    expect((await send('POST', ada.cookie, path('accept'), { previewHash: 'h', digest: 'd' })).status).toBe(200);
    expect((await send('POST', eve.cookie, path('reject'))).status).toBe(200);
    expect((await send('POST', ben.cookie, path('withdraw'))).status).toBe(200);
    expect(calls.map(({ op, input }) => [op, (input as { reviewer: unknown }).reviewer])).toEqual([
      ['preview', { id: cara.id, role: 'viewer' }],
      ['accept', { id: ada.id, role: 'owner' }],
      ['reject', { id: eve.id, role: 'editor' }],
      ['withdraw', { id: ben.id, role: 'suggester' }],
    ]);
    expect(calls[1].input).toMatchObject({ id: 's1', previewHash: 'h', digest: 'd', actor: { kind: 'user', principalId: ada.id } });
    expect(tokens).toEqual([`preview:${cara.id}`, `review:${ada.id}`, `review:${eve.id}`, `review:${ben.id}`]);
  });

  it('refuses a suggester or viewer accepting or rejecting 403, a viewer withdrawing 403, a stranger 404 and an anonymous caller 401, before the DocDO', async () => {
    for (const who of [ben, cara]) {
      expect((await send('POST', who.cookie, path('accept'), { previewHash: 'h', digest: 'd' })).status).toBe(403);
      expect((await send('POST', who.cookie, path('reject'))).status).toBe(403);
    }
    expect((await send('POST', cara.cookie, path('withdraw'))).status).toBe(403);
    expect((await send('GET', dan.cookie, path('preview'))).status).toBe(404);
    expect((await send('POST', dan.cookie, path('accept'), { previewHash: 'h', digest: 'd' })).status).toBe(404);
    expect((await send('POST', null, path('accept'), { previewHash: 'h', digest: 'd' })).status).toBe(401);
    expect((await send('POST', ada.cookie, path('accept'), { previewHash: 7 })).status).toBe(400);
    expect((await send('POST', ada.cookie, path('accept', 'bad id!'), { previewHash: 'h', digest: 'd' })).status).toBe(400);
    expect((await send('GET', ada.cookie, path('accept'))).status).toBe(405);
    expect(calls).toEqual([]);
  });

  it('answers 429 past the per-principal review rate', async () => {
    reviewTokens = 0;
    const response = await send('POST', ada.cookie, path('accept'), { previewHash: 'h', digest: 'd' });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBeTruthy();
    expect(calls).toEqual([]);
  });

  it.each([
    [{ ok: false, status: 409, reason: 'outdated' }, 409],
    [{ ok: false, status: 403, reason: 'role' }, 403],
    [{ ok: false, status: 404, reason: 'missing' }, 404],
  ])('passes the DocDO verdict %j through', async (answer, status) => {
    verdict = answer;
    const response = await send('POST', ada.cookie, path('accept'), { previewHash: 'h', digest: 'd' });
    expect(response.status).toBe(status);
    expect(await response.json()).toMatchObject({ error: answer.reason });
  });

  it('an accept refused for a note limit names it and says so (T5.V) @p:tech-3', async () => {
    verdict = { ok: false, status: 409, reason: 'doc-cap', limit: 'structure' };
    const response = await send('POST', ada.cookie, path('accept'), { previewHash: 'h', digest: 'd' });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: 'doc-cap', limit: 'structure', message: DOC_LIMIT_NOTICE.structure });
    verdict = { ok: false, status: 409, reason: 'doc-cap' };
    expect(await (await send('POST', ada.cookie, path('accept'), { previewHash: 'h', digest: 'd' })).json(), 'the bytes cap names none').toEqual({ error: 'doc-cap' });
  });

  it('a review the platform reset mid-call is sent once more, marked retried; a second reset or an overload answers 503, never 500', async () => {
    failures.push(platformError('Durable Object reset because its code was updated.', { retryable: true }));
    const accepted = await send('POST', ada.cookie, path('accept'), { previewHash: 'h', digest: 'd' });
    expect(accepted.status).toBe(200);
    expect(calls.map(({ op, input }) => [op, (input as { retried?: boolean }).retried ?? false])).toEqual([['accept', false], ['accept', true]]);
    calls.length = 0;
    failures.push(platformError('Network connection lost.', { retryable: true }), platformError('Network connection lost.', { retryable: true }));
    const twice = await send('POST', eve.cookie, path('reject'));
    expect(twice.status).toBe(503);
    expect(twice.headers.get('retry-after')).toBeTruthy();
    expect(await twice.json()).toEqual({ error: 'unavailable' });
    expect(calls).toHaveLength(2);
    calls.length = 0;
    failures.push(platformError('Durable Object is overloaded.', { retryable: true, overloaded: true }));
    expect((await send('POST', ben.cookie, path('withdraw'))).status).toBe(503);
    expect(calls, 'an overloaded object is not called again').toHaveLength(1);
  });

  it('GET content?view=working exports the composite; the default export stays the clean body', async () => {
    const working = await send('GET', cara.cookie, `/api/docs/${docId}/content?view=working`);
    expect(working.status).toBe(200);
    expect(working.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(await working.text()).toBe('# working');
    const clean = await send('GET', cara.cookie, `/api/docs/${docId}/content`);
    expect(await clean.text()).toBe('# clean');
    expect(calls.map((call) => call.op)).toEqual(['working', 'export']);
    expect(tokens, 'the clean export is not metered').toEqual([`preview:${cara.id}`]);
  });
});

describe('an anonymous link holder previews, and does nothing else (T5.B1) @p:mean-2 @p:ppl-2', () => {
  const anonymous = (method: string, share: string | null, action: string, body?: unknown) =>
    handleApi(
      new Request(`${BASE}${path(action)}`, {
        method,
        headers: { 'content-type': 'application/json', origin: BASE, ...(share ? { 'x-moss-share': share } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );

  it('previews with a view link; no link is 401, a revoked or another note\'s link 404, and accept, reject and withdraw 401', async () => {
    const link = await insertLink(d1.db, { docId }, 'viewer');
    const revoked = await insertLink(d1.db, { docId }, 'viewer', { revoked: true });
    const elsewhere = await insertLink(d1.db, { docId: await insertDoc(d1.db, ada) }, 'viewer');
    const preview = await anonymous('GET', link, 'preview');
    expect(preview.status).toBe(200);
    expect(await preview.json()).toEqual({ preview: { hunks: [], hash: 'h', digest: 'd' } });
    expect(calls).toEqual([{ op: 'preview', docId, input: expect.objectContaining({
      reviewer: { id: 'anonymous', role: 'viewer' },
      actor: { kind: 'anonymous', principalId: 'anonymous', sessionId: null, shareToken: link },
    }) }]);
    expect((await anonymous('GET', null, 'preview')).status).toBe(401);
    expect((await anonymous('GET', revoked, 'preview')).status).toBe(404);
    expect((await anonymous('GET', elsewhere, 'preview')).status).toBe(404);
    expect((await anonymous('POST', link, 'accept', { previewHash: 'h', digest: 'd' })).status).toBe(401);
    expect((await anonymous('POST', link, 'reject')).status).toBe(401);
    expect((await anonymous('POST', link, 'withdraw')).status).toBe(401);
    expect(calls, 'only the one preview reached the DocDO').toHaveLength(1);
  });

  it("each link has its own preview budget: one link past it refuses no other link's holder, and no shared anonymous bucket is charged", async () => {
    previewBudget = 2;
    const first = await insertLink(d1.db, { docId }, 'viewer');
    const second = await insertLink(d1.db, { docId }, 'viewer');
    const statuses: number[] = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await anonymous('GET', first, 'preview')).status);
    expect(statuses).toEqual([200, 200, 429]);
    expect((await anonymous('GET', second, 'preview')).status).toBe(200);
    expect(tokens.some((token) => token === 'preview:anonymous'), 'never the one anonymous principal').toBe(false);
    expect(new Set(tokens).size).toBe(2);
  });
});

describe('the working export is metered before the DocDO (docs/design/suggestions.md I5) @p:mean-2', () => {
  const content = (who: { cookie: string | null; share?: string; ip?: string; bearer?: string }, view = 'working') =>
    handleApi(
      new Request(`${BASE}/api/docs/${docId}/content${view ? `?view=${view}` : ''}`, {
        headers: {
          origin: BASE,
          ...(who.cookie ? { cookie: who.cookie } : {}),
          ...(who.share ? { 'x-moss-share': who.share } : {}),
          ...(who.ip ? { 'cf-connecting-ip': who.ip } : {}),
          ...(who.bearer ? { authorization: `Bearer ${who.bearer}` } : {}),
        },
      }),
      env,
    );
  const working = () => calls.filter((call) => call.op === 'working').length;

  it('a burst past the budget gets 429 with retry-after before any DocDO call', async () => {
    previewBudget = 3;
    const statuses: number[] = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await content({ cookie: cara.cookie })).status);
    expect(statuses).toEqual([200, 200, 200, 429, 429, 429]);
    expect(working(), 'the refused reads never reached the DocDO').toBe(3);
    const refused = await content({ cookie: cara.cookie });
    expect(refused.headers.get('retry-after')).toBeTruthy();
    expect(working()).toBe(3);
    expect((await content({ cookie: cara.cookie }, '')).status, 'the clean export is unmetered').toBe(200);
  });

  it('signed-in and anonymous buckets are independent: a share-link reader past the budget blocks no account and no other address', async () => {
    previewBudget = 2;
    const link = await insertLink(d1.db, { docId }, 'viewer');
    const anonymous = { cookie: null, share: link, ip: '2001:db8:1:2::7' };
    for (let i = 0; i < 2; i += 1) expect((await content(anonymous)).status).toBe(200);
    expect((await content(anonymous)).status).toBe(429);
    // One /64 is one client, however it rotates its host bits.
    expect((await content({ ...anonymous, ip: '2001:db8:1:2:aaaa:bbbb:cccc:dddd' })).status).toBe(429);
    const before = working();
    // Signed-in readers, the link's own holder among them, each have their own budget.
    expect((await content({ cookie: cara.cookie })).status).toBe(200);
    expect((await content({ cookie: eve.cookie, share: link, ip: '2001:db8:1:2::7' })).status).toBe(200);
    // Another anonymous holder of the same link, at another address.
    expect((await content({ ...anonymous, ip: '2001:db8:1:3::7' })).status).toBe(200);
    expect((await content({ ...anonymous, ip: '198.51.100.20' })).status).toBe(200);
    expect(working()).toBe(before + 4);
    // An account past its budget blocks nobody else.
    for (let i = 0; i < 2; i += 1) await content({ cookie: cara.cookie });
    expect((await content({ cookie: cara.cookie })).status).toBe(429);
    expect((await content({ ...anonymous, ip: '203.0.113.20' })).status).toBe(200);
    expect((await content({ cookie: eve.cookie })).status).toBe(200);
  });

  it('an agent is charged as its owner: past her budget it gets 429 before the DocDO, as does she, and others still read', async () => {
    previewBudget = 2;
    const agent = await insertAgent(d1.db, ada);
    await insertGrant(d1.db, { docId }, { id: agent.id, type: 'agent' }, 'viewer');
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) statuses.push((await content({ cookie: null, bearer: agent.key })).status);
    expect(statuses).toEqual([200, 200, 429, 429]);
    expect(working(), 'the refused reads never reached the DocDO').toBe(2);
    expect(tokens.filter((token) => token === `preview:${ada.id}`)).toHaveLength(4);
    expect((await content({ cookie: ada.cookie })).status, 'its owner shares the one budget').toBe(429);
    expect((await content({ cookie: cara.cookie })).status).toBe(200);
    expect(working()).toBe(3);
  });

  it("past the DocDO's per-document bound the export is 429, not an empty note", async () => {
    docBound = false;
    const response = await content({ cookie: cara.cookie });
    expect(response.status).toBe(429);
    expect(response.headers.get('retry-after')).toBeTruthy();
  });
});

describe('a live suggestion notifies the people who can review it @p:ppl-3 @p:mean-2', () => {
  const rows = async (userId: string) =>
    (await d1.db.prepare("SELECT type, payload_json AS payload FROM notifications WHERE user_id = ? AND type = 'suggestion'").bind(userId).all<{ type: string; payload: string }>()).results;

  it('writes a suggestion row for the owner and each editor, never the author or a viewer, and reaches the bell', async () => {
    await notifySuggestion(env, { docId, author: ben.id, record: 'r1' });
    const payload = JSON.stringify({ targetType: 'doc', targetId: docId, by: ben.id, suggestionId: 'r1' });
    expect(await rows(ada.id)).toEqual([{ type: 'suggestion', payload }]);
    expect(await rows(eve.id)).toEqual([{ type: 'suggestion', payload }]);
    expect(await rows(ben.id)).toEqual([]);
    expect(await rows(cara.id)).toEqual([]);
    const bell = await send('GET', ada.cookie, '/api/notifications');
    const notices = ((await bell.json()) as { notifications: { type: string; by: string; target: { id: string }; suggestionId?: string }[] }).notifications;
    expect(notices.find((n) => n.type === 'suggestion')).toMatchObject({ by: 'Ben', target: { id: docId }, suggestionId: 'r1' });
  });

  it("an agent's suggestion reaches the bell under the agent's name", async () => {
    const owner = await signedUpUser(env, 'agent-notice-owner', 'Nora');
    const doc = await insertDoc(d1.db, owner, {});
    const agent = await insertAgent(d1.db, ben);
    await notifySuggestion(env, { docId: doc, author: agent.id, record: 'a1' });
    const bell = await send('GET', owner.cookie, '/api/notifications');
    const notices = ((await bell.json()) as { notifications: { type: string; by: string; suggestionId?: string }[] }).notifications;
    expect(notices.find((n) => n.suggestionId === 'a1')).toMatchObject({ type: 'suggestion', by: 'Scribe' });
  });

  it('reaches an editor whose access comes from a folder or the vault, and not a folder viewer', async () => {
    const owner = await signedUpUser(env, 'suggest-owner', 'Olga');
    const folderEditor = await signedUpUser(env, 'suggest-folder-ed', 'Fred');
    const vaultEditor = await signedUpUser(env, 'suggest-vault-ed', 'Vera');
    const folderViewer = await signedUpUser(env, 'suggest-folder-viewer', 'Vic');
    const vault = await insertFolder(d1.db, owner, null);
    const folder = await insertFolder(d1.db, owner, vault);
    const doc = await insertDoc(d1.db, owner, { folderId: folder });
    await insertGrant(d1.db, { folderId: folder }, { id: folderEditor.id }, 'editor');
    await insertGrant(d1.db, { folderId: vault }, { id: vaultEditor.id }, 'editor');
    await insertGrant(d1.db, { folderId: folder }, { id: folderViewer.id }, 'viewer');
    await notifySuggestion(env, { docId: doc, author: ben.id, record: 'r2' });
    const payload = JSON.stringify({ targetType: 'doc', targetId: doc, by: ben.id, suggestionId: 'r2' });
    expect(await rows(owner.id)).toEqual([{ type: 'suggestion', payload }]);
    expect(await rows(folderEditor.id), 'a folder editor').toEqual([{ type: 'suggestion', payload }]);
    expect(await rows(vaultEditor.id), 'a vault editor').toEqual([{ type: 'suggestion', payload }]);
    expect(await rows(folderViewer.id), 'a folder viewer').toEqual([]);
  });

  it('coalesces per author and note: one unread row naming the latest record, a new row once it is read (T5.S4)', async () => {
    const owner = await signedUpUser(env, 'coalesce-owner', 'Odile');
    const doc = await insertDoc(d1.db, owner, {});
    const by = (author: string, record: string) => JSON.stringify({ targetType: 'doc', targetId: doc, by: author, suggestionId: record });
    for (let i = 0; i < 25; i += 1) await notifySuggestion(env, { docId: doc, author: ben.id, record: `c${i}` });
    expect(await rows(owner.id), 'one row per author and note').toEqual([{ type: 'suggestion', payload: by(ben.id, 'c24') }]);
    await notifySuggestion(env, { docId: doc, author: eve.id, record: 'e1' });
    expect((await rows(owner.id)).map((row) => row.payload).sort(), 'another author is another row').toEqual([by(ben.id, 'c24'), by(eve.id, 'e1')].sort());
    await d1.db.prepare('UPDATE notifications SET read_at = ? WHERE user_id = ?').bind(Date.now(), owner.id).run();
    await notifySuggestion(env, { docId: doc, author: ben.id, record: 'c25' });
    expect((await rows(owner.id)).map((row) => row.payload), 'a read row is never rewritten').toContain(by(ben.id, 'c25'));
    expect(await rows(owner.id)).toHaveLength(3);
  });
});
