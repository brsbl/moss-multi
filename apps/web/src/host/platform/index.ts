/// <reference types="vite/client" />
// The host this build carries (types.ts), and the reads of the app's own address that host code shares.
import { bbPluginPlatform } from './bb-plugin.ts';
import type { HostPlatform } from './types.ts';
import { webPlatform } from './web.ts';

export type { HostPlatform } from './types.ts';

/** Chosen when the client is built (vite.config.ts, MOSS_HOST): each app's bundle carries only its own host. */
// Builds without Vite (the Worker under the workerd memory harness) have no import.meta.env, and are the web's.
export const platform: HostPlatform = typeof import.meta.env !== 'undefined' && import.meta.env.MOSS_HOST === 'bb-plugin' ? bbPluginPlatform : webPlatform;

/** The app's own path ('/d/<id>'); '/' where there is no page (SSR, tests without a window). */
export const appPathname = (): string => (typeof window === 'undefined' ? '/' : platform.address.current().pathname);

/** The app's own query ('?share=…'); '' where there is no page. */
export const appSearch = (): string => (typeof window === 'undefined' ? '' : platform.address.current().search);

/** The share token this page was opened with (`?share=`), or null. */
export const appShareToken = (): string | null => new URLSearchParams(appSearch()).get('share');

/** The app's own path and query, for a `next=` that comes back here. */
export const appHere = (): string => `${appPathname()}${appSearch()}`;

/** A socket for the app path `path` on this page's host, its query from `query` (HostSockets). */
export function openSocket(path: string, query: Record<string, string> = {}): WebSocket | Promise<WebSocket> {
  const url = (params: Record<string, string>) => {
    const search = new URLSearchParams(params).toString();
    return `${window.location.origin.replace(/^http/, 'ws')}${platform.sockets.path(path)}${search ? `?${search}` : ''}`;
  };
  const params = platform.sockets.query(path, query);
  return params instanceof Promise ? params.then((resolved) => new WebSocket(url(resolved))) : new WebSocket(url(params));
}
