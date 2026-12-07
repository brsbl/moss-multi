// j07-ended-session: a session that ends under a window holding edits the server has not taken. The window stays on
// the note with its session-ended banner and the words, which the person can still select and copy; the banner's Sign
// in lets the browser ask before the page leaves. With nothing unsent, the refusal reaches the sign-in page at once.
import type { Actor, Actors } from '../lib/actors.ts';
import { CONNECTION_BANNER_ATTR, SYNC_UNACKED_ATTR, TERMINAL_REASON_ATTR } from '../lib/contract.ts';
import { expect, test, ui } from '../lib/test.ts';

const SESSION_ENDED = 'Your session has ended. Sign in again to continue.';
const ENDED_BANNER = `[${CONNECTION_BANNER_ATTR}="session-ended"]`;
/** The session-ended banner's one action. */
const signInButton = (ada: Actor) => ada.page.locator(ENDED_BANNER).getByRole('button', { name: 'Sign in', exact: true });

interface Watch {
  /** Every main-frame navigation, in order. */
  navigations: string[];
  /** Every dialog the page raised, with its type. */
  dialogs: string[];
  /** Whether the next dialog is accepted (leaving) rather than dismissed (staying). */
  accept: boolean;
}

/** Ada alone on a note of her own, with " ONLINE-WORDS" acked; with `stall`, " STALLED-WORDS" typed while her socket
 * carries nothing, so the server never has them. */
async function setup(actors: Actors, baseUrl: string, stall: boolean): Promise<{ ada: Actor; id: string; watch: Watch }> {
  actors.solo('one window whose session ends under it');
  const ada = await actors.session(await actors.principal('ada'), { severable: true });
  const made = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { title: 'Ended session', markdown: 'Last para.' } });
  expect(made.status(), 'declared setup: the note').toBe(201);
  const { doc: { id } } = (await made.json()) as { doc: { id: string } };
  const watch: Watch = { navigations: [], dialogs: [], accept: false };
  ada.page.on('framenavigated', (frame) => {
    if (frame === ada.page.mainFrame()) watch.navigations.push(new URL(frame.url()).pathname);
  });
  ada.page.on('dialog', (dialog) => {
    watch.dialogs.push(`${dialog.type()}:${watch.accept ? 'left' : 'stayed'}`);
    void (watch.accept ? dialog.accept() : dialog.dismiss()).catch(() => undefined);
  });
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id); await ada.observeEditor(id);
  ada.expectReconnects(1, id);
  ada.expectHttp(401, /^\/api\//);
  await ui.body(ada, id).locator('p').filter({ hasText: /^Last para/ }).click();
  await ada.page.keyboard.press('End');
  await ada.page.keyboard.type(' ONLINE-WORDS');
  await ui.waitAcked(ada, id);
  if (stall) {
    ada.sever!.blackhole();
    await ada.page.keyboard.type(' STALLED-WORDS');
    await expect(ui.pane(ada, id), 'the server does not have the words').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  }
  watch.navigations.length = 0;
  return { ada, id, watch };
}

/** The refusal: no session cookie at the reconnect, and the socket drops. */
async function refuse(ada: Actor): Promise<void> {
  await ada.context.clearCookies();
  ada.sever!.reset();
  ada.sever!.restore();
}

/** The session ends on the server while the browser keeps its cookie, and the socket drops. */
async function endOnServer(ada: Actor, baseUrl: string): Promise<void> {
  const cookie = (await ada.context.cookies()).map(({ name, value }) => `${name}=${value}`).join('; ');
  const response = await fetch(`${baseUrl}/api/auth/sign-out`, {
    method: 'POST',
    headers: { cookie, origin: baseUrl, 'content-type': 'application/json' },
    body: '{}',
    signal: AbortSignal.timeout(15_000),
  });
  expect(response.status, 'declared setup: the session ends on the server').toBe(200);
  ada.sever!.reset();
  ada.sever!.restore();
}

/** The refusal has reached the window: it has left for sign-in, or its note has ended in place. */
const reached = (ada: Actor, id: string) => ada.page.evaluate(([id, attr]) => location.pathname === '/login'
  || document.querySelector(`[data-editor-pane][data-doc-id="${id}"]`)?.getAttribute(attr) === 'session-ended', [id, TERMINAL_REASON_ATTR] as const)
  .catch(() => false);

