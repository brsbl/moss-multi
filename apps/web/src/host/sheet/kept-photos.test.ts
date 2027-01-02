// Photos on their way to a Sheet are kept on the device until each lands; a page that went away mid-batch leaves the
// rest for the card, which goes on from the next empty cell after the last one that landed. One that landed is never
// offered again, one tab at a time owns a note's photos, sign-out clears them, and a device that can't keep them
// uploads as before (docs/design/sheet-page.md, Kept photos).
// @p:note-8
import { $createTableNodeWithDimensions, $findTableNode, type TableCellNode } from '@lexical/table';
import { $dfs } from '@lexical/utils';
import { $createParagraphNode, $createTextNode, $getRoot, $isElementNode, type LexicalNode } from 'lexical';
import { $createImageNode, $isImageNode } from '@moss-desktop/renderer/editor/nodes/ImageNode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConverterEditor } from '@moss-multi/sync/converter';
import { publishBinding } from '../collab/binding-registry.ts';
import { memoryLocks, sealerFor, type Device, type Locks } from '../collab/unsent/device.ts';
import type { Sealed } from '../collab/unsent/store.ts';
import { AnnouncedRefusal } from '../refusal.ts';
import { holdSheetFill } from './fill.ts';
import { createPhotos, isVideo, KEPT_DAYS, openPhotoStore, unsavedHere, WAIT_MS, type NewRecord, type PhotoRecord, type PhotoStore, type Photos } from './kept-photos.ts';
import { addKept, keptToOffer, type KeptDeps, keptWords } from './kept-resume.ts';
import { leaveSheetNotes, SHEET_FILL_LEAVE, SHEET_FILL_LEAVE_KEPT } from './landing.ts';
import { $bodyCells, $sheetTables, markSheetEditor } from './table.ts';

vi.mock('@moss-desktop/renderer/api/electron', () => ({ imagesApi: { save: { invoke: async () => ({ relativePath: '' }) } } }));

/** The device's store, kept as IndexedDB keeps it: copies. It can be full, slow (each page's writes), or fail its next write. */
class MemoryPhotos implements PhotoStore {
  records = new Map<number, PhotoRecord>();
  kept = new Map<number, Sealed>();
  next = 1;
  full = false;
  failNext = false;
  delay = 0;
  /** Bytes read back from the store, records and photos. */
  read = 0;
  private async writing() {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('The write failed.');
    }
  }
  async add(records: NewRecord[]) {
    await this.writing();
    return records.map((record) => {
      const key = this.next++;
      this.records.set(key, structuredClone({ ...record, key }));
      return key;
    });
  }
  async put(record: PhotoRecord) {
    await this.writing();
    const found = this.records.get(record.key);
    if (!found) return;
    const { unsaved, ...rest } = record;
    this.records.set(record.key, structuredClone(unsaved && found.unsaved ? record : rest));
    if (record.landed) this.kept.delete(record.key);
  }
  async hold(key: number, bytes: Sealed) {
    if (this.full) throw new DOMException('No room.', 'QuotaExceededError');
    await this.writing();
    const found = this.records.get(key);
    if (!found || found.landed) return false;
    delete found.unsaved;
    this.kept.set(key, structuredClone(bytes));
    return true;
  }
  async bytes(key: number) {
    const bytes = this.kept.get(key);
    this.read += bytes?.data.byteLength ?? 0;
    return bytes ? structuredClone(bytes) : null;
  }
  async drop(keys: number[]) {
    await this.writing();
    for (const key of keys) {
      this.records.delete(key);
      this.kept.delete(key);
    }
  }
  async list(account?: string, doc?: string) {
    const rows = [...this.records.values()].filter((row) => (account === undefined || row.account === account) && (doc === undefined || row.doc === doc));
    for (const row of rows) this.read += row.info.data.byteLength;
    return rows.map((row) => structuredClone(row));
  }
}

