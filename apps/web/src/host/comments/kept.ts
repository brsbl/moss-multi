// Words typed in a comment box, kept on this device as they are typed (docs/design/comments.md §16): a new
// comment's, a reply's, or an edit's, with what the box is on. A page can go with no warning (a frame removed, a
// phone closing it, a reload), so each change is stored as it is made, never on leaving. What is kept is sealed with
// the account's device key, as unsent note text is (unsent/device.ts), in a database of its own, so an app built
// before this one still opens the unsent store as it was. Each tab writes rows of its own, so two tabs with the same
// box open never overwrite each other's words; a tab that has gone leaves its rows for the next one to take. A box
// sent, or emptied, lets go of its row; a sign-out clears every row of the account.
import type { PictureArea } from '@moss-multi/protocol/picture-area';
import { COMMENT_DRAFTS_DB, COMMENT_DRAFTS_STORE } from '@moss-multi/protocol/unsent';
import { deviceKnown, deviceReady, isDiscarded, onDiscard, type Device } from '../collab/unsent/device.ts';
import type { Sealed } from '../collab/unsent/store.ts';
import type { Minted } from './mint.ts';

/**
 * What a box is on: words or a block (and a part of a picture) for a new comment, a thread, or a comment; or a comment
 * or reply sent and not yet confirmed (`sent`: its proposed id and the body it was sent with, sent again once).
 */
export type KeptTarget =
  | { kind: 'comment'; anchor: Minted; area?: PictureArea }
  | { kind: 'reply'; rootId: string }
  | { kind: 'edit'; commentId: string }
  | { kind: 'sent'; id: string; body: Record<string, unknown> };

export interface KeptDraft {
  key: string;
  target: KeptTarget;
  text: string;
  at: number;
}

/** A box's key in its note: one per target. */
export function keyOf(target: KeptTarget): string {
  if (target.kind === 'sent') return 'sent:' + target.id;
  if (target.kind === 'reply') return 'reply:' + target.rootId;
  if (target.kind === 'edit') return 'edit:' + target.commentId;
  return 'comment:' + target.anchor.kind + ':' + target.anchor.start + ':' + target.anchor.end;
}

/** A kept box, sealed. In the clear only what finding and taking it needs. */
export interface DraftRow {
  id: string;
  account: string;
  doc: string;
  /** The tab that writes it; another tab takes it only once that tab's lock is free. */
  owner: string;
  at: number;
  sealed: Sealed;
}

export interface DraftStore {
  put(row: DraftRow): Promise<void>;
  remove(ids: string[]): Promise<void>;
  list(account: string, doc?: string): Promise<DraftRow[]>;
  clear(account: string): Promise<void>;
}

/** Words not touched for this long are dropped when the note is next opened. */
export const KEPT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

const BY_NOTE = 'by-note';

const result = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

const committed = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new DOMException('aborted', 'AbortError'));
    tx.onerror = () => reject(tx.error ?? new DOMException('failed', 'UnknownError'));
  });

class IdbDraftStore implements DraftStore {
  constructor(private readonly db: IDBDatabase) {}

  #tx(mode: IDBTransactionMode): { tx: IDBTransaction; store: IDBObjectStore } {
    const tx = this.db.transaction(COMMENT_DRAFTS_STORE, mode, mode === 'readwrite' ? { durability: 'strict' } : undefined);
    return { tx, store: tx.objectStore(COMMENT_DRAFTS_STORE) };
  }

  async put(row: DraftRow): Promise<void> {
    const { tx, store } = this.#tx('readwrite');
    store.put(row);
    await committed(tx);
  }

  async remove(ids: string[]): Promise<void> {
    if (!ids.length) return;
    const { tx, store } = this.#tx('readwrite');
    for (const id of ids) store.delete(id);
    await committed(tx);
  }

  async list(account: string, doc?: string): Promise<DraftRow[]> {
    const { tx, store } = this.#tx('readonly');
    const range = doc === undefined ? IDBKeyRange.bound([account], [account, []]) : IDBKeyRange.only([account, doc]);
    const rows = await result(store.index(BY_NOTE).getAll(range) as IDBRequest<DraftRow[]>);
    await committed(tx);
    return rows;
  }

  async clear(account: string): Promise<void> {
    const { tx, store } = this.#tx('readwrite');
    const keys = await result(store.index(BY_NOTE).getAllKeys(IDBKeyRange.bound([account], [account, []])));
    for (const key of keys) store.delete(key);
    await committed(tx);
  }
}

