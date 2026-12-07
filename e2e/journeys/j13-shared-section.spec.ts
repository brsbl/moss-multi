// j13-shared-section (T9.97; A§11): what was shared with you has a section of its own in the notes panel. Ben shares a
// note and a folder with Ada; they are listed under a "Shared" header, drawn and behaving as Moss's Pinned section,
// and not in her own vault's tree. The header collapses for the session; pinning a shared note moves it to Pinned and
// back; an invite followed in her open tab lands under Shared, a rename follows live and a removal takes the row and,
// with the last row, the section away. A note opened by its address is the active row under Shared; in a vault shared
// with her the section still lists what was shared directly, and the vault is never a row. A share link's own listing
// has no section. At phone width the section is in the overlaid notes panel.
//
// Grants are declared setup through the members API (sharing is not this journey's promise), except where the leg
// follows an invite link.
import type { Locator } from '@playwright/test';
import type { Actor, Actors, Viewport } from '../lib/actors.ts';
import {
  ACTIVE_ATTR, APP_STATE_ATTR, DOC_ID_ATTR, ROLE_ATTR, SIDEBAR_ROW_ATTR, SIDEBAR_SECTION_ATTR,
} from '../lib/contract.ts';
import { grant, grantDoc } from '../lib/grants.ts';
import type { Principal } from '../lib/principals.ts';
import { layoutFit, unreachableControls } from '../lib/reach.js';
import { expect, test, ui } from '../lib/test.ts';

const BOOT_TIMEOUT = 30_000;
/** BUILDPLAN T2.1: a peer's workspace change reaches an open sidebar within 5 s. */
const PEER_SIDEBAR_MS = 5_000;
const PHONE: Viewport = { width: 390, height: 844, mobile: true };
/** The notes panel while it overlays the note (below 640 px). */
const PANEL = '[data-overlay-surface]';
const SECTION = `[${SIDEBAR_SECTION_ATTR}="shared"]`;
/**
 * Ada's rows in leg 3's page with nothing shared, recorded on the build without the section (m3 277d96f0 and
 * m9 a779c853, the same in Chromium and WebKit at 1440 x 1000).
 */
const WITHOUT_SECTION = {
  recipes: { x: 12, y: 118, width: 235, height: 25 },
  groceries: { x: 12, y: 145, width: 235, height: 43 },
};

type Where = 'shared' | 'pinned' | 'tree';
type Target = { docId: string } | { folder: string };

const section = (actor: Actor): Locator => actor.page.locator(SECTION);
const sharedHeader = (actor: Actor): Locator => actor.page.getByRole('button', { name: /^Shared section, / });
const pinnedHeader = (actor: Actor): Locator => actor.page.getByRole('button', { name: /^Pinned section, / });
const noteRow = (actor: Actor, docId: string): Locator => actor.page.locator(`[${SIDEBAR_ROW_ATTR}][${DOC_ID_ATTR}="${docId}"]`);
/** "+ Note"'s hint names where a new note lands (T9.31). */
async function expectNewNoteIn(actor: Actor, vault: string, message: string): Promise<void> {
  await actor.page.getByRole('button', { name: 'Create new note', exact: true }).hover();
  await expect(actor.page.getByRole('tooltip').filter({ hasText: `New note in ${vault}` }), message).toBeVisible();
  await actor.page.mouse.move(0, 0);
  await expect(actor.page.getByRole('tooltip')).toHaveCount(0);
}

/** Every history write of the page, recorded before the app loads (T9.53). */
function recordHistory(): void {
  const record = { loaded: window.history.length, writes: [] as string[] };
  (window as unknown as { __t997?: typeof record }).__t997 = record;
  for (const kind of ['pushState', 'replaceState'] as const) {
    const original = History.prototype[kind];
    History.prototype[kind] = function (this: History, data: unknown, unused: string, url?: string | URL | null): void {
      if (url != null) record.writes.push(`${kind} ${new URL(String(url), window.location.href).pathname}`);
      original.call(this, data, unused, url);
    };
  }
}

