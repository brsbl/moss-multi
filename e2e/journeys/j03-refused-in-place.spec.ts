// j03-refused-in-place (T9.63): a write the server refuses at a note's text limit is taken back in the window, in
// place. The note never closes: the editor keeps its binding, the caret stays where she was typing and the note where
// it was scrolled, and the next key is an ordinary key, saved where she typed it. Every leg makes the refusal the honest
// way: a note imported to just under its text limit, and a paste with more characters than it has room for, which the
// window does not measure (only a paste of 40,000 characters or 800 lines is checked in the window).
//
// The notes are created through POST /api/docs as declared setup.
import type { Actor, Actors } from '../lib/actors.ts';
import { APP_STATE_ATTR, BODY_BINDING_ATTR, INPUT_REFUSAL_ATTR } from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { prose } from '../lib/large-notes.ts';
import { importNote, pastePlain, TEXT_NOTICE } from '../lib/paste.ts';
import type { Stack } from '../lib/stack.ts';
import { expect, test, ui } from '../lib/test.ts';

/** protocol/limits TEXT_CHAR_CAP. */
const TEXT_CHAR_CAP = 1_020_000;
const LOAD_TIMEOUT = 240_000;
const ACK_TIMEOUT = 30_000;
const TYPING = 'Typing line.';
const SHAPES = [
  'Opening line.',
  '- first item\n- second item',
  'Plain words here.',
  '| head one | head two |\n| --- | --- |\n| cell one | cell two |',
  'Middle of this line.',
];
const CLOSING = 'Closing line.';
/** What does not fit: 300 characters into a note with room for 200. */
const OVERFLOW = 'q'.repeat(300);

/** The note's markdown: the shapes, prose, the typing line half way down, prose to `fill` characters, the last line. */
function nearLimit(fill: number): string {
  const parts = [...SHAPES];
  let total = parts.join('').length + TYPING.length + CLOSING.length;
  const before: string[] = [];
  const after: string[] = [];
  for (let i = 0; total < fill; i += 1) {
    const paragraph = prose(i, 280);
    (i % 2 === 0 ? before : after).push(paragraph);
    total += paragraph.length;
  }
  return [...parts, ...before, TYPING, ...after, CLOSING].join('\n\n');
}

async function land(actor: Actor, path: string): Promise<void> {
  await actor.goto(path);
  await actor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 60_000 });
}

/** Page side: every value the body's binding attribute takes, and the in-place refusals the window made. */
async function record(actor: Actor, docId: string): Promise<void> {
  await actor.page.evaluate(({ selector, attr }) => {
    const w = window as unknown as { __rip?: string[] };
    w.__rip = [];
    const body = document.querySelector(selector)?.querySelector(`[${attr}]`);
    if (!body) throw new Error('no body');
    new MutationObserver(() => {
      const state = body.getAttribute(attr) ?? 'none';
      if (state !== 'live') w.__rip!.push(state);
    }).observe(body, { attributes: true, attributeFilter: [attr] });
  }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, attr: BODY_BINDING_ATTR });
}

/** The states other than live the body went through since `record`, and the window's in-place refusals so far. */
const recorded = (actor: Actor) => actor.page.evaluate(() => ({
  states: [...new Set((window as unknown as { __rip?: string[] }).__rip ?? [])],
  inPlace: performance.getEntriesByName('moss-refused-in-place').length,
}));

