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
  // Nothing the session reads stays in the browser's cache, a note's pictures included.
  headers.set('cache-control', 'no-store');
  headers.delete('expires');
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

/** The most an auth answer may be: they are small, and each is read whole to take its tokens out. */
export const AUTH_ANSWER_BYTES = 1024 * 1024;
/** A request to the site is given up once neither side has moved a byte for this long, so a slow upload or download
 * of a large picture keeps going while it moves. */
export const IDLE_MS = 60_000;

/** Aborts `controller` once `touch` hasn't been called for `ms`. */
function idle(controller: AbortController, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(() => controller.abort(new Error('idle')), ms);
    (timer as { unref?: () => void }).unref?.();
  };
  touch();
  return { touch, done: () => clearTimeout(timer) };
}

/** `body` passed on as it is, each chunk counting as movement. `end` runs once however it stops: it ends, fails, or
 * whoever reads it cancels, which also runs `cancel`. */
function moving(body: ReadableStream<Uint8Array>, touch: () => void, end: () => void, cancel: () => void = () => undefined): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  let ended = false;
  const finish = () => {
    if (ended) return;
    ended = true;
    end();
  };
  return new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish();
          out.close();
          return;
        }
        touch();
        out.enqueue(value);
      } catch (error) {
        finish();
        out.error(error);
      }
    },
    async cancel(reason) {
      finish();
      cancel();
      await reader.cancel(reason).catch(() => undefined);
    },
  });
}

/** The whole of `body` as text, or null past `limit` bytes. */
async function readCapped(body: ReadableStream<Uint8Array> | null, limit: number): Promise<string | null> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export interface ForwardDeps {
  site: string;
  /** This plugin's routes on bb, for redirects: /api/v1/plugins/moss-next/http. */
  base: string;
  session: SessionStore;
  log: (message: string) => void;
  fetch?: typeof fetch;
  idleMs?: number;
}

export async function forward(request: Request, inner: string, deps: ForwardDeps): Promise<Response> {
  const method = request.method.toUpperCase();
  const pathname = inner.split('?', 1)[0];
  const controller = new AbortController();
  // The page gave up on it (a read it no longer needs, a download it left): so does the request to the site.
  const gaveUp = () => controller.abort(new Error('canceled'));
  if (request.signal.aborted) gaveUp();
  else request.signal.addEventListener('abort', gaveUp, { once: true });
  const timer = idle(controller, deps.idleMs ?? IDLE_MS);
  const hold = await deps.session.open(deps.site);
  let upstream: Response;
  try {
    upstream = await (deps.fetch ?? fetch)(deps.site + inner, {
      method,
      headers: upstreamHeaders(request.headers, deps.site, hold.headers),
      body: method === 'GET' || method === 'HEAD' || !request.body ? undefined : moving(request.body, timer.touch, () => undefined),
      redirect: 'manual',
      duplex: 'half',
      signal: controller.signal,
    } as RequestInit);
  } catch (error) {
    timer.done();
    // Only the route and the kind of failure: the query can carry a share token, and the session is never logged.
    const kind = controller.signal.aborted ? 'timed out' : error instanceof Error ? error.name : 'error';
    deps.log(`moss site did not answer: ${method} ${pathname} (${kind})`);
    return json({ error: 'moss-unreachable' }, 502);
  }
  timer.touch();
  await hold.absorb(upstream.headers.getSetCookie?.() ?? []);
  if (pathname === SIGN_OUT && upstream.ok) await hold.end();
  if (upstream.status >= 500) deps.log(`moss site answered ${upstream.status}: ${method} ${pathname}`);
  const headers = downstreamHeaders(upstream.headers, deps.site, deps.base);
  const hasBody = !NO_BODY.has(upstream.status) && method !== 'HEAD';
  if (pathname.startsWith('/api/auth/')) {
    // Auth answers are read whole, at most AUTH_ANSWER_BYTES, so their tokens can be taken out.
    const text = hasBody ? await readCapped(upstream.body, AUTH_ANSWER_BYTES).catch(() => null) : '';
    timer.done();
    if (text === null) {
      deps.log(`moss site answer too large or cut off: ${method} ${pathname}`);
      return json({ error: 'moss-unreachable' }, 502);
    }
    // A device sign-in's token is the session: it stays here, and the page hears only that it worked.
    if (pathname === DEVICE_TOKEN && upstream.ok) {
      let token: unknown;
      try {
        token = (JSON.parse(text) as { access_token?: unknown }).access_token;
      } catch {
        token = undefined;
      }
      if (typeof token !== 'string') return json({ error: 'device-sign-in-failed' }, 502);
      await hold.setBearer(token);
      return json({ signedIn: true }, 200);
    }
    let body = text;
    try {
      body = JSON.stringify(withoutTokens(JSON.parse(text)));
    } catch {
      // not JSON
    }
    headers.delete('content-length');
    return new Response(hasBody ? body : null, { status: upstream.status, statusText: upstream.statusText, headers });
  }
  if (!hasBody || !upstream.body) {
    timer.done();
    return new Response(null, { status: upstream.status, statusText: upstream.statusText, headers });
  }
  return new Response(moving(upstream.body, timer.touch, timer.done, gaveUp), { status: upstream.status, statusText: upstream.statusText, headers });
}
