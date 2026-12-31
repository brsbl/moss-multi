import { expect, it, vi } from 'vitest';
import type { PluginSocket } from './sdk.ts';
import { QUEUE_BYTES, Queue, RETRY, closeForPage, relay } from './sockets.ts';

it("relays every failure as Moss's own retryable close, which bb's remote connection keeps", () => {
  for (const code of [1001, 1006, 1011, 1012, 1013, 1015]) expect(closeForPage(code)).toBe(RETRY);
  expect(RETRY).toBe(4408);
  // The site's own closes stay as they are: a normal close, and each designed 44xx.
  expect(closeForPage(1000)).toBe(1000);
  expect(closeForPage(4403)).toBe(4403);
  expect(closeForPage(4426)).toBe(4426);
});

it('holds at most its limit waiting for the other side', () => {
  const queue = new Queue(10);
  expect(queue.push('12345')).toBe(true);
  expect(queue.push(new Uint8Array(5))).toBe(true);
  expect(queue.push('x'), 'past the limit').toBe(false);
  expect(queue.drain()).toHaveLength(2);
  expect(queue.push('é'.repeat(5)), 'counted in bytes, not characters').toBe(true);
  expect(queue.push('x')).toBe(false);
});

it('passes the site\'s messages to the page, and closes for a retry on one past the cap', () => {
  const sites: { onmessage?: (event: { data: unknown }) => void; close: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 1;
    close = vi.fn();
    constructor() {
      sites.push(this as never);
    }
  });
  const page = { send: vi.fn(), close: vi.fn(), readyState: 1 } satisfies PluginSocket;
  relay('ws://moss.example/parties/doc-d-o/d1', {}, () => undefined).onOpen?.(page);
  sites[0].onmessage?.({ data: 'update' });
  expect(page.send).toHaveBeenCalledWith('update');
  sites[0].onmessage?.({ data: new ArrayBuffer(QUEUE_BYTES + 1) });
  expect(page.send).toHaveBeenCalledTimes(1);
  expect(page.close).toHaveBeenCalledWith(RETRY, 'too large');
  expect(sites[0].close).toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('counts the message being sent against the cap on what the site has not read', () => {
  const sites: { readyState: number; bufferedAmount: number; send: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }[] = [];
  vi.stubGlobal('WebSocket', class {
    readyState = 1;
    bufferedAmount = 0;
    send = vi.fn();
    close = vi.fn();
    constructor() {
      sites.push(this as never);
    }
  });
  const page = { send: vi.fn(), close: vi.fn(), readyState: 1 } satisfies PluginSocket;
  const handlers = relay('ws://moss.example/parties/doc-d-o/d1', {}, () => undefined);
  handlers.onOpen?.(page);
  sites[0].bufferedAmount = QUEUE_BYTES - 10;
  void handlers.onMessage?.(page, new Uint8Array(10));
  expect(sites[0].send, 'exactly at the cap').toHaveBeenCalledTimes(1);
  sites[0].bufferedAmount = QUEUE_BYTES - 10;
  void handlers.onMessage?.(page, new Uint8Array(11));
  expect(sites[0].send, 'one byte over').toHaveBeenCalledTimes(1);
  expect(page.close).toHaveBeenCalledWith(RETRY, 'backlog');
  vi.unstubAllGlobals();
});
