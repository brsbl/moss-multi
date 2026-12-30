// j03-unsent-refused (A§10.6): kept edits that cannot be sent are offered back in Recover unsaved text, never dropped
// and never sent twice: her access removed, the note in Trash, the note at its size limit, a bundle the server no
// longer admits, and a suggestion. Another person on the same device never sees or sends them; they wait for their
// writer, and a tab whose session became someone else's sends nothing.
import { TERMINAL_REASON_ATTR } from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { noteAtTextLimit } from '../lib/limit-typing.ts';
import { signIn } from '../lib/principals.ts';
import { openIn } from '../lib/suggest.ts';
import { expect, test, ui } from '../lib/test.ts';
import {
  count, expectKept, expectKeptOn, expectStored, handedBackEntry, makeNote, ownNote, reopen, SEND_TIMEOUT, serverCopy, serverText, typeUnrecorded,
} from '../lib/unsent.ts';
import { DOC_SOCKET_PATH } from '../lib/contract.ts';
import { PROTOCOL_PARAM } from '../../packages/protocol/src/client-protocol.ts';
import { UNSENT_HANDBACK_ATTR } from '../../packages/protocol/src/dom-contract.ts';

const HANDED_BACK = { pending: 0, handedBack: 'some' } as const;

/** Init script (j03-connection's): this page's doc sockets speak no protocol, as a bundle older than the server's. */
function olderBundle({ path, param }: { path: string; param: string }): void {
  const Current = window.WebSocket;
  window.WebSocket = class extends Current {
    constructor(url: string | URL, protocols?: string | string[]) {
      const target = new URL(url, location.href);
      if (target.pathname.startsWith(path)) target.searchParams.delete(param);
      super(target, protocols);
    }
  };
}

test('j03-unsent-refused: her access was removed meanwhile: the words are offered back, not sent', async ({ actors, stack }) => {
  const ben = await actors.principal('ben');
  const owner = await actors.open(ben);
  const docId = await makeNote(owner, stack, 'Ben\'s line.');
  const adaPrincipal = await actors.principal('ada');
  await grantDoc(owner, docId, adaPrincipal);
  const { ada } = await ownNote(actors, stack, { principal: adaPrincipal });
  await ada.goto(`/d/${docId}`);
  await ui.waitLive(ada, docId);
  await ui.waitAcked(ada, docId);
  ada.sever!.hold(docId);
  await typeUnrecorded(ada, docId, ' typed before removal');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();
  const removed = await owner.context.request.delete(`/api/docs/${docId}/members`, { headers: { origin: stack.baseUrl }, data: { principalId: adaPrincipal.id } });
  expect(removed.status(), 'declared setup: he removes her').toBe(200);

  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  back.expectHttp(404, new RegExp(`/api/docs/${docId}`));
  // The note's address shows the access page; her notes, where Moss opens, offer the words back.
  await back.page.getByRole('button', { name: 'Go to your notes' }).click();
  const entry = await handedBackEntry(back, 'revoked');
  await expect(entry).toContainText('typed before removal');
  await expectStored(back, HANDED_BACK, 'kept, as offered back, until she dismisses it');
  expect(count((await serverText(stack, ben, docId)).body, 'typed before removal'), 'never sent').toBe(0);
  await entry.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expectStored(back, { pending: 0, handedBack: 0 }, 'Dismiss lets it go');
});

test('j03-unsent-refused: the note went to Trash meanwhile: the words are offered back in her notes, on a 390x844 phone @evidence', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, docId } = await ownNote(actors, stack, { viewport: { width: 390, height: 844, mobile: true } });
  ada.sever!.hold(docId);
  await typeUnrecorded(ada, docId, ' typed before Trash');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();
  const trashed = await ada.context.request.delete(`/api/docs/${docId}`, { headers: { origin: stack.baseUrl } });
  expect(trashed.status(), 'declared setup: it goes to Trash').toBe(200);

  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  back.expectHttp(404, new RegExp(`/api/docs/${docId}`));
  await back.page.getByRole('button', { name: 'Go to your notes' }).click();
  // Below 640 px, with no note left to open, the notes panel overlays the canvas: the words stand above it.
  await expect(back.page.locator('[data-overlay-surface]'), 'her notes open with the notes panel').toBeVisible();
  const entry = await handedBackEntry(back, 'deleted');
  await expect(entry).toContainText('typed before Trash');
  await expectStored(back, HANDED_BACK, 'kept, as offered back, until she dismisses it');
  await actors.checkpoint('trashed-phone');
});

test('j03-unsent-refused: the note reached its size limit meanwhile: the words are offered back, not cut', async ({ actors, stack }) => {
  const ben = await actors.principal('ben');
  const { ada, docId } = await noteAtTextLimit(actors, stack, 200, { severable: true, peer: ben });
  ada.sever!.hold(docId);
  const words = ' these words no longer fit';
  await ada.page.keyboard.type(words);
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();
  const peer = await serverCopy(stack, ben, docId);
  peer.type('b'.repeat(190));
  await peer.acked();
  peer.close();

  // The restored words are refused (4409) and the pane binds the saved note again.
  ada.expectReconnects(1, docId);
  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  const entry = await handedBackEntry(back, 'full');
  await expect(entry).toContainText('these words no longer fit');
  await expectStored(back, HANDED_BACK, 'kept, as offered back, until she dismisses it');
  expect(count((await serverText(stack, ben, docId)).body, 'these words no longer fit'), 'never part of the note').toBe(0);
});

