// Op ids, notes made under a chosen id, the changed-since listing and file conversion, through the REST routes over
// the real DocDO and PrincipalDO in the Node harness with real D1 (A§17). A push or a create sent again under its op id
// is answered as it was first answered and lands once; a create whose answer was lost keeps its row and is finished or
// answered when sent again; a note id that is someone else's is 409 id-taken and changes nothing.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveCredentials } from '../../../../packages/sync/src/access-epoch.ts';
import { DocDO } from '../../../../packages/sync/src/doc-do.ts';
import { d1Projections } from '../../../../packages/sync/src/doc/projections.ts';
import { PrincipalDO } from '../../../../packages/sync/src/principal-do.ts';
import { Backing, openDoc } from '../../../../packages/sync/test/harness/do-harness.ts';
import { FakeState } from '../../../../packages/sync/test/harness/workerd.ts';
import { JSON_BODY_CAP_BYTES } from '@moss-multi/protocol/limits';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { BASE, insertGrant, SECRET, signedUpUser, type TestUser } from '../test/principals.ts';
import { docAccessCheck } from '../worker/doc-access.ts';
import { CHANGED_SINCE_MARGIN_MS } from './docs.ts';
import { handleApi } from './router.ts';

let d1: TestD1;

class OpsDocDO extends DocDO {
  static override projectionTarget = () => d1Projections(d1.db);
  static override registry = () => null;
  static override liveness = () => async (docId: string) => {
    const row = await d1.db.prepare('SELECT deleted_at FROM docs WHERE id = ?').bind(docId).first<{ deleted_at: number | null }>();
    return !row || row.deleted_at !== null;
  };
  static override access = () => docAccessCheck({ DB: d1.db });
}

class OpsPrincipalDO extends PrincipalDO {
  static override credentials = () => (sessions: string[], agents: string[]) => liveCredentials(d1.db, sessions, agents);
  static override rechecker = () => async () => undefined;
}

function namespace<T extends object>(make: (name: string) => T) {
  const made = new Map<string, T>();
  const get = (name: string) => {
    let instance = made.get(name);
    if (!instance) made.set(name, (instance = make(name)));
    return instance;
  };
  return { get, idFromName: (name: string) => ({ name, toString: () => name }) };
}

