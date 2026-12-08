// j08-share (T2.4): sharing a vault, a folder or a note, with a person at a role or with a revocable link. Ada shares
// a folder from its context menu and her vault from the switcher, and Ben finds each through the invite link she
// hands him (an invite binds to the email, never to an account, until its holder redeems it; T2.8). A viewer link
// opened signed out reads at viewer and offers "Sign in", which comes back to the same note. An editor
// link is viewer signed out, editor signed in, and the max of link and grant with a grant. Revoked, forged and
// inaccessible links all get the same 404 and the same denial page, an email shared with nobody's account answers
// exactly as one shared with an account, and nobody but the owner sees an email.
import type { LexicalEditor } from 'lexical';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Locator, Route } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import {
  ACTION_FEEDBACK_ATTR, APP_STATE_ATTR, BODY_BINDING_ATTR, DOC_SOCKET_PATH, DOC_STATE_ATTR, EDIT_MODE_ATTR, EDITOR_PANE_ATTR,
  INPUT_REFUSAL_ATTR, ROLE_ATTR, ROLE_BAND_ATTR, SUGGEST_CHIP_ATTR, SUGGEST_SENT_ATTR, SYNC_UNACKED_ATTR,
} from '../lib/contract.ts';
import { acceptInvite, grant, grantDoc } from '../lib/grants.ts';
import type { Principal } from '../lib/principals.ts';
import { expect, test, ui } from '../lib/test.ts';

const BIND_TIMEOUT = 15_000;
const LIVE_TIMEOUT = 10_000;
const DENIAL = /doesn.t exist or you don.t have access/i;
const TEXT = 'Shared by link, café & “quotes”';

async function openShell(actors: Actors, label: string, path = '/'): Promise<Actor> {
  const actor = await actors.open(await actors.principal(label), { path });
  await actor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
  return actor;
}

async function noteWithText(ada: Actor): Promise<string> {
  const docId = await ui.createNote(ada);
  await ui.typeBody(ada, docId, TEXT);
  await expect(ui.pane(ada, docId), 'the DocDO acks the text').toHaveAttribute(SYNC_UNACKED_ATTR, '0', { timeout: LIVE_TIMEOUT });
  return docId;
}

async function fingerprint(actor: Actor, path: string) {
  const response = await actor.context.request.get(path);
  return {
    status: response.status(),
    contentType: response.headers()['content-type'] ?? null,
    cacheControl: response.headers()['cache-control'] ?? null,
    sha256: createHash('sha256').update(await response.body()).digest('hex'),
  };
}

test('j08 folder: Ada shares a folder from its context menu and it reaches Ben\'s sidebar @p:ppl-2@2 @evidence', async ({ actors, stack }) => {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal);
  await ada.goto('/');
  await ada.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
  // Declared setup: a folder holding a note (the folder UI is T2.2's journey, j06).
  const headers = { origin: stack.baseUrl };
  const { vault } = (await (await ada.context.request.get('/api/workspace')).json()) as { vault: { id: string } };
  const name = `Plans ${randomBytes(2).toString('hex')}`;
  const made = await ada.context.request.post('/api/folders', { headers, data: { name, parentId: vault.id } });
  expect(made.status(), 'declared setup: a folder').toBe(201);
  const folderId = ((await made.json()) as { folder: { id: string } }).folder.id;
  const note = await ada.context.request.post('/api/docs', { headers, data: { folderId, title: 'Inside the folder' } });
  expect(note.status(), 'declared setup: a note in the folder').toBe(201);
  const docId = ((await note.json()) as { doc: { id: string } }).doc.id;
  await ada.page.reload();
  await ada.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });

  const benPrincipal = await actors.principal('ben');
  const ben = await actors.open(benPrincipal);
  const benFolder = ui.folderRow(ben, name);
  await expect(benFolder, 'Ben cannot see the folder before it is shared').toHaveCount(0);

  await ui.folderRow(ada, name).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Share…', exact: true }).click();
  const dialog = ada.page.getByRole('dialog', { name: 'Share folder' });
  await expect(dialog, 'the folder share dialog opens').toBeVisible();
  await expect(dialog).toContainText(name);
  await ui.shareInDialog(dialog, benPrincipal.email, 'Can view');
  await expect(ui.inviteRow(dialog, benPrincipal.email), 'Ben waits at view, by email, until he redeems it').toContainText('Can view');
  await expect(ui.inviteRow(dialog, benPrincipal.email)).toContainText(ui.INVITE_WAITING);
  const invite = await ui.inviteLink(dialog, benPrincipal.email);
  await actors.checkpoint('folder-shared');
  await ada.page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();

  // Ben follows the invite link Ada hands him, signed in as the email it was sent to, and lands on the folder.
  await ben.goto(ui.pathOf(invite));
  await expect(ben.page, 'the invite leads to the folder').toHaveURL(new RegExp(`/f/${folderId}$`), { timeout: 30_000 });
  await ben.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
  await expect(benFolder, 'the folder is in Ben\'s sidebar').toBeVisible({ timeout: LIVE_TIMEOUT });
  const row = ben.page.locator(`[data-sidebar-row][data-doc-id="${docId}"]`);
  // The landing reveals the folder; expand it if it is not open yet.
  if (!(await row.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false))) await benFolder.click();
  await expect(row, 'its note is inside').toBeVisible();
  await row.click();
  await ui.waitOpen(ben, docId, 'readonly');
  await expect(ui.pane(ben, docId), 'Ben reads it at the role Ada chose').toHaveAttribute(ROLE_ATTR, 'viewer');
  await benFolder.click({ button: 'right' });
  await expect(ben.page.getByRole('menuitem', { name: 'Share…', exact: true }), 'only the owner is offered Share…').toHaveCount(0);
  await ben.page.keyboard.press('Escape');
  await actors.requireDistinct(2);

  // A folder link lands a stranger on the folder (/f/$folderId): its notes and nothing else of Ada's.
  await ui.folderRow(ada, name).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Share…', exact: true }).click();
  const url = await ui.createLink(ada.page.getByRole('dialog', { name: 'Share folder' }), 'Can view');
  expect(new URL(url).pathname).toBe(`/f/${folderId}`);
  await ada.page.keyboard.press('Escape');
  const stranger = await actors.anonymous(ui.pathOf(url), { label: 'stranger' });
  await stranger.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
  await expect(stranger.page.getByRole('button', { name: /^Vault: / }), 'a visitor is shown no vault control').toHaveCount(0);
  const strangerRow = stranger.page.locator(`[data-sidebar-row][data-doc-id="${docId}"]`);
  await expect(strangerRow, 'its note is listed').toBeVisible();
  await expect(stranger.page.locator('[data-sidebar-row]'), 'and nothing else').toHaveCount(1);
  await strangerRow.click();
  await ui.waitOpen(stranger, docId, 'readonly');
  await expect(ui.pane(stranger, docId)).toHaveAttribute(ROLE_ATTR, 'viewer');
  await actors.checkpoint('folder-link-landing');
});

test('j08 vault: Ada shares her vault from Settings and Ben switches to it @p:ppl-2@2 @p:note-4 @evidence', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const benPrincipal = await actors.principal('ben');
  const ben = await actors.open(benPrincipal);

  await (await ui.openVaultSettings(ada.page)).getByRole('button', { name: 'Share vault…', exact: true }).click();
  const dialog = ada.page.getByRole('dialog', { name: 'Share vault' });
  await expect(dialog, 'the vault share dialog opens').toBeVisible();
  await expect(ada.page.getByRole('dialog', { name: 'Settings' }), 'Settings closes first: no dialog stacked under Share').toHaveCount(0);
  await expect(dialog.locator('p:not(.sr-only)').first(), 'the dialog names the vault first').toHaveText('Vault “Home”');
  await ui.shareInDialog(dialog, benPrincipal.email, 'Can edit');
  await expect(ui.inviteRow(dialog, benPrincipal.email)).toContainText('Can edit');
  const invite = await ui.inviteLink(dialog, benPrincipal.email);
  await ada.page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(ada.page.getByRole('dialog', { name: 'Settings' }), 'closing it comes back to Settings').toBeVisible();
  await ada.page.keyboard.press('Escape');
  const { vault } = (await (await ada.context.request.get('/api/workspace')).json()) as { vault: { id: string } };
  await ben.goto(ui.pathOf(invite));
  await expect(ben.page, 'the invite leads to the vault').toHaveURL(new RegExp(`/f/${vault.id}$`), { timeout: 30_000 });
  await ben.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });

  await expect(async () => {
    const list = await ui.openVaultList(ben.page);
    try {
      await expect(list.getByRole('menuitemradio', { name: 'Home Can edit', exact: true }), "Ada's vault reaches Ben's list with his role").toBeVisible({ timeout: 2_000 });
    } finally {
      await ui.closeVaultList(ben.page);
    }
  }).toPass({ timeout: LIVE_TIMEOUT });
  await ui.switchVault(ben.page, 'Home Can edit');
  const row = ben.page.locator(`[data-sidebar-row][data-doc-id="${docId}"]`);
  await expect(row).toBeVisible();
  const settings = await ui.openVaultSettings(ben.page);
  await expect(settings.getByRole('list', { name: 'Vaults' }).getByText('Can edit', { exact: true }), 'Settings lists the vault with his role').toBeVisible();
  await expect(settings.getByRole('button', { name: /^(Share vault…|Rename…|Move to Trash…)$/ }), 'a member gets no vault actions').toHaveCount(0);
  await ben.page.keyboard.press('Escape');
  await expect(settings).toBeHidden();
  await row.click();
  await ui.waitOpen(ben, docId, 'live');
  await expect(ui.pane(ben, docId)).toHaveAttribute(ROLE_ATTR, 'editor');
  expect(await ui.fieldText(ben, docId, 'body')).toBe(TEXT);
  await actors.checkpoint('vault-shared');
});

