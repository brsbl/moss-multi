// bb's address for Moss Next (/plugins/moss-next/notes/<subPath>?share=…) and the app path the Moss page shows, each
// read from the other. Only a note, a folder or the start are kept, so nothing else reaches the frame's address.
const APP_PATH = /^\/(?:(?:d|f)\/[^/?#]+)?$/;

/** The app path a panel address names: a note or folder and its share link, else the app's start. */
export function appPathOf(subPath: string, search = ''): string {
  const segments = subPath.split('/').filter(Boolean);
  let path: string;
  try {
    path = '/' + segments.map((segment) => encodeURIComponent(decodeURIComponent(segment))).join('/');
  } catch {
    return '/';
  }
  if (!APP_PATH.test(path)) return '/';
  const share = new URLSearchParams(search).get('share');
  return share ? `${path}?share=${encodeURIComponent(share)}` : path;
}

/** The panel address for an app path the frame reports, or null when it isn't one the panel keeps. */
export function panelAddressOf(path: unknown): { subPath: string; search: string } | null {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//') || path.includes('\\')) return null;
  const url = new URL(path, 'http://moss.invalid');
  if (!APP_PATH.test(url.pathname)) return null;
  let subPath: string;
  try {
    subPath = url.pathname.split('/').filter(Boolean).map((segment) => decodeURIComponent(segment)).join('/');
  } catch {
    return null;
  }
  const share = url.searchParams.get('share');
  return { subPath, search: share ? `?share=${encodeURIComponent(share)}` : '' };
}

