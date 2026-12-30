// j03-unsent (A§10.6): words typed while the DocDO cannot hear them outlive the tab. Each edit it has not acked is kept
// on the device as it is typed, and only an ack removes it; the next open of the note, or of Moss at all, sends what
// was left, once, in order, through the note's normal merge. A closed tab, a tab killed with no unload event moments
// after typing (as iOS kills one), two tabs opening at once, and a co-editor who changed or deleted the line meanwhile.
// Where the device keeps nothing (storage refused), Moss says the edits are kept in this window, and syncs as before.
import { CONNECTION_BANNER_ATTR, SYNC_UNACKED_ATTR } from '../lib/contract.ts';
import { expect, test, ui } from '../lib/test.ts';
import {
  count, denyStorage, expectKept, expectKeptOn, expectStored, makeNote, ownNote, reopen, SEND_TIMEOUT, serverCopy, serverText, swallowLifecycle, typeUnrecorded,
} from '../lib/unsent.ts';
import { grantDoc } from '../lib/grants.ts';

const NONE = { pending: 0, handedBack: 0 } as const;
const PHONE = { width: 390, height: 844, mobile: true };
/** 12 s of silence closes the socket 4408, then the 1 s check (j03-connection). */
const BANNER_TIMEOUT = 20_000;

const banner = (actor: Parameters<typeof ui.pane>[0], docId: string) => ui.pane(actor, docId).locator(`[${CONNECTION_BANNER_ATTR}]`).first();

test('j03-unsent: words typed offline in the body, the title and a code block outlive the closed tab and are sent once when the note opens again', async ({ actors, stack }) => {
  actors.solo('one person, one device: nobody else is in the note');
  const { ada, docId } = await ownNote(actors, stack, { markdown: '```js\nseed\n```\n\nShared line.' });
  await expectKeptOn(ada, docId, 'kept');
  ada.sever!.blackhole({ swallowCloses: true });
  // Her socket goes silent, closes and reopens once while she types (4408), still into the black hole.
  ada.expectReconnects(1, docId);
  await ui.typeBody(ada, docId, ' typed offline');
  await ui.typeTitle(ada, docId, 'Offline title');
  await ui.body(ada, docId).locator('.moss-codeblock-pre').click();
  const code = ui.body(ada, docId).getByPlaceholder('Enter code...');
  await code.click();
  await ada.page.keyboard.press(ui.toEnd);
  await ada.page.keyboard.type(' code offline');
  await expect(banner(ada, docId), 'the connection notice says where the edits are').toContainText('saved on this device', { timeout: BANNER_TIMEOUT });
  await expectKept(ada, 'the unacked edits are on the device');
  await ada.page.close();
  ada.sever!.restore();
  const before = await serverText(stack, ada.principal!, docId);
  expect(before.body, 'nothing reached the server before the tab closed').not.toContain('typed offline');

  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  await ui.waitLive(back, docId);
  await ui.waitAcked(back, docId, SEND_TIMEOUT);
  await expectStored(back, NONE, 'the device lets the edits go once the server acks them');
  const after = await serverText(stack, ada.principal!, docId);
  expect(count(after.body, 'typed offline'), 'the body words arrive once').toBe(1);
  expect(count(after.title, 'Offline title'), 'the title arrives once').toBe(1);
  // A fresh page reads the code block from the server: nothing is left on the device to restore it from.
  const fresh = await reopen(actors, ada, `/d/${docId}`, 'ada-fresh');
  await ui.waitLive(fresh, docId);
  await expect(ui.body(fresh, docId).locator('.moss-codeblock-pre'), 'the code block words arrive once').toHaveText(/^seed code offline\s*$/, { timeout: SEND_TIMEOUT });
  await actors.checkpoint('closed-tab');
});

