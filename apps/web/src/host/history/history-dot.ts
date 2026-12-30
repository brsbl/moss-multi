// History's dot (A§14): someone else, a person or an agent, changed the note since this person last saw it (their
// last visit ended, or they opened Version history). Their own edits never raise it. The DocDO keeps who saw what and
// says so on the doc socket as it connects; History opening takes the dot away.
import { useSyncExternalStore } from 'react';

const unseen = new Map<string, boolean>();
const listeners = new Set<() => void>();
let version = 0;

const changed = () => {
  version += 1;
  for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function set(docId: string, value: boolean): void {
  if ((unseen.get(docId) ?? false) === value) return;
  unseen.set(docId, value);
  changed();
}

/** The doc socket's answer on connect: someone else changed docId since this person last saw it. */
export function heardHistoryDot(docId: string, value: boolean): void {
  set(docId, value);
}

/** History opened on docId: the dot goes here; the server marks it seen as History lists the deletions. */
export function markHistorySeen(docId: string): void {
  set(docId, false);
}

export function useHistoryDot(docId: string | null): boolean {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return docId !== null && (unseen.get(docId) ?? false);
}

/** The shape of moss's dot on a control that has something new (CanvasAreaContent's actions-panel badge), in moss's chalk green (highlight-chalk-green): the badge's own bg-chalk-green is no color in moss's theme, so it paints nothing. */
export const DOT_CLASS = 'absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-highlight-chalk-green';
