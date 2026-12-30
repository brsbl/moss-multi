// j23-sheet (docs/design/sheet-page.md): a Sheet is an ordinary note with `page: sheet` whose tables fill the page,
// with headings and words between them. "+ Note" offers it, with an empty line above its table for an intro; several pictures dropped or pasted at once go one per cell in the order given, each as its
// upload ends, a failed upload keeping its cell, each loaded as the page loads it and drawn at its cell's width; where
// they go is held from the drop, by the cell, so words typed meanwhile are never covered, two people dropping at once
// lose nothing, and a picture that uploaded lands where she can see it when the table or its last column is deleted
// meanwhile or she switches notes; gifs, videos and tall pictures go the same way, and a cell copies into a note and
// back; its column widths, dragged with the mouse, are shared and written to the file, two people dragging different
// edges at once in windows of different sizes both keep theirs, and an ordinary note's stay each person's own; a Sheet
// of fifty-seven distinct pictures types as quickly as a small one; at a side panel's, a bb panel's or a phone's width the
// rows stack, each cell under its column title, the titles still editable and no column edges to drag; an agent's
// pull and push get the file back as written; and with the person's Sheet experiment off a Sheet is an ordinary note
// with a table that edits as one, a Sheet again in every window of theirs once they turn it on in Settings. Every
// table on a Sheet is a grid: pictures dropped on one go one per cell of that one, each shares its own widths, and
// each stacks on a phone.
//
// Notes are declared setup through the docs API, and Ben's grant through the members API; the drops, pastes, copies
// and typing are the browser's own.
// journey-legs: 13
import { readFileSync } from 'node:fs';
import type { LexicalEditor } from 'lexical';
import type { Route } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { APP_STATE_ATTR, PAGE_ATTR, SHEET_TABLE_ATTR } from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { SEND_TIMEOUT } from '../lib/unsent.ts';
import { expect, test, ui } from '../lib/test.ts';

