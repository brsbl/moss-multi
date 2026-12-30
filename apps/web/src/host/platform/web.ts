// The web site's host (types.ts): Moss at its own origin. Every address is the page's own, sockets need nothing more,
// files go through the browser. This is what the client did before the contract existed, unchanged.
import type { HostPlatform } from './types.ts';

export const PDF_EXPORT_FRAME_ATTR = 'data-pdf-export-frame';

function printInPlace(path: string): boolean {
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

function download(filename: string, body: Blob): void {
  const href = URL.createObjectURL(body);
  const link = Object.assign(document.createElement('a'), { href, download: filename });
  link.style.display = 'none';
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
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
  },
  sockets: {
    path: (path) => path,
    query: (_path, query) => query,
  },
  // Loaded when first asked, so this module stays light for the entry chunk's reads (collab/unacked.ts).
  files: { choose: (accept) => import('../media/uploads.ts').then(({ chooseFilesInBrowser }) => chooseFilesInBrowser(accept)), download, printInPlace },
  openExternal: (url) => {
    window.open(url, '_blank', 'noopener');
  },
  onCommand: () => () => undefined,
  unsentOnLeave: 'ask',
  outdated: 'reload',
  outdatedCopy: null,
  socialSignIn: 'redirect',
  inlineEmbeds: true,
};
