// j15-social (T4.4; docs/design/comments.md §12): the social half of comments. Reactions toggle per person, an
// @mention and a reply reach the bell, edit and delete are the author's alone (a raw delete by anyone else is 403), and
// deleting a root that has replies keeps the thread anchored under the promoted oldest reply.
import type { LexicalEditor } from 'lexical';
import type { Locator } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { BODY_BINDING_ATTR, DOC_STATE_ATTR, paneSelector } from '../lib/contract.ts';
import { grantDoc, type GrantRole } from '../lib/grants.ts';
import type { Principal } from '../lib/principals.ts';
import { expect, test, ui } from '../lib/test.ts';

const SEED = 'The quick brown fox jumps over the lazy dog.\n\nA second line for the peer.';
const BIND_TIMEOUT = 15_000;
const PEER_TIMEOUT = 10_000;
const COMMENT_KEY = 'ControlOrMeta+Shift+A';
const SUBMIT = 'ControlOrMeta+Enter';

interface Note { id: string; ada: Actor; adaPrincipal: Principal }

async function sharedNote(actors: Actors, baseUrl: string): Promise<Note> {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal);
  const created = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown: SEED } });
  expect(created.status()).toBe(201);
  const { doc: { id } } = await created.json() as { doc: { id: string } };
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id);
  await ada.observeEditor(id);
  return { id, ada, adaPrincipal };
}

/** A second person on the note at `role`, granted as declared setup (the promise here is comments, not sharing). */
async function peer(actors: Actors, note: Note, label: string, role: GrantRole): Promise<{ actor: Actor; principal: Principal }> {
  const principal = await actors.principal(label);
  await grantDoc(note.ada, note.id, principal, role);
  const actor = await actors.open(principal, { path: `/d/${note.id}` });
  await expect(actor.page.locator(paneSelector(note.id)), `${label}: the pane goes live`).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(actor, note.id)).toHaveAttribute(BODY_BINDING_ATTR, role === 'editor' ? 'live' : 'readonly', { timeout: BIND_TIMEOUT });
  await actor.observeEditor(note.id);
  return { actor, principal };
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