/** Where the keyboard is: the focused part, the block holding the caret and the offset in it, and the scroll. */
async function place(actor: Actor, docId: string) {
  return actor.page.evaluate(({ selector, attr }) => {
    const body = document.querySelector(selector)?.querySelector(`[${attr}]`) ?? null;
    const active = document.activeElement;
    const where = !active ? 'none' : active === document.body ? 'page' : body && body.contains(active) ? 'body' : active.tagName.toLowerCase();
    const selection = window.getSelection();
    const anchor = selection && selection.rangeCount > 0 ? selection.anchorNode : null;
    let block: string | null = null;
    let offset: number | null = null;
    if (anchor && body && body.contains(anchor)) {
      const start = anchor instanceof Element ? anchor : anchor.parentElement;
      const host = start?.closest('p, li, td, th, h1, h2, h3, pre, blockquote') ?? body;
      const range = document.createRange();
      range.selectNodeContents(host);
      range.setEnd(anchor, selection!.anchorOffset);
      offset = range.toString().length;
      block = host.textContent ?? '';
    }
    let scroller: Element | null = body;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return { where, block, offset, scrollTop: scroller ? Math.round(scroller.scrollTop) : null };
  }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, attr: BODY_BINDING_ATTR });
}

/** The body's characters, as the limit counts them closely enough here: its text. */
const bodyLength = (actor: Actor, docId: string): Promise<number> =>
  ui.body(actor, docId).evaluate((el) => (el.textContent ?? '').length);

/** Puts the caret inside the first body text node holding `text`, at `offset`, as a click there would. */
async function caretAt(actor: Actor, docId: string, text: string, offset: number): Promise<void> {
  await ui.body(actor, docId).evaluate((root, { text, offset }) => {
    (root as HTMLElement).focus();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = (node.textContent ?? '').indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at + offset);
      range.setEnd(node, at + offset);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      (node.parentElement as HTMLElement | null)?.scrollIntoView({ block: 'center' });
      return;
    }
    throw new Error(`no body text "${text}"`);
  }, { text, offset });
  await actor.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/** The block of the typing line, by its start. */
const typingLine = (actor: Actor, docId: string) => ui.body(actor, docId).locator('p').filter({ hasText: TYPING }).first();

