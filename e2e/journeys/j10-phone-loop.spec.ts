// j10-phone-loop: the owner's own loop on a touch phone (PRODUCT Viewports), at 390x844 and at 360x740. The owner
// signs in on the card, makes a note from the notes panel, titles it, types a long body with a list and a checkbox,
// puts a picture in and writes under it, raises the keyboard, formats a selection from Moss's selection toolbar,
// comments on it and answers in the thread, undoes, pins, searches, makes a second note, switches back, goes back,
// trashes a note, turns the phone with the keyboard up, loses and regains the connection, and makes a folder with a
// subfolder. Every press is a tap, and the controls on screen pass the reach test at their centres.
//
// Emulated, not a phone: the keyboard is a stand-in visual viewport (fakeKeyboard), the text comes from Playwright's
// keyboard, a selection is set with a DOM range, undo is the historyUndo input a keyboard's undo key or a shake sends,
// and the long press is a CDP touch in Chromium only (WebKit opens the row menu from More actions).
// journey-legs: 2
import { readFileSync } from 'node:fs';
import type { Locator } from '@playwright/test';
import type { Actor, Viewport } from '../lib/actors.ts';
import { APP_STATE_ATTR, BOTTOM_REGION_ATTR, CONNECTION_BANNER_ATTR, NAMES, SIDEBAR_ROW_ATTR } from '../lib/contract.ts';
import { layoutFit, unreachableControls } from '../lib/reach.js';
import { expect, test, ui } from '../lib/test.ts';

const PHONES: Viewport[] = [{ width: 390, height: 844, mobile: true }, { width: 360, height: 740, mobile: true }];
const BIND_TIMEOUT = 15_000;
const RECOVER_TIMEOUT = 30_000;
const PICTURE = readFileSync(new URL('../fixtures/media/pattern.png', import.meta.url));
/** The notes panel while it overlays the note (below 640 px). */
const PANEL = '[data-overlay-surface]';
/** Moss's selection toolbar; its docked bottom toolbar is the one fixed by class. */
const SELECTION_BAR = '[data-floating-selection-toolbar]:not(.fixed)';
const DOCKED_BAR = '[data-floating-selection-toolbar].fixed';
/** An on-screen keyboard's height, and how far Safari pans the page up over it to keep the caret in view. */
const KEYBOARD = 336;
const PAN = 120;
const LANDSCAPE_KEYBOARD = 200;

/**
 * Stands in for the visual viewport, in iOS Safari's shape: with a keyboard up the layout viewport stays and the
 * visual one is shorter by the keyboard, panned down by `pan`. Without one it reads the real viewport, and a real
 * resize (a turn of the phone) still reaches the page. `window.keyboard(next)` raises, pans or dismisses it.
 */
function fakeKeyboard(): void {
  const real = window.visualViewport;
  if (!real) return;
  const fake = new EventTarget();
  let keyboard: { covers: number; pan: number } | null = null;
  const keys = ['height', 'offsetTop', 'width', 'offsetLeft', 'pageTop', 'pageLeft', 'scale'] as const;
  for (const key of keys) {
    Object.defineProperty(fake, key, {
      get: () => (keyboard && key === 'height' ? window.innerHeight - keyboard.covers : keyboard && key === 'offsetTop' ? keyboard.pan : real[key]),
    });
  }
  for (const type of ['resize', 'scroll']) real.addEventListener(type, () => fake.dispatchEvent(new Event(type)));
  Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => fake });
  Object.assign(window, {
    keyboard: (next: { covers: number; pan: number } | null) => {
      const pan = !!keyboard && !!next && next.covers === keyboard.covers;
      keyboard = next;
      fake.dispatchEvent(new Event(pan ? 'scroll' : 'resize'));
    },
  });
}

const keyboard = (actor: Actor, next: { covers: number; pan: number } | null): Promise<void> =>
  actor.page.evaluate((next) => (window as unknown as { keyboard: (n: typeof next) => void }).keyboard(next), next);

