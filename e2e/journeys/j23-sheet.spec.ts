// j23-sheet (docs/design/sheet-page.md): a Sheet is an ordinary note with `page: sheet` and a table that fills the
// page. "+ Note" offers it; several pictures dropped or pasted at once go one per cell in the order given, a failed
// upload keeping its cell, in one undo step, each decoded and drawn at its cell's width; where they go is held from the
// drop, so words typed meanwhile are never covered and two people dropping at once get cells of their own; gifs,
// videos and tall pictures go the same way, and a cell copies into a note and back; its column widths are shared and
// written to the file, while an ordinary note's stay each person's own; a Sheet of sixty pictures types as quickly as
// a small one; at a side panel's, a bb panel's or a phone's width the rows stack, each cell under its column title,
// the titles still editable and no column edges to drag; and an agent's pull and push get the file back as written.
//
// Notes are declared setup through the docs API, and Ben's grant through the members API; the drops, pastes, copies
// and typing are the browser's own.
// journey-legs: 6
import { readFileSync } from 'node:fs';
import type { LexicalEditor } from 'lexical';
import type { Route } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { APP_STATE_ATTR, PAGE_ATTR, SHEET_TABLE_ATTR } from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { expect, test, ui } from '../lib/test.ts';

const BIND_TIMEOUT = 15_000;
const UPLOAD_TIMEOUT = 20_000;
const PEER_TIMEOUT = 10_000;
const DESKTOP = { width: 1440, height: 1000 };
const PANEL = { width: 440, height: 900 };
const BB_PANEL = { width: 640, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };

interface Fixture { name: string; type: string }
const FIXTURES = new URL('../fixtures/media/', import.meta.url);
const PNG: Fixture = { name: 'pattern.png', type: 'image/png' };
const GIF: Fixture = { name: 'pattern.gif', type: 'image/gif' };
const JPG: Fixture = { name: 'pattern.jpg', type: 'image/jpeg' };
const WEBP: Fixture = { name: 'pattern.webp', type: 'image/webp' };
const MP4: Fixture = { name: 'clip.mp4', type: 'video/mp4' };
/** A picture far taller than wide, drawn in the page: Moss caps a picture's height. */
const TALL = { name: 'tall.png', type: 'image/png', tall: true } as const;
type Media = Fixture | typeof TALL;
const payload = (files: Media[]) => files.map((file) => ({ ...file, base64: 'tall' in file ? '' : readFileSync(new URL(file.name, FIXTURES)).toString('base64') }));


const TITLES = ['Picture', 'Type', 'Notes'];
const PICTURES = ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif |  |', '|  |  |  |', ''].join('\n');
const BOARD = ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif | Like one huge serif line. |', '|  | Sans | Wide and quiet. |', ''].join('\n');
const PLAIN = ['| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif | Like one huge serif line. |', ''].join('\n');

async function openShell(actors: Actors, who: string, options: { viewport?: typeof PHONE | typeof DESKTOP; severable?: boolean } = {}): Promise<Actor> {
  const actor = await actors.open(await actors.principal(who), { viewport: options.viewport ?? DESKTOP, severable: options.severable });
  await actor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
  return actor;
}

const origin = (actor: Actor) => new URL(actor.page.url()).origin;

/** Declared setup: a note of `actor`'s from `markdown`. */
async function noteFrom(actor: Actor, title: string, markdown: string): Promise<string> {
  const made = await actor.context.request.post('/api/docs', { headers: { origin: origin(actor), 'content-type': 'application/json' }, data: { title, markdown } });
  expect(made.status(), `${actor.label}: the note is made`).toBe(201);
  return ((await made.json()) as { doc: { id: string } }).doc.id;
}

async function content(actor: Actor, docId: string): Promise<string> {
  const response = await actor.context.request.get(`/api/docs/${docId}/content`);
  expect(response.status()).toBe(200);
  return response.text();
}

const table = (actor: Actor, docId: string) => ui.body(actor, docId).locator(`table[${SHEET_TABLE_ATTR}]`);

