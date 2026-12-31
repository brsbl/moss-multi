// Substituted for apps/web's words kept on the device (host/comments/kept.ts) in the editor bundle, with kept-boxes.ts:
// the editor's notes are files, so no comment box keeps anything on the device and nothing comes back. Words offered
// back (held.ts) are shown in this window only.
const nothing = (): void => undefined;

export const kept = {
  keep: nothing,
  draft: (): null => null,
  offer: (_doc: string, kind: string, cause: string, text: string) => ({ t: 'offered' as const, oid: crypto.randomUUID(), kind, cause, text, at: Date.now() }),
  dismiss: nothing,
};
