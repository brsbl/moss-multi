// @vitest-environment jsdom
// The tab's experiment switches (experiments.ts) and their Settings section: off until the server says on, the switch
// shows a change at once and goes back if the server refuses it, a push or reconnect reads them again, an unknown id is
// never on, and nothing is on for the next person who signs in on this device.
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Experiment } from '@moss-multi/protocol/experiments';

vi.mock('./auth.ts', () => ({ auth: { get: () => ({ status: 'signed-out' }), subscribe: () => () => undefined } }));

const { createExperiments, SET_FAILED } = await import('./experiments.ts');
const { ExperimentsSection } = await import('./surfaces/ExperimentsSection.tsx');

const REGISTRY: Experiment[] = [
  { id: 'sheet-page', name: 'Sheet pages', milestone: 1, off: 'A Sheet opens as an ordinary note with a table.', wayBack: 'x' },
  { id: 'picture-areas', name: 'Comments on part of a picture', milestone: 1, off: 'The comment shows on the whole picture.', wayBack: 'x' },
];

const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function setup({ user = 'ada' as string | null, server = {} as Record<string, boolean>, refuse = false } = {}) {
  let who = user;
  const state = { server: { ...server }, refuse };
  const storage = new Map<string, string>();
  const calls: { method: string; url: string; body?: unknown }[] = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, url, body });
    if (method === 'GET') return answer(200, { experiments: state.server });
    if (state.refuse) return answer(409, { error: 'too-many', message: 'You have too many experiments set.' });
    const id = decodeURIComponent(url.split('/').pop()!);
    if ((body as { on: boolean }).on) state.server[id] = true;
    else delete state.server[id];
    return answer(200, { experiments: state.server });
  });
  const store = createExperiments({
    fetch: fetcher as typeof fetch,
    user: () => who,
    storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value) },
    registry: REGISTRY,
  });
  return { store, state, calls, storage, signIn: (id: string | null) => { who = id; } };
}