test('j08 vault: a granted co-owner of Ada\'s vault can share it, but gets no create, rename or trash @p:ppl-2@2', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const cyPrincipal = await actors.principal('cy');
  const cy = await actors.session(cyPrincipal);
  await cy.goto('/');
  await cy.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });

  await (await ui.openVaultSettings(ada.page)).getByRole('button', { name: 'Share vault…', exact: true }).click();
  const dialog = ada.page.getByRole('dialog', { name: 'Share vault' });
  await ui.shareInDialog(dialog, cyPrincipal.email, 'Owner');
  await expect(ui.inviteRow(dialog, cyPrincipal.email), 'Cy is a co-owner of the vault').toContainText('Owner');
  await ada.page.keyboard.press('Escape');
  // The share is an invite (T2.8): Cy follows it before the vault is his.
  const vaultId = ((await (await ada.context.request.get('/api/workspace')).json()) as { vault: { id: string } }).vault.id;
  await acceptInvite(ada, { folderId: vaultId }, cyPrincipal);
  // Redeemed in another session, as a followed link would be; Cy's open tab reads the listing again.
  await cy.page.reload();
  await cy.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });

  await ui.switchVault(cy.page, 'Home Owner');
  const settings = await ui.openVaultSettings(cy.page);
  await expect(settings.getByRole('button', { name: 'Share vault…', exact: true }), 'a co-owner may share the vault').toBeVisible();
  await expect(settings.getByRole('button', { name: /^(Rename…|Move to Trash…)$/ }), "only the vault's owner renames or trashes it").toHaveCount(0);
  await cy.page.keyboard.press('Escape');
});

test('j08 link: a viewer link opened signed out reads at viewer and offers sign-in, which returns to the same note @p:ppl-2@2 @evidence', async ({ actors, browserName }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const dialog = await ui.openShare(ada, docId);
  const url = await ui.createLink(dialog, 'Can view');
  expect(new URL(url).pathname).toBe(`/d/${docId}`);
  if (browserName === 'chromium') {
    await ada.context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await ui.linkRow(dialog, 'Can view').getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(ui.linkRow(dialog, 'Can view').getByRole('button', { name: 'Copied', exact: true }), 'Copy confirms on itself').toBeVisible();
    expect(await ada.page.evaluate(() => navigator.clipboard.readText()), 'Copy puts the link on the clipboard').toBe(url);
  }
  await actors.checkpoint('link-created');
  await ada.page.keyboard.press('Escape');

  const stranger = await actors.anonymous(ui.pathOf(url), { label: 'stranger' });
  await ui.waitOpen(stranger, docId, 'readonly');
  await expect(ui.pane(stranger, docId), 'the link opens at viewer').toHaveAttribute(ROLE_ATTR, 'viewer');
  expect(await ui.fieldText(stranger, docId, 'body'), 'the stranger reads the note').toBe(TEXT);
  expect(await ui.offersShare(stranger, docId), 'no Share for a link visitor').toBe(false);
  await expect(stranger.page.getByRole(ui.NEW_NOTE.role, { name: ui.NEW_NOTE.name }), 'no "+ Note" for a viewer link (T2.6)').toHaveCount(0);
  const signIn = stranger.page.getByRole('button', { name: 'Sign in', exact: true });
  await expect(signIn, 'the stranger is offered sign-in').toBeVisible();
  await expect(signIn, 'exactly once (T9.10)').toHaveCount(1);
  await expect(ui.pane(stranger, docId).locator(`[${ROLE_BAND_ATTR}]`), 'the band says the link is view only').toHaveText('View only Sign in');
  await actors.checkpoint('read-signed-out');

  const benPrincipal = await actors.principal('ben');
  await signIn.click();
  await stranger.page.waitForURL((at) => at.pathname === '/login' && at.searchParams.get('next') === ui.pathOf(url));
  await ui.waitForLoginCard(stranger);
  await ui.signInThroughCard(stranger, benPrincipal);
  await stranger.page.waitForURL((at) => `${at.pathname}${at.search}` === ui.pathOf(url), { timeout: 30_000 });
  await ui.waitOpen(stranger, docId, 'readonly');
  await expect(ui.pane(stranger, docId), 'signed in, a viewer link is still a viewer link').toHaveAttribute(ROLE_ATTR, 'viewer');
  await expect(signIn, 'and no longer offers sign-in').toHaveCount(0);
  expect(await ui.fieldText(stranger, docId, 'body')).toBe(TEXT);
});

test('j08 link: an editor link is viewer signed out, editor signed in without a grant, and the max with a grant @p:ppl-2@2', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const cyPrincipal = await actors.principal('cy');
  const dialog = await ui.openShare(ada, docId);
  const url = await ui.createLink(dialog, 'Can edit');
  await ui.shareInDialog(dialog, cyPrincipal.email, 'Owner');
  await expect(ui.inviteRow(dialog, cyPrincipal.email), 'Cy is invited as a co-owner').toContainText('Owner');
  await ada.page.keyboard.press('Escape');
  await acceptInvite(ada, { docId }, cyPrincipal);

  const stranger = await actors.anonymous(ui.pathOf(url), { label: 'stranger' });
  await ui.waitOpen(stranger, docId, 'readonly');
  await expect(ui.pane(stranger, docId), 'signed out, an editor link reads at viewer').toHaveAttribute(ROLE_ATTR, 'viewer');

  const ben = await actors.open(await actors.principal('ben'), { path: ui.pathOf(url) });
  await ui.waitOpen(ben, docId, 'live');
  await expect(ui.pane(ben, docId), 'signed in without a grant, the link role').toHaveAttribute(ROLE_ATTR, 'editor');
  const benText = ' and Ben edits through the link';
  await ui.typeBody(ben, docId, benText);
  await expect.poll(() => ui.fieldText(ada, docId, 'body'), { timeout: LIVE_TIMEOUT }).toBe(`${TEXT}${benText}`);

  const cy = await actors.open(cyPrincipal, { path: ui.pathOf(url) });
  await ui.waitOpen(cy, docId, 'live');
  await expect(ui.pane(cy, docId), 'with a grant above the link, the grant').toHaveAttribute(ROLE_ATTR, 'owner');
  expect(await ui.offersShare(cy, docId), 'a co-owner may share').toBe(true);
  await actors.requireDistinct(3);
});

test('j08 link: an editor folder link lifts a viewer grant to editor, and lands a signed-in visitor without a grant on the folder @p:ppl-2@2', async ({ actors, stack }) => {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal);
  const headers = { origin: stack.baseUrl };
  // Declared setup over the API: a folder holding a note, Ben at view on it, and an editor link to it.
  const { vault } = (await (await ada.context.request.get('/api/workspace')).json()) as { vault: { id: string } };
  const name = `Linked ${randomBytes(2).toString('hex')}`;
  const made = await ada.context.request.post('/api/folders', { headers, data: { name, parentId: vault.id } });
  expect(made.status(), 'declared setup: a folder').toBe(201);
  const folderId = ((await made.json()) as { folder: { id: string } }).folder.id;
  const note = await ada.context.request.post('/api/docs', { headers, data: { folderId, title: 'Under the link' } });
  expect(note.status(), 'declared setup: a note in the folder').toBe(201);
  const docId = ((await note.json()) as { doc: { id: string } }).doc.id;
  const benPrincipal = await actors.principal('ben');
  await grant(ada, { folderId }, benPrincipal, 'viewer');
  const linked = await ada.context.request.post(`/api/folders/${folderId}/links`, { headers, data: { role: 'editor' } });
  expect(linked.status(), 'declared setup: an editor link').toBe(201);
  const { token } = ((await linked.json()) as { link: { token: string } }).link;

  const ben = await actors.open(benPrincipal, { path: `/d/${docId}?share=${token}` });
  await ui.waitOpen(ben, docId, 'live');
  await expect(ui.pane(ben, docId), 'a viewer grant below an editor link: the link').toHaveAttribute(ROLE_ATTR, 'editor');

  const dee = await actors.open(await actors.principal('dee'), { path: `/f/${folderId}?share=${token}` });
  await ui.expectVault(dee.page, name, { timeout: LIVE_TIMEOUT, message: 'the folder is the workspace' });
  const row = dee.page.locator(`[data-sidebar-row][data-doc-id="${docId}"]`);
  await expect(row, 'its note is listed').toBeVisible();
  await row.click();
  await ui.waitOpen(dee, docId, 'live');
  await expect(ui.pane(dee, docId), 'signed in without a grant, the link role').toHaveAttribute(ROLE_ATTR, 'editor');
  const added = await ui.createNote(dee);
  await expect(ui.pane(dee, added), 'Dee adds a note to the linked folder').toHaveAttribute(ROLE_ATTR, 'editor');
  await actors.requireDistinct(3);
});

test('j08 denial: revoked, forged and inaccessible links get byte-identical 404s and the denial page @p:ppl-2@2 @evidence', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const otherId = await ui.createNote(ada);
  const otherDialog = await ui.openShare(ada, otherId);
  const otherUrl = await ui.createLink(otherDialog, 'Can view');
  await ada.page.keyboard.press('Escape');
  await expect(otherDialog).toBeHidden();
  ada.expectReconnects(1, docId); // Returning to the first note opens its session again.
  await ui.openNote(ada, docId);
  const dialog = await ui.openShare(ada, docId);
  const url = await ui.createLink(dialog, 'Can view');
  await ui.linkRow(dialog, 'Can view').getByRole('button', { name: 'Revoke', exact: true }).click();
  await expect(ui.linkField(dialog, 'Can view'), 'a revoked link leaves the list').toHaveCount(0);
  await ada.page.keyboard.press('Escape');

  const revoked = new URL(url).searchParams.get('share') ?? '';
  const forged = randomBytes(24).toString('hex');
  const elsewhere = new URL(otherUrl).searchParams.get('share') ?? '';
  const stranger = await actors.anonymous(`/d/${docId}?share=${forged}`, { label: 'stranger' });
  stranger.expectHttp(404, `/api/docs/${docId}`);
  await stranger.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
  await expect(stranger.page.getByRole('heading', { name: DENIAL }), 'a forged link shows the denial page').toBeVisible();
  await expect(stranger.page.getByRole('button', { name: 'Sign in', exact: true }), 'signed out, it offers sign-in').toBeVisible();
  await expect(stranger.page.locator(`[${EDITOR_PANE_ATTR}]`), 'and opens no note').toHaveCount(0);
  await actors.checkpoint('forged-denied');
  for (const token of [revoked, elsewhere]) {
    await stranger.goto(`/d/${docId}?share=${token}`);
    await expect(stranger.page.getByRole('heading', { name: DENIAL })).toBeVisible();
    await expect(stranger.page.locator(`[${EDITOR_PANE_ATTR}]`)).toHaveCount(0);
  }

  const answers = await Promise.all([revoked, forged, elsewhere].map((token) => fingerprint(stranger, `/api/docs/${docId}?share=${token}`)));
  expect(answers[0].status).toBe(404);
  expect(answers[1], 'forged vs revoked').toEqual(answers[0]);
  expect(answers[2], 'a live link to another note vs revoked').toEqual(answers[0]);
  // A signed-in stranger presenting them gets the same bytes.
  const ben = await actors.session(await actors.principal('ben'));
  for (const token of [revoked, forged, elsewhere]) {
    expect(await fingerprint(ben, `/api/docs/${docId}?share=${token}`), 'signed in, the same 404').toEqual(answers[0]);
  }
  // The positive control: the other note's live link opens the other note.
  expect((await stranger.context.request.get(`/api/docs/${otherId}?share=${elsewhere}`)).status()).toBe(200);
  await actors.requireDistinct(2);
});