/** Cmd+Shift+A over the current selection, then the composer: type, submit. */
async function comment(actor: Actor, text: string): Promise<void> {
  await actor.page.keyboard.press(COMMENT_KEY);
  const composer = actor.page.getByRole('dialog', { name: 'Add comment' });
  await expect(composer, `${actor.label}: Cmd+Shift+A opens the composer`).toBeVisible();
  await actor.page.keyboard.type(text);
  await actor.page.keyboard.press(SUBMIT);
  await expect(composer).toBeHidden();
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

const gutter = (actor: Actor) => actor.page.locator('[data-comment-gutter-id]');
const thread = (actor: Actor) => actor.page.locator('.moss-comment-popover');
const message = (actor: Actor, text: string) => thread(actor).locator('[data-comment-message]').filter({ hasText: text });
const bell = (actor: Actor, docId: string): Locator => ui.pane(actor, docId).getByRole('button', { name: /^Notifications/ });

/** Opens the thread through its gutter icon, once the peer's comment has painted. */
async function openThread(actor: Actor, id: string, text: string): Promise<void> {
  await expect.poll(() => painted(actor, id), { message: `${actor.label}: the comment paints`, timeout: PEER_TIMEOUT }).not.toEqual([]);
  await gutter(actor).first().click();
  await expect(thread(actor).getByText(text), `${actor.label}: the thread opens`).toBeVisible();
}

/** Writes a reply in the open thread's composer; `mention` picks that person from the @ menu first. */
async function reply(actor: Actor, text: string, mention?: string): Promise<void> {
  const composer = thread(actor).locator('[data-comment-reply-composer] [contenteditable="true"]');
  await expect(composer, 'the reply composer autofocuses').toBeFocused();
  if (mention) {
    await actor.page.keyboard.type(`@${mention.slice(0, 3)}`);
    const option = actor.page.locator('button[data-index]').filter({ hasText: mention });
    await expect(option, `${actor.label}: the @ menu offers ${mention}`).toBeVisible({ timeout: PEER_TIMEOUT });
    await option.click();
    await expect(composer.locator('[data-mention-type="person"]'), 'the mention becomes a pill').toHaveCount(1);
  }
  await actor.page.keyboard.type(text);
  await actor.page.keyboard.press(SUBMIT);
  await expect(thread(actor).getByText(text), 'the reply joins the thread').toBeVisible();
}

test('j15-social: reactions toggle per principal, live for both people, your own count in Moss\'s faint ink (T9.46) @p:mean-1 @evidence', async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const { actor: ben } = await peer(actors, note, 'ben', 'commenter');
  await actors.requireDistinct(2);
  await select(ada, id, 'quick brown');
  await comment(ada, 'React to me');
  await openThread(ben, id, 'React to me');
  await openThread(ada, id, 'React to me');

  // No reaction yet: no row under the message. The author's actions menu is Moss's, with no emoji in it (T9.39).
  await expect(message(ada, 'React to me').locator('[data-comment-reactions]'), 'no empty reaction row').toHaveCount(0);
  await message(ada, 'React to me').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(ada.page.getByRole('menuitem', { name: 'Edit' }), "the author's menu opens").toBeVisible();
  await expect(ada.page.getByRole('menuitem', { name: /^React with/ }), 'the actions menu carries no reactions').toHaveCount(0);
  await ada.page.keyboard.press('Escape');

  // One Add reaction action per message opens a small picker of the five choices beside it.
  const add = message(ben, 'React to me').getByRole('button', { name: 'Add reaction' });
  await expect(add, 'a 24 px target').toHaveCSS('width', '24px');
  await add.click();
  const picker = ben.page.getByRole('menu', { name: 'Add reaction' });
  await expect(picker.getByRole('menuitem'), 'the picker offers the five quick reactions').toHaveCount(5);
  await picker.getByRole('menuitem', { name: 'React with 👍' }).click();
  await expect(picker, 'choosing closes the picker').toBeHidden();
  for (const actor of [ada, ben]) {
    await expect(message(actor, 'React to me').getByRole('button', { name: '👍 1' }), `${actor.label}: one thumbs-up shows`).toBeVisible({ timeout: PEER_TIMEOUT });
  }
  await expect(message(ben, 'React to me').getByRole('button', { name: '👍 1' }), "Ben's own reaction is pressed for him").toHaveAttribute('aria-pressed', 'true');
  await expect(message(ada, 'React to me').getByRole('button', { name: '👍 1' }), 'and not for Ada').toHaveAttribute('aria-pressed', 'false');

  await message(ada, 'React to me').getByRole('button', { name: '👍 1' }).click();
  for (const actor of [ada, ben]) {
    await expect(message(actor, 'React to me').getByRole('button', { name: '👍 2' }), `${actor.label}: Ada adds hers`).toBeVisible({ timeout: PEER_TIMEOUT });
  }
  await actors.checkpoint('reactions');
  await message(ben, 'React to me').getByRole('button', { name: '👍 2' }).click();
  for (const actor of [ada, ben]) {
    await expect(message(actor, 'React to me').getByRole('button', { name: '👍 1' }), `${actor.label}: Ben's toggle removes only his`).toBeVisible({ timeout: PEER_TIMEOUT });
  }
  await expect(message(ada, 'React to me').getByRole('button', { name: '👍 1' }), "Ada's stays hers").toHaveAttribute('aria-pressed', 'true');
  await expect(message(ben, 'React to me').getByRole('button', { name: '👍 1' })).toHaveAttribute('aria-pressed', 'false');
  await expect(message(ada, 'React to me').getByRole('button', { name: '👍 1' }), 'a chip has no outline').toHaveCSS('border-top-width', '0px');
  // T9.46: your own chip's count keeps Moss's faint comment-count ink (text-ink-faint), pressed only by its faint fill.
  for (const theme of ['light', 'dark'] as const) {
    await ada.page.emulateMedia({ colorScheme: theme });
    await expect(ada.page.locator('html')).toHaveAttribute('data-theme', theme);
    // The chip's colours transition with the theme; read them once they settle.
    await ada.page.waitForTimeout(400);
    const ink = await message(ada, 'React to me').getByRole('button', { name: '👍 1' }).evaluate((chip) => {
      const probe = document.createElement('span');
      probe.className = 'text-ink-faint';
      chip.parentElement!.appendChild(probe);
      const faint = getComputedStyle(probe).color;
      probe.remove();
      const count = chip.querySelectorAll('span')[1];
      return { count: getComputedStyle(count).color, faint, fill: getComputedStyle(chip).backgroundColor };
    });
    expect(ink.count, `${theme}: your own count is Moss's faint count ink`).toBe(ink.faint);
    expect(ink.fill, `${theme}: pressed by a faint fill`).not.toBe('rgba(0, 0, 0, 0)');
  }
  await ada.page.emulateMedia({ colorScheme: 'light' });

  // The keyboard: arrows, Home and End move among the choices, Escape returns to Add reaction, Enter chooses.
  await add.focus();
  await ben.page.keyboard.press('Enter');
  await expect(picker).toBeVisible();
  const choice = (emoji: string) => picker.getByRole('menuitem', { name: `React with ${emoji}` });
  await expect(choice('👍'), 'the first choice takes focus').toBeFocused();
  await ben.page.keyboard.press('End');
  await expect(choice('😄')).toBeFocused();
  await ben.page.keyboard.press('Home');
  await expect(choice('👍')).toBeFocused();
  await ben.page.keyboard.press('ArrowRight');
  await expect(choice('❤️')).toBeFocused();
  await ben.page.keyboard.press('Escape');
  await expect(picker, 'Escape closes the picker').toBeHidden();
  await expect(add, 'and returns to Add reaction').toBeFocused();
  await ben.page.keyboard.press('Enter');
  await expect(choice('👍'), 'the picker opens again on its first choice').toBeFocused();
  await ben.page.keyboard.press('ArrowRight');
  await expect(choice('❤️')).toBeFocused();
  await ben.page.keyboard.press('Enter');
  await expect(picker).toBeHidden();
  for (const actor of [ada, ben]) {
    await expect(message(actor, 'React to me').getByRole('button', { name: '❤️ 1' }), `${actor.label}: Enter chose the heart`).toBeVisible({ timeout: PEER_TIMEOUT });
  }

  // A stored reaction outside the five still shows, and toggles.
  const listed = await ada.context.request.get(`/api/docs/${id}/comments`);
  const { comments } = await listed.json() as { comments: { id: string; text: string }[] };
  const root = comments.find((c) => c.text.includes('React to me'))!;
  const reacted = await ada.context.request.post(`/api/docs/${id}/comments/${root.id}/reactions`, { headers: { origin: stack.baseUrl }, data: { emoji: '🚀', on: true } });
  expect(reacted.status()).toBe(200);
  await expect(message(ben, 'React to me').getByRole('button', { name: '🚀 1' }), 'another emoji is kept').toBeVisible({ timeout: PEER_TIMEOUT });
  await message(ben, 'React to me').getByRole('button', { name: '🚀 1' }).click();
  await expect(message(ada, 'React to me').getByRole('button', { name: '🚀 2' }), 'and Ben can join it').toBeVisible({ timeout: PEER_TIMEOUT });
});

