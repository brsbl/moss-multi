// Who may use the Moss session the plugin holds (README, "Security"). Every route but the pinned build's files is for
// bb's owner, from a page on bb's own address, and every call but an element's picture load carries the page key the
// plugin minted for the Moss page. These are plain functions of the request, so each refusal has a test.

import { PAGE_KEY_HEADER } from './constants.ts';

export type Refusal = { status: 403 | 405 | 415; reason: string };

/** bb's address as the browser used it: behind bb connect the forwarded host, else Host. */
export function ownHost(headers: Headers): string | null {
  return headers.get('x-forwarded-host') ?? headers.get('host');
}

/** A browser said another site, or an opaque origin (an HTML block's sandboxed frame), sent this. */
export function crossSite(headers: Headers): boolean {
  const origin = headers.get('origin');
  if (origin !== null) {
    let host: string;
    try {
      host = new URL(origin).host;
    } catch {
      return true; // "null" and anything unreadable
    }
    if (host !== ownHost(headers)) return true;
  }
  const site = headers.get('sec-fetch-site');
  return site !== null && site !== 'same-origin';
}

/** The Moss page itself: bb's owner opening it as a page or frame, from bb's own pages or the address bar. */
export function refusePage(method: string, headers: Headers, owner: boolean): Refusal | null {
  if (method !== 'GET' && method !== 'HEAD') return { status: 405, reason: 'method' };
  if (!owner) return { status: 403, reason: 'not-owner' };
  const site = headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin' && site !== 'none') return { status: 403, reason: 'cross-site' };
  // A script's fetch of the page would read the page key; only a navigation gets one.
  const mode = headers.get('sec-fetch-mode');
  if (mode !== null && mode !== 'navigate') return { status: 403, reason: 'not-a-navigation' };
  const dest = headers.get('sec-fetch-dest');
  if (dest !== null && dest !== 'document' && dest !== 'iframe') return { status: 403, reason: 'not-a-page' };
  return null;
}

/** Element loads that cannot carry a header: a picture, video or sound shown by the Moss page. */
const ELEMENT_DESTS = new Set(['image', 'video', 'audio', 'track']);
const ASSET = /^\/api\/docs\/[^/?#]+\/assets\/[^/?#]+(?:\?[^#]*)?$/;

/** A call the page makes through the plugin: the API, a socket ticket. */
export function refuseCall(method: string, headers: Headers, owner: boolean, keyValid: boolean, innerPath: string | null): Refusal | null {
  if (!owner) return { status: 403, reason: 'not-owner' };
  if (crossSite(headers)) return { status: 403, reason: 'cross-site' };
  if (keyValid) return null;
  // A note's picture as an <img>: the browser says it is same-origin and an element load, which no script can claim.
  const elementLoad = method === 'GET' && headers.get('sec-fetch-site') === 'same-origin' && ELEMENT_DESTS.has(headers.get('sec-fetch-dest') ?? '');
  if (elementLoad && innerPath !== null && ASSET.test(innerPath)) return null;
  // A key that was this page's and has ended (a sign-out): the page loads again for a new one.
  return { status: 403, reason: headers.get(PAGE_KEY_HEADER) ? 'page-ended' : 'no-page-key' };
}

/** The app path a ?p= carries, when it is a root path on the Moss site matching `allowed`. */
export function innerPath(value: string | null, allowed: RegExp): string | null {
  if (value === null || !value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  let url: URL;
  try {
    url = new URL(value, 'http://moss.invalid');
  } catch {
    return null;
  }
  if (url.origin !== 'http://moss.invalid' || !allowed.test(url.pathname) || url.pathname.split('/').includes('..')) return null;
  return url.pathname + url.search;
}

/** What the forwarding route carries: the API and server functions, never a page or a script of the site. */
export const API_PATH = /^\/(?:api(?:\/|$)|_serverFn\/)/;
/** The sockets: a note's party and the workspace stream. */
export const SOCKET_PATH = /^\/(?:parties\/doc-d-o\/[^/]+|api\/workspace\/ws)$/;
