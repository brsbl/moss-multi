import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as Y from 'yjs';
import { AckCoalescer } from './persistence.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

function coalescer() {
  const sent: { socket: object; payloads: string[] }[] = [];
  const acks = new AckCoalescer<object>((socket, _deletes, payloads) => sent.push({ socket, payloads: [...payloads.keys()] }), 250);
  return { acks, sent };
}

/** The flush is cast: the method is new, and a coalescer without it must fail the test, not the type check. */
const flush = (acks: AckCoalescer<object>, socket: object) => (acks as unknown as { flush(socket: object): void }).flush(socket);

describe('AckCoalescer.flush', () => {
  it("sends a socket's pending ack at once, once, and not again when its window closes", () => {
    const { acks, sent } = coalescer();
    const socket = {};
    const other = {};
    acks.schedule(socket, Y.createDeleteSet());
    acks.schedule(socket, undefined, 'payload-1', new Map([[1, 3]]));
    acks.schedule(other);
    flush(acks, socket);
    expect(sent, 'the flushed socket hears its ack now, with its payload').toEqual([{ socket, payloads: ['payload-1'] }]);
    flush(acks, socket);
    vi.advanceTimersByTime(250);
    expect(sent, 'no second ack for the flushed socket; the other socket keeps its own window').toEqual([
      { socket, payloads: ['payload-1'] },
      { socket: other, payloads: [] },
    ]);
  });

  it('sends nothing when nothing is pending, or after cancel', () => {
    const { acks, sent } = coalescer();
    const idle = {};
    const dropped = {};
    flush(acks, idle);
    acks.schedule(dropped);
    acks.cancel(dropped);
    flush(acks, dropped);
    vi.advanceTimersByTime(250);
    expect(sent).toEqual([]);
  });
});
