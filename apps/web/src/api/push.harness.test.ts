// POST /api/docs/:id/push (T7.2; A§17) over the real DocDO and PrincipalDO in the Node harness, real D1 and the REST
// routes: the base cache and its `base-missing` resend, the degenerate guard and --force, the size cap on the merged
// result, the 60-per-minute push limit charged to the acting user (an agent counts against its owner, and nobody else
// can fill that bucket), the role floor, and the actor re-validated inside the serialized write.
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PUSH_BODY_MAX_BYTES } from './push.ts';
import { liveCredentials } from '../../../../packages/sync/src/access-epoch.ts';
import { DocDO } from '../../../../packages/sync/src/doc-do.ts';
import { PrincipalDO } from '../../../../packages/sync/src/principal-do.ts';
import { Backing, openDoc } from '../../../../packages/sync/test/harness/do-harness.ts';
import { FakeState } from '../../../../packages/sync/test/harness/workerd.ts';
import { MARKDOWN_MAX_BYTES, PUSH_RATE, TEXT_CHAR_CAP } from '@moss-multi/protocol/limits';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { BASE, insertAgent, insertDoc, insertGrant, SECRET, signedUpUser, type TestUser } from '../test/principals.ts';
import { docAccessCheck } from '../worker/doc-access.ts';
import { handleApi } from './router.ts';

let d1: TestD1;

class PushDocDO extends DocDO {
  static override projectionTarget = () => null;
  static override registry = () => null;
  static override liveness = () => async (docId: string) => {
    const row = await d1.db.prepare('SELECT deleted_at FROM docs WHERE id = ?').bind(docId).first<{ deleted_at: number | null }>();
    return !row || row.deleted_at !== null;
  };
  static override access = () => docAccessCheck({ DB: d1.db });
}

/** A doc whose state cap is small, so a merged result past it is cheap to build. */
class SmallDocDO extends PushDocDO {
  static override limits = { ...DocDO.limits, stateCapBytes: 64 * 1024 };
}

/** A doc whose text and structure limits are small, so a push past either is cheap to build (A§5.1). */
class LimitedDocDO extends PushDocDO {
  static override limits = { ...DocDO.limits, textCharCap: 4_000, structCap: 3_000, structHeadroom: 150 };
}