test('j03-unsent: a page killed with no unload event half a second after typing keeps the words, on a 390x844 phone @evidence', async ({ actors, stack }) => {
  actors.solo('one person, one device: nobody else is in the note');
  const { ada, docId } = await ownNote(actors, stack, { viewport: PHONE, before: async (actor) => { await actor.context.addInitScript(swallowLifecycle); } });
  // Her frames never reach the server: they are lost with the page, as with a phone that kills the tab.
  ada.sever!.hold(docId);
  await ui.typeBody(ada, docId, ' typed then killed');
  await ada.page.waitForTimeout(500);
  await ada.page.close();
  ada.sever!.dropHeld();

  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  await ui.waitLive(back, docId);
  await ui.waitAcked(back, docId, SEND_TIMEOUT);
  await expectStored(back, NONE, 'nothing is left on the device');
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'typed then killed'), 'the words arrive once').toBe(1);
  await expect(ui.body(back, docId)).toContainText('Shared line. typed then killed');
  await actors.checkpoint('killed-phone');
});

test('j03-unsent: two tabs of the note opening at once send the words once', async ({ actors, stack }) => {
  actors.solo('one person, one device, two tabs');
  const { ada, docId } = await ownNote(actors, stack);
  ada.sever!.hold(docId);
  await ui.typeBody(ada, docId, ' from the closed tab');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();

  // The second tab opens as soon as the first has its socket, before either has synced: both race to claim the words.
  const opened = ada.telemetry.sockets.length;
  const one = await reopen(actors, ada, `/d/${docId}`, 'ada-one');
  await expect.poll(() => ada.telemetry.sockets.length, { message: 'the first tab opens its socket', timeout: SEND_TIMEOUT }).toBeGreaterThan(opened);
  const two = await reopen(actors, ada, `/d/${docId}`, 'ada-two');
  await Promise.all([ui.waitLive(one, docId), ui.waitLive(two, docId)]);
  for (const tab of [one, two]) {
    await expect.poll(async () => count(await ui.fieldText(tab, docId, 'body'), 'from the closed tab'), { message: `${tab.label} shows the words once`, timeout: SEND_TIMEOUT }).toBe(1);
  }
  await Promise.all([ui.waitAcked(one, docId, SEND_TIMEOUT), ui.waitAcked(two, docId, SEND_TIMEOUT)]);
  await expectStored(one, NONE, 'nothing is left on the device');
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'from the closed tab'), 'the server holds them once').toBe(1);
});

test('j03-unsent: with two tabs open offline, the words of the one closed go from the other once the network returns, once', async ({ actors, stack }) => {
  actors.solo('one person, one device, two tabs');
  const { ada, docId } = await ownNote(actors, stack);
  const other = await reopen(actors, ada, `/d/${docId}`, 'ada-other');
  await ui.waitLive(other, docId);
  await ui.waitAcked(other, docId);
  // Both tabs offline: every frame either sends waits undelivered, and the closed tab's are lost with it.
  ada.sever!.hold(docId);
  await ui.typeBody(ada, docId, ' from the closed tab');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  // The open tab picks them up as soon as the closed one lets go, while still offline: they are its unacked edits now,
  // so it never says all changes are saved while they wait.
  await expect.poll(async () => count(await ui.fieldText(other, docId, 'body'), 'from the closed tab'), { message: 'the open tab takes the words', timeout: SEND_TIMEOUT }).toBe(1);
  await expect(ui.pane(other, docId), 'they are its unacked edits').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'from the closed tab'), 'nothing reached the server yet').toBe(0);
  ada.sever!.deliverHeld();
  await ui.waitAcked(other, docId, SEND_TIMEOUT);
  await expectStored(other, NONE, 'nothing is left on the device');
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'from the closed tab'), 'the server holds them once').toBe(1);
});

test('j03-unsent: the "arrives once" count catches words typed a second time, which Yjs would not merge away', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, docId } = await ownNote(actors, stack);
  ada.sever!.hold(docId);
  await ui.typeBody(ada, docId, ' said twice');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();
  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  await ui.waitLive(back, docId);
  await ui.waitAcked(back, docId, SEND_TIMEOUT);
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'said twice'), 'the restored words arrive once').toBe(1);
  // The same words as a second, separate insert: new Yjs ids, so a doubling a replay could cause is counted, not merged.
  await ui.typeBody(back, docId, ' said twice');
  await ui.waitAcked(back, docId, SEND_TIMEOUT);
  const doubled = count((await serverText(stack, ada.principal!, docId)).body, 'said twice');
  expect(doubled, 'a second insert is counted').toBe(2);
  expect(() => expect(doubled, 'the words arrive once').toBe(1), 'so the once check fails on doubled words').toThrow();
});