/** Where each rendered row of a note or folder sits: under Shared, under Pinned, or in the vault's tree. */
async function placesOf(actor: Actor, target: Target): Promise<Where[]> {
  return actor.page.evaluate(({ target, rowAttr, docIdAttr, sectionSelector }) => {
    const rows = 'docId' in target
      ? [...document.querySelectorAll(`[${rowAttr}][${docIdAttr}="${target.docId}"]`)]
      : [...document.querySelectorAll('[role="button"][aria-label]')]
        .filter((el) => (el.getAttribute('aria-label') ?? '').startsWith(`${target.folder} folder, `));
    const pinned = [...document.querySelectorAll('button[aria-label^="Pinned section"]')].map((button) => button.parentElement);
    return rows.filter((row) => row.getClientRects().length > 0).map((row): 'shared' | 'pinned' | 'tree' => {
      if (row.closest(sectionSelector)) return 'shared';
      return pinned.some((wrapper) => wrapper?.contains(row)) ? 'pinned' : 'tree';
    });
  }, { target, rowAttr: SIDEBAR_ROW_ATTR, docIdAttr: DOC_ID_ATTR, sectionSelector: SECTION });
}

async function expectPlaces(actor: Actor, target: Target, places: Where[], message: string): Promise<void> {
  await expect.poll(() => placesOf(actor, target), { message: `${actor.label}: ${message}`, timeout: PEER_SIDEBAR_MS }).toEqual(places);
}

/** A row's box, rounded to the pixel. */
async function boxOf(locator: Locator): Promise<{ x: number; y: number; width: number; height: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error('no box: the row is not rendered');
  return { x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width), height: Math.round(box.height) };
}

/** Declared setup through the API, as `actor`. */
async function post(actor: Actor, origin: string, path: string, data: object): Promise<Record<string, { id: string }>> {
  const response = await actor.context.request.post(path, { headers: { origin, 'content-type': 'application/json' }, data, timeout: 15_000 });
  expect(response.status(), `declared setup: ${actor.label} POST ${path}`).toBeLessThan(300);
  return response.json();
}

async function homeOf(actor: Actor): Promise<string> {
  const response = await actor.context.request.get('/api/workspace', { timeout: 15_000 });
  expect(response.status()).toBe(200);
  return ((await response.json()) as { vault: { id: string } }).vault.id;
}

interface World {
  ada: Actor;
  ben: Actor;
  adaPrincipal: Principal;
  origin: string;
  groceries: string;
  plans: string;
  dayOne: string;
  tripId: string;
}

/**
 * Ada's own note "Groceries" and folder "Recipes"; Ben's note "Ben plans" and folder "Trip" holding "Day one". With
 * `share`, Ben shares the note at commenter and the folder at viewer. Ada's tab is not opened yet.
 */
async function world(actors: Actors, origin: string, { share = true, viewport }: { share?: boolean; viewport?: Viewport } = {}): Promise<World> {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal, viewport ? { viewport } : {});
  const ben = await actors.session(await actors.principal('ben'));
  const adaHome = await homeOf(ada);
  const benHome = await homeOf(ben);
  const groceries = (await post(ada, origin, '/api/docs', { title: 'Groceries' })).doc.id;
  await post(ada, origin, '/api/folders', { parentId: adaHome, name: 'Recipes' });
  const plans = (await post(ben, origin, '/api/docs', { title: 'Ben plans' })).doc.id;
  const tripId = (await post(ben, origin, '/api/folders', { parentId: benHome, name: 'Trip' })).folder.id;
  const dayOne = (await post(ben, origin, '/api/docs', { folderId: tripId, title: 'Day one' })).doc.id;
  if (share) {
    await grantDoc(ben, plans, adaPrincipal, 'commenter');
    await grant(ben, { folderId: tripId }, adaPrincipal, 'viewer');
  }
  return { ada, ben, adaPrincipal, origin, groceries, plans, dayOne, tripId };
}

async function landed(actor: Actor, path = '/'): Promise<void> {
  await actor.goto(path);
  await actor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: BOOT_TIMEOUT });
}

/** Opens a folder row (its header names it collapsed or expanded). */
async function expandFolder(actor: Actor, name: string): Promise<void> {
  const row = ui.folderRow(actor, name);
  await expect(row).toBeVisible();
  if (/collapsed$/.test((await row.getAttribute('aria-label')) ?? '')) await row.click();
  await expect(row, `${actor.label}: ${name} opens`).toHaveAccessibleName(/expanded$/);
}

/** The open invite Ben made for `email` on `path` (a doc or folder), as the URL path Ada follows. */
async function invitePath(owner: Actor, path: string, email: string): Promise<string> {
  const listed = await owner.context.request.get(`${path}/invites`, { timeout: 15_000 });
  expect(listed.status()).toBe(200);
  const { invites } = (await listed.json()) as { invites: { email: string; url: string }[] };
  const invite = invites.find((candidate) => candidate.email === email.toLowerCase());
  expect(invite, `an open invite for ${email}`).toBeDefined();
  return ui.pathOf(invite!.url);
}

