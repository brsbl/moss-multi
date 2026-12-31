// j10-phone-pictures (deviation 48): a note's pictures on a touch phone, at 390x844. A tap on a picture opens Moss's
// full view on the note's pictures at the one tapped, where the arrows and a sideways swipe go between them and a pinch
// zooms; the picture's bar (Add comment, Fullscreen, Delete) stays away after the tap and shows on a long press, whole on
// the screen and clear of the picture. A picture past a table's right edge loads without the table being scrolled
// sideways. A picture whose file reaches the server after the note opens shows a loading shape, then itself, unreloaded
// (deviation 51).
//
// Emulated, not a phone: the swipe, the pinch and the long press are CDP touches in Chromium only; WebKit covers the
// tap, the arrows, the close and the table.
// journey-legs: 2
import { readFileSync } from 'node:fs';
import type { CDPSession, Locator } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { expect, test, ui } from '../lib/test.ts';

const PHONE = { width: 390, height: 844, mobile: true };
const BIND_TIMEOUT = 15_000;
const PICTURE = readFileSync(new URL('../fixtures/media/pattern.png', import.meta.url));
const NAMES = ['front.png', 'side.png', 'far-right.png', 'below.png'];
const SOURCE = 'example.com/wiki/File:A_long_made_up_source_name_for_a_picture';
const NOTES = 'Made-up notes, long enough to widen their column: the grille, the lamps and the line of the roof';
const MARKDOWN = [
  'Reference pictures for a made-up board.',
  '',
  '| Front view of the made-up car | Side view of the made-up car | Notes on both views | Far right |',
  '| --- | --- | --- | --- |',
  `| ![front](assets/front.png) | ![side](assets/side.png) | ${NOTES} | ![far right](assets/far-right.png) |`,
  `| [${SOURCE}](https://example.com/a) | [${SOURCE}](https://example.com/b) | ${NOTES} | [c](https://example.com/c) |`,
  '',
  '![below](assets/below.png)',
].join('\n');

const LIGHTBOX = '[data-moss-media-lightbox]';

const center = async (target: Locator): Promise<{ x: number; y: number }> => {
  const box = (await target.boundingBox())!;
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

/** One touch gesture through Chromium's input pipeline: each step is where every finger is. */
async function touch(cdp: CDPSession, steps: { x: number; y: number }[][], holdMs = 0): Promise<void> {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: steps[0]! });
  if (holdMs) await new Promise((resolve) => setTimeout(resolve, holdMs));
  for (const points of steps.slice(1)) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points });
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

/** The picture's bar as a finger finds it: hidden in its block, and shown after a long press in a layer beside it. */
const BAR = '[data-picture-bar-layer] [data-media-node-header]';
const barHidden = (block: Locator) =>
  block.locator('[data-media-node-header]').evaluate((bar) => {
    const style = getComputedStyle(bar);
    return style.opacity === '0' && style.pointerEvents === 'none' && style.visibility === 'hidden';
  });

async function board(actors: Actors, baseUrl: string): Promise<{ id: string; ada: Actor }> {
  const ada = await actors.session(await actors.principal('ada'), { viewport: PHONE });
  const created = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown: MARKDOWN } });
  expect(created.status()).toBe(201);
  const { doc: { id } } = await created.json() as { doc: { id: string } };
  for (const name of NAMES) {
    const uploaded = await ada.context.request.post(`/api/docs/${id}/assets?filename=${name}`, {
      headers: { origin: baseUrl, 'content-type': 'image/png' }, data: PICTURE,
    });
    expect(uploaded.status(), `${name} is uploaded`).toBe(201);
  }
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id);
  await ada.observeEditor(id);
  return { id, ada };
}

