// j23-sheet-stacked (docs/design/sheet-page.md): at a side panel's, a bb panel's or a phone's width a Sheet's rows
// stack, each cell under its column title (an empty one under none), the titles still editable and no column edges to
// drag. Enter right after arrowing out of a note's last table, a Sheet's usual end, starts a line below it, and a click
// or tap under that table or the end-of-note key puts the caret on a line there, writing nothing until she types; a
// table made with / on a Sheet comes as its board's first one does. Apart from j23-sheet so each fits its CI shard.
//
// Notes are declared setup through the docs API.
// journey-legs: 5
import type { Actor, Actors } from '../lib/actors.ts';
import { APP_STATE_ATTR, SHEET_TABLE_ATTR } from '../lib/contract.ts';
import { expect, test, ui } from '../lib/test.ts';

const PEER_TIMEOUT = 10_000;
const PANEL = { width: 440, height: 900 };
const BB_PANEL = { width: 640, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };
const DESKTOP = { width: 1280, height: 900 };
const BOARD = ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif | Like one huge serif line. |', '|  | Sans | Wide and quiet. |', ''].join('\n');

/** Signed in with the Sheet experiment on. */
async function openShell(actors: Actors, who: string, viewport: typeof PHONE | typeof PANEL | typeof DESKTOP): Promise<Actor> {
  const actor = await actors.open(await actors.principal(who), { viewport, experiments: { 'sheet-page': true } });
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

for (const [name, viewport] of [['side panel', PANEL], ['bb panel', BB_PANEL], ['phone', PHONE]] as const) {
  test(`j23-sheet-stacked: at a ${name}'s width the rows stack, each cell under its column title, the titles editable and no edges to drag @p:tech-9 @p:note-8 @evidence`, async ({ actors }) => {
    actors.solo('a stacked layout is one viewer\'s paint; sharing is the first leg\'s');
    const ada = await openShell(actors, 'ada', viewport);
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

test('j23-sheet-stacked: Enter right after arrowing out of a note\'s last table starts a line below it, on an ordinary note and on a Sheet @p:note-8 @p:col-1', async ({ actors }) => {
  // One ArrowDown from a last table's last row leaves the caret at the root's end; Enter there crashed the editor
  // (moss's TabExitPlugin asked the root for its parent), which then showed no change until a reload.
  actors.solo('caret keys in one editor; no peer is involved');
  const ada = await openShell(actors, 'ada', DESKTOP);
  const TABLE = ['| Shapes | Fabrics |', '| --- | --- |', '| Wool | Linen |'].join('\n');
  for (const [kind, markdown] of [['an ordinary note', `Coats\n\n${TABLE}\n`], ['a Sheet', `---\npage: sheet\n---\nCoats\n\n${TABLE}\n`]] as const) {
    const docId = await noteFrom(ada, `Last table on ${kind}`, markdown);
    await ada.goto(`/d/${docId}`);
    await ui.waitBodyLive(ada, docId);
    await expect(table(ada, docId), 'a grid on a Sheet only').toHaveCount(kind === 'a Sheet' ? 1 : 0);
    const errors: string[] = [];
    const onError = (error: Error) => errors.push(error.message);
    ada.page.on('pageerror', onError);
    const last = ui.body(ada, docId).getByRole('cell', { name: 'Linen', exact: true });
    const box = (await last.boundingBox())!;
    await ada.page.mouse.click(box.x + box.width - 4, box.y + box.height / 2);
    // Lexical takes the first selectionchange after a click as the click's own.
    await ada.page.evaluate(() => new Promise((done) => {
      document.addEventListener('selectionchange', () => setTimeout(done, 50), { once: true });
      setTimeout(done, 500);
    }));
    await ada.page.keyboard.press('End');
    await ada.page.keyboard.press('ArrowDown');
    await ada.page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await ada.page.keyboard.press('Enter');
    await ada.page.keyboard.type('Below');
    await expect.poll(() => content(ada, docId), { message: `${kind}: the line is in the file, below the table`, timeout: PEER_TIMEOUT }).toMatch(/\| Wool \| Linen \|\n\nBelow\n?$/);
    await expect(ui.body(ada, docId).locator(':scope > p').last(), `${kind}: and on the page`).toHaveText('Below');
    ada.page.off('pageerror', onError);
    expect(errors, `${kind}: the editor did not crash`).toEqual([]);
  }
});

test('j23-sheet-stacked: a click or tap under a note\'s last table, or the end-of-note key, puts the caret on a line below it and writes nothing until she types; a / table on a Sheet comes as its board does @p:note-8', async ({ actors, browserName }) => {
  actors.solo('caret keys and a menu in one editor; no peer is involved');
  const TOPS = ['---', 'page: sheet', '---', '## Tops', '', '| Shapes | Fabrics |', '| --- | --- |', '| Wool | Linen |', ''].join('\n');
  // Playwright's WebKit takes a phone's taps; the end-of-note key is Cmd+ArrowDown on a Mac, Ctrl+End elsewhere.
  for (const viewport of browserName === 'webkit' ? [DESKTOP, PHONE] : [DESKTOP]) {
    const ada = await openShell(actors, 'ada', viewport);
    for (const how of ['under the table', 'the end-of-note key'] as const) {
      const docId = await noteFrom(ada, `Clothes, ${how}, ${viewport.width}`, TOPS);
      await ada.goto(`/d/${docId}`);
      await ui.waitBodyLive(ada, docId);
      const before = await content(ada, docId);
      if (how === 'under the table') {
        const box = (await table(ada, docId).boundingBox())!;
        if (viewport === PHONE) await ada.page.touchscreen.tap(box.x + 40, box.y + box.height + 60);
        else await ada.page.mouse.click(box.x + 40, box.y + box.height + 60);
      } else {
        await table(ada, docId).getByText('Wool', { exact: true }).click();
        await ada.page.keyboard.press(browserName === 'webkit' && viewport === DESKTOP ? 'Meta+ArrowDown' : 'Control+End');
      }
      await expect(ui.body(ada, docId), `${how}: the caret waits on a line under the table`).toHaveAttribute('data-line-below', '');
      await ada.page.waitForTimeout(1_000);
      expect(await content(ada, docId), `${how}: nothing is written before she types`).toBe(before);
      await ada.page.keyboard.type('## Shoes');
      await expect.poll(() => content(ada, docId), { message: `${how}: the heading starts a line below the table`, timeout: PEER_TIMEOUT }).toMatch(/\| Wool \| Linen \|\n\n## Shoes\n?$/);
      await expect(ui.body(ada, docId), `${how}: the line is real now`).not.toHaveAttribute('data-line-below', '');
    }
  }

  // A table made with / on a Sheet: empty column titles and one empty row, as "+ Note" makes the board's.
  const ada = await openShell(actors, 'ada', DESKTOP);
  const docId = await noteFrom(ada, 'Clothes, a second table', ['---', 'page: sheet', '---', '## Shoes', ''].join('\n'));
  await ada.goto(`/d/${docId}`);
  await ui.waitBodyLive(ada, docId);
  // A new line under the heading: a click past its end, then Enter.
  const heading = ui.body(ada, docId).getByRole('heading', { name: 'Shoes' });
  const at = (await heading.boundingBox())!;
  await ada.page.mouse.click(at.x + at.width - 4, at.y + at.height / 2);
  await ada.page.keyboard.press('Enter');
  await ada.page.keyboard.type('/');
  await expect(ada.page.locator('button[data-index]').first(), 'the / menu opens').toBeVisible();
  await ada.page.keyboard.type('table', { delay: 30 });
  await expect(ada.page.locator('button[data-index]').first()).toContainText('Table');
  await ada.page.keyboard.press('Enter');
  await expect.poll(() => content(ada, docId), { message: 'no title text and one row', timeout: PEER_TIMEOUT }).toMatch(/## Shoes\n\n(\| {2}){3}\|\n(\| --- ){3}\|\n(\| {2}){3}\|\n?$/);
});