/** The computed look of the parts of a section header, by its word. */
async function headerLook(actor: Actor, word: 'Shared' | 'Pinned') {
  return actor.page.evaluate((word) => {
    const button = document.querySelector(`button[aria-label^="${word} section"]`);
    if (!button) return null;
    const iconBox = button.querySelector(':scope > span:first-child');
    const glyph = iconBox?.querySelector(':scope > svg') ?? null;
    const chevron = iconBox?.querySelector(':scope > span svg') ?? null;
    const label = [...button.querySelectorAll(':scope > span')].find((span) => span.textContent?.trim() === word) ?? null;
    const look = (el: Element | null, withWidth = true) => {
      if (!el) return null;
      const style = getComputedStyle(el);
      const box = el.getBoundingClientRect();
      return {
        fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight, color: style.color,
        lineHeight: style.lineHeight, padding: style.padding, height: Math.round(box.height),
        ...(withWidth ? { width: Math.round(box.width) } : {}),
      };
    };
    const glyphLook = glyph && { ...look(glyph), fill: getComputedStyle(glyph).fill, stroke: getComputedStyle(glyph).stroke, strokeWidth: getComputedStyle(glyph).strokeWidth };
    // lucide names each icon in its class list (lucide-pin, lucide-users).
    const glyphName = [...(glyph?.classList ?? [])].find((name) => name.startsWith('lucide-')) ?? null;
    // The space between the header and the nearest one-pixel rule drawn above it, across its width.
    const top = button.getBoundingClientRect();
    const rules = [...document.querySelectorAll('div')].map((el) => el.getBoundingClientRect())
      .filter((box) => box.height > 0 && box.height <= 1.5 && box.bottom <= top.top + 0.5 && box.left < top.right && box.right > top.left);
    const gapAbove = rules.length ? Math.round((top.top - Math.max(...rules.map((box) => box.bottom))) * 2) / 2 : null;
    return { button: look(button, false), iconBox: look(iconBox), glyph: glyphLook, chevron: look(chevron), label: look(label, false), labelText: label?.textContent?.trim() ?? null, glyphName, gapAbove };
  }, word);
}

test('j13-shared-section: a note and a folder shared with her are under Shared, not in her own tree, and open from there @p:note-4 @p:ppl-2', async ({ actors, stack }) => {
  const { ada, groceries, plans, dayOne } = await world(actors, stack.baseUrl);
  // Landing on her own note, so each shared note opens once in this document.
  await landed(ada, `/d/${groceries}`);
  await ui.waitOpen(ada, groceries, 'live');
  await actors.requireDistinct(2);

  await expectPlaces(ada, { docId: plans }, ['shared'], 'the shared note is under Shared');
  await expectPlaces(ada, { folder: 'Trip' }, ['shared'], 'the shared folder is under Shared');
  await expectPlaces(ada, { docId: groceries }, ['tree'], 'her own note is in her tree');
  await expectPlaces(ada, { folder: 'Recipes' }, ['tree'], 'her own folder is in her tree');
  await expect(sharedHeader(ada), 'the header is named for its two rows').toHaveAccessibleName('Shared section, 2 items');
  await expect(sharedHeader(ada), 'the header reads "Shared"').toHaveText('Shared');
  await expect(sharedHeader(ada)).toHaveAttribute('aria-expanded', 'true');

  // Folders first, then notes, as in her tree.
  const sectionBox = await boxOf(section(ada));
  const tripBox = await boxOf(ui.folderRow(ada, 'Trip'));
  const plansBox = await boxOf(noteRow(ada, plans));
  expect(tripBox.y, 'the shared folder is above the shared note').toBeLessThan(plansBox.y);
  // The section sits above her tree.
  const ownTop = Math.min((await boxOf(ui.folderRow(ada, 'Recipes'))).y, (await boxOf(noteRow(ada, groceries))).y);
  expect(sectionBox.y + sectionBox.height, 'the section ends above her tree').toBeLessThanOrEqual(ownTop);

  // Nothing shared moves.
  await expect(noteRow(ada, plans).locator('[draggable="true"]'), 'no shared note is draggable').toHaveCount(0);
  await expect(ui.folderRow(ada, 'Trip'), 'no shared folder is draggable').toHaveAttribute('draggable', 'false');

  // The folder opens in place, inside the section.
  await expandFolder(ada, 'Trip');
  await expectPlaces(ada, { docId: dayOne }, ['shared'], "the shared folder's note is under Shared");
  await expect(noteRow(ada, dayOne).locator('[draggable="true"]'), "no note of the shared folder is draggable").toHaveCount(0);

  // Each shared row opens its note at the role Ben gave.
  await noteRow(ada, plans).click();
  await ui.waitOpen(ada, plans, 'readonly');
  await expect(ui.pane(ada, plans), 'the shared note opens at commenter').toHaveAttribute(ROLE_ATTR, 'commenter');
  await ada.declareRemount(plans);
  await noteRow(ada, dayOne).click();
  await ui.waitOpen(ada, dayOne, 'readonly');
  await expect(ui.pane(ada, dayOne), "the shared folder's note opens at viewer").toHaveAttribute(ROLE_ATTR, 'viewer');
  await ada.declareRemount(dayOne);

  // No folder mutation on the shared folder, and no Trash on the shared note.
  await ui.folderRow(ada, 'Trip').click({ button: 'right' });
  for (const item of ['New Folder', 'Rename', 'Trash Folder']) {
    await expect(ada.page.getByRole('menuitem', { name: item, exact: true }), `the shared folder offers no ${item}`).toHaveCount(0);
  }
  await ada.page.keyboard.press('Escape');
  await noteRow(ada, plans).click({ button: 'right' });
  await expect(ada.page.getByRole('menuitem', { name: 'Pin', exact: true }), "the shared note's menu is open").toBeVisible();
  await expect(ada.page.getByRole('menuitem', { name: 'Trash', exact: true }), 'the shared note offers no Trash').toHaveCount(0);
  await ada.page.keyboard.press('Escape');
  await expect(ada.page.getByRole('menu')).toHaveCount(0);
  await actors.checkpoint('shared-section');
});

