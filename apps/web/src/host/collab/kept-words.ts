// Kept words as a pane sees them (T9.57; the wire form is @moss-multi/protocol/kept-words). Each entry says whose
// words were kept in which block of an open note and who removed that block, so the UI can name the writer beside
// kept words, and tell a person who was typing in a block someone else removed who removed it. This is a stable
// interface for the UI: entries only gain optional fields.
//
// The doc session records each event it hears (heardKeptWords) once its update has applied, resolving the block to
// the pane's Lexical node. Nothing here writes to the note.
import { useSyncExternalStore } from 'react';
import type { KeptBlockId, KeptWordsEvent, KeptWordsPerson } from '@moss-multi/protocol/kept-words';

export type { KeptBlockId, KeptWordsPerson } from '@moss-multi/protocol/kept-words';

export interface KeptWords {
  docId: string;
  block: KeptBlockId;
  /** The block's node in this pane's editor, or null when the pane has no node for it (yet, or any more). */
  nodeKey: string | null;
  /** Whose words the block holds that its remover never saw. */
  writers: readonly KeptWordsPerson[];
  /** Who removed the block; null when the server could not name them. */
  deletedBy: KeptWordsPerson | null;
  /** This tab's person is among the writers: someone else removed a block they were typing in. */
  mine: boolean;
  /** This tab's person removed the block. */
  byMe: boolean;
  /** Server time in ms. */
  at: number;
}

/** How long an entry stays before it lapses by itself, unless dismissed sooner. */
export const KEPT_WORDS_TTL_MS = 60_000;
/** At most this many entries per note; the oldest goes first. */
export const KEPT_WORDS_PER_NOTE = 20;

const entries = new Map<string, KeptWords[]>();
const listeners = new Set<() => void>();
const heard = new Set<(entry: KeptWords) => void>();
let version = 0;
const EMPTY: readonly KeptWords[] = Object.freeze([]);

function changed(): void {
  version += 1;
  for (const listener of [...listeners]) listener();
}

const sameBlock = (a: KeptBlockId, b: KeptBlockId) => a.client === b.client && a.clock === b.clock;

/** The doc session's record of one event; `self` is this tab's principal, `nodeKey` the block's node in its pane. */
export function heardKeptWords(docId: string, event: KeptWordsEvent, self: string | null, nodeKey: string | null, now = Date.now()): KeptWords {
  const entry: KeptWords = {
    docId,
    block: event.block,
    nodeKey,
    writers: event.writers,
    deletedBy: event.deletedBy,
    mine: self !== null && event.writers.some((writer) => writer.principalId === self),
    byMe: self !== null && event.deletedBy?.principalId === self,
    at: event.at,
  };
  const list = (entries.get(docId) ?? []).filter((old) => !sameBlock(old.block, event.block) && now - old.at < KEPT_WORDS_TTL_MS);
  list.push(entry);
  entries.set(docId, list.slice(-KEPT_WORDS_PER_NOTE));
  changed();
  for (const listener of [...heard]) listener(entry);
  return entry;
}

/** Takes one block's entry, or every entry of the note, out of the state. */
export function dismissKeptWords(docId: string, block?: KeptBlockId): void {
  const list = entries.get(docId);
  if (!list) return;
  const left = block ? list.filter((entry) => !sameBlock(entry.block, block)) : [];
  if (left.length === list.length) return;
  if (left.length) entries.set(docId, left);
  else entries.delete(docId);
  changed();
}

/** The note's current entries, newest last; entries older than KEPT_WORDS_TTL_MS are left out. */
export function keptWordsOf(docId: string, now = Date.now()): readonly KeptWords[] {
  const list = entries.get(docId);
  if (!list) return EMPTY;
  const live = list.filter((entry) => now - entry.at < KEPT_WORDS_TTL_MS);
  if (live.length !== list.length) {
    if (live.length) entries.set(docId, live);
    else entries.delete(docId);
  }
  return live.length ? live : EMPTY;
}

/** Calls `listener` with each entry as it is heard, for a moment's notice; returns the unsubscriber. */
export function onKeptWords(listener: (entry: KeptWords) => void): () => void {
  heard.add(listener);
  return () => heard.delete(listener);
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The open note's kept words, as React state. */
export function useKeptWords(docId: string | null): readonly KeptWords[] {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return docId === null ? EMPTY : keptWordsOf(docId);
}
