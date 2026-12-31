// The pending sign-out belongs to the shell, so closing Settings cannot strand it.
import { useSyncExternalStore } from 'react';
import { ConfirmationDialog } from '@moss/shared/components/ui/confirmation-dialog';
import { answerSignOut, needsSignOutConfirmation, signOutLosing, subscribeSignOutConfirmation } from '../sign-out-guard.ts';

const WORDS = {
  edits: ['Some edits haven’t synced', 'Signing out now will discard edits that haven’t synced, including those this tab and your other open Moss tabs saved on this device. Cancel to keep editing and wait for the connection to return.'],
  photos: ['Some photos didn’t finish uploading', 'Signing out now will discard the photos this device kept to add to your notes. Cancel to keep them.'],
  both: ['Some edits and photos haven’t synced', 'Signing out now will discard edits that haven’t synced, and the photos this device kept to add to your notes. Cancel to keep them and wait for the connection to return.'],
} as const;

export function SignOutConfirmation() {
  const open = useSyncExternalStore(subscribeSignOutConfirmation, needsSignOutConfirmation, () => false);
  const [title, description] = WORDS[open ? signOutLosing() : 'edits'];
  return <ConfirmationDialog open={open} onOpenChange={next => { if (!next) answerSignOut(false); }}
    title={title} description={description}
    confirmLabel="Sign out anyway" cancelLabel="Cancel" cancelAutoFocus variant="danger"
    onConfirm={() => answerSignOut(true)} onCancel={() => answerSignOut(false)} />;
}
