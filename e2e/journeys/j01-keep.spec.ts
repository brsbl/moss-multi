// j01-keep: nobody's typed words are lost when someone else removes the block they are typing in. Ben's words in
// Ada's line have not reached her (held in flight, or her socket is down) when she removes the line; the line stays,
// or comes back, holding only his words, on both screens, on the server and after a reload. Ben's frames are held
// with sever.hold and delivered after, never raced, except in the leg at a person's pace. With nobody else typing,
// Cmd+Z behaves as before. A tab whose doc socket speaks the previous client protocol is stopped, and the text it
// had not sent is offered back in the next tab on the note.
import type { LexicalEditor } from 'lexical';
import type { Actor } from '../lib/actors.ts';
import { CONNECTION_BANNER_ATTR, DOC_STATE_ATTR, paneSelector, SYNC_UNACKED_ATTR, TERMINAL_REASON_ATTR, BODY_BINDING_ATTR, DOC_SOCKET_PATH } from '../lib/contract.ts';
import {
  adaNewLine, afterReload, benTypesHeld, caretAtEnd, count, deliverBen, docText, NEW_STEP_MS, pageErrors, paragraph, PEER_TIMEOUT, pressUntil, REDO,
  screens, selectAcross, shared, UNDO, WORDS,
} from '../lib/keep.ts';
import { expect, test, ui } from '../lib/test.ts';
import { PROTOCOL_PARAM } from '../../packages/protocol/src/client-protocol.ts';

const KEPT = `Intro line.\n\n${WORDS}`;

test('j01 keep: Ben\'s words are in flight while Ada\'s Cmd+Z takes her new line; the line comes back holding only his words', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', { benSeverable: true });
  await adaNewLine(ada, ben, id);
  await benTypesHeld(ben, id);
  await pressUntil(ada, id, UNDO, 'Intro line.', 4);
  expect(await docText(ada, id), 'her Cmd+Z takes her line off her screen').toBe('Intro line.');
  await deliverBen(ada, ben, id);
  await screens([ada, ben], id, KEPT, 'his words are kept where her line was', WORDS);
  await afterReload(actors, [ada, ben], id, KEPT, WORDS);
});

test('j01 keep: Ben\'s words are in flight while one Cmd+Z takes Ada\'s word; they stay in her line, and her Cmd+Shift+Z puts her word back in front of them', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', { benSeverable: true });
  await adaNewLine(ada, ben, id, { gap: true });
  await benTypesHeld(ben, id);
  await pressUntil(ada, id, UNDO, 'Intro line.\n\n', 3);
  expect(await docText(ada, id), 'her Cmd+Z takes her word and leaves her empty line').toBe('Intro line.\n\n');
  await deliverBen(ada, ben, id);
  await screens([ada, ben], id, KEPT, 'his words are kept in her line', WORDS);
  await ada.page.keyboard.press(REDO);
  await screens([ada, ben], id, `Intro line.\n\nAlpha${WORDS}`, 'her Cmd+Shift+Z puts her word back in front of his, in one line', WORDS);
  await afterReload(actors, [ada, ben], id, `Intro line.\n\nAlpha${WORDS}`, WORDS);
});

test('j01 keep: Ada undoes her new line and redoes it before Ben\'s words in it arrive; one line holds her word and his', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', { benSeverable: true });
  await adaNewLine(ada, ben, id);
  await benTypesHeld(ben, id);
  // KEEPDBG
  console.log('KEEPDBG before undo', JSON.stringify(await ada.page.evaluate(() => [(globalThis as Record<string, unknown>).__keepRedo, Date.now()])));
  const undone = await pressUntil(ada, id, UNDO, 'Intro line.', 4);
  expect(await docText(ada, id)).toBe('Intro line.');
  console.log('KEEPDBG before redo', JSON.stringify(await ada.page.evaluate(() => [(globalThis as Record<string, unknown>).__keepRedo, Date.now()])));
  await pressUntil(ada, id, REDO, 'Intro line.\n\nAlpha', undone.length);
  expect(await docText(ada, id), 'her redo brings her line back on her screen').toBe('Intro line.\n\nAlpha');
  await deliverBen(ada, ben, id);
  const both = `Intro line.\n\nAlpha${WORDS}`;
  await screens([ada, ben], id, both, 'her word and his words, once each, in one line', WORDS);
  await afterReload(actors, [ada, ben], id, both, WORDS);
});

test('j01 keep: Ben\'s words are in flight while Ada selects her line and deletes it; the line comes back holding only his words', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', { benSeverable: true });
  await adaNewLine(ada, ben, id);
  await benTypesHeld(ben, id);
  await selectAcross(ada, id, 'Intro line', 'Alpha');
  await ada.page.keyboard.press('Backspace');
  await expect.poll(() => docText(ada, id), { message: 'her delete takes her line off her screen' }).toBe('Intro line.');
  await deliverBen(ada, ben, id);
  await screens([ada, ben], id, KEPT, 'his words are kept where her line was', WORDS);
  await afterReload(actors, [ada, ben], id, KEPT, WORDS);
});

