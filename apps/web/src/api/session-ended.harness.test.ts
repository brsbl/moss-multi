// Sign-out tells the note's DocDO that the session ended before the session row goes (auth/route.ts), so for a moment
// D1 still lists a session the DocDO knows has ended. Over the real DocDO and PrincipalDO in the Node harness, real D1,
// the sign-out route and the REST routes, every route the DocDO re-checks is asked in that moment: each must answer
// 401 unauthenticated, as it does once the row is gone, never 403.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TRUSTED } from '@moss-multi/protocol/sync';
import { liveCredentials } from '../../../../packages/sync/src/access-epoch.ts';
import { DocDO } from '../../../../packages/sync/src/doc-do.ts';
import { PrincipalDO } from '../../../../packages/sync/src/principal-do.ts';
import { Backing, connect, openDoc, start } from '../../../../packages/sync/test/harness/do-harness.ts';
import { FakeState } from '../../../../packages/sync/test/harness/workerd.ts';
import { handleAuthRoute } from '../auth/route.ts';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { BASE, insertDoc, SECRET, signedUpUser, type TestUser } from '../test/principals.ts';
import { authenticateParty } from '../worker/party.ts';
import { docAccessCheck } from '../worker/doc-access.ts';
import { handleApi } from './router.ts';

let d1: TestD1;

function namespace<T extends object>(make: (name: string) => T) {
  const made = new Map<string, T>();
  const get = (name: string) => {
    let instance = made.get(name);
    if (!instance) made.set(name, (instance = make(name)));
    return instance;
  };
  return { get, idFromName: (name: string) => ({ name, toString: () => name }) };
}

/** The real DocDO with the Worker's access check and the real sign-out registry (this test's PrincipalDOs). */
class SessionDocDO extends DocDO {
  static override projectionTarget = () => null;
  static override registry = () => async (principalId: string, sessionId: string | null, docId: string) => {
    const principal = principals.get(principalId);
    await principal.setName(principalId);
    return principal.registerDocSocket(sessionId, docId);
  };
  static override liveness = () => async (docId: string) => {
    const row = await d1.db.prepare('SELECT deleted_at FROM docs WHERE id = ?').bind(docId).first<{ deleted_at: number | null }>();
    return !row || row.deleted_at !== null;
  };
  static override access = () => docAccessCheck({ DB: d1.db });
}

/** The real PrincipalDO; its sign-out rechecks reach this test's DocDOs. */
class SessionPrincipalDO extends PrincipalDO {
  static override credentials = () => (sessions: string[], agents: string[]) => liveCredentials(d1.db, sessions, agents);
  static override rechecker = () => async (docId: string, input: Parameters<DocDO['recheck']>[0]) => docs.get(docId).dobj.recheck(input);
}

const docs = namespace((name) => openDoc(new Backing(name), SessionDocDO as never));
const docNs = {
  idFromName: docs.idFromName,
  get: (id: { name: string }) => new Proxy(docs.get(id.name).dobj, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }),
};

/** While set, runs once after PrincipalDO.endSession returned and before the sign-out route goes on to better-auth. */
let afterEnded: (() => Promise<unknown>) | null = null;

