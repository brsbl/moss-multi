// @vitest-environment jsdom
// The click a long press's release sends is stopped, and only that one: a tap after a long press that sent none opens.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { swallowNextClick } from './release-click.ts';

const click = () => {
  const event = new MouseEvent('click', { bubbles: true, cancelable: true });
  document.body.dispatchEvent(event);
  return event.defaultPrevented;
};

afterEach(() => vi.useRealTimers());

describe('swallowNextClick', () => {
  it("stops the release's click, then lets the next through", () => {
    swallowNextClick();
    expect(click()).toBe(true);
    expect(click()).toBe(false);
  });

  it('lets a new press through when the long press sent no click', () => {
    swallowNextClick();
    swallowNextClick();
    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    expect(click()).toBe(false);
  });

  it('stops nothing once the click is late', () => {
    vi.useFakeTimers();
    swallowNextClick();
    vi.advanceTimersByTime(500);
    expect(click()).toBe(false);
  });
});
