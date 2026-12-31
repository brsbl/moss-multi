// Photos on their way to a Sheet are kept on the device until each lands; a page that went away mid-batch leaves the
// rest for the card, which goes on from the next empty cell after the last one that landed. One that landed is never
// offered again, two tabs can't both add them, a batch a live tab fills isn't offered, sign-out clears them, and a
// device that can't keep them uploads as before (docs/design/sheet-page.md, Kept photos).
// @p:note-8
import { $createTableNodeWithDimensions, type TableCellNode } from '@lexical/table';
import { $dfs } from '@lexical/utils';
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, type LexicalNode } from 'lexical';
import { $createImageNode, $isImageNode } from '@moss-desktop/renderer/editor/nodes/ImageNode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { discardKept, memoryLocks, sealerFor, useDeviceForTests, type Device, type Locks } from '../collab/unsent/device.ts';
import { registerLiveEditor } from '../history/restore-passage.ts';
import { AnnouncedRefusal } from '../refusal.ts';
import { holdSheetFill } from './fill.ts';
import { leftBatches, photosKept, usePhotoStoreForTests, dropLeft, type KeptPhoto, type NewPhoto, type PhotoStore } from './kept-photos.ts';
import { addKept, keptToOffer } from './kept-resume.ts';
import { leaveSheetNotes, SHEET_FILL_LEAVE, SHEET_FILL_LEAVE_KEPT } from './landing.ts';
import { $bodyCells, $sheetTables, markSheetEditor } from './table.ts';

const server = vi.hoisted(() => ({ upload: null as null | ((name: string, file: File, signal?: AbortSignal) => Promise<string>) }));
vi.mock('@moss-desktop/renderer/api/electron', () => ({
  imagesApi: { save: { invoke: async (input: { filename: string; file: File; signal?: AbortSignal }) => ({ relativePath: await server.upload!(input.filename, input.file, input.signal) }) } },
}));

/** The device's store, kept as IndexedDB keeps it: copies, so a page's rows are its own. */
class MemoryPhotos implements PhotoStore {
  rows = new Map<number, KeptPhoto>();
  next = 1;
  full = false;
  async add(rows: NewPhoto[]) {
    if (this.full) throw new DOMException('No room.', 'QuotaExceededError');
    return rows.map((row) => {
      const key = this.next++;
      this.rows.set(key, structuredClone({ ...row, key }));
      return key;
    });
  }
  async put(rows: KeptPhoto[]) { for (const row of rows) if (this.rows.has(row.key)) this.rows.set(row.key, structuredClone(row)); }
  async remove(keys: number[]) { for (const key of keys) this.rows.delete(key); }
  async list(account: string, doc?: string) {
    return [...this.rows.values()].filter((row) => row.account === account && (doc === undefined || row.doc === doc)).map((row) => structuredClone(row));
  }
}

/** A page of the app: its locks go, and nothing it started finishes, once it goes away. */
class Page {
  alive = true;
  readonly held = new Set<() => void>();
  readonly locks: Locks;
  readonly store: PhotoStore;
  constructor(base: Locks, store: MemoryPhotos) {
    const never = () => new Promise<never>(() => {});
    this.locks = {
      ...base,
      hold: async (name) => {
        const release = await base.hold(name);
        this.held.add(release);
        return () => { this.held.delete(release); release(); };
      },
    };
    const gate = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => (...args: A): Promise<R> => (this.alive ? run(...args) : never());
    this.store = { add: gate((rows) => store.add(rows)), put: gate((rows) => store.put(rows)), remove: gate((keys) => store.remove(keys)), list: gate((account, doc) => store.list(account, doc)) };
  }
  gone() {
    this.alive = false;
    for (const release of [...this.held]) release();
    this.held.clear();
  }
}

