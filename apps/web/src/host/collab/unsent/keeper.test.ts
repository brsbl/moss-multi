import { afterEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { MIN_CLIENT_PROTOCOL } from '@moss-multi/protocol/client-protocol';
import { bytesToBase64, type ServerEvent } from '@moss-multi/protocol/sync';
import { collectHomes, skeletonsOf } from '@moss-multi/sync/keep-rule';
import { PayloadDocs } from '@moss-multi/sync/payload-docs';
import { AckLedger } from '../acks.ts';
import { discardKept, memoryLocks, sealerFor, useDeviceForTests, type Device } from './device.ts';
import { Journal, type JournalStorage } from './journal.ts';
import { clearHandBacks, handedBack } from './handback.ts';
import { RESTORE_ORIGIN, UnsentKeeper } from './keeper.ts';
import { MemoryEditStore, type EditStore } from './store.ts';

const REMOTE = Symbol('remote');
type Ack = Extract<ServerEvent, { t: 'ack' }>;

/** One browser profile: its store, its locks and the account's key, shared by every tab of it. */
async function profile(account = 'ada', shared?: Omit<Device, 'account'>): Promise<Device> {
  if (shared) return { ...shared, account };
  const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const journal = new Journal(memoryStorage(), await crypto.subtle.generateKey({ name: 'AES-CTR', length: 256 }, false, ['encrypt']));
  await journal.ready();
  return { account, store: new MemoryEditStore(), locks: memoryLocks(), framed: false, journal, ...sealerFor(key) };
}

/** The origin's localStorage, as one browser profile's tabs share it. */
function memoryStorage(): JournalStorage & { values: () => string[] } {
  const items = new Map<string, string>();
  return {
    get length() { return items.size; },
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (name) => items.get(name) ?? null,
    setItem: (name, value) => { items.set(name, value); },
    removeItem: (name) => { items.delete(name); },
    values: () => [...items.values()],
  };
}

/** The DocDO's copy of the note. */
class Server {
  readonly doc = new Y.Doc();
  constructor(...paragraphs: string[]) {
    const root = this.doc.get('root', Y.XmlText);
    for (const text of paragraphs) {
      const block = new Y.XmlText();
      root.insertEmbed(root.length, block);
      block.insert(0, text);
    }
  }

  /** Applies a client's frame and answers with the ack it earns. */
  take(update: Uint8Array): Ack {
    Y.applyUpdate(this.doc, update);
    const ds = Y.decodeUpdate(update).ds;
    return { t: 'ack', sv: bytesToBase64(Y.encodeStateVector(this.doc)), ds: bytesToBase64(Y.encodeSnapshot(Y.createSnapshot(ds, new Map()))) };
  }

  text(): string {
    return blocksText(this.doc);
  }
}

const blocksText = (doc: Y.Doc): string =>
  doc.get('root', Y.XmlText).toDelta().map((op: { insert: unknown }) => (op.insert as Y.XmlText).toString()).join('\n');

/** A tab's session of the note: its doc synced from the server, its ack ledger and its keeper. */
class Tab {
  readonly doc = new Y.Doc();
  readonly ledger = new AckLedger();
  readonly keeper: UnsentKeeper;
  readonly sent: Uint8Array[] = [];

  constructor(readonly server: Server, device: Device | null, docId = 'note-1') {
    Y.applyUpdate(this.doc, Y.encodeStateAsUpdate(server.doc), REMOTE);
    this.keeper = new UnsentKeeper(docId, this.doc, new PayloadDocs(), Promise.resolve(device));
    this.doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === REMOTE) return;
      this.ledger.wrote(update);
      this.keeper.wrote(update);
      this.sent.push(update);
    });
  }

  block(index = 0): Y.XmlText {
    return this.doc.get('root', Y.XmlText).toDelta()[index].insert as Y.XmlText;
  }

  type(text: string, index = 0): void {
    const block = this.block(index);
    block.insert(block.length, text);
  }

  /** Delivers everything written so far and reads each ack. */
  deliver(): void {
    for (const update of this.sent.splice(0)) {
      const ack = this.server.take(update);
      this.ledger.acked(ack);
      this.keeper.settle(this.ledger);
    }
  }

  text(): string {
    return blocksText(this.doc);
  }
}

const restoreAll = { canWrite: true, arrival: async () => {} };
const pending = async (device: Device) => (await device.store.list(device.account)).filter((edit) => edit.state === 'pending');

