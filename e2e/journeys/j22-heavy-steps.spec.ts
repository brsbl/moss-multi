// j22-heavy-steps (T9.96; docs/design/suggestions.md §4.7; A§19): a reset in the middle of a heavy step of the note's
// server never runs that step again on the same state. The reset is armed at a named step through the loopback hook,
// which stays armed until disarmed, as a note that is always too heavy would, and counts the resets it made.
import type { Locator } from '@playwright/test';
import type { Actor } from '../lib/actors.ts';
import {
  CONNECTION_ATTR, CONNECTION_BANNER_ATTR, NOTICE_BAND_ATTR, SUGGEST_REFUSED_ATTR, SUGGESTION_CARD_ATTR, SUGGESTION_STATUS_ATTR,
  SUGGESTIONS_BUTTON_ATTR, SUGGESTIONS_PANEL_ATTR, SYNC_UNACKED_ATTR, TOP_BAR_ATTR,
} from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { BIND_TIMEOUT, caret, openIn } from '../lib/suggest.ts';
import { expect, test, ui } from '../lib/test.ts';

const NOTE = 'Beans and rice.\n\nSecond line here.';
/** The server checks an open suggestion about 30 s after it last changed (EMPTY_IDLE_MS), then the reset follows. */
const CHECK_TIMEOUT = 75_000;

/** The suggester types `text` at `offset` into the body text holding `at`; it is sent, acknowledged and never refused. */
async function suggestText(actor: Actor, docId: string, at: string, offset: number, text: string): Promise<void> {
  await caret(actor, docId, at, offset);
  await actor.page.keyboard.type(text);
  const pane = ui.pane(actor, docId);
  await expect(pane, 'acknowledged').toHaveAttribute(SYNC_UNACKED_ATTR, '0', { timeout: BIND_TIMEOUT });
  await expect(pane, 'never refused').toHaveAttribute(SUGGEST_REFUSED_ATTR, '0');
}

const panel = (actor: Actor): Locator => actor.page.locator(`[${SUGGESTIONS_PANEL_ATTR}]`);

/** The open suggestion cards of `actor`'s Suggestions list, opened if it is closed. */
async function openCards(actor: Actor): Promise<Locator> {
  if (!(await panel(actor).isVisible())) await actor.page.locator(`[${SUGGESTIONS_BUTTON_ATTR}]`).click();
  await expect(panel(actor)).toBeVisible();
  return panel(actor).locator(`[${SUGGESTION_CARD_ATTR}][${SUGGESTION_STATUS_ATTR}="open"]`);
}

async function closePanel(actor: Actor): Promise<void> {
  if (await panel(actor).isVisible()) await actor.page.keyboard.press('Escape');
  await expect(panel(actor)).toBeHidden();
}

test("j22-heavy-steps: the server's check of a suggestion, cut off by a reset, runs again only after the suggestion changes @slow", async ({ actors, stack }) => {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.open(adaPrincipal);
  const created = await ada.context.request.post('/api/docs', { headers: { origin: new URL(ada.page.url()).origin }, data: { markdown: NOTE } });
  expect(created.status()).toBe(201);
  const docId = ((await created.json()) as { doc: { id: string } }).doc.id;
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'suggester');
  const ben = await actors.session(benPrincipal);
  // Each reset drops every socket of the note once: two for Ben's one page load, one for each of Ada's.
  ada.expectReconnects(1, docId);
  ben.expectReconnects(2, docId);
  const resets = () => stack.armReset(docId, 'idle-preview');
  try {
    // 1. Ben suggests "Corn"; Ada's Suggestions list shows it.
    await openIn(ben, docId, 'suggest');
    await openIn(ada, docId, 'edit');
    await actors.requireDistinct(2);
    await suggestText(ben, docId, 'Beans and rice', 5, ' Corn');
    const listed = await openCards(ada);
    await expect(listed, "Ada's list shows Ben's suggestion").toHaveCount(1, { timeout: BIND_TIMEOUT });
    await expect(listed).toContainText('Corn', { timeout: BIND_TIMEOUT });
    await closePanel(ada);

    // 2. Armed at the check's preview: the check runs about 30 s after the suggestion changed, and is cut off.
    expect(await resets(), 'no reset before the check').toBe(0);
    await expect.poll(resets, { message: 'the check ran and was cut off', timeout: CHECK_TIMEOUT }).toBeGreaterThanOrEqual(1);

    // 3. Ada's window comes back, and what she types reaches Ben.
    const indicator = ui.pane(ada, docId).locator(`[${TOP_BAR_ATTR}] [${CONNECTION_ATTR}]`);
    await expect(indicator, "Ada's window is online again").toHaveAttribute(CONNECTION_ATTR, 'online', { timeout: CHECK_TIMEOUT });
    await expect(ui.pane(ada, docId).locator(`[${NOTICE_BAND_ATTR}] [${CONNECTION_BANNER_ATTR}]`), "Ada's banner clears").toHaveCount(0, { timeout: BIND_TIMEOUT });
    await caret(ada, docId, 'Second line here.', 'Second line here.'.length);
    await ada.page.keyboard.type('!');
    await expect(ui.pane(ada, docId), 'acknowledged').toHaveAttribute(SYNC_UNACKED_ATTR, '0', { timeout: BIND_TIMEOUT });
    await expect(ui.body(ben, docId), "Ada's character reaches Ben").toContainText('Second line here.!', { timeout: BIND_TIMEOUT });

    // 4. A wake: Ada reloads, live, and Ben's suggestion is still listed. The check did not run again.
    await openIn(ada, docId, 'edit');
    const relisted = await openCards(ada);
    await expect(relisted).toHaveCount(1, { timeout: BIND_TIMEOUT });
    await expect(relisted).toContainText('Corn');
    await closePanel(ada);
    expect(await resets(), 'the note was reset once, by the first check').toBe(1);

    // 5. Ben changes his suggestion: the check runs once more on it, and only once.
    await suggestText(ben, docId, 'Corn', 4, ' and peas');
    await expect.poll(resets, { message: 'the changed suggestion was checked and cut off', timeout: CHECK_TIMEOUT }).toBeGreaterThanOrEqual(2);
    await openIn(ada, docId, 'edit');
    const again = await openCards(ada);
    await expect(again).toHaveCount(1, { timeout: BIND_TIMEOUT });
    await expect(again).toContainText('Corn and peas');
    await closePanel(ada);
    expect(await resets(), 'the note was reset once more, by the check of the changed suggestion').toBe(2);

    // 6. Disarmed, Ben adds a word: the suggestion stays open with all his words.
    expect(await stack.armReset(docId, 'none')).toBe(2);
    await expect(ui.body(ben, docId)).toContainText('Beans Corn and peas', { timeout: BIND_TIMEOUT });
    await suggestText(ben, docId, 'Corn and peas', 'Corn and peas'.length, ' too');
    const last = await openCards(ada);
    await expect(last, 'the suggestion stays open').toHaveCount(1, { timeout: BIND_TIMEOUT });
    await expect(last, 'with all his words').toContainText('Corn and peas too', { timeout: BIND_TIMEOUT });
    await closePanel(ada);
  } finally {
    await stack.armReset(docId, 'none').catch(() => undefined);
    for (const actor of [ada, ben]) await actor.page.close().catch(() => undefined);
  }
});
