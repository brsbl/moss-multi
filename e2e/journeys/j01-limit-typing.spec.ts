// j01-limit-typing (T9.63; T9.58 addendum 2, ruling 10): before an edit leaves the window, the window counts what the
// note would hold after it, as the server counts, and refuses there an edit the server would have to refuse, with the
// sentence the server's refusal shows. The note stays open, the caret and the scroll do not move, the keys that fit
// land, the keys typed next land where she is typing, and a Backspace typed after refused keys removes none of her
// saved text. Every note is reached honestly: imported through POST /api/docs and brought to an exact room by typing.
import type { Locator } from '@playwright/test';
import type { Actor } from '../lib/actors.ts';
import {
  caretAtBlockEnd, caretAtEnd, copyText, heldChars, lineText, lineTop, noteAtTextLimit, notice, noticeGone, OPEN_TIMEOUT, scrolledFraction,
  servedLine, viewOf, editorCaret, watchPage, watchWire,
} from '../lib/limit-typing.ts';
import { TEXT_CHAR_CAP } from '../../packages/protocol/src/limits.ts';
import { exported, pastePlain, TEXT_NOTICE } from '../lib/paste.ts';
import { expect, test, ui } from '../lib/test.ts';

test('j01-limit-typing: a paste that does not fit is refused in the window and the keys typed next land where she was typing @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person typing in her own note at its size limit');
  const { ada, docId, wire, opens, states, notices } = await noteAtTextLimit(actors, stack, 200);
  const before = await lineText(ada, docId);
  expect(await scrolledFraction(ada, docId), 'declared setup: her line is half way down a long note, scrolled to').toBeGreaterThan(0.3);
  const view = await viewOf(ada, docId);
  expect(view.caret, 'declared setup: the caret is at the end of her line').toBe(before!.length);
  const top = await lineTop(ada, docId);
  // She pastes 300 characters into the line, 100 more than fit, then types XYZ without a click.
  await pastePlain(ada, docId, 'q'.repeat(300));
  await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
  expect(await states(), 'the note never closed').toEqual(['live']);
  expect(await lineText(ada, docId), 'nothing is pasted: her line is unchanged').toBe(before);
  expect(await viewOf(ada, docId), 'the scroll and the caret did not move').toEqual(view);
  expect(await lineTop(ada, docId), 'while the sentence shows, her line stays where it was on the screen').toBe(top);
  await ada.page.keyboard.type('XYZ');
  await ui.waitAcked(ada, docId, 30_000);
  expect(await lineText(ada, docId), 'XYZ, typed without a click, is at the end of her line').toBe(`${before}XYZ`);
  expect(await servedLine(ada, docId), 'and the server holds it there').toBe(`${before}XYZ`);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the body never left live').toEqual(['live']);
  expect(await notices(), 'the one sentence shown is the size-limit sentence').toEqual([TEXT_NOTICE]);
});

test('j01-limit-typing: the size-limit sentence floats at the bottom of the pane at its own width, and covers nothing of the note\'s title @p:col-1', async ({ actors, stack }) => {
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
  const covers = shown.x < titleBox!.x + titleBox!.width && titleBox!.x < shown.x + shown.width
    && shown.y < titleBox!.y + titleBox!.height && titleBox!.y < shown.y + shown.height;
  expect(covers, 'the sentence covers nothing of the title').toBe(false);
  expect(shown.y + shown.height, 'it floats at the bottom of the pane').toBeGreaterThan(pane.y + pane.height - 80);
  expect(shown.width, 'at its own width, not the pane\'s').toBeLessThan(pane.width - 32);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the body never left live').toEqual(['live']);
});

