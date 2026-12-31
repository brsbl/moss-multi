// @vitest-environment jsdom
// The card offering kept photos looks again when the note may have become ready, and not otherwise (kept-resume.ts).
// @p:note-8
import { BODY_BINDING_ATTR } from '@moss-multi/protocol/dom-contract';
import { expect, it, vi } from 'vitest';
import { onReadiness } from './kept-resume.ts';

vi.mock('@moss-desktop/renderer/api/electron', () => ({ imagesApi: { save: { invoke: async () => ({ relativePath: '' }) } } }));

it('the card looks again when the note\'s body goes live, and stops listening once it closes @p:note-8', async () => {
  const root = document.createElement('div');
  root.setAttribute(BODY_BINDING_ATTR, 'unbound');
  (document.body as HTMLElement).appendChild(root);
  const listener = vi.fn();
  const stop = onReadiness('n', listener);
  const looked = listener.mock.calls.length;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listener, 'nothing asks again by itself').toHaveBeenCalledTimes(looked);
  root.setAttribute(BODY_BINDING_ATTR, 'live');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listener).toHaveBeenCalledTimes(looked + 1);
  stop();
  root.setAttribute(BODY_BINDING_ATTR, 'unbound');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(listener).toHaveBeenCalledTimes(looked + 1);
});
