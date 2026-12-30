// j05-restore (T9.91; A§8, A§10.6): a note restored from Trash always opens live in its pane. Ada trashes her open note
// and opens it in the Trash view while the view's read of it is still on its way; whatever that read answers after the
// restore (or after the window learns of a restore made elsewhere) never decides what the pane shows, and neither
// "This note was moved to Trash." nor "File was moved or deleted." shows in it. A press on the Trash row of a note whose
// read failed reads it again.
//
// Each hold is a route the leg keeps until it lets it go, continued before anything else is done to the route. A
// Trash read the leg lets go after the restore answers 404, declared.
import type { Locator, Response, Route } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import {
  APP_STATE_ATTR, BODY_BINDING_ATTR, DOC_STATE_ATTR, NAMES, SIDEBAR_ROW_ATTR, TRASH_ROW_ATTR, paneSelector,
} from '../lib/contract.ts';
import type { Stack } from '../lib/stack.ts';
import { expect, test, ui } from '../lib/test.ts';
import { TRASH_COPY } from '../../packages/protocol/src/retention.ts';

const BOOT_TIMEOUT = 30_000;
const BIND_TIMEOUT = 15_000;
/** BUILDPLAN T2.1: a workspace change reaches an open sidebar within 5 s. */
const PEER_MS = 5_000;
/** Moss's load error for a note whose content read gave nothing. */
const MISSING = 'File was moved or deleted.';
const TITLE = 'Restore journey plan';
const BODY = 'Ada wrote this before the trash';
const TYPED = ' and Ada after the restore';

const noteRow = (actor: Actor, docId: string): Locator => actor.page.locator(`[${SIDEBAR_ROW_ATTR}][${NAMES.docId}="${docId}"]`);
const trashRow = (actor: Actor, docId: string): Locator => actor.page.locator(`[${TRASH_ROW_ATTR}][${NAMES.docId}="${docId}"]`);
const editorRoot = (actor: Actor, docId: string): Locator => ui.pane(actor, docId).locator('[data-moss-note-editor-root="true"]');
/** Moss's skeleton while the pane waits on its content read. */
const loading = (actor: Actor, docId: string): Locator => ui.pane(actor, docId).locator('.agent-skeleton');
const trashPath = (docId: string) => `/api/trash/${docId}`;
const isTrashRead = (docId: string) => (url: URL) => url.pathname === trashPath(docId);
const isListing = (url: URL) => url.pathname === '/api/workspace';
const isRestore = (docId: string) => (url: URL) => url.pathname === `/api/docs/${docId}/restore`;
const answerTo = (match: (url: URL) => boolean, method = 'GET') => (response: Response) =>
  response.request().method() === method && match(new URL(response.url()));
/** Two frames: whatever a press started has rendered and sent its requests. */
const frames = (actor: Actor) => actor.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));

type Mode = 'refuse' | 'hold' | 'pass';

/**
 * A route on one window's requests: the first `refuseFirst` are answered 404, then each is refused, held or let
 * through by `mode`. `release` lets every held request go, in order, and every later one through.
 */
class Gate {
  readonly held: Route[] = [];
  seen = 0;
  constructor(public mode: Mode, private refuseFirst = 0) {}

  async install(actor: Actor, match: (url: URL) => boolean): Promise<this> {
    await actor.page.route(match, async (route) => {
      this.seen += 1;
      if (this.refuseFirst > 0 || this.mode === 'refuse') {
        this.refuseFirst = Math.max(0, this.refuseFirst - 1);
        await route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'not-found' }) });
      } else if (this.mode === 'pass') {
        await route.continue();
      } else {
        this.held.push(route);
      }
    });
    return this;
  }

  hold(): void {
    this.mode = 'hold';
  }

  async release(): Promise<void> {
    this.mode = 'pass';
    // A request the page gave up on meanwhile has nothing left to continue.
    for (const route of this.held.splice(0)) await route.continue().catch(() => undefined);
  }
}

/** Records into `window.sentencesSeen` whether either sentence ever shows inside the note's pane from now on. */
async function recordSentences(actor: Actor, docId: string): Promise<void> {
  await actor.page.evaluate(({ selector, sentences }) => {
    const seen: string[] = [];
    (window as unknown as { sentencesSeen: string[] }).sentencesSeen = seen;
    const look = () => {
      for (const pane of document.querySelectorAll(selector)) {
        const text = pane.textContent ?? '';
        for (const sentence of sentences) if (text.includes(sentence) && !seen.includes(sentence)) seen.push(sentence);
      }
    };
    look();
    new MutationObserver(look).observe(document.body, { subtree: true, childList: true, characterData: true });
  }, { selector: paneSelector(docId), sentences: [TRASH_COPY.peerTrashed, MISSING] });
}