test('j01-limit-typing: typing at the text limit, the keys that fit land and the rest are refused in the window @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person typing in her own note at its size limit');
  const { ada, docId, wire, opens, states, notices } = await noteAtTextLimit(actors, stack, 10);
  const before = await lineText(ada, docId);
  await ada.page.keyboard.type('abcdefghijklmnopqrst', { delay: 100 });
  expect(await lineText(ada, docId), 'the ten keys that fit are in her line').toBe(`${before}abcdefghij`);
  await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
  expect(await states(), 'the note never closed').toEqual(['live']);
  await ui.waitAcked(ada, docId, 30_000);
  expect(await servedLine(ada, docId), 'the ten keys are served, in order').toBe(`${before}abcdefghij`);
  // End clears the refused keys: the two Backspaces after it remove j and i, and YZ then fits.
  await ada.page.keyboard.press('End');
  await ada.page.keyboard.press('Backspace');
  await ada.page.keyboard.press('Backspace');
  expect(await lineText(ada, docId), 'End, then two Backspaces remove j and i').toBe(`${before}abcdefgh`);
  await ada.page.keyboard.type('YZ', { delay: 100 });
  await ui.waitAcked(ada, docId, 30_000);
  expect(await lineText(ada, docId), 'YZ then lands').toBe(`${before}abcdefghYZ`);
  expect(await servedLine(ada, docId), 'and the server holds it').toBe(`${before}abcdefghYZ`);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the body never left live').toEqual(['live']);
  expect([...new Set(await notices())], 'the one sentence shown is the size-limit sentence').toEqual([TEXT_NOTICE]);
});

test('j01-limit-typing: a Backspace typed after refused keys removes none of her saved text @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person typing in her own note at its size limit');
  const { ada, docId, wire, opens, states } = await noteAtTextLimit(actors, stack, 2);
  const before = await lineText(ada, docId);
  // (a) e and f fit, g is refused; typed in one run, the first Backspace is aimed at g, the second at f.
  await ada.page.keyboard.type('efg', { delay: 60 });
  await ada.page.keyboard.press('Backspace', { delay: 60 });
  await ada.page.keyboard.press('Backspace', { delay: 60 });
  expect(await lineText(ada, docId), 'only f, the key the second Backspace was aimed at, is gone').toBe(`${before}e`);
  await ui.waitAcked(ada, docId, 30_000);
  expect(await servedLine(ada, docId), 'and the server holds the same').toBe(`${before}e`);
  // (b) One character fits: u lands, then v, w and x are refused. After the notice has gone, three Backspaces each
  // remove nothing and show the sentence again; the fourth removes u.
  await ada.page.keyboard.type('uvwx', { delay: 60 });
  expect(await lineText(ada, docId), 'u lands and v, w and x are refused').toBe(`${before}eu`);
  for (let i = 1; i <= 3; i += 1) {
    await noticeGone(ada, `the notice has gone before Backspace ${i}`);
    await ada.page.keyboard.press('Backspace');
    await expect(notice(ada), `Backspace ${i} shows the sentence again`).toHaveText(TEXT_NOTICE);
    expect(await lineText(ada, docId), `Backspace ${i}, aimed at a refused key, removes nothing`).toBe(`${before}eu`);
  }
  await ada.page.keyboard.press('Backspace');
  expect(await lineText(ada, docId), 'the fourth Backspace removes her last character').toBe(`${before}e`);
  await ui.waitAcked(ada, docId, 30_000);
  expect(await servedLine(ada, docId), 'and the server holds the same').toBe(`${before}e`);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the body never left live').toEqual(['live']);
});

test('j01-limit-typing: a Backspace typed right after a refused paste removes none of her saved text @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person typing in her own note at its size limit');
  const { ada, docId, wire, opens, states } = await noteAtTextLimit(actors, stack, 5);
  const before = await lineText(ada, docId);
  await pastePlain(ada, docId, 'q'.repeat(20));
  await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
  await ada.page.keyboard.press('Backspace');
  await expect(notice(ada), 'the Backspace aimed at the refused paste shows the sentence').toHaveText(TEXT_NOTICE);
  await ui.waitBodyLive(ada, docId, OPEN_TIMEOUT);
  expect(await lineText(ada, docId), 'the line is unchanged').toBe(before);
  await ada.page.keyboard.press('Backspace');
  expect(await lineText(ada, docId), 'the second Backspace removes her last character').toBe(before!.slice(0, -1));
  await ui.waitAcked(ada, docId, 30_000);
  expect(await servedLine(ada, docId), 'and the server holds the same').toBe(before!.slice(0, -1));
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the body never left live').toEqual(['live']);
});

