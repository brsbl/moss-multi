// A kept write's first copy, made as it is typed (A§10.6). Storing a write takes asynchronous steps (sealing, then an
// IndexedDB commit), and a page torn down at once never runs them: Moss Next's frame, which bb removes the moment she
// opens a thread, or a tab the system kills. So each write is also put, synchronously, in a small journal in the
// origin's localStorage, sealed there too, with a key stream made ahead of time (AES-CTR under a key derived from the
// account's device key): without the account's session it is as unreadable as the store. A copy goes once its row is
// stored or an ack covers it, and at sign-out; the next session moves what a gone page left into the store
// (adoptJournal, device.ts).
import { base64ToBytes, bytesToBase64 } from '@moss-multi/protocol/sync';

/** The part of the Web Storage API the journal uses. */
export interface JournalStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Who wrote a copy, and where it goes once stored: what a store row needs besides its sealed body. */
export interface JournalEntry {
  account: string;
  doc: string;
  owner: string;
  seq: number;
  at: number;
  protocol: number;
}

/** A copy as kept: its entry, and its body sealed with the key stream at `block› of the stream named by `nonce›. */
export interface JournalCopy extends JournalEntry {
  nonce: string;
  block: number;
  data: string;
}

const PREFIX = 'moss-multi:unsent-journal:';
/** Words typed in comment boxes (comments/kept.ts): a journal of their own, which a note's adoption never reads. */
export const COMMENT_PREFIX = 'moss-multi:comment-journal:';
/** The most one page keeps of comment words, apart from and far under its share for note text. */
export const COMMENT_BYTES = 64 * 1024;
/** The most one page keeps in the journal at once: localStorage is the whole origin's, bb's own app included. */
export const JOURNAL_BYTES = 512 * 1024;
const STREAM_BYTES = 256 * 1024;
const BLOCK = 16;

const counter = (nonce: Uint8Array, block: number): Uint8Array<ArrayBuffer> => {
  const value = new Uint8Array(16);
  value.set(nonce);
  new DataView(value.buffer).setBigUint64(8, BigInt(block));
  return value;
};

const keyStream = async (key: CryptoKey, nonce: Uint8Array, block: number, bytes: number): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CTR', counter: counter(nonce, block), length: 64 }, key, new Uint8Array(bytes)));

const isCopy = (value: unknown): value is JournalCopy => {
  const copy = value as Partial<JournalCopy> | null;
  return typeof copy === 'object' && copy !== null && typeof copy.account === 'string' && typeof copy.doc === 'string'
    && typeof copy.owner === 'string' && typeof copy.seq === 'number' && typeof copy.at === 'number' && typeof copy.protocol === 'number'
    && typeof copy.nonce === 'string' && typeof copy.block === 'number' && typeof copy.data === 'string';
};

/** The account's copies in `storage› under `prefix›, oldest first. */
function copies(storage: JournalStorage, account: string, prefix = PREFIX): { name: string; copy: JournalCopy }[] {
  const found: { name: string; copy: JournalCopy }[] = [];
  try {
    for (let index = 0; index < storage.length; index += 1) {
      const name = storage.key(index);
      if (!name?.startsWith(prefix)) continue;
      let copy: unknown;
      try {
        copy = JSON.parse(storage.getItem(name) ?? 'null');
      } catch {
        copy = null;
      }
      if (isCopy(copy) && copy.account === account) found.push({ name, copy });
    }
  } catch {
    // storage that cannot be read holds nothing
  }
  return found.sort((a, b) => a.copy.at - b.copy.at || a.copy.seq - b.copy.seq);
}

/** Whether `storage› holds comment words of the account's, whoever wrote them. Needs no key. */
export const commentCopies = (storage: JournalStorage, account: string): boolean => copies(storage, account, COMMENT_PREFIX).length > 0;

/** Sign-out: every copy of the account's goes, note text and comment words, whoever wrote it. Needs no key. */
export function forgetJournal(storage: JournalStorage, account: string): void {
  for (const { name } of [...copies(storage, account), ...copies(storage, account, COMMENT_PREFIX)]) {
    try {
      storage.removeItem(name);
    } catch {
      // gone already
    }
  }
}

export class Journal {
  /** Key streams made ahead, each used once: a copy takes whole blocks of one, never a block another took. */
  #streams: { nonce: Uint8Array; bytes: Uint8Array; used: number }[] = [];
  #making: Promise<void> | null = null;
  /** This page's copies and their sizes, held to JOURNAL_BYTES. */
  readonly #mine = new Map<string, number>();
  #bytes = 0;