/** The window is on its note with the session-ended banner, the words on screen and the guard's mark set. */
async function staysOnNote(ada: Actor, id: string, watch: Watch, when: string): Promise<void> {
  expect(new URL(ada.page.url()).pathname, `${when}: the window stays on the note`).toBe(`/d/${id}`);
  const pane = ui.pane(ada, id);
  await expect(pane, `${when}: the note has ended for this session`).toHaveAttribute(TERMINAL_REASON_ATTR, 'session-ended');
  await expect(ada.page.locator(ENDED_BANNER), `${when}: the banner offers Sign in on the note`).toContainText(SESSION_ENDED);
  await expect(signInButton(ada), `${when}: the banner offers Sign in on the note`).toBeVisible();
  await expect(ui.body(ada, id), `${when}: the words are on screen`).toContainText('STALLED-WORDS');
  await expect(pane, `${when}: the guard is armed`).toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  expect(watch.navigations, `${when}: no navigation`).toEqual([]);
}

/** Checks of the note after the refusal. A window that leaves can be caught after its leave has started and before
 * the next page arrives, so a check of the note fails under it. When the page then is no longer the note, the failure
 * is the leave and is reported as `leave`; any other failure is reported as it is. */
async function onNote(ada: Actor, id: string, leave: string, checks: () => Promise<void>): Promise<void> {
  try {
    await checks();
  } catch (error) {
    const left = await expect.poll(() => new URL(ada.page.url()).pathname).not.toBe(`/d/${id}`).then(() => true, () => false);
    if (left) expect(new URL(ada.page.url()).pathname, leave).toBe(`/d/${id}`);
    throw error;
  }
}

test('j07 ended session: a window with unsent edits whose reconnect is refused for having no session stays on the note with its banner and its words @p:ppl-1', async ({ actors, stack }) => {
  const { ada, id, watch } = await setup(actors, stack.baseUrl, true);
  await refuse(ada);
  await expect.poll(() => reached(ada, id), { message: 'the refusal reaches the window' }).toBe(true);
  await onNote(ada, id, 'after the refusal: the window stays on the note', async () => {
    await staysOnNote(ada, id, watch, 'after the refusal');
    // The person can copy what she typed: a triple click selects the paragraph in the read-only note.
    await ui.body(ada, id).locator('p').filter({ hasText: 'STALLED-WORDS' }).click({ clickCount: 3 });
    await expect.poll(() => ada.page.evaluate(() => document.getSelection()?.toString() ?? ''), { message: 'the words can be selected by hand' })
      .toContain('STALLED-WORDS');
    expect(new URL(ada.page.url()).pathname, 'the window is still on the note').toBe(`/d/${id}`);
    expect(watch.navigations, 'no navigation since the refusal').toEqual([]);
  });
  expect(watch.dialogs, 'no dialog').toEqual([]);
});

for (const form of ['refused', 'ended on the server'] as const) {
  test(`j07 ended session: with edits unsent, the banner's Sign in raises the browser's question, and staying keeps the note and the words (${form}) @p:ppl-1`, async ({ actors, stack }) => {
    const { ada, id, watch } = await setup(actors, stack.baseUrl, true);
    if (form === 'refused') await refuse(ada);
    else await endOnServer(ada, stack.baseUrl);
    await expect.poll(() => reached(ada, id), { message: 'the refusal reaches the window' }).toBe(true);
    const signIn = signInButton(ada);
    await onNote(ada, id, 'the banner offers Sign in on the note', async () => {
      await expect(signIn, 'the banner offers Sign in on the note').toBeVisible();
      await staysOnNote(ada, id, watch, 'after the refusal');
    });
    for (const press of [1, 2]) {
      await signIn.click({ noWaitAfter: true });
      await expect.poll(() => watch.dialogs.length, { message: `press ${press}: Sign in asks first` }).toBe(press);
      expect(watch.dialogs[press - 1], `press ${press}: the browser's own question`).toBe('beforeunload:stayed');
      await staysOnNote(ada, id, watch, `press ${press}, answered by staying`);
    }
    watch.accept = true;
    await signIn.click({ noWaitAfter: true });
    await expect(ada.page, 'answered by leaving: the sign-in page').toHaveURL((url) => url.pathname === '/login' && url.searchParams.get('next') === `/d/${id}`);
    expect(watch.dialogs, 'one question per press').toEqual(['beforeunload:stayed', 'beforeunload:stayed', 'beforeunload:left']);
  });
}

test('j07 ended session: with nothing unsent, a reconnect refused for having no session reaches the sign-in page at once @p:ppl-1', async ({ actors, stack }) => {
  const { ada, id, watch } = await setup(actors, stack.baseUrl, false);
  await expect(ui.pane(ada, id), 'nothing is unsent').toHaveAttribute(SYNC_UNACKED_ATTR, '0');
  await refuse(ada);
  await expect(ada.page, 'the sign-in page at once').toHaveURL((url) => url.pathname === '/login' && url.searchParams.get('next') === `/d/${id}`);
  expect(watch.dialogs, 'no dialog').toEqual([]);
});