test('j01-limit-typing: a Markdown paste is measured by the text it makes @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person pasting into her own note at its size limit');
  const { ada, docId, wire, opens, states } = await noteAtTextLimit(actors, stack, 4, { after: CODE_BETWEEN });
  const before = await servedLine(ada, docId);
  // Ten characters of Markdown make four of text: they fit. (Moss reads plain text as Markdown when it holds two
  // kinds of inline markup, here bold and code.)
  await pastePlain(ada, docId, '**ab** `c`');
  await ui.waitAcked(ada, docId, 30_000);
  expect(await servedLine(ada, docId), 'a paste of **ab** `c` lands as bold "ab" and code "c"').toBe(`${before}**ab** \`c\``);
  // Then eight characters of text with none left.
  await pastePlain(ada, docId, '**abcdef** `gh`');
  await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the note never closed').toEqual(['live']);
  await ui.waitAcked(ada, docId, 30_000);
  expect(await servedLine(ada, docId), 'nothing of the refused paste is served').toBe(`${before}**ab** \`c\``);
  // With no room left, she selects from Q1 through the code block to Q2 and pastes six characters over it: four
  // characters of text and the block's fifty go, six come, so the note shrinks.
  await ui.body(ada, docId).evaluate((element) => {
    const blocks = [...element.querySelectorAll('p')];
    const first = blocks.find((block) => block.textContent === 'Q1');
    const last = blocks.find((block) => block.textContent === 'Q2');
    if (!first || !last) throw new Error('declared setup: Q1 and Q2 are in the note');
    const range = document.createRange();
    range.setStart(first, 0);
    range.setEnd(last, last.childNodes.length);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await expect.poll(() => editorCaret(ada, docId), { message: 'declared setup: the editor has taken her selection' }).toMatch(/^Q1@0$/);
  await pastePlain(ada, docId, 'Merged');
  await ui.waitAcked(ada, docId, 30_000);
  const served = await exported(ada, docId);
  expect(served.split('\n'), 'a paste over a selection holding a code block, which shrinks the note, lands').toContain('Merged');
  expect(served, 'and the block it replaced is gone').not.toContain(CODE_TEXT);
  expect(wire.refused, 'still no write reached the server refused').toBe(0);
  expect(await states(), 'the note still never closed').toEqual(['live']);
});

/** A code block of fifty characters between two short lines. */
const CODE_TEXT = 'c'.repeat(50);
const CODE_BETWEEN = ['Q1', `\`\`\`js\n${CODE_TEXT}\n\`\`\``, 'Q2'].join('\n\n');

/** A note with a table and a tab group whose widths she saved, and a list, a bold line and a mid line beside her line. */
const LAYOUT_BLOCKS = [
  '| Original | Value |\n| --- | --- |\n| Cell start | Cell end |',
  ':::tabs\n=== First\nFirst panel\n=== Second\nSecond panel\n:::',
  '- List item',
  'Mid line here.',
  'Bold here',
  'New paragraph after this.',
].join('\n\n');

/** Drags a resize handle with the real pointer, in steps, as a person does. */
async function drag(actor: Actor, handle: Locator, dx: number) {
  await handle.scrollIntoViewIfNeeded();
  const box = await handle.boundingBox();
  if (!box) throw new Error('resize handle not visible');
  const x = box.x + box.width / 2; const y = box.y + box.height / 2;
  await actor.page.mouse.move(x, y); await actor.page.mouse.down();
  await actor.page.mouse.move(x + dx / 2, y, { steps: 4 }); await actor.page.mouse.move(x + dx, y, { steps: 4 });
  await actor.page.mouse.up();
}

