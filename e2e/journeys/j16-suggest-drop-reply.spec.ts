// j16-suggest-drop, a press on the notice of a refused Suggest window: in a window that holds a reply offered back and
// is refused Suggest, Recover and a refused Retry leave another open comment thread and the reply typed in it alone;
// in one that holds a closed suggestion's text, so do the card's Show text, Copy and Dismiss, and a drag that selects
// the shown text, also after Copy's fallback asks for it (T9.56). The probe is e2e/lib/suggest-drop.ts.
// journey-legs: 4 (the shard budget counts them; scripts/ci/journeys.mjs)
import type { Locator } from '@playwright/test';
import type { Actor } from '../lib/actors.ts';
import { BODY_BINDING_ATTR, COMMENT_HELD_ATTR, CONNECTION_BANNER_ATTR, SUGGEST_UNSAVED_ATTR } from '../lib/contract.ts';
import { begin, BUSY, caretEnd, pause, START, type Probe } from '../lib/suggest-drop.ts';
import { expect, test, ui } from '../lib/test.ts';

const thread = (actor: Actor) => actor.page.locator('.moss-comment-popover');
const replyBox = (actor: Actor) => thread(actor).locator('[data-comment-reply-composer] [contenteditable="true"]');
const HELD_REPLY = 'A reply the deleted thread could not keep';
const NEW_REPLY = 'A new reply still being typed';

/**
 * Ben, an editor in Edit, types a reply in Ada's first thread and she deletes it: the reply is offered back. Two more of
 * his windows take every lease, so his window is refused Suggest; there he opens her second thread and types a reply.
 */
async function replyHeldThenRefused(probe: Probe): Promise<{ busy: Locator; recover: Locator; retry: Locator; heldReply: Locator }> {
  const { ada, ben, docId } = probe;
  const origin = new URL(ada.page.url()).origin;
  const post = async (text: string, quote: string) => {
    const id = crypto.randomUUID();
    const made = await ada.context.request.post(`/api/docs/${docId}/comments`, { headers: { origin }, data: { id, text, anchor: { quote } } });
    expect(made.status(), `Ada writes "${text}"`).toBe(201);
    return id;
  };
  const open = async (rootId: string, text: string) => {
    await ben.page.locator(`[data-comment-gutter-id="${rootId}"]`).click({ timeout: 10_000 });
    await expect(thread(ben).getByText(text), 'the thread opens').toBeVisible();
    await expect(replyBox(ben), 'the reply box has the keyboard').toBeFocused();
  };
  const first = await post('Thread one', 'line one');
  const second = await post('Thread two', 'line two');
  await probe.openEdit(ben);
  await open(first, 'Thread one');
  await ben.page.keyboard.type(HELD_REPLY);
  await expect(replyBox(ben)).toHaveText(HELD_REPLY);
  const deleted = await ada.context.request.delete(`/api/docs/${docId}/comments/${first}?scope=thread`, { headers: { origin } });
  expect(deleted.status(), 'Ada deletes her thread').toBe(200);
  await expect(thread(ben), 'the deleted thread closes').toHaveCount(0, { timeout: 10_000 });
  const heldReply = ben.page.locator(`[${COMMENT_HELD_ATTR}="reply"]`);
  await expect(heldReply, 'the reply is offered back').toHaveCount(1, { timeout: 10_000 });

  const ben2 = await probe.second('ben-2');
  await probe.enterSuggest(ben2);
  const ben3 = await probe.second('ben-3');
  await probe.enterSuggest(ben3);
  await probe.suggestOn(ben);
  const busy = ui.pane(ben, docId).locator(`[${CONNECTION_BANNER_ATTR}="suggest-busy"]`);
  await expect(busy, 'the refused window says why').toContainText(BUSY, { timeout: 30_000 });
  await expect(ui.body(ben, docId), 'the note is read-only').toHaveAttribute(BODY_BINDING_ATTR, 'readonly');
  const recover = busy.getByRole('button', { name: 'Recover unsaved text (1)', exact: true });
  await expect(recover, 'the reply is one press away').toBeVisible();

  await open(second, 'Thread two');
  await ben.page.keyboard.type(NEW_REPLY);
  await expect(replyBox(ben)).toHaveText(NEW_REPLY);
  return { busy, recover, retry: busy.getByRole('button', { name: 'Retry', exact: true }), heldReply };
}

/** The reply offered back is reachable and whole, and its Show text leaves the open thread alone. */
async function heldReplyWhole(ben: Actor, heldReply: Locator): Promise<void> {
  await heldReply.getByRole('button', { name: 'Show text', exact: true }).click();
  await expect(heldReply.locator('pre'), 'the reply offered back is whole').toHaveText(HELD_REPLY);
  await expect(thread(ben), 'the thread is still open').toBeVisible();
  await expect(replyBox(ben), 'with the new reply whole').toHaveText(NEW_REPLY);
}

