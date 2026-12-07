// j15-thread-id (T9.66; docs/design/comments.md §12): a comment thread has an id of its own, on its first comment's
// record, which a root delete hands to the reply it promotes. An open thread follows that id, so what a person is
// typing in it stays in its box, with its caret and the keyboard, and nothing is said. Text typed in a thread no first
// comment carries the id of any more is offered back as T9.61 built it.
import type { LexicalEditor } from 'lexical';
import type { Locator } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { BODY_BINDING_ATTR, COMMENT_HELD_ATTR, DOC_STATE_ATTR, paneSelector } from '../lib/contract.ts';
import { grantDoc, type GrantRole } from '../lib/grants.ts';
import type { Principal } from '../lib/principals.ts';
import { expect, test, ui } from '../lib/test.ts';

const SEED = 'The quick brown fox jumps over the lazy dog.\n\nA second line for the peer.';
const BIND_TIMEOUT = 15_000;
const PEER_TIMEOUT = 10_000;
const COMMENT_KEY = 'ControlOrMeta+Shift+A';
const SUBMIT = 'ControlOrMeta+Enter';
const DELETED_REPLY = 'The comment you were replying to was deleted, so your reply was not added.';
const THREAD_GONE = 'That thread is gone, so the reply was not added.';
const FAILED = "Your comment couldn't be saved. Try again.";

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

/** `actor`'s pane on `id` is live, its body at `binding`, observed for remounts. */
async function live(actor: Actor, id: string, binding: 'live' | 'readonly'): Promise<void> {
  await expect(actor.page.locator(paneSelector(id)), `${actor.label}: the pane goes live`).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(actor, id)).toHaveAttribute(BODY_BINDING_ATTR, binding, { timeout: BIND_TIMEOUT });
  await actor.observeEditor(id);
}

