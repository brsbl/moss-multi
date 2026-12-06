// j16-unsaved-exact (docs/design/suggestions.md §5, the refusal path): what a closed suggestion offers back is what
// the note showed, character for character. Ben suggests on Ada's note, is cut off while he types, and Ada rejects his
// suggestion; when he is back, "Copy what wasn’t saved" hands him each paragraph he typed in as the note shows it, one
// line per paragraph, an empty paragraph as one empty line, nothing escaped, added or trimmed.
import type { Locator } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { BODY_BINDING_ATTR, SUGGEST_UNSAVED_ATTR, SUGGESTION_CARD_ATTR, SUGGESTION_STATUS_ATTR, SYNC_UNACKED_ATTR } from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { BIND_TIMEOUT, caret, confirmClose, openIn, openPanel, settled } from '../lib/suggest.ts';
import { expect, test, ui } from '../lib/test.ts';

const CLOSED = 'This suggestion was closed while you typed, so your last changes were not saved.';
const SAVED = ' Online words.';
const KEY_DELAY = 30;

interface Leg { ada: Actor; ben: Actor; docId: string; sever: NonNullable<Actor['sever']> }

/** Ada's note `markdown`, Ben a suggester on it in a window that can be cut off, Ada's window in Edit. */
async function begin(actors: Actors, baseUrl: string, markdown: string): Promise<Leg> {
  const ada = await actors.open(await actors.principal('ada'));
  const created = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown } });
  expect(created.status()).toBe(201);
  const docId = ((await created.json()) as { doc: { id: string } }).doc.id;
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'suggester');
  const ben = await actors.session(benPrincipal, { severable: true });
  if (!ben.sever) throw new Error('ben is not severable');
  ben.expectReconnects(8);
  await openIn(ada, docId, 'edit');
  await openIn(ben, docId, 'suggest');
  return { ada, ben, docId, sever: ben.sever };
}

/** Puts Ben's caret at the end of `text`. */
const caretAfter = (leg: Leg, text: string) => caret(leg.ben, leg.docId, text, text.length);

/** Ben types `text` with real keys. */
const type = (leg: Leg, text: string) => leg.ben.page.keyboard.type(text, { delay: KEY_DELAY });

/** Ben's saved words at the end of `line`, acknowledged; then he is cut off. */
async function savedThenCut(leg: Leg, line: string): Promise<void> {
  await caretAfter(leg, line);
  await type(leg, SAVED);
  await settled(leg.ben, leg.docId, 'his saved words');
  leg.sever.reset();
}

/** Ada rejects Ben's open suggestion from her Suggestions panel; Ben is back; the notice says the text was not saved. */
async function rejectedWhileCut(leg: Leg): Promise<Locator> {
  const { ada, ben, docId, sever } = leg;
  await expect(ui.pane(ben, docId), 'what he typed while cut off is not acknowledged').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  const panel = await openPanel(ada);
  const open = panel.locator(`[${SUGGESTION_CARD_ATTR}][${SUGGESTION_STATUS_ATTR}="open"]`).first();
  await expect(open).toContainText(SAVED.trim(), { timeout: BIND_TIMEOUT });
  await confirmClose(ada, open, 'Reject');
  await expect(panel.locator(`[${SUGGESTION_CARD_ATTR}][${SUGGESTION_STATUS_ATTR}="rejected"]`)).toHaveCount(1, { timeout: BIND_TIMEOUT });
  await ada.page.keyboard.press('Escape');
  sever.reset();
  sever.restore();
  const notice = ben.page.locator(`[${SUGGEST_UNSAVED_ATTR}]`).first();
  await expect(notice, 'the notice says the suggestion was closed').toContainText(CLOSED, { timeout: 25_000 });
  await expect(ui.body(ben, docId), 'the note is live again').toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BIND_TIMEOUT });
  return notice;
}

/** Presses "Copy what wasn’t saved" once, then "Show text", with a recorded stand-in for the clipboard (WebKit cannot read it back). */
async function copied(leg: Leg, notice: Locator): Promise<string[]> {
  const { page } = leg.ben;
  await page.evaluate(() => {
    const copies: string[] = [];
    (window as unknown as { __copies: string[] }).__copies = copies;
    const writeText = (text: string) => {
      copies.push(text);
      return Promise.resolve();
    };
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  });
  await notice.getByRole('button', { name: 'Copy what wasn’t saved' }).click();
  await expect(notice.getByRole('button', { name: 'Copied' }), 'Copy says it copied').toBeVisible();
  const copies = await page.evaluate(() => (window as unknown as { __copies: string[] }).__copies);
  // Show text, pressed once, shows what Copy gave.
  await notice.getByRole('button', { name: 'Show text', exact: true }).click();
  const shown = await notice.locator('pre').textContent();
  expect([shown], 'Show text shows exactly what Copy gave').toEqual(copies);
  return copies;
}

/** The text of each top-level block of Ben's body, as the note shows it. */
const blocks = (leg: Leg) => ui.body(leg.ben, leg.docId).evaluate((root) => [...root.children].map((block) => block.textContent ?? ''));

test('j16-unsaved-exact: an empty line, a repeated line and Markdown punctuation typed while a suggestion is closed come back exactly as typed', async ({ actors, stack }) => {
  const leg = await begin(actors, stack.baseUrl, 'Draft line one.\n\nDraft line two.');
  const { page } = leg.ben;
  await savedThenCut(leg, 'Draft line one.');
  await type(leg, ' Offline words.');
  await page.keyboard.press('Enter');
  await type(leg, 'snake_case_name, 5 * 3 = 15, back\\slash.');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await type(leg, 'Same line.');
  await page.keyboard.press('Enter');
  await type(leg, 'Same line.');
  expect(await blocks(leg), 'the note shows what he typed').toEqual([
    'Draft line one. Online words. Offline words.', 'snake_case_name, 5 * 3 = 15, back\\slash.', '', 'Same line.', 'Same line.', 'Draft line two.',
  ]);
  const notice = await rejectedWhileCut(leg);
  expect(await copied(leg, notice), 'Copy gives exactly what was typed').toEqual([
    'Draft line one. Online words. Offline words.\nsnake_case_name, 5 * 3 = 15, back\\slash.\n\nSame line.\nSame line.',
  ]);
});

test('j16-unsaved-exact: a line break and words in a list item typed while a suggestion is closed come back one line each, as the note shows them', async ({ actors, stack }) => {
  const leg = await begin(actors, stack.baseUrl, 'Draft line one.\n\n- item one\n- item two\n\nDraft line two.');
  const { page } = leg.ben;
  await savedThenCut(leg, 'Draft line one.');
  await page.keyboard.press('Shift+Enter');
  await type(leg, 'After a break.');
  await caretAfter(leg, 'item one');
  await type(leg, ' more');
  const notice = await rejectedWhileCut(leg);
  expect(await copied(leg, notice), 'Copy gives the paragraph and the list as the note shows them').toEqual([
    'Draft line one. Online words.\nAfter a break.\nitem one more\nitem two',
  ]);
});