const TITLES = ['Picture', 'Notes'];
const DOC = 'n';
const settle = async () => { for (let turn = 0; turn < 12; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const fakeSealer: Pick<Device, 'seal' | 'open'> = { seal: async (data) => ({ iv: new Uint8Array(0), data }), open: async (sealed) => sealed.data };

function board(rows: number) {
  const editor = createConverterEditor();
  editor.update(() => {
    $getRoot().append($createParagraphNode().append($createTextNode('Intro')));
    const table = $createTableNodeWithDimensions(rows + 1, TITLES.length, { rows: true, columns: false });
    TITLES.forEach((title, c) => {
      const cell = (table.getChildAtIndex(0) as unknown as { getChildAtIndex(i: number): TableCellNode }).getChildAtIndex(c);
      cell.clear();
      cell.append($createParagraphNode().append($createTextNode(title)));
    });
    $getRoot().append(table);
  }, { discrete: true });
  markSheetEditor(editor, true);
  return editor;
}

const nameOf = (node: LexicalNode): string | null => ($isImageNode(node) ? (node.exportJSON() as { altText?: string }).altText ?? '' : null);
/** The photos the note shows, by name, in reading order. */
const photosIn = (editor: ReturnType<typeof createConverterEditor>): string[] => editor.getEditorState().read(() =>
  $dfs().flatMap(({ node }) => nameOf(node) ?? []));
const textOf = (node: LexicalNode): string => nameOf(node) ?? ($isElementNode(node) ? node.getChildren().map(textOf).join('') : node.getTextContent());
const cellsOf = (editor: ReturnType<typeof createConverterEditor>): string[] => editor.getEditorState().read(() =>
  $bodyCells($sheetTables()[0]!).map(textOf));
const photo = (path: string, name: string) => $createImageNode(path, name);
const cellKey = (editor: ReturnType<typeof createConverterEditor>, index: number) =>
  editor.getEditorState().read(() => $bodyCells($sheetTables()[0]!)[index]!.getKey());

/** The world of one note on one device: its pages, the server's uploads still on their way, the device's store. */
class World {
  readonly base = memoryLocks();
  readonly store = new MemoryPhotos();
  readonly editor: ReturnType<typeof createConverterEditor>;
  page!: Page;
  paths = 0;
  pending: { page: Page; name: string; resolve: (path: string) => void; reject: (error: unknown) => void }[] = [];
  constructor(rows = 3, readonly sealer = fakeSealer) {
    this.editor = board(rows);
    registerLiveEditor(DOC, this.editor);
    server.upload = (name, _file, signal) => new Promise<string>((resolve, reject) => {
      const page = this.page;
      const entry = { page, name, resolve, reject };
      this.pending.push(entry);
      signal?.addEventListener('abort', () => {
        this.pending = this.pending.filter((other) => other !== entry);
        reject(new DOMException('Stopped.', 'AbortError'));
      });
    });
    this.open();
  }
  /** A new page of the app on this device: a reload, or the note opened again. */
  open() {
    this.page = new Page(this.base, this.store);
    useDeviceForTests({ account: 'ana', store: null, locks: this.page.locks, framed: false, journal: null, ...this.sealer } as unknown as Device);
    usePhotoStoreForTests(this.page.store);
  }
  /** The page goes away mid-batch: a thread opened in bb, the tab closed, a crash. */
  reload() {
    this.page.gone();
    this.pending = this.pending.filter((entry) => entry.page !== this.page);
    this.open();
  }
  /** One upload on its way ends: landed on the server at a new path, or refused. */
  finish(at = 0, refused = false) {
    const [entry] = this.pending.splice(at, 1);
    if (!entry) return null;
    if (refused) entry.reject(new AnnouncedRefusal('That file is too large to upload.'));
    else entry.resolve('assets/p' + ++this.paths + '.jpg');
    return entry.name;
  }
  /** Photos dropped on the body cell at `index`, as MediaDropPlugin's seam sends them; the fill, once it is held. */
  drop(index: number, names: string[]): Promise<void> {
    const fill = holdSheetFill(this.editor, cellKey(this.editor, index), { noteId: DOC });
    if (!fill) return Promise.resolve();
    const files = names.map((name) => new File([name], name, { type: 'image/jpeg' }));
    return (async () => {
      await fill.keep(files);
      for (const file of files) {
        if (fill.signal.aborted) break;
        try {
          const path = await server.upload!(file.name, file, fill.signal);
          fill.place(() => photo(path, file.name), path);
        } catch (error) {
          fill.fail(file.name, error);
        }
      }
      fill.release();
    })();
  }
}

beforeEach(() => vi.stubGlobal('window', { confirm: () => true, addEventListener: () => {}, removeEventListener: () => {} }));
afterEach(() => {
  vi.unstubAllGlobals();
  usePhotoStoreForTests(null);
  useDeviceForTests(null);
});

describe('photos kept on the device until they land @p:note-8', () => {
  it('kept before the first upload starts, sealed; gone once all have landed', async () => {
    const world = new World(3, sealerFor(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])));
    const dropped = world.drop(0, ['a.jpg', 'b.jpg']);
    await settle();
    const kept = [...world.store.rows.values()];
    expect(kept.map((row) => row.name)).toEqual(['a.jpg', 'b.jpg']);
    expect(new TextDecoder().decode(kept[0]!.sealed!.data), 'sealed, not the bytes').not.toBe('a.jpg');
    expect(await keptToOffer(DOC), 'a batch a live page fills is not offered').toBe(0);
    world.finish();
    await settle();
    world.finish();
    await dropped;
    await settle();
    expect(cellsOf(world.editor).slice(0, 2)).toEqual(['a.jpg', 'b.jpg']);
    expect(world.store.rows.size).toBe(0);
  });

  it('a page gone mid-batch: the card offers the rest, and Add them goes on after the last that landed', async () => {
    const world = new World(3);
    void world.drop(1, ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    await settle();
    world.finish();
    await settle();
    world.reload();
    expect(await keptToOffer(DOC)).toBe(3);
    // She wrote in the cell after it meanwhile: it is passed over.
    world.editor.update(() => { $bodyCells($sheetTables()[0]!)[2]!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('words')); }, { discrete: true });
    const adding = addKept(DOC);
    for (let n = 0; n < 3; n += 1) {
      await vi.waitFor(() => expect(world.pending).toHaveLength(1));
      world.finish();
    }
    expect(await adding).toBe(true);
    await settle();
    expect(cellsOf(world.editor)).toEqual(['', 'a.jpg', 'words', 'b.jpg', 'c.jpg', 'd.jpg']);
    expect(await keptToOffer(DOC)).toBe(0);
    expect(world.store.rows.size).toBe(0);
  });

  it('one that landed before its row was cleared is not offered again; one uploaded but not landed is not sent again', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await settle();
    const [a, b] = [...world.store.rows.values()];
    // a landed, but the page went before its row said so; b was uploaded, its path kept, and the page went.
    world.editor.update(() => { $bodyCells($sheetTables()[0]!)[0]!.append(photo('assets/a.jpg', 'a.jpg')); }, { discrete: true });
    world.store.rows.set(a!.key, { ...a!, path: 'assets/a.jpg' });
    world.store.rows.set(b!.key, { ...b!, path: 'assets/b.jpg' });
    world.reload();
    expect(await keptToOffer(DOC)).toBe(1);
    expect(await addKept(DOC)).toBe(true);
    await settle();
    expect(world.pending, 'b is not uploaded again').toHaveLength(0);
    expect(cellsOf(world.editor).slice(0, 2)).toEqual(['a.jpg', 'b.jpg']);
  });

  it('two tabs adding at once: each photo goes in once', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await settle();
    world.reload();
    const both = Promise.all([addKept(DOC), addKept(DOC)]);
    await settle();
    while (world.finish()) await settle();
    expect((await both).filter(Boolean)).toHaveLength(1);
    expect(photosIn(world.editor)).toEqual(['a.jpg', 'b.jpg']);
  });

  it('with its table gone, they go at the note\'s end; Dismiss lets them go', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg', 'c.jpg']);
    await settle();
    world.reload();
    world.editor.update(() => $sheetTables()[0]!.remove(), { discrete: true });
    const adding = addKept(DOC);
    await settle();
    world.finish();
    await settle();
    world.reload();
    expect(photosIn(world.editor)).toEqual(['a.jpg']);
    await dropLeft(DOC);
    expect(await keptToOffer(DOC)).toBe(0);
    void adding;
  });

  it('a device with no room uploads as before, and leaving asks with today\'s words', async () => {
    const world = new World(3);
    world.store.full = true;
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm, addEventListener: () => {}, removeEventListener: () => {} });
    const dropped = world.drop(0, ['a.jpg']);
    await settle();
    expect(world.store.rows.size).toBe(0);
    leaveSheetNotes(DOC);
    expect(confirm).toHaveBeenLastCalledWith(SHEET_FILL_LEAVE);
    world.finish();
    await dropped;
    expect(photosIn(world.editor)).toEqual(['a.jpg']);
  });

  it('kept, leaving says they will be offered; sign-out asks, then clears them', async () => {
    const world = new World(3);
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm, addEventListener: () => {}, removeEventListener: () => {} });
    void world.drop(0, ['a.jpg']);
    await settle();
    leaveSheetNotes(DOC);
    expect(confirm).toHaveBeenLastCalledWith(SHEET_FILL_LEAVE_KEPT);
    world.reload();
    expect(await photosKept()).toBe(true);
    await discardKept();
    expect(world.store.rows.size).toBe(0);
    expect(await keptToOffer(DOC)).toBe(0);
  });
});

