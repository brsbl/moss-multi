// Photos on their way to a board, kept on this device until each lands (docs/design/sheet-page.md, Kept photos): a small
// sealed record each (where it goes, how far it got), its sealed bytes apart. One tab at a time owns a note's photos.
import { MEDIA_CAP_BYTES, mediaTypeOf } from '@moss-multi/protocol/media';
import { deviceAccount, deviceReady, onDiscard, type Device } from '../collab/unsent/device.ts';
import type { Sealed } from '../collab/unsent/store.ts';

/** Sealed: its batch and place in it, the board (its Yjs id) and body cell the batch was held at, its path once uploaded. */
export interface PhotoInfo { batch: string; order: number; name: string; type: string; table: string | null; cell: number; path: string | null }
/** `unsaved`: neither its bytes nor its path are kept (not yet, or never), so it can't be added again. */
export interface PhotoRecord { key: number; account: string; doc: string; at: number; landed: boolean; unsaved?: boolean; info: Sealed }
export type NewRecord = Omit<PhotoRecord, 'key'>;
export interface KeptPhoto extends PhotoInfo { key: number; at: number; landed: boolean; unsaved?: boolean }
/** One she can't add from here: neither its bytes nor its path were kept. The card names how many. */
export const unsavedHere = (row: KeptPhoto): boolean => row.unsaved === true && !row.path;

export interface PhotoStore {
  /** All of them in one write, or none: their keys, in order. */
  add(records: NewRecord[]): Promise<number[]>;
  /**
   * Only a record still there, so a write on its way never brings back one she let go, nor marks unsaved one whose
   * bytes were kept meanwhile. A landed one's bytes go.
   */
  put(record: PhotoRecord): Promise<void>;
  /** Its bytes, once kept, for a record still there that hasn't landed: whether they were kept. */
  hold(key: number, bytes: Sealed): Promise<boolean>;
  bytes(key: number): Promise<Sealed | null>;
  drop(keys: number[]): Promise<void>;
  /** The records of `account` (of one note with `doc`); every record with neither. */
  list(account?: string, doc?: string): Promise<PhotoRecord[]>;
}

const result = <T>(request: IDBRequest<T>): Promise<T> => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});

/** The device's photo store, opened again when the browser closed it (a phone that put the page to sleep). */
export function openPhotoStore(idb: IDBFactory | undefined = globalThis.indexedDB): PhotoStore | null {
  if (!idb) return null;
  let db: Promise<IDBDatabase> | null = null;
  const connect = () => (db ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = idb.open('moss-multi-photos', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('records', { keyPath: 'key', autoIncrement: true }).createIndex('note', ['account', 'doc']);
      request.result.createObjectStore('bytes');
    };
    request.onsuccess = () => {
      const opened = request.result;
      opened.onclose = () => {
        db = null;
      };
      opened.onversionchange = () => {
        opened.close();
        db = null;
      };
      resolve(opened);
    };
    request.onerror = () => reject(request.error);
  }).catch((error: unknown) => {
    db = null;
    throw error;
  }));
  const tx = async (names: string[], mode: IDBTransactionMode = 'readonly') => {
    try {
      return (await connect()).transaction(names, mode);
    } catch {
      db = null;
      return (await connect()).transaction(names, mode);
    }
  };
  // A write counts once its transaction commits: a full disk may abort it after every request succeeded.
  const write = async (run: (records: IDBObjectStore, bytes: IDBObjectStore) => void) => {
    const t = await tx(['records', 'bytes'], 'readwrite');
    await new Promise<void>((resolve, reject) => {
      run(t.objectStore('records'), t.objectStore('bytes'));
      t.oncomplete = () => resolve();
      t.onabort = t.onerror = () => reject(t.error ?? new Error('not saved'));
    });
  };
  const records = async () => (await tx(['records'])).objectStore('records');
  return {
    async add(records) {
      const keys: number[] = [];
      await write((rows) => {
        for (const record of records) {
          const added = rows.add(record);
          added.onsuccess = () => void keys.push(added.result as number);
        }
      });
      return keys;
    },
    put: (record) => write((rows, bytes) => {
      const found = rows.get(record.key) as IDBRequest<PhotoRecord | undefined>;
      found.onsuccess = () => {
        if (found.result === undefined) return;
        const { unsaved, ...rest } = record;
        rows.put(unsaved && found.result.unsaved ? record : rest);
        if (record.landed) bytes.delete(record.key);
      };
    }),
    async hold(key, sealed) {
      let held = false;
      await write((rows, bytes) => {
        const found = rows.get(key) as IDBRequest<PhotoRecord | undefined>;
        found.onsuccess = () => {
          const record = found.result;
          if (!record || record.landed) return;
          delete record.unsaved;
          rows.put(record);
          bytes.put(sealed, key);
          held = true;
        };
      });
      return held;
    },
    bytes: async (key) => (await result((await tx(['bytes'])).objectStore('bytes').get(key) as IDBRequest<Sealed | undefined>)) ?? null,
    drop: (keys) => write((rows, bytes) => keys.forEach((key) => [rows.delete(key), bytes.delete(key)])),
    list: async (account, doc) => result((account === undefined ? (await records()).getAll() : (await records()).index('note').getAll(
      doc === undefined ? IDBKeyRange.bound([account], [account, []]) : IDBKeyRange.only([account, doc]))) as IDBRequest<PhotoRecord[]>),
  };
}

