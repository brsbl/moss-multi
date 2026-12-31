// The bb plugin's host (types.ts): Moss Next, the client served from bb's own address by apps/bb-plugin. bb matches
// plugin routes by exact path, so the app's own address rides in the page's ?p= (/m?p=/d/<id>), its API calls go to
// one forwarding route (/m-api?p=/api/...), and each socket first asks for a single-use ticket. The plugin holds the
// Moss session on the bb server; the page never sees it. Every call the page makes carries the page key the plugin
// minted when it served this page, so a request from anything else on bb's address is refused (apps/bb-plugin).
import { createBrowserHistory } from '@tanstack/react-router';
import { PAGE_ENDED_HEADER, PAGE_KEY_HEADER, PAGE_KEY_META, PANEL_PATH, PATH_MESSAGE, PLUGIN_ROUTES, PUBLIC_ORIGIN_ATTR } from '@moss-multi/protocol/bb-plugin';
import { installSiteLinks } from '../embeds/site-links.ts';
import type { HostPlatform } from './types.ts';
import { browserPrint, download } from './web.ts';

function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}

/** The static files' base (Vite's base for this build), without its trailing slash. */
const BASE = typeof import.meta.env === 'undefined' ? '' : withoutTrailingSlashes(import.meta.env.BASE_URL);
const API = /^\/(?:api(?:\/|$)|_serverFn\/)/;
const NOTE = /^\/d\/([^/?#]+)\/?$/;

let pageKey = '';

/** A root path under this build's base read back as the app's ('/mc/d/x' → '/d/x'). */
const unbased = (path: string): string => (BASE && (path === BASE || path.startsWith(BASE + '/')) ? path.slice(BASE.length) || '/' : path);

/** The app path a ?p= carries, when it is one: a root path, never another origin. */
function carried(value: string | null): string | null {
  return value !== null && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : null;
}

function current(): URL {
  const here = new URL(window.location.href);
  const inner = here.pathname === PLUGIN_ROUTES.page ? carried(here.searchParams.get('p')) : null;
  return new URL((inner ?? '/') + here.hash, window.location.origin);
}

function page(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//') || path.startsWith(PLUGIN_ROUTES.root + '/')) return path;
  return `${PLUGIN_ROUTES.page}?p=${encodeURIComponent(unbased(path))}`;
}

function resource(path: string): string {
  if (!path.startsWith('/') || path.startsWith('//')) return path;
  // The plugin's own routes and static files are already where they are served.
  if (path.startsWith(PLUGIN_ROUTES.root + '/') && !(BASE && path.startsWith(BASE + '/'))) return path;
  const inner = unbased(path);
  const pathname = inner.split(/[?#]/, 1)[0];
  if (API.test(pathname)) return `${PLUGIN_ROUTES.api}?p=${encodeURIComponent(inner)}`;
  if (pathname === '/frame' || pathname.startsWith('/frame/')) return PLUGIN_ROUTES.frame;
  return path;
}

function appPath(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, window.location.origin);
  } catch {
    return null;
  }
  if (parsed.origin !== window.location.origin) return null;
  if (parsed.pathname === PLUGIN_ROUTES.api || parsed.pathname === PLUGIN_ROUTES.page) return carried(parsed.searchParams.get('p'));
  return unbased(parsed.pathname) + parsed.search;
}

function publicOrigin(): string {
  const named = document.documentElement.getAttribute(PUBLIC_ORIGIN_ATTR);
  try {
    if (named) return new URL(named).origin;
  } catch {
    // an unreadable attribute names nothing
  }
  return window.location.origin;
}

let ending = false;

/**
 * The page's key has ended: she signed out, here or in another tab or device. Its calls are refused from now on, so
 * the page loads again for a new key, signed out or, if she has signed back in, signed in. It goes once every unsent
 * word is stored on the device, and asks first if anything would be lost (reload-guard.ts), as the outdated banner's
 * Reload does.
 */
function pageEnded(): void {
  if (ending) return;
  ending = true;
  void import('../reload-guard.ts').then(({ needsReloadConfirmation, reloadUnlessUnacked, subscribeReloadConfirmation }) => {
    // Cancel on the question keeps the page as it is: the next refused call asks again.
    const off = subscribeReloadConfirmation(() => {
      if (needsReloadConfirmation()) return;
      off();
      ending = false;
    });
    reloadUnlessUnacked();
  }, () => {
    ending = false;
  });
}

/** The page's own requests: the app's API paths go to the forwarding route, each with the page key. */
function installTransport(): void {
  const native = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const href = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    const url = new URL(href, window.location.href);
    if (url.origin !== window.location.origin) return native(input, init);
    const mapped = resource(url.pathname + url.search);
    const ours = mapped !== url.pathname + url.search || url.pathname.startsWith(PLUGIN_ROUTES.root + '/m-');
    if (!ours) return native(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set(PAGE_KEY_HEADER, pageKey);
    const target = new URL(mapped, window.location.origin).href;
    return native(input instanceof Request ? new Request(target, input) : target, { ...init, headers }).then((response) => {
      if (response.status === 403 && response.headers.has(PAGE_ENDED_HEADER)) pageEnded();
      return response;
    });
  };
}

/** A plain link to one of the app's own pages opens it as this app's page (the router's links already do). */
function installLinks(): void {
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = (event.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null;
    if (!anchor || anchor.hasAttribute('download')) return;
    const url = new URL(anchor.href, window.location.href);
    if (url.origin !== window.location.origin || url.pathname.startsWith(PLUGIN_ROUTES.root + '/')) return;
    event.preventDefault();
    if (anchor.target === '_blank') window.open(page(url.pathname + url.search + url.hash), '_blank');
    else window.location.assign(page(url.pathname + url.search + url.hash));
  });
}

/** A ticket not given in this long is given up: the socket is refused and retried like any failed connect. */
const TICKET_WAIT_MS = 10_000;

async function ticket(path: string): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TICKET_WAIT_MS);
  try {
    const response = await fetch(PLUGIN_ROUTES.ticket, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ p: path }),
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return '';
    const body = (await response.json()) as { t?: unknown };
    return typeof body.t === 'string' ? body.t : '';
  } catch {
    return ''; // the socket is refused and retried like any failed connect
  } finally {
    clearTimeout(timer);
  }
}

