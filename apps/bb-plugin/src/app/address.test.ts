import { expect, it } from 'vitest';
import { appPathOf, frameSteer, panelAddressOf } from './address.ts';

it("opens the note bb's address names, with its share link, and nothing else", () => {
  expect(appPathOf('d/n1')).toBe('/d/n1');
  expect(appPathOf('d/a%20b', '?share=tok%20en')).toBe('/d/a%20b?share=tok%20en');
  expect(appPathOf('f/folder1')).toBe('/f/folder1');
  expect(appPathOf('')).toBe('/');
  expect(appPathOf('api/workspace')).toBe('/');
  expect(appPathOf('d/n1/extra')).toBe('/');
  expect(appPathOf('d/%E0%A4%A')).toBe('/');
});

it('keeps bb\'s address on the note the frame reports, and the two read back to the same note', () => {
  const address = panelAddressOf('/d/a%20b?share=tok%20en&other=1');
  expect(address).toEqual({ subPath: 'd/a b', search: '?share=tok%20en' });
  expect(appPathOf(encodeURI(address!.subPath), address!.search)).toBe('/d/a%20b?share=tok%20en');
  expect(panelAddressOf('/')).toEqual({ subPath: '', search: '' });
  expect(panelAddressOf('/login?next=%2F')).toBeNull();
  expect(panelAddressOf('//evil.example/d/x')).toBeNull();
  expect(panelAddressOf(42)).toBeNull();
});

it('moves the frame back to a note it has left, even the one it first loaded', () => {
  const loads: string[] = [];
  const steer = frameSteer('/d/a', (path) => loads.push(path));
  steer.wanted('/d/a');
  expect(loads, 'the first address is loaded once').toEqual([]);
  // She opens b inside the frame; bb's address follows, which loads nothing.
  expect(steer.reported('/d/b')).toBe(true);
  steer.wanted('/d/b');
  expect(loads).toEqual([]);
  // A link into the panel names a again.
  steer.wanted('/d/a');
  expect(loads).toEqual(['/d/a']);
  expect(steer.reported('/d/a'), 'the frame arriving there changes nothing more').toBe(false);
});
