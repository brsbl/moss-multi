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
/** A read the app's own page makes, as a browser marks it. */
const get = (path: string, headers: Record<string, string> = {}) => new Request(`${BASE}${path}`, { headers: { 'sec-fetch-site': 'same-origin', ...headers } });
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

  it("signs out the app's session when a browser sends both, header or not, and leaves no deleted cookie's session alive", { timeout: 30_000 }, async () => {
    const tab = await signUp(framing, 'both-tab');
    const frame = await signUp(framing, 'both-frame', framed);
    const out = await handleAuthRoute(post('/api/auth/sign-out', {}, { ...framed, cookie: `${frame.cookie}; ${tab.cookie}` }), framing);
    expect(out.status).toBe(200);
    expect(shapeOf(out)).toContain('better-auth.session_token=…; Max-Age=0; Path=/; HttpOnly; SameSite=Lax');
    expect(shapeOf(out), 'the frame cookie this context held goes too').toContain('moss-frame.session_token=…; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned');
    expect((await meOf(framing, tab.cookie)).status).toBe(401);
    expect((await meOf(framing, frame.cookie)).status, 'and so does its session').toBe(401);
    const rows = await d1.db.prepare('SELECT count(*) AS n FROM session WHERE user_id IN (?, ?)').bind(tab.id, frame.id).first<{ n: number }>();
    expect(rows?.n).toBe(0);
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
  const FRAME_COOKIE = 'moss-frame.session_token=x';
  const BOTH = 'moss-frame.session_token=x; better-auth.session_token=y';
  const request = (method: string, path: string, headers: Record<string, string>) => new Request(`${BASE}${path}`, { method, headers });
  const sameOrigin = { 'sec-fetch-site': 'same-origin' };

  it('is the frame only with ancestors set, by a frame cookie alone, or by the header on an email sign-in or sign-up', () => {
    expect(framedSession(request('POST', '/api/auth/sign-in/email', { ...framed, ...sameOrigin }), plain)).toBe(false);
    expect(framedSession(request('GET', '/api/me', { cookie: FRAME_COOKIE, ...sameOrigin }), plain)).toBe(false);
    for (const path of ['/api/auth/sign-in/email', '/api/auth/sign-up/email']) {
      expect(framedSession(request('POST', path, { ...framed, ...sameOrigin }), framing), path).toBe(true);
      expect(framedSession(request('POST', path, { ...framed, ...sameOrigin, cookie: BOTH }), framing), `${path}, both cookies`).toBe(true);
      expect(framedSession(request('POST', path, { [FRAME_HEADER]: 'yes', ...sameOrigin }), framing)).toBe(false);
    }
    expect(framedSession(request('GET', '/api/me', { cookie: FRAME_COOKIE, ...sameOrigin }), framing)).toBe(true);
    expect(framedSession(request('GET', '/api/me', { cookie: `__Secure-${FRAME_COOKIE}`, ...sameOrigin }), framing)).toBe(true);
    expect(framedSession(request('GET', '/api/me', { cookie: BOTH, ...sameOrigin }), framing)).toBe(false);
    expect(framedSession(request('GET', '/api/me', sameOrigin), framing)).toBe(false);
  });

  it("lets the header decide nothing but a sign-in: elsewhere the app's own cookie wins, sign-out included", () => {
    expect(framedSession(request('POST', '/api/auth/sign-out', { ...framed, ...sameOrigin, cookie: BOTH }), framing)).toBe(false);
    expect(framedSession(request('POST', '/api/auth/sign-out', { ...framed, ...sameOrigin, cookie: FRAME_COOKIE }), framing)).toBe(true);
    expect(framedSession(request('GET', '/api/me', { ...framed, ...sameOrigin, cookie: BOTH }), framing)).toBe(false);
    expect(framedSession(request('GET', '/api/auth/get-session', { ...framed, ...sameOrigin }), framing)).toBe(false);
    expect(framedSession(request('POST', '/api/auth/sign-in/social', { ...framed, ...sameOrigin }), framing)).toBe(false);
  });

  it("uses the frame cookie only for the app's own requests and page loads into the frame (fetch metadata)", () => {
    const frameGet = (path: string, headers: Record<string, string>) => framedSession(request('GET', path, { cookie: FRAME_COOKIE, ...headers }), framing);
    expect(frameGet('/api/docs/d1/assets/a.png', { 'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'no-cors' })).toBe(true);
    expect(frameGet('/d/d1', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }), 'the frame loading, or reloading').toBe(true);
    // An HTML block, a page embedded in a note, or (in Firefox) the embedding page itself.
    expect(frameGet('/api/docs/d1/assets/a.png', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' })).toBe(false);
    expect(frameGet('/api/workspace', { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'cors' })).toBe(false);
    expect(frameGet('/api/auth/device', { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' }), 'a navigation into /api').toBe(false);
    expect(frameGet('/api/workspace', {}), 'no fetch metadata').toBe(false);
    // A socket from the app's page names its Origin, as the gate requires.
    expect(frameGet('/api/workspace/ws', { origin: BASE, upgrade: 'websocket' })).toBe(true);
    expect(frameGet('/api/workspace/ws', { origin: 'null', upgrade: 'websocket' })).toBe(false);
  });

  it('gives a blind read from another page no session at all', { timeout: 30_000 }, async () => {
    const ada = await signUp(framing, 'blind', framed);
    expect(await meOf(framing, ada.cookie)).toEqual({ status: 200, id: ada.id });
    const blind = await handleApi(new Request(`${BASE}/api/me`, { headers: { cookie: ada.cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } }), framing);
    expect(blind.status).toBe(401);
    const device = await handleAuthRoute(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie: ada.cookie, 'sec-fetch-site': 'cross-site' } }), framing);
    expect(await device.json(), "better-auth's own routes see no session either").toBeNull();
  });
});

describe('the frame cookie check', () => {
  const check = (env: Env, cookie?: string, method = 'GET') =>
    frameCheckResponse(new Request(`${BASE}${FRAME_CHECK_PATH}`, { method, headers: { 'sec-fetch-site': 'same-origin', ...(cookie ? { cookie } : {}) } }), env);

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

  it("sets no probe for another page's blind read", async () => {
    const blind = frameCheckResponse(new Request(`${BASE}${FRAME_CHECK_PATH}`, { headers: { 'sec-fetch-site': 'cross-site' } }), framing);
    expect(await blind.json()).toEqual({ kept: false });
    expect(blind.headers.getSetCookie()).toEqual([]);
    const unmarked = frameCheckResponse(new Request(`${BASE}${FRAME_CHECK_PATH}`), framing);
    expect(unmarked.headers.getSetCookie(), 'nor for a browser that sends no fetch metadata').toEqual([]);
  });

  it('does not exist without ancestors', async () => {
    expect(check(plain).status).toBe(404);
    expect(check(plain).headers.getSetCookie()).toEqual([]);
    expect((await handleApi(get(FRAME_CHECK_PATH), framing)).status).toBe(200);
  });
});

describe('session revocation', () => {
  // better-auth's revoke routes and change-password delete sessions without ending their sockets (A§7); no UI calls them.
  it('has no route that ends a session other than sign-out', { timeout: 30_000 }, async () => {
    for (const env of [plain, framing]) {
      const ada = await signUp(env, 'revoke');
      for (const path of ['/api/auth/revoke-session', '/api/auth/revoke-sessions', '/api/auth/revoke-other-sessions', '/api/auth/change-password']) {
        const response = await handleAuthRoute(post(path, { token: 'x', currentPassword: PASSWORD, newPassword: `${PASSWORD}!`, revokeOtherSessions: true }, { cookie: ada.cookie }), env);
        expect(response.status, path).toBe(404);
      }
      expect(await meOf(env, ada.cookie)).toEqual({ status: 200, id: ada.id });
    }
  });
});