/** Each row's cells: an image cell as its file name, else its text. */
const cells = (actor: Actor, docId: string) => table(actor, docId).evaluate((element) => [...(element as HTMLTableElement).rows].map((row) =>
  [...row.cells].map((cell) => {
    const media = cell.querySelector('img, video');
    const src = media?.getAttribute('src') ?? media?.querySelector('source')?.getAttribute('src') ?? '';
    return media ? /[^/?#]+(?=[?#]|$)/.exec(src)?.[0] ?? '' : (cell.textContent ?? '').trim();
  })));

/** Inside the body's editor: puts the caret at the end of the text in row `row`, column `column` of the first table. */
async function caretInCell(actor: Actor, docId: string, row: number, column: number): Promise<void> {
  await ui.body(actor, docId).evaluate((element, { row, column }) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      type Node = { getType(): string; getChildren(): Node[]; getChildAtIndex(i: number): Node | null; selectEnd(): void };
      const root = editor.getEditorState()._nodeMap.get('root') as unknown as Node;
      const tableNode = root.getChildren().find((node) => node.getType() === 'table');
      const cell = tableNode?.getChildAtIndex(row)?.getChildAtIndex(column);
      if (!cell) throw new Error(`no cell ${row}:${column}`);
      const last = cell.getChildren().at(-1);
      (last ?? cell).selectEnd();
    }, { discrete: true });
  }, { row, column });
  await actor.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
}

/**
 * A file drag onto the cell at `target`: the pointer moves over the cell, and dragenter, dragover and drop reach the
 * element under it, carrying `files`, as a drag from the desktop does. Whether the editor took the drop.
 */
async function drop(actor: Actor, docId: string, files: Media[], target: { row: number; column: number }): Promise<boolean> {
  const cell = table(actor, docId).locator('tr').nth(target.row).locator('td, th').nth(target.column);
  const box = await cell.boundingBox();
  if (!box) throw new Error(`${actor.label}: the cell has no box`);
  const x = box.x + Math.min(24, box.width / 2);
  const y = box.y + Math.min(12, box.height / 2);
  await actor.page.mouse.move(x, y);
  return actor.page.evaluate(async ({ files, x, y }) => {
    const toFile = async (file: { name: string; type: string; base64: string; tall?: boolean }): Promise<File> => {
      if (!file.tall) return new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type });
      // A picture far taller than wide, drawn here.
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 1400;
      const context = canvas.getContext('2d')!;
      context.fillStyle = '#c84';
      context.fillRect(0, 0, 240, 1400);
      context.fillStyle = '#248';
      context.fillRect(20, 20, 200, 1360);
      const blob = await new Promise<Blob>((done) => canvas.toBlob((made) => done(made!), 'image/png'));
      return new File([blob], file.name, { type: file.type });
    };
    const data = new DataTransfer();
    for (const file of files) data.items.add(await toFile(file));
    const under = document.elementFromPoint(x, y);
    if (!under) throw new Error('nothing under the pointer');
    const init = { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true };
    under.dispatchEvent(new DragEvent('dragenter', init));
    under.dispatchEvent(new DragEvent('dragover', init));
    const event = new DragEvent('drop', init);
    under.dispatchEvent(event);
    return event.defaultPrevented;
  }, { files: payload(files), x, y });
}

/**
 * Every picture in the Sheet's table that is not decoded and drawn: no pixels, no box, a shape other than its own, or
 * narrower than its cell (or its own width, if smaller) without being held to Moss's height cap.
 */