test('j16-suggest-drop busy-with-reply editor: in a refused Suggest window holding an offered-back reply, Recover leaves another open thread and the reply typed in it alone', async ({ actors }, testInfo) => {
  test.setTimeout(240_000);
  const probe = await begin(actors, testInfo, 'busy-with-reply', 'editor');
  await probe.run(async () => {
    const { ben } = probe;
    const { recover, heldReply } = await replyHeldThenRefused(probe);
    await recover.click();
    await expect(recover, 'Recover shows the reply offered back').toHaveAttribute('aria-expanded', 'true');
    await expect(thread(ben), 'the thread stays open').toBeVisible();
    await expect(replyBox(ben), 'the reply typed in it is whole').toHaveText(NEW_REPLY);
    await expect(replyBox(ben), 'and keeps the keyboard').toBeFocused();
    await heldReplyWhole(ben, heldReply);
    expect(probe.refusals(), 'one refusal').toEqual(['lease-cap (ben)']);
  });
});

test('j16-suggest-drop busy-with-reply-retry editor: in a refused Suggest window holding an offered-back reply, a refused Retry leaves another open thread and the reply typed in it alone', async ({ actors }, testInfo) => {
  test.setTimeout(240_000);
  const probe = await begin(actors, testInfo, 'busy-with-reply-retry', 'editor');
  await probe.run(async () => {
    const { ben } = probe;
    const { busy, recover, retry, heldReply } = await replyHeldThenRefused(probe);
    await retry.click();
    await expect.poll(() => probe.refusals(), { message: 'Retry with both other windows open is refused again', timeout: 30_000 }).toEqual(['lease-cap (ben)', 'lease-cap (ben)']);
    await expect(busy, 'the notice comes back').toContainText(BUSY, { timeout: 30_000 });
    await expect(thread(ben), 'the thread stays open').toBeVisible();
    await expect(replyBox(ben), 'the reply typed in it is whole').toHaveText(NEW_REPLY);
    await recover.click();
    await expect(recover, 'Recover shows the reply offered back').toHaveAttribute('aria-expanded', 'true');
    await heldReplyWhole(ben, heldReply);
  });
});

/**
 * Ben, a suggester, types into a suggestion the owner rejects while his connection is down; two more of his windows
 * take every lease, so his window is refused Suggest and holds the closed suggestion's text. He opens Ada's thread
 * and types a reply.
 */
async function cardHeldThenRefused(probe: Probe): Promise<{ busy: Locator; recover: Locator; card: Locator }> {
  const { ada, ben, docId } = probe;
  const origin = new URL(ada.page.url()).origin;
  const rootId = crypto.randomUUID();
  const made = await ada.context.request.post(`/api/docs/${docId}/comments`, { headers: { origin }, data: { id: rootId, text: 'Thread two', anchor: { quote: 'line two' } } });
  expect(made.status(), 'Ada writes "Thread two"').toBe(201);
  await probe.enterSuggest(ben);
  await caretEnd(ben, docId, START.one);
  await probe.type(ben, 'Aa1', 'one', { counted: false });
  await probe.settle(ben, 'Aa1');
  probe.cut();
  await probe.type(ben, 'Dd4', 'one', { counted: false });
  await pause(300);
  // The owner rejects the suggestion he is typing into; two more of his windows open the note for suggesting.
  const listed = (await (await ada.context.request.get(`/api/docs/${docId}/suggestions`)).json()) as { suggestions: { id: string }[] };
  expect(listed.suggestions.length, 'his suggestion is open').toBe(1);
  expect((await ada.context.request.post(`/api/docs/${docId}/suggestions/${listed.suggestions[0].id}/reject`, { headers: { origin }, data: {} })).status(), 'the owner rejects it').toBe(200);
  const ben2 = await probe.second('ben-2');
  await probe.enterSuggest(ben2);
  const ben3 = await probe.second('ben-3');
  await probe.enterSuggest(ben3);
  probe.up();

  const busy = ui.pane(ben, docId).locator(`[${CONNECTION_BANNER_ATTR}="suggest-busy"]`);
  const recover = busy.getByRole('button', { name: 'Recover unsaved text (1)', exact: true });
  const card = ben.page.locator(`[${SUGGEST_UNSAVED_ATTR}]`).first();
  await expect(busy, 'the refused window says why').toContainText(BUSY, { timeout: 30_000 });
  await expect(ui.body(ben, docId), 'the note is read-only').toHaveAttribute(BODY_BINDING_ATTR, 'readonly');
  await expect(recover, 'the kept text is one press away').toBeVisible();

  // He opens Ada's thread and types a reply, then works the card with the thread open.
  await ben.page.locator(`[data-comment-gutter-id="${rootId}"]`).click({ timeout: 10_000 });
  await expect(thread(ben).getByText('Thread two'), 'the thread opens').toBeVisible();
  await expect(replyBox(ben), 'the reply box has the keyboard').toBeFocused();
  await ben.page.keyboard.type(NEW_REPLY);
  await expect(replyBox(ben)).toHaveText(NEW_REPLY);
  return { busy, recover, card };
}