const BIND_TIMEOUT = 15_000;
const UPLOAD_TIMEOUT = 20_000;
const PEER_TIMEOUT = 10_000;
const DESKTOP = { width: 1440, height: 1000 };
const PANEL = { width: 440, height: 900 };
const BB_PANEL = { width: 640, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };
const NARROWER = { width: 1100, height: 900 };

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
const FOUR = ['---', 'page: sheet', '---', '| A | B | C | D |', '| --- | --- | --- | --- |', '| a | b | c | d |', ''].join('\n');
const WITH_WORDS = ['---', 'page: sheet', '---', 'Words above the table.', '', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif |  |', ''].join('\n');
const WIDE = ['---', 'page: sheet', '---', '<!-- moss-table-column-widths: 300, 200, 400 -->', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif | Like one huge serif line. |', '|  | Sans | Wide and quiet. |', ''].join('\n');
const SECTIONS = ['---', 'page: sheet', '---', 'Clothes for the second act.', '', '## Tops', '', '| Shapes | Fabrics |', '| --- | --- |', '| Wool | Linen |', '', '## Shoes', '', 'Low and quiet.', '', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  |  |  |', ''].join('\n');
const FULL = ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |', '| x | x | x |', '| x | x | x |', '| x | x | x |', '| x | x |  |', ''].join('\n');

const SHEETS_ON = { 'sheet-page': true };

/** Signed in with the Sheet experiment on, unless `sheets` is false. */
async function openShell(actors: Actors, who: string, options: { viewport?: typeof PHONE | typeof DESKTOP; severable?: boolean; sheets?: boolean } = {}): Promise<Actor> {
  const actor = await actors.open(await actors.principal(who), { viewport: options.viewport ?? DESKTOP, severable: options.severable, experiments: { 'sheet-page': options.sheets ?? true } });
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

/** Each row's cells of the Sheet's table `index`: an image cell as its file name, else its text. */
const cells = (actor: Actor, docId: string, index = 0) => table(actor, docId).nth(index).evaluate((element) => [...(element as HTMLTableElement).rows].map((row) =>
  [...row.cells].map((cell) => {
    const media = cell.querySelector('img, video');
    const src = media?.getAttribute('src') ?? media?.querySelector('source')?.getAttribute('src') ?? '';
    return media ? /[^/?#]+(?=[?#]|$)/.exec(src)?.[0] ?? '' : (cell.textContent ?? '').trim();
  })));

/** Every picture and video in the Sheet's table, by file name, sorted. */
const media = (actor: Actor, docId: string) => table(actor, docId).evaluate((element) => [...element.querySelectorAll('img, video')].map((item) => {
  const src = item.getAttribute('src') ?? item.querySelector('source')?.getAttribute('src') ?? '';
  return /[^/?#]+(?=[?#]|$)/.exec(src)?.[0] ?? '';
}).sort());

/** Inside `actor`'s editor, as moss's table menu does: removes the first table, or the last column of every row. */
const removeFromTable = (actor: Actor, docId: string, what: 'table' | 'last column') => ui.body(actor, docId).evaluate((element, what) => {
  const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
  editor.update(() => {
    type Node = { getType(): string; getChildren(): Node[]; getLastChild(): Node | null; remove(): void };
    const root = editor.getEditorState()._nodeMap.get('root') as unknown as Node;
    const tableNode = root.getChildren().find((node) => node.getType() === 'table')!;
    if (what === 'table') tableNode.remove();
    else for (const row of tableNode.getChildren()) row.getLastChild()?.remove();
  }, { discrete: true });
}, what);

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
async function drop(actor: Actor, docId: string, files: Media[], target: { row: number; column: number; table?: number }): Promise<boolean> {
  const cell = table(actor, docId).nth(target.table ?? 0).locator('tr').nth(target.row).locator('td, th').nth(target.column);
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
 * narrower than its cell (or its own width, if smaller) without being held to Moss's height cap. Each is scrolled to,
 * as she would, and loads as the page loads it.
 */
const undrawn = (actor: Actor, docId: string) => table(actor, docId).evaluate(async (element) => {
  const problems: string[] = [];
  for (const image of [...element.querySelectorAll('img')]) {
    const name = /[^/?#]+(?=[?#]|$)/.exec(image.getAttribute('src') ?? '')?.[0] ?? '?';
    image.scrollIntoView({ block: 'center' });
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

/** The widths the Sheet's table `index` shows, as shares of the whole: its columns' set widths (WebKit gives a col no box). */
const shares = (actor: Actor, docId: string, index = 0) => table(actor, docId).nth(index).evaluate((element) => {
  const widths = [...element.querySelectorAll('col')].map((col) => parseFloat((col as HTMLElement).style.width) || 0);
  const total = widths.reduce((a, b) => a + b, 0);
  return widths.map((width) => Math.round((width / total) * 100));
});

/** Shows moss's edge between columns `column` and `column + 1` of table `index` and puts the mouse on it. */
async function edgeAt(actor: Actor, docId: string, column: number, index = 0): Promise<{ x: number; y: number }> {
  await ui.body(actor, docId).locator('table').nth(index).locator('th').nth(column).click();
  const handle = actor.page.getByRole('separator', { name: `Resize table columns ${column + 1} and ${column + 2}`, exact: true });
  await expect(handle, `${actor.label}: the column edge shows`).toBeVisible({ timeout: PEER_TIMEOUT });
  const box = (await handle.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await actor.page.mouse.move(at.x, at.y);
  return at;
}

/** A drag with the mouse of moss's edge between columns `column` and `column + 1` of table `index`, by `by` px. */
async function dragEdge(actor: Actor, docId: string, column: number, by: number, index = 0): Promise<void> {
  const { x, y } = await edgeAt(actor, docId, column, index);
  await actor.page.mouse.down();
  await actor.page.mouse.move(x + by / 2, y, { steps: 4 });
  await actor.page.mouse.move(x + by, y, { steps: 4 });
  await actor.page.mouse.up();
}

/** The widths the file writes, as shares of the whole. */
const sharesIn = (file: string): number[] | null => {
  const widths = /<!-- moss-table-column-widths: ([\d, ]+) -->/.exec(file)?.[1]?.split(', ').map(Number);
  if (!widths) return null;
  const total = widths.reduce((a, b) => a + b, 0);
  return widths.map((width) => Math.round((width / total) * 100));
};

const sha256 = async (text: string) => {
  const { createHash } = await import('node:crypto');
  return createHash('sha256').update(text).digest('hex');
};

test('j23-sheet: "+ Note" makes a Sheet; several pictures go one per cell, a failed one keeping its cell, each its own edit; dragged widths are shared and saved @p:col-1 @p:note-8 @p:R11 @p:agt-1 @p:tech-5 @evidence', async ({ actors }) => {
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
  // An empty line above the table takes an intro.
  const intro = ui.body(ada, made).locator(':scope > p').first();
  expect(await ui.body(ada, made).evaluate((root) => root.firstElementChild?.tagName), 'the Sheet opens with a line above its table').toBe('P');
  await intro.click();
  await ada.page.keyboard.type('What this board is for.');
  await expect.poll(() => content(ada, made), { message: 'the intro is in the file, above the table', timeout: PEER_TIMEOUT }).toMatch(/^---\npage: sheet\n---\nWhat this board is for\.\n\n\| /);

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
  const room = await table(ada, docId).locator('tr').nth(1).locator('td').evaluateAll((row) => row.map((cell) => {
    const style = getComputedStyle(cell);
    return Math.round(cell.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
  }));
  expect(Math.max(...room) - Math.min(...room), 'with no widths set, each column holds equally wide content').toBeLessThanOrEqual(1);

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

  // Each picture landed as its own edit: undo takes them back, one each, and redo puts them back.
  await ui.waitAcked(ada, docId);
  await caretInCell(ada, docId, 1, 1);
  const press = async (keys: string, times: number) => {
    for (let time = 0; time < times; time += 1) await ui.body(ada, docId).press(keys);
  };
  await press('ControlOrMeta+z', 3);
  const undone = [TITLES, ['', 'Serif', 'Like one huge serif line.'], ['', 'Sans', 'Wide and quiet.']];
  await expect.poll(() => cells(ada, docId), { message: 'undo takes back every dropped picture', timeout: PEER_TIMEOUT }).toEqual(undone);
  await press('ControlOrMeta+Shift+z', 3);
  await expect.poll(() => cells(ada, docId), { message: 'redo puts every picture back', timeout: PEER_TIMEOUT }).toEqual([
    TITLES,
    [PNG.name, 'Serif', 'Like one huge serif line.'],
    ['', 'Sans', 'Wide and quiet.'],
    [JPG.name, WEBP.name, ''],
  ]);
  await press('ControlOrMeta+z', 3);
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
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, path: `/d/${docId}`, experiments: SHEETS_ON });
  await ui.waitBodyLive(ben, docId);
  await dragEdge(ada, docId, 0, 150);
  await expect.poll(async () => { const [first, second] = await shares(ada, docId); return first! - second!; }, { message: 'Ada drags the first column wider', timeout: PEER_TIMEOUT }).toBeGreaterThan(5);
  const dragged = await shares(ada, docId);
  await expect.poll(() => shares(ben, docId), { message: 'Ben sees the widths Ada dragged', timeout: PEER_TIMEOUT }).toEqual(dragged);
  await ui.waitAcked(ada, docId);
  const saved = await content(ada, docId);
  expect(saved, 'the file keeps the widths, before the table').toMatch(/<!-- moss-table-column-widths: [\d, ]+ -->\n\| Picture \| Type \| Notes \|/);
  expect(sharesIn(saved), 'as she dragged them').toEqual(dragged);

  // An ordinary note's widths stay each person's own, and its file has none.
  const plain = await noteFrom(ada, 'Plain table', PLAIN);
  await ui.openNote(ada, plain);
  await ui.waitBodyLive(ada, plain);
  await grantDoc(ada, plain, benPrincipal, 'editor');
  await ben.goto(`/d/${plain}`);
  await ui.waitBodyLive(ben, plain);
  const benBefore = await ui.body(ben, plain).locator('table col').evaluateAll((cols) => cols.map((col) => (col as HTMLElement).style.width));
  await dragEdge(ada, plain, 0, 150);
  await ui.waitAcked(ada, plain);
  await ben.page.waitForTimeout(1_000);
  expect(await ui.body(ben, plain).locator('table col').evaluateAll((cols) => cols.map((col) => (col as HTMLElement).style.width)), 'Ben keeps his own widths').toEqual(benBefore);
  expect(await content(ada, plain), 'an ordinary note writes no widths').not.toContain('moss-table-column-widths');

  // An agent's pull and push: the file comes back as pushed, page: sheet and widths included.
  await ben.goto(`/d/${docId}`);
  await ui.waitBodyLive(ben, docId);
  const pulled = await content(ada, docId);
  const pushed = pulled.replace(/moss-table-column-widths: [\d, ]+ -->/, () => 'moss-table-column-widths: 400, 300, 300 -->').replace('Wide and quiet.', () => 'Wide, quiet and warm.');
  const push = await ada.context.request.post(`/api/docs/${docId}/push`, {
    headers: { origin: origin(ada), 'content-type': 'application/json' },
    data: { newText: pushed, baseHash: await sha256(pulled), baseText: pulled },
  });
  expect(push.status(), 'the push lands').toBe(200);
  await expect.poll(() => content(ada, docId), { message: 'the agent reads back what it pushed', timeout: PEER_TIMEOUT }).toBe(pushed.replace(/\n$/, ''));
  await expect.poll(() => shares(ben, docId), { message: 'Ben sees the pushed widths', timeout: PEER_TIMEOUT }).toEqual([40, 30, 30]);
});

test('j23-sheet: where pictures go is held from the drop: never over words typed meanwhile, two people dropping at once lose nothing; gifs, videos and tall pictures; a cell copies into a note and back @p:note-8 @p:col-1 @evidence', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteFrom(ada, 'Pictures', PICTURES);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, path: `/d/${docId}`, experiments: SHEETS_ON });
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

  // Both drop two pictures on the same empty cell at once: none is lost, every word stays, and both see the same
  // table (two that land in one cell before either has seen the other's stay there together, as in any table).
  const [adaTook, benTook] = await Promise.all([
    drop(ada, docId, [GIF, WEBP], { row: 2, column: 1 }),
    drop(ben, docId, [PNG, JPG], { row: 2, column: 1 }),
  ]);
  expect([adaTook, benTook], 'both editors take their drops').toEqual([true, true]);
  const all = [GIF.name, JPG.name, JPG.name, PNG.name, PNG.name, WEBP.name].sort();
  await expect.poll(() => media(ada, docId), { message: 'all four pictures land', timeout: UPLOAD_TIMEOUT }).toEqual(all);
  await expect.poll(() => media(ben, docId), { message: 'Ben has them all too', timeout: PEER_TIMEOUT }).toEqual(all);
  const rows = await cells(ada, docId);
  expect(rows.slice(0, 2), 'the words and the first pictures are as they were').toEqual([TITLES, [PNG.name, 'Serif', 'Ben was here']]);
  await expect.poll(() => cells(ben, docId), { message: 'both see the same table', timeout: PEER_TIMEOUT }).toEqual(rows);

  // Ada adds two rows with Moss's table actions, for these and for Ben's paste below.
  for (let added = 0; added < 2; added += 1) {
    await table(ada, docId).getByRole('cell', { name: 'Serif', exact: true }).click();
    await ada.page.getByRole('button', { name: 'Table actions', exact: true }).click();
    await ada.page.getByRole('menuitem', { name: 'Insert below', exact: true }).click();
  }
  await expect.poll(async () => (await cells(ben, docId)).length, { message: 'Ben sees the new rows', timeout: PEER_TIMEOUT }).toBe(rows.length + 2);
  // A gif, a video and a tall picture go one per cell too, each drawn as it is.
  const spot = firstEmpty(await cells(ada, docId));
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

test('j23-sheet: a Sheet of fifty-seven distinct pictures types as quickly as a small one @p:note-8', async ({ actors }) => {
  actors.solo('typing speed is one person\'s; sharing is the first leg\'s');
  const ada = await openShell(actors, 'ada');
  // Distinct pictures, one per cell, drawn in the page and uploaded to the note as declared setup, as an agent writes
  // the file: nineteen rows, so the small Sheet's three and these stay within a person's sixty uploads a minute.
  const sheetOf = (rows: number) => ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |',
    ...Array.from({ length: rows }, (_, row) => `| ${[0, 1, 2].map((column) => `![Picture ${row * 3 + column}](assets/p${row * 3 + column}.png)\\n\\nNote ${row * 3 + column}`).join(' | ')} |`), ''].join('\n');
  const noteWithPictures = async (title: string, rows: number) => {
    const docId = await noteFrom(ada, title, sheetOf(rows));
    const statuses = await ada.page.evaluate(async ({ docId, count }) => {
      const answers: number[] = [];
      for (let index = 0; index < count; index += 1) {
        const canvas = document.createElement('canvas');
        canvas.width = 320;
        canvas.height = 200 + (index % 5) * 40;
        const context = canvas.getContext('2d')!;
        context.fillStyle = `hsl(${(index * 37) % 360} 55% 60%)`;
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#222';
        context.font = '64px sans-serif';
        context.fillText(String(index), 24, 96);
        const blob = await new Promise<Blob>((done) => canvas.toBlob((made) => done(made!), 'image/png'));
        const answer = await fetch(`/api/docs/${docId}/assets?filename=p${index}.png`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: blob });
        answers.push(answer.status);
      }
      return answers;
    }, { docId, count: rows * 3 });
    expect(statuses, 'every picture uploads').toEqual(statuses.map(() => 201));
    return docId;
  };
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
  const small = await timeTyping(await noteWithPictures('Small', 1), 1);
  const large = await timeTyping(await noteWithPictures('Large', 19), 19);
  expect(large, `fifty-seven pictures type in ${large} ms against ${small} ms for three`).toBeLessThan(small * 2 + 1_000);
});

test('j23-sheet: two people dragging different column edges at once, in windows of different sizes, both keep theirs @p:col-1 @p:R11', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteFrom(ada, 'Four columns', FOUR);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { viewport: NARROWER, path: `/d/${docId}`, experiments: SHEETS_ON });
  await ui.waitBodyLive(ben, docId);
  // Both hold their edge down before either moves, so each drag spans the other's landing.
  const [adaEdge, benEdge] = await Promise.all([edgeAt(ada, docId, 0), edgeAt(ben, docId, 2)]);
  await Promise.all([ada.page.mouse.down(), ben.page.mouse.down()]);
  await Promise.all([ada.page.mouse.move(adaEdge.x + 60, adaEdge.y, { steps: 4 }), ben.page.mouse.move(benEdge.x - 40, benEdge.y, { steps: 4 })]);
  await Promise.all([ada.page.mouse.move(adaEdge.x + 120, adaEdge.y, { steps: 4 }), ben.page.mouse.move(benEdge.x - 80, benEdge.y, { steps: 4 })]);
  await ada.page.mouse.up();
  await expect.poll(async () => (await shares(ben, docId))[0]! > 25, { message: 'Ada\'s drag reaches Ben mid-drag', timeout: PEER_TIMEOUT }).toBe(true);
  await ben.page.mouse.up();
  await ui.waitAcked(ada, docId);
  await ui.waitAcked(ben, docId);
  await expect.poll(async () => {
    const [seen, his] = await Promise.all([shares(ada, docId), shares(ben, docId)]);
    return JSON.stringify(seen) === JSON.stringify(his);
  }, { message: 'both see the same widths', timeout: PEER_TIMEOUT }).toBe(true);
  const [a, b, c, d] = await shares(ada, docId);
  expect(a! > 25 && b! < 25, `Ada's drag kept: ${[a, b, c, d]}`).toBe(true);
  expect(c! < 25 && d! > 25, `Ben's drag kept: ${[a, b, c, d]}`).toBe(true);
  expect(Math.abs(a! + b! - 50) <= 1 && Math.abs(c! + d! - 50) <= 1, 'each drag moved only its own two columns').toBe(true);
  expect(sharesIn(await content(ada, docId)), 'the file keeps both').toEqual([a, b, c, d]);
});

test('j23-sheet: a picture that uploaded lands where she can see it, when the table or its last column is deleted meanwhile or she switches notes @p:note-8 @p:col-1', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const benPrincipal = await actors.principal('ben');
  // The newest note is the one her shell opens: the first one the leg works in.
  const full = await noteFrom(ada, 'Last column gone', FULL);
  const words = await noteFrom(ada, 'Table gone', WITH_WORDS);
  for (const docId of [words, full]) await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, path: `/d/${words}`, experiments: SHEETS_ON });

  // Ben deletes the whole table while Ada's pictures upload, and Ada selects words above it: they land after the
  // words, on new lines, and the words stay.
  await ui.openNote(ada, words);
  await ui.waitBodyLive(ada, words);
  await ui.waitBodyLive(ben, words);
  let release = await holdUploads(ada);
  expect(await drop(ada, words, [PNG, JPG], { row: 1, column: 0 }), 'the editor takes the drop').toBe(true);
  await removeFromTable(ben, words, 'table');
  await expect(table(ada, words), 'the table is gone for Ada').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await ui.body(ada, words).getByText('Words above the table.', { exact: true }).dblclick();
  await release();
  await expect.poll(() => ui.body(ada, words).locator('img').evaluateAll((images) => images.map((image) => /[^/?#]+(?=[?#]|$)/.exec(image.getAttribute('src') ?? '')?.[0])), { message: 'both pictures land at the end of the note', timeout: UPLOAD_TIMEOUT }).toEqual([PNG.name, JPG.name]);
  const file = await content(ada, words);
  expect(file, 'the words stay').toContain('Words above the table.');
  expect(file.indexOf(PNG.name), 'after the words').toBeGreaterThan(file.indexOf('Words above the table.'));

  // Ben deletes the last column while Ada's pictures for its last cell upload: they go on from where it was.
  await ui.openNote(ada, full);
  await ui.waitBodyLive(ada, full);
  await ben.goto(`/d/${full}`);
  await ui.waitBodyLive(ben, full);
  release = await holdUploads(ada);
  expect(await drop(ada, full, [PNG, JPG, WEBP], { row: 4, column: 2 }), 'the editor takes the drop').toBe(true);
  await removeFromTable(ben, full, 'last column');
  await expect.poll(async () => (await cells(ada, full))[0], { message: 'the column is gone for Ada', timeout: PEER_TIMEOUT }).toEqual(['Picture', 'Type']);
  await release();
  const landed = [JPG.name, PNG.name, WEBP.name].sort();
  await expect.poll(() => media(ada, full), { message: 'every picture lands', timeout: UPLOAD_TIMEOUT }).toEqual(landed);
  await expect.poll(() => media(ben, full), { message: 'for Ben too', timeout: PEER_TIMEOUT }).toEqual(landed);
  expect((await cells(ada, full)).slice(1, 5).flat(), 'nothing lands over words').toEqual(Array(8).fill('x'));

  // Ada switches to another note while her pictures upload: she is asked first, and Cancel keeps the Sheet open. Once
  // they have landed, the switch goes at once.
  const away = await noteFrom(ada, 'Elsewhere', 'Another note.\n');
  const sheet = await noteFrom(ada, 'Switched from', PICTURES);
  await ui.openNote(ada, sheet);
  await ui.waitBodyLive(ada, sheet);
  release = await holdUploads(ada);
  expect(await drop(ada, sheet, [PNG, JPG], { row: 1, column: 0 }), 'the editor takes the drop').toBe(true);
  const asked = answerLeave(ada, false);
  await sidebarRow(ada, away).click();
  expect(await asked, 'she is asked before the note goes').toContain('still uploading');
  expect(await ui.paneIds(ada), 'Cancel keeps the Sheet open').toContain(sheet);
  await release();
  await expect.poll(() => content(ada, sheet), { message: 'the pictures are in the Sheet', timeout: UPLOAD_TIMEOUT }).toMatch(new RegExp(`${PNG.name}[\\s\\S]*${JPG.name}`));
  await ui.openNote(ada, away);
});

const sidebarRow = (actor: Actor, docId: string) => actor.page.locator(`[data-sidebar-row][data-doc-id="${docId}"]`);

/** Answers the next leave question `answer` (leave anyway, or Cancel); resolves with what it asked. */
const answerLeave = (actor: Actor, answer: boolean): Promise<string> => new Promise((done) => {
  actor.page.once('dialog', (dialog) => {
    done(dialog.message());
    void (answer ? dialog.accept() : dialog.dismiss());
  });
});

/** Every question the page asks from now on, each answered Cancel. */
function questions(actor: Actor): string[] {
  const asked: string[] = [];
  actor.page.on('dialog', (dialog) => {
    asked.push(dialog.message());
    void dialog.dismiss();
  });
  return asked;
}

test('j23-sheet: pictures uploading in the right split ask before that pane leaves its note; an unrelated note is never held up, and leaving anyway adds nothing @p:note-8', async ({ actors }) => {
  actors.solo('one person\'s two panes; sharing is the first leg\'s');
  const ada = await openShell(actors, 'ada');
  const sheet = await noteFrom(ada, 'Uploading', PICTURES);
  const third = await noteFrom(ada, 'Third note', 'A third note.\n');
  const left = await noteFrom(ada, 'Left note', 'The left note.\n');
  // The left note in the left pane (the newest, which her shell opens), the Sheet in the right split.
  await ui.openNote(ada, left);
  await ui.waitBodyLive(ada, left);
  await sidebarRow(ada, sheet).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Open in Split Tab', exact: true }).click();
  await ui.waitBodyLive(ada, sheet);
  const release = await holdUploads(ada);
  expect(await drop(ada, sheet, [PNG, JPG], { row: 1, column: 0 }), 'the editor takes the drop').toBe(true);

  // The left pane goes to another note at once: its own note has nothing uploading.
  const asked = questions(ada);
  await ui.body(ada, left).click();
  await sidebarRow(ada, third).click();
  await ui.waitBodyLive(ada, third);
  expect(asked, 'nothing is asked for an unrelated note').toEqual([]);
  expect(await ui.paneIds(ada), 'and the Sheet stays in the split').toContain(sheet);

  // Closing the split asks; Cancel keeps it.
  await ada.page.getByRole('button', { name: 'Close right split tab', exact: true }).click();
  await expect.poll(() => asked.length, { message: 'closing the split asks first' }).toBe(1);
  expect(asked[0]).toContain('still uploading');
  expect(await ui.paneIds(ada), 'Cancel keeps the split').toContain(sheet);
  ada.page.removeAllListeners('dialog');

  // Leaving anyway closes it, and the pictures go nowhere.
  const left2 = answerLeave(ada, true);
  await ada.page.getByRole('button', { name: 'Close right split tab', exact: true }).click();
  await left2;
  await expect.poll(() => ui.paneIds(ada), { message: 'the split closes' }).not.toContain(sheet);
  await release();
  await ada.page.waitForTimeout(2_000);
  const file = await content(ada, sheet);
  expect(file, 'nothing lands in the Sheet').not.toContain(PNG.name);
  for (const docId of [third, left]) expect(await content(ada, docId), 'nor in another note').not.toContain(PNG.name);
});

test('j23-sheet: words typed offline in an empty cell and a picture dropped there meanwhile both stay, and an agent then writes in that cell and the next row @p:note-8 @p:col-1 @p:agt-1', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteFrom(ada, 'Pictures', PICTURES);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, path: `/d/${docId}`, severable: true, experiments: SHEETS_ON });
  await ui.waitBodyLive(ben, docId);

  // Ben goes offline and types in the first empty cell; Ada drops a picture on it meanwhile.
  ben.sever!.blackhole({ swallowCloses: true });
  ben.expectReconnects(1, docId);
  await ui.body(ben, docId).focus();
  await caretInCell(ben, docId, 1, 0);
  await ben.page.keyboard.type('Typed offline');
  expect(await drop(ada, docId, [PNG], { row: 1, column: 0 }), 'the editor takes the drop').toBe(true);
  await expect.poll(() => media(ada, docId), { message: 'Ada\'s picture lands', timeout: UPLOAD_TIMEOUT }).toEqual([PNG.name]);
  await ui.waitAcked(ada, docId);
  ben.sever!.restore();
  // His socket reopens after the outage, as in the other offline journeys, and only then sends what he typed: wait for
  // the server to ack it, then read both cells.
  await ui.waitAcked(ben, docId, SEND_TIMEOUT);
  const cell = (actor: Actor) => table(actor, docId).locator('tr').nth(1).locator('td').first().evaluate((element) => ({
    text: (element.textContent ?? '').trim(),
    pictures: element.querySelectorAll('img').length,
  }));
  for (const person of [ada, ben]) {
    await expect.poll(() => cell(person), { message: `${person.label}: both the words and the picture are in the cell`, timeout: PEER_TIMEOUT }).toEqual({ text: 'Typed offline', pictures: 1 });
  }

  // An agent writes under the picture, in its cell, and in the next row.
  const pulled = await content(ada, docId);
  const inCell = pulled.replace(`(assets/${PNG.name})`, () => `(assets/${PNG.name})\\n\\nUnder the picture`);
  const last = inCell.lastIndexOf('|  |  |  |');
  const pushed = `${inCell.slice(0, last)}| Next row |  |  |${inCell.slice(last + '|  |  |  |'.length)}`;
  expect(pushed, 'the agent edits the picture\'s cell and the next row').not.toBe(pulled);
  expect(pushed).toContain('Next row');
  const push = await ada.context.request.post(`/api/docs/${docId}/push`, {
    headers: { origin: origin(ada), 'content-type': 'application/json' },
    data: { newText: pushed, baseHash: await sha256(pulled), baseText: pulled },
  });
  expect(push.status(), `the push lands: ${await push.text()}`).toBe(200);
  await expect.poll(() => content(ada, docId), { message: 'the agent reads back what it pushed', timeout: PEER_TIMEOUT }).toBe(pushed.replace(/\n$/, ''));
  await expect.poll(() => cell(ben), { message: 'Ben sees the words under the picture', timeout: PEER_TIMEOUT }).toEqual({ text: 'Typed offlineUnder the picture', pictures: 1 });
});

test('j23-sheet: several files chosen at once land each as it uploads, and one whose answer is cut off keeps its cell without holding back the others @p:note-8', async ({ actors }) => {
  actors.solo('one person\'s pick; sharing is the first leg\'s');
  const ada = await openShell(actors, 'ada');
  const docId = await noteFrom(ada, 'Picked', PICTURES);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  // The second answer is cut off as it is read; the third waits until the first is seen in its cell.
  let posts = 0;
  let third: (() => void) | null = null;
  const thirdHeld = new Promise<void>((done) => { third = done; });
  await ada.page.route(/\/api\/docs\/[^/]+\/assets\?/, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    posts += 1;
    if (posts === 2) return route.fulfill({ status: 201, contentType: 'application/json', body: '{"relativePath":"assets/pat' });
    if (posts === 3) await thirdHeld;
    return route.continue();
  });
  await ui.body(ada, docId).focus();
  await caretInCell(ada, docId, 1, 0);
  // In a table cell moss's menu does not filter as she types, so she picks Media from the whole list.
  await ada.page.keyboard.type('/');
  await ada.page.locator('button[data-index]').filter({ hasText: /^Media/ }).first().click();
  const chooser = ada.page.waitForEvent('filechooser', { timeout: 10_000 });
  await ada.page.getByRole('option', { name: /From computer/ }).click();
  await (await chooser).setFiles([PNG, JPG, WEBP].map((file) => ({ name: file.name, mimeType: file.type, buffer: readFileSync(new URL(file.name, FIXTURES)) })));
  await expect.poll(() => media(ada, docId), { message: 'the first is in its cell while the third still uploads', timeout: UPLOAD_TIMEOUT }).toEqual([PNG.name]);
  third!();
  await expect.poll(() => cells(ada, docId), { message: 'the third lands after the cut-off one\'s cell', timeout: UPLOAD_TIMEOUT }).toEqual([TITLES, [PNG.name, 'Serif', ''], [WEBP.name, '', '']]);
  await ada.page.unroute(/\/api\/docs\/[^/]+\/assets\?/);
});

test('j23-sheet: with the Sheet experiment off a Sheet is an ordinary note with a table and edits as one; turned on in Settings it is a Sheet again in each of her windows, every word and width kept @p:note-8 @p:col-1', async ({ actors }) => {
  actors.solo('one person and her own second window: the switch is hers alone');
  const ada = await openShell(actors, 'ada', { sheets: false });
  const docId = await noteFrom(ada, 'Board', WIDE);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  await expect(ui.body(ada, docId).locator('table'), 'the table shows').toHaveCount(1);
  await expect(ui.pane(ada, docId), 'as an ordinary note').not.toHaveAttribute(PAGE_ATTR, 'sheet');
  await expect(table(ada, docId), 'not laid out as a Sheet').toHaveCount(0);
  await expect(ada.page.getByRole('button', { name: 'More kinds of note', exact: true }), '"+ Note" offers no Sheet').toHaveCount(0);
  const widthsOf = (file: string) => /<!-- moss-table-column-widths: ([\d, ]+) -->/.exec(file)?.[1] ?? null;
  const before = widthsOf(await content(ada, docId));
  expect(before, 'the file has its shared widths').not.toBeNull();

  // Edited while off: the words land and the file is still a Sheet with its widths.
  await ui.body(ada, docId).focus();
  await caretInCell(ada, docId, 1, 2);
  await ada.page.keyboard.type(' Edited while off.');
  await expect.poll(() => content(ada, docId), { message: 'the words are saved', timeout: PEER_TIMEOUT }).toContain('Like one huge serif line. Edited while off.');
  const file = await content(ada, docId);
  expect(file.startsWith('---\npage: sheet\n---\n'), 'still a Sheet in the file').toBe(true);
  expect(widthsOf(file), 'its widths kept').toBe(before);

  // Turned on in Settings: this window and her other one show the Sheet, words in place.
  const second = await actors.sameAs(ada, { path: `/d/${docId}`, viewport: DESKTOP });
  await ui.waitBodyLive(second, docId);
  await expect(ui.pane(second, docId), 'her other window shows an ordinary note too').not.toHaveAttribute(PAGE_ATTR, 'sheet');
  const settings = await ui.openSettings(ada);
  const sheets = settings.getByRole('switch', { name: 'Sheet pages', exact: true });
  await expect(sheets, 'the switch is off').toHaveAttribute('aria-checked', 'false');
  await sheets.click();
  await expect(sheets, 'and turns on').toHaveAttribute('aria-checked', 'true');
  await ada.page.keyboard.press('Escape');
  for (const window of [ada, second]) {
    await expect(ui.pane(window, docId), `${window.label}: a Sheet again`).toHaveAttribute(PAGE_ATTR, 'sheet', { timeout: PEER_TIMEOUT });
    await expect.poll(() => cells(window, docId), { message: `${window.label}: every word in its cell`, timeout: PEER_TIMEOUT }).toEqual([
      TITLES, ['', 'Serif', 'Like one huge serif line. Edited while off.'], ['', 'Sans', 'Wide and quiet.'],
    ]);
  }
  await expect(second.page.getByRole('button', { name: 'More kinds of note', exact: true }), '"+ Note" offers a Sheet in her other window').toHaveCount(1);
  expect(widthsOf(await content(ada, docId)), 'the widths are still the shared ones').toBe(before);
});

test('j23-sheet: every table on a Sheet is a grid, with headings and words between them; pictures dropped on one go one per cell of that one, each shares its own widths, and each stacks on a phone @p:note-8 @p:col-1', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteFrom(ada, 'Clothes', SECTIONS);
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  await expect(table(ada, docId), 'both tables are grids').toHaveCount(2);
  await expect(ui.body(ada, docId).getByRole('heading', { name: 'Shoes', exact: true }), 'with a heading between them').toBeVisible();
  const widths = await table(ada, docId).evaluateAll((tables) => tables.map((element) => Math.round(element.getBoundingClientRect().width)));
  expect(Math.abs(widths[0]! - widths[1]!), 'each fills the page').toBeLessThanOrEqual(2);

  // Pictures dropped on the second table go one per cell of that table; the first is left as it is.
  expect(await drop(ada, docId, [PNG, JPG], { row: 1, column: 0, table: 1 }), 'the editor takes the drop').toBe(true);
  await expect.poll(() => cells(ada, docId, 1), { message: 'one picture per cell of the second table', timeout: UPLOAD_TIMEOUT }).toEqual([TITLES, [PNG.name, JPG.name, '']]);
  expect(await cells(ada, docId, 0), 'the first table is as it was').toEqual([['Shapes', 'Fabrics'], ['Wool', 'Linen']]);

  // Each table shares its own widths: Ben sees the ones Ada drags, and the file keeps them before that table only.
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, path: `/d/${docId}`, experiments: SHEETS_ON });
  await ui.waitBodyLive(ben, docId);
  const firstBefore = await shares(ada, docId, 0);
  await dragEdge(ada, docId, 0, 150, 1);
  await expect.poll(async () => { const [first, second] = await shares(ada, docId, 1); return first! - second!; }, { message: 'Ada drags the second table\'s first column wider', timeout: PEER_TIMEOUT }).toBeGreaterThan(5);
  const dragged = await shares(ada, docId, 1);
  await expect.poll(() => shares(ben, docId, 1), { message: 'Ben sees the widths Ada dragged', timeout: PEER_TIMEOUT }).toEqual(dragged);
  expect(await shares(ben, docId, 0), 'and the first table\'s as they were').toEqual(firstBefore);
  await ui.waitAcked(ada, docId);
  const saved = await content(ada, docId);
  expect(saved.match(/moss-table-column-widths/g), 'one table has widths').toHaveLength(1);
  expect(saved.indexOf('moss-table-column-widths'), 'the second').toBeGreaterThan(saved.indexOf('## Shoes'));
  expect(sharesIn(saved), 'as she dragged them').toEqual(dragged);
  await dragEdge(ben, docId, 0, -120, 0);
  await expect.poll(async () => { const [first, second] = await shares(ada, docId, 0); return second! - first!; }, { message: 'Ada sees Ben narrow the first table\'s first column', timeout: PEER_TIMEOUT }).toBeGreaterThan(5);
  expect(await shares(ada, docId, 1), 'the second table keeps its widths').toEqual(dragged);
  await ui.waitAcked(ben, docId);
  await expect.poll(async () => (await content(ada, docId)).match(/moss-table-column-widths/g)?.length ?? 0, { message: 'each table\'s widths are in the file', timeout: PEER_TIMEOUT }).toBe(2);

  // On her phone each table stacks, each cell under its column's title.
  const phone = await actors.sameAs(ada, { path: `/d/${docId}`, viewport: PHONE });
  await ui.waitBodyLive(phone, docId);
  await expect(table(phone, docId)).toHaveCount(2);
  const stacked = await table(phone, docId).evaluateAll((tables) => tables.map((element) => [...element.querySelectorAll('td')].map((cell) => getComputedStyle(cell).display)));
  expect(stacked, 'every cell of each table is a row of its own').toEqual([['block', 'block'], ['block', 'block', 'block']]);
  await actors.checkpoint('sheet-sections');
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
    expect(stacked.map((cell) => cell.title), 'the first row sits under the titles themselves; later cells show theirs, an empty one none').toEqual(['none', 'none', 'none', 'none', '"Type"', '"Notes"']);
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