/** A second person on the note at `role`, granted as declared setup; `severable` lets the test cut off its doc sockets. */
async function peer(actors: Actors, note: Note, label: string, role: GrantRole, severable = false): Promise<{ actor: Actor; principal: Principal }> {
  const principal = await actors.principal(label);
  await grantDoc(note.ada, note.id, principal, role);
  const actor = await actors.open(principal, { path: `/d/${note.id}`, ...(severable ? { severable: true } : {}) });
  await live(actor, note.id, role === 'editor' ? 'live' : 'readonly');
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
const gutterOf = (actor: Actor, rootId: string) => actor.page.locator(`[data-comment-gutter-id="${rootId}"]`);
const thread = (actor: Actor) => actor.page.locator('.moss-comment-popover');
const message = (actor: Actor, text: string) => thread(actor).locator('[data-comment-message]').filter({ hasText: text });
/** The open thread's reply box. */
const replyBox = (actor: Actor) => thread(actor).locator('[data-comment-reply-composer] [contenteditable="true"]');
/** The open thread's edit box. */
const editBox = (actor: Actor) => thread(actor).locator('[data-comment-edit-composer] [contenteditable="true"]');
/** The gutter ids `actor` shows. */
const gutterIds = (actor: Actor) => gutter(actor).evaluateAll((icons) => icons.map((icon) => icon.getAttribute('data-comment-gutter-id') ?? ''));
/** The one id of `ids` that is not in `known`. */
const gutterIdOf = (ids: string[], known: string[]): string | undefined => ids.find((id) => !known.includes(id));
/** Each text offered back to this person. */
const held = (actor: Actor) => actor.page.locator(`[${COMMENT_HELD_ATTR}]`);

/** Opens the thread through its gutter icon, once the peer's comment has painted. */
async function openThread(actor: Actor, id: string, text: string): Promise<void> {
  await expect.poll(() => painted(actor, id), { message: `${actor.label}: the comment paints`, timeout: PEER_TIMEOUT }).not.toEqual([]);
  await gutter(actor).first().click();
  await expect(thread(actor).getByText(text), `${actor.label}: the thread opens`).toBeVisible();
}

/** Opens the thread whose first comment is `rootId` through its own gutter icon. */
async function openById(actor: Actor, rootId: string, text: string): Promise<void> {
  const icon = gutterOf(actor, rootId);
  await expect(icon, `${actor.label}: the thread's gutter icon shows`).toBeVisible({ timeout: PEER_TIMEOUT });
  await icon.click();
  await expect(thread(actor).getByText(text), `${actor.label}: the thread opens`).toBeVisible();
}

/** Opens the thread `commentId` through the product's open-thread event (the comment list's path). */
async function openByEvent(actor: Actor, noteId: string, commentId: string, text: string): Promise<void> {
  await actor.page.evaluate(({ noteId, commentId }) => {
    window.dispatchEvent(new CustomEvent('moss:open-comment-thread', { detail: { noteId, commentId } }));
  }, { noteId, commentId });
  await expect(thread(actor).getByText(text), `${actor.label}: the thread opens`).toBeVisible({ timeout: PEER_TIMEOUT });
}

/** Writes a reply in the open thread's composer. */
async function reply(actor: Actor, text: string): Promise<void> {
  await expect(replyBox(actor), 'the reply composer autofocuses').toBeFocused();
  await actor.page.keyboard.type(text);
  await actor.page.keyboard.press(SUBMIT);
  await expect(thread(actor).getByText(text), 'the reply joins the thread').toBeVisible();
}

/** A comment written through the API as `actor`: a root on `quote`, or a reply under `parentId`; `id` names its id. */
async function post(actor: Actor, docId: string, origin: string, data: { text: string; quote?: string; parentId?: string; id?: string }): Promise<string> {
  const id = data.id ?? crypto.randomUUID();
  const body = { id, text: data.text, ...(data.quote ? { anchor: { quote: data.quote } } : {}), ...(data.parentId ? { parentId: data.parentId } : {}) };
  const made = await actor.context.request.post(`/api/docs/${docId}/comments`, { headers: { origin }, data: body });
  expect(made.status(), `${actor.label} writes "${data.text}"`).toBe(201);
  return id;
}

/** `actor` deletes her comment `commentId`, or with `whole` its whole thread, through the API. */
async function remove(actor: Actor, docId: string, origin: string, commentId: string, whole = false): Promise<void> {
  const gone = await actor.context.request.delete(`/api/docs/${docId}/comments/${commentId}${whole ? '?scope=thread' : ''}`, { headers: { origin } });
  expect(gone.status(), `${actor.label} deletes ${whole ? 'her thread' : 'her comment'}`).toBe(200);
}

/** The actor's sever, which a cut-off window has. */
function severOf(actor: Actor): NonNullable<Actor['sever']> {
  if (!actor.sever) throw new Error(`${actor.label} is not severable`);
  return actor.sever;
}

/** The text of a box before its caret, or null when the caret is not in it. */
const caretBefore = (box: Locator) => box.evaluate((element) => {
  const selection = window.getSelection();
  if (!selection || !selection.rangeCount || !selection.focusNode || !element.contains(selection.focusNode)) return null;
  const range = document.createRange();
  range.setStart(element, 0);
  range.setEnd(selection.focusNode, selection.focusOffset);
  return range.toString().replace(/\u00a0/g, ' ');
});

/** What the page says now: every alert's text. */
const alerts = (actor: Actor) => actor.page.locator('[role="alert"]').allTextContents();

/** Nothing is said to `actor`: no text offered back, and no alert that was not there in `before`. */
async function nothingSaid(actor: Actor, before: string[]): Promise<void> {
  await expect(held(actor), `${actor.label}: nothing is offered back`).toHaveCount(0);
  expect(await alerts(actor), `${actor.label}: nothing is said`).toEqual(before);
}

/** The text an offer holds, as the person reads it. */
async function offeredText(offer: Locator): Promise<string> {
  // The card shows a text once it is asked to (Show text, which leaves the keyboard where it is).
  if ((await offer.locator('pre').count()) === 0) await offer.getByRole('button', { name: 'Show text' }).click();
  return (await offer.locator('pre').textContent()) ?? '';
}

/** Exactly one text is offered back, a reply, under `sentence`, and it is `text` whole. */
async function offeredBack(actor: Actor, sentence: string, text: string): Promise<void> {
  await expect(held(actor), `${actor.label}: what was typed is offered back, once`).toHaveCount(1, { timeout: PEER_TIMEOUT });
  await expect(held(actor), `${actor.label}: it is said in one sentence`).toContainText(sentence);
  await expect(held(actor)).toHaveAttribute(COMMENT_HELD_ATTR, 'reply');
  expect(await offeredText(held(actor)), `${actor.label}: the text is whole, as typed`).toBe(text);
}

/** Nothing typed in a thread landed in the note's body. */
async function notInNote(actor: Actor, id: string, text: string): Promise<void> {
  expect(await ui.fieldText(actor, id, 'body'), `${actor.label}: nothing lands in the note`).not.toContain(text);
}

/** Opens Edit on the comment `text` and replaces its words with `words`. */
async function editTo(actor: Actor, text: string, words: string): Promise<void> {
  await message(actor, text).getByRole('button', { name: /^Comment actions for / }).click();
  await expect(actor.page.getByRole('menu'), `${actor.label}: the actions menu opens`).toBeVisible();
  await actor.page.getByRole('menuitem', { name: /^Edit / }).click();
  await expect(editBox(actor)).toBeFocused();
  await actor.page.keyboard.press('ControlOrMeta+a');
  await actor.page.keyboard.type(words);
  await expect(editBox(actor)).toHaveText(words);
}

/**
 * Moss's delete confirmation of one comment, found by Moss's blocking-dialog mark and its title (its content carries
 * no dialog role here).
 */
const deleteConfirmation = (actor: Actor) =>
  actor.page.locator('[data-remote-web-surface-blocking-dialog]').filter({ has: actor.page.getByRole('heading', { name: 'Delete comment?' }) });

/** The author deletes the comment `text` through Moss's actions menu and its confirmation. */
async function deleteThroughMenu(actor: Actor, text: string): Promise<void> {
  await message(actor, text).getByRole('button', { name: /^Comment actions for / }).click();
  await expect(actor.page.getByRole('menu'), `${actor.label}: the actions menu opens`).toBeVisible();
  await actor.page.getByRole('menuitem', { name: /^Delete / }).click();
  await expect(deleteConfirmation(actor), `${actor.label}: the confirmation opens`).toBeVisible();
  await deleteConfirmation(actor).getByRole('button', { name: 'Delete', exact: true }).click();
  await expect(deleteConfirmation(actor), `${actor.label}: the confirmation closes`).toHaveCount(0);
}

/** A note of Ada's with her thread 'The first word' on "lazy dog", answered once by Ben, an editor; both have it open. */
async function answeredThread(actors: Actors, baseUrl: string): Promise<Note & { ben: Actor; benPrincipal: Principal; root: string }> {
  const note = await sharedNote(actors, baseUrl);
  const { ada, id } = note;
  // Ben edits, so a key that left his reply box would land in the note.
  const { actor: ben, principal: benPrincipal } = await peer(actors, note, 'ben', 'editor');
  await select(ada, id, 'lazy dog');
  await comment(ada, 'The first word');
  await openThread(ben, id, 'The first word');
  await reply(ben, 'The oldest reply');
  await openThread(ada, id, 'The first word');
  await expect(thread(ada).getByText('The oldest reply'), "Ben's reply reaches Ada").toBeVisible({ timeout: PEER_TIMEOUT });
  const root = (await gutter(ben).first().getAttribute('data-comment-gutter-id'))!;
  return { ...note, ben, benPrincipal, root };
}

/**
 * The server has written everything `actor` sent before this: Ada writes a reply under `rootId` and waits until `actor`
 * shows it, as the doc's updates arrive in the order the server wrote them.
 */
async function settled(ada: Actor, actor: Actor, docId: string, origin: string, rootId: string, mark: string): Promise<void> {
  await post(ada, docId, origin, { text: mark, parentId: rootId });
  await expect(message(actor, mark), `${actor.label}: a later reply arrives`).toHaveCount(1, { timeout: 30_000 });
}

test("j15-thread-id: a reply being typed stays in its box, with its caret, when the thread's first comment is deleted @p:mean-1", async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const { ada, ben, id, root } = await answeredThread(actors, origin);
  await expect(replyBox(ben), 'Ben: the reply box has the focus').toBeFocused();
  await ben.page.keyboard.type('Ben has not sent this');
  await expect(replyBox(ben)).toHaveText('Ben has not sent this');
  // The caret back two words.
  for (let i = 0; i < 'sent this'.length; i += 1) await ben.page.keyboard.press('ArrowLeft');
  expect(await caretBefore(replyBox(ben)), 'Ben: the caret is two words back').toBe('Ben has not ');
  const benSaid = await alerts(ben);
  const adaSaid = await alerts(ada);

  await remove(ada, id, origin, root);
  await expect(thread(ben).getByText('The first word'), 'Ben: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(thread(ben).getByText('The oldest reply'), 'Ben: the thread stays open under the oldest reply').toBeVisible();
  await expect(replyBox(ben), 'Ben: the reply stays in its box').toHaveText('Ben has not sent this');
  await expect(replyBox(ben), 'Ben: the keyboard stays in the box').toBeFocused();
  expect(await caretBefore(replyBox(ben)), 'Ben: the caret stays where it was').toBe('Ben has not ');
  await ben.page.keyboard.type('yet ');
  await expect(replyBox(ben), 'Ben: his next keys land at the caret').toHaveText('Ben has not yet sent this');
  await notInNote(ben, id, 'yet');
  await nothingSaid(ben, benSaid);
  await nothingSaid(ada, adaSaid);

  await ben.page.keyboard.press(SUBMIT);
  await expect(message(ada, 'Ben has not yet sent this'), 'Ben: Send puts the reply in the thread, and it reaches Ada').toHaveCount(1, { timeout: PEER_TIMEOUT });
  await expect(message(ben, 'Ben has not yet sent this'), 'Ben: his reply is in the thread once').toHaveCount(1);
  await expect(message(ben, 'The oldest reply'), 'Ben: in the thread that lives on').toHaveCount(1);
  await nothingSaid(ben, benSaid);

  // A second note: Cal types one sentence at a person's pace across her delete. Every key is in the box, once.
  const second = await sharedNote(actors, origin);
  const { actor: cal } = await peer(actors, second, 'cal', 'editor');
  const secondRoot = await post(second.ada, second.id, origin, { text: 'A first comment', quote: 'quick brown' });
  await post(second.ada, second.id, origin, { text: 'An earlier reply', parentId: secondRoot });
  await openById(cal, secondRoot, 'An earlier reply');
  await expect(replyBox(cal), 'Cal: the reply box has the focus').toBeFocused();
  const calSaid = await alerts(cal);
  const sentence = 'Cal keeps typing this sentence at a steady pace while the first comment of the thread is deleted';
  const typing = cal.page.keyboard.type(sentence, { delay: 60 });
  await expect(replyBox(cal), 'Cal: his first words are in the box').toContainText('Cal keeps typing');
  await remove(second.ada, second.id, origin, secondRoot);
  await typing;
  await expect(thread(cal).getByText('A first comment'), 'Cal: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(replyBox(cal), 'Cal: the box holds exactly the sentence, each key once').toHaveText(sentence);
  expect(((await replyBox(cal).textContent()) ?? '').replace(/\u00a0/g, ' '), 'Cal: every character is in the box once').toBe(sentence);
  await nothingSaid(cal, calSaid);
  await notInNote(cal, second.id, 'steady pace');
});

test("j15-thread-id: an unsaved edit of one's own reply stays when the thread's first comment is deleted, also when that reply now leads the thread @p:mean-1", async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const { ada, ben, id, root } = await answeredThread(actors, origin);
  await post(ben, id, origin, { text: 'A later reply', parentId: root });
  await expect(message(ben, 'A later reply'), 'Ben: his later reply is in the thread').toHaveCount(1, { timeout: PEER_TIMEOUT });
  await editTo(ben, 'A later reply', 'Words Ben has not saved');
  // The caret back one word.
  for (let i = 0; i < 'saved'.length; i += 1) await ben.page.keyboard.press('ArrowLeft');
  expect(await caretBefore(editBox(ben)), 'Ben: the caret is one word back').toBe('Words Ben has not ');
  const benSaid = await alerts(ben);

  await remove(ada, id, origin, root);
  await expect(thread(ben).getByText('The first word'), 'Ben: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(editBox(ben), 'Ben: the edit stays open with his words').toHaveText('Words Ben has not saved');
  await expect(editBox(ben), 'Ben: the keyboard stays in the edit box').toBeFocused();
  expect(await caretBefore(editBox(ben)), 'Ben: the caret stays where it was in the edit').toBe('Words Ben has not ');
  await ben.page.keyboard.type('yet ');
  await expect(editBox(ben), 'Ben: his next keys land at the caret in the edit').toHaveText('Words Ben has not yet saved');
  await nothingSaid(ben, benSaid);
  await ben.page.keyboard.press(SUBMIT);
  await expect(editBox(ben), 'Ben: Save closes edit mode').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(message(ben, 'Words Ben has not yet saved'), 'Ben: his words are saved').toHaveCount(1);
  await expect(message(ada, 'Words Ben has not yet saved'), 'and reach Ada').toHaveCount(1, { timeout: PEER_TIMEOUT });
  await nothingSaid(ben, benSaid);
  await ben.page.keyboard.press('Escape');
  await expect(thread(ben), 'Ben: Escape closes the thread').toHaveCount(0);

  // His edit of the reply that the delete promotes: the edit box goes to the head of the thread with his words.
  const other = await post(ada, id, origin, { text: 'Another first comment', quote: 'quick brown' });
  const lead = await post(ben, id, origin, { text: 'Ben will lead this thread', parentId: other });
  await openById(ben, other, 'Ben will lead this thread');
  await editTo(ben, 'Ben will lead this thread', 'His words at the head');
  for (let i = 0; i < 'head'.length; i += 1) await ben.page.keyboard.press('ArrowLeft');
  expect(await caretBefore(editBox(ben)), 'Ben: the caret is one word back').toBe('His words at the ');
  await remove(ada, id, origin, other);
  await expect(thread(ben).getByText('Another first comment'), 'Ben: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(editBox(ben), 'Ben: the edit stays open with his words').toHaveText('His words at the head');
  await expect(thread(ben).locator('[data-comment-message]').first().locator('[data-comment-edit-composer]'), 'Ben: at the head of the thread').toHaveCount(1);
  await expect(editBox(ben), 'Ben: the keyboard is in the edit box').toBeFocused();
  expect(await caretBefore(editBox(ben)), 'Ben: the caret stays where it was in the edit at the head').toBe('His words at the ');
  await ben.page.keyboard.type('new ');
  await expect(editBox(ben), 'Ben: his next keys land at the caret in the edit at the head').toHaveText('His words at the new head');
  await nothingSaid(ben, benSaid);
  await ben.page.keyboard.press(SUBMIT);
  await expect(editBox(ben), 'Ben: Save closes edit mode').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(message(ben, 'His words at the new head'), 'Ben: his words are saved').toHaveCount(1);
  // Ada's first thread is still open over the line; she closes it to reach the other one.
  await ada.page.keyboard.press('Escape');
  await expect(thread(ada), 'Ada: Escape closes the thread').toHaveCount(0);
  await openById(ada, lead, 'His words at the new head');
  await expect(message(ada, 'His words at the new head'), 'and reach Ada').toHaveCount(1, { timeout: PEER_TIMEOUT });
});

test("j15-thread-id: the author's own typed reply stays in its box, with the focus, when she deletes her own first comment @p:mean-1", async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const note = await answeredThread(actors, origin);
  const { ada, ben, id } = note;
  await expect(replyBox(ada), 'Ada: the reply box has the focus').toBeFocused();
  await ada.page.keyboard.type('Ada has not sent this');
  await expect(replyBox(ada)).toHaveText('Ada has not sent this');
  const adaSaid = await alerts(ada);

  await deleteThroughMenu(ada, 'The first word');
  await expect(thread(ada).getByText('The first word'), 'Ada: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(replyBox(ada), 'Ada: her reply stays in its box').toHaveText('Ada has not sent this');
  await expect(thread(ada).getByText('The oldest reply'), 'Ada: the thread stays open under the oldest reply').toBeVisible();
  await expect(replyBox(ada), 'Ada: the focus is in the reply box').toBeFocused();
  await ada.page.keyboard.type(' and more');
  await expect(replyBox(ada), 'Ada: the next keys land in the reply box').toHaveText('Ada has not sent this and more');
  await notInNote(ada, id, 'and more');
  await nothingSaid(ada, adaSaid);
  await ada.page.keyboard.press('Escape');
  await expect(thread(ada), 'Ada: Escape closes the thread').toHaveCount(0);

  // With nothing typed: the focus is in the reply box.
  const quiet = await post(ada, id, origin, { text: 'A quiet first comment', quote: 'quick brown' });
  await post(ben, id, origin, { text: 'A quiet answer', parentId: quiet });
  await openById(ada, quiet, 'A quiet answer');
  await expect(replyBox(ada)).toBeFocused();
  await deleteThroughMenu(ada, 'A quiet first comment');
  await expect(thread(ada).getByText('A quiet first comment'), 'Ada: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(thread(ada).getByText('A quiet answer'), 'Ada: the thread stays open').toBeVisible();
  await expect(replyBox(ada), 'Ada: the focus is in the reply box').toBeFocused();
  await nothingSaid(ada, adaSaid);

  // Her own window cut off, so that her delete comes back late.
  const late = await actors.sameAs(ada, { path: `/d/${id}`, severable: true });
  await live(late, id, 'live');
  const lateRoot = await post(ada, id, origin, { text: 'A late first comment', quote: 'fox jumps' });
  await post(ben, id, origin, { text: 'A late answer', parentId: lateRoot });
  await openById(late, lateRoot, 'A late answer');
  await expect(replyBox(late)).toBeFocused();
  await late.page.keyboard.type('Typed before a late delete');
  await expect(replyBox(late)).toHaveText('Typed before a late delete');
  const lateSaid = await alerts(late);
  late.expectReconnects(4, id);
  severOf(late).reset();
  await deleteThroughMenu(late, 'A late first comment');
  await expect(replyBox(late), 'Ada: the confirmation gives the focus back to the reply box').toBeFocused();
  await expect(replyBox(late), 'Ada: with her text still in it').toHaveText('Typed before a late delete');
  const caret = await caretBefore(replyBox(late));
  expect(caret, 'Ada: the caret is in the box').not.toBeNull();
  severOf(late).restore();
  await expect(thread(late).getByText('A late first comment'), 'Ada: her delete arrives').toHaveCount(0, { timeout: 30_000 });
  await expect(thread(late).getByText('A late answer'), 'Ada: the thread stays open under the answer').toBeVisible();
  await expect(replyBox(late), 'Ada: her text stays in its box').toHaveText('Typed before a late delete');
  await expect(replyBox(late), 'Ada: and keeps the keyboard').toBeFocused();
  expect(await caretBefore(replyBox(late)), 'Ada: and the caret stays where it was').toBe(caret);
  await nothingSaid(late, lateSaid);
  await notInNote(late, id, 'late delete');
});

test('j15-thread-id: a reply typed while cut off stays in its box when a reply and the delete of the first comment arrive together, and when the thread is promoted twice @p:mean-1', async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const note = await sharedNote(actors, origin);
  const { ada, id } = note;
  const { actor: ben } = await peer(actors, note, 'ben', 'editor', true);
  const typed = 'Typed before a reply and a delete arrived together';

  const first = await post(ada, id, origin, { text: 'First thread', quote: 'lazy dog' });
  await openById(ben, first, 'First thread');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await expect(replyBox(ben)).toHaveText(typed);
  const benSaid = await alerts(ben);
  // One update brings him her reply, which he never saw, and the delete that promotes it.
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  const answer = await post(ada, id, origin, { text: 'Ada answers, then deletes', parentId: first });
  await remove(ada, id, origin, first);
  severOf(ben).restore();
  await expect(gutterOf(ben, answer), 'Ben: the promoted reply arrives').toBeVisible({ timeout: 30_000 });
  await expect(gutterOf(ben, first), 'Ben: the first comment is gone').toHaveCount(0);
  await expect(thread(ben).getByText('Ada answers, then deletes'), 'Ben: the thread goes on under her reply').toBeVisible();
  await expect(replyBox(ben), 'Ben: the reply stays in its box').toHaveText(typed);
  await expect(replyBox(ben), 'Ben: and keeps the keyboard').toBeFocused();
  await nothingSaid(ben, benSaid);
  await notInNote(ben, id, typed);
  await ben.page.keyboard.press('Escape');
  await expect(thread(ben), 'Ben: Escape closes the thread').toHaveCount(0);

  // Promoted twice while he is cut off.
  const twice = 'Typed while the thread was promoted twice';
  const second = await post(ada, id, origin, { text: 'Second thread', quote: 'quick brown' });
  const one = await post(ada, id, origin, { text: 'Promoted once', parentId: second });
  const two = await post(ada, id, origin, { text: 'Promoted twice', parentId: second });
  await openById(ben, second, 'Promoted twice');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(twice);
  await expect(replyBox(ben)).toHaveText(twice);
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  await remove(ada, id, origin, second);
  await remove(ada, id, origin, one);
  severOf(ben).restore();
  await expect(gutterOf(ben, two), 'Ben: the second promoted reply leads').toBeVisible({ timeout: 30_000 });
  await expect(thread(ben).getByText('Promoted once'), 'Ben: the first promoted reply is gone').toHaveCount(0);
  await expect(thread(ben).getByText('Promoted twice', { exact: true }), 'Ben: the thread goes on under the second promoted reply').toBeVisible();
  await expect(replyBox(ben), 'Ben: the reply stays in its box').toHaveText(twice);
  await expect(replyBox(ben), 'Ben: and keeps the keyboard').toBeFocused();
  await nothingSaid(ben, benSaid);
  await ben.page.keyboard.press(SUBMIT);
  await settled(ada, ben, id, origin, two, 'Ada marks the thread');
  await expect(message(ben, twice), 'Ben: Send lands in that thread once').toHaveCount(1);
  await openById(ada, two, 'Ada marks the thread');
  await expect(message(ada, twice), 'and Ada has it there once').toHaveCount(1);
});

test('j15-thread-id: with two threads on the same words, one promoted and one deleted whole, the reply in the thread that lives on stays and the other is offered back @p:mean-1', async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const note = await sharedNote(actors, origin);
  const { ada, id } = note;
  const { actor: ben } = await peer(actors, note, 'ben', 'editor', true);
  const benSaid = await alerts(ben);
  for (const typedIn of ['promoted', 'whole'] as const) {
    for (const promotedFirst of [true, false]) {
      const round = `${typedIn}, ${promotedFirst ? 'promoted first' : 'whole first'}`;
      const promoted = await post(ada, id, origin, { text: `Promoted ${round}`, quote: 'lazy dog' });
      const survivor = await post(ada, id, origin, { text: `Survivor ${round}`, parentId: promoted });
      const whole = await post(ada, id, origin, { text: `Whole ${round}`, quote: 'lazy dog' });
      const typed = `Typed in the ${round} thread`;
      for (const rootId of [promoted, whole]) {
        await expect(gutterOf(ben, rootId), `Ben (${round}): the thread arrives`).toHaveCount(1, { timeout: PEER_TIMEOUT });
      }
      if (typedIn === 'promoted') await openByEvent(ben, id, promoted, `Survivor ${round}`);
      else await openByEvent(ben, id, whole, `Whole ${round}`);
      await replyBox(ben).click();
      await ben.page.keyboard.type(typed);
      await expect(replyBox(ben)).toHaveText(typed);

      ben.expectReconnects(4, id);
      severOf(ben).reset();
      for (const which of promotedFirst ? ['promoted', 'whole'] : ['whole', 'promoted']) {
        if (which === 'promoted') await remove(ada, id, origin, promoted);
        else await remove(ada, id, origin, whole, true);
      }
      severOf(ben).restore();
      await expect(gutterOf(ben, survivor), `Ben (${round}): the survivor leads its thread`).toHaveCount(1, { timeout: 30_000 });
      await expect(gutterOf(ben, whole), `Ben (${round}): the thread deleted whole is gone`).toHaveCount(0);
      await expect(gutterOf(ben, promoted), `Ben (${round}): the promoted thread's first comment is gone`).toHaveCount(0);
      if (typedIn === 'promoted') {
        await expect(thread(ben).getByText(`Survivor ${round}`), `Ben (${round}): the thread goes on under the survivor`).toBeVisible();
        await expect(replyBox(ben), `Ben (${round}): the reply stays in its box`).toHaveText(typed);
        await expect(replyBox(ben), `Ben (${round}): and keeps the keyboard`).toBeFocused();
        await nothingSaid(ben, benSaid);
      } else {
        await offeredBack(ben, DELETED_REPLY, typed);
        await expect(thread(ben).getByText(typed), `Ben (${round}): what he typed shows in no thread`).toHaveCount(0);
        if ((await thread(ben).count()) === 0) await openByEvent(ben, id, survivor, `Survivor ${round}`);
        await expect(thread(ben).getByText(`Survivor ${round}`), `Ben (${round}): the thread that lives on is shown`).toBeVisible();
        await expect(replyBox(ben), `Ben (${round}): its box is empty`).toHaveText('');
        while ((await held(ben).count()) > 0) await held(ben).first().getByRole('button', { name: 'Dismiss' }).click();
      }
      await expect(thread(ben).getByText(`Whole ${round}`), `Ben (${round}): the deleted thread is not shown`).toHaveCount(0);
      await notInNote(ben, id, typed);
      await ben.page.keyboard.press('Escape');
      await expect(thread(ben), `Ben (${round}): Escape closes the thread`).toHaveCount(0);
      // The thread that lives on never holds the other thread's text.
      await openByEvent(ben, id, survivor, `Survivor ${round}`);
      if (typedIn === 'whole') await expect(thread(ben).getByText(typed), `Ben (${round}): the text is not in the thread that lives on`).toHaveCount(0);
      await ben.page.keyboard.press('Escape');
      await expect(thread(ben)).toHaveCount(0);
    }
  }
});

test('j15-thread-id: a thread promoted while its old first comment id is given to another thread keeps the reply in its box, and the other thread is not shown @p:mean-1', async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const note = await sharedNote(actors, origin);
  const { ada, id } = note;
  const { actor: ben } = await peer(actors, note, 'ben', 'editor', true);
  const typed = 'Typed in the thread that goes on';
  const first = await post(ada, id, origin, { text: 'First thread', quote: 'quick brown' });
  const earlier = await post(ben, id, origin, { text: 'Ben answered earlier', parentId: first });
  await openById(ben, first, 'Ben answered earlier');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await expect(replyBox(ben)).toHaveText(typed);
  const benSaid = await alerts(ben);

  // While he is cut off she deletes her first comment and writes an unrelated thread under its id, on other words.
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  await remove(ada, id, origin, first);
  await post(ada, id, origin, { id: first, text: 'An unrelated thread', quote: 'second line' });
  severOf(ben).restore();
  await expect.poll(() => painted(ben, id), { message: 'Ben: the unrelated thread arrives, on its own words', timeout: 30_000 }).toEqual(['quick brown', 'second line']);
  await expect(gutterOf(ben, earlier), 'Ben: his earlier reply leads its thread').toHaveCount(1);
  await expect(thread(ben).getByText('First thread'), 'Ben: the first comment is gone').toHaveCount(0);
  await expect(thread(ben).getByText('Ben answered earlier'), 'Ben: the thread is open under his earlier reply').toBeVisible();
  await expect(replyBox(ben), 'Ben: the reply stays in its box').toHaveText(typed);
  await expect(replyBox(ben), 'Ben: and keeps the keyboard').toBeFocused();
  await expect(thread(ben).getByText('An unrelated thread'), 'Ben: the unrelated thread is not in his thread view').toHaveCount(0);
  await nothingSaid(ben, benSaid);
  await ben.page.keyboard.press(SUBMIT);
  await settled(ada, ben, id, origin, earlier, 'Ada marks the thread');
  await expect(message(ben, typed), 'Ben: Send lands under his earlier reply, once').toHaveCount(1);
  await openById(ada, earlier, 'Ada marks the thread');
  await expect(message(ada, typed), 'and Ada has it there').toHaveCount(1);
  await openByEvent(ada, id, first, 'An unrelated thread');
  await expect(message(ada, typed), 'and not in the unrelated thread').toHaveCount(0);
});

test("j15-thread-id: a reply sent to a thread whose first comment's id was given to another thread while it was on its way is refused and offered back @p:mean-1", async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const note = await sharedNote(actors, origin);
  const { ada, id } = note;
  const { actor: ben } = await peer(actors, note, 'ben', 'editor', true);
  const typed = 'Sent to a thread that was replaced';
  const first = await post(ada, id, origin, { text: 'First thread', quote: 'quick brown' });
  await openById(ben, first, 'First thread');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await expect(replyBox(ben)).toHaveText(typed);

  // Cut off, he does not see her delete his thread whole and write an unrelated one under the same id; he presses Send.
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  await remove(ada, id, origin, first, true);
  await post(ada, id, origin, { id: first, text: 'An unrelated thread', quote: 'second line' });
  ben.expectHttp(409, `/api/docs/${id}/comments`);
  const answered = ben.page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === `/api/docs/${id}/comments`);
  await ben.page.keyboard.press(SUBMIT);
  await answered;
  await post(ada, id, origin, { text: 'Ada marks the unrelated thread', parentId: first });
  await openById(ada, first, 'Ada marks the unrelated thread');
  await expect(message(ada, typed), 'Ada: the unrelated thread holds no reply of his').toHaveCount(0);

  await offeredBack(ben, DELETED_REPLY, typed);
  await expect(ben.page.getByText(THREAD_GONE), 'Ben: one event, one sentence').toHaveCount(0);
  severOf(ben).restore();
  await expect.poll(() => painted(ben, id), { message: 'Ben: the unrelated thread arrives', timeout: 30_000 }).toEqual(['second line']);
  await expect(held(ben), 'Ben: still offered once').toHaveCount(1);
  await openByEvent(ben, id, first, 'Ada marks the unrelated thread');
  await expect(message(ben, typed), 'Ben: the unrelated thread holds no reply of his').toHaveCount(0);
  await notInNote(ben, id, typed);
});

