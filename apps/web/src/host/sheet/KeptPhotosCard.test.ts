// @vitest-environment jsdom
// The mounted card while a frozen tab never lets go of the note's photos: a press gives up, and the card offers them
// again, with that tab still holding them (KeptPhotosCard.tsx).
// @p:note-8
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { memoryLocks, type Device } from '../collab/unsent/device.ts';
import { KeptPhotosCard } from './KeptPhotosCard.tsx';
import { WAIT_MS, type PhotoRecord, type PhotoStore } from './kept-photos.ts';
import type { KeptDeps } from './kept-resume.ts';

const DOC = 'n';
const LOCK = 'moss-multi:photos:ana:' + DOC;
const world = vi.hoisted(() => ({ device: null as unknown, store: null as unknown, ready: true, editor: null as unknown, upload: null as unknown }));

vi.mock('@moss-desktop/renderer/api/electron', () => ({ imagesApi: { save: { invoke: async () => ({ relativePath: '' }) } } }));
vi.mock('./kept-photos.ts', async (original) => {
  const actual = await original<typeof import('./kept-photos.ts')>();
  return { ...actual, photos: actual.createPhotos(async () => ({ device: world.device as Device, store: world.store as PhotoStore })) };
});
vi.mock('./kept-resume.ts', async (original) => {
  const actual = await original<typeof import('./kept-resume.ts')>();
  const { photos } = await import('./kept-photos.ts');
  const deps = { photos, ready: async () => (world.ready ? world.editor : null), upload: (...args: unknown[]) => (world.upload as (...args: unknown[]) => unknown)(...args) } as KeptDeps;
  return { ...actual, keptToOffer: (doc: string) => actual.keptToOffer(doc, deps), addKept: (doc: string) => actual.addKept(doc, deps) };
});

let root: Root;
let container: HTMLElement;
let locks: ReturnType<typeof memoryLocks>;
let records: PhotoRecord[];
const labels = () => [...container.querySelectorAll('button')].map((button) => button.textContent);
const press = (label: string) => act(async () => [...container.querySelectorAll('button')].find((button) => button.textContent === label)!.click());
const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const focus = () => act(async () => { window.dispatchEvent(new Event('focus')); await vi.advanceTimersByTimeAsync(0); });

beforeEach(async () => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.useFakeTimers();
  locks = memoryLocks();
  const info = { batch: 'b', order: 0, name: 'a.jpg', type: 'image/jpeg', table: null, cell: 0, path: null };
  records = [{ key: 1, account: 'ana', doc: DOC, at: Date.now(), landed: false, info: { iv: new Uint8Array(0), data: new TextEncoder().encode(JSON.stringify(info)) } }];
  Object.assign(world, {
    ready: true, editor: createConverterEditor(), upload: vi.fn(),
    device: { account: 'ana', locks, seal: async (data: Uint8Array) => ({ iv: new Uint8Array(0), data }), open: async (sealed: { data: Uint8Array }) => sealed.data },
    store: { list: async () => records, drop: async (keys: number[]) => { records = records.filter((record) => !keys.includes(record.key)); } },
  });
  container = document.createElement('div');
  (document.body as HTMLElement).appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(KeptPhotosCard, { docId: DOC })));
  await pass(0);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

for (const label of ['Dismiss', 'Add them']) {
  it(label + ' that gives up on a frozen tab leaves the card up, and it works once that tab lets go @p:note-8', async () => {
    expect(labels()).toEqual(['Add them', 'Dismiss']);
    const release = (await locks.tryHold(LOCK))!;
    await press(label);
    await focus();
    expect(labels(), 'away while it waits').toEqual([]);
    await pass(WAIT_MS + 1);
    expect(labels(), 'given up: offered again').toEqual(['Add them', 'Dismiss']);
    await focus();
    expect(labels(), 'she comes back to the window').toEqual(['Add them', 'Dismiss']);
    world.ready = false;
    await focus();
    expect(labels(), 'the note can\'t be written in').toEqual([]);
    world.ready = true;
    await focus();
    expect(labels(), 'it can again').toEqual(['Add them', 'Dismiss']);
    expect(records, 'nothing removed').toHaveLength(1);
    expect(world.upload, 'nothing uploaded').not.toHaveBeenCalled();
    release();
    await pass(0);
    expect(labels(), 'the photos read again').toEqual(['Add them', 'Dismiss']);
    const releaseNext = (await locks.tryHold(LOCK))!;
    await focus();
    expect(labels(), 'another tab takes them: that press no longer keeps the card up').toEqual([]);
    releaseNext();
    await pass(0);
    expect(labels(), 'let go again').toEqual(['Add them', 'Dismiss']);
    await press('Dismiss');
    await pass(0);
    expect(labels()).toEqual([]);
    expect(records, 'let go').toHaveLength(0);
  });
}

it('with nothing pressed here, the card goes while another tab has the photos @p:note-8', async () => {
  const release = (await locks.tryHold(LOCK))!;
  await focus();
  expect(labels()).toEqual([]);
  release();
  await pass(0);
  expect(labels()).toEqual(['Add them', 'Dismiss']);
});
