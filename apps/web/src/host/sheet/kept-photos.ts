// Photos on their way to a Sheet's table are kept on this device, sealed with the account's key as unsent words are
// (collab/unsent/device.ts), from before the first upload starts until each has landed (docs/design/sheet-page.md,
// Kept photos). A batch a live tab is filling holds its lock, so only a page that went away leaves one to offer; the
// card then offers the rest (KeptPhotosCard.tsx), and nothing uploads by itself. A device that cannot keep them (no
// store, no space, signed out) uploads as before. Sign-out asks first and clears them (sign-out-guard.ts).
import { deviceAccount, deviceReady, isDiscarded, onDiscard } from '../collab/unsent/device.ts';
import type { Sealed } from '../collab/unsent/store.ts';

export interface KeptPhoto {
  key: number;
  account: string;
  doc: string;
  batch: string;
  /** Its place in the order given. */
  order: number;
  name: string;
  type: string;
  /** Where the batch was held: its table among the note's Sheet tables, and the cell among that table's body cells. */
  table: number;
  cell: number;
  at: number;
  /** The file, sealed; null once it has landed. */
  sealed: Sealed | null;
  /** Where the server put it, once it has: the note names it so. */
  path: string | null;
  landed: boolean;
}
export type NewPhoto = Omit<KeptPhoto, 'key'>;

export interface PhotoStore {
  add(rows: NewPhoto[]): Promise<number[]>;
  put(rows: KeptPhoto[]): Promise<void>;
  remove(keys: number[]): Promise<void>;
  /** The account's photos, of one note when `doc` is given. */
  list(account: string, doc?: string): Promise<KeptPhoto[]>;
}

const DB = 'moss-multi-photos';
const STORE = 'photos';
const BY_NOTE = 'note';

const result = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

async function openPhotoStore(): Promise<PhotoStore | null> {
  if (typeof indexedDB === 'undefined') return null;
  const request = indexedDB.open(DB, 1);
  request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: 'key', autoIncrement: true }).createIndex(BY_NOTE, ['account', 'doc']);
  const db = await result(request);
  // A write counts once its transaction commits: a quota failure may abort it after every request succeeded.
  const write = async (run: (store: IDBObjectStore) => IDBRequest[]) => {
    const tx = db.transaction(STORE, 'readwrite');
    // Each request's result is listened for now, before it fires.
    const results = Promise.all(run(tx.objectStore(STORE)).map((request) => result(request)));
    results.catch(() => undefined);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
    return results;
  };
  return {
    add: async (rows) => (await write((store) => rows.map((row) => store.add(row)))) as number[],
    put: async (rows) => void await write((store) => rows.map((row) => store.put(row))),
    remove: async (keys) => void await write((store) => keys.map((key) => store.delete(key))),
    list: (account, doc) => {
      const range = doc === undefined ? IDBKeyRange.bound([account], [account, []]) : IDBKeyRange.only([account, doc]);
      return result(db.transaction(STORE).objectStore(STORE).index(BY_NOTE).getAll(range) as IDBRequest<KeptPhoto[]>);
    },
  };
}

let opened: Promise<PhotoStore | null> | null = null;
export const photoStore = (): Promise<PhotoStore | null> => (opened ??= openPhotoStore().catch(() => null));
/** Tests: a store of their own. */
export const usePhotoStoreForTests = (store: PhotoStore | null): void => void (opened = Promise.resolve(store));

/** Held by the tab filling a batch, for as long as it does; the browser lets go when the page goes. */
export const batchLock = (batch: string): string => `moss-multi:photos:${batch}`;

const listeners = new Set<() => void>();
const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('moss-multi:photos');
if (channel) {
  channel.onmessage = () => { for (const listener of [...listeners]) listener(); };
  // Node's (tests) would keep the process alive.
  (channel as { unref?: () => void }).unref?.();
}
/** Kept photos changed, here or in another tab: the card looks again. */
export function onKeptChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const changed = () => {
  for (const listener of [...listeners]) listener();
  channel?.postMessage(1);
};

/** What a fill tells its kept batch, by each photo's place in the order given. */
export interface KeptBatch {
  /** Uploaded to `path`: resolves once that is kept, so it lands only after (a page gone then finds it in the note). */
  uploaded(order: number, path: string): Promise<void>;
  landed(order: number): void;
  /** Refused, and said so: not offered again. */
  failed(order: number): void;
  /** No more will land here: with every one landed the batch goes; else the rest wait for the card. */
  end(): void;
}

