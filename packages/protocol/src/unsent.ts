// Unsent edits kept on the device (A§10.6): what the browser bundle, the Worker and the e2e suite agree on. Each edit
// the DocDO has not acked is sealed with a key the server derives for the signed-in account and kept in IndexedDB
// until an ack covers it, so it survives the tab closing, reloading or being killed and is sent the next time Moss
// opens. Nothing here is a whole note: only writes the server has not confirmed.

/** On the doc socket's URL: the account this tab believes is signed in. A socket whose session is someone else's closes
 * 4402 before it writes, so one person's words never go out under another person's account. */
export const ACCOUNT_PARAM = 'account';

/** GET: this account's key for the edits kept on the device, as base64 of 32 bytes; no-store. */
export const DEVICE_KEY_PATH = '/api/me/device-key';

/** The IndexedDB database and object store holding them. */
export const UNSENT_DB = 'moss-multi-unsent';
export const UNSENT_STORE = 'edits';
/** Words typed in comment boxes, sealed the same way, in a database of their own (docs/design/comments.md §16). */
export const COMMENT_DRAFTS_DB = 'moss-multi-comment-drafts';
export const COMMENT_DRAFTS_STORE = 'boxes';

/** A kept edit waits to be sent, or was offered back in Recover unsaved text and waits for Dismiss. */
export type UnsentState = 'pending' | 'handed-back';

/**
 * Why a kept edit was offered back instead of sent: the note was deleted, the person can no longer edit it, it is at
 * its size limit, the bundle that wrote it speaks a protocol the server no longer admits, it no longer fits the note
 * (it needs writes the server never got), or it was a suggestion, whose leases end with the window that made it.
 */
export const HANDBACK_REASONS = ['deleted', 'revoked', 'full', 'outdated', 'unresolved', 'suggestion'] as const;
export type HandBackReason = (typeof HANDBACK_REASONS)[number];
