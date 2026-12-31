// bb's part, for Moss Next in a journey: a packaged Moss Next server (apps/bb-plugin/package.mjs) run as bb runs it,
// with an in-memory store, its site address set and every caller the owner, plus bb's page that frames it. Only what
// the plugin uses of bb's API (apps/bb-plugin/src/server/sdk.ts).
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';

const BASE = '/api/v1/plugins/moss-next/http';
type Handler = (context: { req: { raw: Request; method: string } }) => Response | Promise<Response>;
interface Socket { send(data: string | Uint8Array): void; close(code?: number, reason?: string): void; readonly readyState: number }
interface SocketHandlers {
  onOpen?(socket: Socket): unknown;
  onMessage?(socket: Socket, data: string | Uint8Array): unknown;
  onClose?(socket: Socket, event: { code: number; reason: string }): unknown;
  onError?(socket: Socket, error: Error): void;
}
type SocketRoute = (context: { request: Request; url: URL; headers: Headers }) => SocketHandlers;

export interface BbPluginHost {
  /** bb's page for Moss Next, framing the plugin's page at the app path `path`; `dark` as bb's theme marks it. */
  page(path?: string, options?: { dark?: boolean }): string;
  /** What the plugin logged as a warning or an error. */
  readonly logged: string[];
  close(): Promise<void>;
}

function headersOf(request: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(', '));
  }
  return headers;
}

export async function serveBbPlugin(packageDir: string, site: string): Promise<BbPluginHost> {
  const { default: mossNext } = await import(pathToFileURL(join(packageDir, 'server', 'index.ts')).href) as { default: (bb: unknown) => void };
  const kv = new Map<string, unknown>();
  const routes = new Map<string, Handler>();
  const sockets = new Map<string, SocketRoute>();
  const logged: string[] = [];
  mossNext({
    log: { info: () => undefined, warn: (message: string) => logged.push(message), error: (message: string) => logged.push(message) },
    storage: { kv: {
      get: async (key: string) => structuredClone(kv.get(key)),
      set: async (key: string, value: unknown) => void kv.set(key, structuredClone(value)),
      delete: async (key: string) => void kv.delete(key),
    } },
    settings: { define: () => ({ get: async () => ({ siteUrl: site }), onChange: () => undefined }) },
    http: {
      experimental_caller: () => ({ kind: 'owner' }),
      route: (method: string, path: string, handler: Handler) => void routes.set(method + ' ' + path, handler),
      experimental_websocket: (path: string, handler: SocketRoute) => void sockets.set(path, handler),
    },
  });

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://' + request.headers.host);
    if (url.pathname === '/') {
      const path = url.searchParams.get('p') ?? '/';
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      // bb marks its page dark with a class on its <html> (its useTheme), set before the frame loads.
      response.end('<!doctype html>' + (url.searchParams.has('dark') ? '<html class="dark">' : '') + '<title>bb</title><style>html,body{margin:0;height:100%}iframe{border:0;width:100%;height:100%;display:block}</style>' +
        '<iframe title="Moss Next" src="' + BASE + '/m?p=' + encodeURIComponent(path) + '"></iframe>');
      return;
    }
    const handler = url.pathname.startsWith(BASE + '/') ? routes.get(request.method + ' ' + url.pathname.slice(BASE.length)) : undefined;
    if (!handler) {
      response.writeHead(404).end();
      return;
    }
    const method = request.method ?? 'GET';
    const body = method === 'GET' || method === 'HEAD' ? undefined : (Readable.toWeb(request) as ReadableStream<Uint8Array>);
    try {
      const answer = await handler({ req: { raw: new Request(url, { method, headers: headersOf(request), body, duplex: 'half' } as RequestInit), method } });
      const headers: Record<string, string | string[]> = {};
      answer.headers.forEach((value, name) => { if (name !== 'set-cookie') headers[name] = value; });
      const cookies = answer.headers.getSetCookie();
      if (cookies.length) headers['set-cookie'] = cookies;
      response.writeHead(answer.status, headers);
      const reader = answer.body?.getReader();
      for (let part = await reader?.read(); part && !part.done; part = await reader?.read()) response.write(part.value);
      response.end();
    } catch (error) {
      logged.push('the stand-in could not answer: ' + String(error));
      response.writeHead(500).end();
    }
  });
  const upgrades = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url ?? '/', 'http://' + request.headers.host);
    const route = sockets.get(url.pathname.slice(BASE.length));
    if (!url.pathname.startsWith(BASE + '/') || !route) {
      socket.destroy();
      return;
    }
    const headers = headersOf(request);
    const handlers = route({ request: new Request(url, { headers }), url, headers });
    upgrades.handleUpgrade(request, socket, head, (ws) => {
      const page: Socket = { send: (data) => ws.send(data), close: (code, reason) => ws.close(code, reason), get readyState() { return ws.readyState; } };
      ws.on('message', (data, binary) => void handlers.onMessage?.(page, binary ? new Uint8Array(data as Buffer) : data.toString()));
      ws.on('close', (code, reason) => void handlers.onClose?.(page, { code, reason: reason.toString() }));
      ws.on('error', (error) => handlers.onError?.(page, error));
      void handlers.onOpen?.(page);
    });
  });
  // Any free port: a fixed one can already be held.
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  return {
    page: (path = '/', options = {}) => origin + '/?p=' + encodeURIComponent(path) + (options.dark ? '&dark' : ''),
    logged,
    close: () => new Promise<void>((resolve) => {
      for (const client of upgrades.clients) client.terminate();
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
