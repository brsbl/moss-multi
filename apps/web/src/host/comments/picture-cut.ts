// A cut picture's comments follow it to where she pastes it in the same note (docs/design/comments.md §15). The cut puts
// an id of its own on the clipboard beside what the editor writes there, and the paste reaches the note's comments model
// with it: a copy, another clipboard, another note or a second paste moves nothing.
import type { LexicalEditor } from 'lexical';
import type { CommentsModel } from './model.ts';

/** The clipboard type of a cut's id. */
const CUT_TYPE = 'application/x-moss-multi-cut';

const ownPastes = new WeakSet<Event>();

/** Whether `event` pastes back this tab's last cut: its pictures go back as they were, never uploaded again. */
export const pastesOwnCut = (event: unknown): boolean => event instanceof Event && ownPastes.has(event);

/** Tells `model` of each cut and paste in `editor`. Returns the stop. */
export function watchPictureCuts(editor: LexicalEditor, model: CommentsModel): () => void {
  // Before the editor's own handler, which writes the clipboard and then the cut, and after it, to read the clipboard.
  const cutting = () => model.cutting();
  const cut = (event: ClipboardEvent) => {
    const token = crypto.randomUUID();
    event.clipboardData?.setData(CUT_TYPE, token);
    model.cutting(event.clipboardData ? token : '');
  };
  const paste = (event: ClipboardEvent) => {
    const token = event.clipboardData?.getData(CUT_TYPE);
    if (token && model.pasting(token)) ownPastes.add(event);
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
