// j07-frame (A§18): another site frames the app. The stack lets FRAMING_ORIGIN frame it (MOSS_FRAME_ANCESTORS, hooks
// stacks only), and localhost is another site than the stack's 127.0.0.1, so the frame is cross-site and the app's own
// Lax cookie never reaches it. The other site's page is a real server on loopback: Chromium's local network access
// rules refuse a loopback frame inside a page with no address, as a routed one would be.
// Chromium keeps the frame's partitioned cookie: in the frame a person signs in on the card, opens a note, types,
// reloads the embedding page and finds the text, then signs out. Linux WebKit keeps no cookie there, so the card offers
// the app in its own tab instead, and the same steps run in that tab. A site off the list gets no app at all.
import { createServer, type Server } from 'node:http';
import { FRAMING_ORIGIN, UNLISTED_FRAMING_ORIGIN } from '../../scripts/framing.mjs';
import { authHeadroom } from '../lib/auth-pace.ts';
import { cookieHeader } from '../lib/doc-client.ts';
import { signIn, type Principal } from '../lib/principals.ts';
import type { BrowserContext, FrameLocator, Page } from '@playwright/test';
import { APP_STATE_ATTR, BODY_BINDING_ATTR, DOC_STATE_ATTR, paneSelector, SYNC_UNACKED_ATTR } from '../lib/contract.ts';
import { expect, test } from '../lib/test.ts';

const BOOT_TIMEOUT = 30_000;
/** The engines whose frame keeps the partitioned session cookie on this loopback stack (the others offer a tab). */
const KEEPS_FRAME_SESSION: Record<string, boolean> = { chromium: true, webkit: false };

/** The other site: a page that is nothing but a frame of its `?src=`. */
async function serveEmbedder(origin: string): Promise<Server> {
  const server = createServer((request, response) => {
    const src = new URL(request.url ?? '/', origin).searchParams.get('src') ?? '';
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`<!doctype html><title>Another site</title><iframe title="Moss" src="${src.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}" style="width:1400px;height:940px;border:0"></iframe>`);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(Number(new URL(origin).port), resolve));
  return server;
}

const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));
const embedderUrl = (origin: string, src: string) => `${origin}/embed?src=${encodeURIComponent(src)}`;

/** Declared setup: a note owned by the person who will sign in. */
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

type Root = Page | FrameLocator;

const signInForm = (root: Root) => root.getByRole('form', { name: 'Sign in', exact: true });

/** Signs in on the card, opens the note, types, reloads and finds the text, then signs out: all inside `root`. */
async function useTheApp(root: Root, page: Page, person: Principal, docId: string, where: string): Promise<void> {
  const form = signInForm(root);
  await expect(form, `${where}: the login card shows`).toBeVisible({ timeout: BOOT_TIMEOUT });
  await form.getByLabel('Email', { exact: true }).fill(person.email);
  await form.getByLabel('Password', { exact: true }).fill(person.password);
  await authHeadroom('sign-in');
  await form.getByRole('button', { name: 'Sign in', exact: true }).click();

  const pane = root.locator(paneSelector(docId));
  const body = pane.locator(`[${BODY_BINDING_ATTR}]`);
  const waitBody = async () => {
    await expect(pane, `${where}: the note goes live`).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BOOT_TIMEOUT });
    await expect(body, `${where}: its body binds`).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BOOT_TIMEOUT });
  };
  await waitBody();
  const text = `typed in ${where} ${Date.now()}`;
  await expect(async () => {
    await body.click();
    expect(await body.evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }).toPass({ timeout: 10_000 });
  await page.keyboard.type(text);
  await expect.poll(() => pane.getAttribute(SYNC_UNACKED_ATTR), { message: `${where}: the DocDO acks the typing`, timeout: 15_000 }).toBe('0');

  await page.reload();
  await waitBody();
  await expect(body, `${where}: the text is there after a reload, on the same session`).toContainText(text, { timeout: BOOT_TIMEOUT });

  await root.getByRole('button', { name: 'Settings', exact: true }).click();
  await root.getByRole('menu').getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await root.getByRole('dialog').getByRole('button', { name: 'Sign out', exact: true }).click();
  await expect(signInForm(root), `${where}: sign-out lands on the card`).toBeVisible({ timeout: BOOT_TIMEOUT });
  await page.reload();
  await expect(root.locator(`html[${APP_STATE_ATTR}="ready"]`)).toBeAttached({ timeout: BOOT_TIMEOUT });
  await expect(signInForm(root), `${where}: still signed out after a reload`).toBeVisible({ timeout: BOOT_TIMEOUT });
}