afterEach(() => clearHandBacks());

describe('unsent edits kept on the device', () => {
  it('keeps each unacked write as it is made, and lets it go only once an ack covers it', async () => {
    const device = await profile();
    const tab = new Tab(new Server('Line one.'), device);
    tab.type(' typed');
    await tab.keeper.flushed();
    expect(await pending(device), 'kept before any ack').toHaveLength(1);
    const [stored] = await device.store.list(device.account);
    expect(new TextDecoder().decode(stored.sealed.data), 'sealed, not readable as stored').not.toContain('typed');
    tab.deliver();
    await tab.keeper.flushed();
    expect(await pending(device), 'the ack covers it').toHaveLength(0);
  });

  it('a delete waits for an ack that covers the delete, not just the state vector', async () => {
    const device = await profile();
    const server = new Server('Delete me.');
    const tab = new Tab(server, device);
    tab.block().delete(0, 6);
    await tab.keeper.flushed();
    // An ack of another write only: its state vector is the server's, its delete set is empty.
    tab.ledger.acked({ t: 'ack', sv: bytesToBase64(Y.encodeStateVector(server.doc)), ds: bytesToBase64(Y.encodeSnapshot(Y.createSnapshot(Y.createDeleteSet(), new Map()))) });
    tab.keeper.settle(tab.ledger);
    await tab.keeper.flushed();
    expect(await pending(device)).toHaveLength(1);
    tab.deliver();
    await tab.keeper.flushed();
    expect(await pending(device)).toHaveLength(0);
  });

  it('a write acked before it was stored is never stored', async () => {
    const device = await profile();
    const tab = new Tab(new Server('Fast.'), device);
    tab.type(' acked at once');
    tab.deliver();
    await tab.keeper.flushed();
    expect(await device.store.list(device.account)).toHaveLength(0);
  });

  it('a closed tab\'s words are sent once by the next session, whichever of two racing tabs claims them', async () => {
    const server = new Server('Shared line.');
    const device = await profile();
    const closed = new Tab(server, device);
    closed.type(' offline words');
    await closed.keeper.flushed();
    closed.keeper.dispose();
    const one = new Tab(server, await profile('ada', device));
    const two = new Tab(server, await profile('ada', device));
    await Promise.all([one.keeper.restore(restoreAll), two.keeper.restore(restoreAll)]);
    const restored = [one, two].filter((tab) => tab.text().includes('offline words'));
    expect(restored, 'exactly one tab took them').toHaveLength(1);
    restored[0].deliver();
    expect(server.text()).toBe('Shared line. offline words');
    await restored[0].keeper.flushed();
    expect(await device.store.list(device.account), 'nothing left once acked').toHaveLength(0);
    // A later tab finds them on the server, as any peer's words; nothing is applied twice.
    const late = new Tab(server, await profile('ada', device));
    await late.keeper.restore(restoreAll);
    expect(late.text()).toBe('Shared line. offline words');
  });

  it('restored writes go out as the session\'s own writes, under the restore origin, and keep their identity', async () => {
    const server = new Server('Line.');
    const device = await profile();
    const closed = new Tab(server, device);
    closed.type(' kept');
    const clientId = closed.doc.clientID;
    await closed.keeper.flushed();
    closed.keeper.dispose();
    const next = new Tab(server, await profile('ada', device));
    const origins: unknown[] = [];
    next.doc.on('update', (_update: Uint8Array, origin: unknown) => origins.push(origin));
    await next.keeper.restore(restoreAll);
    expect(origins).toEqual([RESTORE_ORIGIN]);
    expect(next.ledger.pending().length, 'the ledger holds them until acked').toBe(1);
    expect([...Y.parseUpdateMeta(next.ledger.pending()[0]).to.keys()], 'the closed tab\'s client id, so the server can never take them twice').toEqual([clientId]);
    await next.keeper.flushed();
    expect(await pending(device), 'still one kept edit: the claimed one, not a copy').toHaveLength(1);
  });

  it('a session that is still open keeps its words: no other tab claims them', async () => {
    const server = new Server('Line.');
    const device = await profile();
    const open = new Tab(server, device);
    open.type(' mine');
    await open.keeper.flushed();
    const other = new Tab(server, await profile('ada', device));
    await other.keeper.restore(restoreAll);
    expect(other.text()).toBe('Line.');
    expect(await pending(device)).toHaveLength(1);
  });

  it('another account on the same device never claims, reads or sends them', async () => {
    const server = new Server('Line.');
    const ada = await profile();
    const closed = new Tab(server, ada);
    closed.type(' ada wrote this');
    await closed.keeper.flushed();
    closed.keeper.dispose();
    const ben = new Tab(server, await profile('ben', ada));
    await ben.keeper.restore(restoreAll);
    expect(ben.text()).toBe('Line.');
    expect(handedBack('note-1'), 'nothing of hers is shown to him').toEqual([]);
    expect(await pending(ada)).toHaveLength(1);
  });

  it('words that cannot be written are handed back with what was typed: no write access', async () => {
    const server = new Server('Line.');
    const device = await profile();
    const closed = new Tab(server, device);
    closed.type(' handed back');
    await closed.keeper.flushed();
    closed.keeper.dispose();
    const viewer = new Tab(server, await profile('ada', device));
    await viewer.keeper.restore({ canWrite: false, arrival: async () => {}, revoked: async () => true });
    expect(viewer.text()).toBe('Line.');
    const [entry] = handedBack('note-1');
    expect(entry).toMatchObject({ docId: 'note-1', reason: 'revoked' });
    expect(entry.blocks.join(' ')).toContain('handed back');
    expect((await device.store.list(device.account)).map((edit) => edit.state), 'kept until dismissed').toEqual(['handed-back']);
  });

  it('a view-only open the server does not confirm (a share link, a stale role) leaves the words waiting, and a later restore that can write sends them', async () => {
    const server = new Server('Line.');
    const device = await profile();
    const closed = new Tab(server, device);
    closed.type(' still hers');
    await closed.keeper.flushed();
    closed.keeper.dispose();
    const viewer = new Tab(server, device);
    await viewer.keeper.restore({ canWrite: false, arrival: async () => {}, revoked: async () => false });
    expect(handedBack('note-1'), 'not offered back').toHaveLength(0);
    expect(await pending(device), 'still waiting on the device').toHaveLength(1);
    await viewer.keeper.restore(restoreAll);
    expect(viewer.text()).toBe('Line. still hers');
    viewer.deliver();
    await viewer.keeper.flushed();
    expect(server.text()).toBe('Line. still hers');
    expect(await pending(device)).toHaveLength(0);
  });

  it('a tab kept open picks up a closed tab\'s words as soon as that tab lets go, not at the next open', async () => {
    const server = new Server('Line.');
    const device = await profile();
    const open = new Tab(server, device);
    open.keeper.onMore(() => void open.keeper.restore(restoreAll));
    await open.keeper.restore(restoreAll);
    const closing = new Tab(server, device);
    closing.type(' from the closed tab');
    await closing.keeper.flushed();
    // The open tab hears of the new records and watches their owner's lock.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(open.text(), 'not while the other tab owns them').toBe('Line.');
    closing.keeper.dispose();
    await expect.poll(() => open.text()).toBe('Line. from the closed tab');
    open.deliver();
    await open.keeper.flushed();
    expect(server.text(), 'once').toBe('Line. from the closed tab');
    expect(await pending(device)).toHaveLength(0);
  });

  it('a lost store stops the keeping, and a session that ends leaves no listener on the store', async () => {
    const device = await profile();
    const store = device.store as MemoryEditStore;
    const kept = new Tab(new Server('Line.'), device);
    const lost = new Tab(new Server('Line.'), device);
    await Promise.all([kept.keeper.flushed(), lost.keeper.flushed()]);
    expect(store.lostListeners.size, 'each live session listens').toBe(2);
    kept.keeper.dispose();
    expect(store.lostListeners.size, 'an ended session is let go: the store holds neither it nor its doc').toBe(1);
    expect(lost.keeper.onDevice).toBe(true);
    store.lose();
    await lost.keeper.flushed();
    expect(lost.keeper.onDevice, 'the browser took the store away: the notice says "kept in this window"').toBe(false);
    lost.keeper.dispose();
    expect(store.lostListeners.size).toBe(0);
  });

  it('a record sealed under a key the account no longer has is removed, never sent or offered', async () => {
    const device = await profile();
    await device.store.add([{
      account: device.account, doc: 'note-1', owner: 'gone', seq: 0, state: 'pending', protocol: MIN_CLIENT_PROTOCOL, at: 0,
      sealed: { iv: new Uint8Array(12), data: new Uint8Array(48) },
    }]);
    const tab = new Tab(new Server('Line.'), device);
    await tab.keeper.restore(restoreAll);
    expect(tab.text()).toBe('Line.');
    expect(handedBack('note-1')).toHaveLength(0);
    expect(await device.store.list(device.account)).toHaveLength(0);
  });

  it('a write from a bundle the server no longer admits, or one that needs writes the server never got, is handed back', async () => {
    const server = new Server('Line.');
    const device = await profile();
    const closed = new Tab(server, device);
    closed.type(' old bundle');
    await closed.keeper.flushed();
    closed.keeper.dispose();
    const store = device.store as MemoryEditStore;
    for (const row of store.rows.values()) row.protocol = MIN_CLIENT_PROTOCOL - 1;
    const next = new Tab(server, await profile('ada', device));
    await next.keeper.restore(restoreAll);
    expect(next.text()).toBe('Line.');
    expect(handedBack('note-1').map((entry) => entry.reason)).toEqual(['outdated']);

    clearHandBacks();
    await store.clear(device.account);
    const gap = new Tab(server, device);
    gap.type(' first');
    await gap.keeper.flushed();
    // The first write is lost from the device; the second builds on it.
    store.rows.clear();
    gap.type(' second');
    await gap.keeper.flushed();
    gap.keeper.dispose();
    const after = new Tab(server, await profile('ada', device));
    await after.keeper.restore(restoreAll);
    expect(after.text()).toBe('Line.');
    expect(handedBack('note-1').map((entry) => entry.reason)).toEqual(['unresolved']);
  });

  it('words for a block the server has since collected are handed back, never applied where nothing shows them', async () => {
    const server = new Server('Kept line.', 'Gone line.');
    const device = await profile();
    const closed = new Tab(server, device);
    closed.type(' offline words', 1);
    await closed.keeper.flushed();
    closed.keeper.dispose();
    // Someone removes the line, and the server lets its insides go.
    server.doc.get('root', Y.XmlText).delete(1, 1);
    expect(collectHomes(server.doc, skeletonsOf(server.doc)), 'the block is collected').toBeGreaterThan(0);
    const next = new Tab(server, await profile('ada', device));
    await next.keeper.restore(restoreAll);
    expect(next.sent, 'nothing is sent').toEqual([]);
    expect(handedBack('note-1').map((entry) => entry.reason), 'offered back').toEqual(['unresolved']);
    expect(handedBack('note-1')[0]!.blocks.join('\n'), 'with what was typed').toContain('offline words');
    expect(server.text()).toBe('Kept line.');
  });

  it('a cut paste discards only its own writes: the rest stays kept and is offered back', async () => {
    clearHandBacks();
    const server = new Server('Kept line.', 'Gone line.');
    const tab = new Tab(server, await profile());
    tab.type(' offline words', 1);
    const from = Y.getState(tab.doc.store, tab.doc.clientID);
    const block = new Y.XmlText();
    tab.doc.get('root', Y.XmlText).insertEmbed(2, block);
    block.insert(0, 'Pasted '.repeat(50));
    const to = Y.getState(tab.doc.store, tab.doc.clientID);
    await tab.keeper.flushed();
    tab.keeper.discard([{ note: { client: tab.doc.clientID, from, to }, payloads: {} }]);
    await tab.keeper.handBack('unresolved');
    const [entry] = handedBack('note-1');
    expect(entry?.blocks.join('\n'), 'what was typed is offered back').toContain('offline words');
    expect(entry?.blocks.join('\n'), 'not the paste').not.toContain('Pasted');
  });

  it('a refusal hands back this session\'s unacked words, without what was deleted', async () => {
    const device = await profile();
    const tab = new Tab(new Server('Line.'), device);
    tab.type(' kept words and more');
    tab.block().delete('Line. kept words'.length, ' and more'.length);
    await tab.keeper.handBack('full');
    const [entry] = handedBack('note-1');
    expect(entry.reason).toBe('full');
    expect(entry.blocks).toEqual(['kept words']);
  });

  it('a device that cannot store keeps the session working and says so', async () => {
    const device = await profile();
    device.store.add = () => Promise.reject(new DOMException('full', 'QuotaExceededError'));
    const tab = new Tab(new Server('Line.'), device);
    await tab.keeper.flushed();
    expect(tab.keeper.onDevice).toBe(true);
    tab.type(' still typed');
    await tab.keeper.flushed();
    expect(tab.keeper.onDevice).toBe(false);
    expect(tab.ledger.unacked, 'the edit is still in the window, as before').toBe(true);
    tab.deliver();
    expect(tab.server.text()).toBe('Line. still typed');
  });

  it('with no device (signed out, no storage) nothing is kept and nothing breaks', async () => {
    const tab = new Tab(new Server('Line.'), null);
    tab.type(' typed');
    await tab.keeper.flushed();
    expect(tab.keeper.onDevice).toBe(false);
    await tab.keeper.restore(restoreAll);
    tab.deliver();
    expect(tab.server.text()).toBe('Line. typed');
  });
});

