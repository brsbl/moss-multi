// The switch for comments on part of a picture (packages/protocol/src/experiments.ts, 'picture-areas'). Off, a comment
// on part of a picture paints, sits in the gutter and opens as an ordinary comment on the whole picture, and Add
// comment opens moss's box at once; its area stays on the server's record, so turning the switch on shows it again.
// The app's boot names where the switch is read (host/experiments.ts); this module imports nothing, so the comment
// code that reads it carries no sign-in code with it, and a bundle that names no source (the editor, the viewer)
// keeps the switch off.
export const PICTURE_AREAS = 'picture-areas';

interface Source {
  on(id: string): boolean;
  subscribe(listener: () => void): () => void;
}

let source: Source | null = null;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of [...listeners]) listener();
};

/** The app's switches, once known; every listener hears it and each change after. */
export function setPictureAreasSource(next: Source): void {
  source = next;
  next.subscribe(notify);
  notify();
}

/** Whether this person draws and sees parts of pictures, now. */
export const pictureAreasOn = (): boolean => source?.on(PICTURE_AREAS) ?? false;

/** Calls `listener` when the switch may have changed; returns the unsubscriber. */
export function subscribePictureAreas(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
