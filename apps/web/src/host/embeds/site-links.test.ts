// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { installSiteLinks, pressedSiteNote } from './site-links.ts';

const isSiteNote = (url: string) => url.startsWith('https://moss.example/d/');

function pill(url: string): HTMLElement {
  const node = document.createElement('span');
  node.setAttribute('data-embed-pill-url', url);
  // As Moss renders it (EmbedPillNode.view.tsx): the pill, its copy button and its label.
  node.innerHTML = '<span data-embed-pill-node-key="k1" role="button" tabindex="0"><span class="icon"><button aria-label="Copy link"></button></span><span class="text" data-embed-pill-hover-node-key="k1">label</span></span>';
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

it("opens on Moss's own keys, Enter and Space, and leaves a click on the pill's edge to Moss", () => {
  const open = vi.fn();
  const note = pill('https://moss.example/d/n3');
  const stop = installSiteLinks(isSiteNote, open);
  const edge = note.querySelector<HTMLElement>('[role="button"]')!;
  edge.click();
  expect(open, 'the edge puts the caret after the pill, as in Moss').not.toHaveBeenCalled();
  for (const key of ['Enter', ' ']) edge.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  expect(open).toHaveBeenCalledTimes(2);
  stop();
});
