// A socket the page opens, carried to the Moss site with the session. bb doesn't say who opened a plugin socket, so
// each is admitted by a single-use ticket the page fetched from an owner-only route moments before (keys.ts).
import type { PluginSocket, PluginSocketHandlers } from './sdk.ts';

/**
 * Moss's own retryable close (packages/protocol sync.ts, CLOSE.heartbeat): the page reconnects with backoff. Every
 * failure is sent as this, since bb's remote connection turns 1011 and the other failure codes into 1000, which Moss
 * reads as an intentional close and never reconnects.
 */
export const RETRY = 4408;
/** The most bytes a socket may hold waiting for the other side; past it the socket closes for a retry. */
export const QUEUE_BYTES = 8 * 1024 * 1024;

/** A close from the site, as the page hears it: Moss's own codes and a normal close as they are, anything else a retry. */
export const closeForPage = (code: number): number => (code === 1000 || (code >= 3000 && code <= 4999) ? code : RETRY);
/** A close from the page, as the site hears it. */
const closeForSite = (code: number): number => (code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000);

const size = (data: string | Uint8Array): number => (typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength);

/** Messages waiting for the other side, at most QUEUE_BYTES of them. */
export class Queue {
  #items: (string | Uint8Array)[] = [];
  #bytes = 0;
  constructor(private readonly limit = QUEUE_BYTES) {}
  /** False when the message would take the queue past its limit; it is not kept. */
  push(data: string | Uint8Array): boolean {
    const bytes = size(data);
    if (this.#bytes + bytes > this.limit) return false;
    this.#items.push(data);
    this.#bytes += bytes;
    return true;
  }
  drain(): (string | Uint8Array)[] {
    const items = this.#items;
    this.#items = [];
    this.#bytes = 0;
    return items;
  }
}

function closeQuietly(socket: { close(code?: number, reason?: string): void }, code: number, reason = ''): void {
  try {
    socket.close(code, reason);
  } catch {
    // already closed
  }
}

export function relay(target: string, headers: Record<string, string>, log: (message: string) => void): PluginSocketHandlers {
  let upstream: WebSocket | null = null;
  let page: PluginSocket | null = null;
  const pending = new Queue();
  let closed = false;
  const fail = (reason: string) => {
    if (closed) return;
    closed = true;
    if (page) closeQuietly(page, RETRY, reason);
    if (upstream) closeQuietly(upstream, 1000);
  };
  return {
    onOpen(socket: PluginSocket) {
      page = socket;
      // Node's WebSocket (undici) takes request headers as an option.
      const ws = new (WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket)(target, { headers });
      ws.binaryType = 'arraybuffer';
      upstream = ws;
      ws.onopen = () => {
        for (const message of pending.drain()) ws.send(message);
      };
      ws.onmessage = (event) => {
        if (closed || socket.readyState !== 1) return;
        const data = typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer);
        // bb doesn't say how much is waiting on the page's socket, so each message from the site is held to the cap.
        if (size(data) > QUEUE_BYTES) return fail('too large');
        socket.send(data);
      };
      ws.onclose = (event) => {
        if (closed) return;
        closed = true;
        closeQuietly(socket, closeForPage(event.code), event.reason);
      };
      ws.onerror = () => {
        log('moss site socket failed');
        fail('upstream');
      };
    },
    onMessage(_socket, data) {
      if (closed) return;
      if (upstream?.readyState === 1) {
        // The site isn't reading: the page retries rather than the server holding without end.
        if (upstream.bufferedAmount + size(data) > QUEUE_BYTES) return fail('backlog');
        upstream.send(data);
      } else if (!pending.push(data)) fail('backlog');
    },
    onClose(_socket, event) {
      closed = true;
      if (upstream) closeQuietly(upstream, closeForSite(event.code), event.reason);
    },
  };
}
