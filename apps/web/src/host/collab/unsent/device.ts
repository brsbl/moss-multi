// This device's place for unsent edits (A§10.6), once per tab: the signed-in account, its sealing key, the IndexedDB
// store and the Web Locks that say which session owns what. The key is the server's for this account
// (DEVICE_KEY_PATH), held in memory only and never extractable, so what is kept is unreadable without that account's
// session: another person on the same browser, or anyone reading its files, sees only sealed bytes.
import { DEVICE_KEY_PATH } from '@moss-multi/protocol/unsent';
import { heldRead } from '../../leave.ts';
import { base64ToBytes } from '@moss-multi/protocol/sync';
import { useSyncExternalStore } from 'react';
import { openEditStore, type EditStore, type Sealed } from './store.ts';

export interface Locks {
  /** Holds `name› until the returned release is called, or the tab goes (the browser releases it then). */
  hold(name: string): Promise<() => void>;
  /** Runs `run› holding `name› exclusively across every tab of this device. */
  exclusive<T>(name: string, run: () => Promise<T>): Promise<T>;
  /** The names held now, by any tab. */
  held(): Promise<Set<string>>;
}

export interface Device {
  account: string;
  store: EditStore;
  locks: Locks;
  /** Moss runs in a frame on another site, whose storage the browser may keep only for the session (WebKit). */
  framed: boolean;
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
  return {
    async hold(name) {
      held.add(name);
      return () => held.delete(name);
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
    exclusive: <T>(name: string, run: () => Promise<T>) => manager.request(name, run) as unknown as Promise<T>,
    async held() {
      const snapshot = await manager.query();
      return new Set((snapshot.held ?? []).map((lock) => lock.name ?? '').filter(Boolean));
    },
  };
}

/** A frame whose top-level page is another origin: its storage is partitioned under that site, and may not last. */
function crossOriginFrame(): boolean {
  try {
    return window.top !== window && window.top?.location.origin !== window.location.origin;
  } catch {
    return true;
  }
}

async function deviceKey(): Promise<CryptoKey | null> {
  try {
    // Held while the page leaves, as the tab's other reads are (leave.ts), so a navigation never cuts it off mid-flight.
    const key = await heldRead((signal) => fetch(DEVICE_KEY_PATH, { credentials: 'same-origin', cache: 'no-store', signal }), async (response) => {
      if (!response.ok) return null;
      const body = (await response.json()) as { key?: unknown };
      return typeof body.key === 'string' ? body.key : null;
    });
    if (key === null) return null;
    return await crypto.subtle.importKey('raw', new Uint8Array(base64ToBytes(key)), 'AES-GCM', false, ['encrypt', 'decrypt']);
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
  void (async () => {
    const locks = webLocks();
    const store = locks ? await openEditStore() : null;
    const key = store ? await deviceKey() : null;
    if (!locks || !store || !key) {
      settle(null);
      return;
    }
    settle({ account: signedIn, store, locks, framed: crossOriginFrame(), ...sealerFor(key) });
  })();
}

/** Tests: a device of their own. */
export function useDeviceForTests(device: Device | null): void {
  started = true;
  account = device?.account ?? null;
  current = device;
  ready = Promise.resolve(device);
}

/** Whether this device keeps anything of this account's: sent or offered back, by this tab or another. */
export async function keptOnDevice(): Promise<boolean> {
  const device = current;
  if (!device) return false;
  try {
    return (await device.store.list(device.account)).length > 0;
  } catch {
    return false;
  }
}

/** The sign-out's discard (sign-out-guard.ts): everything this account keeps here goes, and nothing more is kept. */
export async function discardKept(): Promise<void> {
  discarded = true;
  const device = current;
  if (!device) return;
  try {
    await device.store.clear(device.account);
  } catch {
    // nothing could be kept to begin with
  }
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
