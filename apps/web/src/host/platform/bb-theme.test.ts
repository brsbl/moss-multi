// @vitest-environment jsdom
// Moss Next's frame follows bb's theme through the one media query Moss asks for System (bb-theme.ts).
import { expect, it, vi } from 'vitest';
import { BB_THEME_BODY } from './bb-theme.ts';

const DARK = '(prefers-color-scheme: dark)';

function frameIn(bbDark: boolean, deviceDark = false) {
  const bb = document.implementation.createHTMLDocument('bb');
  bb.documentElement.classList.toggle('dark', bbDark);
  const frame = Object.assign(new EventTarget(), {
    parent: { document: bb },
    MutationObserver,
    matchMedia: (query: string) => ({ matches: query === DARK ? deviceDark : false, media: query }) as MediaQueryList,
  }) as unknown as Window;
  new Function('w', BB_THEME_BODY)(frame);
  return { bb: bb.documentElement, frame };
}

it('System in bb answers bb\'s theme, not the device\'s, and says when it changes', async () => {
  const { bb, frame } = frameIn(false, true);
  const query = frame.matchMedia(DARK);
  expect(query.matches, 'bb light, device dark: light').toBe(false);
  const heard = vi.fn();
  query.addEventListener('change', heard);
  bb.classList.add('dark');
  await Promise.resolve();
  expect(query.matches).toBe(true);
  expect(heard).toHaveBeenCalledWith(expect.objectContaining({ matches: true }));
  bb.classList.add('other');
  await Promise.resolve();
  expect(heard, 'another class changes nothing').toHaveBeenCalledTimes(1);
  bb.classList.remove('dark');
  await Promise.resolve();
  expect(heard).toHaveBeenLastCalledWith(expect.objectContaining({ matches: false }));
  expect(frame.matchMedia('(max-width: 639.98px)').matches, 'other queries are the browser\'s').toBe(false);
});

it('a page that goes lets go of bb\'s page, and one brought back from the back-forward cache follows it again', async () => {
  const { bb, frame } = frameIn(false);
  const heard = vi.fn();
  frame.matchMedia(DARK).addEventListener('change', heard);
  frame.dispatchEvent(new Event('pagehide'));
  bb.classList.add('dark');
  await Promise.resolve();
  expect(heard, 'gone: nothing of it is called').not.toHaveBeenCalled();
  frame.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
  expect(heard, 'back: bb turned dark meanwhile').toHaveBeenLastCalledWith(expect.objectContaining({ matches: true }));
  bb.classList.remove('dark');
  await Promise.resolve();
  expect(heard, 'and live again').toHaveBeenLastCalledWith(expect.objectContaining({ matches: false }));
});

it('off bb\'s page nothing changes: no parent, or one it can\'t read', () => {
  const alone = { matchMedia: () => ({ matches: true }) } as unknown as Window & { parent: Window };
  alone.parent = alone;
  const before = alone.matchMedia;
  new Function('w', BB_THEME_BODY)(alone);
  expect(alone.matchMedia).toBe(before);
  const framed = { parent: { get document(): Document { throw new DOMException('cross-origin', 'SecurityError'); } }, matchMedia: before } as unknown as Window;
  new Function('w', BB_THEME_BODY)(framed);
  expect(framed.matchMedia).toBe(before);
});
