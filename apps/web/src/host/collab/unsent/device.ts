// This device's place for unsent edits (A§10.6), once per tab: the signed-in account, its sealing key, the IndexedDB
// store and the Web Locks that say which session owns what. The key is the server's for this account
// (DEVICE_KEY_PATH), held in memory only and never extractable, so what is kept is unreadable without that account's
// session: another person on the same browser, or anyone reading its files, sees only sealed bytes.
import { DEVICE_KEY_PATH } from '@moss-multi/protocol/unsent';
import { heldRead } from '../../leave.ts';
import { base64ToBytes } from '@moss-multi/protocol/sync';
import { useSyncExternalStore } from 'react';
import { COMMENT_BYTES, COMMENT_PREFIX, commentCopies, forgetJournal, Journal, journalKey, type JournalStorage } from './journal.ts';
import { openEditStore, type EditStore, type NewEdit, type Sealed } from './store.ts';

export interface Locks {
  /** Holds `name› until the returned release is called, or the tab goes (the browser releases it then). */
  hold(name: string): Promise<() => void>;
  /** Holds `name` now if nobody does, else null. */
  tryHold(name: string): Promise<(() => void) | null>;
  /** Runs `run› holding `name› exclusively across every tab of this device. */
  exclusive<T>(name: string, run: () => Promise<T>): Promise<T>;
  /** The names held now, exclusively, by any tab: a session's owner lock, not a wait on it (`released›). */
  held(): Promise<Set<string>>;
  /** Resolves once nobody holds `name›: at once when nobody does. Waiting takes no hold that `held› reports. */
  released(name: string): Promise<void>;
}

export interface Device {
  account: string;
  store: EditStore;
  locks: Locks;
  /**
   * Moss runs in WebKit in a frame on another site, whose storage WebKit keeps only until the browser quits
   * (webkit.org/blog/11338). Elsewhere a frame's storage is partitioned under the site framing Moss but lasts.
   */
  framed: boolean;
  /** Each kept write's synchronous first copy, until its row is stored (journal.ts); none where there is no storage. */
  journal?: Journal | null;
  /** Words typed in comment boxes, kept the same way, apart (comments/kept.ts). */
  comments?: Journal | null;
  seal(data: Uint8Array): Promise<Sealed>;
  open(sealed: Sealed): Promise<Uint8Array>;
}

/** The lock a live session holds for the edits it owns. */
export const ownerLock = (owner: string): string => `moss-multi:unsent:owner:${owner}`;
/** Claims of one note's edits take turns across tabs. */
export const claimLock = (account: string, docId: string): string => `moss-multi:unsent:claim:${account}:${docId}`;

export function sealerFor(key: CryptoKey): Pick<Device, 'seal' | 'open'> {
  return {
    async seal(data) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      return { iv, data: new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, new Uint8Array(data))) };
    },
    async open(sealed) {
      return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(sealed.iv) }, key, new Uint8Array(sealed.data)));
    },
  };
}

/** Locks within one JavaScript realm: tests, where every "tab" shares one. */
export function memoryLocks(): Locks {
  const held = new Set<string>();
  const turns = new Map<string, Promise<unknown>>();
  const waits = new Map<string, (() => void)[]>();
  const hold = async (name: string) => {
    held.add(name);
    return () => {
      held.delete(name);
      for (const done of waits.get(name) ?? []) done();
      waits.delete(name);
    };
  };
  return {
    hold,
    tryHold: async (name) => (held.has(name) ? null : hold(name)),
    released(name) {
      if (!held.has(name)) return Promise.resolve();
      return new Promise<void>((resolve) => waits.set(name, [...(waits.get(name) ?? []), resolve]));
    },
    exclusive(name, run) {
      const next = (turns.get(name) ?? Promise.resolve()).then(run, run);
      turns.set(name, next.catch(() => undefined));
      return next;
    },
    async held() {
      return new Set(held);
    },
  };
}

