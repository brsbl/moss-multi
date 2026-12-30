// GET /api/me/device-key (A§10.6): the key a signed-in person's tabs seal the edits they keep on the device with, so
// what one browser keeps for her can be read only with her session. Derived, never stored: HKDF-SHA256 over the auth
// secret, salted for this use, with her user id as the info, so each account's key differs and none reveals the secret.
import { DEVICE_KEY_PATH } from '@moss-multi/protocol/unsent';
import { bytesToBase64 } from '@moss-multi/protocol/sync';
import type { AuthEnv } from '../auth/auth.ts';
import { resolvePrincipal } from '../auth/principal.ts';
import { appOrigin } from '../worker/origin-gate.ts';
import { json } from '../worker/route.ts';

export { DEVICE_KEY_PATH };

const NO_STORE = { 'cache-control': 'no-store' };
const SALT = new TextEncoder().encode('moss-multi unsent edits v1');

export async function deviceKeyFor(secret: string, userId: string): Promise<string> {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: SALT, info: new TextEncoder().encode(userId) }, base, 256);
  return bytesToBase64(new Uint8Array(bits));
}

/** The browser says another page asked: an Origin not the app's, or Sec-Fetch-Site other than same-origin. */
function otherSite(request: Request, env: AuthEnv): boolean {
  const origin = request.headers.get('origin');
  const site = request.headers.get('sec-fetch-site');
  return (origin !== null && origin !== appOrigin(env)) || (site !== null && site !== 'same-origin');
}

export async function deviceKey(request: Request, env: AuthEnv): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, { allow: 'GET' });
  const principal = await resolvePrincipal(request, env);
  // People only: an agent or a share link keeps nothing on a device.
  if (!principal || principal.type !== 'user') return json({ error: 'unauthenticated' }, 401, NO_STORE);
  // A key is a secret, not a read: only the app's own pages ask for it, whatever CORS would let another page see.
  if (otherSite(request, env)) return json({ error: 'forbidden', message: 'Cross-origin request refused' }, 403, NO_STORE);
  const secret = env.BETTER_AUTH_SECRET;
  if (!secret) return json({ error: 'unavailable' }, 503, NO_STORE);
  return json({ key: await deviceKeyFor(secret, principal.id) }, 200, NO_STORE);
}
