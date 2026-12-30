// Substituted for apps/web's kept comment boxes (host/comments/kept-boxes.ts) in the editor bundle. Words typed in a
// comment box are kept on the device for a shared note (comments.md §16); the editor's notes are files, whose new
// comments moss keeps in its own drafts, so here nothing more is kept and nothing comes back.
export const keepNewComment = (_noteId: string, _text: string): void => undefined;
export const sentNewComment = (_noteId: string, _text: string): void => undefined;
export const keepReply = (_noteId: string, _rootId: string, _text: string): void => undefined;
export const sentReply = (_noteId: string, _rootId: string, _text: string): void => undefined;
export const keptReply = (_noteId: string, _rootId: string): string | null => null;
export const keepEdit = (_noteId: string, _commentId: string, _text: string, _was: string): void => undefined;
export const doneEdit = (_noteId: string, _commentId: string, _text: string | null): void => undefined;
export const keptEdit = (_noteId: string, _commentId: string): string | null => null;
export const closedThread = (_noteId: string, _rootId: string, _editingId?: string | null): void => undefined;
export const restoreWhenBound = (_editor: unknown, _noteId: string): (() => void) => () => undefined;