const sentencesSeen = (actor: Actor): Promise<string[]> =>
  actor.page.evaluate(() => (window as unknown as { sentencesSeen: string[] }).sentencesSeen);

/**
 * Declared setup: Ada's second note and then the note, each with a title and a body, created through the API. She
 * opens the note and trashes it from its sidebar row's menu while it is open, so its session ends `deleted`; Moss
 * opens the second note live.
 */
async function trashedNote(actors: Actors, stack: Stack, reason: string): Promise<{ ada: Actor; docId: string; origin: string }> {
  actors.solo(reason);
  // Both notes are made before the shell loads, so it lands on the note itself: a shell already open picks the newest
  // note a listing shows, and a listing read between the two creates would open the second note once more than declared.
  const ada = await actors.session(await actors.principal('ada'));
  const origin = new URL(stack.baseUrl).origin;
  const create = async (title: string, markdown: string) => {
    const made = await ada.context.request.post(`${origin}/api/docs`, { headers: { origin }, data: { title, markdown } });
    expect(made.status(), `declared setup: "${title}"`).toBe(201);
    return ((await made.json()) as { doc: { id: string } }).doc.id;
  };
  const otherId = await create('Other plan', 'Still here.');
  const docId = await create(TITLE, BODY);
  await ada.goto(`/d/${docId}`);
  await ada.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: BOOT_TIMEOUT });
  await expect(noteRow(ada, otherId)).toBeVisible({ timeout: PEER_MS });
  await expect(noteRow(ada, docId)).toBeVisible({ timeout: PEER_MS });
  await expect(editorRoot(ada, docId)).toContainText(BODY, { timeout: BIND_TIMEOUT });

  // The one 4xx a trash may cause: a backlinks read of the note on the wire when the trash commits (as j05-trash).
  ada.expectHttp(404, `/api/docs/${docId}/backlinks`);
  await noteRow(ada, docId).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Trash', exact: true }).click();
  await expect(noteRow(ada, docId), 'the note leaves the notes').toHaveCount(0, { timeout: PEER_MS });
  await expect(ui.pane(ada, otherId), 'moss opens the second note').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  ada.observations.delete(docId);
  return { ada, docId, origin };
}

/** Opens the Trash view, which shows the note; the recorder starts at the press. */
async function openTrash(ada: Actor, docId: string): Promise<void> {
  await recordSentences(ada, docId);
  await ada.page.getByRole('button', { name: 'Trash', exact: true }).click();
  await expect(trashRow(ada, docId), 'the note is in Trash').toContainText(TITLE);
}

/** The Trash view's own read of the note is held, and the pane waits on it. */
async function readHeld(ada: Actor, docId: string, reads: Gate): Promise<void> {
  await expect.poll(() => reads.held.length, { message: 'the Trash view reads the note, and the read is held', timeout: BIND_TIMEOUT })
    .toBeGreaterThanOrEqual(1);
  await expect(loading(ada, docId), 'the pane waits on the held read').toHaveCount(1);
}

async function restoreFromRow(ada: Actor, docId: string): Promise<void> {
  await trashRow(ada, docId).click({ button: 'right' });
  await ada.page.getByRole('menuitem', { name: 'Restore', exact: true }).click();
}

/** Live, checked twice: the pane's state and the note's words in its editor. */
async function expectLive(ada: Actor, docId: string, message: string): Promise<void> {
  await expect(ui.pane(ada, docId), message).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(ada, docId), `${message}: its body binds`).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(editorRoot(ada, docId), `${message}: with its words`).toContainText(BODY, { timeout: BIND_TIMEOUT });
}

/** Typing lands in the restored note and is acked. */
async function typeAfterRestore(ada: Actor, docId: string): Promise<void> {
  await ui.typeBody(ada, docId, TYPED);
  await ui.waitAcked(ada, docId);
  expect(await ui.fieldText(ada, docId, 'body'), 'typing lands').toBe(`${BODY}${TYPED}`);
}

