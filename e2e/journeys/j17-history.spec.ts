// j17-history (T6.3, T9.42; A§14): the History view. More actions → Version history turns the editor pane into a
// 280 px version list beside the selected version, shown as the note (a read-only editor) with Compare with current
// off; naming the current note is a small disclosure; Restore asks through moss's ConfirmationDialog by name.
// A restore while a peer types keeps the peer's insert and a comment's anchor; a failed fetch says so.
import { readFileSync } from 'node:fs';
import type { Locator } from '@playwright/test';
import type { LexicalEditor } from 'lexical';
import type { Actor, Actors } from '../lib/actors.ts';
import {
  ACTION_FEEDBACK_ATTR, BODY_BINDING_ATTR, BOTTOM_REGION_ATTR, CONNECTION_BANNER_ATTR, ROLE_BAND_ATTR, DOC_STATE_ATTR, HISTORY_BUTTON_ATTR, HISTORY_VIEW_ATTR, LEXICAL_EDITOR_SELECTOR, paneSelector,
  RESTORE_NOTICE_ATTR, VERSION_BADGE_ATTR, VERSION_CONTENT_ATTR, VERSION_ID_ATTR, VERSION_ROW_ATTR, VERSION_TITLE_ATTR,
} from '../lib/contract.ts';
import { grantDoc, linkDoc } from '../lib/grants.ts';
import { expect, test, ui } from '../lib/test.ts';

const SEED = 'The quick brown fox jumps over the lazy dog.\n\nA second line for the peer.';
const BIND_TIMEOUT = 15_000;
const PEER_TIMEOUT = 10_000;
const COMMENT_KEY = 'ControlOrMeta+Shift+A';
const SUBMIT = 'ControlOrMeta+Enter';
const IMAGE = 'pattern.png';
const IMAGE_MD = `![A test card](assets/${IMAGE})`;

interface Version { id: string; kind: string; name: string | null; createdAt: number; title: string }

async function createNote(actor: Actor, baseUrl: string, title = 'History note', image = false, seed = SEED): Promise<string> {
  // The image leads, so the body still ends in text a peer types after.
  const markdown = image ? `${IMAGE_MD}\n\n${seed}` : seed;
  const created = await actor.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown, title } });
  expect(created.status()).toBe(201);
  const id = ((await created.json()) as { doc: { id: string } }).doc.id;
  if (image) {
    // Declared setup: the note's uploaded image, through the asset API, before anyone opens the note.
    const uploaded = await actor.context.request.post(`/api/docs/${id}/assets?filename=${IMAGE}`, {
      headers: { origin: baseUrl, 'content-type': 'image/png' }, data: readFileSync(new URL(`../fixtures/media/${IMAGE}`, import.meta.url)),
    });
    expect(uploaded.status(), 'the image is uploaded').toBe(201);
  }
  return id;
}

/** Ada's note, open and live, with Ben on it at editor (granted as declared setup). */
async function sharedNote(
  actors: Actors, baseUrl: string, { title, severable = false, image = false, seed }: { title?: string; severable?: boolean; image?: boolean; seed?: string } = {},
) {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal);
  const id = await createNote(ada, baseUrl, title, image, seed);
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id);
  await ada.observeEditor(id);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, id, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { path: `/d/${id}`, severable });
  await expect(ben.page.locator(paneSelector(id))).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(ben, id)).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await ben.observeEditor(id);
  await actors.requireDistinct(2);
  return { id, ada, ben, adaPrincipal };
}

/** More actions → Version history (T9.30). */
const pressHistory = async (actor: Actor, id: string): Promise<void> => (await ui.openNoteMenu(actor, id)).locator(`[${HISTORY_BUTTON_ATTR}]`).click();
const historyView = (actor: Actor, id: string): Locator => ui.pane(actor, id).locator(`[${HISTORY_VIEW_ATTR}]`);
const rows = (actor: Actor, id: string): Locator => historyView(actor, id).locator(`[${VERSION_ROW_ATTR}]`);
const content = (actor: Actor, id: string): Locator => historyView(actor, id).locator(`[${VERSION_CONTENT_ATTR}]`);

/** History from More actions: the pane shows the view, settled past loading. */
async function openHistory(actor: Actor, id: string): Promise<Locator> {
  await pressHistory(actor, id);
  const view = historyView(actor, id);
  await expect(view, `${actor.label}: History opens in the editor pane`).toBeVisible();
  await expect(view, `${actor.label}: the versions load`).not.toHaveAttribute(HISTORY_VIEW_ATTR, 'loading', { timeout: BIND_TIMEOUT });
  return view;
}

async function closeHistory(actor: Actor, id: string): Promise<void> {
  await historyView(actor, id).getByRole('button', { name: 'Back to note', exact: true }).click();
  await expect(historyView(actor, id)).toHaveCount(0);
  await expect(ui.body(actor, id), `${actor.label}: the note is back`).toBeVisible();
}

/** Opens the naming disclosure unless it is open: the version-name field. */
async function nameField(actor: Actor, id: string): Promise<Locator> {
  const view = historyView(actor, id);
  const field = view.getByRole('textbox', { name: 'Version name', exact: true });
  if (!(await field.isVisible())) await view.getByRole('button', { name: 'Save named version', exact: true }).click();
  await expect(field).toBeVisible();
  return field;
}

/** Saves a named version of the current note from the open view, through its disclosure. */
async function saveNamed(actor: Actor, id: string, name: string): Promise<void> {
  const view = historyView(actor, id);
  await (await nameField(actor, id)).fill(name);
  await view.getByRole('button', { name: 'Save version', exact: true }).click();
  await expect(rows(actor, id).filter({ hasText: name }), `${actor.label}: "${name}" is listed`).toHaveCount(1, { timeout: BIND_TIMEOUT });
}

const row = (actor: Actor, id: string, text: string): Locator => rows(actor, id).filter({ hasText: text });

async function listed(actor: Actor, id: string): Promise<Version[]> {
  const response = await actor.context.request.get(`/api/docs/${id}/versions`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { versions: Version[] }).versions;
}

