// j10-narrow-panel: Moss in a panel about 280 px wide on a desktop, with a mouse and no touch. Moss's top bar (with a
// comment, so it has its comments control) and its docked toolbar are wider than the panel: each scrolls sideways,
// so every control comes into reach by a wheel over the row, and the top bar's by keyboard focus too.
import type { Locator } from '@playwright/test';
import type { Actor, Viewport } from '../lib/actors.ts';
import { APP_STATE_ATTR } from '../lib/contract.ts';
import { unreachableControls } from '../lib/reach.js';
import { expect, test, ui } from '../lib/test.ts';

const PANEL_SIZE: Viewport = { width: 280, height: 700 };
const BIND_TIMEOUT = 15_000;
const TOP_ROW = '[data-top-bar] > div';
const DOCKED_BAR = '[data-floating-selection-toolbar].fixed';

/** Every control of the row is reachable at its centre once a person scrolls what they can scroll. */
async function expectReachable(actor: Actor, what: string, scope: string): Promise<void> {
  await expect.poll(() => actor.page.evaluate(unreachableControls, { scope }), { message: what + ': every control is reachable', timeout: 5_000 }).toEqual([]);
}

/** Whether the row's last control lies inside the row and the panel, to within a pixel (WebKit lays out on fractions). */
const lastInside = (row: Locator): Promise<boolean> =>
  row.evaluate((element) => {
    const last = [...element.querySelectorAll('button')].pop();
    if (!last) return false;
    const box = last.getBoundingClientRect();
    const frame = element.getBoundingClientRect();
    return box.left >= frame.left - 1 && box.right <= Math.min(frame.right, window.innerWidth) + 1;
  });

/** From the row's start, a wheel turned over it brings its last control fully into the panel. */
async function expectWheelReaches(actor: Actor, row: Locator, what: string): Promise<void> {
  await row.evaluate((el) => { el.scrollLeft = 0; });
  expect(await lastInside(row), what + ': the last control starts past the edge').toBe(false);
  const box = await row.boundingBox();
  if (!box) throw new Error(what + ' has no box');
  await actor.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await actor.page.mouse.wheel(0, 400);
  await expect.poll(() => lastInside(row), { message: what + ': a wheel brings the last control into the panel' }).toBe(true);
}

test('j10-narrow-panel 280x700 with a mouse: every control of the top bar and the docked toolbar comes into reach by wheel, and the top bar\'s by keyboard focus', async ({ actors }) => {
  actors.solo('one owner in one narrow panel: layout only');
  const principal = await actors.principal('ada');
  const ada = await actors.anonymous('/login', { label: 'ada', viewport: PANEL_SIZE });
  const page = ada.page;
  await ui.waitForLoginCard(ada);
  await ui.signInThroughCard(ada, principal);
  await page.waitForURL((at) => at.pathname !== '/login', { timeout: BIND_TIMEOUT });
  await page.locator('html[' + APP_STATE_ATTR + '="ready"]').waitFor({ state: 'attached', timeout: BIND_TIMEOUT });

  const docId = await ui.createNote(ada);
  await ui.typeTitle(ada, docId, 'Narrow panel', { enter: true });
  await page.keyboard.type('A note in a narrow panel.');
  await expect.poll(() => ui.fieldText(ada, docId, 'body')).toContain('A note in a narrow panel.');
  // A comment, so the top bar carries its comments control.
  await page.keyboard.press('Shift+Home');
  await page.locator('[data-floating-selection-toolbar]:not(.fixed)').getByRole('button', { name: 'Add comment', exact: true }).click();
  await page.keyboard.type('Is this readable?');
  await page.getByRole('button', { name: 'Submit comment', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Comments, 1 comment/ }), 'the top bar has its comments control').toHaveCount(1);
  await ui.body(ada, docId).click();
  await page.keyboard.press('End');
  await ui.waitAcked(ada, docId);

  const top = page.locator(TOP_ROW).first();
  await expectReachable(ada, 'the top bar', TOP_ROW);
  await expectWheelReaches(ada, top, 'the top bar');
  // Tab from the top bar's first control to its last: the focus scrolls the row to it.
  await top.evaluate((el) => { el.scrollLeft = 0; });
  const last = top.locator('button').last();
  const lastName = await last.getAttribute('aria-label');
  await top.locator('button').first().focus();
  for (let step = 0; step < 20 && (await page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? null)) !== lastName; step += 1) await page.keyboard.press('Tab');
  await expect(last, "the top bar's last control takes the focus").toBeFocused();
  await expect.poll(() => lastInside(top), { message: 'the focus brings it into the panel' }).toBe(true);

  // Moss's docked toolbar, shown while typing: reached here by scrolling and the wheel. Its buttons keep the Tab order
  // Moss gives them, unchanged.
  await ui.body(ada, docId).click();
  await page.keyboard.press('End');
  const docked = page.locator(DOCKED_BAR);
  await expect(docked, 'the docked toolbar shows while typing').toBeVisible();
  await expectReachable(ada, 'the docked toolbar', DOCKED_BAR);
  await expectWheelReaches(ada, docked, 'the docked toolbar');
});