test('j13-shared-section: the Shared header is drawn and behaves as the Pinned header @p:note-4 @p:ppl-2', async ({ actors, stack }) => {
  const { ada, groceries, plans, origin } = await world(actors, stack.baseUrl);
  const errands = (await post(ada, origin, '/api/vaults', { name: 'Errands' })).vault.id;
  expect(errands).toBeTruthy();
  await landed(ada, `/d/${groceries}`);
  await ui.waitOpen(ada, groceries, 'live');
  await ada.observeEditor(groceries);
  await actors.requireDistinct(2);

  // Her own note pinned, from its row's menu.
  await noteRow(ada, groceries).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await expectPlaces(ada, { docId: groceries }, ['pinned'], 'her own note is pinned');

  const [shared, pinned] = [await headerLook(ada, 'Shared'), await headerLook(ada, 'Pinned')];
  expect(pinned, 'the Pinned header is there').not.toBeNull();
  expect(shared && { ...shared, labelText: null, glyphName: null }, "the Shared header is drawn as Pinned's").toEqual(pinned && { ...pinned, labelText: null, glyphName: null });
  expect(shared?.labelText).toBe('Shared');
  expect({ shared: shared?.glyphName, pinned: pinned?.glyphName }, "the Shared glyph is lucide's Users in the pin's place").toEqual({ shared: 'lucide-users', pinned: 'lucide-pin' });
  const sharedRow = await boxOf(noteRow(ada, plans));
  const pinnedRow = await boxOf(noteRow(ada, groceries));
  expect({ x: sharedRow.x, height: sharedRow.height }, 'a shared row and a pinned row are the same height at the same left edge')
    .toEqual({ x: pinnedRow.x, height: pinnedRow.height });
  // The section sits below Pinned and above her tree.
  const pinnedBox = await boxOf(pinnedHeader(ada).locator('xpath=..'));
  const sectionBox = await boxOf(section(ada));
  expect(pinnedBox.y + pinnedBox.height, 'Pinned ends above the Shared section').toBeLessThanOrEqual(sectionBox.y);
  expect(sectionBox.y + sectionBox.height, 'the Shared section ends above her tree').toBeLessThanOrEqual((await boxOf(ui.folderRow(ada, 'Recipes'))).y);

  // A click closes it and changes nothing else; a second opens it.
  await expectNewNoteIn(ada, 'Home', '"+ Note" lands in Home before the clicks');
  const url = ada.page.url();
  await sharedHeader(ada).click();
  await expect(sharedHeader(ada), 'the header says it is closed').toHaveAttribute('aria-expanded', 'false');
  await expectPlaces(ada, { docId: plans }, [], 'the shared rows hide');
  await expectPlaces(ada, { folder: 'Trip' }, [], 'the shared folder hides');
  await expect(pinnedHeader(ada), 'Pinned stays open').toHaveAttribute('aria-expanded', 'true');
  await expectPlaces(ada, { docId: groceries }, ['pinned'], 'the pinned row stays');
  await expect(ui.pane(ada, groceries), 'the open note stays open').toBeVisible();
  expect(ada.page.url(), 'the address is unchanged').toBe(url);
  await ui.expectNoRemount(ada, groceries, 'closing the Shared section');
  await sharedHeader(ada).click();
  await expect(sharedHeader(ada)).toHaveAttribute('aria-expanded', 'true');
  await expectPlaces(ada, { docId: plans }, ['shared'], 'the shared rows show again');
  await sharedHeader(ada).click();
  await expect(sharedHeader(ada)).toHaveAttribute('aria-expanded', 'false');

  // "+ Note" still lands in the vault's root.
  await expectNewNoteIn(ada, 'Home', '"+ Note" lands in Home after the clicks');
  ada.observations.delete(groceries);
  const created = await ui.createNote(ada);
  const listing = (await (await ada.context.request.get(`/api/workspace?doc=${created}`, { timeout: 15_000 })).json()) as
    { vault: { id: string }; docs: { id: string; folderPath: string }[] };
  expect(listing.docs.find((doc) => doc.id === created)?.folderPath, '"+ Note" lands where it did before the clicks').toBe('Notes');
  await expect(sharedHeader(ada), 'a new note leaves the section closed').toHaveAttribute('aria-expanded', 'false');

  // It stays closed across a vault switch and back.
  await ui.switchVault(ada.page, 'Errands');
  await ui.expectVault(ada.page, 'Errands');
  await expect(sharedHeader(ada), 'closed in another vault').toHaveAttribute('aria-expanded', 'false');
  await expectPlaces(ada, { docId: plans }, [], 'its rows stay hidden in another vault');
  await ui.switchVault(ada.page, 'Home');
  await ui.expectVault(ada.page, 'Home');
  await expect(sharedHeader(ada), 'closed back in Home').toHaveAttribute('aria-expanded', 'false');

  // A reload opens it again (the state lasts the session of the page, as Pinned's).
  ada.expectReconnects(1, created);
  ada.observations.clear();
  await ada.page.reload();
  await ui.waitLive(ada, created);
  await expect(sharedHeader(ada), 'a reload opens it').toHaveAttribute('aria-expanded', 'true');
  await expectPlaces(ada, { docId: plans }, ['shared'], 'its rows show after a reload');
  await actors.checkpoint('shared-header');
});