/** Selects `needle` in an editable body through the editor. */
async function select(actor: Actor, id: string, needle: string): Promise<void> {
  await ui.body(actor, id).evaluate((element, needle) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const node = [...editor.getEditorState()._nodeMap.values()].find((n) => n.getType() === 'text' && n.getTextContent().includes(needle));
      if (!node) throw new Error(`no text node holds "${needle}"`);
      const at = node.getTextContent().indexOf(needle);
      (node as unknown as { select(a: number, b: number): void }).select(at, at + needle.length);
    }, { discrete: true });
  }, needle);
}

/** Puts the caret at the end of the block holding `needle`. */
async function caretAfter(actor: Actor, id: string, needle: string): Promise<void> {
  await ui.body(actor, id).evaluate((element, needle) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const node = [...editor.getEditorState()._nodeMap.values()].find((n) => n.getType() === 'text' && n.getTextContent().includes(needle));
      if (!node) throw new Error(`no text node holds "${needle}"`);
      const end = node.getTextContent().length;
      (node as unknown as { select(a: number, b: number): void }).select(end, end);
    }, { discrete: true });
  }, needle);
}

/** The text each comment highlight paints in this actor's body. */
const painted = (actor: Actor, id: string) => ui.body(actor, id).evaluate((root) => {
  const out: string[] = [];
  CSS.highlights.forEach((highlight, name) => {
    if (!/^moss-comment-\d+$/.test(name)) return;
    highlight.forEach((range) => {
      if (!range.collapsed && root.contains(range.startContainer)) out.push((range as Range).toString());
    });
  });
  return out.sort();
});

async function comment(actor: Actor, text: string): Promise<void> {
  await actor.page.keyboard.press(COMMENT_KEY);
  const composer = actor.page.getByRole('dialog', { name: 'Add comment' });
  await expect(composer, `${actor.label}: Cmd+Shift+A opens the composer`).toBeVisible();
  await actor.page.keyboard.type(text);
  await actor.page.keyboard.press(SUBMIT);
  await expect(composer).toBeHidden();
}

const bodyText = (actor: Actor, id: string) => ui.fieldText(actor, id, 'body');

test('j17-history: an auto version is written within seconds of the last socket closing, and History lists it @p:mean-3', async ({ actors, stack }) => {
  const { id, ada, ben, adaPrincipal } = await sharedNote(actors, stack.baseUrl);
  await ui.typeBody(ben, id, ' Ben edits before leaving.');
  await ui.waitAcked(ben, id);
  await expect.poll(() => bodyText(ada, id), { timeout: PEER_TIMEOUT }).toContain('Ben edits before leaving.');
  const before = (await listed(ada, id)).length;

  // Every actor leaves the doc: the DocDO's last socket closes.
  await ben.page.close();
  await ada.page.close();
  const closedAt = Date.now();
  let auto: Version | undefined;
  await expect.poll(async () => {
    const versions = await listed(ada, id);
    auto = versions.find((version) => version.kind === 'auto');
    return versions.length > before && auto !== undefined;
  }, { message: 'an auto version is written once the last socket closes', timeout: 5_000, intervals: [250] }).toBe(true);
  expect(Date.now() - closedAt, 'within a few seconds of the last socket closing').toBeLessThan(5_000);
  expect(auto!.createdAt, 'written after the close, not before').toBeGreaterThanOrEqual(closedAt - 2_000);

  // Ada comes back: History lists it with its badge, and its content holds Ben's edit.
  const again = await actors.open(adaPrincipal, { path: `/d/${id}`, label: 'ada-again' });
  await ui.waitLive(again, id);
  await openHistory(again, id);
  const autoRow = historyView(again, id).locator(`[${VERSION_ROW_ATTR}][${VERSION_ID_ATTR}="${auto!.id}"]`);
  await expect(autoRow, 'the auto version is listed').toHaveCount(1);
  await expect(autoRow).toHaveAttribute(VERSION_ROW_ATTR, 'auto');
  await expect(historyView(again, id).locator(`[${VERSION_BADGE_ATTR}]`), 'no coloured category chip on any row').toHaveCount(0);
  await autoRow.click();
  await expect(content(again, id), 'the version opens as the note').toHaveAttribute(VERSION_CONTENT_ATTR, 'view');
  await expect(content(again, id), 'the version holds the last edit').toContainText('Ben edits before leaving.');
  await closeHistory(again, id);
});

