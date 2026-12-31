// Moss Next in bb: Moss's own client, pinned in this package, served from bb's address, with the Moss session held
// here on the bb server. Routes (all under /api/v1/plugins/moss-next/http):
//   GET  /mc/<file>  the pinned build's files, one exact route each (bb matches exact paths)
//   GET  /m?p=<path> the app's page, with a fresh page key (owner, navigations only)
//   *    /m-api?p=   the app's API, forwarded with the session (owner, same-origin, page key)
//   GET  /m-frame    the HTML-block frame document from the pinned build, always sandboxed
//   POST /m-ticket   a single-use socket ticket (owner, same-origin, page key)
//   WS   /m-socket   a socket, admitted by its ticket
import { fileURLToPath } from 'node:url';
import { PAGE_ENDED_HEADER, PAGE_KEY_HEADER, PLUGIN_ID, ROUTES } from './constants.ts';
import { forward } from './forward.ts';
import { API_PATH, SOCKET_PATH, crossSite, innerPath, ownHost, refuseCall, refusePage, type Refusal } from './guard.ts';
import { PageKeys, Tickets } from './keys.ts';
import { appPage, frameDocument, notice } from './page.ts';
import { loadPinnedClient, type PinnedClient } from './pin.ts';
import type { BbPluginApi, HttpContext, PluginSocket } from './sdk.ts';
import { SessionStore } from './session.ts';
import { Queue, RETRY, relay } from './sockets.ts';
import { SITE_SETTING, parseSite } from './site.ts';

const BASE = `/api/v1/plugins/${PLUGIN_ID}/http`;
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];
/** How long the site's answer on whether it still admits this client is kept. */
const ADMITTED_MS = 60_000;
/** The site's version check is given up after this, and the page loads as it would for an unreachable site. */
const VERSION_CHECK_MS = 10_000;

/** Where the pinned build's files are, as the browser addresses bb: behind bb connect, the forwarded host. */
function staticBase(request: Request): string {
  const url = new URL(request.url);
  const host = ownHost(request.headers) ?? url.host;
  const proto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || url.protocol.replace(':', '');
  return `${proto}://${host}${BASE}${ROUTES.static}/`;
}

const refused = (status: number) => new Response(status === 405 ? 'Method not allowed' : 'Forbidden', { status, headers: { 'cache-control': 'no-store' } });
/** A refused call; one from a page whose key has ended says so, and the page loads again for a new key. */
function refusedCall(refusal: Refusal): Response {
  const response = refused(refusal.status);
  if (refusal.reason === 'page-ended') response.headers.set(PAGE_ENDED_HEADER, '1');
  return response;
}

