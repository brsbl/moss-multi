// Substituted for apps/web's kept comment boxes (host/comments/kept-boxes.ts) in the editor bundle. Words typed in a
// comment box are kept on the device for a shared note (comments.md §16); the editor's notes are files, whose new
// comments moss keeps in its own drafts, so here nothing more is kept and nothing comes back.
const nothing = (): void => undefined;
const none = (): null => null;

export const keepNewComment: (noteId: string, text: string) => void = nothing;
export const sentNewComment: (noteId: string, text: string) => void = nothing;
export const keepReply: (noteId: string, rootId: string, text: string) => void = nothing;
export const sentReply: (noteId: string, rootId: string, text: string) => void = nothing;
export const keptReply: (noteId: string, rootId: string) => string | null = none;
export const keepEdit: (noteId: string, commentId: string, text: string, was: string) => void = nothing;
export const doneEdit: (noteId: string, commentId: string, text: string | null) => void = nothing;
export const keptEdit: (noteId: string, commentId: string) => string | null = none;
export const closedThread: (noteId: string, rootId: string, editingId?: string | null) => void = nothing;
export const restoreWhenBound: (editor: unknown, noteId: string) => () => void = () => nothing;
export const useKeptThread: (...args: never[]) => void = nothing;