test('j17-history: a first named checkpoint from the empty state and one from the list; View is read-only, Diff shows the peer\'s change, both with the full title @p:mean-3 @evidence', async ({ actors, stack }) => {
  const longTitle = `${'A long title that keeps going '.repeat(8)}to its very last words`;
  expect(longTitle.length, 'the title is past the 200 characters a version lists with').toBeGreaterThan(220);
  const { id, ada, ben } = await sharedNote(actors, stack.baseUrl, { title: longTitle, image: true });

  const view = await openHistory(ada, id);
  await expect(view, 'no version yet: the empty state').toHaveAttribute(HISTORY_VIEW_ATTR, 'empty');
  await expect(view.getByText('No versions yet', { exact: true }), 'a quiet empty state').toBeVisible();
  await actors.checkpoint('history-empty');
  await saveNamed(ada, id, 'First checkpoint');
  await expect(view).toHaveAttribute(HISTORY_VIEW_ATTR, 'ready');
  await expect(row(ada, id, 'First checkpoint')).toHaveAttribute(VERSION_ROW_ATTR, 'named');
  await expect(content(ada, id), 'the saved version opens as the note').toHaveAttribute(VERSION_CONTENT_ATTR, 'view');
  await expect(compare(ada, id), 'with Compare off').toHaveAttribute('aria-pressed', 'false');

  // Ben changes the note while Ada looks at the version.
  // The note leads with an image, so Ben's caret goes to the end of the text, not to wherever a click lands.
  await ui.body(ben, id).getByText('A second line for the peer.').click();
  await caretAfter(ben, id, 'for the peer.');
  await ben.page.keyboard.type(' Ben was here.');
  ben.typed({ docId: id, field: 'body', text: ' Ben was here.', ordered: true });
  await ui.waitAcked(ben, id);

  await row(ada, id, 'First checkpoint').click();
  await compare(ada, id).click();
  await expect(compare(ada, id)).toHaveAttribute('aria-pressed', 'true');
  const diff = content(ada, id);
  await expect(diff).toHaveAttribute(VERSION_CONTENT_ATTR, 'diff');
  await expect(diff, 'the comparison says its direction').toContainText('since this version');
  await expect(diff.locator('ins').filter({ hasText: 'Ben was here.' }), "Diff vs current shows Ben's change as added since").toHaveCount(1, { timeout: PEER_TIMEOUT });
  await expect(diff.locator(`[${VERSION_TITLE_ATTR}]`), 'Diff shows the whole title').toHaveText(longTitle);
  await actors.checkpoint('history-diff');

  await compare(ada, id).click();
  const shown = content(ada, id);
  await expect(shown).toHaveAttribute(VERSION_CONTENT_ATTR, 'view');
  await expect(shown.locator(`[${VERSION_TITLE_ATTR}]`), 'View shows the whole title').toHaveText(longTitle);
  // moss's editor wrapper carries the Lexical attribute too; the root is the one with contenteditable.
  const editor = shown.locator(`${LEXICAL_EDITOR_SELECTOR}[contenteditable]`);
  await expect(editor, 'View renders the version in a read-only editor').toHaveAttribute('contenteditable', 'false');
  await expect(editor).toContainText('The quick brown fox jumps over the lazy dog.');
  await expect(editor, 'as it was: without Ben\'s later change').not.toContainText('Ben was here.');
  // The version's uploaded image loads from the note's own asset route.
  const image = shown.locator(`img[src*="/assets/${IMAGE}"]`);
  await expect(image, 'View renders the version\'s uploaded image').toHaveCount(1);
  await expect(image, 'from the note\'s asset route').toHaveAttribute('src', new RegExp(`/api/docs/${id}/assets/${IMAGE}`));
  await image.scrollIntoViewIfNeeded();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0), {
    message: 'the image decodes', timeout: PEER_TIMEOUT,
  }).toBe(true);
  await editor.click();
  await ada.page.keyboard.type('nope');
  await expect(editor, 'typing changes nothing').not.toContainText('nope');
  await actors.checkpoint('history-view');

  // A second named version from the non-empty list.
  await saveNamed(ada, id, 'Second checkpoint');
  await expect(rows(ada, id).filter({ hasText: 'checkpoint' }), 'both named versions, newest first').toHaveText([/Second checkpoint/, /First checkpoint/]);
  await closeHistory(ada, id);
  expect(await bodyText(ada, id), 'the live note was never touched by the view').toContain('Ben was here.');
  expect(await bodyText(ada, id)).not.toContain('nope');
});

test('j17-history: a restore while the peer types keeps the peer\'s insert and the comment\'s anchor @p:mean-3 @evidence', async ({ actors, stack }) => {
  const { id, ada, ben } = await sharedNote(actors, stack.baseUrl, { severable: true });
  await select(ada, id, 'quick brown');
  await comment(ada, 'Keep me through a restore');
  for (const actor of [ada, ben]) await expect.poll(() => painted(actor, id), { message: `${actor.label}: the comment paints`, timeout: PEER_TIMEOUT }).toEqual(['quick brown']);

  await openHistory(ada, id);
  await saveNamed(ada, id, 'Before the change');
  await closeHistory(ada, id);

  // Ada changes the second line after the version; the restore takes it back out.
  await ui.typeBody(ada, id, ' Ada added this.');
  const adaLine = actors.typed.findIndex((entry) => entry.text === ' Ada added this.');
  actors.typed.splice(adaLine, 1);
  await ui.waitAcked(ada, id);
  await expect.poll(() => bodyText(ben, id), { timeout: PEER_TIMEOUT }).toContain('Ada added this.');

  // Ben types in the first line while Ada restores: his frames are in flight until after the restore lands.
  const sever = ben.sever;
  if (!sever) throw new Error('ben is not severable');
  ben.expectReconnects(2, id);
  sever.hold(id);
  await caretAfter(ben, id, 'lazy dog.');
  await ben.page.keyboard.type(' Ben keeps this.');
  ben.typed({ docId: id, field: 'body', text: ' Ben keeps this.', ordered: false });
  await expect(ui.body(ben, id), 'Ben sees his own words').toContainText('Ben keeps this.');
  const serverHas = await ada.context.request.get(`/api/docs/${id}/content`);
  expect(serverHas.status()).toBe(200);
  expect(await serverHas.text(), "Ben's words are still in flight: the server does not have them before the restore").not.toContain('Ben keeps this.');

  const view = await openHistory(ada, id);
  await row(ada, id, 'Before the change').click();
  await view.getByRole('button', { name: 'Restore', exact: true }).click();
  const dialog = ada.page.locator('[data-remote-web-surface-blocking-dialog]');
  await expect(dialog, "Restore asks through moss's ConfirmationDialog").toBeVisible();
  await actors.checkpoint('history-restore-confirm');
  await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(historyView(ada, id), 'the restored note is shown').toHaveCount(0, { timeout: BIND_TIMEOUT });
  await expect.poll(() => bodyText(ada, id), { message: "the restore takes out Ada's later change", timeout: PEER_TIMEOUT }).not.toContain('Ada added this.');

  sever.deliverHeld();
  for (const actor of [ada, ben]) {
    await expect.poll(() => bodyText(actor, id), { message: `${actor.label}: Ben's insert survives the restore`, timeout: PEER_TIMEOUT })
      .toContain('The quick brown fox jumps over the lazy dog. Ben keeps this.');
    await expect.poll(() => bodyText(actor, id), { timeout: PEER_TIMEOUT }).not.toContain('Ada added this.');
    await expect.poll(() => painted(actor, id), { message: `${actor.label}: the comment keeps its anchor`, timeout: PEER_TIMEOUT }).toEqual(['quick brown']);
  }
  await ui.waitAcked(ben, id);
  await actors.checkpoint('history-restored');

  // The restore is in the history: its restore point and the auto version after it.
  await openHistory(ada, id);
  const point = historyView(ada, id).locator(`[${VERSION_ROW_ATTR}="restore-point"]`);
  await expect(point, 'the restore point is listed').toHaveCount(1);
  await expect(point, 'named in words, not a chip').toContainText('Before a restore');
  await closeHistory(ada, id);
});

const CODE = 'const answer = 42;';
const codeField = (actor: Actor, id: string): Locator => ui.body(actor, id).locator('textarea.moss-codeblock-textarea');
/** Every code block's text as the editor holds it. */
const codes = (actor: Actor, id: string) => ui.body(actor, id).evaluate((element) => {
  const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
  return editor.read(() => [...editor.getEditorState()._nodeMap.values()]
    .filter((node) => node.getType() === 'code-block' && node.isAttached())
    .map((node) => (node as unknown as { getCode(): string }).getCode()));
});

