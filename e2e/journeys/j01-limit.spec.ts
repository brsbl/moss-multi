// j01-limit (T9.65): a note at each of its limits (A§5.1) in two windows. At the text limit, 1,020,000 characters of
// prose, a typed character is refused whole and the band says to continue in a new note; a deletion still lands, and
// a character typed after it lands. At the structure limit, the most one-line paragraphs a create takes, a new line is
// refused with the structure sentence; a word deleted from the middle of a line still lands, and so do whole lines.
// A refused frame closes the writer's doc socket (4409) and the pane binds the server's copy again.
//
// The notes are created through POST /api/docs as declared setup.
import * as Y from 'yjs';
import { STRUCT_CAP, TEXT_CHAR_CAP } from '../../packages/protocol/src/limits.ts';
import type { Actor, Actors } from '../lib/actors.ts';
import { INPUT_REFUSAL_ATTR } from '../lib/contract.ts';
import { cookieHeader, openDocClient } from '../lib/doc-client.ts';
import { grantDoc } from '../lib/grants.ts';
import { numberedLines, proseOfText } from '../lib/large-notes.ts';
import { exported, fingerprint, importNote, STRUCTURE_NOTICE, TEXT_NOTICE } from '../lib/paste.ts';
import { signIn } from '../lib/principals.ts';
import type { Stack } from '../lib/stack.ts';
import { expect, test, ui } from '../lib/test.ts';

/**
 * The most one-line paragraphs a create takes: 5 structs each, beside a few for the note itself (A§10.11); 10,000 are
 * refused. With 9,998 the woken note has room for one more line.
 */
const LINES = 9_999;
const OPEN_MS = 180_000;

// Playwright's trace snapshots the whole DOM on every action: thousands of paragraphs per step.
test.use({ trace: 'off' });

/** Ada's note, shared with Ben at editor, open in a window each. */
async function open(actors: Actors, stack: Stack, markdown: string): Promise<{ ada: Actor; ben: Actor; docId: string }> {
  const ada = await actors.session(await actors.principal('ada'));
  const docId = await importNote(ada, stack, 'At the limit', markdown);
  const principal = await actors.principal('ben');
  await grantDoc(ada, docId, principal);
  const ben = await actors.session(principal);
  for (const actor of [ada, ben]) {
    await actor.goto(`/d/${docId}`);
    await ui.waitBodyLive(actor, docId, OPEN_MS);
  }
  return { ada, ben, docId };
}

const refusal = (actor: Actor) => actor.page.locator(`[${INPUT_REFUSAL_ATTR}]`);
const paragraph = (actor: Actor, docId: string, text: string) => ui.body(actor, docId).locator('p').filter({ hasText: new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) });
const blocks = (markdown: string) => markdown.split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);

/** Ada and Ben hold the same text, `length` characters long. */
async function bothHold(ada: Actor, ben: Actor, docId: string, length: number, message: string): Promise<void> {
  for (const actor of [ada, ben]) {
    await expect.poll(async () => (await fingerprint(actor, docId))?.length, { message: `${message}: ${actor.label}'s screen`, timeout: 60_000 }).toBe(length);
  }
  await expect.poll(async () => JSON.stringify(await fingerprint(ben, docId)) === JSON.stringify(await fingerprint(ada, docId)), {
    message: `${message}: both screens hold the same text`, timeout: 60_000,
  }).toBe(true);
}

test('j01-limit: a note at the text limit refuses a typed character with the sentence that says to continue in a new note, and still takes deletions @p:tech-8', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  const note = proseOfText(TEXT_CHAR_CAP);
  expect(note.chars, 'the note holds the text limit').toBe(TEXT_CHAR_CAP);
  const { ada, ben, docId } = await open(actors, stack, note.markdown);
  const before = await exported(ada, docId);
  const third = blocks(before)[2];
  const print = await fingerprint(ada, docId);
  if (!print) throw new Error('Ada\'s page did not answer');

  // The refused frame closes Ada's doc socket, and her pane binds again.
  ada.expectReconnects(1, docId);
  // Prose repeats, so the third paragraph is found by its place.
  const thirdLine = () => ui.body(ada, docId).locator('p').nth(2);
  await expect(thirdLine(), 'the third paragraph').toHaveText(third);
  await thirdLine().click();
  await ada.page.keyboard.press('End');
  await ada.page.keyboard.type('x');
  await expect(refusal(ada), 'the band says to continue in a new note').toHaveText(TEXT_NOTICE, { timeout: 60_000 });
  await ui.waitBodyLive(ada, docId, OPEN_MS);
  await bothHold(ada, ben, docId, print.length, 'the character does not stay');
  expect(await exported(ada, docId), 'the export is unchanged').toBe(before);

  // Ten characters at the end of the same paragraph, selected and deleted.
  const shortened = third.slice(0, -10);
  await thirdLine().click();
  await ada.page.keyboard.press('End');
  for (let i = 0; i < 10; i += 1) await ada.page.keyboard.press('Shift+ArrowLeft');
  await ada.page.keyboard.press('Backspace');
  await ui.waitAcked(ada, docId, 60_000);
  await bothHold(ada, ben, docId, print.length - 10, 'the ten characters leave both screens');
  await expect.poll(async () => blocks(await exported(ada, docId))[2], { message: 'and the export', timeout: 60_000 }).toBe(shortened);

  // With room for them again, a character lands.
  await ada.page.keyboard.type('y');
  await ui.waitAcked(ada, docId, 60_000);
  await expect.poll(async () => blocks(await exported(ada, docId))[2], { message: 'a character typed after the deletion lands', timeout: 60_000 }).toBe(`${shortened}y`);
  await bothHold(ada, ben, docId, print.length - 9, 'and reaches both screens');
});

