// Throwaway (T9.58d, third experiment): the candidate's parts, each switchable from a test's init script through
// `window.__x958`, so one build measures every variant. Never merged. On this layer nothing offers text back, so
// no key is held: a key typed while the note is closed is dropped under the notice (ruling 11).
export type X958 = 'a' | 'caret' | 'hold' | 'r10' | 'capBack' | 'order';

const DEFAULTS: Partial<Record<X958, boolean>> = { hold: false };

export const x958 = (part: X958): boolean => (globalThis as { __x958?: Partial<Record<X958, boolean>> }).__x958?.[part] ?? DEFAULTS[part] ?? true;
