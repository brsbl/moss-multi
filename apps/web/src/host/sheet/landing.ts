// Pictures on their way into a Sheet (fill.ts) land only in an open note, so until the last one lands, leaving the
// page asks first, as for any edit not yet saved, and moss's note switch waits. Dependency-free, so moss's App can wait
// here without loading the editor.
import { markUnacked } from '../collab/unacked.ts';

/** Fills with uploads still to land in this tab, and the switches waiting for them. */
const filling = new Set<object>();
const waiters = new Set<() => void>();

/** `fill` has uploads still to land (`on`), or none any more. */
export function trackSheetFill(fill: object, on: boolean): void {
  markUnacked(fill, on);
  if (on) filling.add(fill);
  else filling.delete(fill);
  if (filling.size) return;
  for (const done of [...waiters]) done();
  waiters.clear();
}

/** The longest moss's note switch waits for pictures still uploading to a Sheet. */
export const SHEET_FILL_WAIT_MS = 15_000;
export const SHEET_FILL_UNLANDED = 'Pictures are still uploading to this Sheet, so it stayed open. Try again in a moment.';

/**
 * Moss's note switch (flushBeforeNoteSwitch) waits here for pictures still uploading to a Sheet; past the wait it
 * throws, and moss stays on the note and says why, as for a save that failed.
 */
export async function sheetFillsLanded(timeoutMs = SHEET_FILL_WAIT_MS): Promise<void> {
  if (!filling.size) return;
  const landed = await new Promise<boolean>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      waiters.delete(done);
      resolve(false);
    }, timeoutMs);
    waiters.add(done);
  });
  if (!landed) throw new Error(SHEET_FILL_UNLANDED);
}
