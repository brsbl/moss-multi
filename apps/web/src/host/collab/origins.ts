// Seam (b) of the vendored plugin (A§10.2): a Lexical update carrying moss's derived tags (formula refresh, localized
// images) reaches Yjs under DERIVED_ORIGIN, so it is neither undoable nor folded back into the editor that made it.
import type { Binding } from '@lexical/yjs';
import { DIRTY_TRACKER_DERIVED_TAGS } from '@moss-desktop/renderer/editor/utils/editorUpdateTags';

export const DERIVED_ORIGIN = Symbol('moss-multi:derived');

/**
 * The takeout of a composition refused at the note's limits (T9.63): not the binding's, so its deletions reach the
 * editor as a co-editor's do, and no undo stack tracks them.
 */
export const LIMIT_ORIGIN = Symbol('moss-multi:limit');

/**
 * A Lexical update this client makes that no undo takes back, synced under DERIVED_ORIGIN: the rows a Sheet adds for
 * pictures dropped past its last row, so undoing the pictures leaves the rows and what anyone has written in them.
 */
export const UNTRACKED_TAG = 'moss-multi:untracked';

/** Origins the Yjs-to-Lexical path skips: this binding's own writes, plain or derived. */
export const isOwnOrigin = (origin: unknown, binding: Binding): boolean => origin === binding || origin === DERIVED_ORIGIN;

/** Runs the binding's Lexical-to-Yjs sync, inside a DERIVED_ORIGIN transaction when the update is derived. */
export function syncUnderOrigin(binding: Binding, tags: Set<string>, sync: () => void): void {
  if (tags.has(UNTRACKED_TAG)) {
    binding.doc.transact(sync, DERIVED_ORIGIN);
    return;
  }
  for (const tag of DIRTY_TRACKER_DERIVED_TAGS) {
    if (tags.has(tag)) {
      binding.doc.transact(sync, DERIVED_ORIGIN);
      return;
    }
  }
  sync();
}