/** The Web Locks API, or null where the browser has none (it is off in Lockdown Mode). */
function webLocks(): Locks | null {
  const manager = typeof navigator === 'undefined' ? undefined : navigator.locks;
  if (!manager) return null;
  return {
    hold: (name) => new Promise((granted, refused) => {
      manager.request(name, () => new Promise<void>((release) => granted(() => release()))).catch(refused);
    }),
    tryHold: (name) => new Promise((granted, refused) => {
      manager.request(name, { ifAvailable: true }, (lock) => (lock ? new Promise<void>((release) => granted(() => release())) : granted(null))).catch(refused);
    }),
    exclusive: <T>(name: string, run: () => Promise<T>) => manager.request(name, run) as unknown as Promise<T>,
    async held() {
      const snapshot = await manager.query();
      return new Set((snapshot.held ?? []).filter((lock) => lock.mode !== 'shared').map((lock) => lock.name ?? '').filter(Boolean));
    },
    // Shared, so every tab waiting on one owner is let in together, and none of them looks like an owner meanwhile.
    released: (name) => manager.request(name, { mode: 'shared' }, () => undefined).then(() => undefined, () => undefined),
  };
}

/** A frame whose top-level page is another origin: its storage is partitioned under that site. */
function crossOriginFrame(): boolean {
  try {
    return window.top !== window && window.top?.location.origin !== window.location.origin;
  } catch {
    return true;
  }
}

/** WebKit, as every browser on iOS is: in a cross-site frame it keeps IndexedDB in memory only (webkit.org/blog/11338). */
function webKit(): boolean {
  const agent = typeof navigator === 'undefined' ? '' : navigator.userAgent;
  return /AppleWebKit/.test(agent) && !/Chrome\/|Chromium\//.test(agent);
}

/** The origin's localStorage, where the browser gives it. */
function localStore(): JournalStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

async function deviceKey(): Promise<{ key: CryptoKey; journal: CryptoKey | null } | null> {
  try {
    // Held while the page leaves, as the tab's other reads are (leave.ts), so a navigation never cuts it off mid-flight.
    const key = await heldRead((signal) => fetch(DEVICE_KEY_PATH, { credentials: 'same-origin', cache: 'no-store', signal }), async (response) => {
      if (!response.ok) return null;
      const body = (await response.json()) as { key?: unknown };
      return typeof body.key === 'string' ? body.key : null;
    });
    if (key === null) return null;
    const raw = new Uint8Array(base64ToBytes(key));
    return {
      key: await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']),
      journal: await journalKey(raw).catch(() => null),
    };
  } catch {
    return null;
  }
}

let account: string | null = null;
let started = false;
let settle: (device: Device | null) => void = () => {};
let ready = new Promise<Device | null>((resolve) => { settle = resolve; });
/** The device once known; undefined before. */
let current: Device | null | undefined;
void ready.then((device) => { current = device; });
/** The person chose to discard what this device keeps (sign-out): nothing more is kept in this tab. */
let discarded = false;

/** The account this tab is signed in as, for the doc socket (ACCOUNT_PARAM); null before it is known or anonymous. */
export const deviceAccount = (): string | null => account;

/** This tab's device, once known: null when nothing can be kept (signed out, no storage, no locks, no key). */
export const deviceReady = (): Promise<Device | null> => ready;

export const isDiscarded = (): boolean => discarded;

/**
 * Called once the tab knows who is signed in (host/auth.ts): opens the store and fetches the account's key. A tab
 * signs in at most once; a different person means a new page (sign-out leaves it).
 */
