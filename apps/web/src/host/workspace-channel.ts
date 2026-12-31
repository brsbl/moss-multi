import { parseWorkspaceEvent, type WorkspaceEvent } from '@moss-multi/protocol/workspace';
import type { AuthStore } from './auth-state.ts';

export interface WorkspaceChannelDeps {
  auth: Pick<AuthStore, 'get' | 'subscribe'>;
  /** A new socket; a host that tickets each socket answers once it has one (platform/types.ts). */
  socket: () => WebSocket | Promise<WebSocket>;
  visible: () => boolean;
  onPause?: () => void;
  /** True while a socket is opening; false once it opened (after its reconcile) or failed, or the channel stopped. */
  onConnecting?: (connecting: boolean) => void;
  onVisible: (callback: () => void) => () => void;
}

/** A socket that has not answered a visibility probe in this long is replaced. */
export const PROBE_MS = 10_000;
/** A healthy, visible channel still asks for a full refresh this often, so one lost event cannot leave metadata stale. */
export const RECONCILE_MS = 120_000;

/** Reconnect catches up through REST; no document watch sockets. A visible channel reconciles every RECONCILE_MS. */
export function subscribeWorkspace(deps: WorkspaceChannelDeps, receive: (event: WorkspaceEvent) => void): () => void {
  let disposed = false;
  let terminal = false;
  let socket: WebSocket | null = null;
  /** The socket being asked for, while a host answers asynchronously; a stop forgets it. */
  let opening: object | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let heartbeat: ReturnType<typeof setInterval> | null = null;
  let probe: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;
  let lastPong = 0;
  let lastReconcile = 0;
  let connecting = false;
  const setConnecting = (value: boolean) => {
    if (connecting === value) return;
    connecting = value;
    deps.onConnecting?.(value);
  };
  const allowed = () => !disposed && !terminal && deps.auth.get().status === 'signed-in';
  const stop = () => {
    if (retry) clearTimeout(retry);
    if (heartbeat) clearInterval(heartbeat);
    if (probe) clearTimeout(probe);
    retry = null;
    heartbeat = null;
    probe = null;
    opening = null;
    const old = socket;
    socket = null;
    if (old) {
      old.onopen = old.onmessage = old.onclose = old.onerror = null;
      old.close();
    }
    setConnecting(false);
  };
  const reconnect = () => {
    stop();
    if (allowed()) retry = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 15_000));
  };
  function connect() {
    if (!allowed() || socket || opening) return;
    retry = null;
    let made: WebSocket | Promise<WebSocket>;
    try { made = deps.socket(); } catch { reconnect(); return; }
    if (!(made instanceof Promise)) { attach(made); return; }
    const asked = {};
    opening = asked;
    setConnecting(true);
    made.then((current) => {
      if (opening !== asked || !allowed()) { current.close(); return; }
      opening = null;
      attach(current);
    }, () => { if (opening === asked) reconnect(); });
  }
  function attach(current: WebSocket) {
    socket = current;
    setConnecting(true);
    // Connected once the server answers, not once the socket opens: through bb, the page's socket opens before the
    // site's (apps/bb-plugin), so an open alone resets nothing, and a site that is down is retried with backoff.
    let answered = false;
    const answer = () => {
      if (answered) return;
      answered = true;
      attempts = 0;
      // Includes the initial connection, covering changes between the boot read and this handshake.
      reconcile();
      setConnecting(false);
    };
    current.onopen = () => {
      if (!allowed() || socket !== current) return;
      lastPong = Date.now();
      current.send('ping');
      heartbeat = setInterval(() => {
        if (!deps.visible()) return;
        if (Date.now() - lastPong > 60_000) { reconnect(); return; }
        current.send('ping');
        if (Date.now() - lastReconcile >= RECONCILE_MS) reconcile();
      }, 25_000);
    };
    current.onmessage = (message) => {
      if (!allowed() || socket !== current) return;
      answer();
      if (message.data === 'pong') { lastPong = Date.now(); return; }
      try {
        const event = parseWorkspaceEvent(JSON.parse(String(message.data)));
        if (event) receive(event);
      } catch { /* Malformed frames never reach the bridge. */ }
    };
    current.onclose = (event) => {
      if (socket !== current) return;
      if (event.code === 4401 || event.code === 4402) { terminal = true; stop(); deps.onPause?.(); return; }
      reconnect();
    };
    current.onerror = () => { if (socket === current) reconnect(); };
  }
  const offAuth = deps.auth.subscribe(() => { if (allowed()) connect(); else { stop(); deps.onPause?.(); } });
  const reconcile = () => {
    lastReconcile = Date.now();
    receive({ type: 'vaults' });
  };
  // Only a pong proves the socket alive: a probe unanswered within PROBE_MS replaces it. Returning to the tab never
  // postpones the heartbeat's own check.
  const offVisible = deps.onVisible(() => {
    if (!allowed()) return;
    if (socket?.readyState === 1) {
      const probed = socket;
      const sentAt = Date.now();
      probed.send('ping');
      if (!probe) {
        probe = setTimeout(() => {
          probe = null;
          if (socket === probed && lastPong < sentAt) reconnect();
        }, PROBE_MS);
      }
      if (Date.now() - lastReconcile >= RECONCILE_MS) reconcile();
    } else if (!socket && !opening) { if (retry) clearTimeout(retry); connect(); }
  });
  connect();
  return () => { disposed = true; stop(); offAuth(); offVisible(); };
}
