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
}

export interface HostSockets {
  /** The path a socket for the app path `path` ('/parties/<party>/<room>', '/api/workspace/ws') opens on this host. */
  path(path: string): string;
  /** The socket's query for the app's own `query`. Asked once before every socket opens, so a host that admits each
   * socket with a single-use ticket fetches it here; it may answer asynchronously. */
  query(path: string, query: Record<string, string>): Record<string, string> | Promise<Record<string, string>>;
}

export interface HostFiles {
  /** The file chooser behind "/media → From computer"; `[]` when dismissed. */
  choose(accept: string): Promise<File[]>;
  /** Saves `body` where this app saves files: the browser's downloads, or a native save. */
  download(filename: string, body: Blob): void;
  /** Prints the print page at the app path `path` from a hidden frame of this page; false when it cannot. */
  printInPlace(path: string): boolean;
}

export interface HostPlatform {
  readonly kind: HostKind;
  /** Runs once, first thing in the client entry, before anything fetches or routes. */
  install(): void;
  address: HostAddress;
  /** The router's history; undefined uses the browser's own. */
  history?(): RouterHistory;
  sockets: HostSockets;
  files: HostFiles;
  /** Opens a link that leaves the app (a website, a provider's sign-in) where this app opens those. */
  openExternal(url: string): void;
  /** Native menu commands ('new-note', 'new-window', …); the web has none. Returns the unsubscriber. */
  onCommand(listener: (command: string) => void): () => void;
  /** Leaving with words not yet sent: 'ask' lets the browser ask first; 'go' leaves, the words kept on the device. */
  unsentOnLeave: 'ask' | 'go';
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
