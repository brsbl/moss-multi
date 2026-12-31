// j07-frame-kept-photos (docs/design/sheet-page.md, Kept photos): in bb, opening a thread takes Moss Next's frame away
// at once, with no question, and the uploads on their way stop. Photos dropped on a Sheet are kept on the device from
// before the first upload starts, so the next open of that note offers the ones that didn't finish; Add them goes on
// from the next empty cell after the last one that landed, and nothing uploads by itself. While they upload, each open
// cell one will take shows a loading shape. The frame shard packages Moss Next and names it in MOSS_NEXT_PACKAGE.
import { readFileSync } from 'node:fs';
import type { Route } from '@playwright/test';
import { serveBbPlugin } from '../lib/bb-plugin.ts';
import { APP_STATE_ATTR } from '../lib/contract.ts';
import { expect, test } from '../lib/test.ts';

const PACKAGE = process.env.MOSS_NEXT_PACKAGE;
const BOOT_TIMEOUT = 30_000;
const UPLOAD_TIMEOUT = 20_000;
const BOARD = ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  |  |  |', '|  |  |  |', ''].join('\n');
const PNG = readFileSync(new URL('../fixtures/media/pattern.png', import.meta.url)).toString('base64');
const PHOTOS = Array.from({ length: 8 }, (_, at) => ({ name: 'photo-' + (at + 1) + '.png', type: 'image/png', base64: PNG }));
/** A photo's upload: bb's stand-in sends the app's path encoded in its own. */
const UPLOAD = /(?:\/|%2F)api(?:\/|%2F)docs(?:\/|%2F)[^/?&%]+(?:\/|%2F)assets(?:\?|%3F)/i;

