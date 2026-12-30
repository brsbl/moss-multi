// The app's API calls, forwarded to the Moss site with the session the plugin holds. Only named request headers go
// up; the session, bb's cookies and the page key never do, and the site's cookies never come back. Every answer is
// sandboxed, so nothing the site returns can run on bb's address, and an error says only that the site did not answer.
import { PAGE_KEY_HEADER, ROUTES } from './constants.ts';
import { API_PATH } from './guard.ts';
import type { SessionStore } from './session.ts';

const PASS_UP = new Set(['accept', 'accept-language', 'content-type', 'content-length', 'cache-control', 'if-none-match', 'if-modified-since', 'range']);
const KEEP_DOWN = /^(?:content-type|content-disposition|content-range|accept-ranges|cache-control|etag|last-modified|expires|retry-after|vary|x-moss-[a-z0-9-]+|x-(?:tsr|tss)-[a-z0-9-]+|allow)$/;
/** The app's own headers, and the server-function framework's (TanStack Start marks its calls with x-tsr-*). */
const APP_HEADER = /^x-(?:moss|tsr|tss)-[a-z0-9-]+$/;
const NO_BODY = new Set([101, 204, 205, 304]);

const DEVICE_TOKEN = '/api/auth/device/token';
const SIGN_OUT = '/api/auth/sign-out';

/** The headers sent to the site: the named ones and the app's own x-moss-*, then the session. */
export function upstreamHeaders(incoming: Headers, site: string, session: Record<string, string>): Headers {
  const headers = new Headers();
  incoming.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === PAGE_KEY_HEADER) return;
    if (PASS_UP.has(lower) || APP_HEADER.test(lower)) headers.set(lower, value);
  });
  // To the site, the page is its own app.
  headers.set('origin', site);
  for (const [name, value] of Object.entries(session)) headers.set(name, value);
  return headers;
}

/** The headers sent back: content and caching, the site's x-moss-*, a redirect kept on the plugin, and a sandbox. */
export function downstreamHeaders(upstream: Headers, site: string, base: string): Headers {
  const headers = new Headers();
  upstream.forEach((value, name) => {
    if (KEEP_DOWN.test(name.toLowerCase())) headers.set(name, value);
  });
  const location = upstream.get('location');
  if (location) {
    try {
      const to = new URL(location, site);
      if (to.origin === site) {
        const route = API_PATH.test(to.pathname) ? ROUTES.api : ROUTES.page;
        headers.set('location', `${base}${route}?p=${encodeURIComponent(to.pathname + to.search)}`);
      }
    } catch {
      // an unreadable redirect is dropped
    }
  }
  headers.set('content-security-policy', "sandbox; default-src 'none'; frame-ancestors 'none'");
  headers.set('x-content-type-options', 'nosniff');
  if (!headers.has('cache-control')) headers.set('cache-control', 'no-store');
  return headers;
}

/** Fields of an auth answer that are the session or a key to it. better-auth puts the session token in the body of a
 * sign-in and of a session read; the page needs neither, since the session stays here. */
const TOKEN_FIELD = /^(?:token|access_token|refresh_token|id_token|sessionToken)$/i;

export function withoutTokens(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutTokens);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).filter(([name]) => !TOKEN_FIELD.test(name)).map(([name, inner]) => [name, withoutTokens(inner)]));
}

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });

export interface ForwardDeps {
  site: string;
  /** This plugin's routes on bb, for redirects: /api/v1/plugins/moss-next/http. */
  base: string;
  session: SessionStore;
  log: (message: string) => void;
  fetch?: typeof fetch;
}

export async function forward(request: Request, inner: string, deps: ForwardDeps): Promise<Response> {
  const method = request.method.toUpperCase();
  const pathname = inner.replace(/\?.*$/, '');
  let upstream: Response;
  try {
    upstream = await (deps.fetch ?? fetch)(deps.site + inner, {
      method,
      headers: upstreamHeaders(request.headers, deps.site, await deps.session.headers()),
      body: method === 'GET' || method === 'HEAD' ? undefined : request.body,
      redirect: 'manual',
      duplex: 'half',
    } as RequestInit);
  } catch (error) {
    // Only the route and the kind of failure: the query can carry a share token, and the session is never logged.
    deps.log(`moss site did not answer: ${method} ${pathname} (${error instanceof Error ? error.name : 'error'})`);
    return json({ error: 'moss-unreachable' }, 502);
  }
  await deps.session.absorb(upstream.headers.getSetCookie?.() ?? []);
  if (pathname === SIGN_OUT && upstream.ok) await deps.session.clear();
  // A device sign-in's token is the session: it stays here, and the page hears only that it worked.
  if (pathname === DEVICE_TOKEN && upstream.ok) {
    const body = (await upstream.json().catch(() => null)) as { access_token?: unknown } | null;
    if (typeof body?.access_token !== 'string') return json({ error: 'device-sign-in-failed' }, 502);
    await deps.session.setBearer(body.access_token);
    return json({ signedIn: true }, 200);
  }
  if (upstream.status >= 500) deps.log(`moss site answered ${upstream.status}: ${method} ${pathname}`);
  const headers = downstreamHeaders(upstream.headers, deps.site, deps.base);
  if (pathname.startsWith('/api/auth/') && !NO_BODY.has(upstream.status) && method !== 'HEAD') {
    // Auth answers are small; anything that is not JSON is passed on as text, with no token field to carry.
    const text = await upstream.text();
    let body = text;
    try {
      body = JSON.stringify(withoutTokens(JSON.parse(text)));
    } catch {
      // not JSON
    }
    headers.delete('content-length');
    return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
  }
  const body = NO_BODY.has(upstream.status) || method === 'HEAD' ? null : upstream.body;
  return new Response(body, { status: upstream.status, statusText: upstream.statusText, headers });
}