const DOC = 'n';
const settle = async (turns = 12) => { for (let turn = 0; turn < turns; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const fakeSealer: Pick<Device, 'seal' | 'open'> = { seal: async (data) => ({ iv: new Uint8Array(0), data }), open: async (sealed) => sealed.data };
type Editor = ReturnType<typeof createConverterEditor>;

function addBoard(editor: Editor, rows: number) {
  editor.update(() => {
    const table = $createTableNodeWithDimensions(rows + 1, 2, { rows: true, columns: false });
    ['Picture', 'Notes'].forEach((title, c) => {
      const cell = (table.getChildAtIndex(0) as unknown as { getChildAtIndex(i: number): TableCellNode }).getChildAtIndex(c);
      cell.clear();
      cell.append($createParagraphNode().append($createTextNode(title)));
    });
    $getRoot().append(table);
  }, { discrete: true });
}

function board(rows: number): Editor {
  const editor = createConverterEditor();
  editor.update(() => void $getRoot().append($createParagraphNode().append($createTextNode('Intro'))), { discrete: true });
  addBoard(editor, rows);
  markSheetEditor(editor, true);
  // Each table's lasting identity, as the Yjs binding gives it.
  publishBinding(editor, { collabNodeMap: { get: (key: string) => ({ getSharedType: () => ({ _item: { id: { client: 0, clock: Number(key) } } }) }) } } as never);
  return editor;
}

const nameOf = (node: LexicalNode): string | null => ($isImageNode(node) ? (node.exportJSON() as { altText?: string }).altText ?? '' : null);
/** The photos the note shows, by name, in reading order. */
const photosIn = (editor: Editor): string[] => editor.getEditorState().read(() => $dfs().flatMap(({ node }) => nameOf(node) ?? []));
/** Each photo in a table, with that table's key. */
const tablesOf = (editor: Editor): Map<string, string> => editor.getEditorState().read(() => new Map($dfs().flatMap(({ node }) => {
  const name = nameOf(node);
  const table = name === null ? null : $findTableNode(node);
  return name !== null && table ? [[name, table.getKey()] as const] : [];
})));
const textOf = (node: LexicalNode): string => nameOf(node) ?? ($isElementNode(node) ? node.getChildren().map(textOf).join('') : node.getTextContent());
const cellsOf = (editor: Editor): string[] => editor.getEditorState().read(() => $bodyCells($sheetTables()[0]!).map(textOf));
const tableKey = (editor: Editor) => editor.getEditorState().read(() => $sheetTables()[0]?.getKey() ?? null);
const cellKey = (editor: Editor, index: number) => editor.getEditorState().read(() => $bodyCells($sheetTables()[0]!)[index]!.getKey());

/** A page of the app: its locks go, and nothing it started finishes, once it goes away. */
class Page {
  alive = true;
  readonly held = new Set<() => void>();
  readonly store: PhotoStore;
  readonly photos: Photos;
  readonly deps: KeptDeps;
  constructor(readonly world: World) {
    const never = () => new Promise<never>(() => {});
    const track = async (got: Promise<(() => void) | null>) => {
      const release = await got;
      if (!release) return null;
      // A page that went away takes no lock: what it was waiting for never runs.
      if (!this.alive) {
        release();
        return never();
      }
      this.held.add(release);
      return () => { this.held.delete(release); release(); };
    };
    const base = world.base;
    const locks: Locks = { ...base, hold: async (name) => (await track(base.hold(name)))!, tryHold: (name) => track(base.tryHold(name)) };
    const gate = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => (...args: A): Promise<R> => (this.alive ? run(...args) : never());
    // A write still on its way when the page goes is lost, as a transaction that never committed.
    const slow = <A extends unknown[], R>(run: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
      for (let turn = 0; turn < world.store.delay && this.alive; turn += 1) await settle(1);
      return gate(run)(...args);
    };
    const s = world.store;
    this.store = {
      add: slow((records) => s.add(records)), put: slow((record) => s.put(record)), hold: slow((key, bytes) => s.hold(key, bytes)), bytes: gate((key) => s.bytes(key)), drop: slow((keys) => s.drop(keys)), list: gate((account, doc) => s.list(account, doc)),
    };
    const device = { account: 'ana', locks, ...world.sealer } as unknown as Device;
    this.photos = createPhotos(async () => ({ device, store: this.store }));
    this.deps = { photos: this.photos, ready: async () => (this.alive ? world.editor : null), upload: (file, _doc, signal) => world.upload(this, file.name, signal) };
  }
  gone() {
    this.alive = false;
    for (const release of [...this.held]) release();
    this.held.clear();
  }
}

/** The world of one note on one device: its pages, the server's uploads still on their way, the device's store. */
class World {
  readonly base = memoryLocks();
  readonly store = new MemoryPhotos();
  readonly editor: Editor;
  page: Page;
  paths = 0;
  pending: { page: Page; name: string; resolve: (path: string) => void; reject: (error: unknown) => void }[] = [];
  constructor(rows = 3, readonly sealer = fakeSealer) {
    this.editor = board(rows);
    this.page = new Page(this);
  }
  upload(page: Page, name: string, signal?: AbortSignal): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const entry = { page, name, resolve, reject };
      this.pending.push(entry);
      signal?.addEventListener('abort', () => {
        this.pending = this.pending.filter((other) => other !== entry);
        reject(new DOMException('Stopped.', 'AbortError'));
      });
    });
  }
  /** A new page of the app on this device: a reload, or the note opened again. Its card looks at once. */
  async reload() {
    this.close(this.page);
    this.page = new Page(this);
    await keptToOffer(DOC, this.page.deps);
  }
  close(page: Page) {
    page.gone();
    this.pending = this.pending.filter((entry) => entry.page !== page);
  }
  /** One upload on its way ends: landed on the server at a new path, refused for good, or lost to the network. */
  finish(at = 0, how: 'ok' | 'refused' | 'offline' | 'full' = 'ok') {
    const [entry] = this.pending.splice(at, 1);
    if (!entry) return null;
    if (how === 'refused') entry.reject(Object.assign(new AnnouncedRefusal('Images can be at most 10 MB.'), { status: 413, code: 'too-large' }));
    else if (how === 'full') entry.reject(Object.assign(new AnnouncedRefusal('This vault’s media storage is full.'), { status: 413, code: 'over-quota' }));
    else if (how === 'offline') entry.reject(new AnnouncedRefusal('Couldn’t upload. Check your connection.'));
    else entry.resolve('assets/p' + ++this.paths + '.jpg');
    return entry.name;
  }
  /** Photos dropped on the body cell at `index`, as MediaDropPlugin's seam sends them. */
  drop(index: number, files: (string | File)[], page = this.page): Promise<void> {
    const fill = holdSheetFill(this.editor, cellKey(this.editor, index), { noteId: DOC, photos: page.photos });
    if (!fill) return Promise.resolve();
    const all = files.map((file) => (typeof file === 'string' ? new File([file], file, { type: 'image/jpeg' }) : file));
    return (async () => {
      await fill.keep(all);
      for (const file of all) {
        if (fill.signal.aborted) break;
        try {
          const path = await this.upload(page, file.name, fill.signal);
          fill.place(() => $createImageNode(path, file.name), path);
        } catch (error) {
          fill.fail(file.name, error);
        }
      }
      await fill.release();
    })();
  }
  /** Every upload finishes, the ones still to be asked for too. */
  async finishAll() {
    for (let round = 0, idle = 0; round < 400 && idle < 3; round += 1) {
      idle = this.finish() ? 0 : idle + 1;
      await settle();
    }
  }
  offered = async (page = this.page) => (await keptToOffer(DOC, page.deps))?.map((row) => row.name) ?? [];
}

