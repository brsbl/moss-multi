// The auth writer pauses doc input before this wait. Cancel preserves every live and lingering session.
import { releaseKept, unsavedHere, waitForAllAcked } from './collab/unacked.ts';
import { deviceAccount, discardKept, keptOnDevice } from './collab/unsent/device.ts';
import { photos } from './sheet/kept-photos.ts';

let confirm: ((discard: boolean) => void) | null = null;
/** What signing out would let go: unsent edits, photos kept to add again (sheet/kept-photos.ts), or a mix. */
let losing: 'edits' | 'photos' | 'mix' = 'edits';
export const signOutLosing = () => losing;
const listeners = new Set<() => void>();
export const needsSignOutConfirmation = () => confirm !== null;
export function subscribeSignOutConfirmation(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const publish = () => { for (const listener of listeners) listener(); };
export function answerSignOut(discard: boolean): void {
  const answer = confirm;
  // The dialog closes itself after either button: that close answers nothing and must not undo the choice.
  if (!answer) return;
  confirm = null;
  // Discard covers the text kept now: the sign-out's leave does not ask about it again, but does about any later.
  releaseKept(discard);
  publish();
  answer(discard);
}
export async function prepareSignOut(): Promise<boolean> {
  releaseKept(false);
  if (unsavedHere() === 'unacked') await waitForAllAcked(5_000);
  // Decided after the wait: a suggestion refused during it offers its text back.
  // Edits and comment words this device keeps for her (A§10.6, comments.md §16), this tab's or a closed one's, are
  // hers to keep or let go as well.
  const edits = unsavedHere() !== null || await keptOnDevice();
  // Photos too, another tab's included: it asks once both are known.
  const kept = await photos.kept(deviceAccount());
  if (!edits && !kept) return true;
  losing = edits && kept ? 'mix' : kept ? 'photos' : 'edits';
  return new Promise<boolean>((resolve) => {
    confirm = resolve;
    publish();
  });
}

/**
 * The session has gone: what the device keeps for this account goes, in every tab: edits, comment words and photos.
 * Never before: a sign-out that fails keeps everything, and keeping goes on.
 */
export const signedOutHere = (): Promise<void> => discardKept();
