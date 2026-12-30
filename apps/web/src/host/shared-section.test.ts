// The Shared section's split (T9.97; A§11): rows the listing marks shared with the caller go to the section, in the
// order given; every other row stays in the vault's tree, and no row is lost or doubled.
import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import type { Bridge } from './bridge/index.ts';

const installed = vi.hoisted(() => ({ bridge: null as unknown }));
vi.mock('./bridge/index.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./bridge/index.ts')>()),
  getBridge: () => installed.bridge,
}));

const { createBridge } = await import('./bridge/index.ts');
const { splitShared } = await import('./shared-section.tsx');

interface Row { id: string; path?: string; shared?: boolean }

/** A real bridge over one listing: docs at the root, and folders, each marked shared with the caller or not. */
async function listing(docs: Row[], folders: Row[]): Promise<void> {
  const body = {
    vault: { id: 'home', name: 'Home' },
    docs: docs.map((doc, i) => ({ id: doc.id, title: doc.id, createdAt: 1, updatedAt: i + 1, folderPath: doc.path ?? 'Notes', surfaced: !!doc.shared,
      ...(doc.shared ? { sharedWithYou: true } : {}) })),
    folders: folders.map((folder) => ({ id: folder.id, name: folder.id, path: folder.path!, surfaced: !!folder.shared, createdAt: 1, noteCount: 0,
      ...(folder.shared ? { sharedWithYou: true } : {}) })),
  };
  const bridge: Bridge = createBridge({ pathname: () => '/', fetch: async () => Response.json(body) });
  await bridge.notes.getAll();
  installed.bridge = bridge;
}

beforeEach(() => { installed.bridge = null; });

it('keeps each list in the order given, and loses or doubles no row', async () => {
  await listing(
    [{ id: 'a' }, { id: 'given-1', shared: true }, { id: 'b' }, { id: 'given-2', shared: true }, { id: 'c' }],
    [{ id: 'trip', path: 'Notes/Trip', shared: true }, { id: 'own', path: 'Notes/Own' }, { id: 'plans', path: 'Notes/Plans', shared: true }],
  );
  const notes = ['c', 'given-2', 'a', 'given-1', 'b'].map((id) => ({ id }));
  const folders = [{ path: 'Notes/Plans' }, { path: 'Notes/Own' }, { path: 'Notes/Trip' }];
  const split = splitShared(notes, folders);
  expect(split.shared.notes.map((note) => note.id)).toEqual(['given-2', 'given-1']);
  expect(split.own.notes.map((note) => note.id)).toEqual(['c', 'a', 'b']);
  expect(split.shared.folders.map((folder) => folder.path)).toEqual(['Notes/Plans', 'Notes/Trip']);
  expect(split.own.folders.map((folder) => folder.path)).toEqual(['Notes/Own']);
  const all = [...split.shared.notes, ...split.own.notes];
  expect(all).toHaveLength(notes.length);
  expect(new Set(all)).toEqual(new Set(notes));
  expect(new Set([...split.shared.folders, ...split.own.folders])).toEqual(new Set(folders));
});

it('never splits out a folder inside a shared folder', async () => {
  await listing([], [{ id: 'trip', path: 'Notes/Trip', shared: true }, { id: 'day', path: 'Notes/Trip/Day' }]);
  const split = splitShared([], [{ path: 'Notes/Trip/Day' }, { path: 'Notes/Trip' }]);
  expect(split.shared.folders.map((folder) => folder.path)).toEqual(['Notes/Trip']);
  expect(split.own.folders.map((folder) => folder.path)).toEqual(['Notes/Trip/Day']);
});

it('with nothing marked, leaves the input as it was and the section empty', async () => {
  await listing([{ id: 'a' }, { id: 'b' }], [{ id: 'own', path: 'Notes/Own' }]);
  const notes = [{ id: 'b' }, { id: 'a' }, { id: 'unlisted' }];
  const folders = [{ path: 'Notes/Own' }, { path: 'Notes/Other' }];
  const split = splitShared(notes, folders);
  expect(split.own.notes).toEqual(notes);
  expect(split.own.folders).toEqual(folders);
  expect(split.shared).toEqual({ notes: [], folders: [] });
});

it('with no bridge, everything stays in the tree', () => {
  const split = splitShared([{ id: 'a' }], [{ path: 'Notes/Own' }]);
  expect(split.own).toEqual({ notes: [{ id: 'a' }], folders: [{ path: 'Notes/Own' }] });
  expect(split.shared).toEqual({ notes: [], folders: [] });
});

it('is read by the notes panel through the hook its large render memo depends on', () => {
  const panel = readFileSync(new URL('../../../../vendor/moss/packages/desktop/src/renderer/panels/NotesListPanelContent.tsx', import.meta.url), 'utf8');
  expect(panel, 'the notes panel reads the split through useSharedSplit').toContain('const split = useSharedSplit(rootNotes, topLevelFolders);');
});
