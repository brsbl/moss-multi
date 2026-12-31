// j07-frame (A§18): another site frames the app. The stack lets FRAMING_ORIGIN frame it (MOSS_FRAME_ANCESTORS, hooks
// stacks only), and localhost is another site than the stack's 127.0.0.1, so the frame is cross-site and the app's own
// Lax cookie never reaches it. The other site's page is a real server on loopback: Chromium's local network access
// rules refuse a loopback frame inside a page with no address, as a routed one would be.
// Chromium keeps the frame's partitioned cookie: in the frame a person signs in on the card, opens a note, types,
// reloads the embedding page and finds the text, then signs out. Linux WebKit keeps no cookie there, so the card offers
// the app in its own tab instead, and the same steps run in that tab. A site off the list gets no app at all. Save as
// PDF and Save as Markdown work inside the frame on its session alone. Only a --framing stack lists the other site.
import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { FRAMING_ORIGIN, UNLISTED_FRAMING_ORIGIN } from '../../scripts/framing.mjs';
import { authHeadroom } from '../lib/auth-pace.ts';
import { cookieHeader } from '../lib/doc-client.ts';
import { signIn, type Principal } from '../lib/principals.ts';
import type { BrowserContext, FrameLocator, Page } from '@playwright/test';
import { APP_STATE_ATTR, BODY_BINDING_ATTR, CONNECTION_ATTR, DOC_STATE_ATTR, paneSelector, SYNC_UNACKED_ATTR, UNSENT_DEVICE_ATTR } from '../lib/contract.ts';
import { makeSeverable } from '../lib/sever.ts';
import { count, serverText } from '../lib/unsent.ts';
import { UNSENT_DB, UNSENT_STORE } from '../../packages/protocol/src/unsent.ts';
import { InfraBlocked } from '../lib/infra.ts';
import { expect, test } from '../lib/test.ts';

const BOOT_TIMEOUT = 30_000;
/** The engines whose frame keeps the partitioned session cookie on this loopback stack (the others offer a tab). */
const KEEPS_FRAME_SESSION: Record<string, boolean> = { chromium: true, webkit: false };

/** The frame as a desktop page holds it, and as a phone's page does: the whole screen. */
const DESKTOP_FRAME = 'style="width:1400px;height:940px;border:0"';
const PHONE_FRAME = 'style="display:block;width:100%;height:100%;border:0"';

