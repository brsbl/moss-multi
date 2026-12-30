// The routes and names the client build shares (packages/protocol/src/bb-plugin.ts), copied in when the plugin is
// packaged so the package stands alone. Kept equal by constants.test.ts.
export const PLUGIN_ID = 'moss-next';
export const PAGE_KEY_HEADER = 'x-moss-next-page';
export const PAGE_KEY_META = 'moss-next-page-key';
export const PAGE_ENDED_HEADER = 'x-moss-next-page-ended';
export const PUBLIC_ORIGIN_ATTR = 'data-moss-public-origin';
/** Route paths under bb's /api/v1/plugins/moss-next/http/. */
export const ROUTES = { page: '/m', static: '/mc', api: '/m-api', frame: '/m-frame', ticket: '/m-ticket', socket: '/m-socket' } as const;