/** Lets the held Trash read go and returns its status. */
async function letReadGo(ada: Actor, docId: string, reads: Gate): Promise<number> {
  const answered = ada.page.waitForResponse(answerTo(isTrashRead(docId)));
  await reads.release();
  return (await answered).status();
}

test('j05-restore: a note restored while the Trash view’s read of it is on its way opens live at once, and the late answer changes nothing @p:note-5', async ({ actors, stack }) => {
  const { ada, docId } = await trashedNote(actors, stack, 'one owner trashes and restores her own note');
  // Moss's prefetch for the switch to the Trash view is answered 404, so the pane reads the note on its own path.
  const reads = await new Gate('hold', 1).install(ada, isTrashRead(docId));
  ada.expectHttp(404, trashPath(docId));
  await openTrash(ada, docId);
  await readHeld(ada, docId, reads);

  ada.expectReconnects(1, docId);
  await restoreFromRow(ada, docId);
  await expect(noteRow(ada, docId), 'back in the notes').toBeVisible({ timeout: PEER_MS });
  await expectLive(ada, docId, 'the restored note opens live while the old read is still held');
  expect(reads.held.length, 'the old read is still held').toBeGreaterThanOrEqual(1);

  expect(await letReadGo(ada, docId, reads), 'the late read answers 404').toBe(404);
  await frames(ada);
  await expect(ui.pane(ada, docId), 'the late answer changes nothing').toHaveAttribute(DOC_STATE_ATTR, 'live');
  await expect(ui.pane(ada, docId)).not.toContainText(MISSING);
  await typeAfterRestore(ada, docId);
  expect(await sentencesSeen(ada), 'neither sentence ever showed in the pane').toEqual([]);
});

test('j05-restore: a Trash read answered after the restore’s answer, before the window switches to the note, never shows the note as missing @p:note-5', async ({ actors, stack }) => {
  const { ada, docId } = await trashedNote(actors, stack, 'one owner trashes and restores her own note');
  const reads = await new Gate('hold', 1).install(ada, isTrashRead(docId));
  const listings = await new Gate('pass').install(ada, isListing);
  ada.expectHttp(404, trashPath(docId));
  await openTrash(ada, docId);
  await readHeld(ada, docId, reads);

  ada.expectReconnects(1, docId);
  listings.hold();
  const restored = ada.page.waitForResponse(answerTo(isRestore(docId), 'POST'));
  await restoreFromRow(ada, docId);
  expect((await restored).status(), 'the server restores the note').toBe(200);
  expect(await letReadGo(ada, docId, reads), 'the read answers after the restore').toBe(404);
  await expect(loading(ada, docId), 'the pane leaves its loading state').toHaveCount(0, { timeout: BIND_TIMEOUT });
  await expect(ui.pane(ada, docId), 'the read answered after the restore does not show the note as missing').not.toContainText(MISSING);

  await listings.release();
  await expectLive(ada, docId, 'the restored note opens live');
  await typeAfterRestore(ada, docId);
  expect(await sentencesSeen(ada), 'neither sentence ever showed in the pane').toEqual([]);
});

test('j05-restore: a Trash read answered before the restore’s answer reaches the window never shows the note as missing @p:note-5', async ({ actors, stack }) => {
  const { ada, docId } = await trashedNote(actors, stack, 'one owner trashes and restores her own note');
  const reads = await new Gate('hold', 1).install(ada, isTrashRead(docId));
  const listings = await new Gate('pass').install(ada, isListing);
  // The restore's answer is held once the server has given it.
  let committed = 0;
  let answerRestore!: () => void;
  const restoreGate = new Promise<void>((resolve) => { answerRestore = resolve; });
  await ada.page.route(isRestore(docId), async (route) => {
    const response = await route.fetch();
    committed = response.status();
    await restoreGate;
    await route.fulfill({ response });
  });
  ada.expectHttp(404, trashPath(docId));
  await openTrash(ada, docId);
  await readHeld(ada, docId, reads);

  ada.expectReconnects(1, docId);
  listings.hold();
  await restoreFromRow(ada, docId);
  await expect.poll(() => committed, { message: 'the server restores the note, and its answer is held', timeout: BIND_TIMEOUT }).toBe(200);
  expect(await letReadGo(ada, docId, reads), 'the read answers first').toBe(404);
  const restored = ada.page.waitForResponse(answerTo(isRestore(docId), 'POST'));
  answerRestore();
  expect((await restored).status(), 'then the restore’s answer').toBe(200);

  await listings.release();
  await expectLive(ada, docId, 'the restored note opens live');
  await typeAfterRestore(ada, docId);
  expect(await sentencesSeen(ada), 'neither sentence ever showed in the pane').toEqual([]);
});

