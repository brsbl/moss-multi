// @vitest-environment jsdom
// The phone shell's keyboard inset, viewport tag and sideways rows (deviation 47).
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { coveredByKeyboard, installPhoneViewport, installSidewaysRows, KEYBOARD_UP_ATTR, VIEWPORT_SCRIPT } from './viewport.ts';

describe('coveredByKeyboard', () => {
  it('is the layout viewport the visual one no longer shows, below it (iOS Safari with the keyboard up)', () => {
    expect(coveredByKeyboard({ layoutHeight: 844, height: 508, offsetTop: 0, scale: 1 })).toBe(336);
    // Safari pans the visual viewport down to keep the caret in view: only what lies below it is covered.
    expect(coveredByKeyboard({ layoutHeight: 844, height: 508, offsetTop: 120, scale: 1 })).toBe(216);
  });

  it('is 0 with no keyboard, and when Android has resized the layout viewport itself', () => {
    expect(coveredByKeyboard({ layoutHeight: 844, height: 844, offsetTop: 0, scale: 1 })).toBe(0);
    expect(coveredByKeyboard({ layoutHeight: 508, height: 508, offsetTop: 0, scale: 1 })).toBe(0);
  });

  it('reads the keyboard at the zoom: the screen shows height x scale of the page', () => {
    // Zoomed to 2 with the keyboard up: 254 CSS px on screen is 508 at 1:1, wherever the zoom is panned.
    expect(coveredByKeyboard({ layoutHeight: 844, height: 254, offsetTop: 100, scale: 2 })).toBe(336);
    expect(coveredByKeyboard({ layoutHeight: 844, height: 254, offsetTop: 400, scale: 2 })).toBe(336);
    // Zoomed with no keyboard, and a pixel of rounding: nothing.
    expect(coveredByKeyboard({ layoutHeight: 844, height: 422, offsetTop: 100, scale: 2 })).toBe(0);
    expect(coveredByKeyboard({ layoutHeight: 844, height: 421.5, offsetTop: 100, scale: 2 })).toBe(0);
  });
});

/** A visual viewport the test moves: resize as a keyboard opens or closes, scroll as Safari pans. */
class FakeViewport extends EventTarget {
  height = 844;
  offsetTop = 0;
  scale = 1;
  set(next: { height?: number; offsetTop?: number; scale?: number }, type: 'resize' | 'scroll' = 'resize'): void {
    Object.assign(this, next);
    this.dispatchEvent(new Event(type));
  }
}

describe('installPhoneViewport', () => {
  let view: FakeViewport;
  let uninstall: () => void = () => {};
  const root = document.documentElement;
  const inset = () => root.style.getPropertyValue('--keyboard-inset');
  const setInnerHeight = (height: number) => Object.defineProperty(window, 'innerHeight', { configurable: true, value: height });
  const touch = (matches: boolean) => Object.defineProperty(window, 'matchMedia', { configurable: true, value: () => ({ matches, addEventListener() {}, removeEventListener() {} }) });

  beforeEach(() => {
    view = new FakeViewport();
    Object.defineProperty(window, 'visualViewport', { configurable: true, value: view });
    setInnerHeight(844);
    touch(true);
  });
  afterEach(() => {
    uninstall();
    document.body.replaceChildren();
  });

  it('publishes the keyboard as it opens, follows a pan, and clears on dismissal', () => {
    uninstall = installPhoneViewport();
    expect(inset()).toBe('');
    expect(root.hasAttribute(KEYBOARD_UP_ATTR)).toBe(false);
    view.set({ height: 508 });
    expect(inset()).toBe('336px');
    expect(root.hasAttribute(KEYBOARD_UP_ATTR)).toBe(true);
    view.set({ offsetTop: 120 }, 'scroll');
    expect(inset()).toBe('216px');
    view.set({ height: 844, offsetTop: 0 });
    expect(inset()).toBe('');
    expect(root.hasAttribute(KEYBOARD_UP_ATTR)).toBe(false);
  });

  it('follows a turn to landscape and back with the keyboard up', () => {
    uninstall = installPhoneViewport();
    view.set({ height: 508 });
    setInnerHeight(390);
    view.set({ height: 190 });
    expect(inset()).toBe('200px');
    setInnerHeight(844);
    view.set({ height: 508 });
    expect(inset()).toBe('336px');
  });

  it('keeps the keyboard through a pinch zoom, and never an old one: opened, closed and turned while zoomed', () => {
    const field = document.body.appendChild(document.createElement('textarea'));
    field.focus();
    uninstall = installPhoneViewport();
    view.set({ height: 508 });
    view.set({ height: 254, scale: 2 });
    expect(inset()).toBe('336px');
    // Closed while zoomed, the field still focused.
    view.set({ height: 422 });
    expect(inset()).toBe('');
    // Opened while zoomed.
    view.set({ height: 254 });
    expect(inset()).toBe('336px');
    // Turned while zoomed: 390 tall, 95 CSS px on screen at 2 is 190, so the keyboard is 200.
    setInnerHeight(390);
    view.set({ height: 95 });
    expect(inset()).toBe('200px');
    // Turned back with the keyboard gone, still zoomed.
    setInnerHeight(844);
    view.set({ height: 422 });
    expect(inset()).toBe('');
    field.blur();
    expect(inset()).toBe('');
  });

  it('follows a turn of the phone from the window resizing, when the visual viewport says nothing', () => {
    uninstall = installPhoneViewport();
    view.set({ height: 508 });
    setInnerHeight(390);
    view.height = 190;
    window.dispatchEvent(new Event('resize'));
    expect(inset()).toBe('200px');
  });

  it('clears everything on uninstall, and does nothing without a touch screen', () => {
    uninstall = installPhoneViewport();
    view.set({ height: 508 });
    uninstall();
    expect(inset()).toBe('');
    expect(root.hasAttribute(KEYBOARD_UP_ATTR)).toBe(false);
    touch(false);
    uninstall = installPhoneViewport();
    view.set({ height: 508 });
    expect(inset()).toBe('');
  });
});