test('j08 privacy: an email with no account answers like one with an account, and non-owners see no emails @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const benPrincipal = await actors.principal('ben');
  const ghost: Principal = actors.credentials('ghost');
  const dialog = await ui.openShare(ada, docId);

  // A slow reload of the lists must not hold the email field read-only once the share is confirmed.
  const members = `**/api/docs/${docId}/members`;
  await ada.page.route(members, async (route) => {
    if (route.request().method() === 'GET') await new Promise((resolve) => setTimeout(resolve, 3_000));
    await route.fallback();
  });
  const answers: { status: number; body: unknown }[] = [];
  for (const email of [benPrincipal.email, ghost.email]) {
    const posted = ada.page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`/api/docs/${docId}/members`));
    await ui.shareInDialog(dialog, email, 'Can edit');
    const response = await posted;
    answers.push({ status: response.status(), body: await response.json() });
    await expect(dialog.getByRole('status'), 'the same confirmation either way').toHaveText(ui.inviteCreated(email));
    await expect(dialog.getByLabel('Email or agent ID', { exact: true }), 'the next email can be typed at once').toBeEditable({ timeout: 1_000 });
  }
  await ada.page.unroute(members);
  expect(answers[0].status).toBe(201);
  expect(answers[1].status, 'an unknown email gets the same status').toBe(answers[0].status);
  expect(answers[1].body, 'and the same body, but for the email').toEqual(JSON.parse(JSON.stringify(answers[0].body).replaceAll(benPrincipal.email, ghost.email)));
  // Until Ben redeems his invite, an email with an account and one without look the same to the owner.
  for (const email of [benPrincipal.email, ghost.email]) {
    await expect(ui.inviteRow(dialog, email), `${email} waits as a pending invite`).toContainText(ui.INVITE_WAITING);
    await expect(ui.inviteRow(dialog, email)).toContainText('Can edit');
  }
  await expect(ui.accessRow(dialog, benPrincipal), "Ben's name is not shown before he redeems it").toHaveCount(0);
  const invite = await ui.inviteLink(dialog, benPrincipal.email);
  await ada.page.keyboard.press('Escape');
  const linkDialog = await ui.openShare(ada, docId);
  const url = await ui.createLink(linkDialog, 'Can view');
  await ada.page.keyboard.press('Escape');

  const ben = await actors.open(benPrincipal, { path: ui.pathOf(invite) });
  await expect(ben.page, 'the invite leads to the note').toHaveURL(new RegExp(`/d/${docId}$`), { timeout: 30_000 });
  await ui.waitOpen(ben, docId, 'live');
  const asMember = await ben.context.request.get(`/api/docs/${docId}/members`);
  expect(asMember.status()).toBe(200);
  const text = await asMember.text();
  expect(text, 'no email reaches a member').not.toContain('@');
  expect((await ben.context.request.get(`/api/docs/${docId}/links`)).status(), 'a member cannot list links').toBe(403);
  expect((await ben.context.request.post(`/api/docs/${docId}/links`, { headers: { origin: stack.baseUrl }, data: { role: 'viewer' } })).status()).toBe(403);
  expect(await ui.offersShare(ben, docId)).toBe(false);
  const reopened = await ui.openShare(ada, docId);
  await expect(ui.accessRow(reopened, benPrincipal), 'redeemed, Ben is listed by name').toContainText(benPrincipal.email);
  await expect(ui.inviteRow(reopened, ghost.email)).toContainText(ui.INVITE_WAITING);
  await ada.page.keyboard.press('Escape');

  const token = new URL(url).searchParams.get('share') ?? '';
  const stranger = await actors.anonymous(ui.pathOf(url), { label: 'stranger' });
  await ui.waitOpen(stranger, docId, 'readonly');
  const asLink = await stranger.context.request.get(`/api/docs/${docId}/members?share=${token}`);
  expect(asLink.status(), 'a link holder gets no member list').toBe(404);
  expect(await asLink.text()).not.toContain('@');
  expect((await stranger.context.request.get(`/api/docs/${docId}/links?share=${token}`)).status()).toBe(404);
});

test('j08 invite: an invite says no email is sent and offers its link where the eye is; Copy confirms on itself; a bare name is not sent @p:ppl-2@2 @evidence', async ({ actors, stack, browserName }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const ben = actors.credentials('ben');
  const posts: string[] = [];
  ada.page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith(`/api/docs/${docId}/members`)) posts.push(request.postData() ?? '');
  });
  const dialog = await ui.openShare(ada, docId);
  const field = dialog.getByLabel('Email or agent ID', { exact: true });
  const form = dialog.getByRole('form', { name: 'Share with a person', exact: true });
  await expect(field, 'the field asks for an email').toHaveAttribute('placeholder', 'Email address');
  await expect(form.getByRole('button', { name: 'Create invite link', exact: true }), 'the submit says what it makes').toBeVisible();
  await expect(dialog.getByText(/paste its ID/), 'no agent hint for someone with no agent').toHaveCount(0);

  // A bare name is answered in the dialog and never sent.
  await field.fill('ben');
  await form.getByRole('button', { name: 'Create invite link', exact: true }).click();
  await expect(dialog.getByRole('alert')).toHaveText('Enter a full email address, like name@example.com.');
  expect(posts, 'no request for a bare name').toEqual([]);

  await ui.shareInDialog(dialog, ben.email, 'Can view');
  const copyLink = form.getByRole('button', { name: 'Copy invite link', exact: true });
  await expect(copyLink, 'the status offers the invite link itself').toBeVisible();
  await expect(ui.pendingInvites(dialog).filter({ hasText: ben.email }), 'the invite sits under "Pending invites"').toContainText(ui.INVITE_WAITING);
  await expect(dialog.getByRole('list', { name: 'People with access' }).getByRole('listitem').filter({ hasText: ben.email }), 'and not among the people').toHaveCount(0);
  const invite = await ui.inviteLink(dialog, ben.email);
  await actors.checkpoint('invite-created');

  if (browserName === 'chromium') {
    await ada.context.grantPermissions(['clipboard-read', 'clipboard-write']);
    const clipboard = () => ada.page.evaluate(() => navigator.clipboard.readText());
    await copyLink.click();
    const copied = form.getByRole('button', { name: 'Copied', exact: true });
    await expect(copied, 'Copy invite link confirms on itself').toBeVisible();
    await expect(copied.locator('svg'), 'with a check').toHaveCount(1);
    expect(await clipboard(), 'Copy invite link puts the invite link on the clipboard').toBe(invite);
    await expect(form.getByRole('button', { name: 'Copy invite link', exact: true }), 'and reads Copy invite link again after 2 s').toBeVisible({ timeout: 4_000 });
    await expect(dialog.getByRole('status'), 'the status stays as it was').toHaveText(ui.inviteCreated(ben.email));

    await ada.page.evaluate(() => navigator.clipboard.writeText(''));
    const row = ui.inviteRow(dialog, ben.email);
    await row.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(row.getByRole('button', { name: 'Copied', exact: true }), "the row's Copy confirms on itself").toBeVisible();
    expect(await clipboard()).toBe(invite);
    await expect(dialog.getByRole('status'), 'no sentence appears elsewhere').toHaveText(ui.inviteCreated(ben.email));
    await expect(row.getByRole('button', { name: 'Copy', exact: true })).toBeVisible({ timeout: 4_000 });
  }
  await ada.page.keyboard.press('Escape');

  // Someone with an agent gets one hint, and an agent's id still shares.
  const minted = await ada.context.request.post('/api/agents', { headers: { origin: stack.baseUrl }, data: { name: 'Scout' } });
  expect(minted.status(), 'declared setup: an agent').toBe(201);
  const agentId = ((await minted.json()) as { agent: { id: string } }).agent.id;
  const again = await ui.openShare(ada, docId);
  await expect(again.getByText('To share with one of your agents, paste its ID from Settings → Agents.', { exact: true }), 'one hint about the agent').toHaveCount(1);
  await again.getByLabel('Email or agent ID', { exact: true }).fill(agentId);
  await expect(again.getByRole('button', { name: 'Create invite link', exact: true }), 'an agent id is added, not invited').toHaveCount(0);
  await expect(again.getByRole('button', { name: 'Add agent', exact: true }), 'the submit says it adds the agent').toBeVisible();
  await ui.shareInDialog(again, agentId, 'Can comment', 'Shared with Scout.');
  await expect(again.getByRole('list', { name: 'People with access' }).getByRole('listitem').filter({ hasText: 'Scout' })).toHaveCount(1);
  expect(posts.length, 'one request per share').toBe(2);
});