test('j01 keep: Ada\'s socket is down while Ben types into her line and she presses Cmd+Z; after she reconnects his words are there', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', { adaSeverable: true });
  if (!ada.sever) throw new Error('declared setup: Ada is severable');
  await adaNewLine(ada, ben, id);
  await ada.page.waitForTimeout(NEW_STEP_MS);
  ada.expectReconnects(3, id);
  ada.sever.reset();
  await ben.page.keyboard.type(WORDS);
  await ui.waitAcked(ben, id);
  expect(await docText(ada, id), 'his words have not reached her').toBe('Intro line.\n\nAlpha');
  await pressUntil(ada, id, UNDO, 'Intro line.', 4);
  expect(await docText(ada, id), 'her Cmd+Z takes her line off her screen').toBe('Intro line.');
  ada.sever.restore();
  await expect(ui.pane(ada, id), 'she reconnects').toHaveAttribute(SYNC_UNACKED_ATTR, '0', { timeout: 20_000 });
  await screens([ada, ben], id, KEPT, 'everything he typed while she was away is kept where her line was', WORDS);
  await afterReload(actors, [ada, ben], id, KEPT, WORDS);
});

test('j01 keep: at a person\'s pace with nothing held, Ada\'s Cmd+Z comes just after Ben\'s first key in her new line; every key of his is kept, five times over', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.');
  let want = 'Intro line.';
  let last = 'Intro line';
  for (let round = 1; round <= 5; round++) {
    const line = `Alpha${round}`;
    const phrase = ` BEN round ${round}`;
    await caretAtEnd(ada, id, last);
    await ada.page.keyboard.press('Enter'); await ada.page.keyboard.type(line);
    await expect(paragraph(ben, id, line)).toBeVisible({ timeout: PEER_TIMEOUT });
    await ui.waitAcked(ada, id);
    await caretAtEnd(ben, id, line);
    await ada.page.waitForTimeout(NEW_STEP_MS);
    // Her first Cmd+Z leaves at his first key, or 60 ms after it; the second 200 ms later. Nothing is held.
    const typing = ben.page.keyboard.type(phrase, { delay: 120 });
    if (round % 2 === 0) await ada.page.waitForTimeout(60);
    await ada.page.keyboard.press(UNDO);
    await ada.page.waitForTimeout(200);
    await ada.page.keyboard.press(UNDO);
    await typing;
    await ui.waitAcked(ben, id);
    await ui.waitAcked(ada, id).catch(() => {});
    // Her line may have been more than two steps; she presses on until her word is gone.
    for (let i = 0; i < 2 && (await docText(ada, id)).includes(line); i++) { await ada.page.keyboard.press(UNDO); await ada.page.waitForTimeout(300); }
    want = `${want}\n\n${phrase}`;
    await screens([ada, ben], id, want, `round ${round}: every key Ben pressed, in order, where her line was`, phrase);
    last = phrase;
  }
  await afterReload(actors, [ada, ben], id, want);
});

test('j01 keep: nobody else typing, Ada\'s Cmd+Z takes her new line off both screens and Cmd+Shift+Z brings it back, as before', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.');
  const errors = pageErrors(ada, ben);
  await adaNewLine(ada, ben, id, { benCaret: false });
  await ada.page.waitForTimeout(NEW_STEP_MS);
  await pressUntil(ada, id, UNDO, 'Intro line.', 4);
  await screens([ada, ben], id, 'Intro line.', 'her Cmd+Z takes her line, and nothing comes back');
  await ada.page.waitForTimeout(1_000);
  await screens([ada, ben], id, 'Intro line.', 'a moment later, still nothing comes back');
  await pressUntil(ada, id, REDO, 'Intro line.\n\nAlpha', 4);
  await screens([ada, ben], id, 'Intro line.\n\nAlpha', 'her Cmd+Shift+Z brings her line back');
  await afterReload(actors, [ada, ben], id, 'Intro line.\n\nAlpha');
  expect(errors, 'no page error on either screen').toEqual([]);
});

test('j01 keep: Ben\'s caret rests in Ada\'s new line and he types nothing; her Cmd+Z takes the line off both screens cleanly, as before', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.');
  const errors = pageErrors(ada, ben);
  await adaNewLine(ada, ben, id);
  await ada.page.waitForTimeout(NEW_STEP_MS);
  await pressUntil(ada, id, UNDO, 'Intro line.', 4);
  await screens([ada, ben], id, 'Intro line.', 'her Cmd+Z takes her line, and nothing comes back');
  await ada.page.waitForTimeout(1_000);
  await screens([ada, ben], id, 'Intro line.', 'a moment later, still nothing comes back');
  await pressUntil(ada, id, REDO, 'Intro line.\n\nAlpha', 4);
  await screens([ada, ben], id, 'Intro line.\n\nAlpha', 'her Cmd+Shift+Z brings her line back');
  await afterReload(actors, [ada, ben], id, 'Intro line.\n\nAlpha');
  expect(errors, 'no page error on either screen').toEqual([]);
});

