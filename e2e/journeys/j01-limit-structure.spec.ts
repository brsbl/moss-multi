// j01-limit-structure (T9.63): at a note's structure limit, a key that adds to the note is refused in the window with
// the structure sentence, and a Backspace or the deletion of a whole line, which the server admits there, still lands.
// The note is filled honestly: Ben appends paragraphs over the doc socket until four structs are left.
import { caretInMiddle, LINE, MIDDLE, notice, noteAtStructureLimit, servedLine } from '../lib/limit-typing.ts';
import { exported, STRUCTURE_NOTICE } from '../lib/paste.ts';
import { expect, test, ui } from '../lib/test.ts';

test('j01-limit-structure: at the structure limit keys are refused in the window with the structure sentence, and at most one write in 20 reaches the server @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  const { ada, docId, wire, opens, states, notices } = await noteAtStructureLimit(actors, stack);
  // One key may still reach the server and be refused there (today's path, which this task does not change).
  ada.expectReconnects(1, docId);
  await caretInMiddle(ada, docId);
  const letters = 'abcdefghijklmnopqrst';
  let closes = 0;
  for (const letter of letters) {
    const seen = (await states()).length;
    await ada.page.keyboard.press(letter, { delay: 150 });
    if ((await states()).length === seen) continue;
    closes += 1;
    await test.step('today\'s path: a write was refused at the server, so after the note reopens she clicks her line again', async () => {
      await ui.waitBodyLive(ada, docId, 240_000);
      await caretInMiddle(ada, docId);
    });
  }
  await ui.waitBodyLive(ada, docId, 240_000);
  await ui.waitAcked(ada, docId, 30_000);
  expect(await notices(), 'the structure sentence is shown').toContain(STRUCTURE_NOTICE);
  expect(wire.refused, 'at most one write reached the server refused').toBeLessThanOrEqual(1);
  expect(wire.opens - opens, 'the doc socket reopened only for that write').toBeLessThanOrEqual(wire.refused);
  expect(closes, 'the note closed only for that write').toBeLessThanOrEqual(wire.refused);
  const served = await servedLine(ada, docId);
  const inOrder = new RegExp(`^${LINE.replace('.', '\\.')} ${[...letters].map((letter) => `${letter}?`).join('')}${MIDDLE}$`);
  expect(served, 'every key the server holds is where she typed it, in order').toMatch(inOrder);
  if (!wire.refused) expect(await states(), 'with no write refused, the note never closed').toEqual(['live']);
});

test('j01-limit-structure: at the structure limit a Backspace and the deletion of a whole line still land @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  const { ada, docId, wire, opens, states } = await noteAtStructureLimit(actors, stack);
  await caretInMiddle(ada, docId);
  await ada.page.keyboard.press('Backspace');
  await ui.waitAcked(ada, docId, 30_000);
  expect(await servedLine(ada, docId), 'a Backspace lands').toBe(`${LINE}${MIDDLE}`);
  // The second line, deleted whole: selected from its start to its end, then Backspace twice (its text, then the line).
  await ui.body(ada, docId).locator('p').filter({ hasText: /^Second line\.$/ }).click();
  await ada.page.keyboard.press('End');
  await ada.page.keyboard.press('Shift+Home');
  await ada.page.keyboard.press('Backspace');
  await ada.page.keyboard.press('Backspace');
  await ui.waitAcked(ada, docId, 30_000);
  const served = await exported(ada, docId);
  expect(served.split('\n'), 'the line is deleted').not.toContain('Second line.');
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the note never closed').toEqual(['live']);
  await expect(notice(ada), 'nothing is said').toHaveText('');
});