test('j08 compact: every role chooser is Moss\'s checked menu, its actions are quiet, and a link keeps its role, Copy and Revoke on one row @p:ppl-2@2 @evidence', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const ben = actors.credentials('ben');
  await ada.page.setViewportSize({ width: 1440, height: 1000 });
  const dialog = await ui.openShare(ada, docId);
  await expect(dialog.locator('p:not(.sr-only)').first(), 'the dialog names the note first').toHaveText(/^Note( “.+”)?$/);
  await expect(dialog.getByRole('radiogroup'), 'no segmented role strip').toHaveCount(0);
  await expect(dialog.locator('select'), 'no native select').toHaveCount(0);

  // The invite's role: a quiet trigger reading the role, opening the five roles with the chosen one checked.
  const access = ui.roleMenu(dialog, 'Access');
  await expect(access).toHaveText('Can edit');
  await access.click();
  const menu = ui.openRoleMenu(dialog);
  await expect(menu.getByRole('menuitemradio'), 'every role, in order').toHaveText(['Can view', 'Can comment', 'Can suggest', 'Can edit', 'Owner']);
  await expect(menu.getByRole('menuitemradio', { checked: true }), 'the chosen role is checked').toHaveText('Can edit');
  const row = await menu.getByRole('menuitemradio').first().evaluate((el) => {
    const style = getComputedStyle(el);
    return { height: el.getBoundingClientRect().height, fontSize: style.fontSize };
  });
  expect(row, "Moss's 28 px menu row at 12 px").toEqual({ height: 28, fontSize: '12px' });
  // Typeahead, then Enter, picks a role; the menu closes and hands focus back to its trigger.
  await ada.page.keyboard.type('o');
  await expect(menu.getByRole('menuitemradio', { name: 'Owner', exact: true }), 'typing o reaches Owner').toHaveAttribute('data-highlighted', '');
  await ada.page.keyboard.press('Enter');
  await expect(menu).toHaveCount(0);
  await expect(access, 'Owner chosen').toHaveText('Owner');
  await expect(access, 'focus is back on the trigger').toBeFocused();
  // Escape closes the menu alone, never the dialog under it.
  await access.click();
  await expect(menu).toBeVisible();
  await ada.page.keyboard.press('Escape');
  await expect(menu).toHaveCount(0);
  await expect(dialog, 'one Escape closes one layer').toBeVisible();
  await ui.chooseRole(dialog, 'Access', 'Can view');

  // Actions are Moss's 24 px neutral text actions: no filled accent button.
  const create = dialog.getByRole('button', { name: 'Create invite link', exact: true });
  // At rest (the pointer away, its hover fill faded), an action is unfilled 12 px text in a 24 px box.
  const quiet = async (button: typeof create) => {
    await ada.page.mouse.move(1, 1);
    await button.blur();
    await ada.page.waitForTimeout(300);
    return button.evaluate((el) => {
      const style = getComputedStyle(el);
      return { height: el.getBoundingClientRect().height, fontSize: style.fontSize, filled: style.backgroundColor !== 'rgba(0, 0, 0, 0)' && style.backgroundColor !== 'transparent' };
    });
  };
  expect(await quiet(create), 'Create invite link is a quiet action').toEqual({ height: 24, fontSize: '12px', filled: false });
  await ui.shareInDialog(dialog, ben.email, 'Can view');
  await expect(dialog.getByRole('button', { name: 'Copy invite link', exact: true }), 'the completion offers the invite link').toBeVisible();
  await expect(ui.roleMenu(dialog, `Access for ${ben.email}`), "the invite's role is a menu too").toHaveText('Can view');

  // A link: its role, Copy and Revoke on the address's row.
  await ui.createLink(dialog, 'Can comment');
  const link = ui.linkRow(dialog, 'Can comment');
  const centre = async (locator: typeof create) => {
    const box = await locator.boundingBox();
    if (!box) throw new Error('not laid out');
    return Math.round(box.y + box.height / 2);
  };
  const field = await centre(ui.linkField(dialog, 'Can comment'));
  for (const name of ['Copy', 'Revoke']) {
    const button = link.getByRole('button', { name, exact: true });
    expect(Math.abs((await centre(button)) - field), `${name} sits on the link's row`).toBeLessThanOrEqual(2);
    expect(await quiet(button), `${name} is a quiet action`).toEqual({ height: 24, fontSize: '12px', filled: false });
  }
  expect(Math.abs((await centre(link.getByText('Can comment', { exact: true }))) - field), "the link's role sits on its row").toBeLessThanOrEqual(2);
  expect(await quiet(dialog.getByRole('button', { name: 'Create link', exact: true })), 'Create link is a quiet action').toEqual({ height: 24, fontSize: '12px', filled: false });

  // On a phone the row wraps inside the dialog: nothing overflows, Revoke stays reachable.
  await ada.page.setViewportSize({ width: 390, height: 844 });
  await expect.poll(() => dialog.evaluate((el) => {
    const body = el.querySelector('.overflow-y-auto') ?? el;
    return body.scrollWidth - body.clientWidth;
  }), 'no sideways overflow at 390 px').toBeLessThanOrEqual(0);
  const revoke = link.getByRole('button', { name: 'Revoke', exact: true });
  await revoke.scrollIntoViewIfNeeded();
  const [box, frame] = [await revoke.boundingBox(), await dialog.boundingBox()];
  expect(box && frame && box.x >= frame.x && box.x + box.width <= frame.x + frame.width, 'Revoke inside the dialog').toBe(true);
  await revoke.click();
  await expect(ui.linkField(dialog, 'Can comment'), 'Revoke still revokes').toHaveCount(0);
});