test('j13-shared-section: with nothing shared there is no Shared section; following an invite adds it, and removing access takes it away live @p:note-4 @p:ppl-2', async ({ actors, stack }) => {
  const { ada, ben, adaPrincipal, groceries, plans, tripId } = await world(actors, stack.baseUrl, { share: false });
  // The folder of this leg is empty, so following its invite opens no note.
  const empty = (await post(ben, stack.baseUrl, '/api/folders', { parentId: await homeOf(ben), name: 'Packing' })).folder.id;
  expect(tripId).toBeTruthy();
  await landed(ada);
  await actors.requireDistinct(2);

  await expect(ui.folderRow(ada, 'Recipes')).toBeVisible();
  await expect(ada.page.locator(`[${SIDEBAR_SECTION_ATTR}]`), 'with nothing shared there is no section').toHaveCount(0);
  await expect(ada.page.getByText('Shared', { exact: true }), 'and no "Shared" anywhere').toHaveCount(0);
  const ownRows = async () => ({ recipes: await boxOf(ui.folderRow(ada, 'Recipes')), groceries: await boxOf(noteRow(ada, groceries)) });
  expect(await ownRows(), 'with nothing shared her rows are where they are on the build without the section').toEqual(WITHOUT_SECTION);

  // Ben shares his note; Ada follows the invite in her open tab.
  const headers = { origin: stack.baseUrl, 'content-type': 'application/json' };
  expect((await ben.context.request.post(`/api/docs/${plans}/members`, { headers, data: { email: adaPrincipal.email, role: 'editor' } })).status()).toBeLessThan(300);
  await ada.goto(await invitePath(ben, `/api/docs/${plans}`, adaPrincipal.email));
  await expect(ada.page, 'the invite leads to the note').toHaveURL(new RegExp(`/d/${plans}$`), { timeout: BOOT_TIMEOUT });
  await ui.waitOpen(ada, plans, 'live');
  await expectPlaces(ada, { docId: plans }, ['shared'], 'the invited note is under Shared and active');
  await expect(noteRow(ada, plans), 'its row is the active row').toHaveAttribute(ACTIVE_ATTR, 'true');
  await expect(sharedHeader(ada)).toHaveAccessibleName('Shared section, 1 item');

  // She moves to her own note; Ben renames his and her row follows live.
  await ui.openNote(ada, groceries);
  expect((await ben.context.request.patch(`/api/docs/${plans}`, { headers, data: { title: 'Ben plans, renamed' } })).status()).toBeLessThan(300);
  await expect(noteRow(ada, plans), "the row's title follows the rename").toContainText('Ben plans, renamed', { timeout: PEER_SIDEBAR_MS });
  await expectPlaces(ada, { docId: plans }, ['shared'], 'the renamed note stays under Shared');

  // Ben removes her: the row and the section leave without a reload, and her own rows do not move.
  expect((await ben.context.request.delete(`/api/docs/${plans}/members`, { headers, data: { principalId: adaPrincipal.id } })).status()).toBeLessThan(300);
  await expectPlaces(ada, { docId: plans }, [], 'the removed note leaves');
  await expect(section(ada), 'with the last row the section goes').toHaveCount(0);
  expect(await ownRows(), 'her own rows are where they were with nothing shared').toEqual(WITHOUT_SECTION);

  // The same for a folder. Following the invite loads a new document.
  ada.observations.clear();
  expect((await ben.context.request.post(`/api/folders/${empty}/members`, { headers, data: { email: adaPrincipal.email, role: 'viewer' } })).status()).toBeLessThan(300);
  await ada.goto(await invitePath(ben, `/api/folders/${empty}`, adaPrincipal.email));
  await expect(ada.page, 'the invite leads to the folder').toHaveURL(new RegExp(`/f/${empty}$`), { timeout: BOOT_TIMEOUT });
  await ada.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: BOOT_TIMEOUT });
  await expectPlaces(ada, { folder: 'Packing' }, ['shared'], 'the invited folder is under Shared');
  expect((await ben.context.request.delete(`/api/folders/${empty}/members`, { headers, data: { principalId: adaPrincipal.id } })).status()).toBeLessThan(300);
  await expectPlaces(ada, { folder: 'Packing' }, [], 'the removed folder leaves');
  await expect(section(ada), 'with the last row the section goes').toHaveCount(0);
  expect(await ownRows(), 'her own rows are where they were with nothing shared').toEqual(WITHOUT_SECTION);
  await actors.checkpoint('shared-removed');
});