/** mulberry32: the same mix for the same seed. */
function random(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('a random mix: every photo is in the note once, or offered, or she let it go @p:note-8', () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    it('seed ' + seed, async () => {
      const roll = random(seed);
      const pick = <T>(items: T[]) => items[Math.floor(roll() * items.length)]!;
      const world = new World(2 + Math.floor(roll() * 4));
      /** Photos she let go, or that could not be kept or were refused: not owed. */
      const letGo = new Set<string>();
      let named = 0;
      const trace: string[] = [];
      const say = (what: string) => trace.push(what + ' | note: ' + photosIn(world.editor).join(',') + ' | kept: ' + [...world.store.rows.values()].map((row) => row.name + (row.landed ? '+' : '') + (row.path ? '@' : '')).join(','));
      const unkept = async (names: string[]) => {
        await settle();
        const kept = new Set([...world.store.rows.values()].map((row) => row.name));
        for (const name of names) if (!kept.has(name)) letGo.add(name);
      };
      for (let step = 0; step < 30; step += 1) {
        const move = roll();
        const hasTable = world.editor.getEditorState().read(() => $sheetTables().length > 0);
        if (move < 0.18 && hasTable) {
          const names = Array.from({ length: 1 + Math.floor(roll() * 5) }, () => 'ph' + ++named);
          const cells = world.editor.getEditorState().read(() => $bodyCells($sheetTables()[0]!).length);
          void world.drop(Math.floor(roll() * cells), names);
          await unkept(names);
          say('drop ' + names.join(','));
        } else if (move < 0.5) {
          const refused = roll() < 0.1;
          const name = world.finish(Math.floor(roll() * world.pending.length), refused);
          if (name && refused) letGo.add(name);
          say('finish ' + name + (refused ? ' refused' : ''));
        } else if (move < 0.62) {
          world.reload();
          say('reload');
        } else if (move < 0.7) {
          if ((await keptToOffer(DOC)) > 0) void (roll() < 0.5 ? addKept(DOC) : Promise.all([addKept(DOC), addKept(DOC)]));
          say('add');
        } else if (move < 0.75) {
          // Undo: she takes back a photo that landed.
          const landed = world.editor.getEditorState().read(() => $dfs().filter(({ node }) => $isImageNode(node)).map(({ node }) => node.getKey()));
          if (landed.length) {
            const key = pick(landed);
            world.editor.update(() => {
              const node = $dfs().find(({ node: found }) => found.getKey() === key)!.node;
              letGo.add(nameOf(node)!);
              node.remove();
            }, { discrete: true });
            say('undo');
          }
        } else if (move < 0.78 && hasTable) {
          // She deletes the table: the photos in it go with it.
          const before = new Set(photosIn(world.editor));
          world.editor.update(() => $sheetTables()[0]!.remove(), { discrete: true });
          for (const name of before) if (!photosIn(world.editor).includes(name)) letGo.add(name);
          say('table removed');
        } else if (move < 0.82) {
          // Leave anyway: the page stays, the note's photos stop.
          leaveSheetNotes(DOC);
          say('leave');
        } else if (move < 0.86) {
          const offered = (await leftBatches(DOC)).flat().filter((row) => !row.landed).map((row) => row.name);
          await dropLeft(DOC);
          for (const name of offered) letGo.add(name);
          say('dismiss');
        } else if (move < 0.88) {
          // Sign out, and back in on a new page: what this device kept goes.
          for (const row of world.store.rows.values()) letGo.add(row.name);
          await discardKept();
          for (const entry of world.pending) letGo.add(entry.name);
          world.reload();
          say('sign out');
        } else if (move < 0.93) {
          world.store.full = !world.store.full;
          say('full ' + world.store.full);
        }
        await settle();
      }
      // The end: her uploads finish, she comes back to the note, and adds what is offered until nothing is.
      world.store.full = false;
      for (let round = 0; round < 40 && world.pending.length; round += 1) {
        world.finish();
        await settle();
      }
      for (let round = 0; round < 10; round += 1) {
        world.reload();
        if ((await keptToOffer(DOC)) === 0) break;
        const adding = addKept(DOC);
        await settle();
        while (world.finish()) await settle();
        await adding;
        await settle();
      }
      world.reload();
      say('end');
      expect(await keptToOffer(DOC), 'nothing left to offer').toBe(0);
      const shown = photosIn(world.editor);
      expect(shown.length, 'none twice: ' + shown.join(' ')).toBe(new Set(shown).size);
      const owed = Array.from({ length: named }, (_, at) => 'ph' + (at + 1)).filter((name) => !letGo.has(name));
      expect(owed.filter((name) => !shown.includes(name)), 'every photo owed is in the note\n' + trace.join('\n')).toEqual([]);
    });
  }
});
