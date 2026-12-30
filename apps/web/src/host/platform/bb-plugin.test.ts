// @vitest-environment jsdom
// The bb plugin's page as a frame of bb's page: what it tells bb's address, and how it opens links to site notes.
import { PATH_MESSAGE, PLUGIN_ROUTES, PUBLIC_ORIGIN_ATTR } from '@moss-multi/protocol/bb-plugin';
import { afterEach, expect, it, vi } from 'vitest';

const { openDoc } = vi.hoisted(() => ({ openDoc: vi.fn() }));
vi.mock('../navigation.ts', () => ({ openDoc }));
vi.mock('./index.ts', async () => {
  const { bbPluginPlatform } = await import('./bb-plugin.ts');
  return { platform: bbPluginPlatform, appPathname: () => bbPluginPlatform.address.current().pathname };
});

const { bbPluginPlatform } = await import('./bb-plugin.ts');
const { installNotePopState, onNotePopState } = await import('../note-popstate.ts');

const posted: string[] = [];
const parent = { postMessage: (message: { type: string; path: string }) => { if (message.type === PATH_MESSAGE) posted.push(message.path); } };
Object.defineProperty(window, 'parent', { value: parent, configurable: true });
document.documentElement.setAttribute(PUBLIC_ORIGIN_ATTR, 'https://moss.example');
const pageOf = (path: string) => `${PLUGIN_ROUTES.page}?p=${encodeURIComponent(path)}`;
window.history.replaceState(null, '', pageOf('/d/a'));
// The page's fetch is wrapped by install.
window.fetch ??= (async () => new Response('')) as typeof fetch;
// In client.tsx's order: the platform, then the note Back and Forward moss handles.
bbPluginPlatform.install({ command: () => undefined, mayLeave: async () => true });
installNotePopState();

afterEach(() => {
  openDoc.mockClear();
});

it("keeps bb's address on the note Back returns to, though moss takes that Back from everything else", async () => {
  const moss = vi.fn();
  const stop = onNotePopState(moss);
  window.history.pushState(null, '', pageOf('/d/b'));
  expect(posted.at(-1)).toBe('/d/b');
  const back = new Promise((resolve) => window.addEventListener('popstate', resolve, { once: true, capture: true }));
  window.history.back();
  await back;
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(moss).toHaveBeenCalledTimes(1);
  expect(posted.at(-1)).toBe('/d/a');
  stop();
});

function pill(url: string): HTMLElement {
  const node = document.createElement('span');
  node.setAttribute('data-embed-pill-url', url);
  node.innerHTML = '<span class="text">label</span>';
  document.body.append(node);
  return node;
}

it("opens a site note in place, and a shared one with its share link, never in Moss's in-app browser", async () => {
  const moss = vi.fn();
  const note = pill('https://moss.example/d/n1');
  note.addEventListener('click', moss);
  note.querySelector<HTMLElement>('.text')!.click();
  await vi.waitFor(() => expect(openDoc).toHaveBeenCalledWith('n1'));

  // A shared note loads the page with its link (jsdom doesn't navigate; it only reports it can't).
  const shared = pill('https://moss.example/d/n2?share=tok');
  shared.addEventListener('click', moss);
  shared.querySelector<HTMLElement>('.text')!.click();
  expect(moss, 'Moss never sees either press').not.toHaveBeenCalled();
  expect(openDoc).toHaveBeenCalledTimes(1);
});
