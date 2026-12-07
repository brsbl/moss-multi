// j01-limit-structure (T9.63): at a note's structure limit, a key that adds to the note is refused in the window with
// the structure sentence, and a Backspace or the deletion of a whole line, which the server admits there, still lands.
// The note is filled honestly: Ben appends paragraphs over the doc socket until four structs are left. Two legs of the
// text limit live here too, where the shard budget has room for them: a key right after a paste into a code block that
// fills the note, and where the size-limit sentence shows.
import {
  caretInMiddle, copyText, heldChars, LINE, lineTop, MIDDLE, notice, noteAtStructureLimit, noteAtTextLimit, servedLine,
} from '../lib/limit-typing.ts';
import { exported, pastePlain, STRUCTURE_NOTICE, TEXT_NOTICE } from '../lib/paste.ts';
import { expect, test, ui } from '../lib/test.ts';
import { TEXT_CHAR_CAP } from '../../packages/protocol/src/limits.ts';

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

test('j01-limit-structure: at the text limit, the size-limit sentence floats at the bottom of the pane at its own width, and covers nothing of the note\'s title @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person typing at the top of her own note at its size limit');
  // Her line first in the note, the note at its top: the title and her line are in sight.
  const { ada, docId, wire, opens, states } = await noteAtTextLimit(actors, stack, 0, { top: true, spare: -5_800 });
  const title = ui.title(ada, docId);
  await expect(title, 'declared setup: the title is in sight').toBeInViewport();
  const titleBox = await title.boundingBox();
  const top = await lineTop(ada, docId);
  await ada.page.keyboard.type('a');
  await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
  const shown = (await notice(ada).boundingBox())!;
  const pane = (await ui.pane(ada, docId).boundingBox())!;
  expect(await title.boundingBox(), 'while the sentence shows, the title stays where it was').toEqual(titleBox);
  expect(await lineTop(ada, docId), 'and her line too').toBe(top);
  const covers = (box: { x: number; y: number; width: number; height: number }) => box.x < titleBox!.x + titleBox!.width
    && titleBox!.x < box.x + box.width && box.y < titleBox!.y + titleBox!.height && titleBox!.y < box.y + box.height;
  expect(covers(shown), 'the sentence covers nothing of the title').toBe(false);
  // At the bottom of the pane, above Moss's docked toolbar when that shows.
  expect(shown.y, 'it floats at the bottom of the pane').toBeGreaterThan(pane.y + pane.height * 0.75);
  expect(shown.y + shown.height, 'inside the pane').toBeLessThanOrEqual(pane.y + pane.height);
  expect(shown.width, 'at its own width, not the pane\'s').toBeLessThan(pane.width - 32);
  // With words of her first line selected, Moss's selection toolbar shows by them near the top of the note (Moss
  // places it by its top; its docked toolbar sits by its bottom). The sentence stays at the bottom of the pane, both
  // when she selects while it shows and when a paste over the selection is refused.
  const selectionBar = ada.page.locator('[data-floating-selection-toolbar][style*="top"]');
  const stillAtBottom = async (when: string) => {
    await expect(notice(ada), `${when}: the size-limit sentence is shown`).toHaveText(TEXT_NOTICE);
    const box = (await notice(ada).boundingBox())!;
    expect(box.y, `${when}: it floats at the bottom of the pane`).toBeGreaterThan(pane.y + pane.height * 0.75);
    expect(covers(box), `${when}: it covers nothing of the title`).toBe(false);
  };
  await pastePlain(ada, docId, 'r'.repeat(300));
  for (let i = 0; i < 6; i += 1) await ada.page.keyboard.press('Shift+ArrowLeft');
  await expect(selectionBar, 'declared setup: Moss\'s selection toolbar shows by her selection').toBeVisible();
  await stillAtBottom('words selected while the sentence shows');
  await pastePlain(ada, docId, 'r'.repeat(300));
  await stillAtBottom('a paste over the selection refused');
  await expect(selectionBar, 'her selection stays').toBeVisible();
  expect(await title.boundingBox(), 'the title never moved').toEqual(titleBox);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the body never left live').toEqual(['live']);
});

test('j01-limit-structure: at the text limit, a key typed right after a paste into a code block that fills the note is refused in the field @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person pasting into a code block of her own note, then typing');
  // More room than the band within which every check counts the note afresh, all of it taken by one paste.
  const room = 25_000;
  const { ada, docId, wire, opens, states, notices } = await noteAtTextLimit(actors, stack, room, { spare: room, after: '```js\nseed\n```' });
  const pasted = `seed${'q'.repeat(room)}`;
  await copyText(ada, 'q'.repeat(room));
  await ui.body(ada, docId).locator('.moss-codeblock-pre').filter({ hasText: /^seed$/ }).click();
  const input = ui.body(ada, docId).getByPlaceholder('Enter code...');
  await expect(input, 'declared setup: the field opens on its text').toHaveValue('seed', { timeout: 30_000 });
  await expect(input, 'declared setup: the field takes typing').toHaveJSProperty('readOnly', false, { timeout: 30_000 });
  await input.evaluate((element) => {
    const field = element as HTMLTextAreaElement;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  });
  await ada.page.keyboard.press('ControlOrMeta+V');
  await expect(input, 'declared setup: the paste of exactly the room left lands in the field').toHaveValue(pasted, { timeout: 30_000 });
  await ui.waitAcked(ada, docId, 30_000);
  await expect.poll(() => heldChars(ada, docId), { message: 'declared setup: the note is at its text limit' }).toBe(TEXT_CHAR_CAP);
  await ada.page.keyboard.type('Z');
  await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
  await expect(input, 'the key is refused in the field: it shows what it showed').toHaveValue(pasted);
  await expect(input, 'the field keeps the keyboard').toBeFocused();
  await ui.waitAcked(ada, docId, 30_000);
  // A js code block is exported under its language's full name.
  const served = /```javascript\n([\s\S]*?)\n```/.exec(await exported(ada, docId))?.[1] ?? null;
  expect(served, 'the server holds the paste and not the key').toBe(pasted);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the note never closed').toEqual(['live']);
  expect([...new Set(await notices())], 'the one sentence shown is the size-limit sentence').toEqual([TEXT_NOTICE]);
});