/** How far the note's text, Moss's docked toolbar and the pane's bottom row (the Saving cue's) stand off the bottom. */
type Bottoms = { canvas: number; docked: number; region: number };
const bottoms = (actor: Actor, docId: string): Promise<Bottoms> =>
  ui.pane(actor, docId).evaluate((pane, { docked, region }) => {
    const off = (el: Element | null) => (el ? Math.round(window.innerHeight - el.getBoundingClientRect().bottom) : Number.NaN);
    const canvas = pane.querySelector('[data-editor-canvas]');
    return { canvas: canvas ? Math.round(parseFloat(getComputedStyle(canvas).marginBottom)) : Number.NaN, docked: off(document.querySelector(docked)), region: off(pane.querySelector('[' + region + ']')) };
  }, { docked: DOCKED_BAR, region: BOTTOM_REGION_ATTR });

/** All three stand `by` px higher than at `base`, and the root says what the keyboard covers. */
async function expectLifted(actor: Actor, docId: string, base: Bottoms, by: number, what: string): Promise<void> {
  await expect.poll(async () => {
    const now = await bottoms(actor, docId);
    const inset = await actor.page.evaluate(() => document.documentElement.style.getPropertyValue('--keyboard-inset'));
    return { inset, canvas: now.canvas - base.canvas, docked: now.docked - base.docked, region: now.region - base.region };
  }, { message: what + ': the text, the docked toolbar and the bottom row stand above the keyboard', timeout: 5_000 }).toEqual({ inset: by ? by + 'px' : '', canvas: by, docked: by, region: by });
}

/** Every control on screen (or in scope) is on screen at its centre and nothing covers it. */
async function expectReachable(actor: Actor, what: string, scope: string | null = null): Promise<void> {
  await expect.poll(() => actor.page.evaluate(unreachableControls, { scope }), { message: what + ': every control is reachable', timeout: 5_000 }).toEqual([]);
}

/** Selects the first occurrence of the needle in the body with a DOM range, standing in for a long press on a word. */
async function selectText(actor: Actor, docId: string, needle: string): Promise<void> {
  await ui.body(actor, docId).evaluate((editor, needle) => {
    const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = (node as Text).data.indexOf(needle);
      if (at < 0) continue;
      (editor as HTMLElement).focus();
      node.parentElement?.scrollIntoView({ block: 'center' });
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + needle.length);
      getSelection()?.removeAllRanges();
      getSelection()?.addRange(range);
      return;
    }
    throw new Error('no text holds ' + needle);
  }, needle);
}

/** Puts the caret at the end of the block holding the needle. */
async function caretAfter(actor: Actor, docId: string, needle: string): Promise<void> {
  await selectText(actor, docId, needle);
  await actor.page.keyboard.press('End');
}

const bodyText = (actor: Actor, docId: string): Promise<string> => ui.fieldText(actor, docId, 'body');
const row = (actor: Actor, docId: string): Locator => actor.page.locator('[' + SIDEBAR_ROW_ATTR + '][' + NAMES.docId + '="' + docId + '"]').first();
const banner = (actor: Actor, docId: string): Locator => ui.pane(actor, docId).locator('[' + CONNECTION_BANNER_ATTR + ']');

/** The notes panel's toggle in the note's top bar. */
async function openPanel(actor: Actor): Promise<void> {
  await actor.page.getByRole('button', { name: 'Show notes panel', exact: true }).first().tap();
  await expect(actor.page.locator(PANEL), 'the notes panel lies over the note').toBeVisible();
}

