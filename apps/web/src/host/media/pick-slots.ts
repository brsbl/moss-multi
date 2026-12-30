// Each pick's files in the order chosen, a refused one as null (images.pick in uploads.ts records them), so a Sheet
// keeps every chosen picture in its own cell (docs/design/sheet-page.md). moss's callers get the landed files only.
const slots = new WeakMap<readonly object[], (object | null)[]>();

export const recordPickSlots = <T extends object>(results: readonly T[], chosen: (T | null)[]): void => void slots.set(results, chosen);

export const slotsOfPick = <T extends object>(results: readonly T[]): readonly (T | null)[] =>
  (slots.get(results) as (T | null)[] | undefined) ?? results;
