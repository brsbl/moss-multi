// j07-frame (A§18): another site frames the app. The stack lets FRAMING_ORIGIN frame it (MOSS_FRAME_ANCESTORS, hooks
// stacks only), and localhost is another site than the stack's 127.0.0.1, so the frame is cross-site and the app's own
// Lax cookie never reaches it. In the frame a person signs in on the card, opens a note, types, reloads the embedding
// page and finds the text, then signs out, on the frame's own partitioned cookie alone. A site off the list gets no
// app at all.
import { FRAMING_ORIGIN, UNLISTED_FRAMING_ORIGIN } from '../../scripts/framing.mjs';
import { cookieHeader } from '../lib/doc-client.ts';
import { signIn, type Principal } from '../lib/principals.ts';
import type { BrowserContext, FrameLocator, Page } from '@playwright/test';
import { APP_STATE_ATTR, BODY_BINDING_ATTR, DOC_STATE_ATTR, LEXICAL_EDITOR_SELECTOR, paneSelector, SYNC_UNACKED_ATTR } from '../lib/contract.ts';
import { authHeadroom } from '../lib/auth-pace.ts';
import { expect, test } from '../lib/test.ts';

const BOOT_TIMEOUT = 30_000;

/** The other site's page: nothing but a frame of `src`, served by the browser context itself. */
async function serveEmbedder(context: BrowserContext, origin: string): Promise<void> {
  await context.route(`${origin}/**`, (route) => {
    const src = new URL(route.request().url()).searchParams.get('src') ?? '';
    return route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<!doctype html><title>Another site</title><iframe title="Moss" src="${src.replace(/"/g, '&quot;')}" style="width:1400px;height:940px;border:0"></iframe>`,
    });
  });
}

const embedderUrl = (origin: string, src: string) => `${origin}/embed?src=${encodeURIComponent(src)}`;

