// A press on the row of the note a pane already shows (T9.91): moss's own select does nothing for it, so a pane that
// shows a load error for that note reads it again through this signal.
const listeners = new Map<string, Set<() => void>>();

/** Tells the listeners of `noteId` that its row was pressed while it is open. */
export function reselectNote(noteId: string): void {
  for (const listener of [...(listeners.get(noteId) ?? [])]) listener();
}

/** Calls `listener` whenever the row of `noteId` is pressed while it is open; returns the unsubscriber. */
export function onReselect(noteId: string, listener: () => void): () => void {
  let set = listeners.get(noteId);
  if (!set) listeners.set(noteId, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (set.size === 0 && listeners.get(noteId) === set) listeners.delete(noteId);
  };
}