test('j13-shared-section: a pinned shared note is under Pinned only, and comes back under Shared when unpinned @p:note-4 @p:ppl-2', async ({ actors, stack }) => {
  const { ada, ben, adaPrincipal, plans } = await world(actors, stack.baseUrl, { share: false });
  await grantDoc(ben, plans, adaPrincipal, 'editor');
  await landed(ada);
  await actors.requireDistinct(2);
  await expect(noteRow(ada, plans), 'the shared note is listed').toBeVisible();

  await noteRow(ada, plans).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Pin', exact: true }).click();
  await expectPlaces(ada, { docId: plans }, ['pinned'], 'the pinned shared note is not under Shared');
  await expect(section(ada), 'with no other shared row the section is gone').toHaveCount(0);

  await noteRow(ada, plans).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Unpin', exact: true }).click();
  await expectPlaces(ada, { docId: plans }, ['shared'], 'the unpinned shared note is back under Shared, once');
  await expect(pinnedHeader(ada), 'Pinned goes with its last note').toHaveCount(0);
  await actors.checkpoint('shared-unpinned');
});

test('j13-shared-section: a shared note opened by its address is the active row under Shared @p:note-4 @p:ppl-2', async ({ actors, stack }) => {
  const { ada, plans, groceries } = await world(actors, stack.baseUrl);
  await ada.context.addInitScript(recordHistory);
  const startup = () => ada.page.evaluate((own) => {
    const record = (window as unknown as { __t997: { loaded: number; writes: string[] } }).__t997;
    return { added: window.history.length - record.loaded, otherNotes: record.writes.filter((write) => !write.endsWith(`/d/${own}`)) };
  }, plans);
  await landed(ada, `/d/${plans}`);
  await ui.waitOpen(ada, plans, 'readonly');
  await actors.requireDistinct(2);
  await expectPlaces(ada, { docId: plans }, ['shared'], "the opened note's row is under Shared");
  await expect(noteRow(ada, plans), 'and it is the active row').toHaveAttribute(ACTIVE_ATTR, 'true');
  expect(new URL(ada.page.url()).pathname, 'the address names it').toBe(`/d/${plans}`);
  expect(await startup(), 'no history entry added, no other note written to the address').toEqual({ added: 0, otherNotes: [] });

  // From her own note, a click on the shared row; Back and Forward move between the two.
  const at = (docId: string) => new RegExp(`/d/${docId}$`);
  ada.expectReconnects(2, plans);
  ada.expectReconnects(1, groceries);
  await noteRow(ada, groceries).click();
  await ui.waitBodyLive(ada, groceries);
  await expect(ada.page).toHaveURL(at(groceries));
  await noteRow(ada, plans).click();
  await ui.waitOpen(ada, plans, 'readonly');
  await expect(ada.page).toHaveURL(at(plans));
  await ada.page.goBack({ waitUntil: 'commit' });
  await ui.waitBodyLive(ada, groceries);
  await expect(ada.page, 'Back opens her note').toHaveURL(at(groceries));
  await expectPlaces(ada, { docId: groceries }, ['tree'], 'her note is in her tree');
  await expect(noteRow(ada, groceries), 'Back: her note is the active row').toHaveAttribute(ACTIVE_ATTR, 'true');
  await ada.page.goForward({ waitUntil: 'commit' });
  await ui.waitOpen(ada, plans, 'readonly');
  await expect(ada.page, 'Forward opens the shared note').toHaveURL(at(plans));
  await expectPlaces(ada, { docId: plans }, ['shared'], 'Forward: the shared note is under Shared');
  await expect(noteRow(ada, plans), 'Forward: the shared note is the active row').toHaveAttribute(ACTIVE_ATTR, 'true');
  await actors.checkpoint('shared-by-address');
});

