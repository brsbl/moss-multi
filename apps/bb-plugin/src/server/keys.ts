// Page keys and socket tickets: the proof that a call comes from the Moss page the plugin served. A page key is minted
// for each page load and kept (hashed) across bb restarts, so an open page keeps working; a ticket admits one socket,
// to one path, within TICKET_MS.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { PluginKvStorage } from './sdk.ts';

const hash = (key: string) => createHash('sha256').update(key).digest('base64url');

/** A page that has not called in this long must load again. */
export const PAGE_KEY_IDLE_MS = 30 * 24 * 60 * 60 * 1000;
/** The most page keys kept; the least recently used go first. */
const PAGE_KEYS_MAX = 200;
const STORE = 'page-keys';
/** How stale the stored last uses may get: they are written at most this often. */
const SAVE_EVERY_MS = 60 * 60 * 1000;

export class PageKeys {
  /** Read once: two first loads at once share one read, so neither replaces a key the other minted. */
  #keys: Promise<Map<string, number>> | null = null;
  #dirty = false;
  /** When the keys were last written; writes go one after another, each of the keys as they are then. */
  #savedAt = 0;
  #saving: Promise<void> = Promise.resolve();
  constructor(private readonly kv: PluginKvStorage, private readonly now = () => Date.now()) {}

  #load(): Promise<Map<string, number>> {
    this.#keys ??= this.kv.get<Record<string, number>>(STORE).then((stored) => new Map(Object.entries(stored ?? {})));
    return this.#keys;
  }

  #save(): Promise<void> {
    this.#saving = this.#saving.catch(() => undefined).then(async () => {
      if (!this.#dirty || !this.#keys) return;
      this.#dirty = false;
      this.#savedAt = this.now();
      await this.kv.set(STORE, Object.fromEntries(await this.#keys));
    });
    return this.#saving;
  }

  async mint(): Promise<string> {
    const keys = await this.#load();
    const key = randomBytes(32).toString('base64url');
    keys.set(hash(key), this.now());
    while (keys.size > PAGE_KEYS_MAX) keys.delete(keys.keys().next().value as string);
    this.#dirty = true;
    await this.#save();
    return key;
  }

  async valid(key: string | null): Promise<boolean> {
    if (!key || key.length > 100) return false;
    const keys = await this.#load();
    const id = hash(key);
    const seen = keys.get(id);
    if (seen === undefined) return false;
    const now = this.now();
    if (now - seen > PAGE_KEY_IDLE_MS) {
      keys.delete(id);
      this.#dirty = true;
      await this.#save();
      return false;
    }
    // Used: it moves to the back. Uses are written at most once an hour, so a page in use never goes stale on disk.
    keys.delete(id);
    keys.set(id, now);
    this.#dirty = true;
    if (now - this.#savedAt > SAVE_EVERY_MS) await this.#save();
    return true;
  }

  /** Signing out ends every page's key: each page loads again. */
  async clear(): Promise<void> {
    this.#keys = Promise.resolve(new Map());
    this.#dirty = true;
    await this.#save();
  }
}

export const TICKET_MS = 20_000;

export class Tickets {
  readonly #tickets = new Map<string, { path: string; expires: number }>();
  constructor(private readonly now = () => Date.now()) {}

  /** The session ended: no ticket issued for it admits a socket. */
  clear(): void {
    this.#tickets.clear();
  }

  issue(path: string): string {
    const now = this.now();
    for (const [ticket, entry] of this.#tickets) if (entry.expires < now) this.#tickets.delete(ticket);
    const ticket = randomBytes(24).toString('base64url');
    this.#tickets.set(ticket, { path, expires: now + TICKET_MS });
    return ticket;
  }

  /** True once for a ticket issued for `path` and not yet expired; any use spends it. */
  spend(ticket: string | null, path: string): boolean {
    if (!ticket) return false;
    const entry = this.#tickets.get(ticket);
    this.#tickets.delete(ticket);
    if (!entry || entry.expires < this.now()) return false;
    const a = Buffer.from(entry.path);
    const b = Buffer.from(path);
    return a.length === b.length && timingSafeEqual(a, b);
  }
}
