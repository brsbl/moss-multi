// Sessions inside a frame on another site (A§18). The app's own session cookie is SameSite=Lax, which a browser never
// sends to a cross-site frame. With MOSS_FRAME_ANCESTORS set, a page in such a frame gets a second, separate session
// cookie instead: its own name (`moss-frame.*`), SameSite=None, Secure and Partitioned, so the browser keeps it only
// under the top-level site that framed the app. The Lax cookie, and every tab that holds one, is never touched.
// better-auth is built per request (auth.ts), so a framed request simply builds it with the frame cookie's name and
// attributes, and better-auth signs in, refreshes and signs out that cookie by itself.
import type { AppEnv } from '../env.ts';
import { FRAME_CHECK_PATH, FRAME_HEADER } from '../host/auth-state.ts';
import { frameAncestors } from './config.ts';
import { appOrigin } from '../worker/origin-gate.ts';

/** better-auth's cookie prefix for a framed session; the app's own stays better-auth's default. */
export const FRAME_COOKIE_PREFIX = 'moss-frame';
const APP_COOKIE_PREFIX = 'better-auth';
/** The probe cookie /api/frame-check sets and then looks for. */
export const FRAME_CHECK_COOKIE = 'moss-frame-check';

/** The better-auth `advanced` options for a framed session's cookies. */
export const FRAME_COOKIES = {
  cookiePrefix: FRAME_COOKIE_PREFIX,
  defaultCookieAttributes: { sameSite: 'none', secure: true, partitioned: true },
} as const;

type FrameEnv = Pick<AppEnv, 'MOSS_FRAME_ANCESTORS' | 'BETTER_AUTH_URL'>;
type FrameRequest = Pick<Request, 'method' | 'url' | 'headers'>;

/** The only requests the `moss-frame` header marks: the card's own sign-in and sign-up. */
const FRAME_SIGN_IN_PATHS = new Set(['/api/auth/sign-in/email', '/api/auth/sign-up/email']);

function cookieNames(header: string | null): Set<string> {
  return new Set((header ?? '').split(';').map((pair) => pair.split('=')[0].trim()).filter(Boolean));
}

const holdsSession = (names: Set<string>, prefix: string) =>
  names.has(`${prefix}.session_token`) || names.has(`__Secure-${prefix}.session_token`);

/**
 * Whether a request comes from the app's own page, or is a page load (into the frame, or a reload of it). The frame
 * cookie is SameSite=None, so inside the partition other pages' blind requests carry it too: an HTML block, a page
 * embedded in a note, and in Firefox the embedding page itself. Those get no session from it. Every browser that keeps
 * a partitioned cookie sends fetch metadata (Sec-Fetch-Site: Chrome 76, Firefox 90, Safari 16.4); a socket also names
 * its Origin, which the origin gate requires anyway.
 */
function fromTheApp(request: FrameRequest, env: FrameEnv): boolean {
  const { headers } = request;
  if (headers.get('sec-fetch-site') === 'same-origin') return true;
  if (headers.get('origin') === appOrigin(env)) return true;
  return headers.get('sec-fetch-mode') === 'navigate' && !new URL(request.url).pathname.startsWith('/api/');
}

/**
 * Whether this request's session is the frame's. Only with frame ancestors configured, and only for the app's own
 * requests (fromTheApp): the card's email sign-in or sign-up, which the framed page marks with the `moss-frame` header
 * (a custom header, so no other site can send it without a CORS preflight the app never answers), or any request that
 * carries a frame session cookie and no app session cookie. Everywhere else, sign-out included, a browser that sends
 * both cookies is read by the app's own.
 */
export function framedSession(request: FrameRequest, env: FrameEnv): boolean {
  if (frameAncestors(env).length === 0 || !fromTheApp(request, env)) return false;
  if (request.method === 'POST' && request.headers.get(FRAME_HEADER) === '1' && FRAME_SIGN_IN_PATHS.has(new URL(request.url).pathname)) return true;
  const names = cookieNames(request.headers.get('cookie'));
  return holdsSession(names, FRAME_COOKIE_PREFIX) && !holdsSession(names, APP_COOKIE_PREFIX);
}

/** Whether the request carries a frame session cookie at all. */
export const holdsFrameCookie = (request: FrameRequest): boolean => holdsSession(cookieNames(request.headers.get('cookie')), FRAME_COOKIE_PREFIX);

/**
 * Deletions of every frame session cookie, for a sign-out by the app's own cookie. A browser that ignores Partitioned
 * but allows third-party cookies would otherwise keep a frame session that the app's tab then reads as its own.
 */
export function frameCookieDeletions(env: Pick<AppEnv, 'BETTER_AUTH_URL'>): string[] {
  const secure = (env.BETTER_AUTH_URL ?? '').startsWith('https://') ? '__Secure-' : '';
  return ['session_token', 'session_data', 'dont_remember'].map(
    (name) => `${secure}${FRAME_COOKIE_PREFIX}.${name}=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=None; Partitioned`,
  );
}

/**
 * GET /api/frame-check: whether this browser keeps a partitioned cookie in this context. The framed login card asks
 * twice; the first answer sets the probe cookie, the second says whether it came back. A browser that blocks it
 * (an older Safari), or sends no fetch metadata, gets a way to open the app in its own tab instead of a sign-in that
 * cannot stick.
 */
export function frameCheckResponse(request: Request, env: FrameEnv): Response {
  const headers: Record<string, string> = { 'content-type': 'application/json', 'cache-control': 'no-store' };
  if (frameAncestors(env).length === 0) return new Response(JSON.stringify({ error: 'not-found' }), { status: 404, headers });
  if (request.method !== 'GET') return new Response(JSON.stringify({ error: 'method-not-allowed' }), { status: 405, headers: { ...headers, allow: 'GET' } });
  // Another page's blind read sets nothing, and its answer is no.
  if (request.headers.get('sec-fetch-site') !== 'same-origin') return new Response(JSON.stringify({ kept: false }), { status: 200, headers });
  const kept = cookieNames(request.headers.get('cookie')).has(FRAME_CHECK_COOKIE);
  const response = new Response(JSON.stringify({ kept }), { status: 200, headers });
  if (!kept) {
    response.headers.append('set-cookie', `${FRAME_CHECK_COOKIE}=1; Max-Age=60; Path=${FRAME_CHECK_PATH}; HttpOnly; Secure; SameSite=None; Partitioned`);
  }
  return response;
}
