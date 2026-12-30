// A zoomed picture in the full view moves under one finger, but never off the screen.
import { describe, expect, it } from 'vitest';
import { panned } from './lightbox-gestures.ts';

describe('panned', () => {
  it("moves a zoomed picture no further than its zoom's overhang", () => {
    const zoomed = { scale: 2, x: 0, y: 0 };
    expect(panned(zoomed, 30, -20, 400, 300)).toEqual({ scale: 2, x: 30, y: -20 });
    expect(panned(zoomed, 5000, -5000, 400, 300)).toEqual({ scale: 2, x: 200, y: -150 });
    expect(panned({ scale: 1, x: 0, y: 0 }, 80, 80, 400, 300)).toEqual({ scale: 1, x: 0, y: 0 });
  });
});