async function openDraftStore(): Promise<DraftStore | null> {
  try {
    if (typeof indexedDB === 'undefined') return null;
    const request = indexedDB.open(COMMENT_DRAFTS_DB, 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore(COMMENT_DRAFTS_STORE, { keyPath: 'id' }).createIndex(BY_NOTE, ['account', 'doc']);
    };
    return new IdbDraftStore(await result(request));
  } catch {
    return null;
  }
}

/** The store in memory: tests. */
export class MemoryDraftStore implements DraftStore {
  readonly rows = new Map<string, DraftRow>();
  async put(row: DraftRow): Promise<void> {
    this.rows.set(row.id, structuredClone(row));
  }
  async remove(ids: string[]): Promise<void> {
    for (const id of ids) this.rows.delete(id);
  }
  async list(account: string, doc?: string): Promise<DraftRow[]> {
    return [...this.rows.values()].filter((row) => row.account === account && (doc === undefined || row.doc === doc)).map((row) => structuredClone(row));
  }
  async clear(account: string): Promise<void> {
    for (const row of await this.list(account)) this.rows.delete(row.id);
  }
}

const ownerLock = (tab: string): string => 'moss-multi:comment-drafts:owner:' + tab;
const takeLock = (account: string, doc: string): string => 'moss-multi:comment-drafts:take:' + account + ':' + doc;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A box's words with another tab's words for the same box after them, as a failed reply comes back to its box. */
const joined = (text: string, more: string): string => (text.trim().includes(more.trim()) ? text : text.trim() + '\n\n' + more.trim());

export interface KeptPlace {
  device: Device;
  store: DraftStore;
}

type Due = { doc: string; draft: KeptDraft } | null;

/**
 * One tab's kept boxes. Each change to a box is stored in the order it was made, one write at a time, the newest text
 * of a box replacing any of it not yet written, so a burst of typing is at most one write behind the last key.
 */
