// Substituted for apps/web's kept-receipts.ts (host/collab) in the editor bundle: the editor keeps one copy of a note
// and opens no doc socket, so it has no window for the keep rule (T9.57) to name, mark or release.

export const newWindowId = (): string => '';
export const retireWindow = (): void => undefined;
export const takeRetired = (): string | null => null;
export const forgetOwnDeaths = (): void => undefined;
export const redoInPlace = (): void => undefined;
export const releaseHomes = (): void => undefined;

export class Receipts {
  heard(): void {}
  settle(): void {}
  synced(): void {}
  reset(): void {}
}
