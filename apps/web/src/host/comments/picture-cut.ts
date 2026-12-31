// A cut picture's comments follow it to where she pastes it in the same note (docs/design/comments.md §15). The cut and
// the paste reach the note's comments model with what the clipboard holds, the mark both keep in every browser: a copy,
// another clipboard, another note or a second paste moves nothing.
import type { LexicalEditor } from 'lexical';
import type { CommentsModel } from './model.ts';

/** Lexical's own copy of the nodes, else the HTML. */
const clipOf = (data: DataTransfer | null): string => data?.getData('application/x-lexical-editor') || data?.getData('text/html') || '';

const ownPastes = new WeakSet<Event>();

/** Whether `event` pastes back this tab's last cut: its pictures go back as they were, never uploaded again. */
export const pastesOwnCut = (event: unknown): boolean => event instanceof Event && ownPastes.has(event);

/** Tells `model` of each cut and paste in `editor`. Returns the stop. */
export function watchPictureCuts(editor: LexicalEditor, model: CommentsModel): () => void {
  // Before the editor's own handler, which writes the clipboard and then the cut, and after it, to read the clipboard.
  const cutting = () => model.cutting();
  const cut = (event: ClipboardEvent) => model.cutting(clipOf(event.clipboardData));
  const paste = (event: ClipboardEvent) => {
    const clip = clipOf(event.clipboardData);
    if (clip && model.pasting(clip)) ownPastes.add(event);
  };
  let at: HTMLElement | null = null;
  const watch = (root: HTMLElement | null) => {
    at?.removeEventListener('cut', cutting, true);
    at?.removeEventListener('cut', cut);
    at?.removeEventListener('paste', paste, true);
    at = root;
    at?.addEventListener('cut', cutting, true);
    at?.addEventListener('cut', cut);
    at?.addEventListener('paste', paste, true);
  };
  const stop = editor.registerRootListener((root) => watch(root));
  return () => {
    stop();
    watch(null);
  };
}