test('j08 inherited: a note\'s Share dialog names it and lists who reaches it from its folder and vault, and a note-only co-owner learns no place @p:ppl-2@2 @evidence', async ({ actors, stack }) => {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal);
  const headers = { origin: stack.baseUrl };
  // Declared setup over the API: a folder in Ada's vault holding a note, Ben at comment on the folder, Cy co-owner of
  // the vault, Dee owner of the note alone, and a view link to the folder.
  const { vault } = (await (await ada.context.request.get('/api/workspace')).json()) as { vault: { id: string } };
  const folderName = `Trip docs ${randomBytes(2).toString('hex')}`;
  const made = await ada.context.request.post('/api/folders', { headers, data: { name: folderName, parentId: vault.id } });
  expect(made.status(), 'declared setup: a folder').toBe(201);
  const folderId = ((await made.json()) as { folder: { id: string } }).folder.id;
  const note = await ada.context.request.post('/api/docs', { headers, data: { folderId, title: 'Packing list' } });
  expect(note.status(), 'declared setup: a note in the folder').toBe(201);
  const docId = ((await note.json()) as { doc: { id: string } }).doc.id;
  const [benPrincipal, cyPrincipal, deePrincipal] = [await actors.principal('ben'), await actors.principal('cy'), await actors.principal('dee')];
  await grant(ada, { folderId }, benPrincipal, 'commenter');
  await grant(ada, { folderId: vault.id }, cyPrincipal, 'owner');
  await grant(ada, { docId }, deePrincipal, 'owner');
  const linked = await ada.context.request.post(`/api/folders/${folderId}/links`, { headers, data: { role: 'viewer' } });
  expect(linked.status(), 'declared setup: a view link to the folder').toBe(201);
  const { token } = ((await linked.json()) as { link: { token: string } }).link;

  await ada.goto(`/d/${docId}`);
  await ui.waitOpen(ada, docId, 'live');
  const dialog = await ui.openShare(ada, docId);
  const firstLine = 'Note “Packing list”';
  // The shell's own description is screen-reader only; the first visible line is the body's.
  await expect(dialog.locator('p:not(.sr-only)').first(), 'the dialog names the note in its first line').toHaveText(firstLine);
  const fromFolder = dialog.getByRole('list', { name: `From folder “${folderName}”`, exact: true });
  await expect(fromFolder.getByRole('listitem').filter({ hasText: benPrincipal.name }), 'Ben, from the folder, at comment').toContainText('Can comment');
  const fromVault = dialog.getByRole('list', { name: 'From vault “Home”', exact: true });
  await expect(fromVault.getByRole('listitem').filter({ hasText: cyPrincipal.name }), 'Cy, from the vault, as owner').toContainText('Owner');
  await expect(fromFolder.getByRole('button', { name: /^Access for / }), 'inherited rows are read-only').toHaveCount(0);
  await expect(dialog.getByText(`Anyone with the link to folder “${folderName}” can view this note.`, { exact: true }), "the folder's link reaches the note")
    .toBeVisible();
  await expect(dialog.getByRole('textbox', { name: 'Can view link', exact: true }), 'no folder link address is shown').toHaveCount(0);
  await actors.checkpoint('inherited-listed');
  await dialog.getByRole('button', { name: `Manage folder “${folderName}”`, exact: true }).first().click();
  const folderDialog = ada.page.getByRole('dialog', { name: 'Share folder' });
  await expect(folderDialog, "Manage opens the folder's dialog").toBeVisible();
  await expect(folderDialog.getByRole('list', { name: 'From vault “Home”', exact: true }).getByRole('listitem').filter({ hasText: cyPrincipal.name }),
    'the folder dialog lists who reaches it from the vault').toContainText('Owner');
  await ada.page.keyboard.press('Escape');
  await expect(folderDialog).toBeHidden();

  // Dee owns the note but neither the folder nor the vault: people and roles, no place, no Manage, no link.
  const dee = await actors.open(deePrincipal, { path: `/d/${docId}` });
  await ui.waitOpen(dee, docId, 'live');
  const deeDialog = await ui.openShare(dee, docId);
  const above = deeDialog.getByRole('list', { name: 'From a folder above this note', exact: true });
  await expect(above.getByRole('listitem').filter({ hasText: benPrincipal.name })).toContainText('Can comment');
  await expect(above.getByRole('listitem').filter({ hasText: cyPrincipal.name })).toContainText('Owner');
  await expect(deeDialog, 'no folder or vault name').not.toContainText(folderName);
  await expect(deeDialog).not.toContainText('From vault');
  await expect(deeDialog.getByRole('button', { name: /^Manage/ }), 'nothing to manage').toHaveCount(0);
  await expect(deeDialog, 'no link line').not.toContainText('Anyone with the link to');
  for (const path of [`/api/docs/${docId}/members`, `/api/docs/${docId}/links`]) {
    const text = await (await dee.context.request.get(path)).text();
    for (const secret of [folderId, vault.id, folderName, benPrincipal.email, cyPrincipal.email, token]) expect(text, `${path} names no place above`).not.toContain(secret);
  }
  await dee.page.keyboard.press('Escape');

  // A viewer, a commenter or a link visitor learns nothing new.
  const ben = await actors.session(benPrincipal);
  const asMember = await ben.context.request.get(`/api/docs/${docId}/members`);
  expect(asMember.status()).toBe(200);
  expect(Object.keys((await asMember.json()) as object), 'a commenter gets the member list alone').toEqual(['members']);
  expect((await ben.context.request.get(`/api/docs/${docId}/links`)).status()).toBe(403);
  for (const path of [`/api/docs/${docId}/members?share=${token}`, `/api/docs/${docId}/links?share=${token}`]) {
    const asLink = await fetch(`${stack.baseUrl}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(15_000) });
    expect(asLink.status, `a link visitor gets nothing from ${path}`).toBe(404);
  }

  // Moved out of the folder, the folder's people and link no longer reach the note.
  const moved = await ada.context.request.patch(`/api/docs/${docId}`, { headers: { ...headers, 'content-type': 'application/json' }, data: { folderId: vault.id } });
  expect(moved.status(), 'the note moves to the top of the vault').toBe(200);
  const after = await ui.openShare(ada, docId);
  await expect(after.getByRole('list', { name: 'From vault “Home”', exact: true }).getByRole('listitem').filter({ hasText: cyPrincipal.name })).toContainText('Owner');
  await expect(after.getByRole('list', { name: `From folder “${folderName}”`, exact: true })).toHaveCount(0);
  await expect(after).not.toContainText(benPrincipal.name);
  await expect(after).not.toContainText('Anyone with the link to');
});

// T2.6: one capability helper gates every moss menu and control on the caller's role (A§8 capabilities).
const RANK_FIXTURE = 'Ranked paragraph.\n\n- [ ] ranked task\n\n```js\nconst ranked = 1;\n```\n\n<blockquote class="html-block">\n<p>ranked html</p>\n</blockquote>\n\nRanked end.';
const MUTATING = ['Rename', 'Duplicate', 'Trash', 'Pin', 'Unpin'];
const HTML_CONTROLS = 'button[aria-label="Edit HTML"], button[aria-label="Delete HTML block"], button[aria-label="Fullscreen"], button[aria-label="Delete"]';

async function rankedNote(ada: Actor, baseUrl: string): Promise<string> {
  const made = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { title: 'Ranked', markdown: RANK_FIXTURE } });
  expect(made.status(), 'declared setup: a note with a checklist, code and an HTML block').toBe(201);
  return ((await made.json()) as { doc: { id: string } }).doc.id;
}

const menuItems = (actor: Actor): Promise<string[]> =>
  actor.page.getByRole('menu').getByRole('menuitem').evaluateAll((items) => items.map((item) => item.textContent?.trim() ?? ''));

/** Every action the caller is offered on the note: its sidebar row's menu and the top bar's More actions, Share among them. */
async function offered(actor: Actor, docId: string): Promise<string[]> {
  await actor.page.locator(`[data-sidebar-row][data-doc-id="${docId}"]`).click({ button: 'right' });
  await expect(actor.page.getByRole('menuitem', { name: 'Copy Link', exact: true }), `${actor.label}: the row menu opens`).toBeVisible();
  const row = (await menuItems(actor)).map((item) => `row:${item}`);
  await actor.page.keyboard.press('Escape');
  await expect(actor.page.getByRole('menu')).toHaveCount(0);
  await ui.pane(actor, docId).getByRole('button', { name: 'More actions', exact: true }).click();
  await expect(actor.page.getByRole('menuitem', { name: 'Copy markdown', exact: true }), `${actor.label}: More actions opens`).toBeVisible();
  const more = (await menuItems(actor)).map((item) => `more:${item}`);
  await actor.page.keyboard.press('Escape');
  await expect(actor.page.getByRole('menu')).toHaveCount(0);
  // Share is a More actions entry (T9.30).
  const share = more.includes('more:Share…') ? ['share'] : [];
  return [...row, ...more, ...share].sort();
}

test('j08 ranks: menus grow with rank from viewer to owner, and only the owner trashes or shares @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await actors.session(await actors.principal('ada'));
  const docId = await rankedNote(ada, stack.baseUrl);
  const ranks = [['ben', 'viewer'], ['cy', 'commenter'], ['dee', 'editor']] as const;
  const members: Actor[] = [];
  for (const [label, role] of ranks) {
    const principal = await actors.principal(label);
    await grantDoc(ada, docId, principal, role);
    members.push(await actors.open(principal, { path: `/d/${docId}` }));
  }
  await ada.goto(`/d/${docId}`);
  const roles = [...ranks.map(([, role]) => role), 'owner'];
  const sets: string[][] = [];
  for (const [index, actor] of [...members, ada].entries()) {
    await expect(ui.pane(actor, docId), `${actor.label}: the pane goes live`).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
    await expect(ui.pane(actor, docId)).toHaveAttribute(ROLE_ATTR, roles[index]);
    sets.push(await offered(actor, docId));
  }
  const [viewer, commenter, editor, owner] = sets;
  for (let i = 1; i < sets.length; i += 1) {
    expect(sets[i], `${roles[i]} is offered everything ${roles[i - 1]} is`).toEqual(expect.arrayContaining(sets[i - 1]));
  }
  for (const below of [viewer, commenter]) {
    expect(below.filter((item) => ['row:Rename', 'row:Duplicate', 'row:Trash', 'more:Trash', 'share'].includes(item)), 'below editor: no edit or manage action').toEqual([]);
  }
  expect(editor, 'an editor renames and duplicates').toEqual(expect.arrayContaining(['row:Rename', 'row:Duplicate']));
  expect(editor.filter((item) => item.endsWith(':Trash') || item === 'share'), 'an editor neither trashes nor shares').toEqual([]);
  expect(owner, 'the owner trashes and shares').toEqual(expect.arrayContaining(['row:Trash', 'more:Trash', 'share']));
  await actors.requireDistinct(4);
});

/** Doc-sync frames that carry state (y-protocols sync step 2 or update) the page sends on its doc sockets. */
function writeFrames(actor: Actor): { count: () => number } {
  let writes = 0;
  actor.page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith(DOC_SOCKET_PATH)) return;
    socket.on('framesent', ({ payload }) => {
      if (typeof payload !== 'string' && payload[0] === 0 && (payload[1] === 1 || payload[1] === 2)) writes += 1;
    });
  });
  return { count: () => writes };
}

test('j08 read-only: a viewer\'s and a commenter\'s checkbox, slash and block controls are inert and send no frame @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await actors.session(await actors.principal('ada'));
  const docId = await rankedNote(ada, stack.baseUrl);
  const box = (actor: Actor) => ui.body(actor, docId).locator('li[role="checkbox"]').filter({ hasText: 'ranked task' });
  const html = (actor: Actor) => ui.body(actor, docId).locator('[data-block-decorator-key]').filter({ hasText: 'ranked html' });
  const slashOptions = (actor: Actor) => actor.page.locator('button[data-index]');
  const clickBox = async (actor: Actor) => {
    const at = await box(actor).boundingBox();
    if (!at) throw new Error(`${actor.label}: no checkbox`);
    await actor.page.mouse.click(at.x + 4, at.y + at.height / 2);
  };

  // Positive controls: the owner's hover finds the HTML block's controls; an editor's checkbox toggles and sends a
  // write, and its "/" opens the slash menu.
  await ada.goto(`/d/${docId}`);
  await expect(ui.pane(ada, docId)).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await html(ada).hover();
  await expect(ui.pane(ada, docId).locator(HTML_CONTROLS).first(), 'the owner is offered the HTML block controls').toBeAttached();
  const deePrincipal = await actors.principal('dee');
  await grantDoc(ada, docId, deePrincipal, 'editor');
  const dee = await actors.session(deePrincipal);
  const deeFrames = writeFrames(dee);
  await dee.goto(`/d/${docId}`);
  await ui.waitOpen(dee, docId, 'live');
  const deeBefore = deeFrames.count();
  await clickBox(dee);
  await expect(box(dee), 'an editor toggles the checkbox').toHaveAttribute('aria-checked', 'true');
  await expect.poll(() => deeFrames.count(), { message: 'and the toggle is a write' }).toBeGreaterThan(deeBefore);
  await expect(box(ada), 'which reaches the owner').toHaveAttribute('aria-checked', 'true', { timeout: LIVE_TIMEOUT });
  // Enter and Backspace act on Lexical's own selection, and Lexical takes a click's caret on the selectionchange after
  // it; until then its selection is still at the task the pointer left. So the caret is confirmed at the end of the
  // paragraph for Lexical as well before Enter. The browser-caret check stays but is not what prevents the split.
  const end = ui.body(dee, docId).locator('p').filter({ hasText: 'Ranked end.' });
  await expect(async () => {
    await end.click();
    await dee.page.keyboard.press('End');
    expect(await end.evaluate((p) => {
      const selection = getSelection();
      if (!selection?.isCollapsed || !selection.anchorNode || !p.contains(selection.anchorNode)) return false;
      const rest = document.createRange();
      rest.selectNodeContents(p);
      rest.setStart(selection.anchorNode, selection.anchorOffset);
      return rest.toString() === '';
    })).toBe(true);
    expect(await ui.body(dee, docId).evaluate((element) => {
      const state = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor.getEditorState();
      const anchor = (state._selection as { anchor?: { key: string; offset: number; type: string } } | null)?.anchor;
      return state.read(() => {
        const node = anchor && state._nodeMap.get(anchor.key) as unknown as { getTextContent(): string; getChildrenSize?(): number } | undefined;
        if (!anchor || !node) return 'no selection';
        const size = anchor.type === 'element' ? node.getChildrenSize?.() : node.getTextContent().length;
        return `${node.getTextContent()}@${anchor.offset === size ? 'end' : anchor.offset}`;
      });
    })).toBe('Ranked end.@end');
  }, 'the editor\'s caret sits at the end of "Ranked end."').toPass({ timeout: LIVE_TIMEOUT });
  await dee.page.keyboard.press('Enter');
  await dee.page.keyboard.type('/');
  await expect(slashOptions(dee).first(), 'an editor\'s "/" opens the slash menu').toBeVisible();
  await dee.page.keyboard.press('Escape');
  await dee.page.keyboard.press('Backspace');
  await dee.page.keyboard.press('Backspace');
  await expect(box(dee), 'the editor\'s keys left the check item as it was').toHaveAttribute('aria-checked', 'true');
  await expect(ui.pane(dee, docId)).toHaveAttribute(SYNC_UNACKED_ATTR, '0', { timeout: LIVE_TIMEOUT });
  await expect.poll(() => ui.fieldText(ada, docId, 'body'), { timeout: LIVE_TIMEOUT }).toBe(await ui.fieldText(dee, docId, 'body'));
  const settled = await ui.fieldText(ada, docId, 'body');

  for (const [label, role] of [['ben', 'viewer'], ['cy', 'commenter']] as const) {
    const principal = await actors.principal(label);
    await grantDoc(ada, docId, principal, role);
    const reader = await actors.session(principal);
    const frames = writeFrames(reader);
    await reader.goto(`/d/${docId}`);
    await ui.waitOpen(reader, docId, 'readonly');
    await expect(ui.pane(reader, docId)).toHaveAttribute(ROLE_ATTR, role);
    await expect.poll(() => ui.fieldText(reader, docId, 'body'), { timeout: LIVE_TIMEOUT }).toBe(settled);
    const before = frames.count();

    await clickBox(reader);
    await ui.body(reader, docId).locator('p').filter({ hasText: 'Ranked paragraph.' }).click();
    await reader.page.keyboard.press('End');
    await reader.page.keyboard.press('Enter');
    await reader.page.keyboard.type('/');
    await html(reader).hover();
    await reader.page.waitForTimeout(500); // a slash menu or block header would render well inside this
    await expect(box(reader), `${role}: the checkbox does not toggle`).toHaveAttribute('aria-checked', 'true');
    await expect(slashOptions(reader), `${role}: "/" opens no slash menu`).toHaveCount(0);
    await expect(ui.pane(reader, docId).locator(HTML_CONTROLS), `${role}: the HTML block offers no Edit, Fullscreen or Delete`).toHaveCount(0);
    await reader.page.keyboard.press('Escape');
    await reader.page.waitForTimeout(1_000);
    expect(frames.count() - before, `${role}: no write frame leaves the page`).toBe(0);
    expect(await ui.fieldText(ada, docId, 'body'), `${role}: the owner's note is unchanged`).toBe(settled);
  }
  await actors.requireDistinct(4);
});

