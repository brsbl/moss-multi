// j01-keep-undo: Cmd+Z after a kept line. Ben's words reached nobody before Ada removed the block they were in, so it
// came back holding only them. Ada's Cmd+Z puts her text back into that same block, in place, with his words where
// he typed them: one line, never a second line above. Ben's own Cmd+Z and Cmd+Shift+Z take his kept words and bring
// them back. Nobody's Cmd+Z undoes someone else's words, and no redo doubles text. Ben's frames are held with
// sever.hold and delivered after, never raced.
import {
  adaNewLine, afterReload, benTypesHeld, caretAtEnd, deliverBen, docText, NEW_STEP_MS, paragraph, PEER_TIMEOUT, pressUntil, REDO, screens, selectAcross,
  shared, UNDO, WORDS,
} from '../lib/keep.ts';
import { expect, test, ui } from '../lib/test.ts';

const BEN = ' BEN';

test('j01 keep undo: Ada deletes line "Alpha" while Ben\'s " BEN" in it is unseen; the line comes back as " BEN", and her Cmd+Z makes it one line "Alpha BEN"', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.\n\nAlpha', { benSeverable: true });
  await caretAtEnd(ben, id, 'Alpha');
  await benTypesHeld(ben, id, BEN);
  await caretAtEnd(ada, id, 'Alpha');
  await selectAcross(ada, id, 'Intro line', 'Alpha');
  await ada.page.keyboard.press('Backspace');
  await expect.poll(() => docText(ada, id), { message: 'her delete takes the line off her screen' }).toBe('Intro line.');
  await deliverBen(ada, ben, id);
  await screens([ada, ben], id, `Intro line.\n\n${BEN}`, 'the line comes back holding only his words', BEN);
  await ada.page.keyboard.press(UNDO);
  await screens([ada, ben], id, 'Intro line.\n\nAlpha BEN', 'her Cmd+Z puts "Alpha" back in front of his words, in the same line', BEN);
  await ada.page.keyboard.press(REDO);
  await screens([ada, ben], id, `Intro line.\n\n${BEN}`, 'her Cmd+Shift+Z deletes only what she deleted', BEN);
  await ada.page.keyboard.press(UNDO);
  await screens([ada, ben], id, 'Intro line.\n\nAlpha BEN', 'her Cmd+Z again: one line, nothing doubled', BEN);
  await afterReload(actors, [ada, ben], id, 'Intro line.\n\nAlpha BEN', BEN);
});

test('j01 keep undo: Ada\'s Cmd+Z takes her new line while Ben\'s " BEN" in it is unseen; her Cmd+Shift+Z puts "Alpha" back in front of it, in one line', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', { benSeverable: true });
  await adaNewLine(ada, ben, id);
  await benTypesHeld(ben, id, BEN);
  const undone = await pressUntil(ada, id, UNDO, 'Intro line.', 4);
  expect(await docText(ada, id), 'her Cmd+Z takes her line off her screen').toBe('Intro line.');
  await deliverBen(ada, ben, id);
  await screens([ada, ben], id, `Intro line.\n\n${BEN}`, 'the line comes back holding only his words', BEN);
  await pressUntil(ada, id, REDO, 'Intro line.\n\nAlpha BEN', undone.length);
  await screens([ada, ben], id, 'Intro line.\n\nAlpha BEN', 'her Cmd+Shift+Z puts "Alpha" back in front of his words, in the same line', BEN);
  await afterReload(actors, [ada, ben], id, 'Intro line.\n\nAlpha BEN', BEN);
});

test('j01 keep undo: Ben\'s next key lands in his kept words; his Cmd+Z takes them and the line, his Cmd+Shift+Z brings them back in place, and Ada\'s Cmd+Z takes only her own word', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', { benSeverable: true });
  // Ada types " ada" (a step of her own), then makes the line Ben types into.
  await caretAtEnd(ada, id, 'Intro line');
  await ada.page.keyboard.type(' ada');
  await ada.page.waitForTimeout(NEW_STEP_MS);
  await ada.page.keyboard.press('Enter'); await ada.page.keyboard.type('Alpha');
  await expect(paragraph(ben, id, 'Alpha')).toBeVisible({ timeout: PEER_TIMEOUT });
  await ui.waitAcked(ada, id);
  await caretAtEnd(ben, id, 'Alpha');
  await benTypesHeld(ben, id);
  await pressUntil(ada, id, UNDO, 'Intro line. ada', 4);
  expect(await docText(ada, id), 'her Cmd+Z takes her line, not her earlier word').toBe('Intro line. ada');
  await deliverBen(ada, ben, id);
  const kept = `Intro line. ada\n\n${WORDS}`;
  await screens([ada, ben], id, kept, 'his words are kept where her line was', WORDS);

  await ben.page.waitForTimeout(NEW_STEP_MS);
  await ben.page.keyboard.type('!');
  await screens([ada, ben], id, `${kept}!`, 'his next key lands at the end of his kept words', WORDS);
  await ben.page.waitForTimeout(NEW_STEP_MS);
  await ben.page.keyboard.press(UNDO);
  await screens([ada, ben], id, kept, 'his first Cmd+Z takes his last key', WORDS);
  await ben.page.keyboard.press(UNDO);
  await screens([ada, ben], id, 'Intro line. ada', 'his second Cmd+Z takes his kept words, and the line with them');
  await ben.page.keyboard.press(REDO);
  await screens([ada, ben], id, kept, 'his Cmd+Shift+Z brings his words back, in a line at the same place', WORDS);
  await ben.page.keyboard.press(REDO);
  await screens([ada, ben], id, `${kept}!`, 'his second Cmd+Shift+Z brings his last key back', WORDS);
  await ada.page.keyboard.press(UNDO);
  await screens([ada, ben], id, `Intro line.\n\n${WORDS}!`, 'her Cmd+Z takes only her own word, never his', WORDS);
  await ada.page.keyboard.press(UNDO);
  await ada.page.waitForTimeout(500);
  await screens([ada, ben], id, `Intro line.\n\n${WORDS}!`, 'with nothing of hers left, her Cmd+Z changes nothing', WORDS);
  await afterReload(actors, [ada, ben], id, `Intro line.\n\n${WORDS}!`, WORDS);
});

test('j01 keep undo: Ada, Ben and Carol, who only watches: Ben\'s words in flight are kept in Ada\'s undone line and her redo makes one line, on all three screens', async ({ actors, stack }) => {
  const { ada, ben, all, id } = await shared(actors, stack.baseUrl, 'Intro line.', { benSeverable: true, carol: true });
  await adaNewLine(ada, ben, id);
  await benTypesHeld(ben, id);
  const undone = await pressUntil(ada, id, UNDO, 'Intro line.', 4);
  expect(await docText(ada, id)).toBe('Intro line.');
  await deliverBen(ada, ben, id);
  await screens(all, id, `Intro line.\n\n${WORDS}`, 'his words are kept where her line was, for all three', WORDS);
  await pressUntil(ada, id, REDO, `Intro line.\n\nAlpha${WORDS}`, undone.length);
  await screens(all, id, `Intro line.\n\nAlpha${WORDS}`, 'her redo puts her word back in front of his, in one line, for all three', WORDS);
  await afterReload(actors, all, id, `Intro line.\n\nAlpha${WORDS}`, WORDS);
});
