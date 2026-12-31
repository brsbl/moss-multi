import { describe, expect, it, vi } from 'vitest';
import { AUTH_ANSWER_BYTES, downstreamHeaders, forward, upstreamHeaders, withoutTokens } from './forward.ts';
import type { PluginKvStorage } from './sdk.ts';
import { SessionStore } from './session.ts';

const SITE = 'https://moss.example';
const BASE = '/api/v1/plugins/moss-next/http';

const kv = (): PluginKvStorage => {
  const data = new Map<string, unknown>();
  return { get: async <T>(k: string) => data.get(k) as T | undefined, set: async (k, v) => void data.set(k, structuredClone(v)), delete: async (k) => void data.delete(k) };
};

describe('upstreamHeaders', () => {
  it('sends the plugin\'s session, never what the page or bb sent', () => {
    const sent = upstreamHeaders(new Headers({
      cookie: 'bb_session=bb-secret; better-auth.session_token=forged',
      authorization: 'Bearer forged',
      'x-moss-next-page': 'page-key',
      'x-moss-client-protocol': '2',
      'x-tsr-serverfn': 'true',
      'content-type': 'application/json',
      'x-forwarded-for': '10.0.0.1',
    }), SITE, { cookie: 'better-auth.session_token=real' });
    expect(Object.fromEntries(sent)).toEqual({
      cookie: 'better-auth.session_token=real',
      'content-type': 'application/json',
      origin: SITE,
      'x-moss-client-protocol': '2',
      'x-tsr-serverfn': 'true',
    });
  });
});

describe('downstreamHeaders', () => {
  it('keeps the site\'s cookies and session headers off bb\'s address, and sandboxes every answer', () => {
    const back = downstreamHeaders(new Headers({
      'set-cookie': 'better-auth.session_token=abc; Path=/',
      'set-auth-token': 'abc',
      'content-type': 'application/json',
      'x-moss-build': 'b',
      'access-control-allow-origin': '*',
    }), SITE, BASE);
    expect(back.get('set-cookie')).toBeNull();
    expect(back.get('set-auth-token')).toBeNull();
    expect(back.get('access-control-allow-origin')).toBeNull();
    expect(back.get('x-moss-build')).toBe('b');
    expect(back.get('content-security-policy')).toMatch(/^sandbox; default-src 'none'/);
    expect(back.get('x-content-type-options')).toBe('nosniff');
  });
  it('keeps nothing the session read in the browser cache, a picture the site lets cache included', () => {
    const back = downstreamHeaders(new Headers({ 'content-type': 'image/png', 'cache-control': 'public, max-age=31536000, immutable', expires: 'Fri, 01 Jan 2100 00:00:00 GMT' }), SITE, BASE);
    expect(back.get('cache-control')).toBe('no-store');
    expect(back.get('expires')).toBeNull();
  });
  it('keeps a redirect on the plugin, and drops one to anywhere else', () => {
    expect(downstreamHeaders(new Headers({ location: '/login?next=%2F' }), SITE, BASE).get('location')).toBe(`${BASE}/m?p=%2Flogin%3Fnext%3D%252F`);
    expect(downstreamHeaders(new Headers({ location: `${SITE}/api/docs/d/assets/a.png` }), SITE, BASE).get('location')).toBe(`${BASE}/m-api?p=%2Fapi%2Fdocs%2Fd%2Fassets%2Fa.png`);
    expect(downstreamHeaders(new Headers({ location: 'https://evil.example/' }), SITE, BASE).get('location')).toBeNull();
  });
});

