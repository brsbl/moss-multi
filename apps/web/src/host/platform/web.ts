// The web site's host (types.ts): Moss at its own origin. Every address is the page's own, sockets need nothing more,
// files go through the browser. This is what the client did before the contract existed, unchanged.
import type { HostPlatform, HostPrint, SaveResult } from './types.ts';

export const PDF_EXPORT_FRAME_ATTR = 'data-pdf-export-frame';
/** The one PDF export job a tab holds: the next Save as PDF replaces it, so session storage never accumulates. */
const PDF_SESSION_KEY = 'moss-multi:pdf-export';

/** Prints the print page at `path` from a hidden frame of this page, which prints itself once ready (host/pdf-print.ts). */
export function printInPlace(path: string): boolean {
  document.querySelector(`iframe[${PDF_EXPORT_FRAME_ATTR}]`)?.remove();
  const frame = Object.assign(document.createElement('iframe'), { src: path, title: 'Save as PDF', tabIndex: -1 });
  frame.setAttribute(PDF_EXPORT_FRAME_ATTR, '');
  frame.setAttribute('aria-hidden', 'true');
  // Laid out at a page's width inside the viewport, under the app and transparent: a browser throttles an off-screen
  // frame's animation frames, which PdfExportApp waits on. It goes once printing ends.
  frame.style.cssText = 'position:fixed;left:0;top:0;width:1024px;height:768px;border:0;opacity:0;pointer-events:none;z-index:-1;';
  frame.addEventListener('load', () => frame.contentWindow?.addEventListener('afterprint', () => frame.remove(), { once: true }));
  document.body.appendChild(frame);
  return true;
}

/** Saves through the browser's downloads, which say nothing back: 'saved' once handed over. */
export async function download(filename: string, body: Blob): Promise<SaveResult> {
  const href = URL.createObjectURL(body);
  const link = Object.assign(document.createElement('a'), { href, download: filename });
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
  return 'saved';
}

function sessionStore(): Storage | null {
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

/** The opener's session storage, when an opener of this origin exists. */
function openerStore(): Storage | null {
  try {
    const opener = window.opener as Window | null;
    return opener && opener.location.origin === window.location.origin ? opener.sessionStorage : null;
  } catch {
    return null; // an opener on another origin
  }
}

/**
 * Browser print (R4): the job reaches the /pdf-export page through session storage, which a tab opened with an opener
 * copies (and can read from its opener); that page prints once Moss's PdfExportApp is ready. In a page another site
 * frames, a new tab holds none of the frame's session, so the print page is a hidden frame of this page instead.
 */
export function browserPrint(page: (path: string) => string, framed = () => window.self !== window.top): HostPrint {
  return {
    prepare: (payload) => {
      const id = crypto.randomUUID();
      try {
        sessionStore()?.setItem(PDF_SESSION_KEY, JSON.stringify({ id, payload }));
      } catch {
        // storage refused: the print page finds no job and says so
      }
      return id;
    },
    job: (id) => {
      for (const store of [sessionStore(), openerStore()]) {
        try {
          const held = JSON.parse(store?.getItem(PDF_SESSION_KEY) ?? 'null') as { id?: string; payload?: unknown } | null;
          if (held?.id === id) return held.payload ?? null;
        } catch {
          // unreadable: not this job
        }
      }
      return null;
    },
    print: (id, share) => {
      const query = new URLSearchParams({ pdfExportSessionId: id });
      if (share) query.set('share', share);
      const path = page(`/pdf-export?${query}`);
      return framed() ? printInPlace(path) : window.open(path, '_blank') !== null;
    },
  };
}

export const webPlatform: HostPlatform = {
  kind: 'web',
  install: () => undefined,
  address: {
    // From the same fields the client read before the contract (a test's window may carry no href).
    current: () => {
      const { pathname, search, hash, origin } = window.location;
      return new URL(`${pathname ?? '/'}${search ?? ''}${hash ?? ''}`, origin ?? 'http://moss.invalid');
    },
    page: (path) => path,
    resource: (path) => path,
    appPath: (url) => {
      const origin = (globalThis as { location?: { origin?: string } }).location?.origin ?? 'http://moss.invalid';
      try {
        const parsed = new URL(url, origin);
        return parsed.origin === origin ? `${parsed.pathname}${parsed.search}` : null;
      } catch {
        return null;
      }
    },
    publicOrigin: () => window.location.origin,
    window: (path) => new URL(path, window.location.origin).href,
  },
  sockets: {
    path: (path) => path,
    query: (_path, query) => query,
  },
  // Loaded when first asked, so this module stays light for the entry chunk's reads (collab/unacked.ts).
  files: { choose: (accept) => import('../media/uploads.ts').then(({ chooseFilesInBrowser }) => chooseFilesInBrowser(accept)), download, print: browserPrint((path) => path) },
  openExternal: (url) => {
    window.open(url, '_blank', 'noopener');
  },
  leave: 'browser',
  session: 'browser',
  outdated: 'reload',
  outdatedCopy: null,
  socialSignIn: 'redirect',
  inlineEmbeds: true,
};
