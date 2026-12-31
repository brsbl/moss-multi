// The plugin's routes when the site address changes: every page, ticket and socket of the old address ends with the
// session, and nothing of an old page reaches the new site.
import { afterEach, expect, it, vi } from 'vitest';
import { PAGE_ENDED_HEADER, PAGE_KEY_HEADER, ROUTES } from './constants.ts';
import type { BbPluginApi, HttpContext, PluginSocket, PluginSocketHandlers } from './sdk.ts';

vi.mock('./pin.ts', () => ({
  loadPinnedClient: () => ({
    pin: { commit: 'c', dirty: false, protocol: 2, files: {}, frame: { document: '', policy: '' } },
    shell: '<!doctype html><html><head></head><body></body></html>',
    files: new Map(),
  }),
}));
const { default: mossNext } = await import('./index.ts');

const A = 'https://a.example';
const B = 'https://b.example';

function plugin() {
  const kv = new Map<string, unknown>();
  let values: Record<string, unknown> = { siteUrl: A };
  const changed: (() => void)[] = [];
  const routes = new Map<string, (context: HttpContext) => Response | Promise<Response>>();
  let socketRoute: ((context: { request: Request; url: URL; headers: Headers }) => PluginSocketHandlers) | null = null;
  const bb = {
    log: { info: () => undefined, warn: () => undefined, error: () => undefined },
    storage: { kv: { get: async (key: string) => structuredClone(kv.get(key)), set: async (key: string, value: unknown) => void kv.set(key, structuredClone(value)), delete: async (key: string) => void kv.delete(key) } },
    settings: { define: () => ({ get: async () => values, onChange: (listener: () => void) => changed.push(listener) }) },
    http: {
      experimental_caller: () => ({ kind: 'owner' as const }),
      route: (method: string, path: string, handler: (context: HttpContext) => Response | Promise<Response>) => void routes.set(`${method} ${path}`, handler),
      experimental_websocket: (_path: string, handler: typeof socketRoute) => { socketRoute = handler; },
    },
  } as unknown as BbPluginApi;
  mossNext(bb);
  const call = (method: string, path: string, init: RequestInit = {}) => {
    const request = new Request(`http://bb.local/api/v1/plugins/moss-next/http${path}`, { method, ...init });
    return routes.get(`${method} ${path.split('?')[0]}`)!({ req: { raw: request, method } });
  };
  return {
    setSite: async (site: string | undefined) => {
      values = site === undefined ? {} : { siteUrl: site };
      for (const listener of changed) listener();
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
    page: async () => {
      const html = await (await call('GET', `${ROUTES.page}?p=%2F`, { headers: { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' } })).text();
      return /content="([^"]+)"/.exec(html.slice(html.indexOf('moss-next-page-key')))?.[1] ?? '';
    },
    api: (key: string) => call('GET', `${ROUTES.api}?p=${encodeURIComponent('/api/workspace')}`, { headers: { [PAGE_KEY_HEADER]: key, 'sec-fetch-site': 'same-origin' } }),
    socket: async (key: string, ticketed = true) => {
      const ticket = ticketed ? (await (await call('POST', ROUTES.ticket, { headers: { [PAGE_KEY_HEADER]: key, 'content-type': 'application/json', 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ p: '/api/workspace/ws' }) })).json() as { t: string }).t : 'expired';
      const url = new URL(`http://bb.local${ROUTES.socket}?p=${encodeURIComponent('/api/workspace/ws')}&t=${ticket}`);
      const handlers = socketRoute!({ request: new Request(url), url, headers: new Headers() });
      const page = { send: vi.fn(), close: vi.fn(), readyState: 1 } satisfies PluginSocket;
      await handlers.onOpen?.(page);
      return page;
    },
  };
}

const fetched: string[] = [];
const upstream: { url: string; close: ReturnType<typeof vi.fn> }[] = [];
vi.stubGlobal('fetch', vi.fn(async (url: string) => { fetched.push(String(url)); return Response.json({}, { headers: { 'set-cookie': 'better-auth.session_token=s; Path=/' } }); }));
vi.stubGlobal('WebSocket', class {
  readyState = 0;
  close = vi.fn();
  constructor(readonly url: string) {
    upstream.push(this as never);
  }
});
afterEach(() => {
  fetched.length = 0;
  upstream.length = 0;
});

it('ends the old address\'s pages and sockets when the address changes, before any call of theirs reaches the new site', async () => {
  const moss = plugin();
  const key = await moss.page();
  expect((await moss.api(key)).status).toBe(200);
  const socket = await moss.socket(key);
  expect(upstream[0].url.startsWith('wss://a.example/')).toBe(true);
  fetched.length = 0;
  await moss.setSite(B);
  expect(socket.close, 'the open socket goes').toHaveBeenCalledWith(4408, 'session ended');
  const late = await moss.api(key);
  expect(late.status).toBe(403);
  expect(late.headers.get(PAGE_ENDED_HEADER), 'the old page loads again').toBe('1');
  expect(fetched.filter((url) => url.startsWith(B)), 'nothing of it reached the new site').toEqual([]);
});

it('ends them too when the address is cleared, and a page loaded once it is back starts afresh', async () => {
  const moss = plugin();
  const key = await moss.page();
  const socket = await moss.socket(key);
  await moss.setSite(undefined);
  expect(socket.close).toHaveBeenCalledWith(4408, 'session ended');
  await moss.setSite(A);
  expect((await moss.api(key)).status).toBe(403);
  const fresh = await moss.page();
  expect((await moss.api(fresh)).status).toBe(200);
});

it('closes a socket whose ticket came late or not at all as a retry, never as lost access', async () => {
  const moss = plugin();
  const key = await moss.page();
  const socket = await moss.socket(key, false);
  expect(socket.close).toHaveBeenCalledWith(4408, 'refused');
  expect(upstream).toHaveLength(0);
});
