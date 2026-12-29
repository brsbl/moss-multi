// A session inside a frame on another site (A§18): with MOSS_FRAME_ANCESTORS set, a framed sign-in gets its own
// SameSite=None, Secure, Partitioned cookie, which better-auth refreshes and signs out by itself; the app's own Lax
// cookie and every tab holding one stay exactly as they were, and the origin gate stays as strict.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { handleApi } from '../api/router.ts';
import { FRAME_CHECK_PATH, FRAME_HEADER } from '../host/auth-state.ts';
import { migratedD1, type TestD1 } from '../test/d1.ts';
import { crossOriginCookie } from '../worker/origin-gate.ts';
import { FRAME_CHECK_COOKIE, frameCheckResponse, framedSession } from './frame.ts';
import { resolvePrincipal } from './principal.ts';
import { handleAuthRoute } from './route.ts';

const BASE = 'http://127.0.0.1:8850';
const EMBEDDER = 'https://notes.example.com';
const PASSWORD = 'correct horse battery';

let d1: TestD1;
type Env = Parameters<typeof handleApi>[1];
let plain: Env;
let framing: Env;

beforeAll(async () => {
  d1 = await migratedD1();
  // No PrincipalDO: sign-out ends no live sockets here (auth.test.ts and the session-ended harness cover that).
  plain = { DB: d1.db, BETTER_AUTH_SECRET: 'b'.repeat(64), BETTER_AUTH_URL: BASE, DocDO: {} as never, PrincipalDO: undefined as never };
  framing = { ...plain, MOSS_FRAME_ANCESTORS: `${EMBEDDER} http://localhost:47180` };
}, 60_000);
afterAll(() => d1?.dispose());

let seq = 0;
const email = (label: string) => `mm-frame-${label}-${(seq += 1)}@example.invalid`;

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return new Request(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: BASE, 'cf-connecting-ip': `203.0.113.${(seq += 1) % 250}`, ...headers },
    body: JSON.stringify(body),
  });
}
const get = (path: string, headers: Record<string, string> = {}) => new Request(`${BASE}${path}`, { headers });
const framed = { [FRAME_HEADER]: '1' };

/** The `name=value` pairs of a response's cookies, as a browser would send them back. */
const cookieOf = (response: Response) => response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
/** Each cookie as its name and attributes, without its value. */
const shapeOf = (response: Response) => response.headers.getSetCookie().map((c) => c.replace(/=[^;]*/, '=…'));

async function signUp(env: Env, label: string, headers: Record<string, string> = {}) {
  const response = await handleAuthRoute(post('/api/auth/sign-up/email', { email: email(label), password: PASSWORD, name: 'Ada' }, headers), env);
  expect(response.status).toBe(200);
  const body = (await response.json()) as { user: { id: string } };
  return { id: body.user.id, response, cookie: cookieOf(response) };
}

const meOf = async (env: Env, cookie: string) => {
  const response = await handleApi(get('/api/me', { cookie }), env);
  return { status: response.status, id: response.status === 200 ? ((await response.json()) as { principal: { id: string } }).principal.id : null };
};

describe('the app tab', () => {
  it("keeps today's Lax cookie byte for byte, with or without frame ancestors, and ignores the frame header without them", { timeout: 30_000 }, async () => {
    const today = shapeOf((await signUp(plain, 'today')).response);
    expect(today).toEqual(['better-auth.session_token=…; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax']);
    expect(shapeOf((await signUp(plain, 'header', framed)).response), 'no ancestors: the header changes nothing').toEqual(today);
    expect(shapeOf((await signUp(framing, 'configured')).response), 'ancestors set: the app tab is unchanged').toEqual(today);
  });
});