test("j15-social: an @mention reaches B's bell, and a reply reaches the root author's bell @p:ppl-3 @p:mean-1 @evidence", async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id, adaPrincipal } = note;
  const { actor: ben, principal: benPrincipal } = await peer(actors, note, 'ben', 'commenter');
  await expect(bell(ben, id), 'Ben has nothing unread').toHaveCount(0); // The bell shows only while something is unread (T9.30).
  // Ben accepting Ada's invite told her so; she reads that first.
  await expect(bell(ada, id)).toHaveAccessibleName('Notifications, 1 unread', { timeout: PEER_TIMEOUT });
  await bell(ada, id).click();
  await ada.page.getByRole('button', { name: 'Mark all read' }).click();
  await ada.page.keyboard.press('Escape');
  await expect(bell(ada, id), 'Ada has nothing unread').toHaveCount(0); // The bell shows only while something is unread (T9.30).

  await select(ada, id, 'quick brown');
  await comment(ada, 'Thoughts?');
  await openThread(ada, id, 'Thoughts?');
  await reply(ada, 'can you check this', benPrincipal.name);
  await expect(message(ada, 'can you check this').locator('[data-mention-type="person"], [data-comment-person-mention]'), 'the mention shows as a person').toHaveCount(1);

  await expect(bell(ben, id), 'the mention is pushed to Ben').toHaveAccessibleName('Notifications, 1 unread', { timeout: PEER_TIMEOUT });
  await bell(ben, id).click();
  await expect(ben.page.getByRole('menuitem').filter({ hasText: `${adaPrincipal.name} mentioned you` }), 'the notice says who mentioned him').toBeVisible();
  await ben.page.keyboard.press('Escape');
  await expect(bell(ada, id), 'Ada is not notified of her own reply').toHaveCount(0); // The bell shows only while something is unread (T9.30).

  await openThread(ben, id, 'Thoughts?');
  await reply(ben, 'Checked, looks fine');
  await expect(bell(ada, id), "Ben's reply reaches Ada, the thread's author").toHaveAccessibleName('Notifications, 1 unread', { timeout: PEER_TIMEOUT });
  await bell(ada, id).click();
  await expect(ada.page.getByRole('menuitem').filter({ hasText: `${benPrincipal.name} replied to your comment` })).toBeVisible();
  await actors.checkpoint('bell');
});