export class KeptDrafts {
  #tab: string | null = null;
  /** This tab's id, made on first use: the server's render loads this module, and a Worker makes no random value then. */
  get tab(): string {
    return (this.#tab ??= crypto.randomUUID());
  }
  /** The newest text of each box this tab holds, by note and key: what a box opened again in this tab shows. */
  readonly #shown = new Map<string, Map<string, KeptDraft>>();
  /** Boxes whose newest text is not stored yet, by row id; null lets the row go. */
  readonly #due = new Map<string, Due>();
  #writing: Promise<void> | null = null;
  /** Changes not yet queued for writing: the store is still opening. */
  readonly #queued = new Set<Promise<void>>();
  #ready: Promise<KeptPlace | null> | null = null;
  #stopped = false;

  /** `known`: whether the device is known yet; until it is, place waits and this tab has kept nothing. */
  constructor(private readonly place: () => Promise<KeptPlace | null>, private readonly known: () => boolean = () => true) {
    // A sign-out that discards what the device keeps (device.ts) lets these go too, whether this tab kept any or not.
    onDiscard(() => this.discard());
  }

  #start(): Promise<KeptPlace | null> {
    this.#ready ??= this.place().then(async (ready) => {
      if (!ready) return null;
      // Held for this tab's life: another tab takes these rows only once it has gone.
      await ready.device.locks.hold(ownerLock(this.tab)).catch(() => undefined);
      return ready;
    }).catch(() => null);
    return this.#ready;
  }

  #rowId(account: string, doc: string, key: string): string {
    return account + '\n' + doc + '\n' + key + '\n' + this.tab;
  }

  /** What this tab shows in box key of note doc, if anything. */
  shown(doc: string, key: string): KeptDraft | undefined {
    return this.#shown.get(doc)?.get(key);
  }

  /** Every box this tab shows for note doc. */
  shownIn(doc: string): KeptDraft[] {
    return [...(this.#shown.get(doc)?.values() ?? [])];
  }

  /** The box on target, in note doc, now holds text; blank text lets it go. */
  keep(doc: string, target: KeptTarget, text: string): void {
    if (!text.trim()) {
      this.forget(doc, keyOf(target));
      return;
    }
    const draft: KeptDraft = { key: keyOf(target), target, text, at: Date.now() };
    let shown = this.#shown.get(doc);
    if (!shown) this.#shown.set(doc, (shown = new Map()));
    shown.set(draft.key, draft);
    this.#enqueue(doc, draft.key, { doc, draft });
  }

  /** Box key of note doc was sent or emptied: its words go, here and on the device. */
  forget(doc: string, key: string): void {
    const shown = this.#shown.get(doc);
    shown?.delete(key);
    if (shown?.size === 0) this.#shown.delete(doc);
    this.#enqueue(doc, key, null);
  }

  /** As forget, only while the box still holds text: a send's answer, with nothing typed since. */
  forgetIf(doc: string, key: string, text: string): void {
    const now = this.shown(doc, key);
    if (now && now.text.trim() === text.trim()) this.forget(doc, key);
  }

  #enqueue(doc: string, key: string, entry: Due): void {
    const queued = this.#queue(doc, key, entry).finally(() => this.#queued.delete(queued));
    this.#queued.add(queued);
  }

  async #queue(doc: string, key: string, entry: Due): Promise<void> {
    const ready = await this.#start();
    if (!ready || this.#stopped || isDiscarded()) return;
    this.#due.set(this.#rowId(ready.device.account, doc, key), entry);
    this.#writing ??= this.#write(ready).finally(() => {
      this.#writing = null;
    });
  }

  async #write(ready: KeptPlace): Promise<void> {
    while (this.#due.size && !this.#stopped) {
      const [id, entry] = this.#due.entries().next().value as [string, Due];
      this.#due.delete(id);
      try {
        if (!entry) await ready.store.remove([id]);
        else {
          const sealed = await ready.device.seal(encoder.encode(JSON.stringify(entry.draft)));
          // Newer words for this box arrived while sealing: they are written next, and these never land after them.
          if (this.#due.has(id) || this.#stopped) continue;
          await ready.store.put({ id, account: ready.device.account, doc: entry.doc, owner: this.tab, at: entry.draft.at, sealed });
        }
      } catch {
        // A store that fails keeps nothing more; the box still holds the words.
      }
    }
  }

  /** Resolves once every change made so far is stored. */
  async flushed(): Promise<void> {
    while (this.#queued.size || this.#writing) {
      await Promise.all([...this.#queued]);
      if (this.#writing) await this.#writing;
    }
  }

  /**
   * Opening note doc: takes the boxes that tabs no longer open left for it, and shows them in this tab, newest first.
   * Two tabs' words for one box come back together in it, the newer first.
   */
  async take(doc: string): Promise<KeptDraft[]> {
    const ready = await this.#start();
    if (!ready || this.#stopped || isDiscarded()) return [];
    const { device, store } = ready;
    await this.flushed();
    try {
      return await device.locks.exclusive(takeLock(device.account, doc), async () => {
        const live = await device.locks.held();
        const now = Date.now();
        const gone: string[] = [];
        const found: { row: DraftRow; draft: KeptDraft }[] = [];
        for (const row of await store.list(device.account, doc)) {
          // This tab's own rows are boxes it still shows; another tab's, only once that tab has gone.
          if (row.owner === this.tab || live.has(ownerLock(row.owner))) continue;
          if (now - row.at > KEPT_MAX_AGE_MS) {
            gone.push(row.id);
            continue;
          }
          try {
            found.push({ row, draft: JSON.parse(decoder.decode(await device.open(row.sealed))) as KeptDraft });
          } catch {
            // Sealed under a key this account no longer has: it can never be read.
            gone.push(row.id);
          }
        }
        found.sort((a, b) => b.draft.at - a.draft.at);
        const boxes = new Map<string, { draft: KeptDraft; rows: DraftRow[] }>();
        for (const { row, draft } of found) {
          const box = boxes.get(draft.key);
          if (!box) boxes.set(draft.key, { draft: { ...draft }, rows: [row] });
          else if (draft.target.kind === 'sent') box.rows.push(row);
          else {
            box.draft.text = joined(box.draft.text, draft.text);
            box.rows.push(row);
          }
        }
        const taken: KeptDraft[] = [];
        for (const { draft, rows } of boxes.values()) {
          const id = this.#rowId(device.account, doc, draft.key);
          // This tab holds the box now: one row of its own, written before the old ones go.
          await store.put({ id, account: device.account, doc, owner: this.tab, at: draft.at, sealed: await device.seal(encoder.encode(JSON.stringify(draft))) });
          for (const row of rows) gone.push(row.id);
          taken.push(draft);
        }
        await store.remove(gone);
        let shown = this.#shown.get(doc);
        if (!shown) this.#shown.set(doc, (shown = new Map()));
        for (const draft of taken) if (!shown.has(draft.key)) shown.set(draft.key, draft);
        return taken;
      });
    } catch {
      return [];
    }
  }

  /** The sign-out: nothing more is kept in this tab, and what this account kept on this device goes. */
  async discard(): Promise<void> {
    this.#stopped = true;
    this.#shown.clear();
    this.#due.clear();
    if (!this.known()) return;
    await this.flushed();
    const ready = await this.place().catch(() => null);
    await ready?.store.clear(ready.device.account).catch(() => undefined);
  }
}

/** This tab's kept boxes. */
export const kept = new KeptDrafts(async () => {
  const device = await deviceReady();
  if (!device) return null;
  const store = await openDraftStore();
  return store ? { device, store } : null;
}, deviceKnown);