const principals = namespace((name) => new SessionPrincipalDO(new FakeState(new Backing(name)) as never, {} as never));
const principalNs = {
  idFromName: principals.idFromName,
  get: (id: { name: string }) => new Proxy(principals.get(id.name), {
    get(target, prop) {
      if (prop === 'endSession') {
        return async (sessionId: string) => {
          await target.endSession(sessionId);
          const hook = afterEnded;
          afterEnded = null;
          if (hook) await hook();
        };
      }
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }),
};

const searchNs = {
  idFromName: (name: string) => ({ name, toString: () => name }),
  get: () => new Proxy({}, {
    get: (_target, method) => {
      if (method === 'then') return undefined;
      return async () => ({ results: [], backlinks: [], headings: [] });
    },
  }),
};

let env: Parameters<typeof handleApi>[1] & { BETTER_AUTH_SECRET: string; BETTER_AUTH_URL: string };
let ada: TestUser;
let docId: string;
let versionId: string;
let ips = 0;

interface Row { method: string; path: string; body?: unknown }
const HASH = '0'.repeat(64);
/** Every route the DocDO re-checks: comments, history, suggestions and push. */
const ROWS: Row[] = [
  { method: 'GET', path: '/api/docs/:doc/comments' },
  { method: 'POST', path: '/api/docs/:doc/comments', body: { id: 'w1', text: 'hi', anchor: { quote: 'lazy dog' } } },
  { method: 'PATCH', path: '/api/docs/:doc/comments/c1', body: { text: 'edit' } },
  { method: 'POST', path: '/api/docs/:doc/comments/c1/resolve', body: { resolved: true } },
  { method: 'POST', path: '/api/docs/:doc/comments/c1/reactions', body: { emoji: '👍', on: true } },
  { method: 'DELETE', path: '/api/docs/:doc/comments/c1' },
  { method: 'GET', path: '/api/docs/:doc/versions' },
  { method: 'POST', path: '/api/docs/:doc/versions', body: { name: 'w' } },
  { method: 'GET', path: '/api/docs/:doc/versions/:vid' },
  { method: 'POST', path: '/api/docs/:doc/versions/:vid/restore', body: {} },
  { method: 'GET', path: '/api/docs/:doc/suggestions' },
  { method: 'GET', path: '/api/docs/:doc/suggestions/s1/preview' },
  { method: 'POST', path: '/api/docs/:doc/suggestions/s1/accept', body: { previewHash: HASH, digest: HASH } },
  { method: 'POST', path: '/api/docs/:doc/suggestions/s1/reject', body: {} },
  { method: 'POST', path: '/api/docs/:doc/suggestions/s1/withdraw', body: {} },
  { method: 'POST', path: '/api/docs/:doc/push', body: { newText: 'x', baseHash: HASH } },
  { method: 'POST', path: '/api/docs/:doc/push', body: { newText: 'x', baseHash: HASH, suggest: true } },
];

/** The answer as `status error`: the JSON `error`, never the body. */
async function ask(row: Row, cookie: string): Promise<string> {
  const init: RequestInit = { method: row.method, headers: { 'content-type': 'application/json', origin: BASE, cookie } };
  if (row.body !== undefined) init.body = JSON.stringify(row.body);
  const response = await handleApi(new Request(`${BASE}${row.path.replace(':doc', docId).replace(':vid', versionId)}`, init), env);
  const text = await response.text();
  let named = '';
  try {
    named = String((JSON.parse(text) as { error?: unknown } | null)?.error ?? '');
  } catch {
    // Not JSON.
  }
  return `${response.status}${named ? ` ${named}` : ''}`;
}

async function signIn(user: TestUser): Promise<string> {
  ips += 1;
  const response = await handleAuthRoute(new Request(`${BASE}/api/auth/sign-in/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, 'cf-connecting-ip': `203.0.113.${ips % 250}` },
    body: JSON.stringify({ email: user.email, password: 'correct horse battery' }),
  }), env);
  if (response.status !== 200) throw new Error(`sign-in ${response.status}`);
  return response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
}

const signOut = (cookie: string) => handleAuthRoute(new Request(`${BASE}/api/auth/sign-out`, {
  method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, cookie }, body: '{}',
}), env);

/** The Worker's admission, then the caller's socket at the DocDO: the socket registers under its session. */
async function join(cookie: string): Promise<string> {
  const verdict = await authenticateParty(new Request(`${BASE}/parties/doc-d-o/${docId}`, { headers: { upgrade: 'websocket', origin: BASE, cookie } }), docId, env);
  if (!verdict.ok) throw new Error(`admission refused ${verdict.code}`);
  const client = await connect(await start(docs.get(docId)), { headers: verdict.headers });
  if (client.closed) throw new Error(`socket refused ${client.closed.code}`);
  await client.hello();
  // The registration is a waitUntil: let it land.
  for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  return verdict.headers[TRUSTED.session]!;
}

const sessionRows = async (sessionId: string) =>
  (await d1.db.prepare('SELECT COUNT(*) AS n FROM session WHERE id = ?').bind(sessionId).first<{ n: number }>())?.n ?? -1;

beforeAll(async () => {
  d1 = await migratedD1();
  env = {
    DB: d1.db, ASSETS: d1.assets, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: BASE,
    DocDO: docNs as never, PrincipalDO: principalNs as never, SearchDO: searchNs as never,
  };
  ada = await signedUpUser(env, 'ended-ada', 'Ada');
  docId = await insertDoc(d1.db, ada);
  await docs.get(docId).dobj.create({ folderId: ada.homeId, ownerId: ada.id, markdown: 'The quick brown fox jumps over the lazy dog' });
  const made = await ask({ method: 'POST', path: '/api/docs/:doc/comments', body: { id: 'c1', text: 'mine', anchor: { quote: 'brown fox' } } }, ada.cookie);
  if (!made.startsWith('201')) throw new Error(`setup comment ${made}`);
  const saved = await handleApi(new Request(`${BASE}/api/docs/${docId}/versions`, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: BASE, cookie: ada.cookie }, body: JSON.stringify({ name: 'v1' }),
  }), env);
  if (saved.status !== 201) throw new Error(`setup version ${saved.status}`);
  versionId = ((await saved.json()) as { version: { id: string } }).version.id;
}, 120_000);
afterAll(() => d1?.dispose());

describe('a session the DocDO knows has ended', () => {
  it('is answered 401 unauthenticated, never 403, by every route the DocDO re-checks inside sign-out (a title rename, accepted there, is not asked)', async () => {
    const cookie = await signIn(ada);
    const sessionId = await join(cookie);
    const answers: string[] = [];
    afterEnded = async () => {
      expect(await sessionRows(sessionId), 'the session row is still there: the Worker admits the request').toBe(1);
      for (const row of ROWS) answers.push(`${row.method} ${row.path}: ${await ask(row, cookie)}`);
    };
    expect((await signOut(cookie)).status, 'the session signs out').toBe(200);
    expect(answers, 'the window was entered and every route asked').toHaveLength(ROWS.length);
    expect(answers.filter((answer) => !answer.endsWith(': 401 unauthenticated')), 'an ended session is unauthenticated, never forbidden').toEqual([]);
  }, 300_000);
});
