// @vitest-environment jsdom
// An editor's pictures are its host's files: one that fails to load shows moss's message at once, and nothing asks.
import { readFileSync } from 'node:fs';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { usePictureArrival } from './picture-arrival.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("stands in for the web app's arrival checks in the editor bundle, and gives up at once without asking", () => {
  expect(readFileSync('packages/editor/vite.config.ts', 'utf8')).toContain('apps/web/src/host/media/picture-arrival.tsx`]: `${here}src/substitutes/picture-arrival.tsx');
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const missing = vi.fn();
  let failed = () => undefined as void;
  function Picture() {
    failed = usePictureArrival('/api/docs/doc-1/assets/late.png', () => undefined, missing).failed;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Picture)));
  act(() => failed());
  expect(missing).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
  act(() => root.unmount());
  vi.unstubAllGlobals();
});
