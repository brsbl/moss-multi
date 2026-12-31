// A note's uploaded media on the web (A§16): `assets/<file>` in moss's markdown loads from
// `/api/docs/<note>/assets/<file>`, the share link the page was opened with riding along. Only a single file under
// `assets/` is uploaded media; deeper paths (moss's `.moss-cache` previews) and video thumbnails are files moss
// desktop derives beside a note, which the web never has.

import { isDesktopDerived } from '@moss-multi/protocol/media';
import { forgetPastedShare, rememberPastedShare } from './pasted-shares.ts';
import { appShareToken, platform } from '../platform/index.ts';

export interface WebAsset {
  /** The URL as it appeared. */
  url: string;
  noteId: string;
  filename: string;
  /** moss's note-relative form, `assets/<file>`. */
  relativePath: string;
}

const UPLOADED = /^(?:\.\/)?assets\/([^/\\?#]+)$/;
const ROUTE = /^\/api\/docs\/([^/?#]+)\/assets\/([^/?#]+)(?:\?[^#]*)?$/;

/** The page's share link (A§8: the token rides every request for the doc). */
export const shareToken = (): string | null => {
  if (platform.kind !== 'web') return appShareToken();
  const search = (globalThis as { location?: { search?: string } }).location?.search ?? '';
  return new URLSearchParams(search).get('share');
};

/** The uploaded file a note-relative path names, or null when the web cannot have it. */
export function uploadedFilename(src: string): string | null {
  const name = UPLOADED.exec(src.trim())?.[1];
  return name && !isDesktopDerived(name) ? name : null;
}

const VERSION_PREVIEW = '#version-';

/** The editor id a version shown read-only in History renders under: distinct from the live note's, its media the note's. */
export const versionPreviewNoteId = (docId: string, versionId: string): string => `${docId}${VERSION_PREVIEW}${versionId}`;

/** The note whose files an editor id shows: a version preview's are its note's. */
const assetOwner = (noteId: string): string => {
  const at = noteId.indexOf(VERSION_PREVIEW);
  return at > 0 ? noteId.slice(0, at) : noteId;
};

/** The asset route for a note's uploaded file. */
export function webAssetUrl(noteId: string, filename: string): string {
  const share = shareToken();
  return platform.address.resource(`/api/docs/${encodeURIComponent(assetOwner(noteId))}/assets/${encodeURIComponent(filename)}${share ? `?share=${encodeURIComponent(share)}` : ''}`);
}

/** A same-origin URL, absolute or root-relative, as the app route it names: on a host that serves the API elsewhere
 * (the bb plugin's /m-api?p=…), the route it carries. */
function appRoute(url: string): string | null {
  let path = url;
  if (/^https?:\/\//i.test(url)) {
    const origin = (globalThis as { location?: { origin?: string } }).location?.origin;
    try {
      const parsed = new URL(url);
      if (!origin || parsed.origin !== origin) return null;
      path = `${parsed.pathname}${parsed.search}`;
    } catch {
      return null;
    }
  }
  return platform.kind === 'web' ? path : platform.address.appPath(path) ?? path;
}

/** A same-origin asset route URL, absolute or root-relative, read back to its note and file. */
export function parseWebAssetUrl(url: string): WebAsset | null {
  const route = appRoute(url);
  const match = route === null ? null : ROUTE.exec(route);
  if (!match) return null;
  try {
    const noteId = decodeURIComponent(match[1]);
    const filename = decodeURIComponent(match[2]);
    return { url, noteId, filename, relativePath: `assets/${filename}` };
  } catch {
    return null;
  }
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Asset URLs in HTML: the route itself, and on a host that serves it elsewhere, that address of it too. */
function assetUrls(): RegExp {
  const direct = String.raw`\/api\/docs\/[^\s"'<>/]+\/assets\/[^\s"'<>]+`;
  const served = platform.address.resource('/api/docs/');
  const hosted = served === '/api/docs/' ? '' : `|${escapeRegExp(served)}[^\\s"'<>]+`;
  return new RegExp(String.raw`(?:https?:\/\/[^\s"'<>/]+)?(?:${direct}${hosted})`, 'gi');
}

/**
 * Every distinct asset route URL in clipboard HTML, as moss finds `moss-asset://` URLs there. The share link each
 * carries is kept for the cross-note copy (pasted-shares.ts).
 */
export function webAssetsInHtml(html: string): WebAsset[] {
  const found: WebAsset[] = [];
  const seen = new Set<string>();
  for (const [url] of html.matchAll(assetUrls())) {
    if (seen.has(url)) continue;
    const asset = parseWebAssetUrl(url);
    if (!asset) continue;
    seen.add(url);
    const share = new URLSearchParams(/\?([^#]*)/.exec(appRoute(url.replace(/&amp;/g, '&')) ?? '')?.[1] ?? '').get('share');
    if (share) rememberPastedShare(asset.noteId, asset.relativePath, share);
    else forgetPastedShare(asset.noteId, asset.relativePath);
    found.push(asset);
  }
  return found;
}