describe('createExperiments', () => {
  it('is off until the server says on, and an id this build does not know is never on', async () => {
    const { store } = setup({ server: { 'sheet-page': true, 'from-a-newer-build': true } });
    expect(store.on('sheet-page')).toBe(false);
    await store.refresh();
    expect(store.on('sheet-page')).toBe(true);
    expect(store.on('picture-areas')).toBe(false);
    expect(store.on('from-a-newer-build')).toBe(false);
  });

  it('sets a switch on the server and reads them again on a push or a reconnect', async () => {
    const { store, state, calls } = setup();
    await store.refresh();
    expect(await store.set('sheet-page', true)).toEqual({ ok: true });
    expect(calls.at(-1)).toMatchObject({ method: 'PUT', url: '/api/experiments/sheet-page', body: { on: true } });
    expect(store.on('sheet-page')).toBe(true);
    state.server['picture-areas'] = true;
    store.receive({ type: 'meta', docIds: [], folderIds: [] });
    expect(calls, 'a note’s metadata is not about switches').toHaveLength(2);
    store.receive({ type: 'experiments' });
    await vi.waitFor(() => expect(store.on('picture-areas')).toBe(true));
    state.server['picture-areas'] = false;
    store.receive({ type: 'vaults' });
    await vi.waitFor(() => expect(store.on('picture-areas')).toBe(false));
  });

  it('puts the switch back with the server’s sentence when it refuses, and a generic one when it is unreachable', async () => {
    const { store, state } = setup({ refuse: true });
    await store.refresh();
    expect(await store.set('sheet-page', true)).toEqual({ ok: false, message: 'You have too many experiments set.' });
    expect(store.on('sheet-page')).toBe(false);
    expect(state.server).toEqual({});
    const offline = createExperiments({ fetch: (async () => { throw new TypeError('Failed to fetch'); }) as typeof fetch, user: () => 'ada', storage: null, registry: REGISTRY });
    expect(await offline.set('sheet-page', true)).toEqual({ ok: false, message: SET_FAILED });
    expect(offline.on('sheet-page')).toBe(false);
  });

  it('ignores a read under way when a change starts, and a refresh reads only after the changes on their way', async () => {
    const server: Record<string, boolean> = {};
    const calls: string[] = [];
    const gate = { get: () => undefined as void, put: () => undefined as void };
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push(method);
      if (method === 'GET') {
        const snapshot = { ...server };
        await new Promise<void>((done) => { gate.get = done; });
        return answer(200, { experiments: snapshot });
      }
      await new Promise<void>((done) => { gate.put = done; });
      server[decodeURIComponent(String(input).split('/').pop()!)] = true;
      return answer(200, { experiments: { ...server } });
    });
    const store = createExperiments({ fetch: fetcher as unknown as typeof fetch, user: () => 'ada', storage: null, registry: REGISTRY });
    const slow = store.refresh();
    await vi.waitFor(() => expect(calls).toEqual(['GET']));
    const change = store.set('sheet-page', true);
    await vi.waitFor(() => expect(calls).toEqual(['GET', 'PUT']));
    gate.put();
    expect(await change).toEqual({ ok: true });
    gate.get();
    await slow;
    expect(store.on('sheet-page'), 'the read from before the change does not turn it back off').toBe(true);

    const next = store.set('picture-areas', true);
    await vi.waitFor(() => expect(calls).toEqual(['GET', 'PUT', 'PUT']));
    const reread = store.refresh();
    await new Promise((done) => setTimeout(done, 10));
    expect(calls, 'no read while a change is on its way').toEqual(['GET', 'PUT', 'PUT']);
    gate.put();
    expect(await next).toEqual({ ok: true });
    await vi.waitFor(() => expect(calls).toEqual(['GET', 'PUT', 'PUT', 'GET']));
    gate.get();
    await reread;
    expect([store.on('sheet-page'), store.on('picture-areas')]).toEqual([true, true]);
  });

  it('sends changes one at a time; two that fail offline both come back off, and the device keeps only what the server said', async () => {
    const storage = new Map<string, string>();
    let open = 0;
    let most = 0;
    const offline = vi.fn(async () => {
      open += 1;
      most = Math.max(most, open);
      await new Promise((done) => setTimeout(done, 5));
      open -= 1;
      throw new TypeError('Failed to fetch');
    });
    const store = createExperiments({ fetch: offline as unknown as typeof fetch, user: () => 'ada', storage: { getItem: (key) => storage.get(key) ?? null, setItem: (key, value) => void storage.set(key, value) }, registry: REGISTRY });
    const first = store.set('sheet-page', true);
    const second = store.set('picture-areas', true);
    expect([store.on('sheet-page'), store.on('picture-areas')], 'both show at once').toEqual([true, true]);
    expect(await Promise.all([first, second])).toEqual([{ ok: false, message: SET_FAILED }, { ok: false, message: SET_FAILED }]);
    expect(most, 'one at a time').toBe(1);
    expect([store.on('sheet-page'), store.on('picture-areas')]).toEqual([false, false]);
    expect(storage.get('moss-multi:experiments:ada'), 'nothing the server did not say').toBeUndefined();
  });

  it('lays a reload out from this person’s last answer, and shows nothing on for the next person on the device', async () => {
    const first = setup({ server: { 'sheet-page': true } });
    await first.store.refresh();
    const reload = createExperiments({ fetch: (() => new Promise<Response>(() => undefined)) as typeof fetch, user: () => 'ada', storage: { getItem: (key) => first.storage.get(key) ?? null, setItem: () => undefined }, registry: REGISTRY });
    void reload.refresh();
    expect(reload.on('sheet-page'), 'from the last answer, before the server’s').toBe(true);
    first.signIn(null);
    first.store.clear();
    expect(first.store.on('sheet-page')).toBe(false);
    first.signIn('ben');
    first.state.server = {};
    await first.store.refresh();
    expect(first.store.on('sheet-page')).toBe(false);
  });
  it('never sends a change waiting in line for the person who signed in after it was made', async () => {
    let who = 'ada';
    const sent: string[] = [];
    let release = () => undefined as void;
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return answer(200, { experiments: {} });
      sent.push(who + ' ' + String(input));
      if (sent.length === 1) await new Promise<void>((done) => { release = done; });
      return answer(200, { experiments: {} });
    });
    const store = createExperiments({ fetch: fetcher as unknown as typeof fetch, user: () => who, storage: null, registry: REGISTRY });
    const first = store.set('sheet-page', true);
    const second = store.set('picture-areas', true);
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    who = 'ben';
    release();
    await Promise.all([first, second]);
    expect(sent).toEqual(['ada /api/experiments/sheet-page']);
    expect(store.on('picture-areas')).toBe(false);
  });

  it('gives up on a change that hangs, sends the next, and reads the switches again', async () => {
    const calls: string[] = [];
    const fetcher = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push(method + ' ' + String(input));
      if (method === 'GET') return Promise.resolve(answer(200, { experiments: { 'picture-areas': true } }));
      if (String(input).endsWith('sheet-page')) {
        return new Promise<Response>((_, fail) => init?.signal?.addEventListener('abort', () => fail(new DOMException('aborted', 'AbortError'))));
      }
      return Promise.resolve(answer(200, { experiments: { 'picture-areas': true } }));
    });
    const store = createExperiments({ fetch: fetcher as unknown as typeof fetch, user: () => 'ada', storage: null, registry: REGISTRY, writeTimeoutMs: 20 });
    const stuck = store.set('sheet-page', true);
    const next = store.set('picture-areas', true);
    expect(await stuck).toEqual({ ok: false, message: SET_FAILED });
    expect(await next).toEqual({ ok: true });
    await vi.waitFor(() => expect(calls.at(-1)).toBe('GET /api/experiments'));
    expect([store.on('sheet-page'), store.on('picture-areas')]).toEqual([false, true]);
  });

  it('takes an answer without the switches as a failure, not as every switch off', async () => {
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      (init?.method ?? 'GET') === 'GET' ? answer(200, { experiments: { 'picture-areas': true } }) : answer(200, { ok: true }));
    const store = createExperiments({ fetch: fetcher as unknown as typeof fetch, user: () => 'ada', storage: null, registry: REGISTRY });
    await store.refresh();
    expect(await store.set('sheet-page', true)).toEqual({ ok: false, message: SET_FAILED });
    expect(store.on('picture-areas')).toBe(true);
    await vi.waitFor(() => expect(fetcher.mock.calls.length).toBe(3));
    expect(store.on('picture-areas'), 'the read after the failure has it too').toBe(true);
  });

  it('makes several reads asked for at once into one, and one more after it', async () => {
    let gets = 0;
    let release = () => undefined as void;
    const fetcher = vi.fn(async () => {
      gets += 1;
      if (gets === 1) await new Promise<void>((done) => { release = done; });
      return answer(200, { experiments: {} });
    });
    const store = createExperiments({ fetch: fetcher as unknown as typeof fetch, user: () => 'ada', storage: null, registry: REGISTRY });
    const reads = [store.refresh(), store.refresh(), store.refresh(), store.refresh()];
    await vi.waitFor(() => expect(gets).toBe(1));
    release();
    await Promise.all(reads);
    expect(gets).toBe(2);
  });

  it('reads and stores nothing in a build with no experiment', async () => {
    const fetcher = vi.fn(async () => answer(200, { experiments: { 'sheet-page': true } }));
    const touched: string[] = [];
    const store = createExperiments({
      fetch: fetcher as unknown as typeof fetch, user: () => 'ada', registry: [],
      storage: { getItem: (key) => { touched.push('get ' + key); return null; }, setItem: (key) => void touched.push('set ' + key) },
    });
    await store.refresh();
    store.receive({ type: 'experiments' });
    await new Promise((done) => setTimeout(done, 5));
    expect(fetcher).not.toHaveBeenCalled();
    expect(touched).toEqual([]);
  });
});