const cookieNamed = async (context: BrowserContext, name: string) => (await context.cookies()).find((cookie) => cookie.name === name);

// Contexts of their own, not actors: the embedding page is another site's, with none of the app's build stamps.
// local-only: only a hooks stack lets the other site frame the app, and that site is served on loopback.
test('j07-frame: inside a frame on a listed site, sign in, open a note, type, reload and find it, sign out @local-only @p:ppl-1', async ({ actors, browser, browserName, stack }) => {
  actors.solo('one person uses the app inside another site; nobody else is in the note');
  const person = await actors.principal('ada');
  const docId = await noteOf(stack.baseUrl, person);
  const server = await serveEmbedder(FRAMING_ORIGIN);
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(embedderUrl(FRAMING_ORIGIN, `${stack.baseUrl}/d/${docId}`));
    const frame = page.frameLocator('iframe[title="Moss"]');
    // Signed out, the note sends the frame to the card, which first checks that this browser keeps the frame's cookie.
    const blocked = frame.locator('[data-login-frame-blocked]');

    if (KEEPS_FRAME_SESSION[browserName]) {
      await expect(signInForm(frame).getByLabel('Email', { exact: true }), 'the check passes and the card opens').toBeEnabled({ timeout: BOOT_TIMEOUT });
      await expect(blocked).toHaveCount(0);
      await useTheApp(frame, page, person, docId, 'the frame');
      expect(await cookieNamed(context, 'moss-frame.session_token'), 'sign-out removed the frame cookie').toBeUndefined();
      expect(await cookieNamed(context, 'better-auth.session_token'), "the app's own Lax cookie was never set in the frame").toBeUndefined();
      return;
    }

    await expect(blocked, 'this browser keeps no cookie in the frame, so the card says so').toBeVisible({ timeout: BOOT_TIMEOUT });
    await expect(signInForm(frame), 'and offers no sign-in that would not stick').toHaveCount(0);
    const open = blocked.getByRole('link', { name: 'Open Moss in a new tab', exact: true });
    await expect(open).toHaveAttribute('target', '_blank');
    const [tab] = await Promise.all([context.waitForEvent('page'), open.click()]);
    await tab.waitForLoadState();
    expect(new URL(tab.url()).origin, 'the tab is the app itself').toBe(stack.baseUrl);
    await useTheApp(tab, tab, person, docId, 'its own tab');
  } finally {
    await context.close();
    await closeServer(server);
  }
});