/** Opens the note's code block and puts the caret in its text at `at` (the end when omitted). */
async function codeCaret(actor: Actor, id: string, at?: number): Promise<void> {
  await ui.body(actor, id).locator('.moss-codeblock-pre').click();
  const field = codeField(actor, id);
  await expect(field, `${actor.label}: the code field is writable`).toHaveJSProperty('readOnly', false, { timeout: PEER_TIMEOUT });
  await field.evaluate((element: HTMLTextAreaElement, at) => {
    element.focus();
    const offset = at ?? element.value.length;
    element.setSelectionRange(offset, offset);
  }, at);
}

const serverText = async (actor: Actor, id: string): Promise<string> => {
  const response = await actor.context.request.get(`/api/docs/${id}/content`);
  expect(response.status()).toBe(200);
  return response.text();
};

/** Ada restores `name` while Ben types `text` across her confirm click: his head reaches the server first. */
async function restoreAcross(actors: Actors, ada: Actor, ben: Actor, id: string, name: string, text: string, head: string): Promise<void> {
  const view = await openHistory(ada, id);
  await row(ada, id, name).click();
  // Opening Restore is the base: what anyone types from now on is kept.
  await view.getByRole('button', { name: 'Restore', exact: true }).click();
  const dialog = ada.page.locator('[data-remote-web-surface-blocking-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog, 'the dialog says others keep their typing').toContainText('anything others type from now on is kept');
  const typing = ben.page.keyboard.type(text, { delay: 90 });
  await expect.poll(() => serverText(ada, id), { message: "the head of Ben's typing reaches the server before the restore", timeout: PEER_TIMEOUT }).toContain(head);
  await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(historyView(ada, id), 'the restored note is shown').toHaveCount(0, { timeout: BIND_TIMEOUT });
  await typing;
  await actors.checkpoint(`history-restore-across-${name.toLowerCase().replace(/\W+/g, '-')}`);
}

test('j17-history: a peer typing across the restore click keeps his whole words, in the body and in a code block @p:mean-3 @evidence', async ({ actors, stack }) => {
  const seed = `The quick brown fox jumps over the lazy dog.\n\n\`\`\`js\n${CODE}\n\`\`\`\n\nA second line for the peer.`;
  const { id, ada, ben } = await sharedNote(actors, stack.baseUrl, { seed });
  await openHistory(ada, id);
  await saveNamed(ada, id, 'First checkpoint');
  await closeHistory(ada, id);

  // Ada changes the second line after the version; the restore takes it back out.
  await ui.body(ada, id).getByText('A second line for the peer.').click();
  await caretAfter(ada, id, 'for the peer.');
  await ada.page.keyboard.type(' Ada added this.');
  await ui.waitAcked(ada, id);
  await expect.poll(() => bodyText(ben, id), { timeout: PEER_TIMEOUT }).toContain('Ada added this.');

  // Ben types a sentence in the first line at 90 ms a key, across Ada's confirm click.
  const words = ' Ben keeps typing this sentence right across the restore.';
  await ui.body(ben, id).getByText('lazy dog.').click();
  await caretAfter(ben, id, 'lazy dog.');
  await restoreAcross(actors, ada, ben, id, 'First checkpoint', words, ' Ben ke');
  ben.typed({ docId: id, field: 'body', text: words, ordered: true });
  await ui.waitAcked(ben, id);
  for (const actor of [ada, ben]) {
    await expect.poll(() => bodyText(actor, id), { message: `${actor.label}: Ben's whole sentence survives, in place`, timeout: PEER_TIMEOUT })
      .toContain(`The quick brown fox jumps over the lazy dog.${words}`);
    await expect.poll(() => bodyText(actor, id), { message: `${actor.label}: Ada's later change is gone`, timeout: PEER_TIMEOUT }).not.toContain('Ada added this.');
  }
  expect(await serverText(ada, id), 'the server holds the whole sentence').toContain(`lazy dog.${words}`);

  // The same in a code block: a second checkpoint, Ada's later code change, Ben typing at the code's start.
  await openHistory(ada, id);
  await saveNamed(ada, id, 'Second checkpoint');
  await closeHistory(ada, id);
  await codeCaret(ada, id);
  await ada.page.keyboard.type(' // ada');
  await expect.poll(() => codes(ben, id), { timeout: PEER_TIMEOUT }).toEqual([`${CODE} // ada`]);

  const code = '/* peer types here */ ';
  await codeCaret(ben, id, 0);
  await restoreAcross(actors, ada, ben, id, 'Second checkpoint', code, '/* peer');
  for (const actor of [ada, ben]) {
    await expect.poll(() => codes(actor, id), { message: `${actor.label}: Ben's whole insert survives at the code's start`, timeout: PEER_TIMEOUT })
      .toEqual([`${code}${CODE}`]);
  }
  await ui.waitAcked(ben, id);
  expect(await serverText(ada, id), 'the server holds the whole insert').toContain(`${code}${CODE}`);
  await expect.poll(() => bodyText(ben, id), { message: 'the body keeps Ben\'s sentence', timeout: PEER_TIMEOUT }).toContain(words.trim());
});

test('j17-history: a versions fetch that fails shows an error, never "No checkpoints"; a version left mid-load still loads @p:mean-3', async ({ actors, stack }) => {
  const { id, ada } = await sharedNote(actors, stack.baseUrl);
  const versionsPath = `/api/docs/${id}/versions`;
  ada.expectHttp(429, versionsPath);
  const isVersions = (url: URL) => url.pathname === versionsPath;
  await ada.page.route(isVersions, (route) =>
    route.fulfill({ status: 429, contentType: 'application/json', body: JSON.stringify({ error: 'rate-limited' }) }));
  await pressHistory(ada, id);
  const view = historyView(ada, id);
  await expect(view, 'the failed fetch is an error state').toHaveAttribute(HISTORY_VIEW_ATTR, 'error', { timeout: BIND_TIMEOUT });
  await expect(view.getByRole('alert'), 'said in words').toContainText('could not be loaded');
  await expect(view.getByText('No versions yet'), 'never the empty state').toHaveCount(0);
  await expect(view.getByRole('button', { name: 'Save named version', exact: true }), 'nothing offers a first checkpoint over an unknown list').toHaveCount(0);

  await ada.page.unroute(isVersions);
  await view.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(view, 'a retry loads the real list').toHaveAttribute(HISTORY_VIEW_ATTR, 'empty', { timeout: BIND_TIMEOUT });
  await expect(view.getByText('No versions yet', { exact: true })).toBeVisible();

  // Moving between versions while one is still loading never leaves it stuck loading.
  await saveNamed(ada, id, 'Version one');
  await saveNamed(ada, id, 'Version two');
  // Opened afresh, only the newest version is loaded.
  await closeHistory(ada, id);
  const fresh = await openHistory(ada, id);
  await expect(row(ada, id, 'Version two')).toHaveAttribute('aria-pressed', 'true');
  await expect(content(ada, id)).toBeVisible({ timeout: BIND_TIMEOUT });
  const oneVersion = new RegExp(`^${versionsPath}/[^/]+$`);
  const isOneVersion = (url: URL) => oneVersion.test(url.pathname);
  await ada.page.route(isOneVersion, async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    await route.continue().catch(() => undefined);
  });
  await row(ada, id, 'Version one').click();
  await row(ada, id, 'Version two').click();
  await row(ada, id, 'Version one').click();
  await expect(row(ada, id, 'Version one')).toHaveAttribute('aria-pressed', 'true');
  await expect(content(ada, id), 'the version comes back loaded, never stuck loading').toContainText('The quick brown fox', { timeout: BIND_TIMEOUT });
  await expect(fresh.getByText('Loading version…')).toHaveCount(0);
  await ada.page.unroute(isOneVersion);
  await closeHistory(ada, id);
});