  /** Storage refused a copy for want of room: true when this made some, and the copy is tried once more. */
  onFull: (() => boolean) | null = null;

  /** `byDoc`: names carry the note, so a note's copies are found without reading the others. */
  constructor(readonly storage: JournalStorage, private readonly key: CryptoKey, private readonly prefix = PREFIX, private readonly limit = JOURNAL_BYTES, private readonly byDoc = false) {
    void this.#make();
  }

  /** Whether a key stream is ready: a copy refused while none is can be tried again once one is. */
  get sealing(): boolean {
    return this.#streams.length > 0;
  }

  /** Resolves once a key stream is ready to seal with. */
  ready(): Promise<void> {
    return this.#making ?? Promise.resolve();
  }

  #make(): Promise<void> {
    this.#making ??= (async () => {
      try {
        while (this.#streams.length < 2) {
          const nonce = crypto.getRandomValues(new Uint8Array(8));
          this.#streams.push({ nonce, bytes: await keyStream(this.key, nonce, 0, STREAM_BYTES), used: 0 });
        }
      } catch {
        // no key stream: writes are not journaled, and are kept as before
      }
    })().finally(() => {
      this.#making = null;
    });
    return this.#making;
  }

  /**
   * Keeps a sealed copy of `data› now, in place of the copy under the same owner and seq if there is one; its name, or
   * null when none could be kept (no key stream yet, too large, full), the earlier copy then staying as it was.
   */
  write(entry: JournalEntry, data: Uint8Array): string | null {
    const name = `${this.prefix}${this.byDoc ? `${entry.doc}:` : ''}${entry.owner}:${entry.seq}`;
    const before = this.#mine.get(name) ?? 0;
    if (this.#bytes - before + data.byteLength > this.limit) return null;
    while (this.#streams[0] && this.#streams[0].used + data.byteLength > this.#streams[0].bytes.byteLength) this.#streams.shift();
    const stream = this.#streams[0];
    if (this.#streams.length < 2) void this.#make();
    if (!stream) return null;
    const at = stream.used;
    stream.used += Math.ceil(data.byteLength / BLOCK) * BLOCK;
    const sealed = new Uint8Array(data.byteLength);
    for (let index = 0; index < data.byteLength; index += 1) sealed[index] = data[index] ^ stream.bytes[at + index];
    const copy = JSON.stringify({ ...entry, nonce: bytesToBase64(stream.nonce), block: at / BLOCK, data: bytesToBase64(sealed) } satisfies JournalCopy);
    try {
      this.storage.setItem(name, copy);
    } catch {
      try {
        if (!this.onFull?.()) return null;
        this.storage.setItem(name, copy);
      } catch {
        return null;
      }
    }
    this.#mine.set(name, data.byteLength);
    this.#bytes += data.byteLength - before;
    return name;
  }

  remove(name: string): void {
    try {
      this.storage.removeItem(name);
    } catch {
      // gone already
    }
    const bytes = this.#mine.get(name);
    if (bytes === undefined) return;
    this.#mine.delete(name);
    this.#bytes -= bytes;
  }

  /** The account's copies, oldest first: this page's and any a gone page left; with `doc›, only that note's. */
  list(account: string, doc?: string): { name: string; copy: JournalCopy }[] {
    const found = copies(this.storage, account, this.byDoc && doc !== undefined ? `${this.prefix}${doc}:` : this.prefix);
    return doc === undefined ? found : found.filter(({ copy }) => copy.doc === doc);
  }

  /** A copy's body. One sealed under another key opens as noise, which the claim then drops as unreadable. */
  async open(copy: JournalCopy): Promise<Uint8Array> {
    const sealed = base64ToBytes(copy.data);
    const stream = await keyStream(this.key, base64ToBytes(copy.nonce), copy.block, sealed.byteLength);
    const data = new Uint8Array(sealed.byteLength);
    for (let index = 0; index < sealed.byteLength; index += 1) data[index] = sealed[index] ^ stream[index];
    return data;
  }
}

/** The journal's key, derived from the account's device key so neither key can stand in for the other. */
export async function journalKey(deviceKey: Uint8Array): Promise<CryptoKey> {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(deviceKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: new TextEncoder().encode('moss-multi:unsent-journal') },
    base,
    { name: 'AES-CTR', length: 256 },
    false,
    ['encrypt'],
  );
}