export default function mossNext(bb: BbPluginApi): void {
  const settings = bb.settings.define({
    [SITE_SETTING]: {
      type: 'string',
      label: 'Moss site address',
      description: 'The https address of the Moss site, with no path. Plain http works only on this machine.',
    },
  });
  const siteSetting = async () => parseSite((await settings.get())[SITE_SETTING]);
  const site = async (): Promise<string | null> => {
    const parsed = await siteSetting();
    return parsed.ok ? parsed.origin : null;
  };

  let client: PinnedClient | null = null;
  try {
    client = loadPinnedClient(fileURLToPath(new URL('..', import.meta.url)));
  } catch (error) {
    bb.log.error(`the pinned client failed its check, so Moss Next serves nothing: ${error instanceof Error ? error.message : 'unknown'}`);
  }
  if (client === null) {
    bb.http.route('GET', ROUTES.page, () => notice('Moss Next needs reinstalling', 'This copy of Moss Next is not a build of one commit, or does not match the build it was packaged from. Package and install it again from a commit.', 500), { auth: 'none' });
    return;
  }
  const pinned = client;
  const pageKeys = new PageKeys(bb.storage.kv);
  const tickets = new Tickets();
  /** The pages' open sockets: a session that ends closes them, so none stays on a site or session left behind. */
  const sockets = new Set<PluginSocket>();
  // Signing out, or the site address changing, ends every page's key, ticket and socket with the session.
  const session = new SessionStore(bb.storage.kv, async () => {
    tickets.clear();
    for (const socket of [...sockets]) {
      sockets.delete(socket);
      try {
        socket.close(RETRY, 'session ended');
      } catch {
        // already closed
      }
    }
    await pageKeys.clear();
  });
  /** The address no longer names the site the session was made on: the session ends, and every page with it. */
  const moved = async (origin: string | null): Promise<boolean> => {
    const held = await session.site();
    if (held === null || held === origin) return false;
    await session.clear();
    return true;
  };
  settings.onChange(() => void site().then(moved).catch(() => undefined));
  const ended: Refusal = { status: 403, reason: 'page-ended' };
  const owner = (context: HttpContext) => bb.http.experimental_caller(context).kind === 'owner';
  const log = (message: string) => bb.log.warn(message);

  // Whether the site still admits this client's protocol: asked with no session, so the answer is the site's alone.
  let admitted: { site: string; at: number; ok: boolean } | null = null;
  const siteAdmits = async (origin: string): Promise<boolean> => {
    if (admitted && admitted.site === origin && Date.now() - admitted.at < ADMITTED_MS) return admitted.ok;
    let ok: boolean;
    try {
      const response = await fetch(`${origin}/api/workspace`, {
        headers: { 'x-moss-client-protocol': String(pinned.pin.protocol) },
        redirect: 'manual',
        signal: AbortSignal.timeout(VERSION_CHECK_MS),
      });
      ok = response.status !== 426;
      await response.body?.cancel();
    } catch {
      ok = true; // an unreachable or slow site is the app's to show, as on the web
    }
    admitted = { site: origin, at: Date.now(), ok };
    return ok;
  };

  for (const [file, { bytes, type }] of pinned.files) {
    bb.http.route('GET', `${ROUTES.static}/${file}`, () => new Response(new Uint8Array(bytes), {
      headers: { 'content-type': type, 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' },
    }), { auth: 'none' });
  }

  bb.http.route('GET', ROUTES.page, async (context) => {
    const refusal = refusePage(context.req.method, context.req.raw.headers, owner(context));
    if (refusal) return refused(refusal.status);
    const parsed = await siteSetting();
    if (!parsed.ok) {
      const where = 'in bb: Settings, Plugins, Moss Next';
      return notice('Set up Moss Next', parsed.reason === 'unset' ? `Add the Moss site address ${where}.` : `The Moss site address ${parsed.reason}. Change it ${where}.`);
    }
    const origin = parsed.origin;
    if (!(await siteAdmits(origin))) return notice('Moss Next needs an update', 'The Moss site has moved past this copy of Moss Next. Package and install the plugin again from the current commit.');
    // The session goes with the site it was made on: a changed address drops it before a page key is minted.
    await session.headers(origin);
    return appPage(pinned.shell, await pageKeys.mint(), origin, staticBase(context.req.raw));
  }, { auth: 'none' });

  const api = async (context: HttpContext): Promise<Response> => {
    const request = context.req.raw;
    const inner = innerPath(new URL(request.url).searchParams.get('p'), API_PATH);
    const refusal = refuseCall(request.method, request.headers, owner(context), await pageKeys.valid(request.headers.get(PAGE_KEY_HEADER)), inner);
    if (refusal) return refusedCall(refusal);
    const origin = await site();
    // A page of the old address is ended before anything of it reaches the new one.
    if (await moved(origin)) return refusedCall(ended);
    if (origin === null) return new Response(JSON.stringify({ error: 'moss-site-unset' }), { status: 503, headers: { 'content-type': 'application/json' } });
    if (inner === null) return new Response('Not found', { status: 404 });
    return forward(request, inner, { site: origin, base: BASE, session, log });
  };
  for (const method of METHODS) bb.http.route(method, ROUTES.api, api, { auth: 'none' });

  bb.http.route('GET', ROUTES.frame, (context) => {
    // Loaded by HTML blocks as frames; it holds no session, and its policy makes it an opaque origin.
    if (!owner(context)) return refused(403);
    return frameDocument(pinned.pin.frame.document, pinned.pin.frame.policy);
  }, { auth: 'none' });

  bb.http.route('POST', ROUTES.ticket, async (context) => {
    const request = context.req.raw;
    const refusal = refuseCall('POST', request.headers, owner(context), await pageKeys.valid(request.headers.get(PAGE_KEY_HEADER)), null);
    if (refusal) return refusedCall(refusal);
    if (await moved(await site())) return refusedCall(ended);
    const body = (await request.json().catch(() => null)) as { p?: unknown } | null;
    const path = innerPath(typeof body?.p === 'string' ? body.p : null, SOCKET_PATH);
    if (path === null) return new Response('Not found', { status: 404 });
    return new Response(JSON.stringify({ t: tickets.issue(path) }), { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }, { auth: 'none' });

  bb.http.experimental_websocket(ROUTES.socket, (context) => {
    const path = innerPath(context.url.searchParams.get('p'), SOCKET_PATH);
    const admitted = path !== null && !crossSite(context.headers) && tickets.spend(context.url.searchParams.get('t'), path);
    // Never Moss's own refusal (4403, access lost): a ticket that came late or not at all is tried again.
    if (!admitted || path === null) return { onOpen: (socket) => socket.close(RETRY, 'refused') };
    // The app's own query rides along: the protocol, a share link, the account.
    const query = new URLSearchParams(context.url.searchParams);
    query.delete('p');
    query.delete('t');
    const search = query.toString();
    let handlers: ReturnType<typeof relay> | null = null;
    // What the page sends before the site's socket is set up is passed on once it is.
    const early = new Queue();
    let closed: { code: number; reason: string } | null = null;
    return {
      async onOpen(socket) {
        const origin = await site();
        if (origin === null || (await moved(origin))) { socket.close(RETRY, 'refused'); return; }
        const headers = { origin, ...(await session.headers(origin)) };
        if (closed) return;
        sockets.add(socket);
        handlers = relay(`${origin.replace(/^http/, 'ws')}${path}${search ? `?${search}` : ''}`, headers, log);
        handlers.onOpen?.(socket);
        for (const data of early.drain()) void handlers.onMessage?.(socket, data);
      },
      onMessage: (socket, data) => {
        if (handlers) return handlers.onMessage?.(socket, data);
        if (!early.push(data)) socket.close(RETRY, 'backlog');
      },
      onClose: (socket, event) => {
        closed = event;
        sockets.delete(socket);
        return handlers?.onClose?.(socket, event);
      },
    };
  }, { auth: 'none' });
}