/** How the next create of a doc id goes wrong: its answer lost after the DocDO made the note, or before it was reached. */
const failing = new Map<string, 'answer-lost' | 'unreached'>();
const docs = namespace((name) => openDoc(new Backing(name), OpsDocDO as never));
const docNs = {
  idFromName: docs.idFromName,
  get: (id: { name: string }) => new Proxy(docs.get(id.name).dobj, {
    get(target, prop) {
      if (prop === 'create' && failing.has(id.name)) {
        return async (input: Parameters<DocDO['create']>[0]) => {
          const how = failing.get(id.name);
          failing.delete(id.name);
          if (how === 'answer-lost') await target.create(input);
          throw new Error('the connection to the DocDO was lost');
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }),
};
const principals = namespace((name) => new OpsPrincipalDO(new FakeState(new Backing(name)) as never, {} as never));
const principalNs = { idFromName: principals.idFromName, get: (id: { name: string }) => principals.get(id.name) };

let env: Parameters<typeof handleApi>[1] & { BETTER_AUTH_SECRET: string; BETTER_AUTH_URL: string };

beforeAll(async () => {
  d1 = await migratedD1();
  env = { DB: d1.db, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: BASE, DocDO: docNs as never, PrincipalDO: principalNs as never };
}, 60_000);
afterAll(() => d1?.dispose());
beforeEach(() => failing.clear());

const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function call(method: string, path: string, user: TestUser | null, body?: unknown): Promise<Response> {
  return handleApi(new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin: BASE, ...(user ? { cookie: user.cookie } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}

async function answer(response: Promise<Response>): Promise<{ status: number; body: Record<string, unknown> }> {
  const got = await response;
  return { status: got.status, body: (await got.json()) as Record<string, unknown> };
}

const rows = async (id: string) => (await d1.db.prepare('SELECT COUNT(*) AS n FROM docs WHERE id = ?').bind(id).first<{ n: number }>())!.n;
const text = async (id: string, user: TestUser) => (await call('GET', `/api/docs/${id}/content`, user)).text();
const BODY = 'Alpha one stays.\n\nBravo two stays.\n\nCharlie three changes.\n';

describe('a push sent again under its op id', () => {
  it('is answered as it was the first time and records its suggestion once; another request or person under the id is refused', async () => {
    const ada = await signedUpUser(env, 'ops-push-ada', 'Ada');
    const made = await answer(call('POST', '/api/docs', ada, { markdown: BODY }));
    const id = (made.body.doc as { id: string }).id;
    const base = made.body.content as string;
    const next = base.replace('Charlie three changes.', 'Charlie three has changed.');
    const first = await answer(call('POST', `/api/docs/${id}/push`, ada, { newText: next, baseHash: sha(base), opId: 'op-push-edit-1' }));
    expect(first).toMatchObject({ status: 200, body: { ok: true, mode: 'edit' } });
    expect(await answer(call('POST', `/api/docs/${id}/push`, ada, { newText: next, baseHash: sha(base), opId: 'op-push-edit-1' }))).toEqual(first);

    const suggestion = next.replace('Alpha one stays.', 'Alpha one is suggested.');
    const suggested = await answer(call('POST', `/api/docs/${id}/push`, ada, { newText: suggestion, baseHash: sha(next), baseText: next, suggest: true, opId: 'op-push-sugg-1' }));
    expect(suggested).toMatchObject({ status: 200, body: { ok: true, mode: 'suggest', suggestionId: expect.any(String) } });
    expect(await answer(call('POST', `/api/docs/${id}/push`, ada, { newText: suggestion, baseHash: sha(next), baseText: next, suggest: true, opId: 'op-push-sugg-1' }))).toEqual(suggested);
    const open = await answer(call('GET', `/api/docs/${id}/suggestions`, ada));
    expect((open.body.suggestions as unknown[]).length, 'one suggestion').toBe(1);

    expect(await answer(call('POST', `/api/docs/${id}/push`, ada, { newText: `${next}\nMore.`, baseHash: sha(base), baseText: base, opId: 'op-push-edit-1' })))
      .toEqual({ status: 409, body: { ok: false, reason: 'op-reused' } });
    const bo = await signedUpUser(env, 'ops-push-bo', 'Bo');
    await insertGrant(d1.db, { docId: id }, { id: bo.id }, 'editor');
    expect(await answer(call('POST', `/api/docs/${id}/push`, bo, { newText: next, baseHash: sha(base), baseText: base, opId: 'op-push-edit-1' })))
      .toEqual({ status: 409, body: { ok: false, reason: 'op-reused' } });
    expect((await call('POST', `/api/docs/${id}/push`, ada, { newText: next, baseHash: sha(base), opId: 'no' })).status, 'too short an op id').toBe(400);
  });
});

describe('a create under a chosen id or an op id', () => {
  it('makes the note under the chosen id, for the vault owner only; the id of a note in Trash stays taken', async () => {
    const ada = await signedUpUser(env, 'ops-id-ada', 'Ada');
    const id = crypto.randomUUID();
    const made = await answer(call('POST', '/api/docs', ada, { id, markdown: '# Chosen\n\nBody.\n', titleLine: true }));
    expect(made.status).toBe(201);
    expect((made.body.doc as { id: string }).id, 'the id it was made under').toBe(id);
    expect(await answer(call('POST', '/api/docs', ada, { id, markdown: 'Other.' }))).toMatchObject({ status: 409, body: { error: 'id-taken' } });
    expect(await text(id, ada), 'nothing changed').toBe('Body.');
    expect((await call('POST', '/api/docs', ada, { id: 'not-a-uuid', markdown: 'x' })).status).toBe(400);
    const bo = await signedUpUser(env, 'ops-id-bo', 'Bo');
    await insertGrant(d1.db, { folderId: ada.homeId }, { id: bo.id }, 'editor');
    expect((await call('POST', '/api/docs', bo, { id: crypto.randomUUID(), markdown: 'x', folderId: ada.homeId })).status, 'an editor who is not the owner').toBe(403);
    expect(await answer(call('POST', '/api/docs', bo, { id, markdown: 'x', folderId: ada.homeId }))).toMatchObject({ status: 403 });
    expect((await call('DELETE', `/api/docs/${id}`, ada)).status).toBe(200);
    expect(await answer(call('POST', '/api/docs', ada, { id, markdown: 'x', opId: 'op-create-trash' }))).toMatchObject({ status: 409, body: { error: 'id-taken' } });
  });

  it('answers a create sent again under its op id with the note and the content it first answered, and makes one note', async () => {
    const ada = await signedUpUser(env, 'ops-create-ada', 'Ada');
    const id = crypto.randomUUID();
    const first = await answer(call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-0001' }));
    expect(first.status).toBe(201);
    // An edit since: the resend still answers with the created revision, the base its file was made from.
    const pushed = await answer(call('POST', `/api/docs/${id}/push`, ada, { newText: (first.body.content as string).replace('Alpha', 'Alef'), baseHash: sha(first.body.content as string) }));
    expect(pushed.status).toBe(200);
    const again = await answer(call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-0001' }));
    expect(again).toMatchObject({ status: 201, body: { replayed: true, content: first.body.content, doc: { id } } });
    expect(await answer(call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-0002' })), 'another op id is another create')
      .toMatchObject({ status: 409, body: { error: 'id-taken' } });
    expect(await rows(id)).toBe(1);

    // With no chosen id, the op id alone names the note.
    const one = await answer(call('POST', '/api/docs', ada, { markdown: BODY, opId: 'op-create-0003' }));
    const two = await answer(call('POST', '/api/docs', ada, { markdown: BODY, opId: 'op-create-0003' }));
    expect(two).toMatchObject({ status: 201, body: { replayed: true, doc: { id: (one.body.doc as { id: string }).id } } });
  });

  it('ties a create\'s op id to its exact request: other content or another chosen id under it is refused, and makes nothing', async () => {
    const ada = await signedUpUser(env, 'ops-fp-ada', 'Ada');
    const id = crypto.randomUUID();
    expect((await call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-fp01' })).status).toBe(201);
    expect(await answer(call('POST', '/api/docs', ada, { id, markdown: 'Other words.', opId: 'op-create-fp01' }))).toMatchObject({ status: 409, body: { error: 'op-reused' } });
    const other = crypto.randomUUID();
    expect(await answer(call('POST', '/api/docs', ada, { id: other, markdown: BODY, opId: 'op-create-fp01' }))).toMatchObject({ status: 409, body: { error: 'op-reused' } });
    expect(await rows(other), 'no second note').toBe(0);
    // With no chosen id: the same op id with other content makes no second note either.
    const one = await answer(call('POST', '/api/docs', ada, { markdown: BODY, opId: 'op-create-fp02' }));
    expect(one.status).toBe(201);
    expect(await answer(call('POST', '/api/docs', ada, { markdown: 'Changed.', opId: 'op-create-fp02' }))).toMatchObject({ status: 409, body: { error: 'op-reused' } });
    expect(await text((one.body.doc as { id: string }).id, ada)).toBe(one.body.content);
  });

  it('uses a chosen id only when the note\'s own storage is empty too', async () => {
    const ada = await signedUpUser(env, 'ops-left-ada', 'Ada');
    const id = crypto.randomUUID();
    expect((await call('POST', '/api/docs', ada, { id, markdown: 'Earlier words.' })).status).toBe(201);
    // The row goes, the note's storage stays.
    await d1.db.prepare('DELETE FROM docs WHERE id = ?').bind(id).run();
    expect(await answer(call('POST', '/api/docs', ada, { id, markdown: 'New words.' }))).toMatchObject({ status: 409, body: { error: 'id-taken' } });
    expect(await rows(id)).toBe(0);
  });

  it('keeps the row of a note whose answer was lost, and the create sent again answers with it', async () => {
    const ada = await signedUpUser(env, 'ops-lost-ada', 'Ada');
    const id = crypto.randomUUID();
    failing.set(id, 'answer-lost');
    expect(await answer(call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-lost' }))).toMatchObject({ status: 503, body: { error: 'unavailable' } });
    expect(await rows(id), 'the note was made, so its row stays').toBe(1);
    const again = await answer(call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-lost' }));
    expect(again).toMatchObject({ status: 201, body: { replayed: true, doc: { id } } });
    expect(again.body.content).toBe(await text(id, ada));
  });

  it('deletes the row of a create that never reached the DocDO, and the create sent again makes the note', async () => {
    const ada = await signedUpUser(env, 'ops-unreached-ada', 'Ada');
    const id = crypto.randomUUID();
    failing.set(id, 'unreached');
    await expect(call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-gone' })).rejects.toThrow('lost');
    expect(await rows(id), 'nothing was made, so no row stays').toBe(0);
    const again = await answer(call('POST', '/api/docs', ada, { id, markdown: BODY, opId: 'op-create-gone' }));
    expect(again).toMatchObject({ status: 201, body: { doc: { id } } });
    expect(again.body.replayed).toBeUndefined();
  });
});

describe('GET /api/docs?changedSince', () => {
  it('lists only notes changed since, and says what to send next', async () => {
    const ada = await signedUpUser(env, 'ops-since-ada', 'Ada');
    const quiet = (await answer(call('POST', '/api/docs', ada, { markdown: 'Quiet note.' }))).body;
    const busy = (await answer(call('POST', '/api/docs', ada, { markdown: BODY }))).body;
    const old = Date.now() - 10 * 60_000;
    await d1.db.prepare('UPDATE docs SET updated_at = ? WHERE id IN (?, ?)').bind(old, (quiet.doc as { id: string }).id, (busy.doc as { id: string }).id).run();
    const before = Date.now();
    const full = await answer(call('GET', '/api/docs', ada));
    expect((full.body.docs as unknown[]).length).toBe(2);
    expect(full.body.next as number).toBeGreaterThanOrEqual(before - CHANGED_SINCE_MARGIN_MS);
    expect(full.body.next as number).toBeLessThanOrEqual(Date.now() - CHANGED_SINCE_MARGIN_MS);
    const busyId = (busy.doc as { id: string }).id;
    expect((await call('POST', `/api/docs/${busyId}/push`, ada, { newText: (busy.content as string).replace('Alpha', 'Alef'), baseHash: sha(busy.content as string) })).status).toBe(200);
    const since = await answer(call('GET', `/api/docs?changedSince=${old + 1}`, ada));
    expect((since.body.docs as { id: string }[]).map((doc) => doc.id)).toEqual([busyId]);
    expect((await call('GET', '/api/docs?changedSince=soon', ada)).status).toBe(400);
  });

  it('lists a note whose comment changed, without making it look edited', async () => {
    const ada = await signedUpUser(env, 'ops-since-comment', 'Ada');
    const made = (await answer(call('POST', '/api/docs', ada, { markdown: BODY }))).body;
    const id = (made.doc as { id: string }).id;
    const old = Date.now() - 10 * 60_000;
    await d1.db.prepare('UPDATE docs SET updated_at = ? WHERE id = ?').bind(old, id).run();
    const listed = async () => (await answer(call('GET', `/api/docs?changedSince=${old + 1}`, ada))).body.docs as { id: string; updatedAt: number; commentsAt?: number }[];
    expect(await listed()).toEqual([]);
    expect((await call('POST', `/api/docs/${id}/comments`, ada, { id: 'since-c1', text: 'Too early?', anchor: { quote: 'Bravo two stays' } })).status).toBe(201);
    // The time is projected just after the comment's own write.
    await vi.waitFor(async () => expect(await listed()).toHaveLength(1));
    const [row] = await listed();
    expect(row).toMatchObject({ id, updatedAt: old });
    expect(row!.commentsAt).toBeGreaterThan(old);
    // A push that changes only comments stamps the same time, and still not updatedAt.
    const content = made.content as string;
    const at = row!.commentsAt!;
    const pushed = await call('POST', `/api/docs/${id}/push`, ada, {
      newText: content.replace('Alpha one', '%%m:c2:start%%Alpha one%%m:c2:end%%'), baseHash: sha(content), baseText: content,
      comments: { c2: { text: 'Why first?', createdAt: 1, updatedAt: 1 } }, baseComments: {},
    });
    expect(pushed.status).toBe(200);
    await vi.waitFor(async () => expect((await listed())[0]!.commentsAt).toBeGreaterThan(at));
    expect((await listed())[0]).toMatchObject({ updatedAt: old });
  });

  it('reads live notes changed since a time by their index, not by a pass over every note', async () => {
    const plan = await d1.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM docs WHERE deleted_at IS NULL AND updated_at >= ?
      AND (owner_user_id = ? OR id IN (SELECT value FROM json_each(?)) OR folder_id IN (SELECT value FROM json_each(?)))`)
      .bind(Date.now(), 'u', '[]', '[]').all<{ detail: string }>();
    const steps = plan.results.map((row) => row.detail).join('\n');
    expect(steps).toMatch(/docs_owner_live_updated_idx \(owner_user_id=\? AND updated_at>\?\)/);
    expect(steps).toMatch(/docs_folder_live_updated_idx \(folder_id=\? AND updated_at>\?\)/);
    expect(steps).not.toMatch(/^SCAN docs$/m);
    // With a comment's time beside the edit's, as the listing asks, the owner and folder still pick the rows.
    const both = await d1.db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM docs WHERE deleted_at IS NULL AND (updated_at >= ? OR comments_at >= ?)
      AND (owner_user_id = ? OR id IN (SELECT value FROM json_each(?)) OR folder_id IN (SELECT value FROM json_each(?)))`)
      .bind(Date.now(), Date.now(), 'u', '[]', '[]').all<{ detail: string }>();
    expect(both.results.map((row) => row.detail).join('\n')).not.toMatch(/^SCAN docs$/m);
  });
});

describe('POST /api/convert', () => {
  it('converts a file to what a note made from it exports, past the Worker\'s 1 MiB JSON cap, for a signed-in caller only', async () => {
    const ada = await signedUpUser(env, 'ops-convert-ada', 'Ada');
    const file = '# Title\n\n* one\n* two\n';
    const converted = await answer(call('POST', '/api/convert', ada, { markdown: file, titleLine: true }));
    const made = await answer(call('POST', '/api/docs', ada, { markdown: file, titleLine: true }));
    expect(converted).toEqual({ status: 200, body: { content: made.body.content } });
    const big = Array.from({ length: 25_000 }, (_, i) => `Paragraph ${i} with enough words in it to add up.`).join('\n\n');
    expect(new TextEncoder().encode(big).byteLength).toBeGreaterThan(JSON_BODY_CAP_BYTES);
    const large = await answer(call('POST', '/api/convert', ada, { markdown: big }));
    expect(large.status).toBe(200);
    expect((large.body.content as string).length).toBeGreaterThan(JSON_BODY_CAP_BYTES);
    expect((await call('POST', '/api/convert', null, { markdown: 'x' })).status).toBe(401);
    expect((await call('POST', '/api/convert', ada, { markdown: 3 })).status).toBe(400);
  });

  it('refuses a file of more structures than a note may hold, as a create does, before it builds them', async () => {
    const ada = await signedUpUser(env, 'ops-convert-dense', 'Ada');
    const dense = 'a\n\n'.repeat(300_000);
    expect(await answer(call('POST', '/api/convert', ada, { markdown: dense }))).toEqual({ status: 413, body: { error: 'too-large', limit: 'structure' } });
  });
});
