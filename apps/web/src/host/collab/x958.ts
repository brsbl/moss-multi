// Throwaway (T9.58d, third experiment): the candidate's parts, each switchable from a test's init script through
// `window.__x958`, so one build measures every variant. A part not named there is on. Never merged.
export type X958 = 'a' | 'caret' | 'hold' | 'r10' | 'capBack' | 'order';

export const x958 = (part: X958): boolean => (globalThis as { __x958?: Partial<Record<X958, boolean>> }).__x958?.[part] ?? true;
