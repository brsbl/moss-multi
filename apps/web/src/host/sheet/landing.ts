// Pictures on their way into a Sheet (fill.ts) land only while their note's pane shows it, so until the last one lands,
// leaving the page asks first, as for any edit not yet saved, and so does a pane leaving that note (moss's note switch,
// a split's navigation or close), with a way to leave anyway. Dependency-free, so moss's App can ask without loading
// the editor.
import { markUnacked } from '../collab/unacked.ts';

/** Fills with uploads still to land in this tab: each one's note, and how to stop it landing. */
const filling = new Map<object, { noteId: string | null; stop: () => void; kept: boolean }>();

/** `fill` has uploads still to land in `noteId`, stopped by `stop`; null: none any more. `kept`: its files are kept
 * on this device (kept-photos.ts), so leaving offers them again. */
export function trackSheetFill(fill: object, noteId: string | null, stop: (() => void) | null, kept = false): void {
  markUnacked(fill, stop !== null);
  if (stop) filling.set(fill, { noteId, stop, kept });
  else filling.delete(fill);
}

export const SHEET_FILL_LEAVE = 'Pictures are still uploading to this note. Leave it anyway? They won’t be added.';
export const SHEET_FILL_LEAVE_KEPT = 'Pictures are still uploading to this note. Leave it anyway? They’ll be offered when you come back to this note on this device.';

/** Whether a pane may leave the notes `noteIds`: at once with nothing uploading to them, else as she answers; leaving
 * anyway stops their pictures landing. */
export function leaveSheetNotes(...noteIds: (string | null | undefined)[]): boolean {
  const leaving = [...filling.values()].filter((fill) => fill.noteId !== null && noteIds.includes(fill.noteId));
  if (leaving.length === 0) return true;
  if (!window.confirm(leaving.every((fill) => fill.kept) ? SHEET_FILL_LEAVE_KEPT : SHEET_FILL_LEAVE)) return false;
  for (const fill of leaving) fill.stop();
  return true;
}