const undrawn = (actor: Actor, docId: string) => table(actor, docId).evaluate(async (element) => {
  const problems: string[] = [];
  for (const image of [...element.querySelectorAll('img')]) {
    const name = /[^/?#]+(?=[?#]|$)/.exec(image.getAttribute('src') ?? '')?.[0] ?? '?';
    image.loading = 'eager';
    try { await image.decode(); } catch { problems.push(`${name}: does not decode`); continue; }
    const cell = image.closest('td, th');
    if (!cell) continue;
    // The room a picture has: its cell's content width, less the frame Moss draws around it.
    const inset = (node: Element) => {
      const style = getComputedStyle(node);
      return parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) + parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    };
    let room = cell.clientWidth - inset(cell) + parseFloat(getComputedStyle(cell).borderLeftWidth) + parseFloat(getComputedStyle(cell).borderRightWidth);
    for (let node = image.parentElement; node && node !== cell; node = node.parentElement) room -= inset(node);
    const box = image.getBoundingClientRect();
    if (image.naturalWidth === 0 || image.naturalHeight === 0) { problems.push(`${name}: no pixels`); continue; }
    if (box.width < 1 || box.height < 1) { problems.push(`${name}: drawn at ${box.width}×${box.height}`); continue; }
    if (Math.abs(box.width / box.height - image.naturalWidth / image.naturalHeight) > 0.02) problems.push(`${name}: not its own shape`);
    const cap = parseFloat(getComputedStyle(image).maxHeight);
    const capped = Number.isFinite(cap) && Math.abs(box.height - cap) <= 2;
    if (!capped && Math.abs(box.width - Math.min(room, image.naturalWidth)) > 2) problems.push(`${name}: ${Math.round(box.width)}px wide in a ${Math.round(room)}px cell`);
  }
  return problems;
});

/** The cell's blocks, copied as the browser copies a selection: Lexical's own copy handler fills the clipboard. */
async function copyCell(actor: Actor, docId: string, row: number, column: number): Promise<Record<string, string>> {
  await ui.body(actor, docId).evaluate((element, { row, column }) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      type Node = { getType(): string; getChildren(): Node[]; getChildAtIndex(i: number): Node | null; select(a: number, b: number): { anchor: unknown; focus: { set(key: string, offset: number, type: 'element'): void } }; getKey(): string; getChildrenSize(): number };
      const root = editor.getEditorState()._nodeMap.get('root') as unknown as Node;
      const cell = root.getChildren().find((node) => node.getType() === 'table')?.getChildAtIndex(row)?.getChildAtIndex(column);
      if (!cell) throw new Error(`no cell ${row}:${column}`);
      const selection = cell.select(0, 0);
      selection.focus.set(cell.getKey(), cell.getChildrenSize(), 'element');
    }, { discrete: true });
  }, { row, column });
  return ui.body(actor, docId).evaluate((root) => {
    const data = new DataTransfer();
    root.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
    return Object.fromEntries(data.types.map((type) => [type, data.getData(type)]));
  });
}

/** A paste of what `copyCell` copied, at the caret. */
const pasteCopied = (actor: Actor, docId: string, copied: Record<string, string>) => ui.body(actor, docId).evaluate((root, copied) => {
  const data = new DataTransfer();
  for (const [type, value] of Object.entries(copied)) data.setData(type, value);
  const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
  root.dispatchEvent(event);
  return event.defaultPrevented;
}, copied);

/** The first empty cell below the column titles. */
function firstEmpty(rows: string[][]): { row: number; column: number } {
  for (let row = 1; row < rows.length; row += 1) {
    const column = rows[row]!.indexOf('');
    if (column >= 0) return { row, column };
  }
  throw new Error('no empty cell');
}

/** Holds every upload of `actor`'s until the returned release runs: the slow upload a drop waits on. */
async function holdUploads(actor: Actor): Promise<() => Promise<void>> {
  const held: (() => Promise<void>)[] = [];
  const pattern = /\/api\/docs\/[^/]+\/assets\?/;
  // Only the uploads: the pictures' own loads go on, as do uploads the page has given up on since.
  const handler = (route: Route) => {
    if (route.request().method() !== 'POST') return void route.fallback();
    held.push(() => route.continue().catch(() => {}));
  };
  await actor.page.route(pattern, handler);
  return async () => {
    await actor.page.unroute(pattern, handler);
    await Promise.all(held.splice(0).map((release) => release()));
  };
}

/** A clipboard paste of `files` at the caret. */
async function paste(actor: Actor, docId: string, files: Fixture[]): Promise<boolean> {
  return ui.body(actor, docId).evaluate((root, files) => {
    const data = new DataTransfer();
    for (const file of files) data.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
    const event = new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true });
    root.dispatchEvent(event);
    return event.defaultPrevented;
  }, payload(files));
}