class PushPrincipalDO extends PrincipalDO {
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

const small = new Set<string>();
const limited = new Set<string>();
const docs = namespace((name) => openDoc(new Backing(name), (small.has(name) ? SmallDocDO : limited.has(name) ? LimitedDocDO : PushDocDO) as never));
const docNs = { idFromName: docs.idFromName, get: (id: { name: string }) => docs.get(id.name).dobj };

/** While set, runs once after the Worker took a push token, before the DocDO RPC. */
let paused: (() => Promise<unknown>) | null = null;
/** Every push token taken, by the bucket it was charged to. */
const charged: string[] = [];

const principals = namespace((name) => new PushPrincipalDO(new FakeState(new Backing(name)) as never, {} as never));
const principalNs = {
  idFromName: principals.idFromName,
  get: (id: { name: string }) => new Proxy(principals.get(id.name), {
    get(target, prop) {
      if (prop === 'takePushToken') {
        return async () => {
          charged.push(id.name);
          const ok = await target.takePushToken();
          const hook = paused;
          paused = null;
          if (hook) await hook();
          return ok;
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }),
};

let env: Parameters<typeof handleApi>[1] & { BETTER_AUTH_SECRET: string; BETTER_AUTH_URL: string };

beforeAll(async () => {
  d1 = await migratedD1();
  env = { DB: d1.db, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: BASE, DocDO: docNs as never, PrincipalDO: principalNs as never };
}, 60_000);
afterAll(() => d1?.dispose());
beforeEach(() => {
  paused = null;
  charged.length = 0;
});

type Creds = Record<string, string>;
const cookieOf = (user: TestUser): Creds => ({ cookie: user.cookie });
const bearer = (token: string): Creds => ({ authorization: `Bearer ${token}` });
const sha = (text: string) => createHash('sha256').update(text).digest('hex');

function call(method: string, path: string, creds: Creds, body?: unknown): Promise<Response> {
  return handleApi(new Request(`${BASE}${path}`, {
    method,
    headers: { 'content-type': 'application/json', origin: BASE, ...creds },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
}

/** A push with `body` sent as is: a string of hand-escaped JSON, or a stream with no declared length. */
function raw(docId: string, creds: Creds, body: string | ReadableStream<Uint8Array>, headers: Record<string, string> = {}): Promise<Response> {
  return handleApi(new Request(`${BASE}/api/docs/${docId}/push`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, ...creds, ...headers },
    body,
    ...(typeof body === 'string' ? {} : { duplex: 'half' }),
  } as RequestInit), env);
}

async function content(docId: string, creds: Creds): Promise<string> {
  const response = await call('GET', `/api/docs/${docId}/content`, creds);
  expect(response.status).toBe(200);
  return response.text();
}

interface Pushed { status: number; body: Record<string, unknown>; retryAfter: string | null }

async function push(docId: string, creds: Creds, request: Record<string, unknown>): Promise<Pushed> {
  const response = await call('POST', `/api/docs/${docId}/push`, creds, request);
  return { status: response.status, body: (await response.json()) as Record<string, unknown>, retryAfter: response.headers.get('retry-after') };
}

async function seeded(owner: TestUser, markdown: string, options: { small?: boolean; limited?: boolean } = {}): Promise<string> {
  const docId = await insertDoc(d1.db, owner);
  if (options.small) small.add(docId);
  if (options.limited) limited.add(docId);
  await docs.get(docId).dobj.create({ folderId: owner.homeId, ownerId: owner.id, markdown });
  return docId;
}

const BODY = ['Alpha one stays.', 'Bravo two stays.', 'Charlie three changes.', 'Delta four stays.', 'Echo five stays.'].join('\n\n');

describe('POST /api/docs/:id/push @p:agt-1 @p:tech-5 @p:tech-7', () => {
  it('merges against the base a pull served; a base it never served is asked for, checked against its hash, then used', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, BODY);
    const base = await content(docId, cookieOf(ada));
    const next = base.replace('Charlie three changes.', 'Charlie three has changed.');
    const landed = await push(docId, cookieOf(ada), { newText: next, baseHash: sha(base) });
    expect(landed.status, 'the pulled export is a cached base').toBe(200);
    expect(landed.body).toMatchObject({ ok: true, mode: 'edit', failedHunks: [] });
    expect(landed.body.applied).toBeGreaterThan(0);
    const after = await content(docId, cookieOf(ada));
    expect(after).toBe(next);

    // A file kept from elsewhere: its base was never served here.
    const elsewhere = `${BODY}\n\nA paragraph this doc never had.`;
    const edited = elsewhere.replace('Echo five stays.', 'Echo five was pushed.');
    const missing = await push(docId, cookieOf(ada), { newText: edited, baseHash: sha(elsewhere) });
    expect(missing.status).toBe(409);
    expect(missing.body).toEqual({ ok: false, reason: 'base-missing' });
    expect(await content(docId, cookieOf(ada)), 'nothing landed').toBe(after);
    const forged = await push(docId, cookieOf(ada), { newText: edited, baseHash: sha(elsewhere), baseText: `${elsewhere} (not the base)` });
    expect(forged.status, 'a base text that does not hash to baseHash is not trusted').toBe(400);
    const refused = await push(docId, cookieOf(ada), { newText: 'x', baseHash: sha(elsewhere), baseText: elsewhere });
    expect(refused.body).toMatchObject({ ok: false, reason: 'degenerate' });
    const uncached = await push(docId, cookieOf(ada), { newText: edited, baseHash: sha(elsewhere) });
    expect(uncached.body, 'a refused push caches no base').toEqual({ ok: false, reason: 'base-missing' });
    const resent = await push(docId, cookieOf(ada), { newText: edited, baseHash: sha(elsewhere), baseText: elsewhere });
    expect(resent.status).toBe(200);
    const merged = await content(docId, cookieOf(ada));
    expect(merged).toContain('Charlie three has changed.');
    expect(merged).toContain('Echo five was pushed.');
  });

  it('lands a push deleting most of a doc unchanged since its base, refuses an empty file unless forced, and lands CRLF as LF', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, BODY);
    const base = await content(docId, cookieOf(ada));
    const emptied = await push(docId, cookieOf(ada), { newText: '', baseHash: sha(base), baseText: base });
    expect(emptied.status).toBe(409);
    expect(emptied.body).toMatchObject({ ok: false, reason: 'degenerate' });
    expect(await content(docId, cookieOf(ada))).toBe(base);
    const most = await push(docId, cookieOf(ada), { newText: 'Alpha one stays.', baseHash: sha(base), baseText: base });
    expect(most.status).toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe('Alpha one stays.');

    const crlf = await push(docId, cookieOf(ada), { newText: 'Alpha one stays.\r\n\r\nNew tail.', baseHash: sha('Alpha one stays.'), baseText: 'Alpha one stays.' });
    expect(crlf.status).toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe('Alpha one stays.\n\nNew tail.');
    const forced = await push(docId, cookieOf(ada), { newText: '', baseHash: sha('Alpha one stays.\n\nNew tail.'), baseText: 'Alpha one stays.\n\nNew tail.', force: true });
    expect(forced.status, 'forced, an empty file lands').toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe('');
  });

  it('refuses a drifted push whose merge with a person\'s deletion deletes most of the doc, unless forced (B354)', async () => {
    const north = 'The first long paragraph describes the north beds, their soil, and the beans planted there in spring.';
    const note = 'Short note.';
    const south = 'The second long paragraph describes the south beds, their compost, and the squash that follows in summer.';
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const agent = await insertAgent(d1.db, ada);
    /** A note the agent pulled, then Ada deleted its north paragraph. */
    const drifted = async (): Promise<{ docId: string; base: string; kept: string }> => {
      const docId = await seeded(ada, [north, note, south].join('\n\n'));
      const base = await content(docId, bearer(agent.key));
      expect((await push(docId, cookieOf(ada), { newText: [note, south].join('\n\n'), baseHash: sha(base) })).status).toBe(200);
      return { docId, base, kept: await content(docId, cookieOf(ada)) };
    };
    const { docId, base, kept } = await drifted();
    const next = [north, note].join('\n\n');
    const refused = await push(docId, bearer(agent.key), { newText: next, baseHash: sha(base) });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ ok: false, reason: 'degenerate' });
    expect(refused.body.deletedRatio).toBeGreaterThan(0.6);
    expect(await content(docId, cookieOf(ada)), 'nothing landed').toBe(kept);
    const forced = await push(docId, bearer(agent.key), { newText: next, baseHash: sha(base), force: true });
    expect(forced.status).toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe(note);

    const benign = await drifted();
    const edited = benign.base.replace('the squash that follows', 'the pumpkins that follow');
    const landed = await push(benign.docId, bearer(agent.key), { newText: edited, baseHash: sha(benign.base) });
    expect(landed.status, 'a benign drifted push still lands').toBe(200);
    expect(await content(benign.docId, cookieOf(ada))).toBe(benign.kept.replace('the squash that follows', 'the pumpkins that follow'));
  });

