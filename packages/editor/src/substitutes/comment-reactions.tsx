// Substituted for apps/web's reactions (host/comments/Reactions.tsx) in the editor bundle. Reactions live on a shared
// note's comments; moss renders them only when the note is bound, which an editor never is.
type Props = { noteId: string; comment: { id: string } };

export const QUICK = ['👍', '❤️', '🎉', '👀', '😄'] as const;
export const CommentReactions: (props: Props) => null = () => null;
export const AddReaction: (props: Props) => null = () => null;
