// The auth writer pauses doc input before this wait. Cancel preserves every live and lingering session.
import { releaseKept, unsavedHere, waitForAllAcked } from './collab/unacked.ts';
import { discardKept, keptOnDevice } from './collab/unsent/device.ts';

let confirm: ((discard: boolean) => void) | null = null;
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
  if (unsavedHere() === null && !(await keptOnDevice())) return true;
  return new Promise<boolean>((resolve) => {
    confirm = resolve;
    publish();
  });
}

/**
 * The session has gone: what the device keeps for this account goes, in every tab. Never before: a sign-out that fails
 * keeps everything, and keeping goes on.
 */
export const signedOutHere = (): Promise<void> => discardKept();