const UNOPENED = 'That note couldn’t be opened: it may have been deleted, or it isn’t shared with you.';

/** The note a link on the Moss site names, and the share link it carries, when it names one. */
function siteNote(url: string): { note: string; share: string | null } | null {
  try {
    const target = new URL(url);
    const note = target.origin === publicOrigin() ? NOTE.exec(target.pathname) : null;
    return note ? { note: decodeURIComponent(note[1]), share: target.searchParams.get('share') } : null;
  } catch {
    return null;
  }
}

/** A new window of this app: a new tab of bb's page for Moss Next, at the app path `path`. */
function windowAddress(path: string): string {
  const url = new URL(path, window.location.origin);
  return `${window.location.origin}${PANEL_PATH}${url.pathname === '/' ? '' : url.pathname}${url.search}`;
}

/** Tells bb's page which note this page shows, so bb's address follows it and a reload reopens it (app.tsx). */
function installPathReports(): void {
  if (window.parent === window) return;
  const report = () => {
    const here = current();
    window.parent.postMessage({ type: PATH_MESSAGE, path: `${here.pathname}${here.search}` }, window.location.origin);
  };
  for (const name of ['pushState', 'replaceState'] as const) {
    const native = History.prototype[name];
    History.prototype[name] = function (this: History, ...args: Parameters<History['pushState']>) {
      native.apply(this, args);
      report();
    };
  }
  // Before note-popstate.ts's listener, which stops Back and Forward between notes reaching any other: installed
  // first (client.tsx), on the same capture phase.
  window.addEventListener('popstate', report, true);
  report();
}

/** A link to a note on the Moss site opens in place, and one with a share link loads with it; anything else leaves. */
function openExternal(url: string): void {
  const link = siteNote(url);
  // A page load leaves as any other does: once this tab's words are sent, and Back comes back here.
  const leave = (path: string) => void import('../navigation.ts').then(({ departTo }) => departTo(path, { keepBack: true }));
  if (link?.share) {
    // The share link must be the page's own (appShareToken), so the note loads with it.
    leave(`/d/${encodeURIComponent(link.note)}?share=${encodeURIComponent(link.share)}`);
    return;
  }
  if (link) {
    void import('../navigation.ts').then(async ({ openDoc }) => {
      // One she can't open says so; one she left for another before it opened needs nothing.
      if ((await openDoc(link.note)) === false) (await import('../refusal.ts')).refuseInput(UNOPENED);
    });
    return;
  }
  try {
    const target = new URL(url);
    if (target.origin === publicOrigin()) {
      leave(target.pathname + target.search + target.hash);
      return;
    }
  } catch {
    // not an address: opened as given
  }
  window.open(url, '_blank', 'noopener');
}

export const bbPluginPlatform: HostPlatform = {
  kind: 'bb-plugin',
  install: () => {
    const meta = document.querySelector<HTMLMetaElement>(`meta[name="${PAGE_KEY_META}"]`);
    pageKey = meta?.content ?? '';
    meta?.remove();
    installTransport();
    installLinks();
    installSiteLinks((url) => siteNote(url) !== null, openExternal);
    installPathReports();
  },
  address: { current, page, resource, appPath, publicOrigin, window: windowAddress },
  history: () =>
    createBrowserHistory({
      parseLocation: () => {
        const url = current();
        const pathname = `${BASE}${url.pathname}`;
        return { href: `${pathname}${url.search}${url.hash}`, pathname, search: url.search, hash: url.hash, state: window.history.state ?? { __TSR_index: 0 } };
      },
      createHref: (href) => page(href),
    }),
  sockets: {
    path: () => PLUGIN_ROUTES.socket,
    query: async (path, query) => ({ ...query, p: path, t: await ticket(path) }),
  },
  files: {
    choose: (accept) => import('../media/uploads.ts').then(({ chooseFilesInBrowser }) => chooseFilesInBrowser(accept)),
    download,
    // The page is a frame of bb's page, so the print page is a hidden frame of it (web.ts).
    print: browserPrint(page),
  },
  openExternal,
  leave: 'browser',
  session: 'host',
  outdated: 'update-app',
  outdatedCopy: 'Moss Next needs an update to keep editing.',
  socialSignIn: 'device',
  inlineEmbeds: false,
};
