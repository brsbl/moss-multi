// History's dot (A§14): someone else, a person or an agent, changed the note since this person last saw it (their
// last visit ended, or they opened Version history). Their own edits never raise it. The DocDO keeps who saw what;
// this tab asks when the note binds and when it returns to view, and marks it seen when History opens.
import { useSyncExternalStore } from 'react';
import { sessionFetch } from '../session-fetch.ts';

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

const url = (docId: string) => '/api/docs/' + encodeURIComponent(docId) + '/history-seen';

function set(docId: string, value: boolean): void {
  if ((unseen.get(docId) ?? false) === value) return;
  unseen.set(docId, value);
  changed();
}

/** Asks the DocDO whether someone else changed docId since this person last saw it. */
export async function refreshHistoryDot(docId: string): Promise<void> {
  try {
    const response = await sessionFetch(url(docId), { credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' } });
    if (!response.ok) return;
    const json = (await response.json()) as { unseen?: unknown };
    set(docId, json.unseen === true);
  } catch {
    // No dot is shown for an answer that never came.
  }
}

/** History opened on docId: the dot goes, here and on the server. */
export async function markHistorySeen(docId: string): Promise<void> {
  set(docId, false);
  try {
    await sessionFetch(url(docId), { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}' });
  } catch {
    // Seen again next time History opens.
  }
}

export function useHistoryDot(docId: string | null): boolean {
  useSyncExternalStore(subscribe, () => version, () => 0);
  return docId !== null && (unseen.get(docId) ?? false);
}

/** Moss's own dot on a control that has something new (CanvasAreaContent's actions-panel badge). */
export const DOT_CLASS = 'absolute -right-0.5 -top-0.5 h-1.5 w-1.5 rounded-full bg-chalk-green';