/**
 * A page bb tears down at once (Moss Next's frame when she opens a thread), or a tab killed: none of its asynchronous
 * steps run again, and the browser releases its locks. `slow` is its store: one that never finishes a write, or one
 * that refuses it.
 */
function goneMidStore(device: Device, slow: 'never' | 'refused') {
  const releases: (() => void)[] = [];
  const add = slow === 'never' ? () => new Promise<number[]>(() => {}) : () => Promise.reject(new DOMException('full', 'QuotaExceededError'));
  const store = new Proxy(device.store, {
    get: (target, name) => (name === 'add' ? add : (Reflect.get(target, name) as unknown as { bind?: (to: unknown) => unknown }).bind?.(target) ?? Reflect.get(target, name)),
  }) as EditStore;
  const locks: Device['locks'] = { ...device.locks, hold: async (name) => { const release = await device.locks.hold(name); releases.push(release); return release; } };
  return { device: { ...device, store, locks }, die: () => { for (const release of releases.splice(0)) release(); } };
}

describe('words typed just before the page goes', () => {
  for (const slow of ['never', 'refused'] as const) {
    it(`are sent by the next session when storing them ${slow === 'never' ? 'never finishes' : 'is refused'}`, async () => {
      const device = await profile();
      const server = new Server('Line one.');
      const page = goneMidStore(device, slow);
      const tab = new Tab(server, page.device);
      await tab.keeper.flushed().catch(() => undefined);
      tab.type(' typed offline');
      await new Promise((resolve) => setTimeout(resolve, 20));
      page.die();
      tab.keeper.dispose();
      const next = new Tab(server, device);
      await next.keeper.restore(restoreAll);
      next.deliver();
      expect(server.text()).toBe('Line one. typed offline');
    });
  }
});