test('j16-suggest-drop busy-with-card-reply suggester: in a refused Suggest window holding a closed suggestion\'s text, the card\'s Show text, Copy and Dismiss leave an open thread and the reply typed in it alone', async ({ actors }, testInfo) => {
  test.setTimeout(240_000);
  // A drop the server saw: his leases expire, so his other windows can take every one while he is down.
  const probe = await begin(actors, testInfo, 'busy-with-card-reply', 'suggester', 'seen');
  await probe.run(async () => {
    const { ben } = probe;
    const { busy, recover, card } = await cardHeldThenRefused(probe);
    const replyWhole = async (after: string) => {
      await expect(thread(ben), `the thread stays open after ${after}`).toBeVisible();
      await expect(replyBox(ben), `the reply typed in it is whole after ${after}`).toHaveText(NEW_REPLY);
      await expect(replyBox(ben), `and keeps the keyboard after ${after}`).toBeFocused();
    };
    await recover.click();
    await expect(recover, 'Recover shows the kept text').toHaveAttribute('aria-expanded', 'true');
    await replyWhole('Recover');
    await card.getByRole('button', { name: 'Show text', exact: true }).click();
    await expect(card.locator('pre'), 'the kept text is whole').toHaveText(`${START.one} Aa1 Dd4`);
    await replyWhole('Show text');
    await ben.page.evaluate(() => {
      const copies: string[] = [];
      (window as unknown as { __copies: string[] }).__copies = copies;
      const writeText = (text: string) => {
        copies.push(text);
        return Promise.resolve();
      };
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    });
    await card.getByRole('button', { name: 'Copy what wasn’t saved', exact: true }).click();
    await expect(card.getByRole('button', { name: 'Copied', exact: true }), 'Copy says it copied').toBeVisible();
    expect(await ben.page.evaluate(() => (window as unknown as { __copies: string[] }).__copies), 'Copy hands back the kept text').toEqual([`${START.one} Aa1 Dd4`]);
    await replyWhole('Copy');
    await card.getByRole('button', { name: 'Dismiss', exact: true }).click();
    await expect(ben.page.locator(`[${SUGGEST_UNSAVED_ATTR}]`), 'Dismiss drops the kept text').toHaveCount(0);
    await expect(busy, 'the refusal stays').toContainText(BUSY);
    await replyWhole('Dismiss');
    expect(probe.refusals(), 'one refusal').toEqual(['lease-cap (ben)']);
  });
});

/** A drag across the shown text from its first character to its last, as a person selects it to copy it by hand. */
async function dragAcross(actor: Actor, text: Locator): Promise<void> {
  const box = await text.boundingBox();
  if (!box) throw new Error('the shown text has no box');
  const y = box.y + box.height / 2;
  await actor.page.mouse.move(box.x + 1, y);
  await actor.page.mouse.down();
  await actor.page.mouse.move(box.x + box.width / 2, y, { steps: 4 });
  await actor.page.mouse.move(box.x + box.width - 1, y, { steps: 4 });
  await actor.page.mouse.up();
}

test('j16-suggest-drop busy-with-card-select suggester: in a refused Suggest window holding a closed suggestion\'s text, a drag that selects the shown text leaves an open thread and the reply typed in it alone, also after Copy\'s fallback', async ({ actors }, testInfo) => {
  test.setTimeout(240_000);
  // A drop the server saw: his leases expire, so his other windows can take every one while he is down.
  const probe = await begin(actors, testInfo, 'busy-with-card-select', 'suggester', 'seen');
  await probe.run(async () => {
    const { ben } = probe;
    const { busy, recover, card } = await cardHeldThenRefused(probe);
    const kept = `${START.one} Aa1 Dd4`;
    const shown = card.locator('pre');
    const selected = () => ben.page.evaluate(() => (window.getSelection()?.toString() ?? '').trim());
    const replyWhole = async (after: string) => {
      await expect(thread(ben), `the thread stays open after ${after}`).toBeVisible();
      await expect(replyBox(ben), `the reply typed in it is whole after ${after}`).toHaveText(NEW_REPLY);
    };
    await recover.click();
    await expect(recover, 'Recover shows the kept text').toHaveAttribute('aria-expanded', 'true');
    await card.getByRole('button', { name: 'Show text', exact: true }).click();
    await expect(shown, 'the kept text is whole').toHaveText(kept);
    await replyWhole('Show text');

    await dragAcross(ben, shown);
    await expect.poll(selected, { message: 'the drag selects the kept text' }).toBe(kept);
    await replyWhole('the drag');

    // The clipboard refuses: Copy asks for the text to be selected by hand, and that selection keeps the thread too.
    await ben.page.evaluate(() => {
      const writeText = () => Promise.reject(new Error('refused'));
      Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    });
    await card.getByRole('button', { name: 'Copy what wasn’t saved', exact: true }).click();
    await expect(card.getByText('Couldn’t copy. Select the text to copy it.', { exact: true }), 'Copy says it could not copy').toBeVisible();
    await replyWhole('Copy');
    await dragAcross(ben, shown);
    await expect.poll(selected, { message: 'the drag selects the kept text by hand' }).toBe(kept);
    await replyWhole('the drag after Copy');
    await expect(busy, 'the refusal stays').toContainText(BUSY);
    expect(probe.refusals(), 'one refusal').toEqual(['lease-cap (ben)']);
  });
});