test('j01-limit-typing: in a note with a table that has a saved layout, keys typed after a refused paste land where she was typing @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(420_000);
  const benPrincipal = await actors.principal('ben');
  const { ada, docId } = await noteAtTextLimit(actors, stack, 100, { before: LAYOUT_BLOCKS, peer: benPrincipal });
  const body = () => ui.body(ada, docId);
  // Her saved layout: a column resize and a tab title resize through their real handles, then a reload restores them.
  await body().getByRole('cell', { name: 'Cell start', exact: true }).click();
  await drag(ada, ada.page.getByRole('separator', { name: 'Resize table columns 1 and 2', exact: true }), 80);
  await drag(ada, body().getByRole('separator', { name: 'Resize First tab title', exact: true }), 60);
  await ui.waitAcked(ada, docId, 30_000);
  await ada.page.reload();
  await ui.waitBodyLive(ada, docId, OPEN_TIMEOUT);
  await ada.declareRemount(docId);
  ada.expectReconnects(1, docId);
  const wire = watchWire(ada);
  const ben = await actors.session(benPrincipal);
  await ben.goto(`/d/${docId}`);
  await ui.waitBodyLive(ben, docId, OPEN_TIMEOUT);
  await ben.observeEditor(docId);
  const page = await watchPage(ada, docId);
  const benPage = await watchPage(ben, docId);
  const refusedPaste = async (text: string, where: string) => {
    await pastePlain(ada, docId, text);
    await expect(notice(ada), `${where}: the size-limit sentence is shown`).toHaveText(TEXT_NOTICE);
    await ada.page.keyboard.type('XYZ');
  };
  const lands = async (start: string, want: string, where: string, exact = false) => {
    expect(await lineText(ada, docId, start, exact), `${where}: XYZ lands where she typed it`).toBe(want);
    await ui.waitAcked(ada, docId, 30_000);
    await expect.poll(() => lineText(ben, docId, start, exact), { message: `${where}: and Ben sees it there`, timeout: 30_000 }).toBe(want);
  };
  const long = 'q'.repeat(300);

  await body().getByRole('cell', { name: 'Cell start', exact: true }).click();
  await ada.page.keyboard.press('Home');
  await refusedPaste(long, 'a table cell\'s start');
  await lands('XYZCell start', 'XYZCell start', 'a table cell\'s start');

  await body().getByRole('cell', { name: 'Cell end', exact: true }).click();
  await ada.page.keyboard.press('End');
  await refusedPaste(long, 'a table cell\'s end');
  await lands('Cell end', 'Cell endXYZ', 'a table cell\'s end');

  // Each caret key waits until the editor has taken the one before it: a key pressed sooner acts on the caret before it.
  await caretAtEnd(ada, docId, 'Mid line here.');
  await ada.page.keyboard.press('Home');
  await expect.poll(() => editorCaret(ada, docId), { message: 'declared setup: her caret is at the start of the line' }).toBe('Mid line here.@0');
  for (let i = 1; i <= 4; i += 1) {
    await ada.page.keyboard.press('ArrowRight');
    await expect.poll(() => editorCaret(ada, docId), { message: 'declared setup: her caret moves along the line' }).toBe(`Mid line here.@${i}`);
  }
  await refusedPaste(long, 'mid-line');
  await lands('Mid ', 'Mid XYZline here.', 'mid-line');

  await caretAtEnd(ada, docId, 'List item');
  await refusedPaste(long, 'a list item\'s end');
  await lands('List item', 'List itemXYZ', 'a list item\'s end');

  await caretAtEnd(ada, docId, 'Bold here');
  await ada.page.keyboard.press('ControlOrMeta+b');
  await refusedPaste(long, 'after a bold toggle');
  await lands('Bold here', 'Bold hereXYZ', 'after a bold toggle');
  expect((await exported(ada, docId)).split('\n'), 'after a bold toggle: XYZ is bold').toContain('Bold here**XYZ**');

  await caretAtEnd(ada, docId, 'New paragraph after this.');
  await ada.page.keyboard.press('Enter');
  await refusedPaste(long, 'a new paragraph');
  await lands('XYZ', 'XYZ', 'a new paragraph', true);

  const table = `| ${'a'.repeat(80)} | ${'b'.repeat(80)} |\n| --- | --- |\n| ${'c'.repeat(80)} | ${'d'.repeat(80)} |`;
  await caretAtEnd(ada, docId, 'Mid XYZline here.');
  await refusedPaste(table, 'a Markdown table');
  await lands('Mid XYZline here.', 'Mid XYZline here.XYZ', 'a Markdown table');

  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(0);
  expect(await page.states(), 'her note never closed').toEqual(['live']);
  expect(await benPage.states(), 'nor Ben\'s').toEqual(['live']);
});