/** The widths the Sheet's table shows, as shares of the whole: its columns' set widths (WebKit gives a col no box). */
const shares = (actor: Actor, docId: string) => table(actor, docId).evaluate((element) => {
  const widths = [...element.querySelectorAll('col')].map((col) => parseFloat((col as HTMLElement).style.width) || 0);
  const total = widths.reduce((a, b) => a + b, 0);
  return widths.map((width) => Math.round((width / total) * 100));
});

/** Inside the body's editor: sets the first table's column widths, as a drag of moss's column resizer does. */
const resize = (actor: Actor, docId: string, widths: number[]) => ui.body(actor, docId).evaluate((element, widths) => {
  const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
  editor.update(() => {
    const root = editor.getEditorState()._nodeMap.get('root') as unknown as { getChildren(): { getType(): string; setColWidths(w: number[]): void }[] };
    root.getChildren().find((node) => node.getType() === 'table')!.setColWidths(widths);
  }, { discrete: true });
}, widths);

const sha256 = async (text: string) => {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(text).digest('hex');
};

test('j23-sheet: "+ Note" makes a Sheet; several pictures go one per cell, a failed one keeping its cell, in one undo step; widths are shared and saved @p:col-1 @p:note-8 @p:R11 @p:agt-1 @p:tech-5 @evidence', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');

  // "+ Note" → Sheet: an ordinary note with page: sheet and a table.
  await ada.page.getByRole('button', { name: 'More kinds of note', exact: true }).click();
  const before = new Set(await ui.paneIds(ada));
  await ada.page.getByRole('menuitem', { name: 'Sheet', exact: true }).click();
  await expect.poll(async () => (await ui.paneIds(ada)).filter((id) => id && !before.has(id)), { timeout: BIND_TIMEOUT }).toHaveLength(1);
  const made = (await ui.paneIds(ada)).find((id) => id && !before.has(id))!;
  await ui.waitBodyLive(ada, made);
  await expect(ui.pane(ada, made), 'the pane is a Sheet').toHaveAttribute(PAGE_ATTR, 'sheet');
  await expect(table(ada, made), 'the Sheet has its table').toHaveCount(1);
  const file = await content(ada, made);
  expect(file.startsWith('---\npage: sheet\n---\n'), 'the file says page: sheet').toBe(true);
  expect(file, 'and holds a table').toContain('| --- | --- | --- |');

  // The table fills the page and has no borders.
  const docId = await noteFrom(ada, 'Mood board', BOARD);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  await expect(table(ada, docId)).toHaveCount(1);
  const [lane, box] = await Promise.all([ui.title(ada, docId).boundingBox(), table(ada, docId).boundingBox()]);
  expect(Math.abs(lane!.x - box!.x), 'the table starts where the title does').toBeLessThanOrEqual(2);
  expect(box!.width, 'the table is wider than a prose line').toBeGreaterThan(lane!.width * 0.9);
  const border = await table(ada, docId).locator('td').first().evaluate((cell) => getComputedStyle(cell).borderTopWidth + ' ' + getComputedStyle(cell).borderLeftWidth);
  expect(border, 'cells have no borders').toBe('0px 0px');

  // Four pictures dropped on the first picture cell; the gif's upload is refused and keeps its cell.
  // The gif's upload is refused (a 4xx: a 5xx is always a finding), as a file the server will not take is.
  ada.expectHttp(415, /\/api\/docs\/[^/]+\/assets/);
  await ada.page.route(/\/api\/docs\/[^/]+\/assets\?filename=pattern\.gif/, (route) => route.fulfill({ status: 415, contentType: 'application/json', body: '{"error":"unsupported-media"}' }));
  expect(await drop(ada, docId, [PNG, GIF, JPG, WEBP], { row: 1, column: 0 }), 'the editor takes the drop').toBe(true);
  await expect.poll(() => cells(ada, docId), { message: 'one picture per cell, in order', timeout: UPLOAD_TIMEOUT }).toEqual([
    TITLES,
    [PNG.name, 'Serif', 'Like one huge serif line.'],
    ['', 'Sans', 'Wide and quiet.'],
    [JPG.name, WEBP.name, ''],
  ]);
  await ada.page.unroute(/\/api\/docs\/[^/]+\/assets\?filename=pattern\.gif/);
  await expect.poll(() => undrawn(ada, docId), { message: 'each picture is decoded and drawn at its cell\'s width', timeout: UPLOAD_TIMEOUT }).toEqual([]);
  await actors.checkpoint('sheet-desktop');

  // Beside the table, its column edges can be dragged.
  await table(ada, docId).getByText('Serif', { exact: true }).click();
  await expect.poll(() => ada.page.locator('[data-moss-table-resize-visible-handle]').count(), { message: 'the columns have edges to drag', timeout: PEER_TIMEOUT }).toBeGreaterThan(0);

  // One undo takes the whole drop back.
  await ui.waitAcked(ada, docId);
  await caretInCell(ada, docId, 1, 1);
  await ui.body(ada, docId).press('ControlOrMeta+z');
  const undone = [TITLES, ['', 'Serif', 'Like one huge serif line.'], ['', 'Sans', 'Wide and quiet.']];
  await expect.poll(() => cells(ada, docId), { message: 'one undo takes back every dropped picture', timeout: PEER_TIMEOUT }).toEqual(undone);
  // One redo puts them all back, and an undo takes them away again.
  await ui.body(ada, docId).press('ControlOrMeta+Shift+z');
  await expect.poll(() => cells(ada, docId), { message: 'one redo puts every picture back', timeout: PEER_TIMEOUT }).toEqual([
    TITLES,
    [PNG.name, 'Serif', 'Like one huge serif line.'],
    ['', 'Sans', 'Wide and quiet.'],
    [JPG.name, WEBP.name, ''],
  ]);
  await ui.body(ada, docId).press('ControlOrMeta+z');
  await expect.poll(() => cells(ada, docId), { timeout: PEER_TIMEOUT }).toEqual(undone);

  // Two pictures pasted into an empty cell fill it and the next empty one.
  await caretInCell(ada, docId, 2, 0);
  expect(await paste(ada, docId, [JPG, PNG]), 'the editor takes the paste').toBe(true);
  await expect.poll(() => cells(ada, docId), { message: 'pasted pictures go one per cell', timeout: UPLOAD_TIMEOUT }).toEqual([
    TITLES,
    ['', 'Serif', 'Like one huge serif line.'],
    [JPG.name, 'Sans', 'Wide and quiet.'],
    [PNG.name, '', ''],
  ]);

  // Widths are the Sheet's: Ben sees Ada's, and the file keeps them.
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, path: `/d/${docId}` });
  await ui.waitBodyLive(ben, docId);
  await resize(ada, docId, [500, 200, 300]);
  await expect.poll(() => shares(ben, docId), { message: 'Ben sees the widths Ada set', timeout: PEER_TIMEOUT }).toEqual([50, 20, 30]);
  await ui.waitAcked(ada, docId);
  const saved = await content(ada, docId);
  expect(saved, 'the file keeps the widths').toContain('<!-- moss-table-column-widths: 500, 200, 300 -->\n| Picture | Type | Notes |');

  // An ordinary note's widths stay each person's own, and its file has none.
  const plain = await noteFrom(ada, 'Plain table', PLAIN);
  await ui.openNote(ada, plain);
  await ui.waitBodyLive(ada, plain);
  await grantDoc(ada, plain, benPrincipal, 'editor');
  await ben.goto(`/d/${plain}`);
  await ui.waitBodyLive(ben, plain);
  const benBefore = await ui.body(ben, plain).locator('table col').evaluateAll((cols) => cols.map((col) => (col as HTMLElement).style.width));
  await resize(ada, plain, [500, 200, 300]);
  await ui.waitAcked(ada, plain);
  await ben.page.waitForTimeout(1_000);
  expect(await ui.body(ben, plain).locator('table col').evaluateAll((cols) => cols.map((col) => (col as HTMLElement).style.width)), 'Ben keeps his own widths').toEqual(benBefore);
  expect(await content(ada, plain), 'an ordinary note writes no widths').not.toContain('moss-table-column-widths');

  // An agent's pull and push: the file comes back as pushed, page: sheet and widths included.
  await ben.goto(`/d/${docId}`);
  await ui.waitBodyLive(ben, docId);
  const pulled = await content(ada, docId);
  const pushed = pulled.replace('500, 200, 300', () => '400, 300, 300').replace('Wide and quiet.', () => 'Wide, quiet and warm.');
  const push = await ada.context.request.post(`/api/docs/${docId}/push`, {
    headers: { origin: origin(ada), 'content-type': 'application/json' },
    data: { newText: pushed, baseHash: await sha256(pulled), baseText: pulled },
  });
  expect(push.status(), 'the push lands').toBe(200);
  await expect.poll(() => content(ada, docId), { message: 'the agent reads back what it pushed', timeout: PEER_TIMEOUT }).toBe(pushed.replace(/\n$/, ''));
  await expect.poll(() => shares(ben, docId), { message: 'Ben sees the pushed widths', timeout: PEER_TIMEOUT }).toEqual([40, 30, 30]);
});