describe('ExperimentsSection', () => {
  let root: Root;
  let container: HTMLElement;
  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  const switches = () => [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')];

  it('shows nothing when the build has no experiment', async () => {
    const { store } = setup();
    await act(async () => root.render(createElement(ExperimentsSection, { registry: [], experiments: store })));
    expect(container.textContent).toBe('');
  });

  it('shows nothing to a guest, who has no switches to set', async () => {
    const { store } = setup({ user: null });
    await store.refresh();
    await act(async () => root.render(createElement(ExperimentsSection, { registry: REGISTRY, experiments: store })));
    expect(container.textContent).toBe('');
  });

  it('lists each experiment off, with its off view, and a click turns it on; a refusal puts it back and says why', async () => {
    const { store, state } = setup();
    await store.refresh();
    await act(async () => root.render(createElement(ExperimentsSection, { registry: REGISTRY, experiments: store })));
    expect(container.textContent).toContain('Experiments');
    expect(container.textContent).toContain('Off: A Sheet opens as an ordinary note with a table.');
    expect(switches().map((s) => s.getAttribute('aria-checked'))).toEqual(['false', 'false']);
    await act(async () => { switches()[0]!.click(); });
    await vi.waitFor(() => expect(switches()[0]!.getAttribute('aria-checked')).toBe('true'));
    expect(state.server).toEqual({ 'sheet-page': true });
    state.refuse = true;
    await act(async () => { switches()[1]!.click(); });
    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')?.textContent).toBe('You have too many experiments set.'));
    expect(switches()[1]!.getAttribute('aria-checked')).toBe('false');
  });
  it('clears an earlier switch’s error once a later one goes through', async () => {
    const server: Record<string, boolean> = {};
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET') return answer(200, { experiments: { ...server } });
      if (String(input).endsWith('sheet-page')) return answer(409, { error: 'too-many', message: 'You have too many experiments set.' });
      server['picture-areas'] = true;
      return answer(200, { experiments: { ...server } });
    });
    const store = createExperiments({ fetch: fetcher as unknown as typeof fetch, user: () => 'ada', storage: null, registry: REGISTRY });
    await store.refresh();
    await act(async () => root.render(createElement(ExperimentsSection, { registry: REGISTRY, experiments: store })));
    await act(async () => {
      switches()[0]!.click();
      switches()[1]!.click();
    });
    await vi.waitFor(() => expect(switches()[1]!.getAttribute('aria-checked')).toBe('true'));
    await act(async () => { await new Promise((done) => setTimeout(done, 5)); });
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});