describe('the journal: each write\'s first copy', () => {
  it('is made as the write is, sealed, and goes once the row is stored or an ack covers the write', async () => {
    const device = await profile();
    const storage = device.journal!.storage as ReturnType<typeof memoryStorage>;
    const tab = new Tab(new Server('Line one.'), device);
    await tab.keeper.flushed();
    tab.type(' typed');
    expect(storage.values(), 'a copy at once').toHaveLength(1);
    expect(storage.values()[0], 'sealed, not readable as kept').not.toContain('typed');
    expect(storage.values()[0]).not.toContain(btoa(' typed'));
    await tab.keeper.flushed();
    expect(storage.values(), 'the row is stored').toHaveLength(0);
    const slow = goneMidStore(device, 'never');
    const held = new Tab(new Server('Line one.'), slow.device);
    await new Promise((resolve) => setTimeout(resolve, 10));
    held.type(' acked');
    expect(storage.values()).toHaveLength(1);
    held.deliver();
    expect(storage.values(), 'acked before it was stored').toHaveLength(0);
    slow.die();
    held.keeper.dispose();
  });

  it('goes at sign-out, a gone page\'s copies included', async () => {
    const device = await profile();
    const storage = device.journal!.storage as ReturnType<typeof memoryStorage>;
    const page = goneMidStore(device, 'never');
    const tab = new Tab(new Server('Line one.'), page.device);
    await new Promise((resolve) => setTimeout(resolve, 10));
    tab.type(' typed');
    page.die();
    tab.keeper.dispose();
    expect(storage.values()).toHaveLength(1);
    useDeviceForTests(device);
    try {
      await discardKept();
      expect(storage.values()).toHaveLength(0);
    } finally {
      useDeviceForTests(null);
    }
  });
});