test('j15-social: a non-author sees no Edit or Delete, and a raw delete or edit gets 403 @p:mean-1', async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const { actor: ben } = await peer(actors, note, 'ben', 'editor');
  await select(ada, id, 'quick brown');
  await comment(ada, 'Only Ada may change this');
  await openThread(ben, id, 'Only Ada may change this');

  await expect(thread(ben).getByRole('button', { name: 'Delete thread' }), "Ben cannot delete Ada's thread").toHaveCount(0);
  // With no Edit or Delete for him, a non-author's message has no actions menu, only Add reaction (T9.39).
  await expect(message(ben, 'Only Ada may change this').getByRole('button', { name: /^Comment actions for / }), 'no Edit or Delete for a non-author').toHaveCount(0);
  await expect(message(ben, 'Only Ada may change this').getByRole('button', { name: 'Add reaction' })).toBeVisible();

  const commentId = await gutter(ben).first().getAttribute('data-comment-gutter-id');
  expect(commentId).toBeTruthy();
  const deleted = await ben.context.request.delete(`/api/docs/${id}/comments/${commentId}`, { headers: { origin: stack.baseUrl } });
  expect(deleted.status(), "a raw delete of Ada's comment by Ben").toBe(403);
  const thread403 = await ben.context.request.delete(`/api/docs/${id}/comments/${commentId}?scope=thread`, { headers: { origin: stack.baseUrl } });
  expect(thread403.status(), 'and of her thread').toBe(403);
  const edited = await ben.context.request.patch(`/api/docs/${id}/comments/${commentId}`, { headers: { origin: stack.baseUrl }, data: { text: 'Ben was here' } });
  expect(edited.status(), 'a raw edit').toBe(403);
  await ben.page.waitForTimeout(500);
  await expect(thread(ben).getByText('Only Ada may change this'), 'the comment is untouched').toBeVisible();

  // The author has both, and her edit reaches the peer.
  await openThread(ada, id, 'Only Ada may change this');
  await expect(thread(ada).getByRole('button', { name: 'Delete thread' }), 'the author can delete her thread').toBeVisible();
  await message(ada, 'Only Ada may change this').getByRole('button', { name: /^Comment actions for / }).click();
  await ada.page.getByRole('menuitem', { name: /^Edit / }).click();
  const editor = thread(ada).locator('[data-comment-edit-composer] [contenteditable="true"]');
  await expect(editor).toBeFocused();
  await ada.page.keyboard.press('ControlOrMeta+a');
  await ada.page.keyboard.type('Ada changed this');
  await ada.page.keyboard.press(SUBMIT);
  await expect(thread(ben).getByText('Ada changed this'), "the author's edit reaches the peer").toBeVisible({ timeout: PEER_TIMEOUT });
});

