// j17-deletions (A§14): deletions are events in Version history. Someone typing in a line another person deletes is
// told who, with Restore; History shows a dot when someone else changed the note since you last saw it, lists the
// deletion with who made it, shows the note just before it with the removed words struck through, and Restore puts
// them back as an ordinary edit that Cmd+Z undoes. The same at phone width with touch.
import { readFileSync } from 'node:fs';
import type { Locator } from '@playwright/test';
import type { LexicalEditor } from 'lexical';
import type { Actor, Actors, Viewport } from '../lib/actors.ts';
import {
  ACTION_FEEDBACK_ATTR, BODY_BINDING_ATTR, DOC_STATE_ATTR, HISTORY_BUTTON_ATTR, HISTORY_DOT_ATTR, HISTORY_VIEW_ATTR, paneSelector, REMOVAL_ROW_ATTR,
  REMOVED_PASSAGE_ATTR,
} from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import { expect, test, ui } from '../lib/test.ts';

const SEED = 'The quick brown fox jumps over the lazy dog.\n\nA second line for the peer.';
const LINE = 'A second line for the peer.';
const BIND_TIMEOUT = 15_000;
const PEER_TIMEOUT = 10_000;
/** A run of deletions settles about 4 s after its last key. */
const SETTLE_MS = 5_000;
const UNDO_KEY = 'ControlOrMeta+z';
const PHONE: Viewport = { width: 390, height: 844, mobile: true };

async function createNote(actor: Actor, baseUrl: string, markdown = SEED): Promise<string> {
  const created = await actor.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown, title: 'Deletions note' } });
  expect(created.status()).toBe(201);
  return ((await created.json()) as { doc: { id: string } }).doc.id;
}

async function open(actor: Actor, id: string): Promise<void> {
  await expect(actor.page.locator(paneSelector(id))).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(actor, id)).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BIND_TIMEOUT });
}

/** Ada's note, with Ben on it at editor. */
async function sharedNote(actors: Actors, baseUrl: string, adaViewport?: Viewport, markdown = SEED, prepare?: (setup: Actor, id: string) => Promise<void>) {
  const adaPrincipal = await actors.principal('ada');
  const benPrincipal = await actors.principal('ben');
  const setup = await actors.session(adaPrincipal);
  const id = await createNote(setup, baseUrl, markdown);
  await prepare?.(setup, id);
  await grantDoc(setup, id, benPrincipal, 'editor');
  const ada = await actors.open(adaPrincipal, { path: '/d/' + id, ...(adaViewport ? { viewport: adaViewport } : {}) });
  await open(ada, id);
  const ben = await actors.open(benPrincipal, { path: '/d/' + id });
  await open(ben, id);
  await actors.requireDistinct(2);
  return { id, ada, ben, adaPrincipal, benPrincipal };
}

/** Selects needle in an editable body through the editor. */
async function select(actor: Actor, id: string, needle: string): Promise<void> {
  await ui.body(actor, id).evaluate((element, needle) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const node = [...editor.getEditorState()._nodeMap.values()].find((n) => n.getType() === 'text' && n.getTextContent().includes(needle));
      if (!node) throw new Error('no text node holds ' + needle);
      const at = node.getTextContent().indexOf(needle);
      (node as unknown as { select(a: number, b: number): void }).select(at, at + needle.length);
    }, { discrete: true });
  }, needle);
}

/** Ben deletes the second line with the keyboard: its words, then the empty line. */
async function benDeletesLine(ben: Actor, id: string, words: string): Promise<void> {
  await ui.body(ben, id).getByText('The quick').click();
  await select(ben, id, words);
  await ben.page.keyboard.press('Backspace');
  await ben.page.keyboard.press('Backspace');
  await ui.waitAcked(ben, id);
}

const bodyText = (actor: Actor, id: string) => ui.fieldText(actor, id, 'body');
/** The note's markdown as the server holds it: what a restore must give back exactly, once. */
const contentOf = async (actor: Actor, id: string): Promise<string> => (await actor.context.request.get('/api/docs/' + id + '/content')).text();
const feedback = (actor: Actor, id: string): Locator => ui.pane(actor, id).locator('[' + ACTION_FEEDBACK_ATTR + ']');
const historyView = (actor: Actor, id: string): Locator => ui.pane(actor, id).locator('[' + HISTORY_VIEW_ATTR + ']');
const moreActions = (actor: Actor, id: string): Locator => ui.pane(actor, id).getByRole('button', { name: 'More actions', exact: true });

