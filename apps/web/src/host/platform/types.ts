// The host contract (MIGRATION §1): the few things that differ between the apps built from this one client, the web
// site, the bb plugin and the desktop app. Everything else in the client is the same code in every app. One module
// implements this per app; platform/index.ts names the one this build carries. Host code reads the page's address,
// opens sockets and leaves the page only through it, never through window.location directly.
import type { RouterHistory } from '@tanstack/react-router';

export type HostKind = 'web' | 'bb-plugin' | 'desktop';

export interface HostAddress {
  /** The app's own address: the path, query and hash the app routes on ('/d/<id>?share=…'), wherever the page is. */
  current(): URL;
  /** An app path ('/d/<id>', '/login?next=…') as the address that opens that page in this app. */
  page(path: string): string;
  /** A root path the page loads or calls ('/api/…', '/frame/html') as the address this app serves it from. */
  resource(path: string): string;
  /** A same-origin address `resource` made, read back to the root path and query it carries; null for any other. */
  appPath(url: string): string | null;
  /** The origin of links meant for people (share links, Copy link): the Moss site. */
  publicOrigin(): string;
  /** The address that opens the app path `path` in a new window or tab of this app. */
  window(path: string): string;
}

export interface HostSockets {
  /** The path a socket for the app path `path` ('/parties/<party>/<room>', '/api/workspace/ws') opens on this host. */
  path(path: string): string;
  /** The socket's query for the app's own `query`. Asked once before every socket opens, so a host that admits each
   * socket with a single-use ticket fetches it here; it may answer asynchronously. */
  query(path: string, query: Record<string, string>): Record<string, string> | Promise<Record<string, string>>;
}

/** How a save ended: Moss says "Saved" only for 'saved'. A browser download can't tell, so the web answers 'saved'. */
export type SaveResult = 'saved' | 'canceled' | 'failed';

/** Save as PDF: the app hands the host what to print, and the host prints it its own way. */
export interface HostPrint {
  /** Keeps what to print (Moss's serialized note) and returns its id. */
  prepare(payload: Record<string, unknown>): string;
  /** What `prepare` kept under `id`, for the print page; null when it is gone. */
  job(id: string): unknown;
  /** Prints the job `id`, whose pictures load through the page's share link `share`; false when printing couldn't start. */
  print(id: string, share: string | null): boolean;
}

export interface HostFiles {
  /** The file chooser behind "/media → From computer"; `[]` when dismissed. */
  choose(accept: string): Promise<File[]>;
  /** Saves `body` where this app saves files: the browser's downloads, or a native save dialog. */
  download(filename: string, body: Blob): Promise<SaveResult>;
  print: HostPrint;
}

/** What the app gives its host when it starts (install). */
export interface HostApp {
  /** A native menu command ('new-note', 'new-window', 'edit-image-alt-text', …): the one way commands reach the app. */
  command(name: string): void;
  /** Whether the app may close now without losing words, the same decision as Reload (reload-guard.ts): it waits for
   * unsent words to be stored on the device; false means the person must be asked first. */
  mayLeave(): Promise<boolean>;
}

export interface HostPlatform {
  readonly kind: HostKind;
  /** Runs once, first thing in the client entry, before anything fetches or routes. */
  install(app: HostApp): void;
  address: HostAddress;
  /** The router's history; undefined uses the browser's own. */
  history?(): RouterHistory;
  sockets: HostSockets;
  files: HostFiles;
  /** Opens a link that leaves the app (a website, a provider's sign-in) where this app opens those. */
  openExternal(url: string): void;
  /** Who guards leaving with words not yet saved: 'browser', the page's own prompt on reload or close; 'host', the host,
   * which asks `HostApp.mayLeave` before it closes the window or quits. */
  leave: 'browser' | 'host';
  /** Where the signed-in session lives: 'browser', the site's cookies in this browser; 'host', the host's server
   * (the bb plugin), so the page has no cookie to check. */
  session: 'browser' | 'host';
  /** A server that has moved past this client: 'reload' loads the newer one; 'update-app' says this app needs updating,
   * since reloading would load the same client again. */
  outdated: 'reload' | 'update-app';
  /** What the note says when the server has moved past this client; null keeps Moss's own words. */
  outdatedCopy: string | null;
  /** Google and GitHub sign-in: 'redirect' to the provider in this page or a tab; 'device' through Moss's device sign-in. */
  socialSignIn: 'redirect' | 'device';
  /** Whether a web embed (a YouTube video) may play in a frame here, or opens outside from its preview instead. */
  inlineEmbeds: boolean;
}