beforeEach(() => vi.stubGlobal('window', { confirm: () => true, addEventListener: () => {}, removeEventListener: () => {} }));
afterEach(() => {
  // Whatever a test left on its way stops.
  vi.stubGlobal('window', { confirm: () => true, addEventListener: () => {}, removeEventListener: () => {} });
  leaveSheetNotes(DOC);
  vi.unstubAllGlobals();
});

describe('photos kept on the device until they land @p:note-8', () => {
  it('kept one at a time, sealed, the first before its upload starts; listing reads no photo; gone once all landed', async () => {
    const world = new World(3, sealerFor(await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])));
    world.store.delay = 3;
    const dropped = world.drop(0, ['a.jpg', 'b.jpg']);
    await settle(2);
    expect(world.pending, 'no upload before the first is kept').toHaveLength(0);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    await settle(20);
    const [a] = world.store.kept.values();
    expect(new TextDecoder().decode(a!.data), 'sealed, not the bytes').not.toBe('a.jpg');
    world.store.read = 0;
    expect(await world.offered(), 'a batch a live page fills is not offered').toEqual([]);
    expect(world.store.read, 'only the small records are read').toBeLessThan(400);
    world.finish();
    await settle(20);
    world.finish();
    await dropped;
    expect(cellsOf(world.editor).slice(0, 2)).toEqual(['a.jpg', 'b.jpg']);
    expect(world.store.records.size).toBe(0);
  });

  it('a page gone mid-batch: the card offers the rest, and Add them goes on after the last that landed', async () => {
    const world = new World(3);
    void world.drop(1, ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    await settle();
    world.finish();
    await settle();
    await world.reload();
    expect(await world.offered()).toEqual(['b.jpg', 'c.jpg', 'd.jpg']);
    // She wrote in the cell after it meanwhile: it is passed over.
    world.editor.update(() => { $bodyCells($sheetTables()[0]!)[2]!.getFirstChildOrThrow<ReturnType<typeof $createParagraphNode>>().append($createTextNode('words')); }, { discrete: true });
    const adding = addKept(DOC, world.page.deps);
    for (let n = 0; n < 3; n += 1) {
      await vi.waitFor(() => expect(world.pending).toHaveLength(1));
      world.finish();
    }
    await adding;
    expect(cellsOf(world.editor)).toEqual(['', 'a.jpg', 'words', 'b.jpg', 'c.jpg', 'd.jpg']);
    expect(await world.offered()).toEqual([]);
    expect(world.store.records.size).toBe(0);
  });

  it('one that landed before its record said so is saved as landed and never offered, even once she removes it; one uploaded is not sent again', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await settle();
    const [a, b] = [...world.store.records.values()];
    const path = async (record: PhotoRecord, at: string) => {
      const info = JSON.parse(new TextDecoder().decode(record.info.data)) as object;
      world.store.records.set(record.key, { ...record, info: { iv: new Uint8Array(0), data: new TextEncoder().encode(JSON.stringify({ ...info, path: at })) } });
    };
    // a landed, but the page went before its record said so; b was uploaded, its path kept, and the page went.
    world.editor.update(() => { $bodyCells($sheetTables()[0]!)[0]!.append($createImageNode('assets/a.jpg', 'a.jpg')); }, { discrete: true });
    await path(a!, 'assets/a.jpg');
    await path(b!, 'assets/b.jpg');
    await world.reload();
    expect(world.store.records.get(a!.key)?.landed, 'saved as landed on opening').toBe(true);
    expect(world.store.kept.has(a!.key), 'its bytes go').toBe(false);
    world.editor.update(() => $dfs().find(({ node }) => nameOf(node) === 'a.jpg')!.node.remove(), { discrete: true });
    expect(await world.offered()).toEqual(['b.jpg']);
    await addKept(DOC, world.page.deps);
    expect(world.pending, 'b is not uploaded again').toHaveLength(0);
    expect(photosIn(world.editor)).toEqual(['b.jpg']);
  });

  it('a photo goes into the note only once its path is kept: a page gone between them neither loses it nor adds it twice', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    await settle();
    world.store.delay = 3;
    world.finish();
    await settle(1);
    world.store.delay = 0;
    await world.reload();
    expect(await world.offered()).toEqual(['a.jpg', 'b.jpg']);
    const adding = addKept(DOC, world.page.deps);
    await world.finishAll();
    await adding;
    expect(photosIn(world.editor)).toEqual(['a.jpg', 'b.jpg']);
  });

  it('two tabs adding at once: each photo goes in once', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await settle();
    await world.reload();
    const other = new Page(world);
    const both = Promise.all([addKept(DOC, world.page.deps), addKept(DOC, other.deps)]);
    await settle();
    expect(await world.offered(other), 'the other tab offers none while one owns them').toEqual([]);
    while (world.finish()) await settle();
    await both;
    expect(photosIn(world.editor)).toEqual(['a.jpg', 'b.jpg']);
  });

  it('Dismiss in one tab while the other adds: it lets go only what its card showed', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg']);
    await settle();
    await world.reload();
    void world.drop(1, ['b.jpg']);
    await settle();
    await world.reload();
    const other = new Page(world);
    const shown = (await keptToOffer(DOC, other.deps))!;
    expect(shown.map((row) => row.name)).toEqual(['a.jpg', 'b.jpg']);
    void world.drop(2, ['c.jpg'], other);
    await settle();
    await other.photos.dismiss(DOC, shown.filter((row) => row.name === 'a.jpg').map((row) => row.key));
    world.close(other);
    expect(await world.offered()).toEqual(['b.jpg', 'c.jpg']);
  });

  it('with its board gone, they go at the note\'s end, never into another table', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await settle();
    await world.reload();
    world.editor.update(() => $sheetTables()[0]!.remove(), { discrete: true });
    addBoard(world.editor, 3);
    const adding = addKept(DOC, world.page.deps);
    await settle();
    await world.finishAll();
    await adding;
    expect(photosIn(world.editor)).toEqual(['a.jpg', 'b.jpg']);
    expect(tablesOf(world.editor).size, 'none in the new board').toBe(0);
  });

  it('offline during Add them: it stops, and the card offers them again; refused for good, it goes', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg', 'c.jpg']);
    await settle();
    await world.reload();
    const adding = addKept(DOC, world.page.deps);
    await settle();
    world.finish(0, 'refused');
    await settle();
    world.finish(0, 'offline');
    await adding;
    expect(world.pending, 'stopped: c is not tried').toHaveLength(0);
    expect(await world.offered()).toEqual(['b.jpg', 'c.jpg']);
  });

  it('leaving during the first of two batches stops both, and both are still offered', async () => {
    const world = new World(4);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await settle();
    await world.reload();
    void world.drop(2, ['c.jpg']);
    await settle();
    await world.reload();
    const adding = addKept(DOC, world.page.deps);
    await settle();
    world.finish();
    await settle();
    leaveSheetNotes(DOC);
    await adding;
    expect(world.pending).toHaveLength(0);
    expect(photosIn(world.editor)).toEqual(['a.jpg']);
    expect(await world.offered()).toEqual(['b.jpg', 'c.jpg']);
  });

  it('a device with no room, or a file over the upload limit: uploads as before, and leaving asks with today\'s words', async () => {
    const world = new World(3);
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm, addEventListener: () => {}, removeEventListener: () => {} });
    const big = Object.defineProperty(new File(['x'], 'big.jpg', { type: 'image/jpeg' }), 'size', { value: 11_000_000 });
    const dropped = world.drop(0, ['a.jpg', big]);
    await settle();
    expect([...world.store.records.values()].map((record) => record.unsaved === true), 'the big one only named').toEqual([false, true]);
    leaveSheetNotes(DOC);
    expect(confirm).toHaveBeenLastCalledWith(SHEET_FILL_LEAVE);
    await world.finishAll();
    await dropped;
    world.store.full = true;
    void world.drop(2, ['b.jpg']);
    await settle();
    leaveSheetNotes(DOC);
    expect(confirm).toHaveBeenLastCalledWith(SHEET_FILL_LEAVE);
    expect(photosIn(world.editor)).toEqual(['a.jpg', 'big.jpg']);
  });

  it('kept, leaving says they will be offered; sign-out asks, waits for the save under way, then clears them', async () => {
    const world = new World(3);
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm, addEventListener: () => {}, removeEventListener: () => {} });
    void world.drop(0, ['a.jpg']);
    await settle();
    leaveSheetNotes(DOC);
    expect(confirm).toHaveBeenLastCalledWith(SHEET_FILL_LEAVE_KEPT);
    await world.reload();
    expect(await world.page.photos.kept('ana')).toBe(true);
    world.store.delay = 4;
    void world.drop(1, ['b.jpg', 'c.jpg']);
    await settle(2);
    await world.page.photos.clear('ana');
    await settle(30);
    expect(world.store.records.size, 'nothing kept after sign-out').toBe(0);
    expect(await world.page.photos.kept('ana')).toBe(false);
  });

  it('a .mov with no type is a video; kept photos go after ' + KEPT_DAYS + ' days', async () => {
    expect(isVideo('clip.mov', '')).toBe(true);
    expect(isVideo('a.jpg', '')).toBe(false);
    const world = new World(3);
    void world.drop(0, ['a.jpg']);
    await settle();
    for (const record of world.store.records.values()) record.at -= (KEPT_DAYS + 1) * 86_400_000;
    await world.reload();
    expect(world.store.records.size).toBe(0);
  });

  it('50 photos: each read back once at most, and one held at a time', async () => {
    const SIZE = 100_000;
    let holding = 0;
    let peak = 0;
    class Counted extends File {
      override async arrayBuffer() {
        holding += this.size;
        peak = Math.max(peak, holding);
        return super.arrayBuffer();
      }
    }
    const world = new World(50);
    const hold = world.store.hold.bind(world.store);
    world.store.hold = async (key, bytes) => {
      holding -= bytes.data.byteLength;
      return hold(key, bytes);
    };
    const files = Array.from({ length: 50 }, (_, at) => new Counted([new Uint8Array(SIZE)], 'p' + at + '.jpg', { type: 'image/jpeg' }));
    world.store.read = 0;
    const dropped = world.drop(0, files);
    await settle(30);
    world.finish();
    await settle(30);
    await world.reload();
    const keptPeak = peak;
    const dropRead = world.store.read;
    world.store.read = 0;
    const adding = addKept(DOC, world.page.deps);
    await world.finishAll();
    await adding;
    void dropped;
    expect(photosIn(world.editor)).toHaveLength(50);
    const batch = 50 * SIZE;
    console.log('50 photos: kept, read back ' + (dropRead / batch).toFixed(2) + '× the batch, at most ' + keptPeak / SIZE + ' held; Add them read back ' + (world.store.read / batch).toFixed(2) + '×');
    expect(keptPeak).toBe(SIZE);
    expect(dropRead / batch).toBeLessThan(0.05);
    expect(world.store.read / batch).toBeLessThan(1.05);
  });
});