test('j03-unsent-refused: a bundle the server no longer admits never writes the words; they wait on the device for one it does', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, docId } = await ownNote(actors, stack);
  ada.sever!.hold(docId);
  await typeUnrecorded(ada, docId, ' typed in the old bundle');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();
  await ada.context.addInitScript(olderBundle, { path: DOC_SOCKET_PATH, param: PROTOCOL_PARAM });

  const back = await reopen(actors, ada, `/d/${docId}`, 'ada-back');
  await expect(ui.pane(back, docId), 'the older bundle is refused').toHaveAttribute(TERMINAL_REASON_ATTR, 'outdated', { timeout: SEND_TIMEOUT });
  // Its Reload loads the bundle the server admits, which sends them; until then they wait, and nothing says they are lost.
  await expectStored(back, { pending: 'some', handedBack: 0 }, 'the words wait on the device');
  await expect(back.page.locator(`[${UNSENT_HANDBACK_ATTR}]`), 'nothing is offered back as lost').toHaveCount(0);
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'typed in the old bundle'), 'never written').toBe(0);
});

test('j03-unsent-refused: another person signed in on this device never sees or sends her words; they go when she signs in again', async ({ actors, stack }) => {
  const { ada, docId } = await ownNote(actors, stack);
  const ben = await actors.principal('ben');
  await grantDoc(ada, docId, ben);
  ada.sever!.hold(docId);
  await typeUnrecorded(ada, docId, ' hers alone');
  await expectKept(ada, 'kept on the device');
  await ada.page.close();
  ada.sever!.dropHeld();

  // Ben signs in on the same browser profile.
  await ada.context.clearCookies();
  await ada.context.addCookies(await signIn(stack.baseUrl, ben));
  const his = await reopen(actors, ada, `/d/${docId}`, 'ben-here');
  await ui.waitLive(his, docId);
  await his.page.waitForTimeout(3_000);
  await expect(his.page.locator(`[${UNSENT_HANDBACK_ATTR}]`), 'nothing of hers is offered to him').toHaveCount(0);
  expect(count((await serverText(stack, ben, docId)).body, 'hers alone'), 'nothing of hers is sent as him').toBe(0);
  await expectStored(his, { pending: 'some', handedBack: 0 }, 'her words wait for her');
  await his.page.close();

  await ada.context.clearCookies();
  await ada.context.addCookies(await signIn(stack.baseUrl, ada.principal!));
  const hers = await reopen(actors, ada, `/d/${docId}`, 'ada-again');
  await ui.waitLive(hers, docId);
  await ui.waitAcked(hers, docId, SEND_TIMEOUT);
  await expectStored(hers, { pending: 0, handedBack: 0 }, 'sent once she is back');
  expect(count((await serverText(stack, ada.principal!, docId)).body, 'hers alone'), 'her words arrive once').toBe(1);
});

test('j03-unsent-refused: a tab whose session became someone else\'s sends nothing of hers', async ({ actors, stack }) => {
  const { ada, docId } = await ownNote(actors, stack);
  const ben = await actors.principal('ben');
  await grantDoc(ada, docId, ben);
  ada.sever!.hold(docId);
  await typeUnrecorded(ada, docId, ' typed as her');
  await expectKept(ada, 'kept on the device');
  // Someone else signs in on this browser while her tab stays open; her socket drops and reconnects with his cookie.
  await ada.context.clearCookies();
  await ada.context.addCookies(await signIn(stack.baseUrl, ben));
  ada.sever!.dropHeld();
  ada.sever!.reset();
  ada.sever!.restore();
  ada.expectReconnects(1, docId);
  await expect(ui.pane(ada, docId), 'her tab ends rather than write as him').toHaveAttribute(TERMINAL_REASON_ATTR, 'session-ended', { timeout: SEND_TIMEOUT });
  expect(count((await serverText(stack, ben, docId)).body, 'typed as her'), 'nothing of hers is sent as him').toBe(0);
  await expectStored(ada, { pending: 'some', handedBack: 0 }, 'her words wait for her on the device');
});

test('j03-unsent-refused: suggesting offline, Moss says the words are kept in this window, not on the device', async ({ actors, stack }) => {
  const ben = await actors.principal('ben');
  const owner = await actors.open(ben);
  const docId = await makeNote(owner, stack, 'Ben\'s line.');
  const adaPrincipal = await actors.principal('ada');
  await grantDoc(owner, docId, adaPrincipal, 'suggester');
  const { ada } = await ownNote(actors, stack, { principal: adaPrincipal });
  await ada.goto(`/d/${docId}`);
  await openIn(ada, docId, 'suggest');
  ada.sever!.hold(docId);
  await typeUnrecorded(ada, docId, ' suggested offline');
  // A suggestion's ops belong to this window's Suggest fork, which resends them itself: the device does not keep them.
  await expectKeptOn(ada, docId, 'window');
  await expectStored(ada, { pending: 0, handedBack: 0 }, 'nothing of the suggestion is on the device');
  ada.sever!.deliverHeld();
});
