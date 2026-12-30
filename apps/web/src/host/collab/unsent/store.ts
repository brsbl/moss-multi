// Where unsent edits are kept on the device (A§10.6): one IndexedDB object store, each row one write the DocDO has
// not acked, sealed (device.ts). In the clear are only what finding and claiming a row needs: the account and note it
// belongs to, the session that owns it, its order, its state and when it was made. A write counts as kept only once
// its transaction completes (IndexedDB §5.4: a quota failure may abort the commit after every request succeeded).
import { UNSENT_DB, UNSENT_STORE, type HandBackReason, type UnsentState } from '@moss-multi/protocol/unsent';

export interface Sealed {
  iv: Uint8Array;
  data: Uint8Array;
}

export interface StoredEdit {
  key: number;
  account: string;
  doc: string;
  /** The session that owns it while that session lives (a Web Lock of its name is held). */
  owner: string;
  /** Its order among its owner's writes. */
  seq: number;
  state: UnsentState;
  reason?: HandBackReason;
  /** The client protocol of the bundle that wrote it. */
  protocol: number;
  at: number;
  sealed: Sealed;
}

export type NewEdit = Omit<StoredEdit, 'key'>;
export type EditPatch = Partial<Pick<StoredEdit, 'owner' | 'state' | 'reason'>>;

export interface EditStore {
  /** Stores the edits in one transaction; resolves with their keys once it has committed. */
  add(edits: NewEdit[]): Promise<number[]>;
  remove(keys: number[]): Promise<void>;
  mark(keys: number[], patch: EditPatch): Promise<void>;
  /** The account's edits, of one note when `doc› is given, in key order. */
  list(account: string, doc?: string): Promise<StoredEdit[]>;
  /** In one transaction: the note's pending edits no live owner holds, given to `owner›. */
  claim(account: string, doc: string, live: (owner: string) => boolean, owner: string): Promise<StoredEdit[]>;
  /** Every edit of the account. */
  clear(account: string): Promise<void>;
  /**
   * Called once if the browser takes the store away (eviction, a cleared site): nothing more can be kept. Returns the
   * unsubscribe, which a session calls when it ends so the store never holds it.
   */
  onLost(listener: () => void): () => void;
}

const byKey = (a: StoredEdit, b: StoredEdit) => a.key - b.key;

/** The store in memory: tests, and nowhere else. */
export class MemoryEditStore implements EditStore {
  readonly rows = new Map<number, StoredEdit>();
  #next = 1;

  async add(edits: NewEdit[]): Promise<number[]> {
    return edits.map((edit) => {
      const key = this.#next++;
      this.rows.set(key, { ...edit, key });
      return key;
    });
  }

  async remove(keys: number[]): Promise<void> {
    for (const key of keys) this.rows.delete(key);
  }

  async mark(keys: number[], patch: EditPatch): Promise<void> {
    for (const key of keys) {
      const row = this.rows.get(key);
      if (row) this.rows.set(key, { ...row, ...patch });
    }
  }

  async list(account: string, doc?: string): Promise<StoredEdit[]> {
    return [...this.rows.values()].filter((row) => row.account === account && (doc === undefined || row.doc === doc)).sort(byKey);
  }

  async claim(account: string, doc: string, live: (owner: string) => boolean, owner: string): Promise<StoredEdit[]> {
    const taken: StoredEdit[] = [];
    for (const row of await this.list(account, doc)) {
      if (row.state !== 'pending' || live(row.owner)) continue;
      const next = { ...row, owner };
      this.rows.set(row.key, next);
      taken.push(next);
    }
    return taken;
  }

  async clear(account: string): Promise<void> {
    for (const row of await this.list(account)) this.rows.delete(row.key);
  }

  /** Who listens for a loss: tests read its size, and `lose› plays one. */
  readonly lostListeners = new Set<() => void>();

  onLost(listener: () => void): () => void {
    this.lostListeners.add(listener);
    return () => this.lostListeners.delete(listener);
  }

  lose(): void {
    for (const listener of [...this.lostListeners]) listener();
    this.lostListeners.clear();
  }
}

const BY_NOTE = 'by-note';