test('j08 unknown role: a role the client does not know gets no actions @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await actors.session(await actors.principal('ada'));
  const docId = await rankedNote(ada, stack.baseUrl);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, docId, benPrincipal, 'editor');
  const ben = await actors.session(benPrincipal);
  // Every role the server names becomes one this client has never heard of: the listing's, and the note's own read
  // (GET /api/docs/:id), which the tab also remembers: its real role, answered after the listing, is the likely way
  // the row menu offered an editor's actions in WebKit (runs 38060395030, 38278446839, 38283893079).
  const unknownRole = async (route: Route) => {
    try {
      const response = await route.fetch();
      await route.fulfill({ response, body: (await response.text()).replace(/"role":"[a-z]+"/g, '"role":"superuser"') });
    } catch {
      // The page gave up on the request (a superseded read); nothing reaches it to rewrite.
    }
  };
  await ben.page.route('**/api/workspace**', unknownRole);
  await ben.page.route(`**/api/docs/${docId}`, unknownRole);
  await ben.goto('/');
  await ben.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });
  const row = ben.page.locator(`[data-sidebar-row][data-doc-id="${docId}"]`);
  await expect(row, 'the note is listed').toBeVisible({ timeout: LIVE_TIMEOUT });
  await row.click({ button: 'right' });
  await expect(ben.page.getByRole('menuitem', { name: 'Copy Link', exact: true }), 'the row menu opens').toBeVisible();
  expect((await menuItems(ben)).filter((item) => MUTATING.includes(item)), 'no action on an unknown role').toEqual([]);
  await ben.page.keyboard.press('Escape');
  await expect(ben.page.getByRole(ui.NEW_NOTE.role, { name: ui.NEW_NOTE.name }), 'no "+ Note" in a vault at an unknown role').toHaveCount(0);
  await actors.requireDistinct(2);
  // A listing still in flight when the context closes must not fail the next test.
  await ben.page.unrouteAll({ behavior: 'ignoreErrors' });
});

// T3.B17: a read-only body's tabs and callouts. No gap or tab-resize control takes focus, by Tab, click or script, and
// nothing a reader does writes; switching tabs, by click or by the tablist's keys, is navigation and still works, also
// for an editor demoted live. Suggester is not grantable until M5 (SHARE_ROLES), so viewer and commenter stand in.
const BLOCKS_FIXTURE = readFileSync(new URL('../fixtures/read-only-blocks.md', import.meta.url), 'utf8');
const CONTROLS = '[data-block-gap-cursor], [data-tab-resize-handle]';

async function probeReadOnlyBlocks(actors: Actors, reader: Actor, docId: string, frames: { count: () => number }, ada: Actor): Promise<void> {
  const label = reader.label;
  const body = ui.body(reader, docId);
  const tab = (name: string) => body.locator('[role="tab"]', { hasText: name });
  await expect(body.locator('[role="tab"]'), `${label}: the tab bar shows`).toHaveText(['First tab', 'Second tab', 'Third tab']);
  await expect(body.getByText('A callout to read.'), `${label}: the callout shows`).toBeVisible();
  expect(await body.locator('[data-block-gap-cursor]').count(), `${label}: the tabs and the callout carry gap controls (positive control)`).toBeGreaterThan(0);
  await expect(body.locator('[data-tab-resize-handle]'), `${label}: and resize handles`).toHaveCount(2);
  const settled = await ui.fieldText(ada, docId, 'body');
  const before = frames.count();

  // Script focus, a click and Tab never land on a gap or resize control.
  const focused = await body.evaluate((root, selector) => [...root.querySelectorAll<HTMLElement>(selector)].flatMap((el) => {
    el.focus();
    return document.activeElement === el ? [el.getAttribute('aria-label') ?? el.tagName] : [];
  }), CONTROLS);
  expect(focused, `${label}: no gap or resize control takes focus from script`).toEqual([]);
  const handles = await body.locator('[data-tab-resize-handle]').evaluateAll((els) => els.map((el) => {
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }));
  await reader.page.mouse.click(handles[0].x, handles[0].y);
  const onControl = () => reader.page.evaluate((selector) => (document.activeElement?.closest(selector) ? document.activeElement.outerHTML.slice(0, 80) : null), CONTROLS);
  expect(await onControl(), `${label}: a click on a resize handle focuses nothing`).toBeNull();

  // Tabs switch by click and by the tablist's keys, and focus follows the tab.
  // Forced: a read-only body is aria-disabled, which Playwright reads as a disabled tab; a person's click works.
  await tab('Second tab').click({ force: true });
  await expect(tab('Second tab'), `${label}: a click switches tabs`).toHaveAttribute('aria-selected', 'true');
  await expect(body.getByText('Second panel text.')).toBeVisible();
  await tab('Second tab').focus();
  await reader.page.keyboard.press('ArrowRight');
  await expect(tab('Third tab'), `${label}: ArrowRight switches to the next tab`).toHaveAttribute('aria-selected', 'true');
  await expect(tab('Third tab'), `${label}: and focus follows`).toBeFocused();
  await expect(body.getByText('Third panel text.')).toBeVisible();
  await reader.page.keyboard.press('ArrowLeft');
  await expect(tab('Second tab'), `${label}: ArrowLeft switches back`).toHaveAttribute('aria-selected', 'true');
  await expect(tab('Second tab')).toBeFocused();
  // Invariant 9 with focus on a tab: the one control a read-only body keeps.
  await actors.checkpoint(`read-only-tabs-${label}`);
  await reader.page.keyboard.press('Tab');
  expect(await onControl(), `${label}: Tab from the tab skips every gap and resize control`).toBeNull();
  await reader.page.keyboard.press('Shift+Tab');
  expect(await onControl(), `${label}: and so does Shift+Tab`).toBeNull();

  await reader.page.waitForTimeout(1_000);
  expect(frames.count() - before, `${label}: no write frame leaves the page`).toBe(0);
  expect(await ui.fieldText(ada, docId, 'body'), `${label}: the owner's note is unchanged`).toBe(settled);
}

test('j08 read-only: tabs and callouts offer a reader no focusable control and no write, and tabs still switch by click and keys, also after a live demotion @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await actors.session(await actors.principal('ada'));
  const made = await ada.context.request.post('/api/docs', { headers: { origin: stack.baseUrl }, data: { title: 'Blocks', markdown: BLOCKS_FIXTURE } });
  expect(made.status(), 'declared setup: a note with tabs and a callout').toBe(201);
  const docId = ((await made.json()) as { doc: { id: string } }).doc.id;
  await ada.goto(`/d/${docId}`);
  await ui.waitOpen(ada, docId, 'live');

  for (const [label, role] of [['ben', 'viewer'], ['cy', 'commenter']] as const) {
    const principal = await actors.principal(label);
    await grantDoc(ada, docId, principal, role);
    const reader = await actors.session(principal);
    const frames = writeFrames(reader);
    await reader.goto(`/d/${docId}`);
    await ui.waitOpen(reader, docId, 'readonly');
    await expect(ui.pane(reader, docId)).toHaveAttribute(ROLE_ATTR, role);
    await probeReadOnlyBlocks(actors, reader, docId, frames, ada);
  }

  // Dee edits live, then Ada lowers her to view: the same body turns read-only in place.
  const deePrincipal = await actors.principal('dee');
  await grantDoc(ada, docId, deePrincipal, 'editor');
  const dee = await actors.session(deePrincipal);
  const frames = writeFrames(dee);
  await dee.goto(`/d/${docId}`);
  await ui.waitOpen(dee, docId, 'live');
  await expect(ui.body(dee, docId).locator('[data-tab-resize-handle][tabindex="0"]'), 'an editor resizes tabs (positive control)').toHaveCount(2);
  dee.expectReconnects(1, docId);
  const lowered = await ada.context.request.patch(`/api/docs/${docId}/members`,
    { headers: { origin: stack.baseUrl }, data: { principalId: dee.principal!.id, role: 'viewer' } });
  expect(lowered.status(), 'the demotion is saved').toBe(200);
  await ui.waitOpen(dee, docId, 'readonly');
  // The pushed listing can turn the body read-only on the closed session before the declared reconnect opens; that
  // socket's sync handshake is not a write of hers, so the probe starts on the new session.
  await expect.poll(() => ui.socketsFor(dee, docId).length, { message: 'dee: the declared reconnect opens' }).toBe(2);
  await ui.waitOpen(dee, docId, 'readonly');
  await expect(ui.pane(dee, docId)).toHaveAttribute(ROLE_ATTR, 'viewer');
  await probeReadOnlyBlocks(actors, dee, docId, frames, ada);
  await actors.requireDistinct(4);
});

