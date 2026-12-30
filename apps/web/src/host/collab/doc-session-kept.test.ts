// @vitest-environment jsdom
// The doc session's side of the keep rule (T9.57, A§10.12): it names its window on the socket, answers the server's
// marks, offers back what the server hands back or refuses for a block it already let go, and records kept words.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';

const sockets: FakeSocket[] = [];
class FakeSocket extends EventTarget {
  static OPEN = 1;
  static CONNECTING = 0;
  static CLOSED = 3;
  static CLOSING = 2;
  readonly OPEN = 1;
  readyState = 0;
  sent: unknown[] = [];
  closes: number[] = [];
  constructor(readonly url: string) { super(); sockets.push(this); }
  send(frame: unknown) { this.sent.push(frame); }
  close(code = 1000) { this.closes.push(code); this.readyState = 2; }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')); }
  ended(code: number) { this.readyState = 3; this.dispatchEvent(new CloseEvent('close', { code })); }
}
vi.stubGlobal('WebSocket', FakeSocket);
const { DocSession } = await import('./doc-session.ts');
const { clearTerminal } = await import('./terminal.ts');
const { unsavedOf } = await import('./suggest/mode.ts');
const { UnsentKeeper } = await import('./unsent/keeper.ts');
// keep-api:start
const { keptWordsOf } = await import('./kept-words.ts');
// keep-api:end

let docs = 0;
let docId = '';
let session: InstanceType<typeof DocSession>;
const others: InstanceType<typeof DocSession>[] = [];
const latest = () => sockets[sockets.length - 1];
const base64 = (bytes: Uint8Array) => btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''));
/** A server event on `socket`, as y-partyserver unicasts one. */
function serverEvent(socket: FakeSocket, event: object): void {
  socket.dispatchEvent(new MessageEvent('message', { data: '__YPS:' + JSON.stringify(event) }));
}
/** The server's ack of this window's writes up to `clock` (all of them when absent). */
function ack(socket: FakeSocket, clock?: number): void {
  const sv = clock === undefined ? Y.encodeStateVector(session.doc) : Y.encodeStateVector(new Map([[session.doc.clientID, clock]]));
  serverEvent(socket, { t: 'ack', sv: base64(sv) });
}
/** The marks this window answered on `socket`, in order. */
function seen(socket: FakeSocket): number[] {
  const out: number[] = [];
  for (const frame of socket.sent) {
    if (typeof frame !== 'string') continue;
    try {
      const event = JSON.parse(frame.replace(/^__YPS:/, '')) as { t?: unknown; n?: unknown };
      if (event.t === 'seen' && typeof event.n === 'number') out.push(event.n);
    } catch {
      // not an event
    }
  }
  return out;
}
const clock = () => Y.getState(session.doc.store, session.doc.clientID);
/** A line of the note with `text` typed into it by this window. */
function typeLine(index: number, text: string): Y.XmlText {
  const line = new Y.XmlText();
  session.doc.get('root', Y.XmlText).insertEmbed(index, line);
  line.insert(0, text);
  return line;
}
const param = (socket: FakeSocket, name: string) => new URL(socket.url).searchParams.get(name);