/** The version's markdown as the API keeps it. */
async function versionMarkdown(actor: Actor, id: string, name: string): Promise<string> {
  const version = (await listed(actor, id)).find((v) => v.name === name);
  expect(version, `"${name}" is stored`).toBeDefined();
  const response = await actor.context.request.get(`/api/docs/${id}/versions/${encodeURIComponent(version!.id)}`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { version: { markdown: string } }).version.markdown;
}

const compare = (actor: Actor, id: string): Locator => historyView(actor, id).getByRole('button', { name: 'Compare with current', exact: true });

/** Every request this actor's page sends that `match` picks, as they are sent. */
function requests(actor: Actor, match: (method: string, path: string) => boolean): string[] {
  const seen: string[] = [];
  actor.page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (match(request.method(), path)) seen.push(`${request.method()} ${path}`);
  });
  return seen;
}

test('j17-history: a named save and Diff vs current wait until this tab\'s typing is acked, and refuse without sending when it never is @p:mean-3', async ({ actors, stack }) => {
  const { id, ben } = await sharedNote(actors, stack.baseUrl, { severable: true });
  const sever = ben.sever;
  if (!sever) throw new Error('ben is not severable');
  // Each hold leaves Ben's resyncs unanswered, so his socket may go silent and reconnect once per hold.
  ben.expectReconnects(3, id);
  const versionsPath = `/api/docs/${id}/versions`;
  const saves = requests(ben, (method, path) => method === 'POST' && path === versionsPath);
  const reads = requests(ben, (method, path) => method === 'GET' && path === `/api/docs/${id}/content`);

  // A save while Ben's words are still in flight: nothing is posted until the DocDO acks them, and the version has them.
  sever.hold(id);
  await ui.body(ben, id).getByText('A second line for the peer.').click();
  await caretAfter(ben, id, 'for the peer.');
  await ben.page.keyboard.type(' Unsent words.');
  ben.typed({ docId: id, field: 'body', text: ' Unsent words.', ordered: false });
  const view = await openHistory(ben, id);
  await (await nameField(ben, id)).fill('Held save');
  const save = view.locator('form button[type="submit"]');
  await save.click();
  await expect(save, 'the save waits, busy').toBeDisabled();
  await expect(save, 'and says so').toHaveText('Saving…');
  await ben.page.waitForTimeout(1_500);
  expect(saves, 'no save is posted while Ben\'s typing is unacked').toEqual([]);
  sever.deliverHeld();
  await expect(row(ben, id, 'Held save'), 'the save lands once the typing is acked').toHaveCount(1, { timeout: BIND_TIMEOUT });
  expect(saves, 'one save, after the ack').toHaveLength(1);
  expect(await versionMarkdown(ben, id, 'Held save'), 'the saved version holds the typing').toContain('for the peer. Unsent words.');
  await closeHistory(ben, id);

  // Diff vs current reads the note only once Ben's later typing is acked, so it shows it.
  sever.hold(id);
  await caretAfter(ben, id, 'Unsent words.');
  await ben.page.keyboard.type(' Diffed words.');
  ben.typed({ docId: id, field: 'body', text: ' Diffed words.', ordered: false });
  const readsBefore = reads.length;
  await openHistory(ben, id);
  await expect(row(ben, id, 'Held save')).toHaveAttribute('aria-pressed', 'true');
  await compare(ben, id).click();
  await ben.page.waitForTimeout(1_500);
  expect(reads.length, 'the current note is not read while Ben\'s typing is unacked').toBe(readsBefore);
  sever.deliverHeld();
  await expect(content(ben, id).locator('ins').filter({ hasText: 'Diffed words.' }), 'the diff shows the typing as added since').toHaveCount(1, { timeout: BIND_TIMEOUT });
  await closeHistory(ben, id);

  // Typing that is never acked: the save says so and sends nothing, and so does the diff.
  sever.hold(id);
  await caretAfter(ben, id, 'Diffed words.');
  await ben.page.keyboard.type(' Never acked.');
  ben.typed({ docId: id, field: 'body', text: ' Never acked.', ordered: false });
  const savesBefore = saves.length;
  const readsBeforeRefusal = reads.length;
  const refused = await openHistory(ben, id);
  await compare(ben, id).click();
  await expect(refused.getByRole('alert').first(), 'Compare with current refuses an unsynced note').toContainText('not synced', { timeout: BIND_TIMEOUT });
  expect(reads.length, 'the refused diff read nothing').toBe(readsBeforeRefusal);
  await (await nameField(ben, id)).fill('Refused save');
  await refused.getByRole('button', { name: 'Save version', exact: true }).click();
  await expect(refused.locator('form').getByRole('alert'), 'the save refuses an unsynced note').toContainText('not synced', { timeout: BIND_TIMEOUT });
  expect(saves.length, 'the refused save posted nothing').toBe(savesBefore);
  expect((await listed(ben, id)).map((v) => v.name), 'and no version was created').not.toContain('Refused save');
  sever.deliverHeld();
  await ui.waitAcked(ben, id);
  await closeHistory(ben, id);
});