/** Resolves when `tx› commits, rejects when it aborts or fails. */
const committed = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new DOMException('aborted', 'AbortError'));
    tx.onerror = () => reject(tx.error ?? new DOMException('failed', 'UnknownError'));
  });

const result = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

class IdbEditStore implements EditStore {
  readonly #lost = new Set<() => void>();
  #gone = false;

  constructor(readonly db: IDBDatabase) {
    // The browser closes the connection itself when it clears the site's storage (IndexedDB §5.2).
    db.onclose = () => this.#lose();
    db.onversionchange = () => {
      db.close();
      this.#lose();
    };
  }

  #lose(): void {
    if (this.#gone) return;
    this.#gone = true;
    for (const listener of this.#lost) listener();
  }

  onLost(listener: () => void): () => void {
    if (this.#gone) {
      listener();
      return () => {};
    }
    this.#lost.add(listener);
    return () => this.#lost.delete(listener);
  }

  #tx(mode: IDBTransactionMode): { tx: IDBTransaction; store: IDBObjectStore } {
    if (this.#gone) throw new DOMException('The store is gone.', 'InvalidStateError');
    // Strict where the engine supports the hint: an edit counts as kept once the disk has it, not the OS buffers.
    const tx = this.db.transaction(UNSENT_STORE, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
    return { tx, store: tx.objectStore(UNSENT_STORE) };
  }

  async add(edits: NewEdit[]): Promise<number[]> {
    const { tx, store } = this.#tx('readwrite');
    const keys = edits.map((edit) => result(store.add(edit) as IDBRequest<number>));
    await committed(tx);
    return Promise.all(keys);
  }

  async remove(keys: number[]): Promise<void> {
    if (!keys.length) return;
    const { tx, store } = this.#tx('readwrite');
    for (const key of keys) store.delete(key);
    await committed(tx);
  }

  async mark(keys: number[], patch: EditPatch): Promise<void> {
    if (!keys.length) return;
    const { tx, store } = this.#tx('readwrite');
    for (const key of keys) {
      const request = store.get(key);
      request.onsuccess = () => {
        const row = request.result as StoredEdit | undefined;
        if (row) store.put({ ...row, ...patch });
      };
    }
    await committed(tx);
  }

  async list(account: string, doc?: string): Promise<StoredEdit[]> {
    const { tx, store } = this.#tx('readonly');
    const index = store.index(BY_NOTE);
    const range = doc === undefined ? IDBKeyRange.bound([account], [account, []]) : IDBKeyRange.only([account, doc]);
    const rows = await result(index.getAll(range) as IDBRequest<StoredEdit[]>);
    await committed(tx);
    return rows.sort(byKey);
  }

  async claim(account: string, doc: string, live: (owner: string) => boolean, owner: string): Promise<StoredEdit[]> {
    const { tx, store } = this.#tx('readwrite');
    const rows = await result(store.index(BY_NOTE).getAll(IDBKeyRange.only([account, doc])) as IDBRequest<StoredEdit[]>);
    const taken: StoredEdit[] = [];
    for (const row of rows.sort(byKey)) {
      if (row.state !== 'pending' || live(row.owner)) continue;
      const next = { ...row, owner };
      store.put(next);
      taken.push(next);
    }
    await committed(tx);
    return taken;
  }

  async clear(account: string): Promise<void> {
    const { tx, store } = this.#tx('readwrite');
    const keys = await result(store.index(BY_NOTE).getAllKeys(IDBKeyRange.bound([account], [account, []])));
    for (const key of keys) store.delete(key);
    await committed(tx);
  }
}

/**
 * The device's store, or null where the browser gives none: no IndexedDB, a refusal (Lockdown Mode, a sandboxed frame,
 * a policy), or an open that fails.
 */
export async function openEditStore(): Promise<EditStore | null> {
  try {
    if (typeof indexedDB === 'undefined') return null;
    const request = indexedDB.open(UNSENT_DB, 1);
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore(UNSENT_STORE, { keyPath: 'key', autoIncrement: true });
      store.createIndex(BY_NOTE, ['account', 'doc']);
    };
    const db = await result(request);
    return new IdbEditStore(db);
  } catch {
    return null;
  }
}