test('j17-deletions: someone typing in a line another person deletes is told who, and Restore puts it back as an edit Cmd+Z undoes @p:mean-3 @evidence', async ({ actors, stack }) => {
  const { id, ada, ben, benPrincipal } = await sharedNote(actors, stack.baseUrl);
  await ui.body(ada, id).getByText(LINE).click();
  await ada.page.keyboard.press('End');
  await ada.page.keyboard.type(' Ada is typing.');
  await ui.waitAcked(ada, id);
  await expect.poll(() => bodyText(ben, id), { timeout: PEER_TIMEOUT }).toContain('Ada is typing.');
  await expect.poll(() => contentOf(ben, id), { timeout: PEER_TIMEOUT }).toContain('Ada is typing.');
  const typed = await contentOf(ben, id);

  await benDeletesLine(ben, id, LINE + ' Ada is typing.');
  await expect.poll(() => contentOf(ben, id), { timeout: PEER_TIMEOUT }).not.toContain(LINE);
  const gone = await contentOf(ben, id);
  const pill = feedback(ada, id);
  await expect(pill, 'Ada is told who deleted it').toContainText(benPrincipal.name + ' deleted this line', { timeout: PEER_TIMEOUT });
  await expect(feedback(ben, id).filter({ hasText: 'deleted' }), 'never for your own deletion').toHaveCount(0);
  await actors.checkpoint('deletions-pill');
  // A double click restores it once: the server records the restore before the words go back.
  await pill.getByRole('button', { name: 'Restore', exact: true }).dblclick();
  for (const actor of [ada, ben]) await expect.poll(() => bodyText(actor, id), { timeout: PEER_TIMEOUT }).toContain(LINE + ' Ada is typing.');
  await expect.poll(() => contentOf(ben, id), { message: 'the line back once, where it was', timeout: PEER_TIMEOUT }).toBe(typed);
  await actors.checkpoint('deletions-pill-restored');

  await ada.page.keyboard.press(UNDO_KEY);
  await expect.poll(() => bodyText(ada, id), { message: 'Cmd+Z undoes the restore', timeout: PEER_TIMEOUT }).not.toContain('Ada is typing.');
  await expect.poll(() => contentOf(ben, id), { timeout: PEER_TIMEOUT }).toBe(gone);
});