test('j17-history: View shows a property-less note that starts with a rule whole, and still omits real frontmatter @p:mean-3', async ({ actors, stack }) => {
  const golden = readFileSync(new URL('../../packages/sync/src/converter/fixtures/goldens/leading-rule.export.md', import.meta.url), 'utf8');
  const { id, ada, adaPrincipal } = await sharedNote(actors, stack.baseUrl, { title: 'Leading rule', seed: golden });
  await openHistory(ada, id);
  await saveNamed(ada, id, 'Rules');
  const editor = content(ada, id).locator(`${LEXICAL_EDITOR_SELECTOR}[contenteditable]`);
  await expect(editor, 'the prose between the leading rules shows').toContainText('A body that starts with a rule, with no frontmatter before it.');
  await expect(editor).toContainText('title: not frontmatter');
  await expect(editor).toContainText('Text after the YAML-looking lines.');
  await expect(editor.locator('hr'), 'every rule shows, the leading one too').toHaveCount(3);
  await closeHistory(ada, id);

  // A note with properties: View shows the body, never the YAML.
  const withProperties = await createNote(ada, stack.baseUrl, 'Properties note', false, '---\nstatus: draft\n---\nThe body under its properties.');
  const again = await actors.open(adaPrincipal, { path: `/d/${withProperties}`, label: 'ada-properties' });
  await ui.waitLive(again, withProperties);
  await openHistory(again, withProperties);
  await saveNamed(again, withProperties, 'With properties');
  const shown = content(again, withProperties).locator(`${LEXICAL_EDITOR_SELECTOR}[contenteditable]`);
  await expect(shown).toContainText('The body under its properties.');
  await expect(shown, 'the properties are not shown as body text').not.toContainText('status: draft');
  await expect(shown.locator('hr'), 'nor as rules').toHaveCount(0);
  await closeHistory(again, withProperties);
});

const UNDO_KEY = 'ControlOrMeta+z';
const feedback = (actor: Actor, id: string): Locator => ui.pane(actor, id).locator(`[${ACTION_FEEDBACK_ATTR}]`);
const restoreNotice = (actor: Actor, id: string): Locator => ui.pane(actor, id).locator(`[${RESTORE_NOTICE_ATTR}]`);

/** Ada restores the version named `name` from History and confirms. */
async function restoreNamed(ada: Actor, id: string, name: string): Promise<void> {
  const view = await openHistory(ada, id);
  await row(ada, id, name).click();
  await view.getByRole('button', { name: 'Restore', exact: true }).click();
  const dialog = ada.page.locator('[data-remote-web-surface-blocking-dialog]');
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(historyView(ada, id), 'the restored note is shown').toHaveCount(0, { timeout: BIND_TIMEOUT });
}

/** The note is back to SEED in this window. */
async function expectSeed(actor: Actor, id: string): Promise<void> {
  await expect.poll(async () => {
    const text = await bodyText(actor, id);
    return text.includes('The quick brown fox jumps over the lazy dog.') && text.includes('A second line for the peer.') && !text.includes('added this');
  }, { message: `${actor.label}: the restore lands`, timeout: PEER_TIMEOUT }).toBe(true);
}

test('j17-history: after a restore, Cmd+Z twice leaves the restored text untouched for the restorer and a peer, and "Restored version" confirms it @p:mean-3 @evidence', async ({ actors, stack }) => {
  const { id, ada, ben } = await sharedNote(actors, stack.baseUrl);
  await openHistory(ada, id);
  await saveNamed(ada, id, 'Before the change');
  await closeHistory(ada, id);

  // After the version both change the note in steps of their own: a typed line and a deleted word each. The restore
  // takes all of it back; an undo step replayed afterwards would write text that was in no version.
  await ui.body(ada, id).getByText('A second line for the peer.').click();
  await caretAfter(ada, id, 'for the peer.');
  await ada.page.keyboard.type(' Ada added this.');
  await ada.page.waitForTimeout(1_200);
  await select(ada, id, 'second ');
  await ada.page.keyboard.press('Backspace');
  await ui.body(ben, id).getByText('lazy dog.').click();
  await caretAfter(ben, id, 'lazy dog.');
  await ben.page.keyboard.type(' Ben added this.');
  await ben.page.waitForTimeout(1_200);
  await select(ben, id, 'brown ');
  await ben.page.keyboard.press('Backspace');
  await ui.waitAcked(ada, id);
  await ui.waitAcked(ben, id);
  for (const actor of [ada, ben]) {
    await expect.poll(() => bodyText(actor, id), { timeout: PEER_TIMEOUT }).toContain('Ada added this.');
    await expect.poll(() => bodyText(actor, id), { timeout: PEER_TIMEOUT }).toContain('Ben added this.');
  }

  await restoreNamed(ada, id, 'Before the change');
  const pill = feedback(ada, id);
  await expect(pill, "the restore is confirmed in moss's feedback pill").toContainText('Restored version', { timeout: 2_000 });
  await expect(pill.getByRole('button', { name: 'Undo', exact: true }), 'with its Undo').toBeVisible();
  await actors.checkpoint('history-restored-pill');
  for (const actor of [ada, ben]) await expectSeed(actor, id);
  await expect(restoreNotice(ada, id), 'the restorer is not told of her own restore').toHaveCount(0);
  await expect(pill, "the pill clears as moss's does").toHaveCount(0, { timeout: 4_000 });
  const restored = await bodyText(ada, id);
  const served = await serverText(ada, id);

  for (const actor of [ada, ben]) {
    await ui.body(actor, id).getByText('The quick').click();
    await actor.page.keyboard.press(UNDO_KEY);
    await actor.page.waitForTimeout(300);
    await actor.page.keyboard.press(UNDO_KEY);
  }
  await ada.page.waitForTimeout(1_500);
  for (const actor of [ada, ben]) {
    expect(await bodyText(actor, id), `${actor.label}: Cmd+Z twice after the restore changes nothing`).toBe(restored);
  }
  await ui.waitAcked(ada, id);
  await ui.waitAcked(ben, id);
  expect(await serverText(ada, id), 'and nothing reaches the server').toBe(served);
  await actors.checkpoint('history-restored-after-undo-keys');
});