// T9.10: a reader sees their access in Moss's bottom band, and a key typed into a note they cannot edit says why, once
// per notice. Space, the arrows and Cmd/Ctrl+C are a reader's own keys and say nothing.
test('j08 access band: a viewer and a commenter see their access, refused typing says why, and a suggester is told who renames @p:ppl-2@2 @evidence', async ({ actors }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const readers = [
    ['ben', 'viewer', 'View only', "You can view this note, but you can't edit it."],
    ['cy', 'commenter', 'Comment only', "You can comment on this note, but you can't edit it."],
  ] as const;
  for (const [label, role, band, refused] of readers) {
    const principal = await actors.principal(label);
    await grantDoc(ada, docId, principal, role);
    const reader = await actors.open(principal, { path: `/d/${docId}` });
    await ui.waitOpen(reader, docId, 'readonly');
    await expect(ui.pane(reader, docId)).toHaveAttribute(ROLE_ATTR, role);
    const roleBand = ui.pane(reader, docId).locator(`[${ROLE_BAND_ATTR}]`);
    await expect(roleBand, `${role}: the band says so when the note opens`).toHaveText(band, { timeout: LIVE_TIMEOUT });
    await expect(roleBand).toBeVisible();
    const refusal = ui.pane(reader, docId).locator(`[${INPUT_REFUSAL_ATTR}]`);
    await ui.body(reader, docId).locator('p').filter({ hasText: TEXT }).click({ force: true });
    for (const key of ['Space', 'ArrowDown', 'ArrowUp', 'ControlOrMeta+c', 'Tab']) await reader.page.keyboard.press(key);
    await ui.body(reader, docId).locator('p').filter({ hasText: TEXT }).click({ force: true });
    await reader.page.waitForTimeout(500);
    await expect(refusal, `${role}: Space, arrows and Cmd+C say nothing`).toHaveText('');
    await reader.page.keyboard.type('x');
    await expect(refusal, `${role}: the first key typed says why`).toHaveText(refused);
    await reader.page.keyboard.press('Enter');
    await expect(refusal, `${role}: once while it shows`).toHaveText(refused);
    await expect(refusal, `${role}: the notice clears`).toHaveText('', { timeout: 6_000 });
    await ui.title(reader, docId).click({ force: true });
    await reader.page.keyboard.press('Backspace');
    await expect(refusal, `${role}: a key aimed at the title says why too`).toHaveText(refused);
    await expect(roleBand, `${role}: the band stays`).toHaveText(band);
    await actors.checkpoint(`access-band-${role}`);
    expect(await ui.fieldText(ada, docId, 'body'), `${role}: the owner's note is unchanged`).toBe(TEXT);
  }

  const deePrincipal = await actors.principal('dee');
  await grantDoc(ada, docId, deePrincipal, 'suggester');
  const dee = await actors.open(deePrincipal, { path: `/d/${docId}` });
  await ui.waitOpen(dee, docId, 'live');
  await expect(ui.pane(dee, docId).locator(`[${ROLE_BAND_ATTR}]`), 'a suggester gets no band').toHaveCount(0);
  await ui.title(dee, docId).click({ force: true });
  await dee.page.keyboard.type('x');
  await expect(ui.pane(dee, docId).locator(`[${INPUT_REFUSAL_ATTR}]`), 'a suggester typing in the title is told who renames').toHaveText('Only an editor can rename this note.');
  await actors.requireDistinct(4);
});

// T9.12: a raise reaches the open note without a reload. Viewer to commenter changes only what the band and the pill
// say; commenter to suggester reconnects at the new role and opens Suggest.
test('j08 raise: Cy at view is raised to comment, then to suggest, and the open note follows each without a reload @p:ppl-2@2 @evidence', async ({ actors, stack }) => {
  const ada = await openShell(actors, 'ada');
  const docId = await noteWithText(ada);
  const cyPrincipal = await actors.principal('cy');
  await grantDoc(ada, docId, cyPrincipal, 'viewer');
  const cy = await actors.open(cyPrincipal, { path: `/d/${docId}` });
  await ui.waitOpen(cy, docId, 'readonly');
  await actors.requireDistinct(2);
  // Only the raise to suggest needs a socket at the new role.
  cy.expectReconnects(1, docId);
  const band = ui.pane(cy, docId).locator(`[${ROLE_BAND_ATTR}]`);
  const pill = cy.page.locator(`[${ACTION_FEEDBACK_ATTR}]`);
  await expect(band).toHaveText('View only');
  const raise = async (role: string) => {
    const response = await ada.context.request.patch(`/api/docs/${docId}/members`,
      { headers: { origin: stack.baseUrl }, data: { principalId: cyPrincipal.id!, role } });
    expect(response.status(), `the raise to ${role} is saved`).toBe(200);
  };

  await raise('commenter');
  await expect(pill, 'the pill says what changed').toHaveText('You can now comment on this note.', { timeout: 2_000 });
  await expect(band, 'the band follows the role').toHaveText('Comment only');
  await expect(ui.pane(cy, docId)).toHaveAttribute(ROLE_ATTR, 'commenter');
  await expect(ui.body(cy, docId)).toHaveAttribute(BODY_BINDING_ATTR, 'readonly');
  await actors.checkpoint('raised-to-comment');
  await expect(pill).toHaveCount(0, { timeout: LIVE_TIMEOUT });

  await raise('suggester');
  await expect(cy.page.locator(`[${SUGGEST_CHIP_ATTR}]`), 'the chip says Suggesting').toHaveText('Suggesting', { timeout: 2_000 });
  await expect(pill).toHaveText('You can now suggest changes to this note.', { timeout: 2_000 });
  await expect(ui.pane(cy, docId)).toHaveAttribute(EDIT_MODE_ATTR, 'suggest');
  await expect(ui.body(cy, docId), 'and takes typing as suggestions').toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: 2_000 });
  await expect(band, 'the band goes').toHaveCount(0);
  await actors.checkpoint('raised-to-suggest');
  await ui.body(cy, docId).click();
  await cy.page.keyboard.press('ControlOrMeta+End');
  await cy.page.keyboard.type(' proposed');
  await expect.poll(() => ui.pane(cy, docId).getAttribute(SUGGEST_SENT_ATTR), { message: 'a suggestion is sent', timeout: LIVE_TIMEOUT }).not.toBe('0');
  expect(await ui.fieldText(ada, docId, 'body'), "the owner's text is unchanged").toBe(TEXT);
});

/** The topmost line of text the person sees in `dialog`, read from its block. */
const firstVisibleLine = (dialog: Locator): Promise<string> => dialog.evaluate((root) => {
  const shown = (el: Element) => {
    const box = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return box.width > 2 && box.height > 2 && style.visibility !== 'hidden' && style.clip !== 'rect(0px, 0px, 0px, 0px)' && !el.closest('.sr-only');
  };
  const texts = [...root.querySelectorAll('*')].filter((el) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim()) && shown(el));
  texts.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top || a.getBoundingClientRect().left - b.getBoundingClientRect().left);
  const top = texts[0];
  return (top?.closest('p, h1, h2, h3') ?? top)?.textContent?.replace(/\s+/g, ' ').trim() ?? '';
});

/** The named line stays on screen inside the dialog with its list scrolled to the end. */
async function nameStaysWhileScrolling(dialog: Locator, line: string): Promise<void> {
  const scrolled = await dialog.evaluate((root) => {
    const scroller = [...root.querySelectorAll<HTMLElement>('*')].find((el) => el.scrollHeight > el.clientHeight + 4 && /(auto|scroll)/.test(getComputedStyle(el).overflowY));
    if (!scroller) return false;
    scroller.scrollTop = scroller.scrollHeight;
    return true;
  });
  expect(scrolled, `declared setup: the list of ${line} is long enough to scroll`).toBe(true);
  const name = dialog.locator('p:not(.sr-only)').filter({ hasText: line }).first();
  await expect.poll(() => name.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + Math.min(box.width / 2, 20), box.top + box.height / 2);
    return hit !== null && el.contains(hit);
  }), { message: `${line} stays visible while the list scrolls` }).toBe(true);
}

/** The named line sits in the dialog's fixed header, outside anything that scrolls. */
async function nameOutsideScroll(dialog: Locator, line: string): Promise<void> {
  const name = dialog.locator('p:not(.sr-only)').filter({ hasText: line }).first();
  expect(await name.evaluate((el) => {
    for (let at = el.parentElement; at; at = at.parentElement) if (/(auto|scroll)/.test(getComputedStyle(at).overflowY)) return false;
    return true;
  }), `${line} is in the fixed header`).toBe(true);
}