test('j23-sheet: where pictures go is held from the drop: never over words typed meanwhile, two people dropping at once each get their own cells; gifs, videos and tall pictures; a cell copies into a note and back @p:note-8 @p:col-1 @evidence', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteFrom(ada, 'Pictures', PICTURES);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, path: `/d/${docId}` });
  await ui.waitBodyLive(ben, docId);

  // Ada drops two pictures; while they upload, Ben writes in the cell the second would have taken.
  const release = await holdUploads(ada);
  expect(await drop(ada, docId, [PNG, JPG], { row: 1, column: 0 }), 'the editor takes the drop').toBe(true);
  await ui.body(ben, docId).focus();
  await caretInCell(ben, docId, 1, 2);
  await ben.page.keyboard.type('Ben was here');
  await expect.poll(() => cells(ada, docId), { message: 'Ada sees Ben\'s words', timeout: PEER_TIMEOUT }).toEqual([TITLES, ['', 'Serif', 'Ben was here'], ['', '', '']]);
  await release();
  await expect.poll(() => cells(ben, docId), { message: 'the pictures pass over Ben\'s words', timeout: UPLOAD_TIMEOUT }).toEqual([
    TITLES, [PNG.name, 'Serif', 'Ben was here'], [JPG.name, '', ''],
  ]);

  // Both drop two pictures on the same empty cell at once: each gets cells of their own, and every word stays.
  const [adaTook, benTook] = await Promise.all([
    drop(ada, docId, [GIF, WEBP], { row: 2, column: 1 }),
    drop(ben, docId, [PNG, JPG], { row: 2, column: 1 }),
  ]);
  expect([adaTook, benTook], 'both editors take their drops').toEqual([true, true]);
  const both = async () => (await cells(ada, docId)).slice(2).flat().filter(Boolean).sort();
  await expect.poll(both, { message: 'all four pictures land, one per cell', timeout: UPLOAD_TIMEOUT }).toEqual([GIF.name, JPG.name, JPG.name, PNG.name, WEBP.name].sort());
  const rows = await cells(ada, docId);
  expect(rows.slice(0, 2), 'the words and the first pictures are as they were').toEqual([TITLES, [PNG.name, 'Serif', 'Ben was here']]);
  await expect.poll(() => cells(ben, docId), { message: 'both see the same table', timeout: PEER_TIMEOUT }).toEqual(rows);
  expect(await table(ada, docId).evaluate((element) => Math.max(...[...element.querySelectorAll('td')].map((cell) => cell.querySelectorAll('img, video').length))), 'no cell holds two pictures').toBe(1);

  // A gif, a video and a tall picture go one per cell too, each drawn as it is.
  const spot = firstEmpty(rows);
  expect(await drop(ada, docId, [GIF, MP4, TALL], spot), 'the editor takes the drop').toBe(true);
  await expect.poll(async () => (await cells(ada, docId)).flat().filter((name) => [MP4.name, TALL.name].includes(name)).sort(), { message: 'the video and the tall picture land', timeout: UPLOAD_TIMEOUT }).toEqual([MP4.name, TALL.name]);
  await expect(table(ada, docId).locator('video'), 'the video plays in its cell').toHaveCount(1);
  for (const person of [ada, ben]) {
    await expect.poll(() => undrawn(person, docId), { message: `${person.label}: every picture is decoded and drawn`, timeout: UPLOAD_TIMEOUT }).toEqual([]);
  }
  const tall = await table(ada, docId).locator('img[src*="tall.png"]').evaluate((image) => ({ height: image.getBoundingClientRect().height, cap: parseFloat(getComputedStyle(image).maxHeight) }));
  expect(tall.height, 'a tall picture is held to Moss\'s height').toBeLessThanOrEqual(tall.cap + 1);
  await actors.checkpoint('sheet-pictures');

  // A cell copies into an ordinary note, and a note's picture and words copy into an empty cell.
  const plain = await noteFrom(ada, 'Plain note', 'Above the paste.\n');
  // Ben pastes its picture back, so he can read the note it comes from, as copying a picture between notes needs.
  await grantDoc(ada, plain, benPrincipal, 'editor');
  const copied = await copyCell(ada, docId, 1, 0);
  expect(Object.keys(copied), 'the copy carries the cell').not.toHaveLength(0);
  await ui.openNote(ada, plain);
  await ui.waitBodyLive(ada, plain);
  await ui.body(ada, plain).evaluate((element) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => (editor.getEditorState()._nodeMap.get('root') as unknown as { selectEnd(): void }).selectEnd(), { discrete: true });
  });
  expect(await pasteCopied(ada, plain, copied), 'the note takes the paste').toBe(true);
  await expect(ui.body(ada, plain).locator(`img[src*="${PNG.name}"]`), 'the picture is in the note').toHaveCount(1);
  await expect.poll(() => content(ada, plain), { timeout: PEER_TIMEOUT }).toContain(PNG.name);
  await ui.waitAcked(ada, plain);
  // Back: the whole note, its words and the picture, into an empty cell of the Sheet.
  await ui.body(ada, plain).evaluate((element) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const root = editor.getEditorState()._nodeMap.get('root') as unknown as { selectStart(): { focus: { set(key: string, offset: number, type: 'element'): void } }; getChildrenSize(): number };
      root.selectStart().focus.set('root', root.getChildrenSize(), 'element');
    }, { discrete: true });
  });
  const fromNote = await ui.body(ada, plain).evaluate((root) => {
    const data = new DataTransfer();
    root.dispatchEvent(new ClipboardEvent('copy', { clipboardData: data, bubbles: true, cancelable: true }));
    return Object.fromEntries(data.types.map((type) => [type, data.getData(type)]));
  });
  const empty = firstEmpty(await cells(ben, docId));
  await caretInCell(ben, docId, empty.row, empty.column);
  expect(await pasteCopied(ben, docId, fromNote), 'the Sheet takes the paste').toBe(true);
  await expect.poll(async () => (await cells(ben, docId))[empty.row]![empty.column], { message: 'the note\'s picture lands in the empty cell', timeout: PEER_TIMEOUT }).toBe(PNG.name);
  expect(await content(ben, docId), 'and its words with it').toContain('Above the paste.');
});