test('j17-history: Undo in the "Restored version" pill brings back the note as it was before the restore, in every window @p:mean-3 @evidence', async ({ actors, stack }) => {
  const { id, ada, ben } = await sharedNote(actors, stack.baseUrl);
  await openHistory(ada, id);
  await saveNamed(ada, id, 'Before the change');
  await closeHistory(ada, id);
  await ui.typeBody(ada, id, ' Ada added this.');
  await ui.waitAcked(ada, id);
  await expect.poll(() => bodyText(ben, id), { timeout: PEER_TIMEOUT }).toContain('Ada added this.');

  await restoreNamed(ada, id, 'Before the change');
  const pill = feedback(ada, id);
  await expect(pill).toContainText('Restored version', { timeout: 2_000 });
  await pill.getByRole('button', { name: 'Undo', exact: true }).click();
  for (const actor of [ada, ben]) {
    await expect.poll(() => bodyText(actor, id), { message: `${actor.label}: Undo brings back the note before the restore`, timeout: PEER_TIMEOUT })
      .toContain('Ada added this.');
  }
  await ui.waitAcked(ada, id);
  expect(await serverText(ada, id), 'the server holds it again').toContain('Ada added this.');
  await expect(restoreNotice(ada, id), 'no band for her own restores').toHaveCount(0);
  await actors.checkpoint('history-restore-undone');
});

test("j17-history: someone else's restore is named in a band in every open window; History opens on its restore point; a link visitor sees the sentence and Dismiss @p:mean-3 @evidence", async ({ actors, stack }) => {
  const { id, ada, ben, adaPrincipal } = await sharedNote(actors, stack.baseUrl);
  const token = await linkDoc(ada, id, 'viewer');
  const visitor = await actors.anonymous(`/d/${id}?share=${token}`, { label: 'visitor', viewport: { width: 390, height: 844 } });
  await ui.waitOpen(visitor, id, 'readonly');
  await openHistory(ada, id);
  await saveNamed(ada, id, 'Before the change');
  await closeHistory(ada, id);
  await ui.typeBody(ada, id, ' Ada added this.');
  actors.typed.splice(actors.typed.findIndex((entry) => entry.text === ' Ada added this.'), 1);
  await ui.waitAcked(ada, id);
  for (const actor of [ben, visitor]) await expect.poll(() => bodyText(actor, id), { timeout: PEER_TIMEOUT }).toContain('Ada added this.');

  await restoreNamed(ada, id, 'Before the change');
  for (const actor of [ben, visitor]) await expectSeed(actor, id);
  const sentence = `${adaPrincipal.name} restored an earlier version of this note.`;
  for (const actor of [ben, visitor]) {
    await expect(restoreNotice(actor, id), `${actor.label}: the restore is named`).toContainText(sentence, { timeout: 2_000 });
    await expect(restoreNotice(actor, id).getByRole('button', { name: 'Dismiss', exact: true })).toBeVisible();
  }
  await expect(restoreNotice(visitor, id).getByRole('button', { name: 'See the note before the restore', exact: true }), 'a link visitor cannot open History')
    .toHaveCount(0);
  await expect(restoreNotice(ada, id)).toHaveCount(0);
  await actors.checkpoint('history-peer-restore-band');

  const point = (await listed(ada, id)).find((v) => v.kind === 'restore-point');
  expect(point, 'the restore stored a restore point').toBeDefined();
  await restoreNotice(ben, id).getByRole('button', { name: 'See the note before the restore', exact: true }).click();
  const view = historyView(ben, id);
  await expect(view).toBeVisible();
  await expect(view.locator(`[${VERSION_ROW_ATTR}][${VERSION_ID_ATTR}="${point!.id}"]`), 'History opens on the restore point')
    .toHaveAttribute('aria-pressed', 'true', { timeout: BIND_TIMEOUT });
  await expect(content(ben, id), 'the note before the restore').toContainText('Ada added this.', { timeout: BIND_TIMEOUT });
  await closeHistory(ben, id);

  await restoreNotice(visitor, id).getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(restoreNotice(visitor, id), 'Dismiss clears the band').toHaveCount(0);
  await restoreNotice(ben, id).getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(restoreNotice(ben, id)).toHaveCount(0);
});

/** The gap between the region's notice and the row under it (T9.30). */
const REGION_GAP_PX = 8;