describe('forward', () => {
  const run = async (path: string, answer: Response, init: RequestInit = {}) => {
    const session = new SessionStore(kv());
    const logs: string[] = [];
    const seen: { url: string; headers: Headers }[] = [];
    const response = await forward(new Request('https://bb.example' + BASE + '/m-api', init), path, {
      site: SITE, base: BASE, session, log: (line) => logs.push(line),
      fetch: (async (url: string, request: RequestInit) => { seen.push({ url, headers: new Headers(request.headers) }); return answer; }) as typeof fetch,
    });
    return { response, session, logs, seen };
  };

  it('keeps a sign-in\'s session and answers the page without its token', async () => {
    const { response, session } = await run('/api/auth/sign-in/email', new Response(JSON.stringify({ token: 'abc', user: { id: 'u1', name: 'Ada' } }), {
      headers: { 'content-type': 'application/json', 'set-cookie': 'better-auth.session_token=abc.sig; Path=/; HttpOnly' },
    }), { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ user: { id: 'u1', name: 'Ada' } });
    expect(text).not.toContain('abc');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(await session.headers(SITE)).toEqual({ cookie: 'better-auth.session_token=abc.sig' });
  });

  it('keeps a device sign-in\'s token and tells the page only that it worked', async () => {
    const { response, session } = await run('/api/auth/device/token', Response.json({ access_token: 'device-secret', token_type: 'Bearer' }), { method: 'POST', body: '{}' });
    const text = await response.text();
    expect(text).not.toContain('device-secret');
    expect(JSON.parse(text)).toEqual({ signedIn: true });
    expect(await session.headers(SITE)).toEqual({ authorization: 'Bearer device-secret' });
  });

  it('forgets the session and every page key when the site signs out', async () => {
    const ended = vi.fn(async () => undefined);
    const session = new SessionStore(kv(), ended);
    await (await session.open(SITE)).absorb(['better-auth.session_token=abc']);
    const out = await forward(new Request('https://bb.example/x', { method: 'POST', body: '{}' }), '/api/auth/sign-out', {
      site: SITE, base: BASE, session, log: () => undefined, fetch: (async () => Response.json({ success: true })) as unknown as typeof fetch,
    });
    expect(out.status).toBe(200);
    expect(await session.headers(SITE)).toEqual({});
    expect(ended).toHaveBeenCalled();
  });

  it('refuses an auth answer past 1 MB instead of holding it', async () => {
    const { response, logs } = await run('/api/auth/get-session', new Response('x'.repeat(AUTH_ANSWER_BYTES + 1), { headers: { 'content-type': 'application/json' } }));
    expect(response.status).toBe(502);
    expect(logs).toEqual(['moss site answer too large or cut off: GET /api/auth/get-session']);
  });

  it('gives up on a site that stops answering, and keeps a slow transfer going while it moves', async () => {
    const session = new SessionStore(kv());
    const stalled = (async (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as unknown as typeof fetch;
    const logs: string[] = [];
    const out = await forward(new Request('https://bb.example/x'), '/api/workspace', { site: SITE, base: BASE, session, log: (line) => logs.push(line), fetch: stalled, idleMs: 20 });
    expect(out.status).toBe(502);
    expect(logs).toEqual(['moss site did not answer: GET /api/workspace (timed out)']);
    // A download that sends a chunk every 10 ms outlives a 25 ms idle limit.
    const slow = (async () => new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        for (let i = 0; i < 6; i += 1) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          controller.enqueue(new Uint8Array([i]));
        }
        controller.close();
      },
    }), { headers: { 'content-type': 'image/png' } })) as unknown as typeof fetch;
    const picture = await forward(new Request('https://bb.example/x'), '/api/docs/d/assets/a.png', { site: SITE, base: BASE, session, log: () => undefined, fetch: slow, idleMs: 25 });
    expect([...new Uint8Array(await picture.arrayBuffer())]).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('logs only the route when the site fails, never the query or the session', async () => {
    const session = new SessionStore(kv());
    await (await session.open(SITE)).absorb(['better-auth.session_token=secret-session']);
    const logs: string[] = [];
    const response = await forward(new Request('https://bb.example/x'), '/api/share/resolve?token=share-secret', {
      site: SITE, base: BASE, session, log: (line) => logs.push(line),
      fetch: (async () => { throw new TypeError('fetch failed: secret-session'); }) as unknown as typeof fetch,
    });
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('{"error":"moss-unreachable"}');
    expect(logs).toEqual(['moss site did not answer: GET /api/share/resolve (TypeError)']);
  });
});

it('withoutTokens removes every session token, however deep', () => {
  expect(withoutTokens({ session: { token: 't', id: 's' }, list: [{ token: 'x', ok: 1 }], refresh_token: 'r', name: 'n' })).toEqual({ session: { id: 's' }, list: [{ ok: 1 }], name: 'n' });
});

it('lets go of the site when the page gives up: before the answer, and part way through a download', async () => {
  const session = new SessionStore(kv());
  const signals: AbortSignal[] = [];
  const waiting = (async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
  }) as unknown as typeof fetch;
  const before = new AbortController();
  const asked = forward(new Request('https://bb.example/x', { signal: before.signal }), '/api/workspace', { site: SITE, base: BASE, session, log: () => undefined, fetch: waiting });
  await new Promise((resolve) => setTimeout(resolve, 5));
  before.abort();
  expect((await asked).status).toBe(502);
  expect(signals[0].aborted, 'the request to the site is aborted').toBe(true);

  let upstreamCanceled = false;
  const endless = (async (_url: string, init: RequestInit) => {
    signals.push(init.signal!);
    return new Response(new ReadableStream<Uint8Array>({
      pull: (controller) => new Promise((resolve) => setTimeout(() => { if (!upstreamCanceled) controller.enqueue(new Uint8Array([1])); resolve(); }, 5)),
      cancel: () => { upstreamCanceled = true; },
    }), { headers: { 'content-type': 'image/png' } });
  }) as unknown as typeof fetch;
  const download = await forward(new Request('https://bb.example/x'), '/api/docs/d/assets/a.png', { site: SITE, base: BASE, session, log: () => undefined, fetch: endless, idleMs: 30 });
  const reader = download.body!.getReader();
  await reader.read();
  await reader.cancel();
  expect(upstreamCanceled, 'the site\'s body is canceled').toBe(true);
  expect(signals[1].aborted, 'and its request aborted').toBe(true);
  // The idle limit was let go with it: nothing fires once the download is gone.
  await new Promise((resolve) => setTimeout(resolve, 60));
});
