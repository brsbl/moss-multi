import { describe, expect, it } from 'vitest';
import { FRAMING_ORIGIN, UNLISTED_FRAMING_ORIGIN } from './framing.mjs';

// The j07-frame pages listen on these ports. Linux hands out 32768 to 60999 to outgoing connections, so a port in that
// range can already be held by one of them, and the listen fails with EADDRINUSE.
describe('the framing sites', () => {
  it('listen below the ports Linux hands out to outgoing connections', () => {
    for (const origin of [FRAMING_ORIGIN, UNLISTED_FRAMING_ORIGIN]) expect(Number(new URL(origin).port), origin).toBeLessThan(32768);
  });
});