/** Enough of IndexedDB for the photo store, and a phone's sleep: the connection it held stops working. */
function smallIndexedDB() {
  const stores = { records: new Map<number, PhotoRecord>(), bytes: new Map<number, unknown>() };
  let next = 1;
  const state = { opens: 0, writes: 0, asleep: null as { closed: boolean } | null };
  const ask = <T>(run: () => T) => {
    const request = {} as { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void };
    queueMicrotask(() => {
      try {
        request.result = run();
        request.onsuccess?.();
      } catch (error) {
        request.error = error;
        request.onerror?.();
      }
    });
    return request;
  };
  const store = (name: 'records' | 'bytes') => {
    const map = stores[name] as Map<number, unknown>;
    return {
      add: (value: PhotoRecord) => ask(() => { const key = next++; map.set(key, structuredClone({ ...value, key })); return key; }),
      put: (value: PhotoRecord, key?: number) => ask(() => void map.set(key ?? value.key, structuredClone(value))),
      get: (key: number) => ask(() => structuredClone(map.get(key))),
      getKey: (key: number) => ask(() => (map.has(key) ? key : undefined)),
      delete: (key: number) => ask(() => void map.delete(key)),
      getAll: () => ask(() => [...map.values()].map((value) => structuredClone(value))),
      index: () => ({
        getAll: (range: { only?: [string, string]; lower?: [string] }) => ask(() => [...stores.records.values()].filter((row) =>
          (range.only ? row.account === range.only[0] && row.doc === range.only[1] : row.account === range.lower![0])).map((row) => structuredClone(row))),
      }),
    };
  };
  const factory = {
    open: () => {
      state.opens += 1;
      const connection = { closed: false };
      const db = {
        createObjectStore: () => ({ createIndex: () => {} }),
        close: () => void (connection.closed = true),
        transaction: (_names: string[], mode: IDBTransactionMode) => {
          if (connection.closed) throw new DOMException('The database connection is closing.', 'InvalidStateError');
          state.writes += Number(mode === 'readwrite');
          const tx = { objectStore: store, oncomplete: undefined as undefined | (() => void) };
          setTimeout(() => tx.oncomplete?.(), 0);
          return tx;
        },
      };
      state.asleep = connection;
      const request = ask(() => db) as { onupgradeneeded?: () => void; result?: unknown };
      if (state.opens === 1) queueMicrotask(() => Object.assign(request, { result: db }).onupgradeneeded?.());
      return request;
    },
  };
  return { factory: factory as unknown as IDBFactory, stores, state };
}