describe('a framed session', () => {
  it('signs in with only the partitioned frame cookie, which is then the session, under the same origin gate', { timeout: 30_000 }, async () => {
    const ada = await signUp(framing, 'framed', framed);
    expect(shapeOf(ada.response)).toEqual(['moss-frame.session_token=…; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=None; Partitioned']);
    expect(await meOf(framing, ada.cookie)).toEqual({ status: 200, id: ada.id });

    const principal = await resolvePrincipal(get('/api/docs', { cookie: ada.cookie }), framing);
    expect(principal).toMatchObject({ type: 'user', id: ada.id, credential: 'cookie' });
    // The embedding page's own requests carry the cookie too, so its writes and sockets meet the gate like any site's.
    const unsafe = (origin: string) => new Request(`${BASE}/api/docs`, { method: 'POST', headers: { origin, cookie: ada.cookie } });
    const socket = (origin: string) => new Request(`${BASE}/api/workspace/ws`, { headers: { origin, upgrade: 'websocket', cookie: ada.cookie } });
    expect(crossOriginCookie(unsafe(EMBEDDER), principal, framing)).toBe(true);
    expect(crossOriginCookie(socket(EMBEDDER), principal, framing)).toBe(true);
    expect(crossOriginCookie(socket('null'), principal, framing), "an HTML block's opaque frame").toBe(true);
    expect(crossOriginCookie(unsafe(BASE), principal, framing)).toBe(false);
    expect(crossOriginCookie(socket(BASE), principal, framing)).toBe(false);
    // Without ancestors the cookie names nobody.
    expect(await meOf(plain, ada.cookie)).toEqual({ status: 401, id: null });
  });

  it('refuses a framed sign-in or sign-up that does not come from the app itself (login CSRF)', async () => {
    const signIn = await handleAuthRoute(post('/api/auth/sign-in/email', { email: email('csrf'), password: PASSWORD }, { ...framed, origin: EMBEDDER }), framing);
    expect(signIn.status).toBe(403);
    expect(signIn.headers.getSetCookie()).toEqual([]);
    const signUpAttempt = await handleAuthRoute(post('/api/auth/sign-up/email', { email: email('csrf'), password: PASSWORD, name: 'Eve' }, { ...framed, origin: 'null' }), framing);
    expect(signUpAttempt.status).toBe(403);
  });

  it("reads the app's own cookie when a browser sends both", { timeout: 30_000 }, async () => {
    const tab = await signUp(framing, 'tab');
    const frame = await signUp(framing, 'frame', framed);
    expect(await meOf(framing, `${frame.cookie}; ${tab.cookie}`)).toEqual({ status: 200, id: tab.id });
  });

  it('refreshes into the frame cookie', { timeout: 30_000 }, async () => {
    const ada = await signUp(framing, 'refresh', framed);
    // Due for better-auth's daily refresh: 5 of its 7 days left.
    await d1.db.prepare('UPDATE session SET expires_at = ? WHERE user_id = ?').bind(Date.now() + 5 * 86_400_000, ada.id).run();
    const refreshed = await handleAuthRoute(get('/api/auth/get-session', { cookie: ada.cookie }), framing);
    expect(refreshed.status).toBe(200);
    expect(shapeOf(refreshed)).toEqual(['moss-frame.session_token=…; Max-Age=604800; Path=/; HttpOnly; Secure; SameSite=None; Partitioned']);
  });

  it('signs out the frame cookie and its session', { timeout: 30_000 }, async () => {
    const ada = await signUp(framing, 'out', framed);
    const out = await handleAuthRoute(post('/api/auth/sign-out', {}, { ...framed, cookie: ada.cookie }), framing);
    expect(out.status).toBe(200);
    expect(shapeOf(out)).toContain('moss-frame.session_token=…; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned');
    expect(shapeOf(out).some((cookie) => cookie.startsWith('better-auth.'))).toBe(false);
    expect((await meOf(framing, ada.cookie)).status).toBe(401);
  });

  it("drops frame cookies on the app tab's sign-out only when ancestors are set", { timeout: 30_000 }, async () => {
    for (const [env, drops] of [[framing, true], [plain, false]] as const) {
      const ada = await signUp(env, 'tab-out');
      const out = await handleAuthRoute(post('/api/auth/sign-out', {}, { cookie: ada.cookie }), env);
      expect(out.status).toBe(200);
      expect(shapeOf(out)).toContain('better-auth.session_token=…; Max-Age=0; Path=/; HttpOnly; SameSite=Lax');
      expect(shapeOf(out).includes('moss-frame.session_token=…; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned')).toBe(drops);
    }
  });
});

describe('which session a request names', () => {
  it('is the frame only with ancestors set, by the header or by a frame cookie alone', () => {
    const headers = (init: Record<string, string>) => new Headers(init);
    expect(framedSession(headers(framed), plain)).toBe(false);
    expect(framedSession(headers({ cookie: 'moss-frame.session_token=x' }), plain)).toBe(false);
    expect(framedSession(headers(framed), framing)).toBe(true);
    expect(framedSession(headers({ cookie: 'moss-frame.session_token=x' }), framing)).toBe(true);
    expect(framedSession(headers({ cookie: '__Secure-moss-frame.session_token=x' }), framing)).toBe(true);
    expect(framedSession(headers({ cookie: 'moss-frame.session_token=x; better-auth.session_token=y' }), framing)).toBe(false);
    expect(framedSession(headers({ [FRAME_HEADER]: 'yes' }), framing)).toBe(false);
    expect(framedSession(headers({}), framing)).toBe(false);
  });
});

describe('the frame cookie check', () => {
  const check = (env: Env, cookie?: string, method = 'GET') =>
    frameCheckResponse(new Request(`${BASE}${FRAME_CHECK_PATH}`, { method, headers: cookie ? { cookie } : {} }), env);

  it('sets a short-lived partitioned probe, then says whether it came back', async () => {
    const first = check(framing);
    expect(await first.json()).toEqual({ kept: false });
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.getSetCookie()).toEqual([`${FRAME_CHECK_COOKIE}=1; Max-Age=60; Path=${FRAME_CHECK_PATH}; HttpOnly; Secure; SameSite=None; Partitioned`]);
    const second = check(framing, `${FRAME_CHECK_COOKIE}=1`);
    expect(await second.json()).toEqual({ kept: true });
    expect(second.headers.getSetCookie()).toEqual([]);
    expect(check(framing, undefined, 'POST').status).toBe(405);
  });

  it('does not exist without ancestors', async () => {
    expect(check(plain).status).toBe(404);
    expect(check(plain).headers.getSetCookie()).toEqual([]);
    expect((await handleApi(get(FRAME_CHECK_PATH), framing)).status).toBe(200);
  });
});
