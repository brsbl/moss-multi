// Sign-out asks first while this device keeps words of hers (device.ts keptOnDevice, comments.md §16): comment words
// are looked at on their own, so a page still starting, or a store that fails, still asks.
import { afterEach, expect, it, vi } from 'vitest';
import { keptOnDevice, memoryLocks, startDevice, useDeviceForTests, type Device } from './device.ts';
import { COMMENT_BYTES, COMMENT_PREFIX, Journal, type JournalStorage } from './journal.ts';

function memoryStorage(): JournalStorage {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (name) => items.get(name) ?? null,
    setItem: (name, value) => { items.set(name, value); },
    removeItem: (name) => { items.delete(name); },
  };
}

async function commentWords(storage: JournalStorage, account: string): Promise<void> {
  const key = await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, false, ['encrypt']);
  const comments = new Journal(storage, key, COMMENT_PREFIX, COMMENT_BYTES, true);
  await comments.ready();
  comments.write({ account, doc: 'note-1', owner: 'page-1', seq: 1, at: 1, protocol: 1 }, new TextEncoder().encode('{"box":"reply:r1","text":"Half a reply","at":1}'));
}

afterEach(() => vi.unstubAllGlobals());

it('asks while the page is still starting, a comment of hers kept by another tab', async () => {
  const storage = memoryStorage();
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('fetch', () => new Promise(() => undefined)); // the device key never comes
  await commentWords(storage, 'ada');
  startDevice('ada');
  expect(await keptOnDevice()).toBe(true);
});

it('asks when the store cannot say what it keeps', async () => {
  const failing = { list: () => Promise.reject(new Error('IndexedDB is gone')) };
  useDeviceForTests({ account: 'ada', locks: memoryLocks(), framed: false, store: failing } as unknown as Device);
  try {
    expect(await keptOnDevice()).toBe(true);
  } finally {
    useDeviceForTests(null);
  }
});
