// Substituted for apps/web's words kept on the device (host/comments/kept.ts) in the editor bundle, with kept-boxes.ts:
// the editor's notes are files, so no comment box keeps anything on the device and nothing comes back.
export const kept = {
  keep: (_doc: string, _target: unknown, _text: string): void => undefined,
  forget: (_doc: string, _key: string): void => undefined,
  forgetIf: (_doc: string, _key: string, _text: string): void => undefined,
  shown: (_doc: string, _key: string): undefined => undefined,
  shownIn: (_doc: string): never[] => [],
  take: async (_doc: string): Promise<never[]> => [],
  discard: async (): Promise<void> => undefined,
  flushed: async (): Promise<void> => undefined,
};
