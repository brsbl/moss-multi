// Substituted for apps/web's words kept on the device (host/comments/kept.ts) in the editor bundle, with kept-boxes.ts:
// the editor's notes are files, so no comment box keeps anything on the device and nothing comes back.
const nothing = (): void => undefined;

export const kept: {
  keep: (doc: string, target: unknown, text: string) => void;
  forget: (doc: string, key: string) => void;
  forgetIf: (doc: string, key: string, text: string) => void;
  shown: (doc: string, key: string) => undefined;
  shownIn: (doc: string) => never[];
  take: (doc: string) => Promise<never[]>;
  discard: () => Promise<void>;
  flushed: () => Promise<void>;
} = {
  keep: nothing,
  forget: nothing,
  forgetIf: nothing,
  shown: () => undefined,
  shownIn: () => [],
  take: async () => [],
  discard: async () => undefined,
  flushed: async () => undefined,
};
