import { expect, it, vi } from 'vitest';
import type { PluginKvStorage } from './sdk.ts';
import { SessionStore } from './session.ts';

const kv = (): PluginKvStorage => {
  const data = new Map<string, unknown>();
  return { get: async <T>(k: string) => structuredClone(data.get(k)) as T | undefined, set: async (k, v) => void data.set(k, structuredClone(v)), delete: async (k) => void data.delete(k) };
};
const SITE = 'https://moss.example';

it('keeps the site\'s cookies as a browser would and sends them on, and a sign-out clears them', async () => {
  const store = new SessionStore(kv());
  await (await store.open(SITE)).absorb(['better-auth.session_token=abc; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Path=/']);
  expect(await store.headers(SITE)).toEqual({ cookie: 'better-auth.session_token=abc; theme=dark' });
  await (await store.open(SITE)).absorb(['theme=; Max-Age=0']);
  await (await store.open(SITE)).absorb(['better-auth.session_token=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  expect(await store.headers(SITE)).toEqual({});
  await (await store.open(SITE)).setBearer('device-token');
  expect(await store.headers(SITE)).toEqual({ authorization: 'Bearer device-token' });
  expect(await store.describe()).toBe('device session');
  await store.clear();
  expect(await store.headers(SITE)).toEqual({});
  expect(await store.describe()).toBe('signed out');
});

it('never sends a session to another site: a changed address drops it, and every page key with it', async () => {
  const storage = kv();
  const ended = vi.fn(async () => undefined);
  const store = new SessionStore(storage, ended);
  await (await store.open(SITE)).absorb(['better-auth.session_token=live']);
  await (await store.open(SITE)).setBearer('device-token');
  // After a restart, with the address changed in bb's settings.
  const restarted = new SessionStore(storage, ended);
  expect(await restarted.headers('https://elsewhere.example')).toEqual({});
  expect(ended).toHaveBeenCalledTimes(1);
  expect(await restarted.headers(SITE), 'dropped, not kept for the old address').toEqual({});
  expect(await restarted.describe()).toBe('signed out');
});

it('changes only the session a request carried: a late answer from a site since left, or a session since dropped, changes nothing', async () => {
  const store = new SessionStore(kv());
  const ELSEWHERE = 'https://elsewhere.example';
  // A request to the first site is under way when the address changes and she signs in on the new one.
  const first = await store.open(SITE);
  const second = await store.open(ELSEWHERE);
  await second.absorb(['better-auth.session_token=new']);
  await first.absorb(['better-auth.session_token=old']);
  await first.setBearer('old-device');
  await first.end();
  expect(await store.headers(ELSEWHERE), 'the new session stands').toEqual({ cookie: 'better-auth.session_token=new' });
  // Back to the first address: a request of the session dropped on the way out still changes nothing.
  const back = await store.open(SITE);
  await back.absorb(['better-auth.session_token=again']);
  await first.absorb(['better-auth.session_token=old']);
  await first.end();
  expect(await store.headers(SITE)).toEqual({ cookie: 'better-auth.session_token=again' });
});

it('two first reads at once share one, so neither loses what the other set', async () => {
  const storage = kv();
  const store = new SessionStore(storage);
  const [a, b] = await Promise.all([store.open(SITE), store.open(SITE)]);
  await a.absorb(['one=1']);
  await b.absorb(['two=2']);
  expect(await new SessionStore(storage).headers(SITE)).toEqual({ cookie: 'one=1; two=2' });
});