test('j01-limit-typing: Ben\'s keys typed through Ada\'s refused paste all land in order, and neither note closes @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  const benPrincipal = await actors.principal('ben');
  const { ada, docId, wire, opens, states } = await noteAtTextLimit(actors, stack, 200, { after: 'Ben line.', peer: benPrincipal });
  const ben = await actors.session(benPrincipal);
  await ben.goto(`/d/${docId}`);
  await ui.waitBodyLive(ben, docId, OPEN_TIMEOUT);
  await ben.observeEditor(docId);
  const benPage = await watchPage(ben, docId);
  await caretAtEnd(ben, docId, 'Ben line.');
  const view = await viewOf(ada, docId);
  const keys = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const typing = ben.page.keyboard.type(keys, { delay: 50 });
  // Her paste goes in while his keys are arriving.
  await expect.poll(() => lineText(ada, docId, 'Ben line.'), { message: 'Ben\'s first keys reach Ada', timeout: 30_000 }).toMatch(/^Ben line\.abc/);
  await pastePlain(ada, docId, 'q'.repeat(300));
  await expect(notice(ada), 'the size-limit sentence is shown to Ada').toHaveText(TEXT_NOTICE);
  await typing;
  expect(await states(), 'her note never closed').toEqual(['live']);
  for (const actor of [ben, ada]) {
    await ui.waitAcked(actor, docId, 30_000);
    await expect.poll(() => lineText(actor, docId, 'Ben line.'), { message: `${actor.label}: Ben's line is whole and in order`, timeout: 30_000 }).toBe(`Ben line.${keys}`);
  }
  expect(await servedLine(ada, docId, 'Ben line.'), 'and the server holds it').toBe(`Ben line.${keys}`);
  expect(await viewOf(ada, docId), 'her caret and her scroll did not move').toEqual(view);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'her doc socket never reopened').toBe(opens);
  expect(await benPage.states(), 'nor did Ben\'s note close').toEqual(['live']);
});

test('j01-limit-typing: under Note stats at the text limit a key changes nothing and nothing is said @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person typing in her own note at its size limit');
  const { ada, docId, wire, opens, states, notices } = await noteAtTextLimit(actors, stack, 0);
  const before = await lineText(ada, docId);
  const more = ada.page.getByRole('button', { name: 'More actions', exact: true });
  const stats = ada.page.getByRole('dialog', { name: 'Note stats' });
  await more.click();
  await ada.page.getByRole('menuitem', { name: 'Note stats', exact: true }).click();
  await expect(stats, 'Note stats opens').toBeVisible();
  await ada.page.keyboard.press('q');
  await pastePlain(ada, docId, 'q'.repeat(20));
  // A caret key first (WebKit then puts the focus in the note under the dialog), then a letter.
  await ada.page.keyboard.press('ArrowLeft');
  await ada.page.keyboard.press('q');
  await ada.page.keyboard.press('Escape');
  await expect(stats, 'Escape closes Note stats').toBeHidden();
  expect(await lineText(ada, docId), 'a letter and a paste under Note stats change nothing').toBe(before);
  expect(await notices(), 'and nothing is said').toEqual([]);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the note never closed').toEqual(['live']);
});

