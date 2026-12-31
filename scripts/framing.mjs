// The other site a hooks stack lets frame the app (MOSS_FRAME_ANCESTORS, scripts/stack.mjs), and one it does not: the
// j07-frame journey serves its own pages at both. localhost is another site than the stack's 127.0.0.1. Dependency-free,
// so the stack and the journeys share it. Its ports are fixed, since the stack names the listed one, so they sit below
// the range Linux hands out to outgoing connections (32768 to 60999): one of those can already hold a port up there.
export const FRAMING_ORIGIN = 'http://localhost:17180';
export const UNLISTED_FRAMING_ORIGIN = 'http://localhost:17181';
