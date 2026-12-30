import { expect, it } from 'vitest';
import type { PluginKvStorage } from './sdk.ts';
import { SessionStore } from './session.ts';

const kv = (): PluginKvStorage => {
  const data = new Map<string, unknown>();
  return { get: async <T>(k: string) => data.get(k) as T | undefined, set: async (k, v) => void data.set(k, structuredClone(v)), delete: async (k) => void data.delete(k) };
};

it('keeps the site\'s cookies as a browser would and sends them on, and a sign-out clears them', async () => {
  const store = new SessionStore(kv());
  await store.absorb(['better-auth.session_token=abc; Path=/; HttpOnly; SameSite=Lax', 'theme=dark; Path=/']);
  expect(await store.headers()).toEqual({ cookie: 'better-auth.session_token=abc; theme=dark' });
  await store.absorb(['theme=; Max-Age=0']);
  await store.absorb(['better-auth.session_token=old; Expires=Thu, 01 Jan 1970 00:00:00 GMT']);
  expect(await store.headers()).toEqual({});
  await store.setBearer('device-token');
  expect(await store.headers()).toEqual({ authorization: 'Bearer device-token' });
  expect(await store.describe()).toBe('device session');
  await store.clear();
  expect(await store.headers()).toEqual({});
  expect(await store.describe()).toBe('signed out');
});