/** A field inside the body: how the note holds it, how she opens it, its input, and its text in the server's export. */
interface Field {
  markdown: string;
  seed: string;
  open: (actor: Actor, docId: string) => Promise<void>;
  input: (actor: Actor, docId: string) => Locator;
  served: (markdown: string) => string | null;
}
const fence = (language: string) => (markdown: string) => new RegExp(`\`\`\`${language}\\n([\\s\\S]*?)\\n\`\`\``).exec(markdown)?.[1] ?? null;
const FORMULA_INPUT = (actor: Actor) => actor.page.getByRole('dialog', { name: /^Edit formula$/ }).getByLabel('Formula expression');
const FIELDS: Record<'code' | 'HTML' | 'formula', Field> = {
  code: {
    markdown: '```js\nseed\n```', seed: 'seed',
    open: (actor, docId) => ui.body(actor, docId).locator('.moss-codeblock-pre').filter({ hasText: /^seed$/ }).click(),
    input: (actor, docId) => ui.body(actor, docId).getByPlaceholder('Enter code...'),
    // A js code block is exported under its language's full name.
    served: fence('javascript'),
  },
  HTML: {
    markdown: '```moss-html\n<p>seed</p>\n```', seed: '<p>seed</p>',
    open: ui.openHtmlSource,
    input: (actor, docId) => ui.body(actor, docId).locator('textarea.moss-codeblock-textarea'),
    served: fence('moss-html'),
  },
  formula: {
    markdown: 'Total {{2+3|5}} here.', seed: '2+3',
    open: (actor, docId) => ui.body(actor, docId).locator('[data-formula-node-key]').click(),
    input: FORMULA_INPUT,
    served: (markdown) => /^Total \{\{([^|}]*)\|/m.exec(markdown)?.[1] ?? null,
  },
};

/** Opens the field, waits until it takes typing, and puts its caret at its end. */
async function openField(actor: Actor, docId: string, field: Field): Promise<Locator> {
  await field.open(actor, docId);
  const input = field.input(actor, docId);
  await expect(input, 'declared setup: the field opens on its text').toHaveValue(field.seed, { timeout: 30_000 });
  await expect(input, 'declared setup: the field takes typing').toHaveJSProperty('readOnly', false, { timeout: 30_000 });
  await input.evaluate((element) => {
    const field = element as HTMLTextAreaElement;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  });
  return input;
}

test('j01-limit-typing: typing in a code block at the text limit, the keys that fit land, the rest are refused in the field, and a Backspace after them removes none of her saved text @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person typing in a code block of her own note at its size limit');
  const { ada, docId, wire, opens, states, notices } = await noteAtTextLimit(actors, stack, 10, { after: `${FIELDS.code.markdown}\n\n\`\`\`js\nmore\n\`\`\`` });
  const input = await openField(ada, docId, FIELDS.code);
  await ada.page.keyboard.type('abcdefghijklmnopqrst', { delay: 100 });
  await ui.waitAcked(ada, docId, 30_000);
  expect(FIELDS.code.served(await exported(ada, docId)), 'the server holds the ten keys that fit').toBe('seedabcdefghij');
  await expect(input, 'the field shows them').toHaveValue('seedabcdefghij');
  await expect(input, 'the field keeps the keyboard').toBeFocused();
  expect(await notices(), 'the size-limit sentence is shown').toContain(TEXT_NOTICE);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the note never closed').toEqual(['live']);
  // A second block: two Backspaces make room for two, then e and f fit, g is refused, and the Backspace aimed at g removes nothing.
  // The first field is closed first (Escape), so the click on the second block lands where it was aimed: a field that
  // closes under the click takes its hint line with it and moves the blocks below.
  await ada.page.keyboard.press('Escape');
  await expect(FIELDS.code.input(ada, docId), 'declared setup: the first field closes').toHaveCount(0);
  await ui.body(ada, docId).locator('.moss-codeblock-pre').filter({ hasText: /^more$/ }).click();
  const second = FIELDS.code.input(ada, docId);
  await expect(second, 'declared setup: the second field opens on its text').toHaveValue('more', { timeout: 30_000 });
  await expect(second, 'declared setup: the second field takes typing').toHaveJSProperty('readOnly', false, { timeout: 30_000 });
  await second.evaluate((element) => {
    const field = element as HTMLTextAreaElement;
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  });
  await ada.page.keyboard.press('Backspace');
  await ada.page.keyboard.press('Backspace');
  await expect(second, 'two Backspaces in a field with no refused keys land').toHaveValue('mo');
  await ui.waitAcked(ada, docId, 30_000);
  await ada.page.keyboard.type('efg', { delay: 60 });
  await ada.page.keyboard.press('Backspace', { delay: 60 });
  await ada.page.keyboard.press('Backspace', { delay: 60 });
  await expect(second, 'only f, the key the second Backspace was aimed at, is gone').toHaveValue('moe');
  await ui.waitAcked(ada, docId, 30_000);
  const codes = [...(await exported(ada, docId)).matchAll(/```javascript\n([\s\S]*?)\n```/g)].map((match) => match[1]);
  expect(codes, 'and the server holds the same').toEqual(['seedabcdefghij', 'moe']);
  expect(wire.refused, 'still no write reached the server refused').toBe(0);
  expect(await states(), 'the note never closed').toEqual(['live']);
});

