import { afterEach, expect, it, vi } from 'vitest';
import { createAuthStore } from './auth-state.ts';
import { subscribeWorkspace } from './workspace-channel.ts';

class Socket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readyState = 1;
  close = vi.fn();
  send = vi.fn();
}
afterEach(() => vi.useRealTimers());
/** The socket opens, and the server answers the probe it sends: it is connected. */
const opened = (socket: Socket) => {
  socket.onopen?.();
  socket.onmessage?.({ data: 'pong' });
};

it('stops synchronously before sign-out awaits confirmation or HTTP, ignores queued events and resumes a cancelled gesture', async () => {
  vi.useFakeTimers();
  let answer: (ok: boolean) => void = () => undefined;
  const confirm = new Promise<boolean>((resolve) => { answer = resolve; });
  const auth = createAuthStore({
    lookup: async () => ({ kind: 'signed-in', user: { id: 'ada', name: 'Ada', email: 'ada@example.invalid' } }),
    beforeSignOut: () => confirm, fetch: vi.fn(), leave: vi.fn(), setAppState: vi.fn(),
  });
  await auth.resolve();
  const sockets: Socket[] = [];
  const receive = vi.fn();
  const off = subscribeWorkspace({ auth, socket: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; },
    visible: () => true, onVisible: () => () => undefined }, receive);
  opened(sockets[0]);
  const queued = sockets[0].onmessage!;
  receive.mockClear();
  const signingOut = auth.signOut();
  expect(sockets[0].close).toHaveBeenCalledOnce();
  queued({ data: JSON.stringify({ type: 'meta', docIds: ['bound'], folderIds: [] }) });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(receive).not.toHaveBeenCalled();
  expect(sockets).toHaveLength(1);
  expect(sockets[0].send, 'only the probe it sent as it opened').toHaveBeenCalledTimes(1);
  answer(false);
  await signingOut;
  expect(sockets).toHaveLength(2);
  opened(sockets[1]);
  expect(receive).toHaveBeenCalledWith({ type: 'vaults' });
  off();
});

it('pings only while visible and refreshes missed metadata on reconnect; terminal closes never retry', async () => {
  vi.useFakeTimers();
  const auth = createAuthStore({ lookup: async () => ({ kind: 'signed-in', user: { id: 'ada', name: 'Ada', email: 'ada@example.invalid' } }),
    fetch: vi.fn(), leave: vi.fn(), setAppState: vi.fn() });
  await auth.resolve();
  let visible = true;
  const sockets: Socket[] = [];
  const receive = vi.fn();
  const off = subscribeWorkspace({ auth, socket: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; },
    visible: () => visible, onVisible: () => () => undefined }, receive);
  opened(sockets[0]);
  await vi.advanceTimersByTimeAsync(25_000);
  expect(sockets[0].send).toHaveBeenCalledTimes(2);
  sockets[0].onmessage?.({ data: 'pong' });
  visible = false;
  await vi.advanceTimersByTimeAsync(25_000);
  expect(sockets[0].send).toHaveBeenCalledTimes(2);
  sockets[0].onclose?.({ code: 1006 });
  await vi.advanceTimersByTimeAsync(1000);
  opened(sockets[1]);
  expect(receive).toHaveBeenCalledTimes(2);
  sockets[1].onclose?.({ code: 4402 });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sockets).toHaveLength(2);
  off();
});

it.each([4401, 4402])('keeps refusal %i terminal across visibility, online and auth notifications', async (code) => {
  vi.useFakeTimers();
  const auth = createAuthStore({ lookup: async () => ({ kind: 'signed-in', user: { id: 'ada', name: 'Ada', email: 'ada@example.invalid' } }),
    fetch: vi.fn(), leave: vi.fn(), setAppState: vi.fn() });
  await auth.resolve();
  let visible!: () => void;
  const sockets: Socket[] = [];
  const off = subscribeWorkspace({ auth, socket: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; },
    visible: () => true, onVisible: (cb) => { visible = cb; return () => undefined; } }, vi.fn());
  try {
    opened(sockets[0]);
    sockets[0].onclose?.({ code });
    visible();
    visible();
    await auth.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
    expect(sockets[0].send, 'only the probe it sent as it opened').toHaveBeenCalledTimes(1);
  } finally { off(); }
});

async function signedIn() {
  const auth = createAuthStore({ lookup: async () => ({ kind: 'signed-in', user: { id: 'ada', name: 'Ada', email: 'ada@example.invalid' } }),
    fetch: vi.fn(), leave: vi.fn(), setAppState: vi.fn() });
  await auth.resolve();
  return auth;
}

it('reconnects a black-holed socket however often the tab turns visible: only a pong proves it alive', async () => {
  vi.useFakeTimers();
  const auth = await signedIn();
  let visible!: () => void;
  const sockets: Socket[] = [];
  const off = subscribeWorkspace({ auth, socket: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; },
    visible: () => true, onVisible: (cb) => { visible = cb; return () => undefined; } }, vi.fn());
  try {
    sockets[0].onopen?.();
    // Nothing comes back on this socket; the tab keeps turning visible faster than the heartbeat's 60 s check.
    for (let toggle = 0; toggle < 12 && sockets.length === 1; toggle += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      visible();
    }
    await vi.advanceTimersByTimeAsync(16_000);
    expect(sockets[0].send, 'each return probes the socket').toHaveBeenCalledWith('ping');
    expect(sockets.length, 'the silent socket is replaced').toBeGreaterThan(1);
    expect(sockets[0].close).toHaveBeenCalled();
  } finally { off(); }
});

