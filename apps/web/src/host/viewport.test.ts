// The phone shell's keyboard inset (deviation 47): what the on-screen keyboard covers of the screen's bottom.
import { describe, expect, it } from 'vitest';
import { coveredByKeyboard } from './viewport.ts';

describe('coveredByKeyboard', () => {
  it('is the layout viewport the visual one no longer shows, below it (iOS Safari with the keyboard up)', () => {
    expect(coveredByKeyboard({ innerHeight: 844, height: 508, offsetTop: 0, scale: 1 })).toBe(336);
    // Safari pans the visual viewport down to keep the caret in view: only what lies below it is covered.
    expect(coveredByKeyboard({ innerHeight: 844, height: 508, offsetTop: 120, scale: 1 })).toBe(216);
  });

  it('is 0 with no keyboard, and when Android has resized the layout viewport itself', () => {
    expect(coveredByKeyboard({ innerHeight: 844, height: 844, offsetTop: 0, scale: 1 })).toBe(0);
    expect(coveredByKeyboard({ innerHeight: 508, height: 508, offsetTop: 0, scale: 1 })).toBe(0);
  });

  it('ignores a pinch zoom, which shrinks the visual viewport without any keyboard', () => {
    expect(coveredByKeyboard({ innerHeight: 844, height: 422, offsetTop: 100, scale: 2 })).toBe(0);
  });
});