beforeEach(async () => {
  vi.useFakeTimers();
  sockets.length = 0;
  docId = 'kept-doc-' + ++docs;
  clearTerminal(docId);
  session = new DocSession(docId);
  await session.provider.connect();
  latest().open();
  session.provider.synced = true;
});
afterEach(() => {
  session.dispose();
  for (const other of others.splice(0)) other.dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('marks and receipts', () => {
  it('names its window on the doc socket', () => {
    expect(param(latest(), 'window')).toMatch(/\S/);
  });

  it('answers a mark after a turn when it has typed nothing', async () => {
    const socket = latest();
    serverEvent(socket, { t: 'mark', n: 4 });
    expect(seen(socket)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(seen(socket)).toEqual([4]);
  });

  it('answers a mark once the server acks what it typed before hearing it, and only once', async () => {
    const socket = latest();
    typeLine(0, 'typed');
    const heardAt = clock();
    serverEvent(socket, { t: 'mark', n: 12 });
    await vi.advanceTimersByTimeAsync(1);
    expect(seen(socket)).toEqual([]);
    ack(socket, heardAt - 1);
    expect(seen(socket)).toEqual([]);
    typeLine(1, 'after the mark');
    ack(socket, heardAt);
    expect(seen(socket)).toEqual([12]);
    ack(socket);
    expect(seen(socket)).toEqual([12]);
  });

  it('does not answer on a new socket a mark the old one heard', async () => {
    const socket = latest();
    typeLine(0, 'typed');
    serverEvent(socket, { t: 'mark', n: 7 });
    await vi.advanceTimersByTimeAsync(1);
    socket.ended(1006);
    await vi.advanceTimersByTimeAsync(5_000);
    const fresh = latest();
    expect(fresh).not.toBe(socket);
    fresh.open();
    ack(fresh);
    expect(seen(fresh)).toEqual([]);
    expect(param(fresh, 'window'), 'the same window').toBe(param(socket, 'window'));
  });
});

describe('text handed back or refused', () => {
  it('offers back what the server hands back from an outdated tab', () => {
    serverEvent(latest(), { t: 'handback', blocks: ['from the old tab', 7, 'second'], at: Date.now() });
    expect(unsavedOf(docId).map((payload) => payload.blocks)).toEqual([['from the old tab', 'second']]);
  });

  it('offers back the unacked text and retires the window when words for a collected block are refused', async () => {
    const socket = latest();
    const windowId = param(socket, 'window');
    expect(windowId).toMatch(/\S/);
    const line = typeLine(0, 'saved part');
    ack(socket);
    line.insert(line.length, ' lost words');
    typeLine(1, 'second');
    const handBack = vi.spyOn(UnsentKeeper.prototype, 'handBack').mockResolvedValue();
    serverEvent(socket, { t: 'write-refused', reason: 'unresolved' });
    socket.ended(4409);
    // The device keeper offers the unacked text back (unsent/keeper.ts), as for any refusal.
    expect(handBack).toHaveBeenCalledWith('unresolved');
    expect(session.provider.shouldConnect).toBe(false);
    const next = new DocSession(docId);
    others.push(next);
    await next.provider.connect();
    expect(param(latest(), 'retires'), 'the next session names the retired window').toBe(windowId);
    expect(param(latest(), 'window')).not.toBe(windowId);
  });

  it('offers nothing and retires nothing on another refusal', async () => {
    const socket = latest();
    typeLine(0, 'typed');
    serverEvent(socket, { t: 'write-refused', reason: 'role' });
    socket.ended(4409);
    expect(unsavedOf(docId)).toEqual([]);
    const next = new DocSession(docId);
    others.push(next);
    await next.provider.connect();
    expect(param(latest(), 'retires')).toBeNull();
  });
});

// keep-api:start
describe('kept words', () => {
  const me = { principalId: 'p_me', name: 'Me', isAgent: false };
  const agent = { principalId: 'p_agent', name: 'Agent', isAgent: true };

  it('records a kept-words event with the block the pane shows', () => {
    session.self = 'p_me';
    session.keptNode = (block) => 'node-' + block.client + '-' + block.clock;
    serverEvent(latest(), { t: 'kept-words', block: { client: 5, clock: 9 }, writers: [me], deletedBy: agent, at: Date.now() });
    expect(keptWordsOf(docId)).toMatchObject([{ docId, block: { client: 5, clock: 9 }, nodeKey: 'node-5-9', mine: true, byMe: false, deletedBy: agent }]);
  });

  it('ignores a malformed one', () => {
    serverEvent(latest(), { t: 'kept-words', block: { client: 5, clock: 9 }, writers: [], deletedBy: null, at: Date.now() });
    expect(keptWordsOf(docId)).toEqual([]);
  });
});
// keep-api:end


describe('Back/Forward with unsent edits', () => {
  it('closes as a window that may come back, and reconnects when the page returns', async () => {
    const socket = latest();
    typeLine(0, 'typed before Back');
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    expect(socket.closes, 'not the clean close that ends the window').toEqual([4000]);
    const before = sockets.length;
    socket.ended(4000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets.length, 'no socket opens while the page is away').toBe(before);
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets.length, 'a new socket opens').toBeGreaterThan(before);
    expect(param(latest(), 'window'), 'the same window').toBe(param(socket, 'window'));
  });

  it('leaves an acked page alone', () => {
    const socket = latest();
    typeLine(0, 'acked');
    ack(socket);
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    expect(socket.closes).toEqual([]);
  });
});
