// The outdated banner's Reload (A§10.6). When every unacked edit of the tab is kept on the device, the reload keeps them:
// it waits until they are stored, then reloads without asking, and the next open sends them (or, kept by a bundle the
// server no longer admits, offers them back to copy). While anything is held only in this window (a suggestion, a
// failed or refused store, no storage, a WebKit frame, offered-back text, a paste landing), the shell asks before the
// reload discards it, and Cancel leaves the window and its edits as they are.
import { releaseKept, unackedHolders, unsavedHere } from './collab/unacked.ts';
import { allKeptFlushed, discardThisWindow } from './collab/unsent/keeper.ts';
import { reloadDocument } from './navigation.ts';

let asking = false;
const listeners = new Set<() => void>();
const publish = () => { for (const listener of listeners) listener(); };

export const needsReloadConfirmation = (): boolean => asking;
export function subscribeReloadConfirmation(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Every holder of unacked edits is a doc session whose edits are all on the device. */
const everyEditOnDevice = (): boolean =>
  unackedHolders().every((holder) => (holder as { editsOnDevice?: unknown }).editsOnDevice === true);

const ask = () => {
  asking = true;
  publish();
};

/** Reloads now, or asks first while anything in the tab would be lost (the one decision, `unsavedHere`). */
export function reloadUnlessUnacked(): void {
  releaseKept(false);
  const unsaved = unsavedHere();
  if (unsaved === null) {
    reloadDocument();
    return;
  }
  if (unsaved !== 'unacked' || !everyEditOnDevice()) {
    ask();
    return;
  }
  void allKeptFlushed().then(() => {
    const now = unsavedHere();
    if (now === null || (now === 'unacked' && everyEditOnDevice())) reloadDocument();
    else ask();
  });
}

export function answerReload(discard: boolean): void {
  // The dialog closes itself after either button: that close answers nothing and must not undo the choice.
  if (!asking) return;
  asking = false;
  // "Reload anyway" covers the text kept now: the reload does not ask about it again, but does about any later.
  releaseKept(discard);
  publish();
  // The edits this window keeps on the device go too, as the dialog says (A§10.6).
  if (discard) void discardThisWindow().finally(reloadDocument);
}
