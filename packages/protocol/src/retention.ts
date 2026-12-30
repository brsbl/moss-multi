// Trash copy (PRODUCT Notes; L§4.8 retention copy): the one module that says how long trash keeps something. Delete
// is a soft delete restorable for 30 days, a minimum rather than a deadline, so no copy counts days down or says
// "forever". Every surface that speaks about a trash reads its words here (retention.test.ts enumerates them).

export const RETENTION_DAYS = 30;

const restorable = `for ${RETENTION_DAYS} days`;

export const TRASH_COPY = {
  /** The trash list with nothing in it. */
  emptyTrash: `Notes you move to Trash can be restored ${restorable}.`,
  /** A trashed note open in its owner's trash view. */
  trashedNote: `This note is in Trash. You can restore it ${restorable}.`,
  /** A collaborator's open copy of a note its owner moved to Trash. */
  peerTrashed: 'This note was moved to Trash.',
  /** The same, when that copy holds writes the server never acknowledged. */
  peerTrashedUnsaved: 'This note was moved to Trash. Your last change was not saved.',
  /** Confirming a folder's trash: its notes come back to the top of its vault, never into the trashed folder. */
  trashFolder: (name: string, vault: string | null) => `Move “${name}” and all its notes to Trash? You can restore the notes ${restorable}. `
    + `They go back to ${vault === null ? 'the top of their vault' : `“${vault}”`}, not into this folder.`,
  /** Confirming a vault's trash: each of its notes restores alone, and the first brings the vault row back. */
  trashVault: (vault: string) => 'Every note and folder in this vault moves to Trash with it, and everyone it’s shared with loses access. '
    + `You can restore its notes one at a time ${restorable}. Restoring one brings “${vault}” back without its folders.`,
  /** The bounded wait for acks ran out before a trash (A§10.6). */
  unsyncedTitle: 'Some edits haven’t synced',
  unsyncedBody: 'Moving to Trash now will discard edits in this window that haven’t reached the server. Cancel to keep editing and wait for the connection to return.',
  unsyncedConfirm: 'Move to Trash anyway',
  /** The CLI's `rm` (A§17). */
  cliTrashed: `moved to Trash — you can restore it ${restorable}`,
} as const;

/** What every trash request answers besides its ids: the CLI's JSON action and the API's DELETE bodies. */
export const TRASHED_ACTION = { action: 'trashed', restorable: true, retentionDays: RETENTION_DAYS } as const;