test('j15-thread-id: a reply whose answer was lost is in its thread once after the thread\'s first comment is deleted and it is sent again @p:mean-1', async ({ actors, stack }) => {
  const origin = stack.baseUrl;
  const { ada, ben, id, root } = await answeredThread(actors, origin);
  const typed = 'Sent once, its answer lost';
  // Ben's next reply reaches the server and the page is told it timed out.
  const createPath = `/api/docs/${id}/comments`;
  let lose = true;
  ben.expectHttp(408, createPath);
  // Sent again under the id it was written with, the reply is answered `exists` (409), which the window takes as landed.
  ben.expectHttp(409, createPath);
  await ben.page.route((url) => url.pathname === createPath, async (route) => {
    if (route.request().method() !== 'POST' || !lose) return route.fallback();
    lose = false;
    await route.fetch();
    return route.fulfill({ status: 408, contentType: 'application/json', body: JSON.stringify({ error: 'timeout' }) });
  });
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await ben.page.keyboard.press(SUBMIT);
  await expect(ben.page.getByText(FAILED), 'Ben: the lost answer is said').toBeVisible({ timeout: PEER_TIMEOUT });
  await expect(message(ben, typed), 'Ben: his reply is in the thread').toHaveCount(1, { timeout: PEER_TIMEOUT });
  await expect(replyBox(ben), 'Ben: its text is back in his box').toHaveText(typed);

  await remove(ada, id, origin, root);
  await expect(thread(ben).getByText('The first word'), 'Ben: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(replyBox(ben), 'Ben: the reply stays in its box').toHaveText(typed);
  await expect(held(ben), 'Ben: nothing is offered back').toHaveCount(0);
  await expect.poll(async () => { const ids = await gutterIds(ben); return ids.length === 1 && ids[0] !== root; }, { message: 'Ben: the thread has a new first comment', timeout: PEER_TIMEOUT }).toBe(true);
  const head = gutterIdOf(await gutterIds(ben), [root]);

  await replyBox(ben).click();
  const answered = ben.page.waitForResponse((response) => response.request().method() === 'POST' && new URL(response.url()).pathname === createPath);
  await ben.page.keyboard.press(SUBMIT);
  await answered;
  await settled(ada, ben, id, origin, head!, 'Ada marks the thread');
  await expect(message(ben, typed), 'Ben: his reply is in the thread once').toHaveCount(1);
  await expect(message(ada, typed), 'and once for Ada').toHaveCount(1, { timeout: PEER_TIMEOUT });
});