test('j10-phone-pictures: a tap opens the full view on the note\'s pictures, a long press the bar, and a picture past a table\'s edge loads @p:tech-9', async ({ actors, stack, browserName }) => {
  actors.solo('one person on a phone reads her own reference pictures');
  const { id, ada } = await board(actors, stack.baseUrl);
  const page = ada.page;
  const body = ui.body(ada, id);
  const picture = (alt: string) => body.locator(`img[alt="${alt}"]`);
  const block = (alt: string) => body.locator(`[data-block-decorator-key]:has(img[alt="${alt}"])`);

  // The far-right picture is past the table's visible right edge, clipped by its sideways scroller, and loads all
  // the same.
  await expect.poll(() => picture('far right').evaluate((img) => ({
    past: img.getBoundingClientRect().left >= Math.min(window.innerWidth,
      (img.closest('.moss-table-scroll-viewport') ?? document.documentElement).getBoundingClientRect().right),
    loaded: (img as HTMLImageElement).naturalWidth > 0,
  })), { message: 'the picture past the table\'s right edge loads unscrolled', timeout: BIND_TIMEOUT }).toEqual({ past: true, loaded: true });

  // A tap: the full view, at the picture tapped, with the note's four pictures; the bar stays away.
  await picture('front').scrollIntoViewIfNeeded();
  await page.touchscreen.tap(...Object.values(await center(picture('front'))) as [number, number]);
  const lightbox = page.locator(LIGHTBOX);
  await expect(lightbox, 'a tap opens the full view').toBeVisible();
  await expect(lightbox).toContainText('1 / 4');
  await expect(lightbox.locator('img')).toHaveAttribute('src', /front\.png/);
  expect(await barHidden(block('front')), 'the tap leaves the bar away').toBe(true);
  await expect(page.locator(BAR)).toHaveCount(0);

  // The arrows go between the pictures.
  await lightbox.getByRole('button', { name: 'Next image' }).tap();
  await expect(lightbox).toContainText('2 / 4');
  await expect(lightbox.locator('img')).toHaveAttribute('src', /side\.png/);

  if (browserName === 'chromium') {
    const cdp = await ada.context.newCDPSession(page);
    const at = await center(lightbox.locator('img'));
    // A swipe to the left: the next picture.
    await touch(cdp, Array.from({ length: 6 }, (_, i) => [{ x: at.x + 60 - i * 30, y: at.y }]));
    await expect(lightbox, 'a swipe goes to the next picture').toContainText('3 / 4');
    // Two fingers apart: the picture zooms, and the view stays on it.
    const zoomAt = await center(lightbox.locator('img'));
    await touch(cdp, Array.from({ length: 6 }, (_, i) => [{ x: zoomAt.x - 10 - i * 12, y: zoomAt.y }, { x: zoomAt.x + 10 + i * 12, y: zoomAt.y }]));
    await expect.poll(() => lightbox.locator('img').evaluate((img) => img.style.transform), { message: 'a pinch zooms' }).toMatch(/scale\((?!1\))/);
    await expect(lightbox).toContainText('3 / 4');
    await cdp.detach();
  }

  await lightbox.getByRole('button', { name: 'Close lightbox' }).tap();
  await expect(lightbox).toHaveCount(0);
  expect(await barHidden(block('front')), 'closed, the picture is uncovered').toBe(true);
  await expect(page.locator(BAR)).toHaveCount(0);
  // The hidden bar's buttons are out of a keyboard's reach: focus passes them by.
  const hiddenDelete = block('front').getByRole('button', { name: 'Delete', includeHidden: true });
  await hiddenDelete.evaluate((button) => (button as HTMLButtonElement).focus());
  expect(await hiddenDelete.evaluate((button) => document.activeElement === button), 'the hidden Delete takes no focus').toBe(false);

  if (browserName === 'chromium') {
    // A long press: the bar, whose Delete removes the picture; no full view opens.
    const cdp = await ada.context.newCDPSession(page);
    const at = await center(picture('front'));
    await touch(cdp, [[at]], 800);
    await cdp.detach();
    const bar = page.locator(BAR);
    await expect(bar, 'a long press shows the bar').toBeVisible();
    await expect(lightbox).toHaveCount(0);
    const [shown, under] = [(await bar.boundingBox())!, (await picture('front').boundingBox())!];
    expect(shown.x >= 0 && shown.y >= 0 && shown.x + shown.width <= PHONE.width && shown.y + shown.height <= PHONE.height,
      'the bar is whole on the screen').toBe(true);
    expect(shown.y >= under.y + under.height || shown.y + shown.height <= under.y, 'the bar stands clear of the picture').toBe(true);
    await bar.getByRole('button', { name: 'Delete' }).tap();
    await expect(picture('front'), 'the bar\'s Delete removes the picture').toHaveCount(0);
  }
});

test('j10-phone-pictures: a picture uploaded after its note opens shows a loading shape, then itself @p:tech-9', async ({ actors, stack }) => {
  actors.solo('an agent writes a note, then uploads its picture');
  const ada = await actors.session(await actors.principal('ada'), { viewport: PHONE });
  const created = await ada.context.request.post('/api/docs', {
    headers: { origin: stack.baseUrl }, data: { markdown: 'A picture still on its way.\n\n![late](assets/late.png)' },
  });
  expect(created.status()).toBe(201);
  const { doc: { id } } = await created.json() as { doc: { id: string } };
  // The picture's file is not there yet: its load and the asks after it answer 404 until the upload.
  ada.expectHttp(404, /\/assets\/late\.png/);
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id);
  const body = ui.body(ada, id);
  const waiting = body.getByRole('img', { name: 'Loading picture' });
  await expect(waiting, 'the picture not on the server yet shows a loading shape').toBeVisible({ timeout: BIND_TIMEOUT });
  await expect(body).not.toContainText('could not be found');
  await ada.page.evaluate(() => { (window as { stayed?: boolean }).stayed = true; });

  const uploaded = await ada.context.request.post(`/api/docs/${id}/assets?filename=late.png`, {
    headers: { origin: stack.baseUrl, 'content-type': 'image/png' }, data: PICTURE,
  });
  expect(uploaded.status()).toBe(201);
  await expect.poll(() => body.locator('img[alt="late"]').evaluate((img) => (img as HTMLImageElement).naturalWidth).catch(() => 0),
    { message: 'the picture shows once its file arrives', timeout: 30_000 }).toBeGreaterThan(0);
  await expect(waiting).toHaveCount(0);
  expect(await ada.page.evaluate(() => (window as { stayed?: boolean }).stayed), 'with no reload').toBe(true);
});