test("j17-history: a peer's restore is a card in the pane's bottom region just above the reader's row; when the connection is lost the outage leads there, its Restore details shows the restore, and the restore comes back once the connection does (T9.41) @p:mean-3", async ({ actors, stack }) => {
  const { id, ada, adaPrincipal } = await sharedNote(actors, stack.baseUrl);
  const caraPrincipal = await actors.principal('cara');
  await grantDoc(ada, id, caraPrincipal, 'viewer');
  const cara = await actors.open(caraPrincipal, { path: `/d/${id}`, severable: true, viewport: { width: 1440, height: 1000 } });
  await ui.waitOpen(cara, id, 'readonly');
  const sever = cara.sever;
  if (!sever) throw new Error('Cara must be severable');
  await openHistory(ada, id);
  await saveNamed(ada, id, 'Before the change');
  await closeHistory(ada, id);
  await ui.typeBody(ada, id, ' Ada added this.');
  actors.typed.splice(actors.typed.findIndex((entry) => entry.text === ' Ada added this.'), 1);
  await ui.waitAcked(ada, id);
  await expect.poll(() => bodyText(cara, id), { timeout: PEER_TIMEOUT }).toContain('Ada added this.');
  await restoreNamed(ada, id, 'Before the change');
  await expectSeed(cara, id);

  const region = ui.pane(cara, id).locator(`[${BOTTOM_REGION_ATTR}]`);
  const roleRow = region.locator(`[${ROLE_BAND_ATTR}]`);
  const notice = restoreNotice(cara, id);
  const sentence = `${adaPrincipal.name} restored an earlier version of this note.`;
  await expect(notice, 'the restore is named').toContainText(sentence, { timeout: 2_000 });
  await expect(region.locator(`[${RESTORE_NOTICE_ATTR}]`), 'in the pane\'s one bottom region').toHaveCount(1);
  await expect(roleRow, 'above the reader\'s row').toBeVisible();
  /** `card` stands directly above the reader's row, 8 px clear of it. */
  const standsOnRow = async (card: Locator, what: string) => {
    const [cardBox, rowBox] = await Promise.all([card.boundingBox(), roleRow.boundingBox()]);
    if (!cardBox || !rowBox) throw new Error(`${what} is not laid out`);
    expect(Math.abs(rowBox.y - (cardBox.y + cardBox.height) - REGION_GAP_PX), `${what} stands ${REGION_GAP_PX} px above the row`).toBeLessThan(1.5);
  };
  await standsOnRow(notice, 'the restore notice');

  // The connection is lost: the outage leads in the same place, and the restore waits behind its Restore details.
  cara.expectReconnects(2, id);
  sever.blackhole();
  const outage = region.locator(`[${CONNECTION_BANNER_ATTR}="offline"]`);
  await expect(outage, 'the outage notice shows in the region').toBeVisible({ timeout: 25_000 });
  await expect(ui.pane(cara, id).locator(`[${CONNECTION_BANNER_ATTR}]`), 'one connection notice').toHaveCount(1);
  await expect(notice, 'the restore yields to the outage').toHaveCount(0);
  await standsOnRow(outage, 'the outage notice');
  await outage.getByRole('button', { name: 'Restore details', exact: true }).click();
  await expect(region.locator(`[${RESTORE_NOTICE_ATTR}]`), 'Restore details shows the restore in the region').toContainText(sentence);
  await actors.checkpoint('history-restore-during-outage');

  sever.restore();
  await expect(outage, 'the outage clears on reconnect').toHaveCount(0, { timeout: 30_000 });
  await expect(notice, 'the restore notice resumes').toContainText(sentence);
  await standsOnRow(notice, 'the resumed restore notice');
  await notice.getByRole('button', { name: 'Dismiss', exact: true }).click();
  await expect(notice).toHaveCount(0);
});

test('j17-history: a version reads as the note beside a 280 px list; Restore waits for the preview and asks by name with Cancel focused; at 390 px the preview replaces the list (T9.42) @p:mean-3', async ({ actors, stack }) => {
  const { id, ada } = await sharedNote(actors, stack.baseUrl);
  const view = await openHistory(ada, id);
  const field = view.getByRole('textbox', { name: 'Version name', exact: true });
  await expect(field, 'naming the current note is a disclosure, closed at first').toHaveCount(0);
  await saveNamed(ada, id, 'Plan A');
  await expect(field, 'it closes once the version is saved').toHaveCount(0);
  await expect(content(ada, id), 'the version opens as the note').toHaveAttribute(VERSION_CONTENT_ATTR, 'view');
  await expect(compare(ada, id), 'Compare with current is off').toHaveAttribute('aria-pressed', 'false');
  await expect(view.locator(`[${VERSION_BADGE_ATTR}]`), 'no coloured category chips').toHaveCount(0);
  const list = view.getByRole('list', { name: 'Versions', exact: true });
  await expect.poll(() => view.locator('aside').evaluate((el) => Math.round(el.getBoundingClientRect().width)), { message: 'the list is 280 px' }).toBe(280);
  await closeHistory(ada, id);

  // T9.58e (DEVIATIONS 43): History stands over the note, which stays mounted under it: no key pressed there changes
  // the note behind it. Ada types, selects a word and opens History with the caret still in the note.
  await ui.typeBody(ada, id, ' Ada types here.');
  await ui.waitAcked(ada, id);
  const behind = await bodyText(ada, id);
  await ada.page.keyboard.press('Control+Shift+ArrowLeft');
  await openHistory(ada, id);
  for (const key of ['q', 'Control+x', 'Control+z']) await ada.page.keyboard.press(key);
  await closeHistory(ada, id);
  expect(await bodyText(ada, id), 'a letter, a cut and an undo under History leave the note behind it as it was').toBe(behind);

  // Restore is unavailable until the selected version's preview has loaded.
  const one = new RegExp(`^/api/docs/${id}/versions/[^/]+$`);
  const isOne = (url: URL) => one.test(url.pathname);
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await ada.page.route(isOne, async (route) => {
    await held;
    await route.continue().catch(() => undefined);
  });
  await openHistory(ada, id);
  const restore = view.getByRole('button', { name: 'Restore', exact: true });
  await expect(restore, 'Restore waits for the preview').toBeDisabled();
  release();
  await expect(content(ada, id)).toContainText('The quick brown fox', { timeout: BIND_TIMEOUT });
  await expect(restore, 'and is offered once it shows').toBeEnabled();
  await ada.page.unroute(isOne);

  await restore.click();
  const dialog = ada.page.locator('[data-remote-web-surface-blocking-dialog]');
  await expect(dialog).toBeVisible();
  await expect(dialog, 'the confirmation names the version').toContainText('“Plan A”');
  await expect(dialog, 'says the change is for everyone').toContainText('for everyone');
  await expect(dialog, 'and that the note as it is now is kept').toContainText('kept in History');
  await expect(dialog.getByRole('button', { name: 'Cancel', exact: true }), 'Cancel is the safe default').toBeFocused();
  await actors.checkpoint('history-restore-confirm-named');
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(view, 'Cancel leaves History as it was').toBeVisible();
  expect((await listed(ada, id)).some((v) => v.kind === 'restore-point'), 'and restores nothing').toBe(false);

  // At 390 px the selected version replaces the list, with an explicit way back to it.
  await ada.page.setViewportSize({ width: 390, height: 844 });
  await expect(content(ada, id), 'the preview shows').toBeVisible();
  await expect(list, 'in place of the list').toBeHidden();
  await view.getByRole('button', { name: 'Back to versions', exact: true }).click();
  await expect(list).toBeVisible();
  await expect(content(ada, id)).toBeHidden();
  await row(ada, id, 'Plan A').click();
  await expect(content(ada, id), 'choosing a version shows it').toBeVisible();
  await view.getByRole('button', { name: 'Back to versions', exact: true }).click();
  await closeHistory(ada, id);
});