describe('what she meets on a computer and a phone @p:note-8', () => {
  it('a full vault, or no edit access, keeps the photo for the card; only a file that can never go in is let go', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg', 'c.jpg']);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.finish(0, 'full');
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.finish(0, 'refused');
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.pending.shift()!.reject(Object.assign(new AnnouncedRefusal('You can view this note but not add media to it.'), { status: 403 }));
    await settle();
    expect(await world.offered()).toEqual(['a.jpg', 'c.jpg']);
  });

  it('a path that can\'t be saved, or edit access lost before it lands: not in the note, still offered', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    await settle();
    world.store.failNext = true;
    world.finish();
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.editor.setEditable(false);
    world.finish();
    await settle();
    world.editor.setEditable(true);
    expect(photosIn(world.editor)).toEqual([]);
    expect(await world.offered()).toEqual(['a.jpg', 'b.jpg']);
    const adding = addKept(DOC, world.page.deps);
    await world.finishAll();
    await adding;
    expect(photosIn(world.editor)).toEqual(['a.jpg', 'b.jpg']);
  });

  it('leaving promises they will be offered only once every one is saved', async () => {
    const world = new World(3);
    const confirm = vi.fn(() => false);
    vi.stubGlobal('window', { confirm, addEventListener: () => {}, removeEventListener: () => {} });
    world.store.delay = 3;
    void world.drop(0, ['a.jpg', 'b.jpg', 'c.jpg']);
    while (world.store.records.size < 1) await settle(1);
    leaveSheetNotes(DOC);
    expect(confirm, 'two are not saved yet').toHaveBeenLastCalledWith(SHEET_FILL_LEAVE);
    await vi.waitFor(() => expect(world.store.records.size).toBe(3));
    await settle();
    leaveSheetNotes(DOC);
    expect(confirm).toHaveBeenLastCalledWith(SHEET_FILL_LEAVE_KEPT);
  });

  it('a file that can\'t be read is passed over, and the ones after it are still kept', async () => {
    const world = new World(3);
    const broken = new File(['x'], 'broken.jpg', { type: 'image/jpeg' });
    broken.arrayBuffer = () => Promise.reject(new DOMException('Not readable.', 'NotReadableError'));
    void world.drop(0, ['a.jpg', broken, 'c.jpg']);
    await settle(40);
    await world.reload();
    const rows = (await keptToOffer(DOC, world.page.deps))!;
    expect(rows.map((row) => [row.name, unsavedHere(row)]), 'it is named, never just gone').toEqual([['a.jpg', false], ['broken.jpg', true], ['c.jpg', false]]);
  });

  it('storage the phone closed while the page slept is opened again', async () => {
    vi.stubGlobal('IDBKeyRange', { only: (only: unknown) => ({ only }), bound: (lower: unknown) => ({ lower }) });
    const idb = smallIndexedDB();
    const store = openPhotoStore(idb.factory)!;
    const sealed = { iv: new Uint8Array(0), data: new Uint8Array([1]) };
    const [key] = await store.add([{ account: 'ana', doc: DOC, at: 1, landed: false, info: sealed }]);
    await store.hold(key!, sealed);
    idb.state.asleep!.closed = true;
    expect((await store.list('ana', DOC)).map((record) => record.key)).toEqual([key]);
    expect(idb.state.opens).toBe(2);
    expect(await store.bytes(key!)).toEqual(sealed);
  });

  it('a write still on its way never brings back a photo she let go or signed out of', async () => {
    vi.stubGlobal('IDBKeyRange', { only: (only: unknown) => ({ only }), bound: (lower: unknown) => ({ lower }) });
    const idb = smallIndexedDB();
    const store = openPhotoStore(idb.factory)!;
    const sealed = { iv: new Uint8Array(0), data: new Uint8Array([1]) };
    const [key] = await store.add([{ account: 'ana', doc: DOC, at: 1, landed: false, info: sealed }]);
    await store.drop([key!]);
    await store.put({ key: key!, account: 'ana', doc: DOC, at: 1, landed: false, info: sealed });
    expect(idb.stores.records.size).toBe(0);
    // In the app: another tab signs out while this one is saving a path.
    const world = new World(3);
    void world.drop(0, ['a.jpg']);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.store.delay = 3;
    world.finish();
    await settle(1);
    await new Page(world).photos.clear('ana');
    await settle(20);
    expect(world.store.records.size).toBe(0);
  });

  it('Add them with the board gone meanwhile: the rest go at the note\'s end', async () => {
    const world = new World(3);
    world.editor.update(() => void $getRoot().append($createParagraphNode().append($createTextNode('Outro'))), { discrete: true });
    void world.drop(0, ['a.jpg', 'b.jpg', 'c.jpg']);
    await settle();
    await world.reload();
    const adding = addKept(DOC, world.page.deps);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.finish();
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.editor.update(() => $sheetTables()[0]!.remove(), { discrete: true });
    await world.finishAll();
    await adding;
    expect(world.editor.getEditorState().read(() => $getRoot().getChildren().map(textOf))).toEqual(['Intro', 'Outro', 'b.jpg', 'c.jpg']);
  });

  it('a frame bb removed, whose locks now fail: nothing offered and nothing waits, so it can\'t spin', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg']);
    await settle();
    await world.reload();
    const failing = { ...world.base, tryHold: () => Promise.reject(new DOMException('The document is not fully active.', 'InvalidStateError')) };
    const released = vi.fn(() => Promise.resolve());
    const photos = createPhotos(async () => ({ device: { account: 'ana', locks: { ...failing, released }, ...world.sealer } as unknown as Device, store: world.page.store }));
    expect(await photos.left(DOC, new Set())).toEqual([]);
    expect(await photos.claim(DOC)).toBeNull();
    expect(released, 'no wait on a lock that can\'t be had').not.toHaveBeenCalled();
  });

  it('a page gone before its photos are kept, as a phone reload asks nothing first: the rest are named, never just gone', async () => {
    const world = new World(3);
    world.store.delay = 4;
    void world.drop(0, ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
    while (world.pending.length === 0) await settle(1);
    expect(world.store.records.size, 'a small record of each first').toBe(4);
    await world.reload();
    world.store.delay = 0;
    const rows = (await keptToOffer(DOC, world.page.deps))!;
    expect(rows.map((row) => [row.name, unsavedHere(row)])).toEqual([['a.jpg', false], ['b.jpg', true], ['c.jpg', true], ['d.jpg', true]]);
    const adding = addKept(DOC, world.page.deps);
    await world.finishAll();
    await adding;
    expect(photosIn(world.editor), 'Add them adds the one kept').toEqual(['a.jpg']);
    const named = (await keptToOffer(DOC, world.page.deps))!;
    expect(named.map((row) => row.name), 'the rest stay named until she lets them go').toEqual(['b.jpg', 'c.jpg', 'd.jpg']);
    await world.page.photos.dismiss(DOC, named.map((row) => row.key));
    await keptToOffer(DOC, world.page.deps);
    expect(world.store.records.size, 'gone once she let them go').toBe(0);
  });

  it('every small record is saved in one write before any photo is read, so a page gone meanwhile leaves all of them or none', async () => {
    vi.stubGlobal('IDBKeyRange', { only: (only: unknown) => ({ only }), bound: (lower: unknown) => ({ lower }) });
    const names = Array.from({ length: 30 }, (_, at) => 'p' + at + '.jpg');
    const idb = smallIndexedDB();
    const photos = createPhotos(async () => ({ device: { account: 'ana', locks: memoryLocks(), ...fakeSealer } as unknown as Device, store: openPhotoStore(idb.factory) }));
    const atRead: number[][] = [];
    const files = names.map((name) => Object.assign(new File([name], name, { type: 'image/jpeg' }), {
      arrayBuffer: async () => { atRead.push([idb.state.writes, idb.stores.records.size]); return new ArrayBuffer(1); },
    }));
    const batch = (await photos.keep(DOC, { table: null, cell: 0 }, files))!;
    expect(await batch.all).toBe(true);
    expect(atRead[0], 'one write, all 30 records').toEqual([1, 30]);
    expect([...idb.stores.bytes.keys()], 'each photo with its own record').toEqual([...idb.stores.records.keys()]);
    const left = new Set<number>();
    for (let turns = 0; turns < 12; turns += 1) {
      const world = new World(1);
      world.store.delay = 3;
      void world.drop(0, names);
      await settle(turns);
      world.close(world.page);
      await settle(2);
      left.add(world.store.records.size);
    }
    expect([...left]).toEqual([0, 30]);
  });

  it('one not kept that lands anyway is never named', async () => {
    const world = new World(3);
    world.store.full = true;
    void world.drop(0, ['a.jpg', 'b.jpg']);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    world.finish();
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    await world.reload();
    expect((await keptToOffer(DOC, world.page.deps))!.map((row) => [row.name, unsavedHere(row)])).toEqual([['b.jpg', true]]);
  });

  it('the device\'s store: a late write never marks unsaved a photo whose bytes were kept meanwhile, and one landed or let go takes no bytes', async () => {
    const idb = smallIndexedDB();
    const store = openPhotoStore(idb.factory)!;
    const sealed = { iv: new Uint8Array(0), data: new Uint8Array([1]) };
    const record = { account: 'ana', doc: DOC, at: 1, landed: false, unsaved: true, info: sealed };
    const [key] = await store.add([record]);
    const late = { ...record, key: key! };
    await store.put(late);
    expect(idb.stores.records.get(key!)!.unsaved, 'its bytes aren\'t kept yet').toBe(true);
    expect(await store.hold(key!, sealed)).toBe(true);
    await store.put(late);
    expect(idb.stores.records.get(key!)!.unsaved, 'a late write can\'t say its bytes are gone').toBeUndefined();
    await store.put({ ...late, landed: true });
    expect(await store.hold(key!, sealed), 'landed').toBe(false);
    await store.drop([key!]);
    expect(await store.hold(key!, sealed), 'let go').toBe(false);
    expect([idb.stores.records.size, idb.stores.bytes.size]).toEqual([0, 0]);
  });

  it('the card names those it can\'t add, in its own words', () => {
    expect(keptWords(6, 0, true)).toBe('6 photos didn’t finish uploading.');
    expect(keptWords(0, 2, true)).toBe('2 photos weren’t saved on this phone. Add them again from your library.');
    expect(keptWords(0, 1, false)).toBe('1 photo wasn’t saved on this computer. Add it again.');
    expect(keptWords(24, 2, true)).toBe('24 photos didn’t finish uploading. 2 more weren’t saved on this phone. Add those again from your library.');
    expect(keptWords(1, 1, false)).toBe('1 photo didn’t finish uploading. 1 more wasn’t saved on this computer. Add that one again.');
  });

  it('Add them waits for a tab that never lets go only so long, then gives up and the card offers them again', async () => {
    const world = new World(3);
    void world.drop(0, ['a.jpg']);
    await settle();
    await world.reload();
    const frozen = await world.base.tryHold('moss-multi:photos:ana:' + DOC);
    vi.useFakeTimers();
    try {
      const adding = addKept(DOC, world.page.deps);
      await vi.advanceTimersByTimeAsync(WAIT_MS + 1);
      await adding;
    } finally {
      vi.useRealTimers();
      frozen?.();
    }
    expect(world.pending, 'nothing uploaded').toHaveLength(0);
    expect(await world.offered()).toEqual(['a.jpg']);
  });

  it('sign-out asks for a photo with its bytes or its path kept, or one still uploading, never for those only named', async () => {
    const world = new World(3);
    world.store.full = true;
    void world.drop(0, ['a.jpg']);
    await vi.waitFor(() => expect(world.pending).toHaveLength(1));
    const other = new Page(world);
    expect(await world.page.photos.kept('ana'), 'uploading here').toBe(true);
    expect(await other.photos.kept('ana'), 'uploading in another tab').toBe(true);
    await world.reload();
    expect((await keptToOffer(DOC, world.page.deps))!.map(unsavedHere), 'only named').toEqual([true]);
    expect(await world.page.photos.kept('ana'), 'nothing here to lose').toBe(false);
    // Uploaded, its path kept, and the page went before it landed.
    const batch = (await world.page.photos.keep(DOC, { table: null, cell: 0 }, [new File(['b'], 'b.jpg', { type: 'image/jpeg' })]))!;
    expect(await batch.all).toBe(false);
    await batch.uploaded(0, 'assets/b.jpg');
    await world.reload();
    expect((await keptToOffer(DOC, world.page.deps))!.map(unsavedHere), 'b can be added').toEqual([true, false]);
    expect(await world.page.photos.kept('ana'), 'its path is kept').toBe(true);
  });

  it('sign-out counts the photos another tab is keeping', async () => {
    const world = new World(3);
    const other = new Page(world);
    void world.drop(0, ['a.jpg'], other);
    await settle();
    expect(await world.page.photos.kept('ana')).toBe(true);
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
      let other: Page | null = null;
      /** Photos she let go, or that could not be kept or were refused: not owed. */
      const letGo = new Set<string>();
      const undone = new Set<string>();
      /** The board each was dropped on. */
      const droppedOn = new Map<string, string>();
      let named = 0;
      const trace: string[] = [];
      const say = (what: string) => trace.push(what + ' | note: ' + photosIn(world.editor).join(',') + ' | kept: ' + world.store.records.size);
      const unkept = async (names: string[]) => {
        await settle(40);
        const kept = new Set([...world.store.records.values()].map((record) => JSON.parse(new TextDecoder().decode(record.info.data)).name as string));
        for (const name of names) if (!kept.has(name)) letGo.add(name);
      };
      const tab = () => (other && roll() < 0.3 ? other : world.page);
      for (let step = 0; step < 30; step += 1) {
        const move = roll();
        const table = tableKey(world.editor);
        if (move < 0.16 && table) {
          const names = Array.from({ length: 1 + Math.floor(roll() * 5) }, () => 'ph' + ++named);
          for (const name of names) droppedOn.set(name, table);
          const cells = world.editor.getEditorState().read(() => $bodyCells($sheetTables()[0]!).length);
          void world.drop(Math.floor(roll() * cells), names, tab());
          await unkept(names);
          say('drop ' + names.join(','));
        } else if (move < 0.45) {
          const how = roll() < 0.1 ? 'refused' : roll() < 0.1 ? 'offline' : roll() < 0.05 ? 'full' : 'ok';
          const name = world.finish(Math.floor(roll() * world.pending.length), how);
          if (name && how === 'refused') letGo.add(name);
          say('finish ' + name + ' ' + how);
        } else if (move < 0.55) {
          await world.reload();
          say('reload');
        } else if (move < 0.6) {
          if (other) world.close(other);
          other = other ? null : new Page(world);
          say(other ? 'second tab' : 'second tab closed');
        } else if (move < 0.66) {
          if ((await world.offered()).length) void (roll() < 0.5 || !other ? addKept(DOC, world.page.deps) : Promise.all([addKept(DOC, world.page.deps), addKept(DOC, other.deps)]));
          say('add');
        } else if (move < 0.69 && other) {
          // Add them in one tab, Dismiss in the other, at once.
          const shown = (await keptToOffer(DOC, other.deps)) ?? [];
          for (const row of shown) letGo.add(row.name);
          void addKept(DOC, world.page.deps);
          void other.photos.dismiss(DOC, shown.map((row) => row.key));
          say('add and dismiss');
        } else if (move < 0.73) {
          // Undo: she takes back a photo that landed.
          const landed = world.editor.getEditorState().read(() => $dfs().filter(({ node }) => $isImageNode(node)).map(({ node }) => node.getKey()));
          if (landed.length) {
            const key = pick(landed);
            world.editor.update(() => {
              const node = $dfs().find(({ node: found }) => found.getKey() === key)!.node;
              letGo.add(nameOf(node)!);
              undone.add(nameOf(node)!);
              node.remove();
            }, { discrete: true });
            say('undo');
          }
        } else if (move < 0.76 && table) {
          // She deletes the board, the photos in it with it, and makes a new one.
          const before = new Set(photosIn(world.editor));
          world.editor.update(() => $sheetTables()[0]!.remove(), { discrete: true });
          for (const name of before) if (!photosIn(world.editor).includes(name)) letGo.add(name);
          addBoard(world.editor, 2 + Math.floor(roll() * 3));
          say('board replaced');
        } else if (move < 0.8) {
          // Leave anyway: the page stays, the note's photos stop.
          leaveSheetNotes(DOC);
          say('leave');
        } else if (move < 0.83) {
          const shown = (await keptToOffer(DOC, world.page.deps)) ?? [];
          for (const row of shown) letGo.add(row.name);
          void world.page.photos.dismiss(DOC, shown.map((row) => row.key));
          say('dismiss');
        } else if (move < 0.86) {
          // Sign out, maybe in the middle of a save, from every tab; then back in on a new page.
          world.store.failNext = false;
          world.store.delay = roll() < 0.5 ? 3 : 0;
          await settle(Math.floor(roll() * 3));
          await Promise.all([world.page, other].map((page) => page?.photos.clear('ana')));
          expect(world.store.records.size, 'nothing kept after sign-out\n' + trace.join('\n')).toBe(0);
          world.store.delay = 0;
          for (let name = 1; name <= named; name += 1) if (!photosIn(world.editor).includes('ph' + name)) letGo.add('ph' + name);
          if (other) world.close(other);
          other = null;
          await world.reload();
          say('sign out');
        } else if (move < 0.9) {
          world.store.full = !world.store.full;
          say('full ' + world.store.full);
        } else if (move < 0.94) {
          world.store.failNext = true;
          say('a write fails');
        }
        await settle();
      }
      // The end: her uploads finish, she comes back to the note, and adds what is offered until nothing is.
      Object.assign(world.store, { full: false, failNext: false, delay: 0 });
      if (other) world.close(other);
      await world.finishAll();
      for (let round = 0; round < 10; round += 1) {
        await world.reload();
        if ((await world.offered()).length === 0) break;
        const adding = addKept(DOC, world.page.deps);
        await settle();
        await world.finishAll();
        await adding;
      }
      await world.reload();
      say('end');
      const why = '\n' + trace.join('\n');
      // What is left is named for her to add again from her library, and she lets it go.
      const left = (await keptToOffer(DOC, world.page.deps)) ?? [];
      expect(left.filter((row) => !unsavedHere(row)).map((row) => row.name), 'nothing left to add' + why).toEqual([]);
      const lost = new Set(left.map((row) => row.name));
      const shown = photosIn(world.editor);
      expect(shown.filter((name) => lost.has(name)), 'none named as lost is in the note' + why).toEqual([]);
      expect(shown.length, 'none twice: ' + shown.join(' ') + why).toBe(new Set(shown).size);
      const owed = Array.from({ length: named }, (_, at) => 'ph' + (at + 1)).filter((name) => !letGo.has(name) && !lost.has(name));
      expect(owed.filter((name) => !shown.includes(name)), 'every photo owed is in the note' + why).toEqual([]);
      expect(shown.filter((name) => undone.has(name)), 'one she took back never comes back' + why).toEqual([]);
      for (const [name, table] of tablesOf(world.editor)) expect(table, name + ' is on the board it was dropped on' + why).toBe(droppedOn.get(name));
    });
  }
});