test('j01-limit-typing: a key typed right after a paste into a code block that fills the note is refused in the field @p:col-1', async ({ actors, stack }) => {
  test.setTimeout(300_000);
  actors.solo('one person pasting into a code block of her own note, then typing');
  // More room than the band within which every check counts the note afresh, all of it taken by one paste.
  const room = 25_000;
  const { ada, docId, wire, opens, states, notices } = await noteAtTextLimit(actors, stack, room, { spare: room, after: FIELDS.code.markdown });
  const pasted = `${FIELDS.code.seed}${'q'.repeat(room)}`;
  await copyText(ada, 'q'.repeat(room));
  const input = await openField(ada, docId, FIELDS.code);
  await ada.page.keyboard.press('ControlOrMeta+V');
  await expect(input, 'declared setup: the paste of exactly the room left lands in the field').toHaveValue(pasted, { timeout: 30_000 });
  await ui.waitAcked(ada, docId, 30_000);
  await expect.poll(() => heldChars(ada, docId), { message: 'declared setup: the note is at its text limit' }).toBe(TEXT_CHAR_CAP);
  await ada.page.keyboard.type('Z');
  await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
  await expect(input, 'the key is refused in the field: it shows what it showed').toHaveValue(pasted);
  await expect(input, 'the field keeps the keyboard').toBeFocused();
  await ui.waitAcked(ada, docId, 30_000);
  expect(FIELDS.code.served(await exported(ada, docId)), 'the server holds the paste and not the key').toBe(pasted);
  expect(wire.refused, 'no write reached the server refused').toBe(0);
  expect(wire.opens, 'the doc socket never reopened').toBe(opens);
  expect(await states(), 'the note never closed').toEqual(['live']);
  expect([...new Set(await notices())], 'the one sentence shown is the size-limit sentence').toEqual([TEXT_NOTICE]);
});

for (const kind of ['HTML', 'formula'] as const) {
  test(`j01-limit-typing: in an HTML block and in a formula at the text limit, the keys that fit land and the rest are refused in the field [${kind}] @p:col-1`, async ({ actors, stack }) => {
    test.setTimeout(300_000);
    actors.solo(`one person typing in a ${kind} field of her own note at its size limit`);
    const field = FIELDS[kind];
    const { ada, docId, wire, opens, states, notices } = await noteAtTextLimit(actors, stack, 10, { after: field.markdown });
    const input = await openField(ada, docId, field);
    // Digits, so every formula on the way is one the popover writes.
    await ada.page.keyboard.type('12345678901234567890', { delay: 100 });
    await ui.waitAcked(ada, docId, 30_000);
    expect(field.served(await exported(ada, docId)), 'the server holds the ten keys that fit').toBe(`${field.seed}1234567890`);
    await expect(input, 'the field shows them').toHaveValue(`${field.seed}1234567890`);
    await expect(input, 'the field keeps the keyboard').toBeFocused();
    expect(await notices(), 'the size-limit sentence is shown').toContain(TEXT_NOTICE);
    expect(wire.refused, 'no write reached the server refused').toBe(0);
    expect(wire.opens, 'the doc socket never reopened').toBe(opens);
    expect(await states(), 'the note never closed').toEqual(['live']);
    if (kind !== 'formula') return;
    // A formula's name is a property of it, not text the note counts: with no room left, the name she types is taken.
    const name = ada.page.getByRole('dialog', { name: /^Edit formula$/ }).getByLabel('Formula name');
    await name.click();
    await ada.page.keyboard.type('total', { delay: 60 });
    await expect(name, 'the name she types at the text limit is taken').toHaveValue('total');
    await ui.waitAcked(ada, docId, 30_000);
    expect(wire.refused, 'still no write reached the server refused').toBe(0);
    expect(await states(), 'the note still never closed').toEqual(['live']);
  });
}

/** An input method in a window, driven through Chromium's protocol: the text it composes, then the text it commits. */
async function inputMethod(actor: Actor) {
  const cdp = await actor.context.newCDPSession(actor.page);
  return {
    compose: (text: string) => cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length }),
    commit: (text: string) => cdp.send('Input.insertText', { text }),
  };
}
/** The characters of a composition anywhere in the body, in order. */
const composed = (actor: Actor, docId: string) =>
  ui.body(actor, docId).evaluate((element) => (element.textContent ?? '').replace(/[^぀-ヿ一-鿿]/g, ''));

