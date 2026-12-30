// Each picked file's result as soon as it has uploaded, a refused one as null (images.pick in uploads.ts reports them),
// so a Sheet places each chosen picture in its own cell as it lands (docs/design/sheet-page.md). moss's callers still
// get the landed files together at the end.
let listener: ((result: object | null) => void) | null = null;

/** `listen` hears each result of the next picks, until it is set back to null. */
export const onPicked = <T extends object>(listen: ((result: T | null) => void) | null): void => {
  listener = listen as ((result: object | null) => void) | null;
};

export const picked = (result: object | null): void => listener?.(result);