describe('VIEWPORT_SCRIPT', () => {
  const run = (userAgent: string, platform = 'Linux x86_64', maxTouchPoints = 0): string => {
    document.head.innerHTML = '<meta name="viewport" content="width=device-width, initial-scale=1">';
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
    Object.defineProperty(navigator, 'platform', { configurable: true, value: platform });
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: maxTouchPoints });
    new Function(VIEWPORT_SCRIPT)();
    return document.querySelector<HTMLMetaElement>('meta[name=viewport]')?.content ?? '';
  };

  it('stops the focus zoom on iOS, an iPad that says it is a Mac too', () => {
    expect(run('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe('width=device-width, initial-scale=1, maximum-scale=1');
    expect(run('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 5)).toBe('width=device-width, initial-scale=1, maximum-scale=1');
  });

  it('lets the keyboard resize the page on Android, and leaves a desktop as it is', () => {
    expect(run('Mozilla/5.0 (Linux; Android 15; Pixel 9)')).toBe('width=device-width, initial-scale=1, interactive-widget=resizes-content');
    expect(run('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 0)).toBe('width=device-width, initial-scale=1');
    expect(run('Mozilla/5.0 (X11; Linux x86_64)')).toBe('width=device-width, initial-scale=1');
  });
});

describe('installSidewaysRows', () => {
  let uninstall: () => void = () => {};
  afterEach(() => {
    uninstall();
    document.body.replaceChildren();
  });
  /** A top bar row `scroll` px wider than its `width`, scrolling sideways when `scrolls`. */
  const topBarRow = (width: number, scroll: number, scrolls = true): HTMLElement => {
    const bar = document.body.appendChild(document.createElement('div'));
    bar.setAttribute('data-top-bar', '');
    const row = bar.appendChild(document.createElement('div'));
    if (scrolls) row.style.overflowX = 'auto';
    Object.defineProperty(row, 'clientWidth', { configurable: true, value: width });
    Object.defineProperty(row, 'scrollWidth', { configurable: true, value: scroll });
    Object.defineProperty(row, 'scrollLeft', { configurable: true, writable: true, value: 0 });
    return row.appendChild(document.createElement('button'));
  };
  const wheel = (target: Element, deltaY: number, deltaX = 0): WheelEvent => {
    const event = new WheelEvent('wheel', { deltaY, deltaX, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return event;
  };

  it('turns a wheel over a row wider than its panel into a sideways scroll, stopping at its ends', () => {
    uninstall = installSidewaysRows();
    const button = topBarRow(278, 330);
    const row = button.parentElement as HTMLElement;
    expect(wheel(button, 40).defaultPrevented).toBe(true);
    expect(row.scrollLeft).toBe(40);
    wheel(button, 400);
    expect(row.scrollLeft).toBe(52);
    // At its end the wheel goes on to scroll the page.
    expect(wheel(button, 40).defaultPrevented).toBe(false);
  });

  it('leaves a row that fits, a row that does not scroll, a sideways swipe and a pinch to the browser', () => {
    uninstall = installSidewaysRows();
    expect(wheel(topBarRow(600, 600), 40).defaultPrevented).toBe(false);
    expect(wheel(topBarRow(278, 330, false), 40).defaultPrevented).toBe(false);
    expect(wheel(topBarRow(278, 330), 10, 40).defaultPrevented).toBe(false);
    const pinch = new WheelEvent('wheel', { deltaY: 40, ctrlKey: true, bubbles: true, cancelable: true });
    topBarRow(278, 330).dispatchEvent(pinch);
    expect(pinch.defaultPrevented).toBe(false);
  });
});