for (const [size, viewport] of [['desktop', undefined], ['phone', PHONE]] as const) {
  test('j17-deletions: a deletion while you were away raises the dot, is listed with who made it, and Restore puts the line back (' + size + ') @p:mean-3 @evidence', async ({ actors, stack }) => {
    const { id, ada, ben, adaPrincipal, benPrincipal } = await sharedNote(actors, stack.baseUrl, viewport);
    const start = await contentOf(ben, id);
    await expect(moreActions(ada, id).locator('[' + HISTORY_DOT_ATTR + ']'), 'no dot for a note you are on').toHaveCount(0);
    await ada.page.close();
    // Her socket's close reaches the server a moment later; until then she is still on the note and sees what changes.
    await ben.page.waitForTimeout(2_000);

    await benDeletesLine(ben, id, LINE);
    await ben.page.waitForTimeout(SETTLE_MS);

    const back = await actors.open(adaPrincipal, { path: '/d/' + id, ...(viewport ? { viewport } : {}) });
    await open(back, id);
    await expect(moreActions(back, id).locator('[' + HISTORY_DOT_ATTR + ']'), 'someone else changed it since').toHaveCount(1, { timeout: PEER_TIMEOUT });
    const menu = await ui.openNoteMenu(back, id);
    await expect(menu.locator('[' + HISTORY_BUTTON_ATTR + '] [' + HISTORY_DOT_ATTR + ']')).toHaveCount(1);
    await actors.checkpoint('deletions-dot-' + size);
    await menu.locator('[' + HISTORY_BUTTON_ATTR + ']').click();
    const view = historyView(back, id);
    await expect(view).not.toHaveAttribute(HISTORY_VIEW_ATTR, 'loading', { timeout: BIND_TIMEOUT });
    const row = view.locator('[' + REMOVAL_ROW_ATTR + '="removal"]');
    // Narrower than md a chosen version replaces the list, as in moss; the list is then one step back.
    const backToList = view.getByRole('button', { name: 'Back to versions', exact: true });
    // The row may be in the DOM but hidden behind a chosen version, so wait for whichever one is visible.
    await expect.poll(async () => (await row.first().isVisible()) || (await backToList.isVisible()), { timeout: BIND_TIMEOUT }).toBe(true);
    if (await backToList.isVisible()) await backToList.click();
    await expect(row).toHaveCount(1);
    await expect(row).toContainText(benPrincipal.name + ' deleted a line');
    await actors.checkpoint('deletions-list-' + size);
    await row.click();
    const passage = view.locator('[' + REMOVED_PASSAGE_ATTR + ']');
    await expect(passage, 'the note just before, the line struck through where it was').toHaveText(LINE, { timeout: BIND_TIMEOUT });
    await expect(view.getByRole('button', { name: 'Earlier deletion', exact: true })).toBeVisible();
    await actors.checkpoint('deletions-selected-' + size);
    await view.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(view).toHaveCount(0);
    for (const actor of [back, ben]) await expect.poll(() => bodyText(actor, id), { timeout: PEER_TIMEOUT }).toContain(LINE);
    await expect.poll(() => contentOf(ben, id), { message: 'the note exactly as it was', timeout: PEER_TIMEOUT }).toBe(start);
    await expect(moreActions(back, id).locator('[' + HISTORY_DOT_ATTR + ']'), 'History was seen').toHaveCount(0);
    await actors.checkpoint('deletions-restored-' + size);

    await (await ui.openNoteMenu(back, id)).locator('[' + HISTORY_BUTTON_ATTR + ']').click();
    await expect(historyView(back, id).locator('[' + REMOVAL_ROW_ATTR + '="restore"]'), 'the restore is in the history too').toContainText('You restored', { timeout: BIND_TIMEOUT });
  });
}

const NESTED = ['A note with blocks inside blocks.', '', '- item one', '- item two', '- item three', '', '| Fruit | Qty |', '| --- | --- |', '| Apples | 3 |', '| Pears | 5 |', '', ':::tabs', '=== One', 'Line A in a tab.', '', 'Line B in a tab.', '', '=== Two', 'Line C.', ':::', '', 'The last line.'].join('\n');

test('j17-deletions: a list item, a table row and a line in a tab go back into their own block, once @p:mean-3 @evidence', async ({ actors, stack }) => {
  const { id, ada, ben } = await sharedNote(actors, stack.baseUrl, undefined, NESTED);
  const start = await contentOf(ben, id);
  for (const [words, holder] of [['item three', 'listitem'], ['Pears', 'tablerow'], ['Line B in a tab.', 'paragraph']] as const) {
    await ui.body(ben, id).evaluate((element, [words, holder]) => {
      const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
      editor.update(() => {
        let node = [...editor.getEditorState()._nodeMap.values()].find((n) => n.getType() === 'text' && n.getTextContent() === words) ?? null;
        while (node && node.getType() !== holder) node = node.getParent();
        if (!node) throw new Error('no ' + holder + ' holds ' + words);
        node.getLatest().remove();
      }, { discrete: true });
    }, [words, holder] as const);
    await ui.waitAcked(ben, id);
    await ben.page.waitForTimeout(SETTLE_MS);
  }
  await expect.poll(() => contentOf(ben, id), { timeout: PEER_TIMEOUT }).not.toContain('Pears');
  for (const words of ['item three', 'Pears', 'Line B in a tab.']) {
    await (await ui.openNoteMenu(ada, id)).locator('[' + HISTORY_BUTTON_ATTR + ']').click();
    const view = historyView(ada, id);
    await expect(view).not.toHaveAttribute(HISTORY_VIEW_ATTR, 'loading', { timeout: BIND_TIMEOUT });
    await view.locator('[' + REMOVAL_ROW_ATTR + '="removal"]').filter({ hasText: words }).click();
    await expect(view.locator('[' + REMOVED_PASSAGE_ATTR + ']').first(), 'struck through in the note as it was').toBeVisible({ timeout: BIND_TIMEOUT });
    await actors.checkpoint('deletions-nested-' + words);
    await view.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(view).toHaveCount(0);
    await expect.poll(() => contentOf(ben, id), { timeout: PEER_TIMEOUT }).toContain(words);
  }
  await expect.poll(() => contentOf(ben, id), { message: 'each back in its own block, at its own spot, once', timeout: PEER_TIMEOUT }).toBe(start);
  // Restored once: the event offers no second Restore.
  await (await ui.openNoteMenu(ada, id)).locator('[' + HISTORY_BUTTON_ATTR + ']').click();
  const view = historyView(ada, id);
  await view.locator('[' + REMOVAL_ROW_ATTR + '="removal"]').filter({ hasText: 'item three' }).click();
  await expect(view.getByRole('button', { name: 'Restore', exact: true })).toBeDisabled();
});