/** Declared setup: a note owned by the person who will sign in inside the frame. */
async function noteOf(baseUrl: string, person: Principal): Promise<string> {
  const response = await fetch(`${baseUrl}/api/docs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie: cookieHeader(await signIn(baseUrl, person)) },
    body: '{}',
    signal: AbortSignal.timeout(15_000),
  });
  expect(response.status, 'declared setup: create the note').toBe(201);
  return ((await response.json()) as { doc: { id: string } }).doc.id;
}

async function signInOnCard(frame: FrameLocator, person: Principal): Promise<void> {
  const form = frame.getByRole('form', { name: 'Sign in', exact: true });
  await expect(form, 'the login card shows in the frame').toBeVisible({ timeout: BOOT_TIMEOUT });
  await form.getByLabel('Email', { exact: true }).fill(person.email);
  await form.getByLabel('Password', { exact: true }).fill(person.password);
  await authHeadroom('sign-in');
  await form.getByRole('button', { name: 'Sign in', exact: true }).click();
}

async function waitBody(frame: FrameLocator, docId: string): Promise<void> {
  await expect(frame.locator(paneSelector(docId)), 'the note goes live in the frame').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BOOT_TIMEOUT });
  await expect(frame.locator(`${paneSelector(docId)} [${BODY_BINDING_ATTR}]`), 'its body binds').toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BOOT_TIMEOUT });
}

const cookieNames = async (context: BrowserContext) => (await context.cookies()).map((cookie) => cookie.name);

test('j07-frame: inside a frame on a listed site, sign in, open a note, type, reload and find it, sign out @local-only @p:ppl-1', async ({ actors, stack, browserName }) => {
  actors.solo('one person uses the app inside another site; nobody else is in the note');
  const person = await actors.principal('ada');
  const docId = await noteOf(stack.baseUrl, person);
  const actor = await actors.anonymous(`${stack.baseUrl}/login`, { label: 'ada' });
  await serveEmbedder(actor.context, FRAMING_ORIGIN);
  // The setup sign-in above is the API's; this context holds no session of the app's own.
  await actor.context.clearCookies();
  const page: Page = actor.page;
  await actor.goto(embedderUrl(FRAMING_ORIGIN, `${stack.baseUrl}/d/${docId}`));
  const frame = page.frameLocator('iframe[title="Moss"]');

  // Signed out, the note sends the frame to the card; the card checks that this browser keeps the frame's cookie.
  await signInOnCard(frame, person);
  await waitBody(frame, docId);
  const names = await cookieNames(actor.context);
  expect(names, 'the frame holds its own session cookie').toContain('moss-frame.session_token');
  expect(names, "and never the app's own Lax one").not.toContain('better-auth.session_token');
  const frameCookie = (await actor.context.cookies()).find((cookie) => cookie.name === 'moss-frame.session_token');
  expect(frameCookie, 'SameSite=None, HttpOnly').toMatchObject({ sameSite: 'None', httpOnly: true, secure: true });
  if (browserName === 'chromium') expect(frameCookie?.partitionKey, 'partitioned under the embedding site').toBeTruthy();

  const text = `typed inside another site ${Date.now()}`;
  const body = frame.locator(`${paneSelector(docId)} ${LEXICAL_EDITOR_SELECTOR}`);
  await expect(async () => {
    await body.click();
    expect(await body.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }).toPass({ timeout: 10_000 });
  await page.keyboard.type(text);
  await expect.poll(() => frame.locator(paneSelector(docId)).getAttribute(SYNC_UNACKED_ATTR), { message: 'the DocDO acks the typing', timeout: 15_000 }).toBe('0');

  await page.reload();
  await waitBody(frame, docId);
  await expect(body, 'the text is there after a reload, on the same frame session').toContainText(text, { timeout: BOOT_TIMEOUT });

  await frame.getByRole('button', { name: 'Settings', exact: true }).click();
  await frame.getByRole('menu').getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await frame.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(frame.getByRole('form', { name: 'Sign in', exact: true }), 'sign-out lands on the card in the frame').toBeVisible({ timeout: BOOT_TIMEOUT });
  expect(await cookieNames(actor.context), 'the frame cookie is gone').not.toContain('moss-frame.session_token');
  await page.reload();
  await expect(frame.locator(`html[${APP_STATE_ATTR}="ready"]`)).toBeAttached({ timeout: BOOT_TIMEOUT });
  await expect(frame.getByRole('form', { name: 'Sign in', exact: true }), 'and stays signed out after a reload').toBeVisible({ timeout: BOOT_TIMEOUT });
});

test('j07-frame: a site off the list gets no app in its frame @local-only @p:ppl-1', async ({ browser, stack }) => {
  // A context of its own: the refused frame is the browser's error, which an actor's invariants would count.
  const context = await browser.newContext();
  try {
    await serveEmbedder(context, UNLISTED_FRAMING_ORIGIN);
    await serveEmbedder(context, FRAMING_ORIGIN);
    const page = await context.newPage();
    for (const [origin, framed] of [[FRAMING_ORIGIN, true], [UNLISTED_FRAMING_ORIGIN, false]] as const) {
      const served = page.waitForResponse((response) => response.url() === `${stack.baseUrl}/login`);
      await page.goto(embedderUrl(origin, `${stack.baseUrl}/login`));
      const policy = (await (await served).allHeaders())['content-security-policy'] ?? '';
      expect(policy, 'the policy names only the listed site').toMatch(new RegExp(`frame-ancestors 'self' ${FRAMING_ORIGIN}(;|$)`));
      await page.waitForLoadState('load');
      const card = page.frameLocator('iframe[title="Moss"]').locator('[data-login-card]');
      if (framed) await expect(card, 'the listed site shows the app (the control)').toBeVisible({ timeout: BOOT_TIMEOUT });
      else {
        // Given the control's time to render, the unlisted frame still shows nothing of the app.
        await page.waitForTimeout(3_000);
        await expect(card, 'the unlisted site shows nothing of the app').toHaveCount(0);
      }
    }
  } finally {
    await context.close();
  }
});
