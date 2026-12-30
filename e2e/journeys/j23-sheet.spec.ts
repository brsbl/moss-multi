// j23-sheet (docs/design/sheet-page.md): a Sheet is an ordinary note with `page: sheet` and a table that fills the
// page. "+ Note" offers it; several pictures dropped or pasted at once go one per cell in the order given, a failed
// upload keeping its cell, in one undo step; its column widths are shared and written to the file, while an ordinary
// note's stay each person's own; Move left and Move right in the column menu keep the words of someone typing in the
// column, sent late or after time offline; at a side panel's or a phone's width the rows stack, each cell under its
// column title; and an agent's pull and push get the file back as written.
//
// Notes are declared setup through the docs API, and Ben's grant through the members API; the moves, drops and pastes
// are the browser's own.
// journey-legs: 4
import { readFileSync } from 'node:fs';
import type { LexicalEditor } from 'lexical';
import type { Actor, Actors } from '../lib/actors.ts';
import { APP_STATE_ATTR, PAGE_ATTR, SHEET_TABLE_ATTR } from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { expect, test, ui } from '../lib/test.ts';

const BIND_TIMEOUT = 15_000;
const UPLOAD_TIMEOUT = 20_000;
const PEER_TIMEOUT = 10_000;
const DESKTOP = { width: 1440, height: 1000 };
const PANEL = { width: 440, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };

interface Fixture { name: string; type: string }
const FIXTURES = new URL('../fixtures/media/', import.meta.url);
const PNG: Fixture = { name: 'pattern.png', type: 'image/png' };
const GIF: Fixture = { name: 'pattern.gif', type: 'image/gif' };
const JPG: Fixture = { name: 'pattern.jpg', type: 'image/jpeg' };
const WEBP: Fixture = { name: 'pattern.webp', type: 'image/webp' };
const payload = (files: Fixture[]) => files.map((file) => ({ ...file, base64: readFileSync(new URL(file.name, FIXTURES)).toString('base64') }));

