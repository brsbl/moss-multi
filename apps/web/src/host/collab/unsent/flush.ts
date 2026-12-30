// Moss opens (A§10.6): what this account left on this device in notes no pane opens now is sent from the background,
// each note through a session of its own that lives until the DocDO acks it, as a pane's does once let go. A note that
// is gone, or that she can no longer edit, has what was left offered back instead. Notes a pane opens send their own.
import { askAccess, docOwner, openDocSession } from '../doc-session.ts';
import { deviceReady, ownerLock, type Device } from './device.ts';
import { loadHandBacks } from './handback.ts';
import { handBackLeftovers } from './keeper.ts';
import type { StoredEdit } from './store.ts';

/** The owner the background sessions open under: no pane. */
const FLUSHER = {};
/** A note whose server cannot be reached gives its doc back to the panes after this; the next open sends it. */
const SYNC_WAIT_MS = 20_000;

let started = false;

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
  const docs = new Set(rows.filter((row) => row.state === 'pending' && !held.has(ownerLock(row.owner))).map((row) => row.doc));
  await Promise.all([...docs].map((docId) => sendNote(device, docId, opening(docId)).catch(() => undefined)));
}