test('j13-shared-section: in a vault shared with her, Shared still lists what was shared with her directly, and the vault is not a row @p:note-4 @p:ppl-2', async ({ actors, stack }) => {
  const { ada, ben, adaPrincipal, plans } = await world(actors, stack.baseUrl, { share: false });
  const vault = (await post(ben, stack.baseUrl, '/api/vaults', { name: 'Plans' })).vault.id;
  const inVault = (await post(ben, stack.baseUrl, '/api/docs', { folderId: vault, title: 'Packing list' })).doc.id;
  await grant(ben, { folderId: vault }, adaPrincipal, 'viewer');
  await grantDoc(ben, plans, adaPrincipal, 'editor');
  await landed(ada);
  await actors.requireDistinct(2);

  await expectPlaces(ada, { docId: plans }, ['shared'], 'the directly shared note is under Shared in both vaults');
  await expectPlaces(ada, { docId: inVault }, [], "the vault's note is not listed in Home");
  await expect(section(ada).getByText('Plans', { exact: true }), 'the vault is not a row under Shared').toHaveCount(0);
  await expect(sharedHeader(ada)).toHaveAccessibleName('Shared section, 1 item');

  const list = await ui.openVaultList(ada.page);
  await expect(list.getByRole('menuitemradio', { name: 'Plans Can view', exact: true }), 'the vault is in Switch vault… with her role').toBeVisible();
  await ui.closeVaultList(ada.page);
  await ui.switchVault(ada.page, 'Plans Can view');
  await ui.expectVault(ada.page, 'Plans');
  await expectPlaces(ada, { docId: plans }, ['shared'], 'the directly shared note is under Shared in the shared vault');
  await expectPlaces(ada, { docId: inVault }, ['tree'], "the vault's note is in its tree");
  await expect(section(ada).getByText('Plans', { exact: true }), 'the vault is never a row under Shared').toHaveCount(0);
  await expect(sharedHeader(ada)).toHaveAccessibleName('Shared section, 1 item');
  await actors.checkpoint('shared-in-shared-vault');
});