test('j05-restore: a note restored in another window while this window’s Trash read is on its way opens live here once this window learns of it @p:note-5', async ({ actors, stack }) => {
  const { ada, docId, origin } = await trashedNote(actors, stack, 'one owner restores her own note from another window');
  const reads = await new Gate('hold', 1).install(ada, isTrashRead(docId));
  const listings = await new Gate('pass').install(ada, isListing);
  ada.expectHttp(404, trashPath(docId));
  await openTrash(ada, docId);
  await readHeld(ada, docId, reads);

  ada.expectReconnects(1, docId);
  listings.hold();
  const restored = await ada.context.request.post(`${origin}/api/docs/${docId}/restore`, { headers: { origin } });
  expect(restored.status(), 'declared setup: Ada restores the note in another window').toBe(200);
  expect(await letReadGo(ada, docId, reads), 'the read answers before this window learns of the restore').toBe(404);
  // "File was moved or deleted." may show here until the window learns of the restore.
  await expect(loading(ada, docId), 'the pane leaves its loading state').toHaveCount(0, { timeout: BIND_TIMEOUT });

  await listings.release();
  await expectLive(ada, docId, 'the restored note opens live');
  await expect(ui.pane(ada, docId), 'no missing note').not.toContainText(MISSING);
  await expect(ui.pane(ada, docId), 'no Trash notice').not.toContainText(TRASH_COPY.peerTrashed);
  await typeAfterRestore(ada, docId);
});

test('j05-restore: a click on the row of a Trash view whose read failed reads the note again @p:note-5', async ({ actors, stack }) => {
  const { ada, docId } = await trashedNote(actors, stack, 'one owner reads her trashed note');
  const reads = await new Gate('refuse').install(ada, isTrashRead(docId));
  ada.expectHttp(404, trashPath(docId));
  await openTrash(ada, docId);
  await expect(ui.pane(ada, docId), 'the Trash view’s read failed').toContainText(MISSING, { timeout: BIND_TIMEOUT });

  const refused = reads.seen;
  await reads.release();
  await trashRow(ada, docId).click();
  await expect(editorRoot(ada, docId), 'a click on the row reads the note again').toContainText(BODY, { timeout: BIND_TIMEOUT });
  expect(reads.seen, 'one more read').toBeGreaterThan(refused);
  await expect(editorRoot(ada, docId), 'read-only').toHaveAttribute('contenteditable', 'false');
  await expect(ui.title(ada, docId), 'with its title').toHaveText(TITLE);
  await expect(ada.page.getByText(TRASH_COPY.trashedNote, { exact: true }), 'the 30-day promise').toBeVisible();
  await expect(ui.pane(ada, docId), 'the error is gone').not.toContainText(MISSING);
});

test('j05-restore: a restore with no read on its way, and a click on the open note’s row, are as before @p:note-5', async ({ actors, stack }) => {
  const { ada, docId } = await trashedNote(actors, stack, 'one owner trashes and restores her own note');
  const reads = await new Gate('pass').install(ada, isTrashRead(docId));
  await openTrash(ada, docId);
  await expect(editorRoot(ada, docId), 'the content shows').toContainText(BODY, { timeout: BIND_TIMEOUT });
  await expect(ada.page.getByText(TRASH_COPY.trashedNote, { exact: true }), 'the 30-day promise').toBeVisible();

  let before = reads.seen;
  await trashRow(ada, docId).click();
  await frames(ada);
  expect(reads.seen, 'a click on the Trash row of a note whose content shows reads nothing again').toBe(before);

  ada.expectReconnects(1, docId);
  await restoreFromRow(ada, docId);
  await expect(noteRow(ada, docId), 'back in the notes').toBeVisible({ timeout: PEER_MS });
  await expectLive(ada, docId, 'the restored note opens live');
  expect(await sentencesSeen(ada), 'neither sentence ever showed in the pane').toEqual([]);

  await ada.declareRemount(docId);
  before = reads.seen;
  await noteRow(ada, docId).click();
  await frames(ada);
  expect(reads.seen, 'a click on the open live note’s row reads nothing from Trash').toBe(before);
  await ui.expectNoRemount(ada, docId, 'a click on the open note’s row');
  await typeAfterRestore(ada, docId);
});