const TITLES = ['Picture', 'Type', 'Notes'];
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
    const image = cell.querySelector('img');
    return image ? /[^/?#]+(?=[?#]|$)/.exec(image.getAttribute('src') ?? '')?.[0] ?? '' : (cell.textContent ?? '').trim();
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

/** A browser file drop at `target`: dragenter, dragover, then drop, carrying `files`. */
async function drop(actor: Actor, docId: string, files: Fixture[], target: { row: number; column: number }): Promise<boolean> {
  const cell = table(actor, docId).locator('tr').nth(target.row).locator('td, th').nth(target.column);
  const box = await cell.boundingBox();
  if (!box) throw new Error(`${actor.label}: the cell has no box`);
  return ui.body(actor, docId).evaluate((root, { files, x, y }) => {
    const data = new DataTransfer();
    for (const file of files) data.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
    const init = { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true };
    root.dispatchEvent(new DragEvent('dragenter', init));
    root.dispatchEvent(new DragEvent('dragover', init));
    const event = new DragEvent('drop', init);
    root.dispatchEvent(event);
    return event.defaultPrevented;
  }, { files: payload(files), x: box.x + Math.min(24, box.width / 2), y: box.y + Math.min(12, box.height / 2) });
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

/** The column menu on the cell holding `text` (or at a row and column), then one of its entries. */
async function columnMenu(actor: Actor, docId: string, at: string | { row: number; column: number }, entry: 'Move left' | 'Move right' | 'Delete column'): Promise<void> {
  const cell = typeof at === 'string' ? table(actor, docId).getByText(at, { exact: true }) : table(actor, docId).locator('tr').nth(at.row).locator('td, th').nth(at.column);
  await cell.click();
  await actor.page.getByRole('button', { name: 'Table actions', exact: true }).click();
  const menu = actor.page.getByRole('menu', { name: 'Table controls' });
  await expect(menu).toBeVisible();
  await menu.getByRole('menuitem', { name: entry, exact: true }).click();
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
  await actors.checkpoint('sheet-desktop');

  // One undo takes the whole drop back.
  await ui.waitAcked(ada, docId);
  await caretInCell(ada, docId, 1, 1);
  await ui.body(ada, docId).press('ControlOrMeta+z');
  await expect.poll(() => cells(ada, docId), { message: 'one undo takes back every dropped picture', timeout: PEER_TIMEOUT }).toEqual([
    TITLES,
    ['', 'Serif', 'Like one huge serif line.'],
    ['', 'Sans', 'Wide and quiet.'],
  ]);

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

test('j23-sheet: Move left and Move right keep the words of someone typing in the column, in flight or offline @p:col-1', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteFrom(ada, 'Moves', BOARD);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  await ui.openNote(ada, docId);
  await ui.waitBodyLive(ada, docId);
  const ben = await actors.open(benPrincipal, { viewport: DESKTOP, severable: true, path: `/d/${docId}` });
  await ui.waitBodyLive(ben, docId);
  const sever = ben.sever!;

  // Ben types in the Type column while Ada moves it right: his words are in flight until after the move lands.
  ben.expectReconnects(1, docId);
  sever.hold(docId);
  await caretInCell(ben, docId, 1, 1);
  await ben.page.keyboard.type(' slab');
  ben.typed({ docId, field: 'body', text: ' slab', ordered: false });
  await columnMenu(ada, docId, 'Serif', 'Move right');
  await expect.poll(() => cells(ada, docId), { timeout: PEER_TIMEOUT }).toEqual([
    ['Picture', 'Notes', 'Type'],
    ['', 'Like one huge serif line.', 'Serif'],
    ['', 'Wide and quiet.', 'Sans'],
  ]);
  sever.deliverHeld();
  for (const actor of [ada, ben]) {
    await expect.poll(() => cells(actor, docId), { message: `${actor.label}: Ben's words follow the column`, timeout: PEER_TIMEOUT }).toEqual([
      ['Picture', 'Notes', 'Type'],
      ['', 'Like one huge serif line.', 'Serif slab'],
      ['', 'Wide and quiet.', 'Sans'],
    ]);
  }

  // Ben goes offline and types in the Notes column; Ada moves it left; Ben comes back.
  ben.expectReconnects(1, docId);
  sever.blackhole();
  await caretInCell(ben, docId, 2, 1);
  await ben.page.keyboard.type(' Even.');
  ben.typed({ docId, field: 'body', text: ' Even.', ordered: false });
  await columnMenu(ada, docId, 'Wide and quiet.', 'Move left');
  sever.restore();
  for (const actor of [ada, ben]) {
    await expect.poll(() => cells(actor, docId), { message: `${actor.label}: words typed offline follow the column`, timeout: 30_000 }).toEqual([
      ['Notes', 'Picture', 'Type'],
      ['Like one huge serif line.', '', 'Serif slab'],
      ['Wide and quiet. Even.', '', 'Sans'],
    ]);
  }

  // A column deleted while Ben types in another one: both keep the same table, and his words.
  sever.hold(docId);
  await caretInCell(ben, docId, 1, 0);
  await ben.page.keyboard.type(' Bold.');
  ben.typed({ docId, field: 'body', text: ' Bold.', ordered: false });
  await columnMenu(ada, docId, { row: 1, column: 1 }, 'Delete column');
  sever.deliverHeld();
  for (const actor of [ada, ben]) {
    await expect.poll(() => cells(actor, docId), { message: `${actor.label}: the delete and Ben's words both land`, timeout: PEER_TIMEOUT }).toEqual([
      ['Notes', 'Type'],
      ['Like one huge serif line. Bold.', 'Serif slab'],
      ['Wide and quiet. Even.', 'Sans'],
    ]);
  }
  expect(await content(ada, docId)).toContain('| Like one huge serif line. Bold. |');

  // A second window of Ada's sees the same table.
  const ada2 = await actors.sameAs(ada, { viewport: DESKTOP, path: `/d/${docId}` });
  await ui.waitBodyLive(ada2, docId);
  await expect.poll(() => cells(ada2, docId), { timeout: PEER_TIMEOUT }).toEqual(await cells(ada, docId));
});

for (const [name, viewport] of [['side panel', PANEL], ['phone', PHONE]] as const) {
  test(`j23-sheet: at a ${name}'s width the rows stack, each cell under its column title @p:tech-9 @p:note-8 @evidence`, async ({ actors }) => {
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
    expect(stacked.map((cell) => cell.title), 'each cell shows its column title').toEqual(['"Picture"', '"Type"', '"Notes"', '"Picture"', '"Type"', '"Notes"']);
    for (const cell of stacked) expect(Math.abs(cell.width - width), 'a stacked cell takes the whole width').toBeLessThanOrEqual(2);
    await expect(table(ada, docId).locator('th').first(), 'the title row gives way to the titles over each cell').toBeHidden();
    await actors.checkpoint(`sheet-${viewport.width}`);
  });
}
