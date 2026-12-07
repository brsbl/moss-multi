// Per-page census, installed before the first navigation (S-test §3.3): console, page errors, HTTP >= 400,
// failed requests, doc sockets and the build stamps of every document load.
import type { Page } from '@playwright/test';
import { DOC_SOCKET_PATH, NAMES } from './contract.ts';
import { readStamps } from './detectors.js';

export interface ConsoleEntry { type: string; text: string; url: string; at: number }
export interface PageError { message: string; stack: string; at: number }
export interface HttpEntry { status: number; method: string; url: string; at: number }
export interface FailedRequest { method: string; url: string; failure: string; at: number }
export interface SocketEntry {
  url: string; docId: string; epoch: number; openedAt: number; closedAt: number | null; error: string | null;
  /** The close the page heard (`code reason`), or that it asked for (`asked code`), so a reopen names its cause. */
  close: string | null;
}
export interface StampEntry {
  url: string; status: number | null; meta: string | null; client: string | null; at: number;
  /** The final read found the document still loading, or lost it mid-read: its stamps were never checked. */
  unchecked?: true;
}

/** How long the final stamp read waits for the current document to finish loading (the expect timeout). */
const FINAL_LOAD_MS = 10_000;

/** The page reports each doc socket it closes through this binding (Telemetry.install). */
const PAGE_CLOSE_BINDING = '__e2eDocSocketClosed';
/** The page reports each doc socket's close event, code and reason, through this binding. */
const PAGE_CLOSE_CODE_BINDING = '__e2eDocSocketCloseCode';

export class Telemetry {
  readonly console: ConsoleEntry[] = [];
  readonly pageErrors: PageError[] = [];
  readonly http: HttpEntry[] = [];
  readonly failed: FailedRequest[] = [];
  readonly sockets: SocketEntry[] = [];
  readonly stamps: StampEntry[] = [];
  /** Document loads so far; sockets are counted per (doc, epoch), because a reload is a new document. */
  epoch = 0;
  /** Resolves once the page-side hooks are registered; await it before the first navigation. */
  ready: Promise<void> = Promise.resolve();
  private documentStatus: number | null = null;
  private pending: Promise<void>[] = [];