const OLD_FLAG = 'j01-keep-old-protocol';
const OLD_PROTOCOL = '2';
const UNSENT = ' typed in the old tab';

/**
 * Init script: an older bundle, simulated. Once this tab's session flag is set, its doc sockets name client protocol
 * 2 in their URL, as a bundle from before protocol 3 does. The harness serves one bundle only, so the tab runs the
 * current code and only the protocol on its socket is the older one. A new tab has its own session storage and speaks
 * the current protocol.
 */
function olderProtocol({ path, param, flag, protocol }: { path: string; param: string; flag: string; protocol: string }): void {
  const Current = window.WebSocket;
  window.WebSocket = class extends Current {
    constructor(url: string | URL, protocols?: string | string[]) {
      const target = new URL(url, location.href);
      if (sessionStorage.getItem(flag) === '1' && target.pathname.startsWith(path)) target.searchParams.set(param, protocol);
      super(target, protocols);
    }
  };
}

test('j01 keep: a tab whose doc socket speaks protocol 2 is closed 4426 and shows the update; the text it had not sent is offered back in the next tab on the note', async ({ actors, stack }) => {
  const { ada, ben, id } = await shared(actors, stack.baseUrl, 'Intro line.', {
    benSeverable: true,
    benInit: async (actor: Actor) => {
      await actor.context.addInitScript(olderProtocol, { path: DOC_SOCKET_PATH, param: PROTOCOL_PARAM, flag: OLD_FLAG, protocol: OLD_PROTOCOL });
    },
  });
  const sever = ben.sever;
  if (!sever) throw new Error('declared setup: Ben is severable');
  // Ben types while nothing reaches the server; then his tab's next socket speaks the older protocol.
  await caretAtEnd(ben, id, 'Intro line');
  sever.blackhole();
  await ben.page.keyboard.type(UNSENT);
  await expect(ui.pane(ben, id), 'his text is not sent').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  await ben.page.evaluate((flag) => sessionStorage.setItem(flag, '1'), OLD_FLAG);
  // The stopped tab's protocol-2 socket, then the next tab's own.
  ben.expectReconnects(2, id);
  sever.reset();
  sever.restore();
  await expect(ui.pane(ben, id), 'the tab on protocol 2 is stopped as outdated').toHaveAttribute(TERMINAL_REASON_ATTR, 'outdated', { timeout: 15_000 });
  await expect(ui.pane(ben, id).locator(`[${CONNECTION_BANNER_ATTR}]`), 'and shows the update').toHaveAttribute(CONNECTION_BANNER_ATTR, 'outdated');
  const closes = sever.log().filter((event) => event.kind === 'close' && event.side === 'server').map((event) => event.code);
  expect(closes, 'the server closed its socket 4426').toContain(4426);
  await ada.page.waitForTimeout(1_000);
  expect(await docText(ada, id), 'nothing of the stopped tab reached the note').toBe('Intro line.');

  // The next tab on the note, in the same browser: the note as the server has it, and the unsent text offered back.
  const next = await ben.context.newPage();
  await next.goto(`/d/${id}`);
  const pane = next.locator(paneSelector(id));
  await expect(pane, 'the next tab opens the note').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: 15_000 });
  const body = pane.locator(`[${BODY_BINDING_ATTR}]`);
  await expect(body).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: 15_000 });
  const nextText = () => body.evaluate((element) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    return editor.getEditorState().read(() => editor.getEditorState()._nodeMap.get('root')!.getTextContent());
  });
  expect(await nextText(), 'the next tab shows the note as the server has it').toBe('Intro line.');
  const recover = pane.getByRole('button', { name: 'Recover unsaved text (1)', exact: true });
  const show = pane.getByRole('button', { name: 'Show text', exact: true });
  await expect(show.or(recover).first(), 'the next tab offers the unsent text back').toBeVisible({ timeout: PEER_TIMEOUT });
  if (await recover.isVisible()) await recover.click();
  await show.first().click();
  const offered = await pane.locator('pre').allInnerTexts();
  expect(offered.map((text) => count(text, UNSENT.trim())), 'the unsent text, once, in the card').toEqual([1]);
  await next.close();
  // Ben's stopped tab still holds the text and would ask before a reload; only Ada reloads.
  ada.observations.clear();
  await ada.page.reload();
  await ui.waitLive(ada, id);
  expect(await docText(ada, id), 'after a reload the note is as the server has it').toBe('Intro line.');
});