/** A long press with a real touch, through Chromium's input pipeline, as a finger holds a row. */
async function longPress(actor: Actor, target: Locator): Promise<void> {
  const box = await target.boundingBox();
  if (!box) throw new Error('the row is not on screen');
  const cdp = await actor.context.newCDPSession(actor.page);
  const point = { x: box.x + box.width / 3, y: box.y + box.height / 2 };
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await actor.page.waitForTimeout(800);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

for (const PHONE of PHONES) {
  test('j10-phone-loop ' + PHONE.width + 'x' + PHONE.height + ': the owner signs in, writes a note with a list, a checkbox and a picture, formats, comments, undoes, pins, searches, switches, trashes, turns the phone with the keyboard up, loses the connection and makes a subfolder, all by touch', async ({ actors, browserName }) => {
    actors.solo('one owner on one phone: the loop is her own; co-editing on a phone is j10-stranger-phone');
    const principal = await actors.principal('ada');
    const ada = await actors.anonymous('/login', { label: 'ada', viewport: PHONE, severable: true });
    const page = ada.page;
    await ada.context.addInitScript(fakeKeyboard);
    await page.reload();
    await ui.waitForLoginCard(ada);
    // The sign-in card's fields are under 16 px: on iOS the viewport tag keeps them from zooming the page, from the
    // first paint (host/viewport.ts VIEWPORT_SCRIPT).
    const tag = await page.evaluate(() => ({
      ios: /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1),
      content: document.querySelector('meta[name=viewport]')?.getAttribute('content') ?? '',
    }));
    expect(tag.content.includes('maximum-scale=1'), 'the sign-in card has the viewport tag iOS needs').toBe(tag.ios);
    await ui.signInThroughCard(ada, principal, { tap: true });
    await page.waitForURL((at) => at.pathname !== '/login', { timeout: BIND_TIMEOUT });
    await page.locator('html[' + APP_STATE_ATTR + '="ready"]').waitFor({ state: 'attached', timeout: BIND_TIMEOUT });
    await expect(page.locator(PANEL), 'with no note open the notes panel shows').toBeVisible();
    await expectReachable(ada, 'the notes panel', PANEL);

    // + Note: the note opens and the panel steps aside for it.
    const docId = await ui.createNote(ada, { tap: true });
    await expect(page.locator(PANEL), '+ Note puts the panel away').toHaveCount(0);
    await ui.typeTitle(ada, docId, 'Reference pictures', { enter: true });
    // Paced like a person typing, under the socket's write rate (WRITE_RATE, 300 writes in 5 s).
    for (let i = 1; i <= 30; i += 1) {
      await page.keyboard.type('Line ' + i + ' about a quick brown fox.');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(600);
    }
    await page.keyboard.type('- first item');
    await page.keyboard.press('Enter');
    await page.keyboard.type('second item');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await page.keyboard.type('[] a task');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Enter');
    await expect(ui.body(ada, docId).locator('li'), 'two list items and a checkbox').toHaveCount(3);
    await expect(ui.body(ada, docId).getByRole('checkbox'), 'the checkbox item').toHaveCount(1);

    // A picture from the phone, then text under it.
    await page.keyboard.type('/media');
    await page.locator('button[data-index]').filter({ hasText: /^Media/ }).first().tap();
    const chooser = page.waitForEvent('filechooser', { timeout: BIND_TIMEOUT });
    await page.getByRole('option', { name: /From computer/ }).tap();
    await (await chooser).setFiles({ name: 'pattern.png', mimeType: 'image/png', buffer: PICTURE });
    const picture = ui.body(ada, docId).locator('img');
    await expect(picture, 'the picture lands').toHaveCount(1, { timeout: BIND_TIMEOUT });
    await expect.poll(() => picture.evaluate((img) => (img as HTMLImageElement).naturalWidth), { message: 'the picture decodes', timeout: BIND_TIMEOUT }).toBeGreaterThan(0);
    await page.keyboard.type('Written under the picture.');
    await expect.poll(() => bodyText(ada, docId)).toContain('Written under the picture.');

    // Typing mid-note: the text stops above Moss's docked toolbar instead of running under it.
    await caretAfter(ada, docId, 'Line 20 about');
    const docked = page.locator(DOCKED_BAR);
    await expect(docked, 'the docked toolbar shows while typing').toBeVisible();
    const canvasBottom = await ui.pane(ada, docId).locator('[data-editor-canvas]').evaluate((el) => el.getBoundingClientRect().bottom);
    const dockedTop = await docked.evaluate((el) => el.getBoundingClientRect().top);
    expect(canvasBottom, 'no note text runs under the bottom row').toBeLessThanOrEqual(dockedTop);
    await expectReachable(ada, 'typing with the docked toolbar', DOCKED_BAR + ', [data-top-bar]');

    // The keyboard comes up, Safari pans the page over it, and it goes away again.
    await ui.waitAcked(ada, docId);
    const portrait = await bottoms(ada, docId);
    await keyboard(ada, { covers: KEYBOARD, pan: 0 });
    await expectLifted(ada, docId, portrait, KEYBOARD, 'the keyboard up');
    await expectReachable(ada, 'the keyboard up', DOCKED_BAR);
    await keyboard(ada, { covers: KEYBOARD, pan: PAN });
    await expectLifted(ada, docId, portrait, KEYBOARD - PAN, 'the page panned over the keyboard');
    await keyboard(ada, null);
    await expectLifted(ada, docId, portrait, 0, 'the keyboard dismissed');

    // Select and format from Moss's selection toolbar, every control of it in reach.
    await selectText(ada, docId, 'quick brown');
    const selectionBar = page.locator(SELECTION_BAR);
    await expect(selectionBar, 'the selection toolbar opens').toBeVisible();
    await expectReachable(ada, 'the selection toolbar', SELECTION_BAR);
    await selectionBar.getByRole('button', { name: 'Toggle bold', exact: true }).tap();
    await expect(ui.body(ada, docId).locator('strong', { hasText: 'quick brown' }), 'the selection is bold').toHaveCount(1);

    // Comment on a selection, then open the thread from its gutter icon and answer it.
    await selectText(ada, docId, 'Line 2 about');
    await page.locator(SELECTION_BAR).getByRole('button', { name: 'Add comment', exact: true }).tap();
    const composer = page.getByRole('dialog', { name: 'Add comment' });
    await expect(composer, 'the comment composer opens').toBeVisible();
    await page.keyboard.type('Is this the right picture?');
    await expectReachable(ada, 'the comment composer', '[role=dialog]');
    await page.getByRole('button', { name: 'Submit comment', exact: true }).tap();
    await expect(composer).toBeHidden();
    const gutter = page.getByRole('button', { name: 'View comment', exact: true }).first();
    await expect(gutter, 'the comment icon is on screen').toBeInViewport({ ratio: 1 });
    // The icon stands in the right margin: clear of the text, so a tap on the text at its edge reaches the text.
    const icon = await gutter.boundingBox();
    const text = await ui.body(ada, docId).boundingBox();
    if (!icon || !text) throw new Error('the comment icon or the text has no box');
    expect(icon.x, 'the comment icon stands clear of the text').toBeGreaterThanOrEqual(text.x + text.width - 0.5);
    const edge = { x: text.x + text.width - 3, y: icon.y + icon.height / 2 };
    expect(await ui.body(ada, docId).evaluate((body, at) => body.contains(document.elementFromPoint(at.x, at.y)), edge), 'a tap on the text beside the icon reaches the text').toBe(true);
    await gutter.tap();
    await expect(page.getByText('Is this the right picture?').last(), 'the thread opens').toBeVisible();
    await page.keyboard.type('Yes, keep it.');
    await expectReachable(ada, 'the open thread', '[role=dialog]');
    expect(await ui.body(ada, docId).evaluate((el) => el.getBoundingClientRect().left), "the note's left edge stays on screen").toBeGreaterThanOrEqual(0);
    expect((await page.evaluate(layoutFit, { selector: null })).overflowX, 'the thread does not push the page sideways').toBe(0);
    await page.getByRole('dialog').getByRole('button', { name: 'Submit comment', exact: true }).tap();
    await expect(page.getByText('Yes, keep it.').last(), 'the reply is in the thread').toBeVisible();
    await page.keyboard.press('Escape');

    // Undo as a phone asks for it: the historyUndo input a keyboard's undo key or a shake sends.
    await caretAfter(ada, docId, 'Written under the picture.');
    await page.keyboard.type(' Typo');
    await expect.poll(() => bodyText(ada, docId)).toContain(' Typo');
    await ui.body(ada, docId).evaluate((el) => el.dispatchEvent(new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true })));
    await expect.poll(() => bodyText(ada, docId), { message: 'undo takes the typo back' }).not.toContain(' Typo');

    // The notes panel: the pin shows without hover and takes a tap; search finds the note.
    await openPanel(ada);
    // Moss's pin is a labelled div, not a button.
    const pin = row(ada, docId).locator('[aria-label="Pin note"]');
    await expect.poll(() => pin.evaluate((el) => getComputedStyle(el).opacity), { message: 'the pin shows on a touch screen' }).toBe('1');
    await pin.tap();
    await expect(row(ada, docId).locator('[aria-label="Unpin note"]'), 'the note is pinned').toBeVisible();
    await expectReachable(ada, 'the notes panel with a pinned note', PANEL);
    await page.getByRole('button', { name: 'Search notes', exact: true }).first().tap();
    await page.keyboard.type('Refer');
    await expect(page.locator(PANEL + ' [' + SIDEBAR_ROW_ATTR + ']').first(), 'search finds the note').toContainText('Reference pictures');
    await page.keyboard.press('Escape');

    // A second note from the panel, then back to the first by its row, then Go back.
    const second = await ui.createNote(ada, { tap: true });
    await expect(page.locator(PANEL), '+ Note puts the panel away again').toHaveCount(0);
    await ui.typeTitle(ada, second, 'Second note', { enter: true });
    await page.keyboard.type('Another reference.');
    await ui.waitAcked(ada, second);
    // Each switch closes the note's socket and opens the other's: one reopen per switch (invariant 3).
    await openPanel(ada);
    ada.expectReconnects(1, docId);
    await row(ada, docId).tap();
    await ui.waitLive(ada, docId);
    await ada.declareRemount(docId);
    await expect(page.locator(PANEL), 'a row opens its note and the panel steps aside').toHaveCount(0);
    // The row of the note already open puts the panel away too.
    await openPanel(ada);
    await row(ada, docId).tap();
    await expect(page.locator(PANEL), "the open note's row puts the panel away").toHaveCount(0);
    await expect(ui.pane(ada, docId), 'the note stays open').toBeVisible();
    ada.expectReconnects(1, second);
    await page.getByRole('button', { name: 'Go back', exact: true }).first().tap();
    await ui.waitLive(ada, second);
    await ada.declareRemount(second);

    // Trash the second note: a long press on its row where a real touch can be sent, else its More actions.
    if (browserName === 'chromium') {
      await openPanel(ada);
      await longPress(ada, row(ada, second));
      await expect(page.getByRole('menu'), 'a long press opens the row menu').toBeVisible();
      await expectReachable(ada, 'the row menu', '[role=menu]');
    } else {
      await ui.openNoteMenu(ada, second, { tap: true });
    }
    await page.getByRole('menuitem', { name: 'Trash', exact: true }).tap();
    const confirm = page.getByRole('alertdialog');
    if (await confirm.isVisible().catch(() => false)) await confirm.getByRole('button', { name: /Trash/ }).first().tap();
    await expect(row(ada, second), 'the note left the list').toHaveCount(0, { timeout: BIND_TIMEOUT });
    // Back on the first note, by itself or by its row: its third socket.
    ada.expectReconnects(1, docId);
    if (!(await ui.pane(ada, docId).isVisible())) {
      if (!(await page.locator(PANEL).isVisible())) await openPanel(ada);
      await row(ada, docId).tap();
    } else if (await page.locator(PANEL).isVisible()) {
      await page.getByRole('button', { name: 'Hide notes panel', exact: true }).first().tap();
    }
    await ui.waitLive(ada, docId);
    await ada.declareRemount(docId);

    // Turned to landscape and back with the keyboard up: past 640 px the note still stands above it.
    await caretAfter(ada, docId, 'Line 5 about');
    await ui.waitAcked(ada, docId);
    await page.setViewportSize({ width: PHONE.height, height: PHONE.width });
    expect((await page.evaluate(layoutFit, { selector: null })).overflowX, 'landscape: no sideways overflow').toBe(0);
    await expectReachable(ada, 'landscape', '[data-top-bar]');
    const landscape = await bottoms(ada, docId);
    await keyboard(ada, { covers: LANDSCAPE_KEYBOARD, pan: 0 });
    await expectLifted(ada, docId, landscape, LANDSCAPE_KEYBOARD, 'landscape with the keyboard up');
    await page.setViewportSize({ width: PHONE.width, height: PHONE.height });
    await expectLifted(ada, docId, portrait, LANDSCAPE_KEYBOARD, 'turned back with the keyboard up');
    await keyboard(ada, null);
    await expectLifted(ada, docId, portrait, 0, 'turned back, the keyboard dismissed');

    // Lose the connection while typing, then get it back: the text lands.
    const sever = ada.sever;
    if (!sever) throw new Error('the phone is not severable');
    sever.blackhole();
    await expect(banner(ada, docId), 'the phone says the connection is gone').toBeVisible({ timeout: 25_000 });
    await caretAfter(ada, docId, 'Line 5 about');
    await page.keyboard.type(' typed offline');
    await expectReachable(ada, 'offline', '[data-top-bar], ' + DOCKED_BAR);
    // The first socket, its heartbeat reconnect into the black hole, and at most one more before the restore (j03).
    ada.expectReconnects(2, docId);
    sever.restore();
    await expect(banner(ada, docId), 'the notice clears on reconnect').toHaveCount(0, { timeout: RECOVER_TIMEOUT });
    await ui.waitAcked(ada, docId, RECOVER_TIMEOUT);
    await expect.poll(() => bodyText(ada, docId)).toContain('typed offline');

    // A folder from the panel's Folder actions, and a subfolder from the folder's own button, shown without hover.
    await openPanel(ada);
    await page.locator(PANEL).getByRole('button', { name: 'Folder actions', exact: true }).tap();
    await page.getByRole('menuitem', { name: 'New Folder', exact: true }).tap();
    await expect(page.getByPlaceholder('Folder name...'), 'the folder name field takes the focus').toBeFocused();
    await page.keyboard.type('References');
    await page.keyboard.press('Enter');
    const folder = page.locator(PANEL).getByRole('button', { name: /^References folder/ });
    await expect(folder, 'the folder is in the panel').toBeVisible();
    const subfolder = page.locator(PANEL).locator('[aria-label="Create subfolder"]').first();
    await expect.poll(() => subfolder.evaluate((el) => getComputedStyle(el).opacity), { message: 'the new-subfolder button shows on a touch screen' }).toBe('1');
    await subfolder.tap();
    await expect(page.getByPlaceholder('Subfolder name...'), 'the subfolder name field takes the focus').toBeFocused();
    await page.keyboard.type('Pictures');
    await page.keyboard.press('Enter');
    await expect(page.locator(PANEL).getByRole('button', { name: /^Pictures folder/ }), 'the subfolder is in the panel').toBeVisible({ timeout: BIND_TIMEOUT });
    await expectReachable(ada, 'the notes panel with a subfolder', PANEL);
  });
}
