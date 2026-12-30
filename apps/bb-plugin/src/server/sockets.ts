// A socket the page opens, carried to the Moss site with the session. bb doesn't say who opened a plugin socket, so
// each is admitted by a single-use ticket the page fetched from an owner-only route moments before (keys.ts).
import type { PluginSocket, PluginSocketHandlers } from './sdk.ts';

/** A close code the page may hear: the site's own (1000, 3000 and up), else a plain failure. */
const passed = (code: number, fallback: number) => (code === 1000 || (code >= 3000 && code <= 4999) ? code : fallback);

export function relay(target: string, headers: Record<string, string>, log: (message: string) => void): PluginSocketHandlers {
  let upstream: WebSocket | null = null;
  const pending: (string | Uint8Array)[] = [];
  let closed = false;
  return {
    onOpen(socket: PluginSocket) {
      // Node's WebSocket (undici) takes request headers as an option.
      const ws = new (WebSocket as unknown as new (url: string, options: { headers: Record<string, string> }) => WebSocket)(target, { headers });
      ws.binaryType = 'arraybuffer';
      upstream = ws;
      ws.onopen = () => { for (const message of pending.splice(0)) ws.send(message); };
      ws.onmessage = (event) => {
        if (socket.readyState !== 1) return;
        socket.send(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer));
      };
      ws.onclose = (event) => {
        if (closed) return;
        closed = true;
        try { socket.close(passed(event.code, 1011), event.reason); } catch { /* already closed */ }
      };
      ws.onerror = () => {
        if (closed) return;
        closed = true;
        log('moss site socket failed');
        try { socket.close(1011, 'upstream'); } catch { /* already closed */ }
      };
    },
    onMessage(_socket, data) {
      if (upstream?.readyState === 1) upstream.send(data);
      else if (pending.length < 1000) pending.push(data);
    },
    onClose(_socket, event) {
      closed = true;
      try { upstream?.close(passed(event.code, 1000), event.reason); } catch { /* already closed */ }
    },
  };
}
