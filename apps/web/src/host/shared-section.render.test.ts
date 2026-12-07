// @vitest-environment jsdom
// The split the notes panel reads (T9.97; A§11): on a render whose rows and listing are unchanged it is the same object,
// so the panel's large render memo, which depends on it, does not run again; new rows or a new listing split again.
import { readFileSync } from 'node:fs';
import { act, createElement, useMemo } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

interface Listing { docs: { id: string; sharedWithYou?: true }[]; folders: { path: string; sharedWithYou?: true }[] }

const state = vi.hoisted(() => ({ listing: { docs: [], folders: [] } as Listing }));
vi.mock('./bridge/index.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./bridge/index.ts')>();
  // The controller's three reads the split uses, over a listing replaced whole on each read, as the bridge's is.
  const workspace = {
    getSnapshot: () => state.listing,
    sharedWithYou: (id: string) => state.listing.docs.some((doc) => doc.id === id && doc.sharedWithYou === true),
    sharedFolderWithYou: (path: string) => state.listing.folders.some((folder) => folder.path === path && folder.sharedWithYou === true),
  };
  return { ...actual, getBridge: () => ({ [actual.WORKSPACE]: workspace }) };
});

const { useSharedSplit } = await import('./shared-section.tsx');

interface Split {
  shared: { notes: { id: string }[]; folders: { path: string }[] };
  own: { notes: { id: string }[]; folders: { path: string }[] };
}
const splits: Split[] = [];
let memoRuns = 0;

/** The panel's shape: the split, then a memo keyed on it, as NotesListPanelContent's grouped view is. */
function Panel({ notes, folders }: { notes: { id: string }[]; folders: { path: string }[]; render: number }) {
  const split = useSharedSplit(notes, folders);
  splits.push(split);
  useMemo(() => { memoRuns += 1; }, [split]);
  return null;
}

let root: Root;
let container: HTMLElement;
const notes = [{ id: 'own' }, { id: 'given' }];
const folders = [{ path: 'Notes/Trip' }, { path: 'Notes/Own' }];
const draw = (render: number, rows = { notes, folders }) => act(async () => root.render(createElement(Panel, { ...rows, render })));

beforeEach(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  splits.length = 0;
  memoRuns = 0;
  state.listing = { docs: [{ id: 'own' }, { id: 'given', sharedWithYou: true }], folders: [{ path: 'Notes/Trip', sharedWithYou: true }, { path: 'Notes/Own' }] };
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

it('is the same split on a render with unchanged rows and listing, so the memo that depends on it does not run again', async () => {
  const panel = readFileSync(new URL('../../../../vendor/moss/packages/desktop/src/renderer/panels/NotesListPanelContent.tsx', import.meta.url), 'utf8');
  expect(panel, 'the notes panel reads this split').toContain('const split = useSharedSplit(rootNotes, topLevelFolders);');
  await draw(1);
  await draw(2);
  expect(splits, 'two renders').toHaveLength(2);
  expect(splits[1], 'the same split on the second render').toBe(splits[0]);
  expect(memoRuns, 'the memo keyed on the split ran once').toBe(1);
});

it('splits again when the listing is replaced or the rows change', async () => {
  await draw(1);
  expect(splits[0].shared.notes.map((note) => note.id)).toEqual(['given']);
  expect(splits[0].shared.folders.map((folder) => folder.path)).toEqual(['Notes/Trip']);
  state.listing = { docs: [{ id: 'own' }, { id: 'given' }], folders: [{ path: 'Notes/Trip', sharedWithYou: true }, { path: 'Notes/Own' }] };
  await draw(2);
  expect(splits[1], 'a new listing splits again').not.toBe(splits[0]);
  expect(splits[1].shared.notes, 'the note is no longer shared with her').toEqual([]);
  expect(splits[1].own.notes.map((note) => note.id)).toEqual(['own', 'given']);
  await draw(3, { notes: [{ id: 'given' }], folders });
  expect(splits[2], 'new rows split again').not.toBe(splits[1]);
  expect(splits[2].own.notes.map((note) => note.id)).toEqual(['given']);
  expect(memoRuns, 'the memo ran once per split').toBe(3);
});