// local-only: only a hooks stack lets the other site frame the app, and that site is served on loopback.
test('j07-frame: the frame session is the partitioned cookie, apart from the app tab @local-only @p:ppl-1', async ({ actors, browser, browserName, stack }) => {
  actors.solo('one person, in a tab of the app and in a frame on another site');
  test.skip(!KEEPS_FRAME_SESSION[browserName], 'this engine keeps no cookie in the frame (the leg above shows its tab)');
  const person = await actors.principal('ada');
  const docId = await noteOf(stack.baseUrl, person);
  const server = await serveEmbedder(FRAMING_ORIGIN);
  const context = await browser.newContext();
  try {
    // Signed in in a tab of the app's own: one Lax cookie.
    const tab = await context.newPage();
    await tab.goto(`${stack.baseUrl}/login`);
    const form = signInForm(tab);
    await form.getByLabel('Email', { exact: true }).fill(person.email);
    await form.getByLabel('Password', { exact: true }).fill(person.password);
    await authHeadroom('sign-in');
    await form.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(tab.locator(`html[${APP_STATE_ATTR}="ready"]`)).toBeAttached({ timeout: BOOT_TIMEOUT });
    await expect.poll(async () => (await cookieNamed(context, 'better-auth.session_token'))?.sameSite, { timeout: BOOT_TIMEOUT }).toBe('Lax');

    // The frame never sees that cookie: it asks for its own sign-in, and its cookie is partitioned under the other site.
    const page = await context.newPage();
    await page.goto(embedderUrl(FRAMING_ORIGIN, `${stack.baseUrl}/d/${docId}`));
    const frame = page.frameLocator('iframe[title="Moss"]');
    const frameForm = signInForm(frame);
    await expect(frameForm.getByLabel('Email', { exact: true })).toBeEnabled({ timeout: BOOT_TIMEOUT });
    await frameForm.getByLabel('Email', { exact: true }).fill(person.email);
    await frameForm.getByLabel('Password', { exact: true }).fill(person.password);
    await authHeadroom('sign-in');
    await frameForm.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(frame.locator(paneSelector(docId))).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BOOT_TIMEOUT });
    const frameCookie = await cookieNamed(context, 'moss-frame.session_token');
    expect(frameCookie, 'SameSite=None, Secure, HttpOnly').toMatchObject({ sameSite: 'None', secure: true, httpOnly: true });
    expect(frameCookie?.partitionKey, 'partitioned under the embedding site').toBeTruthy();
    const appCookies = (await context.cookies()).filter((cookie) => cookie.name === 'better-auth.session_token');
    expect(appCookies, "one app cookie, the tab's own, untouched").toHaveLength(1);
    expect(appCookies[0].partitionKey).toBeFalsy();

    // The tab is still signed in, on its own cookie.
    await tab.reload();
    await expect(tab.locator(`html[${APP_STATE_ATTR}="ready"]`)).toBeAttached({ timeout: BOOT_TIMEOUT });
    expect(new URL(tab.url()).pathname, 'the tab stays in the app').not.toBe('/login');
  } finally {
    await context.close();
    await closeServer(server);
  }
});

// local-only: only a hooks stack lets the other site frame the app, and that site is served on loopback.
test('j07-frame: a site off the list gets no app in its frame @local-only @p:ppl-1', async ({ actors, browser, stack }) => {
  actors.solo('nobody signs in: the frame is refused');
  const servers = [await serveEmbedder(FRAMING_ORIGIN), await serveEmbedder(UNLISTED_FRAMING_ORIGIN)];
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    for (const [origin, framed] of [[FRAMING_ORIGIN, true], [UNLISTED_FRAMING_ORIGIN, false]] as const) {
      const served = page.waitForResponse((response) => response.url() === `${stack.baseUrl}/login`, { timeout: BOOT_TIMEOUT });
      await page.goto(embedderUrl(origin, `${stack.baseUrl}/login`));
      const policy = (await (await served).allHeaders())['content-security-policy'] ?? '';
      expect(policy, 'the policy names only the listed site').toMatch(new RegExp(`frame-ancestors 'self' ${FRAMING_ORIGIN}(;|$)`));
      const card = page.frameLocator('iframe[title="Moss"]').locator('[data-login-card]');
      if (framed) await expect(card, 'the listed site shows the app (the control)').toBeVisible({ timeout: BOOT_TIMEOUT });
      else {
        await page.waitForLoadState('load');
        // Given the control's time to render, the unlisted frame still shows nothing of the app.
        await page.waitForTimeout(3_000);
        await expect(card, 'the unlisted site shows nothing of the app').toHaveCount(0);
      }
    }
  } finally {
    await context.close();
    await Promise.all(servers.map(closeServer));
  }
});