  /**
   * `routed`: the context's doc sockets run through a routeWebSocket proxy (a severable actor). The page's own
   * sockets are then mocks CDP never sees (it sees only the proxy's server legs), so the proxy reports each one
   * through routedSocket instead.
   *
   * A socket counts as closed from the moment the page closes it: a browser holds a socket it closed in its closing
   * handshake until the far end answers (up to a minute when the server is stopped), and the page no longer holds it.
   */
  static install(page: Page, { routed = false } = {}): Telemetry {
    const t = new Telemetry();
    if (!routed) {
      t.ready = Promise.all([
        page.exposeBinding(PAGE_CLOSE_BINDING, (_source, url: unknown, at: unknown, code: unknown) => {
          if (typeof url === 'string') t.pageClosed(url, typeof at === 'number' ? at : Date.now(), `asked ${typeof code === 'number' ? code : '-'}`);
        }),
        page.exposeBinding(PAGE_CLOSE_CODE_BINDING, (_source, url: unknown, close: unknown) => {
          if (typeof url === 'string' && typeof close === 'string') t.closeHeard(url, close);
        }),
        page.addInitScript(
          ({ path, binding, codeBinding }) => {
            const bindings = window as unknown as Record<string, ((...args: unknown[]) => unknown) | undefined>;
            const close = WebSocket.prototype.close;
            WebSocket.prototype.close = function (this: WebSocket, code?: number, reason?: string) {
              try {
                if (this.readyState < WebSocket.CLOSING && new URL(this.url).pathname.startsWith(path)) void bindings[binding]?.(this.url, Date.now(), code);
              } catch {
                // the census never breaks the page
              }
              return close.call(this, code, reason);
            };
            const Native = window.WebSocket;
            window.WebSocket = class extends Native {
              constructor(url: string | URL, protocols?: string | string[]) {
                super(url, protocols);
                if (!new URL(this.url).pathname.startsWith(path)) return;
                Native.prototype.addEventListener.call(this, 'close', (event: Event) => {
                  const { code, reason } = event as CloseEvent;
                  try {
                    void bindings[codeBinding]?.(this.url, `${code} ${reason}`.trim());
                  } catch {
                    // the census never breaks the page
                  }
                });
              }
            };
          },
          { path: DOC_SOCKET_PATH, binding: PAGE_CLOSE_BINDING, codeBinding: PAGE_CLOSE_CODE_BINDING },
        ),
      ]).then(() => undefined);
    }
    page.on('console', (message) => {
      if (message.type() !== 'error' && message.type() !== 'warning') return;
      t.console.push({ type: message.type(), text: message.text(), url: message.location().url ?? '', at: Date.now() });
    });
    page.on('pageerror', (error) => t.pageErrors.push({ message: error.message, stack: error.stack ?? '', at: Date.now() }));
    page.on('response', (response) => {
      const request = response.request();
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        t.documentStatus = response.status();
        t.epoch += 1;
      }
      if (response.status() >= 400) t.http.push({ status: response.status(), method: request.method(), url: response.url(), at: Date.now() });
    });
    page.on('requestfailed', (request) =>
      t.failed.push({ method: request.method(), url: request.url(), failure: request.failure()?.errorText ?? '', at: Date.now() }),
    );
    page.on('websocket', (socket) => {
      if (routed) return;
      const entry = t.socketOpened(socket.url());
      if (!entry) return;
      socket.on('close', () => { entry.closedAt ??= Date.now(); });
      socket.on('socketerror', (error) => { entry.error = String(error); });
    });
    page.on('load', () => {
      t.pending.push(t.stamp(page));
    });
    return t;
  }

  /** Records a doc socket the page opened now; null for any other socket. */
  socketOpened(url: string): SocketEntry | null {
    const path = new URL(url).pathname;
    if (!path.startsWith(DOC_SOCKET_PATH)) return null;
    const entry: SocketEntry = {
      url,
      docId: decodeURIComponent(path.slice(DOC_SOCKET_PATH.length).split('/')[0]),
      epoch: this.epoch,
      openedAt: Date.now(),
      closedAt: null,
      error: null,
      close: null,
    };
    this.sockets.push(entry);
    return entry;
  }

  /** The page closed the doc socket at `url` at page time `at` (each socket's URL carries its own `_pk`). */
  pageClosed(url: string, at: number, close: string | null = null): void {
    const entry = [...this.sockets].reverse().find((socket) => socket.url === url && socket.closedAt === null);
    if (!entry) return;
    entry.closedAt = Math.max(entry.openedAt, at);
    entry.close ??= close;
  }

  /** The page heard the doc socket at `url` close with `close` (`code reason`). */
  closeHeard(url: string, close: string): void {
    const entry = [...this.sockets].reverse().find((socket) => socket.url === url && (socket.close === null || socket.close.startsWith('asked')));
    if (entry) entry.close = entry.close ? `${entry.close}, then ${close}` : close;
  }

  /** A routed page socket, as the proxy saw it open; `closed()` records its close, once. */
  routedSocket(url: string): { closed(): void } {
    const entry = this.socketOpened(url);
    return {
      closed() {
        if (entry && entry.closedAt === null) {
          entry.closedAt = Date.now();
          entry.close ??= 'closed at the proxy';
        }
      },
    };
  }

  /** Waits for stamp reads started by load events. */
  async settle(): Promise<void> {
    await Promise.all(this.pending);
  }

  /**
   * Records the current document's build stamps; a page that navigates away mid-read is skipped, and so is a read
   * that runs in a document still loading: a load's read can run in the next document while it parses (an invite
   * page leaves for what it shares as it loads). That document's own load records its stamps.
   */
  async stamp(page: Page): Promise<void> {
    try {
      const { meta, client, loaded } = await page.evaluate(readStamps, { names: NAMES });
      if (!loaded) return;
      this.stamps.push({ url: page.url(), status: this.documentStatus, meta, client, at: Date.now() });
    } catch {
      // navigated or closed; the next load records its own stamps
    }
  }

  /**
   * The last read, at the end of a journey: waits for the current document to finish loading, then records its stamps.
   * A navigation still in flight is waited through: a read that the next document's commit throws away, or that finds
   * the next document still loading, waits for that document's load and reads again, until a loaded document reads or
   * FINAL_LOAD_MS ends. A document still loading at the deadline is recorded as unchecked and never passed over.
   */
  async finalStamp(page: Page): Promise<void> {
    const deadline = Date.now() + FINAL_LOAD_MS;
    let read: { meta: string | null; client: string | null; loaded: boolean } | null = null;
    for (;;) {
      await page.waitForLoadState('load', { timeout: Math.max(1, deadline - Date.now()) }).catch(() => undefined);
      read = await page.evaluate(readStamps, { names: NAMES }).catch(() => null);
      if (page.isClosed()) return;
      if (read?.loaded || Date.now() >= deadline) break;
    }
    this.stamps.push({
      url: page.url(), status: this.documentStatus, meta: read?.meta ?? null, client: read?.client ?? null, at: Date.now(),
      ...(read?.loaded ? {} : { unchecked: true as const }),
    });
  }
}
