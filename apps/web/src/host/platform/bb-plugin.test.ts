// @vitest-environment jsdom
// The bb plugin's page as a frame of bb's page: what it tells bb's address, and how it opens links to site notes.
import { PAGE_ENDED_HEADER, PAGE_KEY_HEADER, PATH_MESSAGE, PLUGIN_ROUTES, PUBLIC_ORIGIN_ATTR } from '@moss-multi/protocol/bb-plugin';
import { afterEach, expect, it, vi } from 'vitest';

const { openDoc, departTo, refuseInput, reloadUnlessUnacked, question } = vi.hoisted(() => ({
  openDoc: vi.fn(async (): Promise<boolean | 'superseded'> => true), departTo: vi.fn(async () => true), refuseInput: vi.fn(), reloadUnlessUnacked: vi.fn(),
  // The reload question (reload-guard.ts): whether it is up, and who listens.
  question: { asking: false, listeners: new Set<() => void>() },
}));
vi.mock('../reload-guard.ts', () => ({
  reloadUnlessUnacked,
  needsReloadConfirmation: () => question.asking,
  subscribeReloadConfirmation: (listener: () => void) => { question.listeners.add(listener); return () => question.listeners.delete(listener); },
}));
vi.mock('../navigation.ts', () => ({ openDoc, departTo }));
vi.mock('../refusal.ts', () => ({ refuseInput }));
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
// The page's fetch, as install wraps it.
const native = vi.fn<typeof fetch>(async () => new Response('{}'));
window.fetch = native;
// In client.tsx's order: the platform, then the note Back and Forward moss handles.
bbPluginPlatform.install({ command: () => undefined, mayLeave: async () => true });
installNotePopState();

afterEach(() => {
  openDoc.mockClear();
  departTo.mockClear();
  refuseInput.mockClear();
});

it("keeps bb's address on the note Back returns to, though moss takes that Back from everything else", async () => {
  const moss = vi.fn();
  const stop = onNotePopState(moss);
  window.history.pushState(null, '', pageOf('/d/b'));
  expect(posted.at(-1)).toBe('/d/b');
  window.history.back();
  // Moss's handler stops the event from reaching any later listener; it is the one called.
  await vi.waitFor(() => expect(moss).toHaveBeenCalledTimes(1));
  expect(posted.at(-1)).toBe('/d/a');
  stop();
});

function pill(url: string): HTMLElement {
  const node = document.createElement('span');
  node.setAttribute('data-embed-pill-url', url);
  node.innerHTML = '<span data-embed-pill-node-key="k" role="button"><span class="text" data-embed-pill-hover-node-key="k">label</span></span>';
  document.body.appendChild(node);
  return node;
}

it("opens a site note in place, and a shared one with its share link, never in Moss's in-app browser", async () => {
  const moss = vi.fn();
  const note = pill('https://moss.example/d/n1');
  note.addEventListener('click', moss);
  note.querySelector<HTMLElement>('.text')!.click();
  await vi.waitFor(() => expect(openDoc).toHaveBeenCalledWith('n1'));

  // A shared note loads the page with its link, as a leave that waits for unsent words and keeps Back.
  const shared = pill('https://moss.example/d/n2?share=tok');
  shared.addEventListener('click', moss);
  shared.querySelector<HTMLElement>('.text')!.click();
  await vi.waitFor(() => expect(departTo).toHaveBeenCalledWith('/d/n2?share=tok', { keepBack: true }));
  expect(moss, 'Moss never sees either press').not.toHaveBeenCalled();
  expect(openDoc).toHaveBeenCalledTimes(1);
});

it('says so when a site note cannot be opened, and nothing when she went elsewhere first', async () => {
  openDoc.mockResolvedValueOnce(false);
  bbPluginPlatform.openExternal('https://moss.example/d/gone');
  await vi.waitFor(() => expect(refuseInput).toHaveBeenCalledTimes(1));
  openDoc.mockResolvedValueOnce('superseded');
  bbPluginPlatform.openExternal('https://moss.example/d/later');
  await vi.waitFor(() => expect(openDoc).toHaveBeenCalledWith('later'));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(refuseInput).toHaveBeenCalledTimes(1);
  // Another page of the site leaves as a link does.
  bbPluginPlatform.openExternal('https://moss.example/f/folder1');
  await vi.waitFor(() => expect(departTo).toHaveBeenCalledWith('/f/folder1', { keepBack: true }));
});

it('gives up on a socket ticket that never comes, so the socket is retried', async () => {
  vi.useFakeTimers();
  try {
    native.mockImplementationOnce(async (_input, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    }));
    const query = bbPluginPlatform.sockets.query!('/api/workspace/ws', {});
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await query).toEqual({ p: '/api/workspace/ws', t: '' });
  } finally {
    vi.useRealTimers();
  }
});

it('leaves a refusal that is not an ended key to Moss', async () => {
  native.mockResolvedValueOnce(new Response('Forbidden', { status: 403 }));
  expect((await window.fetch('/api/workspace')).status).toBe(403);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reloadUnlessUnacked).not.toHaveBeenCalled();
});

it('loads again for a new key once its key has ended, keeping unsent words, and only once', async () => {
  // Another tab or device signed out: every call this page makes is refused, saying its key has ended.
  native.mockResolvedValue(new Response('Forbidden', { status: 403, headers: { [PAGE_ENDED_HEADER]: '1' } }));
  await window.fetch('/api/workspace');
  await window.fetch('/api/docs/d1');
  await vi.waitFor(() => expect(reloadUnlessUnacked).toHaveBeenCalledTimes(1));
  const [target, init] = native.mock.calls.find(([called]) => String(called).includes(PLUGIN_ROUTES.api))!;
  expect(String(target)).toContain(PLUGIN_ROUTES.api);
  expect(new Headers(init?.headers).has(PAGE_KEY_HEADER)).toBe(true);
  native.mockResolvedValue(new Response('{}'));
});

it('asks again at the next refused call once she cancels the reload question', async () => {
  // The question an earlier test left is answered: its page reloads or stays, and the page listens again.
  question.asking = false;
  for (const listener of [...question.listeners]) listener();
  native.mockResolvedValue(new Response('Forbidden', { status: 403, headers: { [PAGE_ENDED_HEADER]: '1' } }));
  reloadUnlessUnacked.mockClear();
  reloadUnlessUnacked.mockImplementation(() => {
    question.asking = true;
    for (const listener of [...question.listeners]) listener();
  });
  await window.fetch('/api/workspace');
  await vi.waitFor(() => expect(reloadUnlessUnacked).toHaveBeenCalledTimes(1));
  await window.fetch('/api/workspace');
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(reloadUnlessUnacked, 'asked once while the question is up').toHaveBeenCalledTimes(1);
  // Cancel.
  question.asking = false;
  for (const listener of [...question.listeners]) listener();
  await window.fetch('/api/workspace');
  await vi.waitFor(() => expect(reloadUnlessUnacked).toHaveBeenCalledTimes(2));
  native.mockResolvedValue(new Response('{}'));
  reloadUnlessUnacked.mockReset();
});