const BLOCKS = ['Intro.', '', 'Text above the picture.', '', '![First picture](assets/one.png)', '', 'Text above the code.', '', '~~~javascript', 'const a = 1;', '~~~', '',
  '![Pair one](assets/two.png)', '', '![Pair two](assets/three.png)', '', 'End.'].join('\n');

test('j17-deletions: a paragraph with a picture or a code block below it, and two pictures, come back whole, once @p:mean-3', async ({ actors, stack }) => {
  const png = readFileSync(new URL('../fixtures/media/pattern.png', import.meta.url));
  // Its pictures are uploaded before anyone opens it.
  const { id, ada, ben } = await sharedNote(actors, stack.baseUrl, undefined, BLOCKS, async (setup, note) => {
    for (const name of ['one.png', 'two.png', 'three.png']) {
      const uploaded = await setup.context.request.post('/api/docs/' + note + '/assets?filename=' + name, { headers: { origin: stack.baseUrl, 'content-type': 'image/png' }, data: png });
      expect(uploaded.status(), 'declared setup: the picture is uploaded').toBe(201);
    }
  });
  const start = await contentOf(ben, id);
  expect(start, 'declared setup: the code is in the note').toContain('const a = 1;');
  // Each act removes top-level blocks: from the one at index, count of them.
  for (const [index, count] of [[1, 2], [1, 2], [1, 2]] as const) {
    await ui.body(ben, id).evaluate((element, [index, count]) => {
      const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
      editor.update(() => {
        const root = editor.getEditorState()._nodeMap.get('root') as unknown as { getChildren(): { getLatest(): { remove(): void } }[] };
        for (const node of root.getChildren().slice(index, index + count)) node.getLatest().remove();
      }, { discrete: true });
    }, [index, count] as const);
    await ui.waitAcked(ben, id);
    await ben.page.waitForTimeout(SETTLE_MS);
  }
  await expect.poll(() => contentOf(ben, id), { timeout: PEER_TIMEOUT }).not.toContain('const a = 1;');
  for (const words of ['Pair one', 'Text above the code', 'Text above the picture']) {
    await (await ui.openNoteMenu(ada, id)).locator('[' + HISTORY_BUTTON_ATTR + ']').click();
    const view = historyView(ada, id);
    await expect(view).not.toHaveAttribute(HISTORY_VIEW_ATTR, 'loading', { timeout: BIND_TIMEOUT });
    await view.locator('[' + REMOVAL_ROW_ATTR + '="removal"]').filter({ hasText: words }).click();
    await view.getByRole('button', { name: 'Restore', exact: true }).click();
    await expect(view).toHaveCount(0);
    await expect.poll(() => contentOf(ben, id), { timeout: PEER_TIMEOUT }).toContain(words);
  }
  await expect.poll(() => contentOf(ben, id), { message: 'paragraphs, pictures and code back, each at its own spot, once', timeout: PEER_TIMEOUT }).toBe(start);
});