// local-only: bb's part is served on loopback, and only CI's frame shard packages the plugin.
test('j07-frame-kept-photos: photos left uploading when bb opens a thread are offered on return, and Add them finishes them @local-only @p:note-8', async ({ actors, browser, stack }) => {
  actors.solo('one person drops photos on a board in bb, opens a thread, and comes back');
  test.skip(!PACKAGE && !process.env.CI, 'set MOSS_NEXT_PACKAGE to a package from pnpm build:bb-plugin');
  if (!PACKAGE) throw new Error('MOSS_NEXT_PACKAGE is not set: the frame shard packages Moss Next before the journeys');
  const person = await actors.principal('ada');
  // Declared setup, on the site: the Sheet switch on, and the board.
  const ada = await actors.open(person, { experiments: { 'sheet-page': true } });
  const made = await ada.context.request.post('/api/docs', { headers: { origin: new URL(stack.baseUrl).origin, 'content-type': 'application/json' }, data: { title: 'Board', markdown: BOARD } });
  expect(made.status(), 'the board is made').toBe(201);
  const docId = ((await made.json()) as { doc: { id: string } }).doc.id;
  const bb = await serveBbPlugin(PACKAGE, stack.baseUrl);
  const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
  try {
    const page = await context.newPage();
    const frame = page.frameLocator('iframe[title="Moss Next"]');
    const table = frame.locator('[data-editor-pane][data-doc-id="' + docId + '"] [data-body-binding] table[data-sheet-table]');
    const shown = () => table.evaluate((element) => [...element.querySelectorAll('img')].map((img) => /photo-\d+/.exec(img.getAttribute('src') ?? '')?.[0] ?? '?'));
    await page.goto(bb.page('/d/' + docId));
    const form = frame.getByRole('form', { name: 'Sign in', exact: true });
    await form.getByLabel('Email', { exact: true }).fill(person.email, { timeout: BOOT_TIMEOUT });
    await form.getByLabel('Password', { exact: true }).fill(person.password);
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(frame.locator('html[' + APP_STATE_ATTR + '="ready"]')).toBeAttached({ timeout: BOOT_TIMEOUT });
    await expect(table, 'the board opens in bb').toBeVisible({ timeout: BOOT_TIMEOUT });

    // The first two uploads go through; the rest are still on their way when the frame goes.
    let sent = 0;
    const held: Route[] = [];
    const hold = (route: Route) => {
      if (route.request().method() !== 'POST') return void route.fallback();
      if ((sent += 1) <= 2) return void route.continue().catch(() => {});
      held.push(route);
    };
    await context.route(UPLOAD, hold);
    const cell = table.locator('tr').nth(1).locator('td').first();
    const taken = await cell.evaluate((target, files) => {
      const data = new DataTransfer();
      for (const file of files) data.items.add(new File([Uint8Array.from(atob(file.base64), (c) => c.charCodeAt(0))], file.name, { type: file.type }));
      const rect = target.getBoundingClientRect();
      const x = rect.x + Math.min(24, rect.width / 2);
      const y = rect.y + Math.min(12, rect.height / 2);
      const under = target.ownerDocument.elementFromPoint(x, y)!;
      const init = { dataTransfer: data, clientX: x, clientY: y, bubbles: true, cancelable: true, composed: true };
      under.dispatchEvent(new DragEvent('dragenter', init));
      under.dispatchEvent(new DragEvent('dragover', init));
      const event = new DragEvent('drop', init);
      under.dispatchEvent(event);
      return event.defaultPrevented;
    }, PHOTOS);
    expect(taken, 'the board takes the drop').toBe(true);
    await expect.poll(shown, { message: 'the first two land', timeout: UPLOAD_TIMEOUT }).toEqual(['photo-1', 'photo-2']);
    await expect(table.locator('[data-sheet-coming]'), 'each open cell the rest will take shows a loading shape').toHaveCount(4);

    // Opening a thread in bb: the frame goes at once, and so do the uploads on their way.
    await page.evaluate(() => document.querySelector('iframe')!.remove());
    await context.unroute(UPLOAD, hold);
    // The browser drops what the frame had on its way.
    await Promise.all(held.map((route) => route.abort().catch(() => {})));

    // Back to the note: the card offers the six that didn't finish, and nothing uploads until she says.
    let after = 0;
    page.on('request', (request) => { if (request.method() === 'POST' && UPLOAD.test(request.url())) after += 1; });
    await page.goto(bb.page('/d/' + docId));
    const card = frame.locator('[data-kept-photos]');
    await expect(card, 'the card offers them').toHaveText(/6 photos didn’t finish uploading\./, { timeout: BOOT_TIMEOUT });
    expect(after, 'none sent by itself').toBe(0);
    await card.getByRole('button', { name: 'Add them', exact: true }).click();
    await expect.poll(shown, { message: 'all eight, in order, each once', timeout: UPLOAD_TIMEOUT * 2 }).toEqual(PHOTOS.map((photo) => photo.name.replace('.png', '')));
    await expect(card, 'nothing more is offered').toHaveCount(0);
    await expect(table.locator('[data-sheet-coming]'), 'no loading shape is left').toHaveCount(0);
    await expect.poll(async () => {
      const file = await (await ada.context.request.get('/api/docs/' + docId + '/content')).text();
      // Each picture by its path: ![name](path).
      return [...file.matchAll(/\]\([^)]*?(photo-\d+)[^)]*\)/g)].map((match) => match[1]!).sort();
    }, { message: 'the note names each photo once', timeout: UPLOAD_TIMEOUT }).toEqual(PHOTOS.map((photo) => photo.name.replace('.png', '')).sort());

    // A reload offers nothing again.
    await page.reload();
    await expect(table, 'the board opens again').toBeVisible({ timeout: BOOT_TIMEOUT });
    await page.waitForTimeout(1_500);
    await expect(card).toHaveCount(0);
  } finally {
    await context.close();
    await bb.close();
  }
  expect(bb.logged.filter((line) => /could not answer|failed its check/.test(line)), 'the plugin served every call').toEqual([]);
});
