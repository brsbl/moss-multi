// j23-sheet-stacked (docs/design/sheet-page.md): at a side panel's, a bb panel's or a phone's width a Sheet's rows
// stack, each cell under its column title (an empty one under none), the titles still editable and no column edges to
// drag. Apart from j23-sheet so each fits its CI shard.
//
// Notes are declared setup through the docs API.
// journey-legs: 3
import type { Actor, Actors } from '../lib/actors.ts';
import { APP_STATE_ATTR, SHEET_TABLE_ATTR } from '../lib/contract.ts';
import { expect, test, ui } from '../lib/test.ts';

const PEER_TIMEOUT = 10_000;
const PANEL = { width: 440, height: 900 };
const BB_PANEL = { width: 640, height: 900 };
const PHONE = { width: 390, height: 844, mobile: true };
const BOARD = ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif | Like one huge serif line. |', '|  | Sans | Wide and quiet. |', ''].join('\n');

/** Signed in with the Sheet experiment on. */
async function openShell(actors: Actors, who: string, viewport: typeof PHONE | typeof PANEL): Promise<Actor> {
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