/** The open thread's reply box. */
const replyBox = (actor: Actor) => thread(actor).locator('[data-comment-reply-composer] [contenteditable="true"]');

/** Opens the thread whose root is `rootId` through its own gutter icon. */
async function openById(actor: Actor, rootId: string, text: string): Promise<void> {
  const icon = actor.page.locator(`[data-comment-gutter-id="${rootId}"]`);
  await expect(icon, `${actor.label}: the thread's gutter icon shows`).toBeVisible({ timeout: PEER_TIMEOUT });
  await icon.click();
  await expect(thread(actor).getByText(text), `${actor.label}: the thread opens`).toBeVisible();
}

/** A comment written through the API as `actor`: a root on `quote`, or a reply under `parentId`. */
async function post(actor: Actor, docId: string, origin: string, data: { text: string; quote?: string; parentId?: string }): Promise<string> {
  const id = crypto.randomUUID();
  const body = { id, text: data.text, ...(data.quote ? { anchor: { quote: data.quote } } : {}), ...(data.parentId ? { parentId: data.parentId } : {}) };
  const made = await actor.context.request.post(`/api/docs/${docId}/comments`, { headers: { origin }, data: body });
  expect(made.status(), `${actor.label} writes "${data.text}"`).toBe(201);
  return id;
}

async function removeRoot(actor: Actor, docId: string, origin: string, rootId: string): Promise<void> {
  const gone = await actor.context.request.delete(`/api/docs/${docId}/comments/${rootId}`, { headers: { origin } });
  expect(gone.status(), `${actor.label} deletes her first comment`).toBe(200);
}

/** The reply box holds `text` and has the focus; the next keys land in it and nowhere in the note. */
async function keepsTyping(actor: Actor, docId: string, text: string, what: string): Promise<void> {
  await expect(replyBox(actor), `${actor.label}: ${what}: the typed reply is kept`).toHaveText(text);
  await expect(replyBox(actor), `${actor.label}: ${what}: the focus is still in the reply box`).toBeFocused();
  await actor.page.keyboard.type(' and more');
  await expect(replyBox(actor), `${actor.label}: ${what}: the next keys land in the reply box`).toHaveText(`${text} and more`);
  expect(await ui.fieldText(actor, docId, 'body'), `${actor.label}: ${what}: nothing lands in the note`).not.toContain('and more');
}