test('j03-unsent: a co-editor changed the line meanwhile: both edits are kept', async ({ actors, stack }) => {
  const { ada, docId } = await ownNote(actors, stack);
  const ben = await actors.principal('ben');
  await grantDoc(ada, docId, ben);
  ada.sever!.hold(docId);
  await ui.typeBody(ada, docId, ' ada offline');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();
  const peer = await serverCopy(stack, ben, docId);
  peer.type(' ben online');
  await peer.acked();
  peer.close();

  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  await ui.waitLive(back, docId);
  await ui.waitAcked(back, docId, SEND_TIMEOUT);
  const { body } = await serverText(stack, ben, docId);
  expect(count(body, 'ada offline'), 'her words arrive once').toBe(1);
  expect(count(body, 'ben online'), 'his words stay').toBe(1);
  await expectStored(back, NONE, 'nothing is left on the device');
});

test('j03-unsent: a co-editor deleted the line meanwhile: the note merges as it does when the tab stays open', async ({ actors, stack }) => {
  const markdown = 'Kept line.\n\nDoomed line.';
  const { ada, docId } = await ownNote(actors, stack, { markdown });
  const control = await makeNote(ada, stack, markdown);
  const ben = await actors.principal('ben');
  await grantDoc(ada, docId, ben);
  await grantDoc(ada, control, ben);
  const deleteDoomed = async (id: string) => {
    const peer = await serverCopy(stack, ben, id);
    expect(peer.removeBlock('Doomed line.'), 'declared setup: he deletes the line').toBe(true);
    await peer.acked();
    peer.close();
  };

  // The control: the same edits with her tab open throughout, delivered when the connection returns.
  await ada.goto(`/d/${control}`);
  await ui.waitLive(ada, control);
  await ui.waitAcked(ada, control);
  ada.sever!.hold(control);
  await typeUnrecorded(ada, control, ' ada offline');
  await deleteDoomed(control);
  ada.sever!.deliverHeld();
  await ui.waitAcked(ada, control, SEND_TIMEOUT);
  const merged = (await serverText(stack, ben, control)).body;

  // The same edits from a tab that closed before they were sent.
  await ada.goto(`/d/${docId}`);
  await ui.waitLive(ada, docId);
  await ui.waitAcked(ada, docId);
  ada.sever!.hold(docId);
  await typeUnrecorded(ada, docId, ' ada offline');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();
  await deleteDoomed(docId);
  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  await ui.waitLive(back, docId);
  await ui.waitAcked(back, docId, SEND_TIMEOUT);
  await expectStored(back, NONE, 'nothing is left on the device');
  expect((await serverText(stack, ben, docId)).body, 'the same merge as an open tab').toBe(merged);
});

test('j03-unsent: opening Moss at another note sends what a closed tab left in the first', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, docId } = await ownNote(actors, stack);
  const other = await makeNote(ada, stack, 'Another note.', 'Other');
  ada.sever!.hold(docId);
  await ui.typeBody(ada, docId, ' left behind');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();

  const back = await reopen(actors, ada, `/d/${other}`, 'ada-back');
  await ui.waitLive(back, other);
  await expect.poll(async () => count((await serverText(stack, ada.principal!, docId)).body, 'left behind'), {
    message: 'the first note gets its words without being opened', timeout: SEND_TIMEOUT,
  }).toBe(1);
  await expectStored(back, NONE, 'nothing is left on the device');
});

test('j03-unsent: with storage refused, Moss says the edits are kept in this window, and syncs as before', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, docId } = await ownNote(actors, stack, { before: async (actor) => { await actor.context.addInitScript(denyStorage); } });
  await expectKeptOn(ada, docId, 'window');
  ada.sever!.blackhole({ swallowCloses: true });
  await ui.typeBody(ada, docId, ' only in this window');
  await expect(banner(ada, docId), 'the notice does not promise the device').toContainText('kept in this window', { timeout: BANNER_TIMEOUT });
  ada.sever!.restore();
  ada.expectReconnects(1, docId);
  await ui.waitAcked(ada, docId, SEND_TIMEOUT);
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'only in this window')).toBe(1);
});
