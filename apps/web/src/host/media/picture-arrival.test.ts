// A picture whose file has not reached the server yet (deviation 51): which answers wait for it, and for how long.
import { describe, expect, it } from 'vitest';
import { ARRIVAL_GAPS, arrivalOf } from './picture-arrival.tsx';

describe('arrivalOf', () => {
  it('waits on a 404 or no answer, shows on a file, and gives up on any other answer at once', () => {
    expect(arrivalOf(404)).toBe('not-yet');
    expect(arrivalOf('offline')).toBe('not-yet');
    expect(arrivalOf(200)).toBe('arrived');
    expect(arrivalOf(304)).toBe('arrived');
    expect(arrivalOf(403)).toBe('missing');
    expect(arrivalOf(500)).toBe('missing');
  });

  it('asks after longer gaps, for about two minutes', () => {
    expect(ARRIVAL_GAPS.every((gap, i) => i === 0 || gap >= ARRIVAL_GAPS[i - 1]!)).toBe(true);
    expect(ARRIVAL_GAPS.reduce((sum, gap) => sum + gap, 0)).toBe(120_000);
  });
});