/** The other site: a page that is nothing but a frame of its `?src=`. */
async function servePage(origin: string, frame: 'desktop' | 'phone' = 'desktop'): Promise<Server> {
  const head = frame === 'phone' ? '<meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{margin:0;height:100%}</style>' : '';
  const server = createServer((request, response) => {
    const src = new URL(request.url ?? '/', origin).searchParams.get('src') ?? '';
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    response.end(`<!doctype html>${head}<title>Another site</title><iframe title="Moss" src="${src.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}" ${frame === 'phone' ? PHONE_FRAME : DESKTOP_FRAME}></iframe>`);
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(Number(new URL(origin).port), resolve));
  return server;
}

const closeServer = (server: Server) => new Promise<void>((resolve) => server.close(() => resolve()));
const embedderUrl = (origin: string, src: string) => `${origin}/embed?src=${encodeURIComponent(src)}`;

test.beforeEach(({ stack }) => {
  if (!stack.state.framing) throw new InfraBlocked('j07-frame needs a stack that lets the other site frame it: start it with --framing');
});

/** Declared setup: a note owned by the person who will sign in, and that person's cookie for more setup. */
async function noteWithCookie(baseUrl: string, person: Principal, doc: { title?: string; markdown?: string } = {}): Promise<{ docId: string; cookie: string }> {
  const cookie = cookieHeader(await signIn(baseUrl, person));
  const response = await fetch(`${baseUrl}/api/docs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl, cookie },
    body: JSON.stringify(doc),
    signal: AbortSignal.timeout(15_000),
  });
  expect(response.status, 'declared setup: create the note').toBe(201);
  return { docId: ((await response.json()) as { doc: { id: string } }).doc.id, cookie };
}

const noteOf = async (baseUrl: string, person: Principal) => (await noteWithCookie(baseUrl, person)).docId;

type Root = Page | FrameLocator;

const signInForm = (root: Root) => root.getByRole('form', { name: 'Sign in', exact: true });

/** Signs in on the card `root` shows. */
async function signInOnCard(root: Root, person: Principal, where: string): Promise<void> {
  const form = signInForm(root);
  await expect(form, `${where}: the login card shows`).toBeVisible({ timeout: BOOT_TIMEOUT });
  await expect(form.getByLabel('Email', { exact: true })).toBeEnabled({ timeout: BOOT_TIMEOUT });
  await form.getByLabel('Email', { exact: true }).fill(person.email);
  await form.getByLabel('Password', { exact: true }).fill(person.password);
  await authHeadroom('sign-in');
  await form.getByRole('button', { name: 'Sign in', exact: true }).click();
}

/** Signs in on the card, opens the note, types, reloads and finds the text, then signs out: all inside `root`. */
async function useTheApp(root: Root, page: Page, person: Principal, docId: string, where: string): Promise<void> {
  await signInOnCard(root, person, where);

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
  // The card shows while the page sign-out opened is still loading its parts. A reload begun then is one WebKit drops
  // and starts again, and Playwright reports the dropped one as "Frame load interrupted": let that load finish first.
  await expect(root.locator(`html[${APP_STATE_ATTR}="ready"]`)).toBeAttached({ timeout: BOOT_TIMEOUT });
  for (const frame of page.frames()) await frame.waitForLoadState('load');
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
  const server = await servePage(FRAMING_ORIGIN);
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
  const server = await servePage(FRAMING_ORIGIN);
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
  const servers = [await servePage(FRAMING_ORIGIN), await servePage(UNLISTED_FRAMING_ORIGIN)];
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

// local-only: only a hooks stack lets the other site frame the app, and that site is served on loopback.
test('j07-frame: Save as PDF and Save as Markdown inside the frame work on its session, with no other sign-in @local-only @p:ppl-1 @p:R4', async ({ actors, browser, browserName, stack }) => {
  actors.solo('one person exports their own note from inside another site');
  test.skip(!KEEPS_FRAME_SESSION[browserName], 'this engine keeps no cookie in the frame (the first leg shows its tab)');
  const person = await actors.principal('ada');
  const { docId, cookie } = await noteWithCookie(stack.baseUrl, person, { title: 'Printed in a frame', markdown: 'Above the image.\n\n![pattern](assets/pattern.png)' });
  const uploaded = await fetch(`${stack.baseUrl}/api/docs/${docId}/assets?filename=pattern.png`, {
    method: 'POST',
    headers: { origin: stack.baseUrl, cookie, 'content-type': 'image/png' },
    body: readFileSync(new URL('../fixtures/media/pattern.png', import.meta.url)),
    signal: AbortSignal.timeout(15_000),
  });
  expect(uploaded.status, 'declared setup: its image is uploaded').toBe(201);
  const server = await servePage(FRAMING_ORIGIN);
  // No app cookie anywhere in this browser: whatever the export needs, it has from the frame alone.
  const context = await browser.newContext({ acceptDownloads: true });
  await context.addInitScript(() => {
    window.print = () => undefined;
  });
  const tabs: string[] = [];
  try {
    const page = await context.newPage();
    context.on('page', (opened) => tabs.push(opened.url()));
    await page.goto(embedderUrl(FRAMING_ORIGIN, `${stack.baseUrl}/d/${docId}`));
    const frame = page.frameLocator('iframe[title="Moss"]');
    await signInOnCard(frame, person, 'the frame');
    const pane = frame.locator(paneSelector(docId));
    await expect(pane, 'the note goes live').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BOOT_TIMEOUT });
    const more = async (item: string) => {
      await pane.getByRole('button', { name: 'More actions', exact: true }).click();
      await frame.getByRole('menuitem', { name: item, exact: true }).click();
    };

    await more('Save as PDF');
    const print = frame.frameLocator('iframe[data-pdf-export-frame]');
    await expect(print.locator('body'), 'the print page renders inside the frame').toHaveAttribute('data-pdf-export-status', 'ready', { timeout: BOOT_TIMEOUT });
    const image = print.locator('.pdf-export-content img');
    await expect(image).toHaveCount(1);
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), {
      message: "the picture loads on the frame's session", timeout: BOOT_TIMEOUT,
    }).toBe(true);
    expect(tabs, 'no tab opened, which would hold none of the frame session').toEqual([]);

    const download = page.waitForEvent('download');
    await more('Save as Markdown');
    const file = await download;
    expect(file.suggestedFilename()).toBe('Printed in a frame.md');
    expect(readFileSync(await file.path(), 'utf8'), 'the export arrives').toContain('Above the image.');
  } finally {
    await context.close();
    await closeServer(server);
  }
});

// local-only: only a hooks stack lets the other site frame the app, and that site is served on loopback.
// Emulated, not a phone: the touch screen is Playwright's, and the selection a long press makes is a DOM range.
test('j07-frame: on a 390 px phone, inside a frame on a listed site, sign in, type, select text and comment, all by touch @local-only @p:ppl-1', async ({ actors, browser, browserName, stack }) => {
  actors.solo('one person uses the app on a phone, inside another site; nobody else is in the note');
  test.skip(!KEEPS_FRAME_SESSION[browserName], 'this engine keeps no cookie in the frame (the first leg shows its tab)');
  const person = await actors.principal('ada');
  const docId = await noteOf(stack.baseUrl, person);
  const server = await servePage(FRAMING_ORIGIN, 'phone');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const page = await context.newPage();
    await page.goto(embedderUrl(FRAMING_ORIGIN, `${stack.baseUrl}/d/${docId}`));
    const frame = page.frameLocator('iframe[title="Moss"]');
    const html = frame.locator('html');
    expect(await html.evaluate(() => window.innerWidth), 'the frame is the phone screen wide').toBe(390);

    // Sign in on the card, by touch.
    const form = signInForm(frame);
    await expect(form.getByLabel('Email', { exact: true }), 'the card opens in the frame').toBeEnabled({ timeout: BOOT_TIMEOUT });
    await form.getByLabel('Email', { exact: true }).tap();
    await form.getByLabel('Email', { exact: true }).fill(person.email);
    await form.getByLabel('Password', { exact: true }).tap();
    await form.getByLabel('Password', { exact: true }).fill(person.password);
    await authHeadroom('sign-in');
    await form.getByRole('button', { name: 'Sign in', exact: true }).tap();

    // Type into the note.
    const pane = frame.locator(paneSelector(docId));
    const body = pane.locator(`[${BODY_BINDING_ATTR}]`);
    await expect(pane, 'the note goes live').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BOOT_TIMEOUT });
    await expect(body, 'its body binds').toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BOOT_TIMEOUT });
    await expect(async () => {
      await body.tap();
      expect(await body.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    }).toPass({ timeout: 10_000 });
    const text = 'The quick brown fox writes under a picture.';
    await page.keyboard.type(text);
    await expect(body, 'the typing is in the note').toContainText(text);
    await expect.poll(() => pane.getAttribute(SYNC_UNACKED_ATTR), { message: 'the DocDO acks the typing', timeout: 15_000 }).toBe('0');
    expect(await html.evaluate((root) => root.scrollWidth - window.innerWidth), 'nothing pushes the frame sideways').toBeLessThanOrEqual(0);

    // Select words, as a long press does, and comment on them from Moss's selection toolbar.
    await body.evaluate((editor, needle) => {
      const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const at = (node as Text).data.indexOf(needle);
        if (at < 0) continue;
        (editor as HTMLElement).focus();
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + needle.length);
        getSelection()?.removeAllRanges();
        getSelection()?.addRange(range);
        return;
      }
      throw new Error('no text holds ' + needle);
    }, 'quick brown');
    expect(await body.evaluate(() => getSelection()?.toString()), 'the words are selected').toBe('quick brown');
    const selectionBar = frame.locator('[data-floating-selection-toolbar]:not(.fixed)');
    await expect(selectionBar, 'the selection toolbar opens').toBeVisible();
    await selectionBar.getByRole('button', { name: 'Add comment', exact: true }).tap();
    const composer = frame.getByRole('dialog', { name: 'Add comment' });
    await expect(composer, 'the comment composer opens').toBeVisible();
    await page.keyboard.type('Is this the right picture?');
    await composer.getByRole('button', { name: 'Submit comment', exact: true }).tap();
    await expect(composer).toBeHidden();
    const gutter = frame.getByRole('button', { name: 'View comment', exact: true }).first();
    await expect(gutter, 'the comment icon is in the frame').toBeInViewport({ ratio: 1 });
    await gutter.tap();
    await expect(frame.getByText('Is this the right picture?').last(), 'the comment opens').toBeVisible();
  } finally {
    await context.close();
    await closeServer(server);
  }
});

// A Sheet (docs/design/sheet-page.md) at a phone's width inside the frame: its rows stack, each cell under its column
// title, and nothing pushes the frame sideways.
// local-only: only a hooks stack lets the other site frame the app, and that site is served on loopback.
test('j07-frame: on a 390 px phone inside a frame on a listed site, a Sheet stacks its rows under their column titles @local-only @p:tech-9 @evidence', async ({ actors, browser, browserName, stack }) => {
  actors.solo('one person reads a Sheet on a phone, inside another site; nobody else is in the note');
  test.skip(!KEEPS_FRAME_SESSION[browserName], 'this engine keeps no cookie in the frame (the first leg shows its tab)');
  const person = await actors.principal('ada');
  const markdown = ['---', 'page: sheet', '---', '| Picture | Type | Notes |', '| --- | --- | --- |', '|  | Serif | Like one huge serif line. |', '|  | Sans | Wide and quiet. |', ''].join('\n');
  const { docId, cookie } = await noteWithCookie(stack.baseUrl, person, { title: 'Mood board', markdown });
  const sheets = await fetch(`${stack.baseUrl}/api/experiments/sheet-page`, {
    method: 'PUT', headers: { 'content-type': 'application/json', origin: stack.baseUrl, cookie }, body: JSON.stringify({ on: true }), signal: AbortSignal.timeout(15_000),
  });
  expect(sheets.status, 'declared setup: the Sheet experiment is on').toBe(200);
  const server = await servePage(FRAMING_ORIGIN, 'phone');
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  try {
    const page = await context.newPage();
    await page.goto(embedderUrl(FRAMING_ORIGIN, `${stack.baseUrl}/d/${docId}`));
    const frame = page.frameLocator('iframe[title="Moss"]');
    const html = frame.locator('html');
    expect(await html.evaluate(() => window.innerWidth), 'the frame is the phone screen wide').toBe(390);
    const form = signInForm(frame);
    await expect(form.getByLabel('Email', { exact: true }), 'the card opens in the frame').toBeEnabled({ timeout: BOOT_TIMEOUT });
    await form.getByLabel('Email', { exact: true }).fill(person.email);
    await form.getByLabel('Password', { exact: true }).fill(person.password);
    await authHeadroom('sign-in');
    await form.getByRole('button', { name: 'Sign in', exact: true }).tap();

    const pane = frame.locator(paneSelector(docId));
    const body = pane.locator(`[${BODY_BINDING_ATTR}]`);
    await expect(pane, 'the note goes live').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BOOT_TIMEOUT });
    await expect(body, 'its body binds').toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BOOT_TIMEOUT });
    await expect(pane, 'the note is a Sheet').toHaveAttribute('data-page', 'sheet');
    const table = body.locator('table[data-sheet-table]');
    await expect(table, 'the Sheet has its table').toHaveCount(1);
    const cells = await table.evaluate((element) => [...element.querySelectorAll('td')].map((cell) => ({
      display: getComputedStyle(cell).display,
      title: getComputedStyle(cell, '::before').content,
    })));
    expect(cells.map((cell) => cell.display), 'each cell is a row of its own').toEqual(cells.map(() => 'block'));
    // The first row sits under the titles themselves (each its own editable cell); later cells show their column's,
    // an empty one none.
    expect(cells.map((cell) => cell.title), 'each cell is under its column title').toEqual(['none', 'none', 'none', 'none', '"Type"', '"Notes"']);
    await expect(table.locator('th').first(), 'the titles stay on screen').toBeVisible();
    expect(await html.evaluate((root) => root.scrollWidth - window.innerWidth), 'nothing pushes the frame sideways').toBeLessThanOrEqual(0);
    await test.info().attach('sheet-frame-390.png', { body: await page.screenshot(), contentType: 'image/png' });
  } finally {
    await context.close();
    await closeServer(server);
  }
});

/** How many unsent edits the app's frame on `page› keeps in its (partitioned) IndexedDB. */
async function framePending(page: Page, appOrigin: string): Promise<number> {
  const frame = page.frames().find((candidate) => candidate.url().startsWith(appOrigin));
  if (!frame) return 0;
  return frame.evaluate(({ name, store }) => new Promise<number>((resolve) => {
    const request = indexedDB.open(name);
    request.onerror = () => resolve(0);
    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(store)) {
        db.close();
        resolve(0);
        return;
      }
      const all = db.transaction(store).objectStore(store).getAll();
      all.onsuccess = () => {
        db.close();
        resolve((all.result as { state: string }[]).filter((row) => row.state === 'pending').length);
      };
      all.onerror = () => resolve(0);
    };
  }), { name: UNSENT_DB, store: UNSENT_STORE });
}

// local-only: only a hooks stack lets the other site frame the app, and that site is served on loopback.
test('j07-frame: words typed offline inside the frame outlive the closed page and arrive once when the note opens in the frame again @local-only @p:ppl-1', async ({ actors, browser, browserName, stack }) => {
  actors.solo('one person uses the app inside another site; nobody else is in the note');
  test.skip(!KEEPS_FRAME_SESSION[browserName], 'this engine keeps no session in the frame, so the app runs in its own tab (j03-unsent covers that)');
  const person = await actors.principal('ada');
  const docId = await noteOf(stack.baseUrl, person);
  const server = await servePage(FRAMING_ORIGIN);
  const context = await browser.newContext();
  const words = ` typed offline in the frame ${Date.now()}`;
  try {
    const sever = await makeSeverable(context);
    const url = embedderUrl(FRAMING_ORIGIN, `${stack.baseUrl}/d/${docId}`);
    const page = await context.newPage();
    await page.goto(url);
    const frame = page.frameLocator('iframe[title="Moss"]');
    await signInOnCard(frame, person, 'the frame');
    const live = async (root: FrameLocator, where: string) => {
      const pane = root.locator(paneSelector(docId));
      await expect(pane, `${where}: the note goes live`).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BOOT_TIMEOUT });
      await expect(pane.locator(`[${BODY_BINDING_ATTR}]`), `${where}: its body binds`).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BOOT_TIMEOUT });
      return pane;
    };
    const pane = await live(frame, 'the frame');
    // This engine keeps a frame's storage, partitioned under the framing site: the words are saved on this device.
    await expect(pane.locator(`[${CONNECTION_ATTR}]`).first(), 'unacked edits are kept on the device').toHaveAttribute(UNSENT_DEVICE_ATTR, 'kept', { timeout: 15_000 });

    // Offline: every frame the page sends waits undelivered, and is lost when the page closes.
    sever.hold(docId);
    const body = pane.locator(`[${BODY_BINDING_ATTR}]`);
    await expect(async () => {
      await body.click();
      expect(await body.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    }).toPass({ timeout: 10_000 });
    await page.keyboard.press('ControlOrMeta+End');
    await page.keyboard.type(words);
    await expect(pane, 'the words are unacked').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
    await expect.poll(() => framePending(page, stack.baseUrl), { message: 'the frame keeps them on the device', timeout: 10_000 }).toBeGreaterThan(0);
    await page.waitForTimeout(500);
    await page.close();
    sever.dropHeld();
    expect(count((await serverText(stack, person, docId)).body, words.trim()), 'nothing reached the server').toBe(0);

    // The next time the other site's page opens, the frame sends them through the note's normal merge.
    const again = await context.newPage();
    await again.goto(url);
    const reopened = await live(again.frameLocator('iframe[title="Moss"]'), 'the frame again');
    await expect(reopened.locator(`[${BODY_BINDING_ATTR}]`), 'the words are in the note').toContainText(words.trim(), { timeout: BOOT_TIMEOUT });
    await expect.poll(async () => count((await serverText(stack, person, docId)).body, words.trim()), { message: 'the server holds them once', timeout: BOOT_TIMEOUT }).toBe(1);
    await expect.poll(() => framePending(again, stack.baseUrl), { message: 'nothing is left on the device', timeout: BOOT_TIMEOUT }).toBe(0);
  } finally {
    await context.close();
    await closeServer(server);
  }
});