/** The caret at the very end of the typing line (End goes only to the end of a wrapped line's visual row). */
async function caretAtLineEnd(actor: Actor, docId: string): Promise<void> {
  await typingLine(actor, docId).evaluate((line) => {
    (line.closest('[contenteditable]') as HTMLElement | null)?.focus();
    const walker = document.createTreeWalker(line, NodeFilter.SHOW_TEXT);
    let last: Node | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node;
    if (!last) throw new Error('no text in the typing line');
    const range = document.createRange();
    range.setStart(last, (last.textContent ?? '').length);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    line.scrollIntoView({ block: 'center' });
  });
  await actor.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/** A note near its text limit, opened in `actor`, with the typing line filled so that `room` characters are left. */
async function openNearLimit(actor: Actor, stack: Stack, room: number): Promise<string> {
  const docId = await importNote(actor, stack, 'At the limit', nearLimit(TEXT_CHAR_CAP - 600));
  await land(actor, `/d/${docId}`);
  await ui.waitBodyLive(actor, docId, LOAD_TIMEOUT);
  await actor.observeEditor(docId);
  const line = typingLine(actor, docId);
  await line.scrollIntoViewIfNeeded();
  await line.click();
  await actor.page.keyboard.press('End');
  const left = TEXT_CHAR_CAP - (await bodyLength(actor, docId));
  if (left > room) await actor.page.keyboard.insertText('p'.repeat(left - room));
  await ui.waitAcked(actor, docId, ACK_TIMEOUT);
  return docId;
}

/** The paste does not fit: the server refuses it, the notice names the limit, and nothing of it stays. */
async function refusedPaste(actor: Actor, docId: string): Promise<void> {
  await pastePlain(actor, docId, OVERFLOW);
  await expect(actor.page.locator(`[${INPUT_REFUSAL_ATTR}]`), 'the refusal names the limit').toContainText(TEXT_NOTICE, { timeout: 30_000 });
  await expect.poll(async () => (await ui.body(actor, docId).evaluate((el) => (el.textContent ?? '').includes('qqq'))), {
    message: 'nothing of the paste stays', timeout: 30_000,
  }).toBe(false);
  await ui.waitBodyLive(actor, docId, LOAD_TIMEOUT);
}

/** A second window of the same person, opened on the saved note: what the server kept. */
async function savedText(actors: Actors, actor: Actor, docId: string): Promise<string> {
  const fresh = await actors.sameAs(actor, { label: `${actor.label}-saved`, path: `/d/${docId}` });
  await ui.waitBodyLive(fresh, docId, LOAD_TIMEOUT);
  return ui.fieldText(fresh, docId, 'body');
}

test.describe('j03-refused-in-place', () => {
  test('j03-refused-in-place: a paste that does not fit is taken back in place in every kind of line: the note never closes, the caret and the scroll stay, and the next keys are saved where she typed them @p:col-4', async ({ actors, stack }) => {
    test.setTimeout(600_000);
    actors.solo('one person typing in her own note at its size limit; a second window of hers reads what was saved');
    const owner = await actors.principal('ada');
    const ada = await actors.session(owner, { label: 'ada' });
    const docId = await openNearLimit(ada, stack, 200);
    ada.expectReconnects(80, docId);
    await record(ada, docId);

    // 1. Half way down a long note, at the end of the typing line.
    const before = await place(ada, docId);
    expect(before.scrollTop ?? 0, 'the typing line is half way down the note').toBeGreaterThan(1_000);
    await refusedPaste(ada, docId);
    const after = await place(ada, docId);
    console.log(`J03RIP-1 ${JSON.stringify({ engine: test.info().project.name, before: { ...before, block: before.block?.slice(-12) }, after: { ...after, block: after.block?.slice(-12) }, states: (await recorded(ada)).states })}`);
    expect.soft((await recorded(ada)).states, 'the note never closed').toEqual([]);
    expect.soft(after.where, 'the keyboard is still in the note').toBe('body');
    expect.soft({ block: after.block, offset: after.offset }, 'the caret is where it was before the paste').toEqual({ block: before.block, offset: before.offset });
    expect.soft(Math.abs((after.scrollTop ?? 0) - (before.scrollTop ?? 0)), 'the note is scrolled where it was').toBeLessThanOrEqual(4);
    await ada.page.keyboard.type('XYZ', { delay: 150 });
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
    const typed1 = ((await typingLine(ada, docId).textContent()) ?? '').slice(-8);
    console.log(`J03RIP-1-XYZ ${JSON.stringify({ engine: test.info().project.name, tail: typed1 })}`);
    expect.soft(typed1.endsWith('pXYZ'), `XYZ is at the end of the typing line: ${JSON.stringify(typed1)}`).toBe(true);

    // 2. In each kind of line: the caret, the refused paste, then one key.
    const shapes: { name: string; at: () => Promise<void>; then?: () => Promise<void> }[] = [
      { name: 'end of a list item', at: () => caretAt(ada, docId, 'second item', 'second item'.length) },
      { name: 'after a bold toggle', at: () => caretAt(ada, docId, 'Plain words here.', 'Plain words here.'.length), then: () => ada.page.keyboard.press('ControlOrMeta+b') },
      { name: 'end of a table cell', at: () => caretAt(ada, docId, 'cell two', 'cell two'.length) },
      { name: 'start of a table cell', at: () => caretAt(ada, docId, 'cell one', 0) },
      { name: 'middle of a line', at: () => caretAt(ada, docId, 'Middle of this line.', 9) },
      { name: 'a new paragraph', at: () => caretAt(ada, docId, CLOSING, CLOSING.length), then: () => ada.page.keyboard.press('Enter') },
    ];
    const failures: string[] = [];
    for (const shape of shapes) {
      await shape.at();
      if (shape.then) await shape.then();
      await ui.waitAcked(ada, docId, ACK_TIMEOUT);
      const start = await place(ada, docId);
      await refusedPaste(ada, docId);
      const back = await place(ada, docId);
      if (back.block !== start.block || back.offset !== start.offset) failures.push(`${shape.name}: the caret moved from ${JSON.stringify(start)} to ${JSON.stringify(back)}`);
      await ada.page.keyboard.type('X');
      await ui.waitAcked(ada, docId, ACK_TIMEOUT);
      const typed = await place(ada, docId);
      const want = start.block === null || start.offset === null ? null : `${start.block.slice(0, start.offset)}X${start.block.slice(start.offset)}`;
      if (typed.block !== want) failures.push(`${shape.name}: the line reads ${JSON.stringify(typed.block)}, not ${JSON.stringify(want)}`);
    }
    console.log(`J03RIP-2 ${JSON.stringify({ engine: test.info().project.name, failures })}`);
    expect.soft(failures, 'in every kind of line the key lands where she typed it').toEqual([]);
    expect.soft((await recorded(ada)).states, 'the note never closed').toEqual([]);

    // 3. Typing at the limit at a person's pace: the keys that fit stay, in order; the rest are taken back with the notice.
    const line = typingLine(ada, docId);
    await caretAtLineEnd(ada, docId);
    const left = TEXT_CHAR_CAP - (await bodyLength(ada, docId));
    if (left > 10) await ada.page.keyboard.insertText('r'.repeat(left - 10));
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
    const letters = 'abcdefghijklmnopqrstuvwxyz0123456789ABCD';
    const refusalsBefore = (await recorded(ada)).inPlace;
    await ada.page.keyboard.type(letters, { delay: 150 });
    await ada.page.waitForTimeout(1_500);
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
    const end = (await line.textContent()) ?? '';
    const seen = await recorded(ada);
    console.log(`J03RIP ${JSON.stringify({ engine: test.info().project.name, tail: end.slice(-14), inPlace: seen.inPlace - refusalsBefore, states: seen.states })}`);
    expect.soft(end.endsWith(`r${letters.slice(0, 10)}`), `the ten keys that fit end the line: ${JSON.stringify(end.slice(-14))}`).toBe(true);
    expect.soft(seen.states, 'the note never closed').toEqual([]);
    expect.soft(seen.inPlace - refusalsBefore, 'keys past the limit were refused in place').toBeGreaterThan(0);

    // 4. Two keys fit, a third does not, and a Backspace follows at once: it was aimed at the third key.
    await caretAtLineEnd(ada, docId);
    await ada.page.keyboard.press('Backspace');
    await ada.page.keyboard.press('Backspace');
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
    const kept = letters.slice(0, 8);
    await ada.page.keyboard.type('efg', { delay: 60 });
    await ada.page.keyboard.press('Backspace');
    await ada.page.waitForTimeout(1_500);
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
    const quick = ((await line.textContent()) ?? '').slice(-12);
    console.log(`J03RIP-BACKSPACE ${JSON.stringify({ engine: test.info().project.name, tail: quick, want: `${kept}ef` })}`);

    // What the server kept is what her window shows.
    const mine = await ui.fieldText(ada, docId, 'body');
    expect.soft(mine.includes('qqq'), 'no paste in her window').toBe(false);
    expect.soft(await savedText(actors, ada, docId), 'the saved note is her window').toBe(mine);
    expect.soft(quick.endsWith(`${kept}ef`), `a Backspace aimed at a key taken back removes nothing she typed before it: ${JSON.stringify(quick)}`).toBe(true);
  });

  test('j03-refused-in-place: probe, an input method composing past the text limit (Chromium, through its protocol) @p:col-4', async ({ actors, stack }) => {
    test.skip(test.info().project.name !== 'chromium', 'composition is driven through the Chromium protocol');
    test.setTimeout(600_000);
    actors.solo('one person composing in her own note at its size limit; a second window of hers reads what was saved');
    const owner = await actors.principal('ada');
    const ada = await actors.session(owner, { label: 'ada' });
    const docId = await openNearLimit(ada, stack, 2);
    ada.expectReconnects(40, docId);
    await record(ada, docId);
    await caretAtLineEnd(ada, docId);
    const cdp = await ada.context.newCDPSession(ada.page);
    const steps: unknown[] = [];
    for (const text of ['か', 'かな', 'かなに', 'かなにぬ']) {
      await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      await ada.page.waitForTimeout(400);
      steps.push({ text, tail: ((await typingLine(ada, docId).textContent()) ?? '').slice(-6), seen: await recorded(ada) });
    }
    await cdp.send('Input.insertText', { text: 'かなにぬ' });
    await ada.page.waitForTimeout(1_500);
    await ui.waitBodyLive(ada, docId, LOAD_TIMEOUT);
    await ui.waitAcked(ada, docId, ACK_TIMEOUT).catch(() => undefined);
    const committed = ((await typingLine(ada, docId).textContent()) ?? '').slice(-6);
    await ada.page.keyboard.type('X');
    await ada.page.waitForTimeout(1_000);
    await ui.waitAcked(ada, docId, ACK_TIMEOUT).catch(() => undefined);
    const after = { tail: ((await typingLine(ada, docId).textContent()) ?? '').slice(-6), place: await place(ada, docId), seen: await recorded(ada) };
    const mine = await ui.fieldText(ada, docId, 'body');
    const saved = await savedText(actors, ada, docId);
    console.log(`J03RIP-IME ${JSON.stringify({ engine: test.info().project.name, steps, committed, after: { ...after, place: { ...after.place, block: after.place.block?.slice(-8) } }, savedIsWindow: saved === mine })}`);
    expect.soft(saved, 'the saved note is her window').toBe(mine);
  });

  test('j03-refused-in-place: a co-editor typing through her refused paste keeps every key where he typed it, and her next keys land at her caret @p:col-4', async ({ actors, stack }) => {
    test.setTimeout(600_000);
    const owner = await actors.principal('ada');
    const peer = await actors.principal('ben');
    const ada = await actors.session(owner, { label: 'ada' });
    const docId = await openNearLimit(ada, stack, 200);
    ada.expectReconnects(20, docId);
    await grantDoc(ada, docId, peer, 'editor');
    const ben = await actors.session(peer, { label: 'ben' });
    await land(ben, `/d/${docId}`);
    await ui.waitBodyLive(ben, docId, LOAD_TIMEOUT);
    await actors.requireDistinct(2);
    await ben.observeEditor(docId);
    await record(ada, docId);
    const before = await place(ada, docId);

    // Ben types at 50 ms a key at the end of the opening line, from before her paste until after it is taken back.
    await caretAt(ben, docId, 'Opening line.', 'Opening line.'.length);
    const his = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const typing = ben.page.keyboard.type(his, { delay: 50 });
    await ada.page.waitForTimeout(600);
    await refusedPaste(ada, docId);
    await typing;
    const after = await place(ada, docId);
    await ada.page.keyboard.type('XYZ', { delay: 150 });
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
    await ui.waitAcked(ben, docId, ACK_TIMEOUT);
    await expect.poll(async () => (await ui.fieldText(ada, docId, 'body')) === (await ui.fieldText(ben, docId, 'body')), {
      message: 'both windows read the same note', timeout: 30_000,
    }).toBe(true);
    const opening = await ui.body(ada, docId).locator('p').filter({ hasText: 'Opening line.' }).first().textContent();
    const seen = await recorded(ada);
    console.log(`J03RIP-PEER ${JSON.stringify({ engine: test.info().project.name, opening, before, after, inPlace: seen.inPlace, states: seen.states })}`);
    expect.soft(seen.states, 'her note never closed').toEqual([]);
    expect.soft({ block: after.block, offset: after.offset }, 'her caret is where it was before the paste').toEqual({ block: before.block, offset: before.offset });
    expect.soft(opening, 'every key he typed is in his line, in order').toBe(`Opening line.${his}`);
    expect.soft((await typingLine(ada, docId).textContent())?.endsWith('pXYZ'), 'her XYZ is at the end of her line').toBe(true);
    expect.soft((await ui.fieldText(ben, docId, 'body')).includes('qqq'), 'nothing of her paste reached him').toBe(false);
  });
});
