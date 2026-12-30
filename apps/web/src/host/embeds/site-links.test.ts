// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { installSiteLinks, pressedSiteNote } from './site-links.ts';

const isSiteNote = (url: string) => url.startsWith('https://moss.example/d/');

function pill(url: string): HTMLElement {
  const node = document.createElement('span');
  node.setAttribute('data-embed-pill-url', url);
  node.innerHTML = '<span role="button"><button aria-label="Copy link"></button><span class="text">label</span></span>';
  document.body.appendChild(node);
  return node;
}

it('opens a site note from its pill, and leaves the copy button and other links alone', () => {
  const note = pill('https://moss.example/d/n1');
  expect(pressedSiteNote(note.querySelector('.text'), isSiteNote)).toBe('https://moss.example/d/n1');
  expect(pressedSiteNote(note.querySelector('button'), isSiteNote)).toBeNull();
  expect(pressedSiteNote(pill('https://example.com/d/n1').querySelector('.text'), isSiteNote)).toBeNull();
  expect(pressedSiteNote(document.body, isSiteNote)).toBeNull();
});

it('takes the press before Moss\'s own handler, so the in-app browser does not open', () => {
  const open = vi.fn();
  const moss = vi.fn();
  const note = pill('https://moss.example/d/n2');
  note.addEventListener('click', moss);
  const stop = installSiteLinks(isSiteNote, open);
  note.querySelector<HTMLElement>('.text')!.click();
  expect(open).toHaveBeenCalledWith('https://moss.example/d/n2');
  expect(moss).not.toHaveBeenCalled();
  stop();
  note.querySelector<HTMLElement>('.text')!.click();
  expect(moss).toHaveBeenCalledTimes(1);
});
