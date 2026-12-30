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
  await store.absorb(SITE, ['better-auth.session_token=abc; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Path=/']);
  expect(await store.headers(SITE)).toEqual({ cookie: 'better-auth.session_token=abc; theme=dark' });
  await store.absorb(SITE, ['theme=; Max-Age=0']);
  await store.absorb(SITE, ['better-auth.session_token=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  expect(await store.headers(SITE)).toEqual({});
  await store.setBearer(SITE, 'device-token');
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
  await store.absorb(SITE, ['better-auth.session_token=live']);
  await store.setBearer(SITE, 'device-token');
  // After a restart, with the address changed in bb's settings.
  const restarted = new SessionStore(storage, ended);
  expect(await restarted.headers('https://elsewhere.example')).toEqual({});
  expect(ended).toHaveBeenCalledTimes(1);
  expect(await restarted.headers(SITE), 'dropped, not kept for the old address').toEqual({});
  expect(await restarted.describe()).toBe('signed out');
});