test("j13-shared-section: a share link's own listing has no Shared section @p:note-4 @p:ppl-2", async ({ actors, stack }) => {
  const { ada, ben, adaPrincipal, plans, dayOne, tripId } = await world(actors, stack.baseUrl, { share: false });
  const headers = { origin: stack.baseUrl, 'content-type': 'application/json' };
  const link = async (path: string) => {
    const response = await ben.context.request.post(`${path}/links`, { headers, data: { role: 'viewer' }, timeout: 15_000 });
    expect(response.status(), `declared setup: a link on ${path}`).toBe(201);
    return ((await response.json()) as { link: { token: string } }).link.token;
  };
  const noteToken = await link(`/api/docs/${plans}`);
  const folderToken = await link(`/api/folders/${tripId}`);
  // Ada holds a note shared with her directly, and no grant on the folder.
  const direct = (await post(ben, stack.baseUrl, '/api/docs', { title: 'Shared directly' })).doc.id;
  await grantDoc(ben, direct, adaPrincipal, 'viewer');

  const noteVisitor = await actors.anonymous(`/d/${plans}?share=${noteToken}`, { label: 'note-visitor' });
  await noteVisitor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: BOOT_TIMEOUT });
  await ui.waitOpen(noteVisitor, plans, 'readonly');
  await expect(noteVisitor.page.locator(`[${SIDEBAR_ROW_ATTR}]`), 'a note link lists that one note').toHaveCount(1);
  await expect(noteVisitor.page.locator(`[${SIDEBAR_SECTION_ATTR}]`), 'and no section').toHaveCount(0);

  const folderVisitor = await actors.anonymous(`/f/${tripId}?share=${folderToken}`, { label: 'folder-visitor' });
  await folderVisitor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: BOOT_TIMEOUT });
  await expect(noteRow(folderVisitor, dayOne), "the folder's note is listed").toBeVisible({ timeout: BOOT_TIMEOUT });
  await expect(folderVisitor.page.locator(`[${SIDEBAR_ROW_ATTR}]`), 'and nothing else').toHaveCount(1);
  await expect(folderVisitor.page.locator(`[${SIDEBAR_SECTION_ATTR}]`), 'and no section').toHaveCount(0);

  await landed(ada, `/f/${tripId}?share=${folderToken}`);
  await ui.expectVault(ada.page, 'Trip', { timeout: BOOT_TIMEOUT, message: "signed in without a grant, the link's vault" });
  await expect(noteRow(ada, dayOne), "its tree is listed").toBeVisible();
  await expect(noteRow(ada, direct), 'the note shared with her directly is not in the link listing').toHaveCount(0);
  await expect(ada.page.locator(`[${SIDEBAR_SECTION_ATTR}]`), "the link's vault has no section").toHaveCount(0);
  await actors.requireDistinct(2);
  await actors.checkpoint('link-listings');
});

test('j13-shared-section: at phone width the Shared section is in the notes panel, closes and opens by tap, and a tap on a shared row opens it @p:note-4 @p:ppl-2', async ({ actors, stack }) => {
  const { ada, groceries, plans } = await world(actors, stack.baseUrl, { viewport: PHONE });
  await landed(ada, `/d/${groceries}`);
  await ui.waitOpen(ada, groceries, 'live');
  await ada.observeEditor(groceries);
  await actors.requireDistinct(2);

  await ada.page.getByRole('button', { name: 'Show notes panel', exact: true }).click();
  await expectPlaces(ada, { docId: plans }, ['shared'], 'the shared note is under Shared');
  await expect.poll(() => ada.page.evaluate(unreachableControls, { scope: PANEL }), { message: 'every control in the panel is reachable', timeout: 5_000 }).toEqual([]);

  await sharedHeader(ada).click();
  await expect(sharedHeader(ada), 'a tap closes the section').toHaveAttribute('aria-expanded', 'false');
  await expectPlaces(ada, { docId: plans }, [], 'its rows hide');
  await sharedHeader(ada).click();
  await expect(sharedHeader(ada), 'a second tap opens it').toHaveAttribute('aria-expanded', 'true');
  await expectPlaces(ada, { docId: plans }, ['shared'], 'its rows show again');

  // A tap on the shared folder opens it in place and leaves the panel up.
  await expandFolder(ada, 'Trip');
  await expect(sharedHeader(ada), 'a tap on the shared folder leaves the panel up').toBeVisible();

  // A tap on a shared row opens its note and puts the panel away.
  await noteRow(ada, plans).click();
  await ui.waitOpen(ada, plans, 'readonly');
  await ada.declareRemount(plans);
  await expect(ada.page.locator(PANEL).filter({ has: section(ada) }), 'a tap on a shared row puts the panel away').toHaveCount(0);
  await expect(noteRow(ada, plans), 'the shared row is out of sight').toBeHidden();
  expect((await ada.page.evaluate(layoutFit, { selector: null })).overflowX, 'no sideways overflow').toBe(0);
  await ada.page.getByRole('button', { name: 'Show notes panel', exact: true }).click();
  await expectPlaces(ada, { docId: plans }, ['shared'], 'shown again, the opened note is under Shared');
  await expect(noteRow(ada, plans), 'and it is the active row').toHaveAttribute(ACTIVE_ATTR, 'true');
  await actors.checkpoint('shared-phone');
});
