// What Moss Next's client build and the bb plugin that serves it (apps/bb-plugin) agree on: the plugin's id, its
// routes on bb's address, and how the page proves a request is its own.

export const PLUGIN_ID = 'moss-next';
export const PLUGIN_NAME = 'Moss Next';

const root = `/api/v1/plugins/${PLUGIN_ID}/http`;

/** bb serves a plugin's routes at exact paths under `root`; the app's own path rides in `?p=`. */
export const PLUGIN_ROUTES = {
  root,
  /** The app's page: `/m?p=/d/<id>`. */
  page: `${root}/m`,
  /** The pinned build's files, one exact route each; the client's Vite base. */
  static: `${root}/mc`,
  /** The app's API and server functions, forwarded to the Moss site with the session the plugin holds. */
  api: `${root}/m-api`,
  /** The HTML-block frame document, from the pinned build. */
  frame: `${root}/m-frame`,
  /** A single-use ticket for one socket. */
  ticket: `${root}/m-ticket`,
  /** The sockets, each admitted by its ticket. */
  socket: `${root}/m-socket`,
} as const;

/** The page key the plugin mints for each page it serves; the page sends it on every call it makes. */
export const PAGE_KEY_HEADER = 'x-moss-next-page';
export const PAGE_KEY_META = 'moss-next-page-key';

/** On <html>: the Moss site's origin, where links meant for people point. */
export const PUBLIC_ORIGIN_ATTR = 'data-moss-public-origin';

/** bb's own page for Moss Next: the navigation panel the plugin's app adds (apps/bb-plugin/src/app). */
export const PANEL_PATH = `/plugins/${PLUGIN_ID}/notes`;

/** Set on a refusal of a page whose key has ended (a sign-out): the page loads again, keeping unsent words. */
export const PAGE_ENDED_HEADER = 'x-moss-next-page-ended';

/** The message the Moss page posts to bb's page with the app path it shows, so bb's address follows the open note. */
export const PATH_MESSAGE = 'moss-next:path';

/** The device sign-in's client id (better-auth's device authorization); the site admits it beside the CLI's. */
export const PLUGIN_DEVICE_CLIENT = 'moss-next-bb';