test('j23-sheet: a Sheet of sixty pictures types as quickly as a small one @p:note-8', async ({ actors }) => {
  actors.solo('typing speed is one person\'s; sharing is the first leg\'s');
  const ada = await openShell(actors, 'ada');
  // One picture, uploaded to the note as declared setup and referenced sixty times, as an agent writes the file.
  const picture = `![Pattern](assets/${JPG.name})`;
  const noteWithPicture = async (title: string, markdown: string) => {
    const docId = await noteFrom(ada, title, markdown);
    const uploaded = await ada.context.request.post(`/api/docs/${docId}/assets?filename=${JPG.name}`, {
      headers: { origin: origin(ada), 'content-type': JPG.type }, data: readFileSync(new URL(JPG.name, FIXTURES)),
    });
    expect(uploaded.status(), 'the picture uploads').toBe(201);
    return docId;
  };
  const sheetOf = (rows: number) => ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |',
    ...Array.from({ length: rows }, (_, row) => `| ${[0, 1, 2].map((column) => `${picture}\\n\\nNote ${row * 3 + column}`).join(' | ')} |`), ''].join('\n');
  const timeTyping = async (docId: string, rows: number) => {
    await ui.openNote(ada, docId);
    await ui.waitBodyLive(ada, docId);
    await expect(table(ada, docId).locator('img'), 'every picture is there').toHaveCount(rows * 3);
    await ui.body(ada, docId).focus();
    await caretInCell(ada, docId, rows, 2);
    const words = ' and a quick brown fox jumps over the lazy dog';
    const started = Date.now();
    await ada.page.keyboard.type(words);
    await expect(table(ada, docId).locator('tr').nth(rows)).toContainText(words.trim());
    return Date.now() - started;
  };
  const small = await timeTyping(await noteWithPicture('Small', sheetOf(1)), 1);
  const large = await timeTyping(await noteWithPicture('Large', sheetOf(20)), 20);
  expect(large, `sixty pictures type in ${large} ms against ${small} ms for three`).toBeLessThan(small * 2 + 1_000);
});

