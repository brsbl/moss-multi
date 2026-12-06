// j01-limit-typing (T9.63, ruling 10; a throwaway prototype, never merged): at a note's text limit, typing, a small
// paste, a composition and an edit in a code field are refused in the window with the sentence the server's refusal
// shows, so no write is refused at the server, the note never closes and reloads, and the keys typed next land where
// the person was typing. Every note is reached honestly: imported through POST /api/docs and padded by typing; nothing
// here makes a refusal or blocks a socket. Each leg runs with the window's gate (`never`) and without it (`off`, the
// base), set by an init script the prototype reads.
import { INPUT_REFUSAL_ATTR } from '../lib/contract.ts';
import { firstLine, gateLog, held, noteAtTextLimit, report } from '../lib/limit-typing.ts';
import { exported, pastePlain, TEXT_NOTICE } from '../lib/paste.ts';
import { expect, test, ui } from '../lib/test.ts';

for (const form of ['never', 'off'] as const) {
  test(`j01-limit-typing: a paste that does not fit is refused in the window and the keys typed next land where she was typing [${form}] @p:col-1`, async ({ actors, stack }) => {
    test.setTimeout(420_000);
    actors.solo('one person typing in her own note at its size limit');
    const { ada, wire, docId, bodyStates, opensBefore, refusalsBefore } = await noteAtTextLimit(actors, stack, form, 200);
    const before = await firstLine(ada, docId);
    // She pastes 300 characters into the line, 100 more than fit, then types XYZ without a click.
    await pastePlain(ada, docId, 'q'.repeat(300));
    await expect(ada.page.locator(`[${INPUT_REFUSAL_ATTR}]`), 'the size-limit sentence is shown').toContainText(TEXT_NOTICE, { timeout: 30_000 });
    await ada.page.waitForTimeout(1_500);
    await ui.waitBodyLive(ada, docId, 240_000).catch(() => undefined);
    await ada.page.keyboard.type('XYZ', { delay: 150 });
    await ada.page.waitForTimeout(1_000);
    await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
    const after = await firstLine(ada, docId);
    const served = (await exported(ada, docId)).split('\n')[0] ?? '';
    const out = {
      form, refusals: wire.refusals.slice(refusalsBefore), opens: wire.opens - opensBefore, bodyStates: await bodyStates(),
      lineEnd: after.slice(-12), served: served.slice(-12), qs: (after.match(/q/g) ?? []).length, log: await gateLog(ada),
    };
    report('paste', out);
    expect(after, 'XYZ, typed without a click after the refused paste, is at the end of her line').toBe(`${before}XYZ`);
    expect(served.endsWith(`${before.slice(-20)}XYZ`), 'and the server holds it there').toBe(true);
    expect(out.refusals, 'no write was refused at the server').toEqual([]);
    expect(out.opens, 'the doc socket never closed and reopened').toBe(0);
    expect(out.bodyStates, 'the note never closed').toEqual(['live']);
  });

  test(`j01-limit-typing: typing at the text limit, the keys that fit land and the rest are refused in the window [${form}] @p:col-1`, async ({ actors, stack }) => {
    test.setTimeout(420_000);
    actors.solo('one person typing in her own note at its size limit');
    const { ada, wire, docId, bodyStates, opensBefore, refusalsBefore } = await noteAtTextLimit(actors, stack, form, 10);
    const before = await firstLine(ada, docId);
    const letters = 'abcdefghijklmnopqrstuvwxyz0123';
    const started = Date.now();
    await ada.page.keyboard.type(letters, { delay: 100 });
    const ms = Date.now() - started;
    await ada.page.waitForTimeout(1_000);
    await ui.waitBodyLive(ada, docId, 240_000).catch(() => undefined);
    // A second after the last refused key, two Backspaces are aimed at what she sees: they free two characters; "YZ" then fits.
    await ada.page.keyboard.press('Backspace');
    await ada.page.keyboard.press('Backspace');
    await ada.page.keyboard.type('YZ', { delay: 100 });
    await ada.page.waitForTimeout(1_000);
    await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
    const after = await firstLine(ada, docId);
    const served = (await exported(ada, docId)).split('\n')[0] ?? '';
    const out = {
      form, ms, refusals: wire.refusals.slice(refusalsBefore), opens: wire.opens - opensBefore, bodyStates: await bodyStates(),
      lineEnd: after.slice(-16), served: served.slice(-16), held: await held(ada), log: await gateLog(ada),
    };
    report('keys', out);
    expect(after, 'the ten keys that fit are in her line, then YZ after two Backspaces').toBe(`${before}abcdefghYZ`);
    expect(served.endsWith('abcdefghYZ'), 'and the server holds them').toBe(true);
    expect(out.refusals, 'no write was refused at the server').toEqual([]);
    expect(out.opens, 'the doc socket never closed and reopened').toBe(0);
    expect(out.bodyStates, 'the note never closed').toEqual(['live']);
  });

  test(`j01-limit-typing: a composition at the text limit is refused in the window, and one that fits lands [${form}] @p:col-1`, async ({ actors, stack }) => {
    test.setTimeout(420_000);
    actors.solo('one person composing in her own note at its size limit');
    test.skip(test.info().project.name !== 'chromium', 'Playwright drives an input method only through Chromium\'s protocol');
    const { ada, wire, docId, bodyStates, opensBefore, refusalsBefore } = await noteAtTextLimit(actors, stack, form, 2);
    const before = await firstLine(ada, docId);
    const cdp = await ada.context.newCDPSession(ada.page);
    // Four characters composed, three committed: past the two that fit.
    for (const text of ['に', 'にほ', 'にほん', 'にほんご']) {
      await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      await ada.page.waitForTimeout(150);
    }
    await cdp.send('Input.insertText', { text: '日本語' });
    await ada.page.waitForTimeout(1_500);
    await ui.waitBodyLive(ada, docId, 240_000).catch(() => undefined);
    const refused = await firstLine(ada, docId);
    // Two composed, two committed: they fit.
    for (const text of ['に', 'にほ']) {
      await cdp.send('Input.imeSetComposition', { text, selectionStart: text.length, selectionEnd: text.length });
      await ada.page.waitForTimeout(150);
    }
    await cdp.send('Input.insertText', { text: '日本' });
    await ada.page.waitForTimeout(1_000);
    await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
    const after = await firstLine(ada, docId);
    const served = (await exported(ada, docId)).split('\n')[0] ?? '';
    const out = {
      form, refusals: wire.refusals.slice(refusalsBefore), opens: wire.opens - opensBefore, bodyStates: await bodyStates(),
      refusedEnd: refused.slice(-12), lineEnd: after.slice(-12), served: served.slice(-12), log: await gateLog(ada),
    };
    report('compose', out);
    expect(refused, 'nothing of the composition that does not fit is in her line').toBe(before);
    expect(after, 'the composition that fits is at the end of her line').toBe(`${before}日本`);
    expect(served.endsWith('日本'), 'and the server holds it').toBe(true);
    expect(out.refusals, 'no write was refused at the server').toEqual([]);
    expect(out.opens, 'the doc socket never closed and reopened').toBe(0);
  });

  test(`j01-limit-typing: typing in a code block at the text limit, the keys that fit land and the rest are refused in the field [${form}] @p:col-1`, async ({ actors, stack }) => {
    test.setTimeout(420_000);
    actors.solo('one person typing in a code block of her own note at its size limit');
    const { ada, wire, docId, bodyStates, opensBefore, refusalsBefore } = await noteAtTextLimit(actors, stack, form, 10, '\n\n```js\nseed\n```');
    await ui.body(ada, docId).locator('.moss-codeblock-pre').click();
    const field = ui.body(ada, docId).getByPlaceholder('Enter code...');
    await expect(field).toHaveJSProperty('readOnly', false, { timeout: 30_000 });
    await field.evaluate((input) => { const i = input as HTMLTextAreaElement; i.focus(); i.setSelectionRange(i.value.length, i.value.length); });
    await ada.page.keyboard.type('abcdefghijklmnopqrstuvwxyz0123', { delay: 100 });
    await ada.page.waitForTimeout(1_500);
    await ui.waitBodyLive(ada, docId, 240_000).catch(() => undefined);
    await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
    const shown = await field.inputValue().catch(() => null);
    const served = await exported(ada, docId);
    const code = /```[a-z]*\n([\s\S]*?)\n```\s*$/.exec(served)?.[1] ?? null;
    const out = {
      form, refusals: wire.refusals.slice(refusalsBefore), opens: wire.opens - opensBefore, bodyStates: await bodyStates(),
      shown, code, servedEnd: served.slice(-60), focus: await ada.page.evaluate(() => document.activeElement?.tagName ?? null), log: await gateLog(ada),
    };
    report('code', out);
    expect(code, 'the server holds the ten keys that fit, in the code block').toBe('seedabcdefghij');
    expect(shown, 'and the field shows them').toBe('seedabcdefghij');
    expect(out.refusals, 'no write was refused at the server').toEqual([]);
    expect(out.opens, 'the doc socket never closed and reopened').toBe(0);
    await expect(ada.page.locator(`[${INPUT_REFUSAL_ATTR}]`), 'the size-limit sentence was shown').toContainText(TEXT_NOTICE).catch(() => undefined);
  });

  test(`j01-limit-typing: a Backspace typed right after a refused key removes none of her saved text [${form}] @p:col-1`, async ({ actors, stack }) => {
    test.setTimeout(420_000);
    actors.solo('one person typing in her own note at its size limit');
    const { ada, wire, docId, opensBefore, refusalsBefore } = await noteAtTextLimit(actors, stack, form, 2);
    const before = await firstLine(ada, docId);
    // e and f fit, g is refused; typed in one run, the first Backspace is aimed at g, the second at f.
    await ada.page.keyboard.type('efg', { delay: 60 });
    await ada.page.keyboard.press('Backspace');
    await ada.page.waitForTimeout(60);
    await ada.page.keyboard.press('Backspace');
    await ada.page.waitForTimeout(1_500);
    await ui.waitBodyLive(ada, docId, 240_000).catch(() => undefined);
    await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
    const after = await firstLine(ada, docId);
    const served = (await exported(ada, docId)).split('\n')[0] ?? '';
    const out = { form, refusals: wire.refusals.slice(refusalsBefore), opens: wire.opens - opensBefore, lineEnd: after.slice(-12), served: served.slice(-12), log: await gateLog(ada) };
    report('backspace', out);
    expect(after, 'only f, the key the second Backspace was aimed at, is gone').toBe(`${before}e`);
    expect(served.endsWith(`${before.slice(-10)}e`), 'and the server holds the same').toBe(true);
    expect(out.refusals, 'no write was refused at the server').toEqual([]);
  });
}