export function startDevice(signedIn: string | null): void {
  if (started) return;
  started = true;
  account = signedIn;
  if (!signedIn) {
    settle(null);
    return;
  }
  // Listening from the start, so a sign-out in another tab reaches a tab still opening its store.
  listen(signedIn);
  void (async () => {
    const locks = webLocks();
    const store = locks ? await openEditStore() : null;
    const keys = store ? await deviceKey() : null;
    if (!locks || !store || !keys) {
      settle(null);
      return;
    }
    const storage = localStore();
    const journal = storage && keys.journal ? new Journal(storage, keys.journal) : null;
    const comments = storage && keys.journal ? new Journal(storage, keys.journal, COMMENT_PREFIX, COMMENT_BYTES, true) : null;
    // Note text comes first: storage full, this page's comment copies give way (comments/kept.ts).
    if (journal) journal.onFull = () => [...freers].map((free) => free()).some(Boolean);
    settle({ account: signedIn, store, locks, framed: crossOriginFrame() && webKit(), journal, comments, ...sealerFor(keys.key) });
  })();
}

// What tabs of this device tell each other: a note's kept edits changed (another tab may now pick up a closed one's),
// or the person chose to discard everything this account keeps here (sign-out, in any tab).
type Told = { t: 'rows'; account: string; doc: string } | { t: 'discard'; account: string };
const CHANNEL = 'moss-multi:unsent';
let channel: BroadcastChannel | null = null;
const rowListeners = new Set<(doc: string, from: object | null) => void>();
const discardListeners = new Set<() => Promise<void> | void>();

function listen(signedIn: string): void {
  if (typeof BroadcastChannel === 'undefined' || channel) return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = (event: MessageEvent<Told>) => {
    const told = event.data;
    if (!told || told.account !== signedIn) return;
    if (told.t === 'rows') for (const listener of [...rowListeners]) listener(told.doc, null);
    else void discardHere();
  };
}

/** `from› stored or removed edits of `doc›: the note's other sessions, here and in other tabs, look again. */
export function announceRows(doc: string, from: object): void {
  for (const listener of [...rowListeners]) listener(doc, from);
  if (account) channel?.postMessage({ t: 'rows', account, doc } satisfies Told);
}

export function onRows(listener: (doc: string, from: object | null) => void): () => void {
  rowListeners.add(listener);
  return () => rowListeners.delete(listener);
}

/** `listener› stops keeping and lets what it was storing finish, before the discard clears the store. */
export function onDiscard(listener: () => Promise<void> | void): () => void {
  discardListeners.add(listener);
  return () => discardListeners.delete(listener);
}

async function discardHere(): Promise<void> {
  discarded = true;
  await Promise.all([...discardListeners].map(async (listener) => { await listener(); })).catch(() => undefined);
  // The journal's copies go too, a gone page's included; they need no key to find.
  const storage = current?.journal?.storage ?? localStore();
  if (account && storage) forgetJournal(storage, account);
  // Not known yet: this tab has stored nothing, and the discard flag stops it storing anything later.
  const device = current;
  if (!device) return;
  try {
    await device.store.clear(device.account);
  } catch {
    // nothing could be kept to begin with
  }
}

const JOURNAL_LOCK = 'moss-multi:unsent:journal';

/**
 * What pages that went mid-store left in the journal (journal.ts), moved into the store as the pending rows of their
 * owners, which are gone, so the next claim of each note takes them (keeper.ts). A copy whose owner lives is its own.
 * A store that refuses leaves them in the journal for the next try.
 */
export async function adoptJournal(device: Device): Promise<void> {
  const journal = device.journal;
  if (!journal || discarded || journal.list(device.account).length === 0) return;
  await device.locks.exclusive(JOURNAL_LOCK, async () => {
    const held = await device.locks.held();
    const edits: NewEdit[] = [];
    const names: string[] = [];
    for (const { name, copy } of journal.list(device.account)) {
      if (held.has(ownerLock(copy.owner))) continue;
      const { account, doc, owner, seq, at, protocol } = copy;
      edits.push({ account, doc, owner, seq, at, protocol, state: 'pending', sealed: await device.seal(await journal.open(copy)) });
      names.push(name);
    }
    if (edits.length) await device.store.add(edits);
    for (const name of names) journal.remove(name);
  });
}