for (const [name, viewport] of [['side panel', PANEL], ['bb panel', BB_PANEL], ['phone', PHONE]] as const) {
  test(`j23-sheet: at a ${name}'s width the rows stack, each cell under its column title, the titles editable and no edges to drag @p:tech-9 @p:note-8 @evidence`, async ({ actors }) => {
    actors.solo('a stacked layout is one viewer\'s paint; sharing is the first leg\'s');
    const ada = await openShell(actors, 'ada', { viewport });
    const docId = await noteFrom(ada, 'Mood board', BOARD);
    await ada.goto(`/d/${docId}`);
    await ui.waitBodyLive(ada, docId);
    await expect(table(ada, docId)).toHaveCount(1);
    const stacked = await table(ada, docId).evaluate((element) => [...element.querySelectorAll('td')].map((cell) => ({
      display: getComputedStyle(cell).display,
      title: getComputedStyle(cell, '::before').content,
      width: Math.round(cell.getBoundingClientRect().width),
    })));
    const width = Math.round((await table(ada, docId).boundingBox())!.width);
    expect(stacked.map((cell) => cell.display), 'each cell is a row of its own').toEqual(stacked.map(() => 'block'));
    expect(stacked.map((cell) => cell.title), 'the first row sits under the titles themselves; later cells show theirs').toEqual(['none', 'none', 'none', '"Picture"', '"Type"', '"Notes"']);
    for (const cell of stacked) expect(Math.abs(cell.width - width), 'a stacked cell takes the whole width').toBeLessThanOrEqual(2);
    // Each title is its own cell, over the first row's cell in its column.
    const order = await table(ada, docId).evaluate((element) => [...element.querySelectorAll('th, td')]
      .map((cell) => ({ text: (cell.textContent ?? '').trim(), y: Math.round(cell.getBoundingClientRect().top) }))
      .sort((a, b) => a.y - b.y).map((cell) => cell.text).slice(0, 6));
    expect(order, 'each title over its column\'s first cell').toEqual(['Picture', '', 'Type', 'Serif', 'Notes', 'Like one huge serif line.']);
    await actors.checkpoint(`sheet-${viewport.width}`);

    // A title is edited where it is.
    await table(ada, docId).locator('th').nth(1).click();
    await ada.page.keyboard.press('End');
    await ada.page.keyboard.type(' face');
    await expect.poll(() => content(ada, docId), { message: 'the edited title is in the file', timeout: PEER_TIMEOUT }).toContain('| Picture | Type face | Notes |');

    // In one column there are no column edges to drag.
    await table(ada, docId).getByText('Serif', { exact: true }).click();
    await ada.page.waitForTimeout(500);
    await expect(ada.page.locator('[data-moss-table-resize-visible-handle]'), 'no column edges to drag').toHaveCount(0);
  });
}