/** A batch over its `rows`, holding its lock until `end` (`release`). */
export function keptBatch(store: PhotoStore, rows: KeptPhoto[], release: () => void): KeptBatch {
  const byOrder = new Map(rows.map((row) => [row.order, row]));
  // One write after another, so a landing is never undone by an earlier write finishing late.
  let queue: Promise<unknown> = Promise.resolve();
  const run = (write: () => Promise<unknown>) => (queue = queue.then(write).catch(() => undefined).finally(changed));
  const save = (order: number, patch: Partial<KeptPhoto>) => {
    const row = byOrder.get(order);
    return row ? run(() => store.put([Object.assign(row, patch)])) : queue;
  };
  return {
    uploaded: async (order, path) => void await save(order, { path }),
    landed: (order) => void save(order, { landed: true, sealed: null }),
    failed: (order) => {
      const row = byOrder.get(order);
      if (!row) return;
      byOrder.delete(order);
      void run(() => store.remove([row.key]));
    },
    end: () => {
      const rest = [...byOrder.values()];
      void run(() => (rest.every((row) => row.landed) ? store.remove(rest.map((row) => row.key)) : Promise.resolve())).finally(release);
    },
  };
}

/** Keeps `files` for `doc`, held at `place`; null when this device can't, and they upload as before. */
export async function keepPhotos(doc: string, place: { table: number; cell: number }, files: readonly File[]): Promise<KeptBatch | null> {
  const [device, store] = await Promise.all([deviceReady(), photoStore()]);
  if (!device || !store || isDiscarded() || files.length === 0) return null;
  const batch = crypto.randomUUID();
  const release = await device.locks.hold(batchLock(batch)).catch(() => null);
  if (!release) return null;
  try {
    const at = Date.now();
    const rows: NewPhoto[] = await Promise.all(files.map(async (file, order) => ({
      account: device.account, doc, batch, order, name: file.name, type: file.type, ...place, at,
      sealed: await device.seal(new Uint8Array(await file.arrayBuffer())), path: null, landed: false,
    })));
    const keys = await store.add(rows);
    changed();
    return keptBatch(store, rows.map((row, at) => ({ ...row, key: keys[at]! })), release);
  } catch {
    // No room, or the store refused: as before, they only upload.
    release();
    return null;
  }
}

/** The photos of `doc` a page that went away left, by batch, each in order; none of a batch a live tab holds. */
export async function leftBatches(doc: string): Promise<KeptPhoto[][]> {
  const [device, store] = await Promise.all([deviceReady(), photoStore()]);
  if (!device || !store) return [];
  const [rows, held] = await Promise.all([store.list(device.account, doc).catch(() => []), device.locks.held().catch(() => null)]);
  if (!held) return [];
  const batches = new Map<string, KeptPhoto[]>();
  for (const row of rows) if (!held.has(batchLock(row.batch))) batches.set(row.batch, [...(batches.get(row.batch) ?? []), row]);
  return [...batches.values()].map((batch) => batch.sort((a, b) => a.order - b.order));
}

/** The photos still to land of `batches`: not landed, and not in the note (`inNote`, the paths it names). */
export const stillToLand = (batches: KeptPhoto[][], inNote: ReadonlySet<string>): KeptPhoto[] =>
  batches.flat().filter((row) => !row.landed && !(row.path && inNote.has(row.path)));

/** Dismiss: the note's left photos go. */
export async function dropLeft(doc: string): Promise<void> {
  const store = await photoStore();
  const rows = (await leftBatches(doc)).flat();
  if (store && rows.length) await store.remove(rows.map((row) => row.key)).catch(() => undefined);
  changed();
}

/** Whether this account keeps photos here that have not landed: sign-out asks first. */
export async function photosKept(): Promise<boolean> {
  // No account known yet: this tab kept nothing, and its device may never start.
  if (!deviceAccount()) return false;
  const [device, store] = await Promise.all([deviceReady(), photoStore()]);
  if (!device || !store) return false;
  return (await store.list(device.account).catch(() => [])).some((row) => !row.landed);
}

// Sign-out's discard, in this tab or another: every photo this account keeps here goes.
onDiscard(async () => {
  if (!deviceAccount()) return;
  const [device, store] = await Promise.all([deviceReady(), photoStore()]);
  if (!device || !store) return;
  const rows = await store.list(device.account).catch(() => []);
  await store.remove(rows.map((row) => row.key)).catch(() => undefined);
  changed();
});