/** Tests: a device of their own. */
export function useDeviceForTests(device: Device | null): void {
  started = true;
  discarded = false;
  account = device?.account ?? null;
  current = device;
  ready = Promise.resolve(device);
}

/** Whether this device keeps anything of this account's: sent or offered back, by this tab or another. */
export async function keptOnDevice(): Promise<boolean> {
  // Comment words are looked at on their own, so a page still starting or a store that fails still asks first.
  if (await commentsKept()) return true;
  const device = current;
  if (!device) return false;
  try {
    const rows = await device.store.list(device.account);
    // A record sealed under a key this account no longer has can never be read, sent or offered back: it goes, and
    // does not make sign-out ask.
    const unreadable: number[] = [];
    let readable = false;
    for (const row of rows) {
      try {
        await device.open(row.sealed);
        readable = true;
      } catch {
        unreadable.push(row.key);
      }
    }
    if (unreadable.length) await device.store.remove(unreadable).catch(() => undefined);
    return readable;
  } catch {
    return true; // unknown: asked
  }
}

/** Whether the comment journal holds words of this account's; with the key at hand, ones it cannot open go first. */
async function commentsKept(): Promise<boolean> {
  const comments = current?.comments;
  const storage = comments?.storage ?? localStore();
  if (!account || !storage) return false;
  for (const { name, copy } of comments?.list(account) ?? []) {
    try {
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await comments!.open(copy)));
    } catch {
      comments!.remove(name);
    }
  }
  return commentCopies(storage, account);
}

/** `free` makes room in storage when a note's copy finds none (comments/kept.ts gives up its own copies). */
const freers = new Set<() => boolean>();
export function onJournalFull(free: () => boolean): () => void {
  freers.add(free);
  return () => freers.delete(free);
}

/** The sign-out's discard (sign-out-guard.ts): everything this account keeps here goes, and nothing more is kept. */
export async function discardKept(): Promise<void> {
  // Every other tab of this account stops keeping too, or its words would go out at her next sign-in.
  if (account) channel?.postMessage({ t: 'discard', account } satisfies Told);
  await discardHere();
}

// Where each note's unacked edits are kept, as its sessions say: the connection indicator and notice read it.
const where = new Map<string, Map<object, boolean>>();
const listeners = new Set<() => void>();

export function publishKept(docId: string, session: object, kept: boolean | null): void {
  let sessions = where.get(docId);
  if (kept === null) sessions?.delete(session);
  else {
    if (!sessions) where.set(docId, (sessions = new Map()));
    sessions.set(session, kept);
  }
  if (sessions?.size === 0) where.delete(docId);
  for (const listener of [...listeners]) listener();
}

// Notes with edits kept on this device that none of this tab's sessions holds yet: a closed tab's, waiting for its
// lock to free or for the session to sync; never "All changes saved" while they wait.
const waiting = new Map<string, Set<object>>();

export function publishWaiting(docId: string, session: object, waits: boolean): void {
  let sessions = waiting.get(docId);
  if (waits) {
    if (!sessions) waiting.set(docId, (sessions = new Set()));
    if (sessions.has(session)) return;
    sessions.add(session);
  } else {
    if (!sessions?.delete(session)) return;
    if (sessions.size === 0) waiting.delete(docId);
  }
  for (const listener of [...listeners]) listener();
}

export const waitingOnDeviceFor = (docId: string | null): boolean => !!docId && (waiting.get(docId)?.size ?? 0) > 0;

export function useWaitingOnDevice(docId: string | null): boolean {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => waitingOnDeviceFor(docId), () => false);
}

/** True while every session of the note keeps its unacked edits on the device. */
export function keptOnDeviceFor(docId: string | null): boolean {
  const sessions = docId ? where.get(docId) : undefined;
  return !!sessions && sessions.size > 0 && [...sessions.values()].every(Boolean);
}

export function useKeptOnDevice(docId: string | null): boolean {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => keptOnDeviceFor(docId), () => false);
}