test('j15-social: deleting a root with replies keeps the thread anchored under the promoted reply @p:mean-1', async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id, adaPrincipal } = note;
  const origin = stack.baseUrl;
  // Ben edits, so a key that left his reply box would land in the note; his doc sockets can be cut off.
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, id, benPrincipal, 'editor');
  const ben = await actors.open(benPrincipal, { path: `/d/${id}`, severable: true });
  await expect(ben.page.locator(paneSelector(id)), 'ben: the pane goes live').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(ben, id)).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await ben.observeEditor(id);
  await select(ada, id, 'lazy dog');
  await comment(ada, 'The first word');
  await openThread(ben, id, 'The first word');
  await reply(ben, 'The oldest reply');
  await reply(ben, 'A later reply');
  await openThread(ada, id, 'The first word');
  await expect(thread(ada).getByText('A later reply')).toBeVisible({ timeout: PEER_TIMEOUT });
  const firstRoot = (await gutter(ben).first().getAttribute('data-comment-gutter-id'))!;

  // A guard: another thread opened in place, as the comments list opens one, starts with an empty reply box.
  const other = await post(ada, id, origin, { text: 'Another thread', quote: 'second line' });
  await ben.page.keyboard.press('Escape');
  await expect(thread(ben), 'Escape closes the thread').toHaveCount(0);
  await openById(ben, other, 'Another thread');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type('Meant for this thread only');
  await expect(replyBox(ben)).toHaveText('Meant for this thread only');
  await ben.page.evaluate(({ noteId, commentId }) => {
    window.dispatchEvent(new CustomEvent('moss:open-comment-thread', { detail: { noteId, commentId } }));
  }, { noteId: id, commentId: firstRoot });
  await expect(thread(ben).getByText('A later reply'), 'the other thread opens in place').toBeVisible();
  await expect(replyBox(ben), 'and its reply box starts empty').toHaveText('');
  await removeRoot(ada, id, origin, other);

  // Each has a reply typed and not sent when the author deletes her first comment.
  await replyBox(ben).click();
  await expect(replyBox(ben), 'Ben: the reply box has the focus').toBeFocused();
  await ben.page.keyboard.type('Ben has not sent this');
  await expect(replyBox(ben)).toHaveText('Ben has not sent this');
  await expect(replyBox(ada), 'Ada: the reply box has the focus').toBeFocused();
  await ada.page.keyboard.type('Ada has not sent this');
  await expect(replyBox(ada)).toHaveText('Ada has not sent this');

  await message(ada, 'The first word').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(ada.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await ada.page.getByRole('menuitem', { name: /^Delete / }).click();
  await ada.page.getByRole('button', { name: 'Delete', exact: true }).click();
  for (const actor of [ada, ben]) {
    await expect(thread(actor).getByText('The first word'), `${actor.label}: the root is gone`).toHaveCount(0, { timeout: PEER_TIMEOUT });
    await expect(thread(actor).getByText('The oldest reply'), `${actor.label}: the thread stays open under the promoted reply`).toBeVisible();
  }
  await keepsTyping(ben, id, 'Ben has not sent this', 'the author deletes her first comment');
  await keepsTyping(ada, id, 'Ada has not sent this', 'after her own delete');
  await ada.page.keyboard.press('Escape');
  await ben.page.keyboard.press('Escape');

  for (const actor of [ada, ben]) {
    await expect.poll(() => painted(actor, id), { message: `${actor.label}: the thread still paints its text`, timeout: PEER_TIMEOUT }).toEqual(['lazy dog']);
    await expect(gutter(actor), `${actor.label}: one thread remains`).toHaveCount(1);
  }
  // A declared reload: the promoted thread is the server's, not a local leftover.
  ben.observations.clear();
  await ben.page.reload();
  await expect(ui.pane(ben, id)).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await ben.observeEditor(id);
  await openThread(ben, id, 'The oldest reply');
  const messages = thread(ben).locator('[data-comment-message]');
  await expect(messages, 'the promoted reply leads, the later reply follows').toHaveCount(2);
  await expect(messages.nth(0)).toContainText('The oldest reply');
  await expect(messages.nth(1)).toContainText('A later reply');
  await ben.page.keyboard.press('Escape');
  await expect(thread(ben)).toHaveCount(0);

  // Ben is editing his own reply when the author deletes her first comment: his unsaved words stay.
  const second = await post(ada, id, origin, { text: 'Second root', quote: 'second line' });
  await post(ben, id, origin, { text: 'Ben replies to the second', parentId: second });
  await openById(ben, second, 'Ben replies to the second');
  await message(ben, 'Ben replies to the second').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(ben.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await ben.page.getByRole('menuitem', { name: /^Edit / }).click();
  const benEdit = thread(ben).locator('[data-comment-edit-composer] [contenteditable="true"]');
  await expect(benEdit).toBeFocused();
  await ben.page.keyboard.press('ControlOrMeta+a');
  await ben.page.keyboard.type('Words Ben has not saved');
  await expect(benEdit).toHaveText('Words Ben has not saved');
  await removeRoot(ada, id, origin, second);
  await expect(thread(ben).getByText('Second root'), 'Ben: the root is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(benEdit, 'Ben: the edit being typed is kept').toHaveText('Words Ben has not saved');
  await ben.page.keyboard.press('Escape');
  await expect(benEdit, 'Escape leaves edit mode').toHaveCount(0);
  await ben.page.keyboard.press('Escape');
  await expect(thread(ben)).toHaveCount(0);

  // The author's reply and her delete reach Ben together: his window was cut off while she wrote both.
  const third = await post(ada, id, origin, { text: 'Third root', quote: 'quick brown' });
  await openById(ben, third, 'Third root');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type('Ben typed this offline');
  await expect(replyBox(ben)).toHaveText('Ben typed this offline');
  if (!ben.sever) throw new Error('Ben is not severable');
  ben.expectReconnects(4, id);
  ben.sever.reset();
  await post(ada, id, origin, { text: 'Ada answers, then deletes', parentId: third });
  await removeRoot(ada, id, origin, third);
  ben.sever.restore();
  await expect(thread(ben).getByText('Ada answers, then deletes'), 'Ben: the thread goes on under her reply').toBeVisible({ timeout: 30_000 });
  await expect(thread(ben).getByText('Third root'), 'Ben: the root is gone').toHaveCount(0);
  await keepsTyping(ben, id, 'Ben typed this offline', 'the reply and the delete arrive together');
  await ben.page.keyboard.press('Escape');

  // Two threads on the same words. While Ben's window is cut off, Ada answers one and deletes its first comment, and
  // deletes the other whole: one update brings him a promoted reply he never saw, which both match. Nothing names the
  // thread it came from, so what he typed, in either thread in turn, is carried into no other thread.
  for (const [turn, quote] of [['the thread deleted whole', 'fox'], ['the promoted thread', 'A second']] as const) {
    await expect(thread(ben)).toHaveCount(0);
    const promoted = await post(ada, id, origin, { text: `Promoted on ${quote}`, quote });
    const whole = await post(ada, id, origin, { text: `Deleted whole on ${quote}`, quote });
    const typedIn = turn === 'the promoted thread' ? promoted : whole;
    await openById(ben, typedIn, turn === 'the promoted thread' ? `Promoted on ${quote}` : `Deleted whole on ${quote}`);
    await expect(replyBox(ben)).toBeFocused();
    const typed = `Ben typed this in ${turn}`;
    await ben.page.keyboard.type(typed);
    await expect(replyBox(ben)).toHaveText(typed);
    if (!ben.sever) throw new Error('Ben is not severable');
    ben.expectReconnects(4, id);
    ben.sever.reset();
    const answer = await post(ada, id, origin, { text: `Ada answers on ${quote}`, parentId: promoted });
    await removeRoot(ada, id, origin, promoted);
    await removeRoot(ada, id, origin, whole);
    ben.sever.restore();
    await expect(ben.page.locator(`[data-comment-gutter-id="${answer}"]`), `Ben: typing in ${turn}: the promoted reply arrives`).toBeVisible({ timeout: 30_000 });
    await expect(ben.page.locator(`[data-comment-gutter-id="${typedIn}"]`), `Ben: typing in ${turn}: its root is gone`).toHaveCount(0);
    await expect(thread(ben), `Ben: typing in ${turn}: the thread closes and follows into no other`).toHaveCount(0);
    await expect(ben.page.getByText(typed), `Ben: typing in ${turn}: what he typed shows in no other thread`).toHaveCount(0);
    expect(await ui.fieldText(ben, id, 'body'), `Ben: typing in ${turn}: nothing lands in the note`).not.toContain(typed);
    await removeRoot(ada, id, origin, answer);
    await expect(ben.page.locator(`[data-comment-gutter-id="${answer}"]`), `Ben: typing in ${turn}: the answer's thread is gone`).toHaveCount(0, { timeout: PEER_TIMEOUT });
  }

  // Ada, in a second window, is editing her first comment, or has its delete confirmation open, when she deletes it.
  const adaToo = await actors.open(adaPrincipal, { label: 'ada-2', path: `/d/${id}`, severable: true });
  await expect(adaToo.page.locator(paneSelector(id)), 'ada-2: the pane goes live').toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await adaToo.observeEditor(id);
  const fourth = await post(ada, id, origin, { text: 'Fourth root', quote: 'the peer' });
  await post(ben, id, origin, { text: 'Ben answers the fourth', parentId: fourth });
  await openById(adaToo, fourth, 'Ben answers the fourth');
  await message(adaToo, 'Fourth root').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(adaToo.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await adaToo.page.getByRole('menuitem', { name: /^Edit / }).click();
  const adaEdit = thread(adaToo).locator('[data-comment-edit-composer] [contenteditable="true"]');
  await expect(adaEdit).toBeFocused();
  await adaToo.page.keyboard.type(' and an edit');
  await removeRoot(ada, id, origin, fourth);
  await expect(thread(adaToo).getByText('Fourth root'), 'ada-2: the root is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(adaEdit, 'ada-2: edit mode on the removed comment is gone').toHaveCount(0);
  await replyBox(adaToo).click();
  await adaToo.page.keyboard.type('The reply box works');
  await expect(replyBox(adaToo), 'ada-2: the reply box takes keys').toHaveText('The reply box works');
  await adaToo.page.keyboard.press('Escape');
  await expect(thread(adaToo)).toHaveCount(0);

  const fifth = await post(ada, id, origin, { text: 'Fifth root', quote: 'jumps' });
  await post(ben, id, origin, { text: 'Ben answers the fifth', parentId: fifth });
  await openById(adaToo, fifth, 'Ben answers the fifth');
  await message(adaToo, 'Fifth root').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(adaToo.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await adaToo.page.getByRole('menuitem', { name: /^Delete / }).click();
  const confirm = adaToo.page.getByRole('button', { name: 'Delete', exact: true });
  await expect(confirm, 'ada-2: the delete confirmation is open').toBeVisible();
  await removeRoot(ada, id, origin, fifth);
  await expect(thread(adaToo).getByText('Fifth root'), 'ada-2: the root is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(confirm, 'ada-2: the confirmation on the removed comment is gone').toHaveCount(0);
  await expect(thread(adaToo).getByText('Ben answers the fifth'), 'ada-2: the thread goes on').toBeVisible();
  await replyBox(adaToo).click();
  await adaToo.page.keyboard.type('Still answering');
  await expect(replyBox(adaToo), 'ada-2: the reply box takes keys').toHaveText('Still answering');
  await adaToo.page.keyboard.press('Escape');
  await expect(thread(adaToo)).toHaveCount(0);

  // Ada deletes her first comment in the second window while its connection is down, so the delete comes back only
  // after the confirmation has closed: the confirmation gives the focus to her reply box, not to its trigger.
  const sixth = await post(ada, id, origin, { text: 'Sixth root', quote: 'over' });
  await post(ben, id, origin, { text: 'Ben answers the sixth', parentId: sixth });
  await openById(adaToo, sixth, 'Ben answers the sixth');
  await expect(replyBox(adaToo)).toBeFocused();
  await adaToo.page.keyboard.type('Ada has not sent this either');
  await expect(replyBox(adaToo)).toHaveText('Ada has not sent this either');
  if (!adaToo.sever) throw new Error('ada-2 is not severable');
  adaToo.expectReconnects(4, id);
  adaToo.sever.reset();
  await message(adaToo, 'Sixth root').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(adaToo.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await adaToo.page.getByRole('menuitem', { name: /^Delete / }).click();
  await adaToo.page.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(adaToo.page.getByRole('button', { name: 'Delete', exact: true }), 'ada-2: the confirmation closes').toHaveCount(0);
  await expect(replyBox(adaToo), 'ada-2: the confirmation gives the focus back to the reply box').toBeFocused();
  await expect(replyBox(adaToo), 'ada-2: with the reply kept').toHaveText('Ada has not sent this either');
  adaToo.sever.restore();
  await expect(thread(adaToo).getByText('Sixth root'), 'ada-2: the root is gone').toHaveCount(0, { timeout: 30_000 });
  await expect(thread(adaToo).getByText('Ben answers the sixth'), 'ada-2: the thread goes on').toBeVisible();
  await keepsTyping(adaToo, id, 'Ada has not sent this either', 'after her own delete comes back late');
});
