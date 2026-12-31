// @vitest-environment jsdom
// A client the server has moved past: the web app offers Reload, which loads the newer client; Moss Next in bb pins its
// client, so a reload would load the same one, and it says what to do instead, in the menu and the outdated frame.
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ outdated: 'reload' as 'reload' | 'update-app', outdatedCopy: null as string | null }));
vi.mock('../platform/index.ts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../platform/index.ts')>();
  return { ...original, platform: new Proxy(original.platform, { get: (target, name) => (name in host ? host[name as keyof typeof host] : Reflect.get(target, name)) }) };
});
const { OutdatedFrame } = await import('./SessionFrame.tsx');
const { updateOffer } = await import('./update-offer.ts');

const shown = async () => {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => root.render(createElement(OutdatedFrame)));
  const view = { text: container.textContent ?? '', reload: [...container.querySelectorAll('button')].some((b) => b.textContent === 'Reload') };
  await act(async () => root.unmount());
  container.remove();
  return view;
};

afterEach(() => {
  host.outdated = 'reload';
  host.outdatedCopy = null;
});

it('offers Reload on the web', async () => {
  expect(updateOffer()).toEqual({ reload: true });
  expect((await shown()).reload).toBe(true);
});

it('says to update Moss Next in bb, with no Reload that would load the same client', async () => {
  host.outdated = 'update-app';
  host.outdatedCopy = 'Moss Next needs an update to keep editing.';
  expect(updateOffer()).toEqual({ reload: false, copy: 'Moss Next needs an update to keep editing.' });
  const view = await shown();
  expect(view.reload).toBe(false);
  expect(view.text).toContain('Moss Next needs an update to keep editing.');
});