test('j01-limit: a note at the line limit refuses a new line with the structure sentence, and a word deleted from the middle of a line still lands @p:tech-8', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  const { ada, ben, docId } = await open(actors, stack, numberedLines(LINES));
  // The note's structs, as a protocol client's copy holds them: the DocDO's count for a note with no payloads.
  const client = await openDocClient(stack.baseUrl, docId, cookieHeader(await signIn(stack.baseUrl, ada.principal!)));
  const structs = await client.synced.then(() => {
    expect(Y.encodeStateAsUpdate(client.doc).byteLength, 'the protocol client holds the note').toBeGreaterThan(0);
    return [...client.doc.store.clients.values()].reduce((sum, list) => sum + list.length, 0);
  }).finally(() => client.close());
  const before = await exported(ada, docId);
  const print = await fingerprint(ada, docId);
  if (!print) throw new Error('Ada\'s page did not answer');

  ada.expectReconnects(1, docId);
  await paragraph(ada, docId, `Line ${LINES - 1} of the note.`).click();
  await ada.page.keyboard.press('End');
  await ada.page.keyboard.press('Enter');
  await ada.page.keyboard.insertText('More.');
  await expect(refusal(ada), 'the new line is refused with the structure sentence').toHaveText(STRUCTURE_NOTICE, { timeout: 60_000 });
  expect(Math.abs(STRUCT_CAP - structs), `the note is within 10 structs of the limit (${structs})`).toBeLessThanOrEqual(10);
  await ui.waitBodyLive(ada, docId, OPEN_MS);
  await bothHold(ada, ben, docId, print.length, 'the new line does not stay');
  expect(await exported(ada, docId), 'the export is unchanged').toBe(before);

  // A word in the middle of line 5,000, double-clicked and deleted.
  const line = paragraph(ada, docId, 'Line 5000 of the note.');
  await line.scrollIntoViewIfNeeded();
  const word = await line.evaluate((element) => {
    const text = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!;
    const at = text.textContent!.indexOf(' of ') + 1;
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, at + 2);
    const box = range.getBoundingClientRect();
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  });
  await ada.page.mouse.dblclick(word.x, word.y);
  expect(await ada.page.evaluate(() => window.getSelection()?.toString().trim()), 'the word is selected').toBe('of');
  await ada.page.keyboard.press('Backspace');
  await ui.waitAcked(ada, docId, 60_000);
  const deleted = (markdown: string) => blocks(markdown).find((block) => block.startsWith('Line 5000 '));
  await expect.poll(async () => deleted(await exported(ada, docId)), { message: 'the deletion lands', timeout: 60_000 }).toMatch(/^Line 5000 ?the note\.$/);
  await expect(paragraph(ben, docId, 'Line 5000 of the note.'), 'and reaches the peer').toHaveCount(0, { timeout: 60_000 });
  await expect(ui.body(ben, docId).locator('p').filter({ hasText: /^Line 5000 ?the note\.$/ }), 'who sees the line without it').toHaveCount(1);

  // Lines 100 to 199, selected from the start of line 100 to the start of line 200, and deleted.
  await paragraph(ada, docId, 'Line 100 of the note.').click();
  await ada.page.keyboard.press('Home');
  for (let i = 0; i < 100; i += 1) await ada.page.keyboard.press('Shift+ArrowDown');
  await ada.page.keyboard.press('Backspace');
  await ui.waitAcked(ada, docId, 60_000);
  await expect.poll(async () => {
    const lines = blocks(await exported(ada, docId));
    return { count: lines.length, gone: lines.filter((block) => /^Line 1\d\d of the note\.$/.test(block)).length, kept: ['Line 99 of the note.', 'Line 200 of the note.'].every((kept) => lines.includes(kept)) };
  }, { message: 'whole lines deleted land', timeout: 60_000 }).toEqual({ count: LINES - 100, gone: 0, kept: true });
  await expect(paragraph(ben, docId, 'Line 150 of the note.'), 'and leave the peer\'s screen').toHaveCount(0, { timeout: 60_000 });
  await expect.poll(async () => JSON.stringify(await fingerprint(ben, docId)) === JSON.stringify(await fingerprint(ada, docId)), {
    message: 'both screens hold the same text', timeout: 60_000,
  }).toBe(true);
});