let opened: PhotoStore | null | undefined;
const photoStore = async (): Promise<PhotoStore | null> => (opened === undefined ? (opened = openPhotoStore()) : opened);

export const KEPT_DAYS = 30;
/** How long Add them or Dismiss waits for another tab to let go of a note's photos before giving up. */
export const WAIT_MS = 15_000;
const lockOf = (device: Device, doc: string) => 'moss-multi:photos:' + device.account + ':' + doc;
const kindOf = (name: string, type: string) => mediaTypeOf(name)?.kind ?? (/^(image|video)\//.exec(type)?.[1] as 'image' | 'video' | undefined);
/** Whether a kept photo is a video: by its name, as the server tells them, else its type. */
export const isVideo = (name: string, type: string): boolean => kindOf(name, type) === 'video';
const fits = (file: File) => {
  const kind = kindOf(file.name, file.type);
  return kind !== undefined && file.size <= MEDIA_CAP_BYTES[kind];
};

/** What a fill tells the batch it keeps, by each photo's place in the order given. */
export interface KeptBatch {
  /** Whether every photo is kept: if not, leaving says today's words. */
  readonly all: Promise<boolean>;
  /** Whether photo `order` is kept, once that is known. */
  saved(order: number): Promise<boolean>;
  /** Whether its path is kept: only then does it go into the note. */
  uploaded(order: number, path: string): Promise<boolean>;
  landed(order: number): void;
  /** `forGood`: the server refused it (type or size), so it goes; after any other failure it stays for the card. */
  failed(order: number, forGood: boolean): void;
  /** No more land here: all landed, the batch goes; else the rest stay for the card. */
  end(): Promise<void>;
}

/** One tab's kept photos, from `env`; signing out needs only `storeOf`, no device. */
export function createPhotos(
  env: () => Promise<{ device: Device | null; store: PhotoStore | null }>, storeOf = async () => (await env()).store,
) {
  /** The batches this tab fills, and the notes it owns with how many hold them, by note. */
  const live = new Map<string, Set<string>>();
  const owned = new Map<string, { n: number; got: Promise<(() => void) | null | undefined> }>();
  const writes = new Set<Promise<unknown>>();
  const listeners = new Set<(doc: string) => void>();
  const changed = (doc: string) => { for (const listener of [...listeners]) listener(doc); };
  let [stopped, swept] = [false, false];
  /** Every write: none once signing out began, which waits for those under way. */
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    if (stopped) return Promise.reject(new Error('signed out'));
    const going = run();
    writes.add(going);
    void going.catch(() => undefined).finally(() => writes.delete(going));
    return going;
  };
  async function ready() {
    const got = await env();
    if (!got.device || !got.store) return null;
    const { device, store } = got as { device: Device; store: PhotoStore };
    if (!swept) {
      swept = true;
      const old = (await store.list().catch(() => [])).filter((record) => record.at < Date.now() - KEPT_DAYS * 86_400_000);
      if (old.length) await write(() => store.drop(old.map((record) => record.key))).catch(() => undefined);
    }
    const lock = (doc: string) => lockOf(device, doc);
    const sealed = async ({ batch, order, name, type, table, cell, path, at, landed, unsaved }: KeptPhoto): Promise<Omit<NewRecord, 'doc'>> => ({
      account: device.account, at, landed, ...(unsaved && !path ? { unsaved } : {}),
      info: await device.seal(new TextEncoder().encode(JSON.stringify({ batch, order, name, type, table, cell, path }))),
    });
    const save = (doc: string, row: KeptPhoto) => write(async () => store.put({ ...(await sealed(row)), doc, key: row.key }));
    /**
     * Owns `doc`'s photos in this tab until the release; null when another tab does, unless `wait`, and then null once
     * WAIT_MS pass, as a frozen tab may never let go; undefined when locks fail, as they do in a frame that was removed:
     * waiting would not wait.
     */
    async function own(doc: string, wait: boolean): Promise<(() => void) | null | undefined> {
      const until = Date.now() + WAIT_MS;
      for (;;) {
        const entry = owned.get(doc) ?? { n: 0, got: device.locks.tryHold(lock(doc)).catch(() => undefined) };
        owned.set(doc, entry);
        const release = await entry.got;
        if (release === undefined) {
          if (owned.get(doc) === entry) owned.delete(doc);
          return undefined;
        }
        if (release) {
          entry.n += 1;
          let done = false;
          return () => {
            if (done) return;
            done = true;
            if (--entry.n > 0 || owned.get(doc) !== entry) return;
            owned.delete(doc);
            release();
          };
        }
        if (owned.get(doc) === entry) owned.delete(doc);
        const left = until - Date.now();
        if (!wait || left <= 0) return null;
        await Promise.race([device.locks.released(lock(doc)), new Promise((resolve) => setTimeout(resolve, left))]);
      }
    }
    function batchOf(doc: string, batch: string, release: () => void, rows: Map<number, KeptPhoto>, keeping: Promise<boolean>) {
      live.set(doc, (live.get(doc) ?? new Set()).add(batch));
      let queue: Promise<unknown> = Promise.resolve();
      /** Runs in turn on photo `order`'s row: whether it was saved. Not saved, it stays as it was, still offered. */
      const then = (order: number, run: (row: KeptPhoto) => Promise<unknown>) => {
        const done = queue.then(async () => {
          const row = rows.get(order);
          if (row) await run(row);
          return Boolean(row);
        }).catch(() => false);
        queue = done;
        return done;
      };
      return {
        uploaded: (order: number, path: string) => then(order, (row) => save(doc, { ...row, path }).then(() => void (row.path = path))),
        landed: (order: number) => void then(order, (row) => save(doc, { ...row, landed: true }).then(() => void (row.landed = true))),
        failed: (order: number, forGood: boolean) => void (forGood && then(order, (row) => write(() => store.drop([row.key])).then(() => rows.delete(order)))),
        async end() {
          try {
            await keeping;
            await queue;
            const kept = [...rows.values()];
            if (kept.length && kept.every((row) => row.landed)) await write(() => store.drop(kept.map((row) => row.key))).catch(() => undefined);
          } finally {
            live.get(doc)?.delete(batch);
            release();
            changed(doc);
          }
        },
      };
    }
    return { device, store, own, save, sealed, batchOf };
  }

  /** `doc`'s photos a page that went away left; null while another tab owns them. Those the note names (`inNote`) are
   * saved as landed first, and a batch all landed goes; landed ones of the rest come too, to anchor where they go on. */
  async function left(doc: string, inNote: ReadonlySet<string>): Promise<KeptPhoto[] | null> {
    const got = await ready();
    const release = got && (await got.own(doc, false));
    if (!got || release === undefined) return [];
    if (!release) return null;
    try {
      const rows: KeptPhoto[] = [];
      for (const { key, at, landed, unsaved, info } of await got.store.list(got.device.account, doc)) {
        const row = await got.device.open(info).then((bytes) => ({ ...(JSON.parse(new TextDecoder().decode(bytes)) as PhotoInfo), key, at, landed, unsaved: unsaved === true }), () => null);
        if (!row || live.get(doc)?.has(row.batch)) continue;
        rows.push(row);
        if (row.landed || !row.path || !inNote.has(row.path)) continue;
        row.landed = true;
        await got.save(doc, row).catch(() => undefined);
      }
      const done = rows.filter((row) => rows.every((other) => other.batch !== row.batch || other.landed));
      if (done.length) await write(() => got.store.drop(done.map((row) => row.key))).catch(() => undefined);
      return rows.filter((row) => !done.includes(row));
    } catch {
      return [];
    } finally {
      release();
    }
  }

  return {
    left,
    onChange(doc: string, listener: () => void): () => void {
      const mine = (changedDoc: string) => changedDoc === doc && listener();
      listeners.add(mine);
      return () => void listeners.delete(mine);
    },

    /** Keeps `files` for `doc` as they upload, one read and sealed at a time; null when this device can't. */
    async keep(doc: string, place: { table: string | null; cell: number }, files: readonly File[]): Promise<KeptBatch | null> {
      const got = await ready();
      const release = got && !stopped && files.length ? await got.own(doc, false) : null;
      if (!got || !release) return null;
      const rows = new Map<number, KeptPhoto>();
      const done: ((kept: boolean) => void)[] = [];
      const saved = files.map((_, order) => new Promise<boolean>((resolve) => void (done[order] = resolve)));
      const batch = crypto.randomUUID();
      const keeping = (async () => {
        // First a small record of each, in one write before any is read: one she leaves before its bytes are kept (a
        // phone asks nothing before a reload) is still named when she comes back, never just gone.
        const small = files.map((file, order): KeptPhoto => (
          { key: 0, batch, order, name: file.name, type: file.type, ...place, path: null, at: Date.now(), landed: false, unsaved: true }));
        try {
          const records = await Promise.all(small.map(async (row) => ({ ...(await got.sealed(row)), doc })));
          const keys = await write(() => got.store.add(records));
          for (const row of small) rows.set(row.order, { ...row, key: keys[row.order]! });
        } catch {
          // None recorded: they only upload, as before.
        }
        let [room, held] = [true, 0];
        for (const [order, file] of files.entries()) {
          let kept = false;
          try {
            const row = rows.get(order);
            if (!row || !room || !fits(file)) continue;
            // A file that can't be read is passed over; the rest are still kept.
            const read = await file.arrayBuffer().then((buffer) => new Uint8Array(buffer), () => null);
            if (!read) continue;
            const bytes = await got.device.seal(read);
            kept = await write(() => got.store.hold(row.key, bytes));
            if (kept) row.unsaved = false;
          } catch {
            // No room, or signing out: the rest only upload, as before.
            room = false;
          } finally {
            held += Number(kept);
            done[order]!(kept);
          }
        }
        return held === files.length;
      })();
      return { ...got.batchOf(doc, batch, release, rows, keeping), all: keeping, saved: (order) => saved[order] ?? Promise.resolve(false) };
    },

    /** Add them: a batch over kept rows, and their files read back one at a time. The caller owns the note. */
    async resume(doc: string, rows: KeptPhoto[]): Promise<{ batch: KeptBatch; file(row: KeptPhoto): Promise<File | null> } | null> {
      const got = await ready();
      const release = got && (await got.own(doc, true));
      if (!got || !release) return null;
      return {
        batch: { ...got.batchOf(doc, rows[0]!.batch, release, new Map(rows.map((row) => [row.order, row])), Promise.resolve(true)), all: Promise.resolve(true), saved: async () => true },
        async file(row) {
          const bytes = await got.store.bytes(row.key);
          return bytes && new File([new Uint8Array(await got.device.open(bytes))], row.name, { type: row.type });
        },
      };
    },

    /** Owns `doc`'s photos, waiting for another tab to let go; null when this device keeps none. */
    claim: async (doc: string): Promise<(() => void) | null> => (await (await ready())?.own(doc, true)) ?? null,
    /** Resolves once no tab owns `doc`'s photos. */
    async released(doc: string): Promise<void> {
      const got = await ready();
      if (got) await got.device.locks.released(lockOf(got.device, doc));
    },

    /** Dismiss: lets go of those the card showed (`keys`); a batch it leaves all landed goes at the next look. */
    async dismiss(doc: string, keys: readonly number[]): Promise<void> {
      const got = await ready();
      const release = got && (await got.own(doc, true));
      const rows = (release && (await left(doc, new Set()))) || [];
      const going = rows.filter((row) => !row.landed && keys.includes(row.key)).map((row) => row.key);
      if (going.length) await write(() => got!.store.drop(going)).catch(() => undefined);
      release?.();
      changed(doc);
    },

    /** Whether `account` has photos here to lose, so sign-out asks first: one that can be added again (needs no key),
     * or one neither kept nor uploaded while a tab still uploads to its note. */
    async kept(account: string | null): Promise<boolean> {
      const store = await storeOf();
      const rows = account && store ? (await store.list(account).catch(() => [])).filter((record) => !record.landed) : [];
      if (!rows.length || rows.some((record) => !record.unsaved)) return rows.length > 0;
      const { device } = await env();
      const held = await device?.locks.held().catch(() => null);
      // This tab also owns a note's photos for a moment while its card looks.
      return rows.some(({ doc }) => live.get(doc)?.size || (held?.has(lockOf(device!, doc)) && !owned.has(doc)));
    },

    /** Sign-out: no more writes, those under way finish, then every record of `account` goes. Needs no key. */
    async clear(account: string | null): Promise<void> {
      stopped = true;
      while (writes.size) await Promise.allSettled([...writes]);
      const store = await storeOf();
      const rows = account && store ? await store.list(account).catch(() => []) : [];
      if (rows.length) await store!.drop(rows.map((row) => row.key)).catch(() => undefined);
      for (const doc of new Set(rows.map((row) => row.doc))) changed(doc);
    },
  };
}

export type Photos = ReturnType<typeof createPhotos>;

/** This tab's. */
export const photos: Photos = createPhotos(async () => ({ device: await deviceReady(), store: await photoStore() }), photoStore);

// Sign-out's discard, in this tab or another.
onDiscard(() => photos.clear(deviceAccount()));
