// The sentences words kept on the device are offered back under (kept-boxes.ts, docs/design/comments.md §16): a new
// comment's, and words whose thread or comment is gone. Apart from held.ts so the editor bundle can leave them out.
import type { HeldCause, HeldKind } from './held.ts';

export const KEPT_BECAUSE: Partial<Record<HeldCause, Partial<Record<HeldKind, string>>>> = {
  deleted: { comment: 'What you were commenting on was deleted, so your comment was not added.' },
  'read-only': { comment: 'You can’t comment on this note now, so your comment was not added.' },
  gone: {
    reply: 'The thread you were replying to is gone, so your reply was not added.',
    edit: 'The comment you were editing is gone, so your changes were not saved.',
    comment: 'What you were commenting on is no longer in this note, so your comment was not added.',
  },
};