test('j08 compact: Share names the note, folder or vault in its first visible line, kept while the list scrolls, and every role reads the product\'s role words (T9.46) @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await openShell(actors, 'ada');
  actors.solo('one owner reads her own Share dialogs; the invited addresses have no account');
  const headers = { origin: stack.baseUrl };
  const { vault } = (await (await ada.context.request.get('/api/workspace')).json()) as { vault: { id: string } };
  const folderName = `Trip docs ${randomBytes(2).toString('hex')}`;
  const made = await ada.context.request.post('/api/folders', { headers, data: { name: folderName, parentId: vault.id } });
  expect(made.status(), 'declared setup: a folder').toBe(201);
  const folderId = ((await made.json()) as { folder: { id: string } }).folder.id;
  const note = await ada.context.request.post('/api/docs', { headers, data: { folderId, title: 'Packing list' } });
  expect(note.status(), 'declared setup: a note in it').toBe(201);
  const docId = ((await note.json()) as { doc: { id: string } }).doc.id;
  // Declared setup: enough pending invites on each place that the list scrolls (an owner makes 20 shares an hour).
  for (const path of [`/api/docs/${docId}`, `/api/folders/${folderId}`, `/api/folders/${vault.id}`]) {
    for (let i = 0; i < 6; i += 1) {
      const invited = await ada.context.request.post(`${path}/members`, { headers: { ...headers, 'content-type': 'application/json' }, data: { email: `guest${i}-${randomBytes(2).toString('hex')}@example.invalid`, role: 'viewer' } });
      expect(invited.ok(), 'declared setup: an invite').toBe(true);
    }
  }
  await ada.page.setViewportSize({ width: 1440, height: 360 });
  await ada.page.reload();
  await ada.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: 30_000 });

  // The product's decided role words (T9.46): Notion's quiet "Can …" set, since a suggester has no plain noun.
  const WORDS = ['Can view', 'Can comment', 'Can suggest', 'Can edit', 'Owner'];
  const rolesRead = async (dialog: Locator) => {
    const triggers = dialog.getByRole('button', { name: /^(Access|Link access|Access for .+)$/ });
    for (const text of await triggers.allInnerTexts()) expect(WORDS, `a role trigger reads "${text.trim()}"`).toContain(text.trim());
    await triggers.first().click();
    // A mouse press opens the menu on the next frame; an Escape before it closes the dialog instead.
    const menu = ui.openRoleMenu(dialog);
    await expect(menu, 'the role menu opens').toBeVisible();
    await expect(menu.getByRole('menuitemradio'), 'the role menu reads the product’s role words').toHaveText(WORDS);
    await ada.page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await expect(dialog, 'Escape closed the menu alone').toBeVisible();
  };

  await ada.goto(`/d/${docId}`);
  await ui.waitOpen(ada, docId, 'live');
  const noteDialog = await ui.openShare(ada, docId);
  await expect.poll(() => firstVisibleLine(noteDialog), { message: 'the first visible line names the note' }).toBe('Note “Packing list”');
  await expect(ui.pendingInvites(noteDialog), 'declared setup: the invites are listed').toHaveCount(6);
  await rolesRead(noteDialog);
  await nameStaysWhileScrolling(noteDialog, 'Packing list');
  await ada.page.keyboard.press('Escape');
  await expect(noteDialog).toBeHidden();

  await ui.folderRow(ada, folderName).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Share…', exact: true }).click();
  const folderDialog = ada.page.getByRole('dialog', { name: 'Share folder' });
  await expect(folderDialog).toBeVisible();
  await expect.poll(() => firstVisibleLine(folderDialog), { message: 'the first visible line names the folder' }).toBe(`Folder “${folderName}”`);
  await nameOutsideScroll(folderDialog, folderName);
  await ada.page.keyboard.press('Escape');
  await expect(folderDialog).toBeHidden();

  await (await ui.openVaultSettings(ada.page)).getByRole('button', { name: 'Share vault…', exact: true }).click();
  const vaultDialog = ada.page.getByRole('dialog', { name: 'Share vault' });
  await expect(vaultDialog).toBeVisible();
  await expect.poll(() => firstVisibleLine(vaultDialog), { message: 'the first visible line names the vault' }).toBe('Vault “Home”');
  await nameOutsideScroll(vaultDialog, 'Home');
  await ada.page.keyboard.press('Escape');
});

test('j08 compact: Share names a note from its first frame, while its lists load and when one fails; an untitled note reads "Note" alone (T9.50b) @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await openShell(actors, 'ada');
  actors.solo('one owner reads her own Share dialogs');
  const made = async (data: { title?: string }) => {
    const note = await ada.context.request.post('/api/docs', { headers: { origin: stack.baseUrl }, data });
    expect(note.status(), 'declared setup: a note').toBe(201);
    return ((await note.json()) as { doc: { id: string } }).doc.id;
  };
  const titled = await made({ title: 'Packing list' });
  const untitled = await made({});
  const header = (dialog: Locator) => dialog.locator('p:not(.sr-only)').first();
  /** Opens Share on `docId` with its three reads (members, links, invites) held unanswered; `release` answers them. */
  const openHeld = async (docId: string) => {
    const held: Route[] = [];
    let holding = true;
    for (const list of ['members', 'links', 'invites']) {
      await ada.page.route(`**/api/docs/${docId}/${list}`, async (route) => {
        if (holding && route.request().method() === 'GET') held.push(route);
        else await route.fallback();
      });
    }
    const dialog = await ui.openShare(ada, docId);
    await expect.poll(() => held.length, { message: 'the three reads are held' }).toBe(3);
    const release = async (answer: (route: Route) => Promise<void>) => {
      holding = false;
      for (const route of held) await answer(route);
    };
    return { dialog, release };
  };

  await ada.goto(`/d/${titled}`);
  await ui.waitOpen(ada, titled, 'live');
  const named = await openHeld(titled);
  await expect(header(named.dialog), 'the note is named while its lists load').toHaveText('Note “Packing list”');
  ada.expectHttp(403, `/api/docs/${titled}/links`);
  await named.release((route) => (route.request().url().endsWith('/links')
    ? route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'forbidden' }) })
    : route.fallback()));
  await expect(named.dialog.getByText('Couldn’t load who has access. Close and open Share to try again.', { exact: true }), 'the load sentence shows')
    .toBeVisible();
  await expect(header(named.dialog), 'a failed read keeps the name').toHaveText('Note “Packing list”');
  await ada.page.keyboard.press('Escape');
  await expect(named.dialog).toBeHidden();

  await ada.goto(`/d/${untitled}`);
  await ui.waitOpen(ada, untitled, 'live');
  const plain = await openHeld(untitled);
  await expect(header(plain.dialog), 'an untitled note reads "Note" alone').toHaveText('Note');
  await plain.release((route) => route.fallback());
  await expect(plain.dialog.getByRole('list', { name: 'People with access' }), 'its lists load once answered').toBeVisible();
  await expect(header(plain.dialog), 'still "Note" alone').toHaveText('Note');
  await ada.page.keyboard.press('Escape');
  await expect(plain.dialog).toBeHidden();
});

test('j08 compact: Share reopened on a note names it as it is now, after a rename while its lists load and when one fails, and once an untitled note has a title (T9.50b) @p:ppl-2@2', async ({ actors, stack }) => {
  const ada = await openShell(actors, 'ada');
  actors.solo('one owner reads her own Share dialogs');
  const made = async (data: { title?: string }) => {
    const note = await ada.context.request.post('/api/docs', { headers: { origin: stack.baseUrl }, data });
    expect(note.status(), 'declared setup: a note').toBe(201);
    return ((await note.json()) as { doc: { id: string } }).doc.id;
  };
  const header = (dialog: Locator) => dialog.locator('p:not(.sr-only)').first();
  /** Opens Share, lets its reads answer, then closes it. */
  const openAndClose = async (docId: string, line: string) => {
    const dialog = await ui.openShare(ada, docId);
    await expect(dialog.getByRole('list', { name: 'People with access' }), 'its lists load').toBeVisible();
    await expect(header(dialog)).toHaveText(line);
    await ada.page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
  };
  /** Types `name` over the note's title, as a person does, and waits until the window's tab shows it. */
  const retitle = async (docId: string, name: string) => {
    await ui.title(ada, docId).click();
    await ada.page.keyboard.press(process.platform === 'darwin' ? 'Meta+A' : 'Control+A');
    await ada.page.keyboard.type(name);
    ada.typed({ docId, field: 'title', text: name, ordered: true });
    await ui.waitAcked(ada, docId);
    await expect(ada.page, 'the window shows the new title').toHaveTitle(new RegExp(`^${name} — `));
  };
  /** Reopens Share on `docId` with its three reads (members, links, invites) held unanswered; `release` answers them. */
  const reopenHeld = async (docId: string) => {
    const held: Route[] = [];
    let holding = true;
    for (const list of ['members', 'links', 'invites']) {
      await ada.page.route(`**/api/docs/${docId}/${list}`, async (route) => {
        if (holding && route.request().method() === 'GET') held.push(route);
        else await route.fallback();
      });
    }
    const dialog = await ui.openShare(ada, docId);
    await expect.poll(() => held.length, { message: 'the three reads are held' }).toBe(3);
    const release = async (answer: (route: Route) => Promise<void>) => {
      holding = false;
      for (const route of held) await answer(route);
    };
    return { dialog, release };
  };

  const titled = await made({ title: 'Packing list' });
  await ada.goto(`/d/${titled}`);
  await ui.waitOpen(ada, titled, 'live');
  await openAndClose(titled, 'Note “Packing list”');
  await retitle(titled, 'Packing list for June');
  const renamed = await reopenHeld(titled);
  await expect(header(renamed.dialog), 'the reopened dialog names the new title while its lists load').toHaveText('Note “Packing list for June”');
  ada.expectHttp(403, `/api/docs/${titled}/links`);
  await renamed.release((route) => (route.request().url().endsWith('/links')
    ? route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ error: 'forbidden' }) })
    : route.fallback()));
  await expect(renamed.dialog.getByText('Couldn’t load who has access. Close and open Share to try again.', { exact: true }), 'the load sentence shows')
    .toBeVisible();
  await expect(header(renamed.dialog), 'a failed read keeps the new title').toHaveText('Note “Packing list for June”');
  await ada.page.keyboard.press('Escape');
  await expect(renamed.dialog).toBeHidden();

  const untitled = await made({});
  await ada.goto(`/d/${untitled}`);
  await ui.waitOpen(ada, untitled, 'live');
  await openAndClose(untitled, 'Note');
  await retitle(untitled, 'Day trip');
  const named = await reopenHeld(untitled);
  await expect(header(named.dialog), 'the reopened dialog names the title the note has now').toHaveText('Note “Day trip”');
  await named.release((route) => route.fallback());
  await expect(named.dialog.getByRole('list', { name: 'People with access' }), 'its lists load once answered').toBeVisible();
  await ada.page.keyboard.press('Escape');
  await expect(named.dialog).toBeHidden();
});
