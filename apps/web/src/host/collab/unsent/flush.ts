// Moss opens (A§10.6): what this account left on this device in notes no pane opens now is sent from the background,
// each note through a session of its own that lives until the DocDO acks it, as a pane's does once let go. A note that
// is gone, or that she can no longer edit, has what was left offered back instead. Notes a pane opens send their own.
import { askAccess, docOwner, openDocSession } from '../doc-session.ts';
import { deviceReady, onRows, ownerLock, type Device } from './device.ts';
import { loadHandBacks } from './handback.ts';
import { handBackLeftovers } from './keeper.ts';
import type { StoredEdit } from './store.ts';

/** The owner the background sessions open under: no pane. */
const FLUSHER = {};
/** A note whose server cannot be reached gives its doc back to the panes after this; the next open sends it. */
const SYNC_WAIT_MS = 20_000;

let started = false;
/** A burst of another tab's typing is one look. */
const LOOK_DELAY_MS = 250;

async function sendNote(device: Device, docId: string, opening: boolean): Promise<void> {
  const access = await askAccess(docId);
  // A note that is gone, or no longer hers to edit, opens no session to offer its words back: they are offered here.
  if (access.kind === 'deleted') return handBackLeftovers(device, docId, 'deleted');
  if (access.kind === 'gone') return handBackLeftovers(device, docId, 'revoked');
  // Signed out, or the server could not say: left as it is, for the next open. The note the address opens sends, or
  // offers back, its own once its pane syncs.
  if (access.kind !== 'role' || opening || docOwner(docId) !== null) return;
  if (!access.canWrite) return handBackLeftovers(device, docId, 'revoked');
  access.remember();
  const session = openDocSession(docId, FLUSHER, true);
  if (!session) return;
  void session.provider.connect();
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([session.restored, new Promise<void>((resolve) => { timer = setTimeout(resolve, SYNC_WAIT_MS); })]);
  clearTimeout(timer);
  session.release();
}

/** Owners of other tabs this tab waits on, for notes it has no session of. */
const watching = new Set<string>();

/**
 * Looks at `docId›'s records now: those no live session owns are sent (or offered back) unless a session of this tab
 * has the note, which sends its own; those another tab's session owns are sent once that session lets go.
 */
async function look(device: Device, docId: string): Promise<void> {
  if (docOwner(docId) !== null) return;
  const [rows, held] = await Promise.all([device.store.list(device.account, docId), device.locks.held()]);
  let free = false;
  for (const row of rows) {
    if (row.state !== 'pending') continue;
    if (!held.has(ownerLock(row.owner))) free = true;
    else if (!watching.has(row.owner)) {
      watching.add(row.owner);
      void device.locks.released(ownerLock(row.owner)).then(() => {
        watching.delete(row.owner);
        return look(device, docId);
      }).catch(() => undefined);
    }
  }
  if (free) await sendNote(device, docId, false);
}

/**
 * Once per tab, when its device is known: earlier hand-backs are offered again, and what is left is sent. ‹opening›:
 * the note the address opens, whose pane sends what it can.
 */
export async function sendLeftovers(opening: (docId: string) => boolean = () => false): Promise<void> {
  if (started) return;
  started = true;
  const device = await deviceReady();
  if (!device) return;
  await loadHandBacks(device);
  let rows: StoredEdit[];
  let held: Set<string>;
  try {
    [rows, held] = await Promise.all([device.store.list(device.account), device.locks.held()]);
  } catch {
    return;
  }
  // Another tab's words go as soon as its session lets go (it closed, reloaded or was killed), not at the next open.
  const soon = new Map<string, ReturnType<typeof setTimeout>>();
  onRows((docId, from) => {
    if (from !== null || soon.has(docId)) return;
    soon.set(docId, setTimeout(() => {
      soon.delete(docId);
      void look(device, docId).catch(() => undefined);
    }, LOOK_DELAY_MS));
  });
  // What could not be sent while the network was down (another tab closed meanwhile, or REST did not answer) goes
  // once it is back, not at the next open.
  const retry = () => {
    void (async () => {
      const [now, holding] = await Promise.all([device.store.list(device.account), device.locks.held()]);
      const free = new Set(now.filter((row) => row.state === 'pending' && !holding.has(ownerLock(row.owner))).map((row) => row.doc));
      await Promise.all([...free].map((docId) => look(device, docId)));
    })().catch(() => undefined);
  };
  window.addEventListener('online', retry);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') retry();
  });
  const docs = new Set(rows.filter((row) => row.state === 'pending' && !held.has(ownerLock(row.owner))).map((row) => row.doc));
  const owned = new Set(rows.filter((row) => row.state === 'pending' && held.has(ownerLock(row.owner))).map((row) => row.doc));
  for (const docId of owned) if (!docs.has(docId) && !opening(docId)) void look(device, docId).catch(() => undefined);
  await Promise.all([...docs].map((docId) => sendNote(device, docId, opening(docId)).catch(() => undefined)));
}