test.describe('compositions', () => {
  test.skip(({ browserName }) => browserName !== 'chromium', 'Playwright drives an input method only through Chromium\'s protocol');

  for (const [where, title] of [
    ['her line', 'a composition at the text limit is refused whole, and one that fits lands (Chromium)'],
    ['an empty line', 'a composition started in an empty line at the text limit leaves nothing of itself (Chromium)'],
  ] as const) {
    test(`j01-limit-typing: ${title} @p:col-1`, async ({ actors, stack }) => {
      test.setTimeout(300_000);
      actors.solo('one person composing in her own note at its size limit');
      const { ada, docId, wire, opens, states } = await noteAtTextLimit(actors, stack, 2);
      const before = (await lineText(ada, docId))!;
      if (where === 'an empty line') {
        await ada.page.keyboard.press('Enter');
        await ui.waitAcked(ada, docId, 30_000);
      }
      const ime = await inputMethod(ada);
      // Four characters composed, three committed: past the two that fit.
      for (const text of ['に', 'にほ', 'にほん', 'にほんご']) await ime.compose(text);
      await ime.commit('日本語');
      await expect(notice(ada), 'the size-limit sentence is shown').toHaveText(TEXT_NOTICE);
      await ui.waitAcked(ada, docId, 30_000);
      await expect.poll(() => composed(ada, docId), { message: 'nothing of the composition that does not fit is in her line' }).toBe('');
      expect(await lineText(ada, docId), 'her line is as it was').toBe(before);
      // Two composed, two committed: they fit.
      for (const text of ['に', 'にほ']) await ime.compose(text);
      await ime.commit('日本');
      await expect.poll(() => composed(ada, docId), { message: 'the composition that fits lands' }).toBe('日本');
      await ui.waitAcked(ada, docId, 30_000);
      const served = (await exported(ada, docId)).split('\n');
      if (where === 'her line') {
        expect(await lineText(ada, docId), 'at the end of her line').toBe(`${before}日本`);
        expect(served, 'and the server holds it there').toContain(`${before}日本`);
      } else {
        expect(await lineText(ada, docId, '日本', true), 'in the empty line').toBe('日本');
        expect(served, 'and the server holds it there').toContain('日本');
        expect(served, 'her line is served as it was').toContain(before);
      }
      expect(served.join('\n'), 'nothing of the refused composition is served').not.toMatch(/[にほんご語]/);
      expect(wire.refused, 'no write reached the server refused').toBe(0);
      expect(wire.opens, 'the doc socket never reopened').toBe(opens);
      expect(await states(), 'the note never closed').toEqual(['live']);
    });
  }

  test('j01-limit-typing: a co-editor\'s characters typed into her line during a refused composition all stay (Chromium) @p:col-1', async ({ actors, stack }) => {
    test.setTimeout(300_000);
    const benPrincipal = await actors.principal('ben');
    const { ada, docId, wire, opens, states } = await noteAtTextLimit(actors, stack, 4, { peer: benPrincipal });
    const before = await lineText(ada, docId);
    const ben = await actors.session(benPrincipal);
    await ben.goto(`/d/${docId}`);
    await ui.waitBodyLive(ben, docId, OPEN_TIMEOUT);
    await ben.observeEditor(docId);
    await caretAtBlockEnd(ben, docId);
    const ime = await inputMethod(ada);
    await ime.compose('に');
    await ime.compose('にほ');
    await expect.poll(() => lineText(ben, docId), { message: 'declared setup: her composition reaches Ben', timeout: 30_000 }).toContain('にほ');
    // Ben types two characters into her line while she composes: they take the last of the room.
    await ben.page.keyboard.type('xy');
    await expect.poll(() => lineText(ada, docId), { message: 'declared setup: Ben\'s characters reach Ada', timeout: 30_000 }).toContain('xy');
    await ime.compose('にほん');
    await ime.compose('にほんご');
    await ime.commit('日本語');
    await expect(notice(ada), 'the size-limit sentence is shown to Ada').toHaveText(TEXT_NOTICE);
    for (const actor of [ada, ben]) {
      await ui.waitAcked(actor, docId, 30_000);
      await expect.poll(() => composed(actor, docId), { message: `${actor.label}: nothing of her composition is saved` }).toBe('');
      await expect.poll(() => lineText(actor, docId), { message: `${actor.label}: Ben's characters all stay` }).toBe(`${before}xy`);
    }
    expect(await servedLine(ada, docId), 'and the server holds them, and nothing of hers').toBe(`${before}xy`);
    expect(wire.refused, 'no write reached the server refused').toBe(0);
    expect(wire.opens, 'her doc socket never reopened').toBe(opens);
    expect(await states(), 'her note never closed').toEqual(['live']);
  });
});