  it('lands an undrifted push of thousands of slightly changed paragraphs without --force, and one deleting most of them (B338)', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const paragraphs = Array.from({ length: 2_000 }, (_, i) => `Row ${String(i).padStart(4, '0')} carries a long and steady sentence about the garden beds.`);
    const docId = await seeded(ada, paragraphs.join('\n\n'));
    const base = await content(docId, cookieOf(ada));
    const most = base.split('\n\n').slice(0, 500).join('\n\n').split('steady').join('Steady');
    // One character of every paragraph: no line survives unchanged, which a line diff alone cannot tell from a rewrite.
    const next = base.split('steady').join('Steady');
    const landed = await push(docId, cookieOf(ada), { newText: next, baseHash: sha(base) });
    expect(landed.status, JSON.stringify(landed.body).slice(0, 300)).toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe(next);
    const cut = await push(docId, cookieOf(ada), { newText: most, baseHash: sha(next), baseText: next });
    expect(cut.status, JSON.stringify(cut.body).slice(0, 300)).toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe(most);
  }, 60_000);

  it('refuses with 409 push-unverified, naming the block, a push that would change words it did not edit', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, 'Lead paragraph.\n\nWord&#160;gap here and more.\n\nTail paragraph.');
    const base = await content(docId, cookieOf(ada));
    const refused = await push(docId, cookieOf(ada), { newText: base.replace('and more', 'and more still'), baseHash: sha(base) });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ ok: false, reason: 'push-unverified' });
    expect(String(refused.body.message)).toMatch(/block 2/);
    expect(await content(docId, cookieOf(ada)), 'nothing landed').toBe(base);
    const beside = await push(docId, cookieOf(ada), { newText: base.replace('Tail paragraph.', 'Tail paragraph, pushed.'), baseHash: sha(base) });
    expect(beside.status, 'an edit beside that paragraph lands').toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe(base.replace('Tail paragraph.', 'Tail paragraph, pushed.'));
  });

  it('refuses with 409 push-unverified a drifted push whose merge runs out of budget, and lands it once pulled again (T7.S2)', async () => {
    let seed = 5;
    const next = (): number => {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    };
    const letters = (n: number): string => Array.from({ length: n }, () => 'abcd'[Math.floor(next() * 4)]).join('');
    /** Each paragraph after the first with every fifth letter redrawn: 150 of them cost more than a merge's budget. */
    const rewrite = (text: string): string => text.split('\n\n').map((paragraph, p) => (p === 0 ? paragraph
      : [...paragraph].map((c, i) => (i > 14 && i % 5 === 0 ? 'abcd'[Math.floor(next() * 4)] : c)).join(''))).join('\n\n');
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, ['Intro stays.', ...Array.from({ length: 150 }, (_, i) => `Paragraph ${i} ${letters(1_000)}`)].join('\n\n'));
    const base = await content(docId, cookieOf(ada));
    const typed = await push(docId, cookieOf(ada), { newText: base.replace('Intro stays.', 'Intro, typed, stays.'), baseHash: sha(base) });
    expect(typed.status).toBe(200);
    const drifted = await content(docId, cookieOf(ada));
    const pushed = rewrite(base);
    for (const force of [false, true]) {
      const refused = await push(docId, cookieOf(ada), { newText: pushed, baseHash: sha(base), force });
      expect(refused.status).toBe(409);
      expect(refused.body).toMatchObject({ ok: false, reason: 'push-unverified' });
      expect(String(refused.body.message)).toMatch(/too many places.*nothing changed/);
      expect(await content(docId, cookieOf(ada)), 'nothing landed').toBe(drifted);
    }
    const again = pushed.replace('Intro stays.', 'Intro, typed, stays.');
    const landed = await push(docId, cookieOf(ada), { newText: again, baseHash: sha(drifted) });
    expect(landed.status, 'pulled again, the push is not drifted and lands').toBe(200);
    expect(await content(docId, cookieOf(ada))).toBe(again);
  }, 60_000);

  it('refuses a file past 4 MB of markdown and a merged result past the state cap with 413 naming the limit, leaving the doc as it was', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, BODY, { small: true });
    const base = await content(docId, cookieOf(ada));
    const huge = await push(docId, cookieOf(ada), { newText: `${base}\n\n${'x'.repeat(MARKDOWN_MAX_BYTES)}`, baseHash: sha(base), baseText: base });
    expect(huge.status).toBe(413);
    expect(huge.body).toMatchObject({ ok: false, reason: 'too-large', limit: 'markdown' });
    expect(String(huge.body.message)).toContain('at most 4 MB');
    const paragraphs = Array.from({ length: 2_000 }, (_, i) => `Paragraph ${i} grows the doc past its small cap.`).join('\n\n');
    const capped = await push(docId, cookieOf(ada), { newText: `${base}\n\n${paragraphs}`, baseHash: sha(base), baseText: base });
    expect(capped.status).toBe(413);
    expect(capped.body).toMatchObject({ ok: false, reason: 'too-large', limit: 'state' });
    expect(await content(docId, cookieOf(ada))).toBe(base);
  });

  // T7.V: a push is held to the note's text and structure limits by what its merge adds (A§5.1), as every write is.
  it('refuses a push past the text or the structure limit with 413 naming it, and a suggest push past the text limit, landing nothing', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, BODY, { limited: true });
    const base = await content(docId, cookieOf(ada));
    const words = Array.from({ length: 50 }, (_, i) => `Paragraph ${i} ${'grows the text '.repeat(6)}`.trimEnd()).join('\n\n');
    expect(words.length).toBeGreaterThan(4_000);
    const text = await push(docId, cookieOf(ada), { newText: `${base}\n\n${words}`, baseHash: sha(base), baseText: base });
    expect(text.status).toBe(413);
    expect(text.body).toMatchObject({ ok: false, reason: 'too-large', limit: 'text' });
    expect(String(text.body.message)).toContain('1,020,000 characters');
    const lines = Array.from({ length: 700 }, (_, i) => `L${i}`).join('\n\n');
    const structure = await push(docId, cookieOf(ada), { newText: `${base}\n\n${lines}`, baseHash: sha(base), baseText: base });
    expect(structure.status).toBe(413);
    expect(structure.body).toMatchObject({ ok: false, reason: 'too-large', limit: 'structure' });
    expect(String(structure.body.message)).toContain('split it into smaller notes');
    const suggested = await push(docId, cookieOf(ada), { newText: `${base}\n\n${words}`, baseHash: sha(base), baseText: base, suggest: true });
    expect(suggested.status).toBe(409);
    expect(suggested.body).toMatchObject({ ok: false, reason: 'suggest-refused' });
    expect(String(suggested.body.message)).toContain('1,020,000 characters');
    expect(await content(docId, cookieOf(ada)), 'nothing landed').toBe(base);
    const within = await push(docId, cookieOf(ada), { newText: `${base}\n\nOne more paragraph fits.`, baseHash: sha(base), baseText: base });
    expect(within.status, 'a push within both limits lands').toBe(200);
  });

  // T7.R, resized by T7.V: the route reads its body under its own cap, after the push token, so a push of a note at the
  // text limit lands even with every character JSON-escaped.
  it('lands a maximal push: a note at the text limit as newText and baseText, every character JSON-escaped', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const paragraph = (i: number) => `Paragraph ${String(i).padStart(5, '0')} ${'lorem ipsum dolor '.repeat(50)}`.trimEnd();
    const paragraphs: string[] = [];
    for (let size = 0; size + paragraph(paragraphs.length).length <= TEXT_CHAR_CAP - 2_000;) {
      size += paragraph(paragraphs.length).length;
      paragraphs.push(paragraph(paragraphs.length));
    }
    const docId = await seeded(ada, paragraphs.join('\n\n'));
    const base = await content(docId, cookieOf(ada));
    const newText = base.replace('Paragraph 00007 lorem', 'Paragraph 00007 LOREM');
    expect(newText).not.toBe(base);
    for (const text of [base, newText]) expect(text.replace(/\n/g, '').length).toBeGreaterThan(TEXT_CHAR_CAP - 4_000);
    const escaped = (text: string) => {
      const out: string[] = [];
      for (let i = 0; i < text.length; i += 1) out.push(`\\u${text.charCodeAt(i).toString(16).padStart(4, '0')}`);
      return out.join('');
    };
    const body = `{"newText":"${escaped(newText)}","baseHash":"${sha(base)}","baseText":"${escaped(base)}","force":false,"suggest":false}`;
    expect(body.length).toBeGreaterThan(12_000_000);
    const response = await raw(docId, cookieOf(ada), body);
    const answer = (await response.json()) as Record<string, unknown>;
    expect(response.status, JSON.stringify(answer)).toBe(200);
    expect(answer).toMatchObject({ ok: true, mode: 'edit', failedHunks: [] });
    expect(await content(docId, cookieOf(ada))).toBe(newText);
  }, 300_000);

  it('takes comments with a push and answers the note in moss files; only her own key keeps their source; replies ring once', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const eve = await signedUpUser(env, 'push-eve', 'Eve');
    const docId = await seeded(ada, 'One paragraph of words.\n\nAnother paragraph.');
    await insertGrant(d1.db, { docId }, eve, 'editor');
    const hers = await insertAgent(d1.db, ada);
    const theirs = await insertAgent(d1.db, eve);
    const pulled = await call('GET', `/api/docs/${docId}/moss`, bearer(hers.key));
    expect(pulled.status).toBe(200);
    const files = (await pulled.json()) as { text: string; base: string; comments: Record<string, unknown>; contentHash: string };
    expect(files).toMatchObject({ comments: {}, contentHash: sha(files.base) });
    const note = (id: string) => ({ [id]: { text: `note ${id}`, createdAt: 1_700_000_000, updatedAt: 1_700_000_000, source: 'user' } });
    const marked = files.text.replace('words', '%%m:a1:start%%words%%m:a1:end%%');
    const first = await push(docId, bearer(hers.key), { newText: marked, baseHash: sha(files.base), comments: note('a1'), baseComments: {} });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, moss: { text: marked, comments: { a1: { source: 'user' } } } });
    const moss = first.body.moss as typeof files;
    const again = moss.text.replace('Another', '%%m:b1:start%%Another%%m:b1:end%%');
    const second = await push(docId, bearer(theirs.key), { newText: again, baseHash: sha(moss.base), comments: { ...moss.comments, ...note('b1') }, baseComments: moss.comments });
    expect(second.body).toMatchObject({ ok: true, moss: { comments: { a1: { source: 'user' }, b1: { source: 'agent' } } } });
    const suggest = await push(docId, bearer(theirs.key), { newText: again, baseHash: sha(moss.base), suggest: true, comments: {} });
    expect(suggest.status).toBe(400);

    // Ada's own thread, then a reply to it from Eve's agent: Ada's bell rings once, and not again when it is sent again.
    const bells = async () => (await d1.db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND type = 'comment-reply'").bind(ada.id).first<{ n: number }>())!.n;
    const after = second.body.moss as typeof files;
    const own = after.text.replace('One paragraph', '%%m:c9:start%%One paragraph%%m:c9:end%%');
    const third = await push(docId, cookieOf(ada), { newText: own, baseHash: sha(after.base), comments: { ...after.comments, ...note('c9') }, baseComments: after.comments });
    const mine = third.body.moss as typeof files;
    const reply = { newText: mine.text, baseHash: sha(mine.base), comments: { ...mine.comments, r9: { ...note('r9').r9, parentId: 'c9' } }, baseComments: mine.comments, opId: 'op-bell-worker' };
    expect((await push(docId, bearer(theirs.key), reply)).status).toBe(200);
    expect(await bells()).toBe(1);
    expect((await push(docId, bearer(theirs.key), reply)).status).toBe(200);
    expect(await bells()).toBe(1);
  });

  it('refuses a push body past its cap with 413 before buffering it: declared before the token, streamed after it', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, BODY);
    const base = await content(docId, cookieOf(ada));
    const cap = PUSH_BODY_MAX_BYTES;
    const unread = new ReadableStream<Uint8Array>({ pull() { throw new Error('the body was read'); } });
    const declared = await raw(docId, cookieOf(ada), unread, { 'content-length': String(cap + 1) });
    expect(declared.status).toBe(413);
    expect(await declared.json()).toMatchObject({ ok: false, reason: 'too-large', limit: 'markdown' });
    expect(charged, 'a declared oversize takes no token').toEqual([]);

    const chunk = 512 * 1024;
    const read = { bytes: 0 };
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (read.bytes > cap + 2 * chunk) throw new Error('the body was read past its cap');
        read.bytes += chunk;
        controller.enqueue(new Uint8Array(chunk).fill(0x20));
      },
    });
    const streamed = await raw(docId, cookieOf(ada), endless);
    expect(streamed.status).toBe(413);
    expect(await streamed.json()).toMatchObject({ ok: false, reason: 'too-large', limit: 'markdown' });
    expect(read.bytes, 'read no further than the cap').toBeLessThanOrEqual(cap + 2 * chunk);
    expect(read.bytes, 'read past the 64 KiB default').toBeGreaterThan(cap);
    expect(charged, 'the token was taken before the body was read').toEqual([ada.id]);
    expect(await content(docId, cookieOf(ada))).toBe(base);
  }, 120_000);

  it('charges 60 pushes a minute to the acting user: her agent spends her bucket, and another person\'s pushes do not', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const eve = await signedUpUser(env, 'push-eve', 'Eve');
    const docId = await seeded(ada, BODY);
    await insertGrant(d1.db, { docId }, eve, 'editor');
    const agent = await insertAgent(d1.db, ada);
    const base = await content(docId, cookieOf(ada));
    const request = { newText: base, baseHash: sha(base), baseText: base };
    for (let i = 0; i < PUSH_RATE.max; i += 1) {
      const creds = i % 2 === 0 ? cookieOf(ada) : bearer(agent.key);
      const pushed = await push(docId, creds, request);
      expect(pushed.status, `push ${i + 1}`).toBe(200);
    }
    expect(new Set(charged), 'every push was charged to Ada, the agent\'s too').toEqual(new Set([ada.id]));
    const over = await push(docId, bearer(agent.key), request);
    expect(over.status).toBe(429);
    expect(over.body).toMatchObject({ ok: false, reason: 'rate-limited' });
    expect(Number(over.retryAfter)).toBeGreaterThan(0);
    expect((await push(docId, cookieOf(ada), request)).status, 'Ada herself is limited too').toBe(429);
    expect((await push(docId, cookieOf(eve), request)).status, 'Eve has her own bucket').toBe(200);
  });

  it('refuses a viewer with 403 and a stranger with the same 404 as a missing doc', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const cara = await signedUpUser(env, 'push-cara', 'Cara');
    const sam = await signedUpUser(env, 'push-sam', 'Sam');
    const docId = await seeded(ada, BODY);
    await insertGrant(d1.db, { docId }, cara, 'viewer');
    const base = await content(docId, cookieOf(ada));
    const request = { newText: `${base}\n\nMore.`, baseHash: sha(base), baseText: base };
    const viewer = await push(docId, cookieOf(cara), request);
    expect(viewer.status).toBe(403);
    expect(viewer.body).toMatchObject({ ok: false, reason: 'forbidden' });
    const stranger = await call('POST', `/api/docs/${docId}/push`, cookieOf(sam), request);
    const missing = await call('POST', `/api/docs/${crypto.randomUUID()}/push`, cookieOf(sam), request);
    expect(stranger.status).toBe(404);
    expect(await stranger.text()).toBe(await missing.text());
    expect(await content(docId, cookieOf(ada))).toBe(base);
  });

  it('re-validates the actor inside the write: a key revoked after admission lands nothing', async () => {
    const ada = await signedUpUser(env, 'push-ada', 'Ada');
    const docId = await seeded(ada, BODY);
    const agent = await insertAgent(d1.db, ada);
    const base = await content(docId, cookieOf(ada));
    paused = () => d1.db.prepare('UPDATE agents SET revoked_at = ? WHERE id = ?').bind(Date.now(), agent.id).run();
    const pushed = await push(docId, bearer(agent.key), { newText: `${base}\n\nFrom a revoked key.`, baseHash: sha(base), baseText: base });
    expect(paused, 'the revocation committed mid-request').toBeNull();
    expect([401, 403, 404]).toContain(pushed.status);
    expect(await content(docId, cookieOf(ada))).toBe(base);
  });
});