it('keeps a socket that answers its visibility probe', async () => {
  vi.useFakeTimers();
  const auth = await signedIn();
  let visible!: () => void;
  const sockets: Socket[] = [];
  const off = subscribeWorkspace({ auth, socket: () => { const s = new Socket(); s.send = vi.fn(() => queueMicrotask(() => s.onmessage?.({ data: 'pong' }))); sockets.push(s); return s as unknown as WebSocket; },
    visible: () => true, onVisible: (cb) => { visible = cb; return () => undefined; } }, vi.fn());
  try {
    sockets[0].onopen?.();
    for (let toggle = 0; toggle < 12; toggle += 1) {
      await vi.advanceTimersByTimeAsync(10_000);
      visible();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    expect(sockets).toHaveLength(1);
  } finally { off(); }
});

it('reconciles a healthy channel in full on a bounded period, so one lost notification cannot leave metadata stale', async () => {
  vi.useFakeTimers();
  const auth = await signedIn();
  const sockets: Socket[] = [];
  const receive = vi.fn();
  const off = subscribeWorkspace({ auth, socket: () => { const s = new Socket(); s.send = vi.fn(() => queueMicrotask(() => s.onmessage?.({ data: 'pong' }))); sockets.push(s); return s as unknown as WebSocket; },
    visible: () => true, onVisible: () => () => undefined }, receive);
  try {
    opened(sockets[0]);
    expect(receive).toHaveBeenCalledWith({ type: 'vaults' });
    receive.mockClear();
    // A meta publication was dropped; pongs keep arriving, so the socket is healthy and never reconnects.
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(sockets).toHaveLength(1);
    expect(receive, 'a full refresh on a healthy channel').toHaveBeenCalledWith({ type: 'vaults' });
    const reconciles = receive.mock.calls.length;
    expect(reconciles, 'bounded: no more than one a minute').toBeLessThanOrEqual(5);
  } finally { off(); }
});

it('says when a socket is opening, until it opened and asked its reconcile or failed', async () => {
  vi.useFakeTimers();
  const auth = await signedIn();
  const sockets: Socket[] = [];
  const said: string[] = [];
  const receive = vi.fn(() => { said.push('reconcile'); });
  const deps = { auth, socket: () => { const s = new Socket(); sockets.push(s); return s as unknown as WebSocket; },
    visible: () => true, onVisible: () => () => undefined, onConnecting: (value: boolean) => { said.push(`connecting ${value}`); } };
  const off = subscribeWorkspace(deps as Parameters<typeof subscribeWorkspace>[0], receive);
  try {
    expect(said).toEqual(['connecting true']);
    opened(sockets[0]);
    expect(said, 'the reconcile is asked before the opening ends').toEqual(['connecting true', 'reconcile', 'connecting false']);
    sockets[0].onclose?.({ code: 1006 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(said.slice(3)).toEqual(['connecting true']);
    sockets[1].onerror?.();
    expect(said.slice(3), 'a failed opening ends too').toEqual(['connecting true', 'connecting false']);
  } finally { off(); }
});

it('waits for a socket a host answers asynchronously, and closes one that arrives after the channel stopped', async () => {
  vi.useFakeTimers();
  const auth = createAuthStore({ lookup: async () => ({ kind: 'signed-in', user: { id: 'ada', name: 'Ada', email: 'ada@example.invalid' } }),
    fetch: vi.fn(), leave: vi.fn(), setAppState: vi.fn() });
  await auth.resolve();
  const answers: ((socket: Socket) => void)[] = [];
  const connecting = vi.fn();
  const receive = vi.fn();
  const off = subscribeWorkspace({ auth, socket: () => new Promise<WebSocket>((resolve) => { answers.push((s) => resolve(s as unknown as WebSocket)); }),
    visible: () => true, onVisible: () => () => undefined, onConnecting: connecting }, receive);
  expect(connecting).toHaveBeenLastCalledWith(true);
  const first = new Socket();
  answers[0](first);
  await vi.advanceTimersByTimeAsync(0);
  opened(first);
  expect(receive).toHaveBeenCalledWith({ type: 'vaults' });
  first.onclose?.({ code: 1006 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(answers).toHaveLength(2);
  off();
  const late = new Socket();
  answers[1](late);
  await vi.advanceTimersByTimeAsync(0);
  expect(late.close).toHaveBeenCalledOnce();
  expect(late.onopen).toBeNull();
});

it('backs off while the server never answers an open, and refreshes once when it does', async () => {
  vi.useFakeTimers();
  const auth = await signedIn();
  const sockets: Socket[] = [];
  const opens: number[] = [];
  const closes: number[] = [];
  const receive = vi.fn();
  const off = subscribeWorkspace({ auth, socket: () => { const s = new Socket(); sockets.push(s); opens.push(Date.now()); return s as unknown as WebSocket; },
    visible: () => true, onVisible: () => () => undefined }, receive);
  try {
    // Through bb the page's socket opens, then closes as the site behind it stays down.
    for (let failed = 0; failed < 5; failed += 1) {
      const socket = sockets.at(-1)!;
      socket.onopen?.();
      closes.push(Date.now());
      socket.onclose?.({ code: 4408 });
      await vi.advanceTimersByTimeAsync(20_000);
    }
    expect(opens.slice(1).map((at, index) => at - closes[index]), 'each wait longer than the last').toEqual([1000, 2000, 4000, 8000, 15_000]);
    expect(receive, 'no refresh while nothing answered').not.toHaveBeenCalled();
    opened(sockets.at(-1)!);
    expect(receive).toHaveBeenCalledTimes(1);
  } finally { off(); }
});
