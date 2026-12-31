// A person's experiment switches (api/experiments.ts): off until set, one set per person whichever app they use, a
// change heard by their other tabs, and only the person themself can read or set them.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EXPERIMENTS_MAX } from '@moss-multi/protocol/experiments';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { agentKey, BASE, SECRET, signedUpUser, type AuthTestEnv, type TestUser } from '../test/principals.ts';
import { handleApi } from './router.ts';

const published = new Map<string, { type: string }[]>();
const PrincipalDO = {
  idFromName: (name: string) => ({ name, toString: () => name }),
  get: (id: { name: string }) => ({
    setName: async () => undefined,
    publish: async (event: { type: string }) => { published.set(id.name, [...(published.get(id.name) ?? []), event]); },
  }),
};

let d1: TestD1;
let env: AuthTestEnv & Parameters<typeof handleApi>[1];
let ada: TestUser;
let ben: TestUser;

beforeAll(async () => {
  d1 = await migratedD1();
  env = { DB: d1.db, BETTER_AUTH_SECRET: SECRET, BETTER_AUTH_URL: BASE, DocDO: {} as never, PrincipalDO: PrincipalDO as never };
  ada = await signedUpUser(env, 'experiments-ada');
  ben = await signedUpUser(env, 'experiments-ben', 'Ben');
}, 60_000);
afterAll(() => d1?.dispose());
beforeEach(() => published.clear());

const call = (headers: Record<string, string>, method: string, path: string, body?: unknown) =>
  handleApi(new Request(`${BASE}${path}`, {
    method,
    headers: { origin: BASE, 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env);
const as = (user: TestUser) => ({ cookie: user.cookie });
const list = async (user: TestUser) => ((await (await call(as(user), 'GET', '/api/experiments')).json()) as { experiments: Record<string, boolean> }).experiments;

describe('/api/experiments', () => {
  it('starts with nothing on, and keeps each switch a person sets, for them alone', async () => {
    expect(await list(ada)).toEqual({});
    const on = await call(as(ada), 'PUT', '/api/experiments/sheet-page', { on: true });
    expect(on.status).toBe(200);
    expect(await on.json()).toEqual({ experiments: { 'sheet-page': true } });
    expect((await call(as(ada), 'PUT', '/api/experiments/picture-areas', { on: true })).status).toBe(200);
    expect((await call(as(ada), 'PUT', '/api/experiments/sheet-page', { on: false })).status).toBe(200);
    expect(await list(ada), 'off removes the switch').toEqual({ 'picture-areas': true });
    expect(await list(ben), 'another person’s switches are their own').toEqual({});
  });

  it('tells the person’s other tabs over the workspace channel', async () => {
    await call(as(ben), 'PUT', '/api/experiments/sheet-page', { on: true });
    await vi.waitFor(() => expect(published.get(ben.id)).toEqual([{ type: 'experiments' }]));
    expect(published.has(ada.id)).toBe(false);
  });

  it('two switches set at once both land', async () => {
    const user = await signedUpUser(env, 'experiments-race');
    await Promise.all(['one', 'two', 'three'].map((id) => call(as(user), 'PUT', `/api/experiments/${id}`, { on: true })));
    expect(await list(user)).toEqual({ one: true, two: true, three: true });
  });

  it('keeps an id this build does not know, and refuses a malformed one or a body without on', async () => {
    const user = await signedUpUser(env, 'experiments-bad');
    expect((await call(as(user), 'PUT', '/api/experiments/from-a-newer-build', { on: true })).status).toBe(200);
    expect((await call(as(user), 'PUT', '/api/experiments/Not%20One', { on: true })).status).toBe(400);
    expect((await call(as(user), 'PUT', '/api/experiments/%E0%A4', { on: true })).status, 'a badly encoded id').toBe(400);
    expect((await call(as(user), 'PUT', `/api/experiments/${'a'.repeat(41)}`, { on: true })).status).toBe(400);
    expect((await call(as(user), 'PUT', '/api/experiments/sheet-page', { on: 'yes' })).status).toBe(400);
    expect((await call(as(user), 'PUT', '/api/experiments/sheet-page', {})).status).toBe(400);
    expect(await list(user)).toEqual({ 'from-a-newer-build': true });
  });

  it('holds at most EXPERIMENTS_MAX switches; turning one off frees its place', async () => {
    const user = await signedUpUser(env, 'experiments-cap');
    for (let i = 0; i < EXPERIMENTS_MAX; i += 1) expect((await call(as(user), 'PUT', `/api/experiments/x${i}`, { on: true })).status).toBe(200);
    const over = await call(as(user), 'PUT', '/api/experiments/one-more', { on: true });
    expect(over.status).toBe(409);
    expect(((await over.json()) as { message?: string }).message).toMatch(/too many/);
    expect((await call(as(user), 'PUT', '/api/experiments/x0', { on: false })).status).toBe(200);
    expect(Object.keys(await list(user))).toHaveLength(EXPERIMENTS_MAX - 1);
    expect((await call(as(user), 'PUT', '/api/experiments/one-more', { on: true })).status).toBe(200);
    expect((await call(as(user), 'PUT', '/api/experiments/x1', { on: true })).status, 'one already on still changes').toBe(200);
  });

  it('refuses no session, an agent key and other methods', async () => {
    expect((await call({}, 'GET', '/api/experiments')).status).toBe(401);
    expect((await call({}, 'PUT', '/api/experiments/sheet-page', { on: true })).status).toBe(401);
    const key = await agentKey(d1.db, ada);
    expect((await call({ authorization: `Bearer ${key}` }, 'GET', '/api/experiments')).status).toBe(403);
    expect((await call({ authorization: `Bearer ${key}` }, 'PUT', '/api/experiments/sheet-page', { on: false })).status).toBe(403);
    expect((await call(as(ada), 'POST', '/api/experiments')).status).toBe(405);
    expect((await call(as(ada), 'DELETE', '/api/experiments/sheet-page')).status).toBe(405);
  });
});
