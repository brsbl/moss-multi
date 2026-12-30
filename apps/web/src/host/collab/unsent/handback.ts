// Kept edits that cannot be sent, offered back in Recover unsaved text (A§10.6, UnsavedCard): each entry is the words
// one refusal left, with its note's title and why. It stays on the device, as handed back, until the person dismisses
// it, so a reload or a killed tab offers it again; nothing here applies it anywhere.
import type { HandBackReason } from '@moss-multi/protocol/unsent';
import { useSyncExternalStore } from 'react';
import { decodeBody, wordsOf, type EditBody } from './body.ts';
import { deviceReady, type Device } from './device.ts';
import type { StoredEdit } from './store.ts';

export interface HandBack {
  id: string;
  docId: string;
  title: string;
  reason: HandBackReason;
  blocks: string[];
  at: number;
  /** The kept edits it came from, removed at Dismiss. */
  keys: number[];
}

const entries = new Map<string, HandBack>();
const listeners = new Set<() => void>();
let version = 0;
const cache = new Map<string, { version: number; list: HandBack[] }>();
const NONE: HandBack[] = [];

function changed(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

let nextId = 1;

/** Offers words back; an entry with no words (only deletes were left) is let go at once. */
export function offerHandBack(entry: Omit<HandBack, 'id'>): HandBack | null {
  if (entry.blocks.length === 0) {
    void deviceReady().then((device) => device?.store.remove(entry.keys)).catch(() => undefined);
    return null;
  }
  const full = { ...entry, id: `h${nextId++}` };
  entries.set(full.id, full);
  changed();
  return full;
}

/** Builds the entry for `bodies› of `docId› and offers it. */
export function offerBodies(docId: string, reason: HandBackReason, bodies: EditBody[], keys: number[], at = Date.now()): HandBack | null {
  const title = [...bodies].reverse().find((body) => body.title.trim())?.title.trim() ?? '';
  return offerHandBack({ docId, title, reason, blocks: wordsOf(bodies), at, keys });
}

/** The entries of `docId›. */
export const handedBack = (docId: string): HandBack[] => [...entries.values()].filter((entry) => entry.docId === docId);

/**
 * What a pane of `docId› offers: its own entries, and those of notes no pane of this tab shows (a deleted note, one
 * she can no longer open), so nothing waits where she cannot see it. `shown› says whether a pane shows a note.
 */
export function handBacksFor(docId: string | null, shown: (id: string) => boolean): HandBack[] {
  const key = docId ?? '';
  const hit = cache.get(key);
  if (hit && hit.version === version) return hit.list;
  const list = [...entries.values()].filter((entry) => entry.docId === docId || !shown(entry.docId));
  const stable = list.length ? list : NONE;
  cache.set(key, { version, list: stable });
  return stable;
}

export function useHandBacks(docId: string | null, shown: (id: string) => boolean): HandBack[] {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => handBacksFor(docId, shown), () => NONE);
}

/** A change in which notes the panes show changes what each offers. */
export function handBacksShownChanged(): void {
  changed();
}

/** The person dismisses one entry: its kept edits go. */
export async function dismissHandBack(id: string): Promise<void> {
  const entry = entries.get(id);
  if (!entry) return;
  entries.delete(id);
  changed();
  const device = await deviceReady();
  try {
    await device?.store.remove(entry.keys);
  } catch {
    // gone with the store already
  }
}

/** Offers again what this account had offered back on this device before (a reload, another tab, a killed one). */
export async function loadHandBacks(device: Device): Promise<void> {
  let rows: StoredEdit[];
  try {
    rows = (await device.store.list(device.account)).filter((row) => row.state === 'handed-back');
  } catch {
    return;
  }
  const known = new Set([...entries.values()].flatMap((entry) => entry.keys));
  const groups = new Map<string, StoredEdit[]>();
  for (const row of rows) {
    if (known.has(row.key)) continue;
    const group = `${row.doc}\u0000${row.reason ?? 'unresolved'}`;
    groups.set(group, [...(groups.get(group) ?? []), row]);
  }
  for (const group of groups.values()) {
    const bodies: EditBody[] = [];
    for (const row of group) {
      try {
        const body = decodeBody(await device.open(row.sealed));
        if (body) bodies.push(body);
      } catch {
        // sealed under a key this account no longer has
      }
    }
    offerBodies(group[0].doc, group[0].reason ?? 'unresolved', bodies, group.map((row) => row.key), group[0].at);
  }
}

/** Tests: forgets every entry. */
export function clearHandBacks(): void {
  entries.clear();
  changed();
}
