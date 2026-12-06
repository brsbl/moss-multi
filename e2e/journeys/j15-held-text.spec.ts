// j15-held-text (T9.61; docs/design/comments.md §12): text typed in a comment thread is the person's. When the comment
// they are replying under stops being the same comment, or they can no longer comment, the window takes the text out
// of the thread and offers it back in the pane's unsaved-text card, with one sentence and Copy; a thread at rest, and
// the person's own acts, keep Moss's behaviour.
import type { LexicalEditor } from 'lexical';
import type { Locator } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { BODY_BINDING_ATTR, BOTTOM_REGION_ATTR, COMMENT_HELD_ATTR, CONNECTION_ATTR, DOC_STATE_ATTR, paneSelector } from '../lib/contract.ts';
import { grantDoc, type GrantRole } from '../lib/grants.ts';
import type { Principal } from '../lib/principals.ts';
import { caret, openIn, settled, sharedNote as suggestNote } from '../lib/suggest.ts';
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

// T9.61 (comments.md §12): text typed in a thread is the person's. When the comment they are replying under stops
// being the same comment, or they can no longer comment, the window takes the text out of the thread and offers it
// back with one sentence and Copy. The product never puts it into a thread; only the person's own keys do.
const DELETED_REPLY = 'The comment you were replying to was deleted, so your reply was not added.';
const DELETED_EDIT = 'A comment in this thread was deleted while you were editing, so your changes were not saved.';
const READ_ONLY_REPLY = 'You can’t comment on this note now, so your reply was not added.';
const THREAD_GONE = 'That thread is gone, so the reply was not added.';
/** A space and then letters: what leg 1 types first into an emptied box and into a box at rest. */
const FIRST_KEYS = ' then these words';

/** The open thread's reply box. */
const replyBox = (actor: Actor) => thread(actor).locator('[data-comment-reply-composer] [contenteditable="true"]');
/** The open thread's edit box. */
const editBox = (actor: Actor) => thread(actor).locator('[data-comment-edit-composer] [contenteditable="true"]');
/** Each text offered back to this person. */
const held = (actor: Actor) => actor.page.locator(`[${COMMENT_HELD_ATTR}]`);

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

/** Opens the thread whose first comment is `rootId` through its own gutter icon. */
async function openById(actor: Actor, rootId: string, text: string): Promise<void> {
  const icon = actor.page.locator(`[data-comment-gutter-id="${rootId}"]`);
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

/** Records what the page writes to the clipboard (WebKit cannot read it back). */
const recordCopies = (actor: Actor) => actor.page.evaluate(() => {
  const copies: string[] = [];
  (window as unknown as { __copies: string[] }).__copies = copies;
  const writeText = (text: string) => {
    copies.push(text);
    return Promise.resolve();
  };
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});
const copies = (actor: Actor) => actor.page.evaluate(() => (window as unknown as { __copies: string[] }).__copies);
/** A clipboard that refuses every write, as a browser without the permission does. */
const refuseCopies = (actor: Actor) => actor.page.evaluate(() => {
  const writeText = () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
});

/** The text an offer holds, as the person reads it. */
async function offeredText(offer: Locator): Promise<string> {
  // The card shows a text once it is asked to (Show text, which leaves the keyboard where it is).
  if ((await offer.locator('pre').count()) === 0) await offer.getByRole('button', { name: 'Show text' }).click();
  return (await offer.locator('pre').textContent()) ?? '';
}

/** Exactly one text is offered back, of `kind`, under `sentence`, and it is `text` whole. */
async function offeredBack(actor: Actor, kind: 'reply' | 'edit', sentence: string, text: string, what = 'what was typed is offered back, once'): Promise<Locator> {
  await expect(held(actor), `${actor.label}: ${what}`).toHaveCount(1, { timeout: PEER_TIMEOUT });
  const offer = held(actor);
  await expect(offer, `${actor.label}: it is said in one sentence`).toContainText(sentence);
  await expect(offer).toHaveAttribute(COMMENT_HELD_ATTR, kind);
  expect(await offeredText(offer), `${actor.label}: the text is whole, as typed`).toBe(text);
  return offer;
}

/** Copy hands the person exactly `text`, and says so. */
async function copyBack(actor: Actor, offer: Locator, text: string): Promise<void> {
  await recordCopies(actor);
  await offer.getByRole('button', { name: 'Copy what wasn’t saved' }).click();
  await expect(offer.getByRole('button', { name: 'Copied' }), `${actor.label}: Copy says it copied`).toBeVisible();
  expect(await copies(actor), `${actor.label}: Copy hands back exactly what was typed`).toEqual([text]);
}

/** Dismisses every offer this person has. */
async function dismissAll(actor: Actor): Promise<void> {
  while ((await held(actor).count()) > 0) await held(actor).first().getByRole('button', { name: 'Dismiss' }).click();
}

/** Nothing typed in a thread landed in the note's body. */
async function notInNote(actor: Actor, id: string, text: string): Promise<void> {
  expect(await ui.fieldText(actor, id, 'body'), `${actor.label}: nothing lands in the note`).not.toContain(text);
}

/** `actor`'s pane on `id` is live, its body at `binding`, observed for remounts. */
async function live(actor: Actor, id: string, binding: 'live' | 'readonly'): Promise<void> {
  await expect(actor.page.locator(paneSelector(id)), `${actor.label}: the pane goes live`).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(actor, id)).toHaveAttribute(BODY_BINDING_ATTR, binding, { timeout: BIND_TIMEOUT });
  await actor.observeEditor(id);
}

/** `label`, an editor on Ada's note, in a window whose doc sockets can be cut off. */
async function cutOffPeer(actors: Actors, note: Note, label = 'ben'): Promise<{ actor: Actor; principal: Principal }> {
  const principal = await actors.principal(label);
  await grantDoc(note.ada, note.id, principal, 'editor');
  const actor = await actors.open(principal, { path: `/d/${note.id}`, severable: true });
  await live(actor, note.id, 'live');
  return { actor, principal };
}

/** The actor's sever, which a cut-off window has. */
function severOf(actor: Actor): NonNullable<Actor['sever']> {
  if (!actor.sever) throw new Error(`${actor.label} is not severable`);
  return actor.sever;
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
 * Moss's delete confirmation of one comment. Its content carries no dialog role here (the confirmation's cancel-focus
 * seam passes `role` through even when it is unset), so it is found by Moss's blocking-dialog mark and its title.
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

test("j15-social: a reply being typed when the thread's first comment is deleted is offered back to its typist @p:mean-1", async ({ actors, stack }) => {
  const { ada, ben, id, root } = await answeredThread(actors, stack.baseUrl);
  await expect(replyBox(ben), 'Ben: the reply box has the focus').toBeFocused();
  await ben.page.keyboard.type('Ben has not sent this');
  await expect(replyBox(ben)).toHaveText('Ben has not sent this');

  const placed = await ui.body(ben, id).boundingBox();
  await remove(ada, id, stack.baseUrl, root);
  await expect(thread(ben).getByText('The first word'), 'Ben: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  const offer = await offeredBack(ben, 'reply', DELETED_REPLY, 'Ben has not sent this');
  expect((await ui.body(ben, id).boundingBox())?.y, 'Ben: the note does not move when the card appears').toBe(placed?.y);
  await expect(thread(ben).getByText('The oldest reply'), 'Ben: the thread stays open under the earlier reply').toBeVisible();
  await expect(replyBox(ben), 'Ben: the text is in one place: the reply box is empty').toHaveText('');
  await expect(replyBox(ben), 'Ben: the reply box keeps the keyboard').toBeFocused();
  // The first keys after the hand-back are a space and then letters: the control below types the same keys into a
  // box at rest.
  await ben.page.keyboard.type(FIRST_KEYS);
  await expect(replyBox(ben), 'Ben: the next keys land in the reply box').toContainText(FIRST_KEYS.trim());
  const afterHandBack = (await replyBox(ben).textContent()) ?? '';
  await notInNote(ben, id, FIRST_KEYS.trim());
  await expect(held(ada), 'Ada typed nothing: she is offered nothing').toHaveCount(0);

  // He takes it back himself. A press on the offer is not a click away: the thread stays open with its box.
  await copyBack(ben, offer, 'Ben has not sent this');
  await expect(thread(ben).getByText('The oldest reply'), 'Ben: Copy leaves the thread open').toBeVisible();
  await expect(replyBox(ben), 'Ben: and what he typed since stays in its box').toHaveText(afterHandBack);
  await expect(replyBox(ben), 'Ben: and the keyboard stays in the box').toBeFocused();
  // His own keys, in the thread he chose, stand in for the paste (the clipboard here is the recorded one).
  await ben.page.keyboard.press('ControlOrMeta+a');
  await ben.page.keyboard.type((await copies(ben))[0]!);
  await expect(replyBox(ben)).toHaveText('Ben has not sent this');
  await ben.page.keyboard.press(SUBMIT);
  await expect(message(ben, 'Ben has not sent this'), 'Ben: his reply joins the thread he chose, once').toHaveCount(1);
  await expect(message(ada, 'Ben has not sent this'), 'and it reaches Ada in that thread').toHaveCount(1, { timeout: PEER_TIMEOUT });
  await expect(offer, 'Ben: the offer stays until he dismisses it').toBeVisible();
  await offer.getByRole('button', { name: 'Dismiss' }).click();
  await expect(held(ben), 'Ben: Dismiss removes it').toHaveCount(0);
  await expect(thread(ben).getByText('The oldest reply'), 'Ben: Dismiss leaves the thread open too').toBeVisible();

  // The control: in the same thread at rest, reopened by hand with nothing typed, the same keys go into its empty reply
  // box. The box the hand-back emptied must hold what this box holds. And this box must not keep the space typed first
  // into it: if it did, a space lost across a hand-back (below) would be this change's, not the box's.
  await ben.page.keyboard.press('Escape');
  await expect(thread(ben), 'Ben: Escape closes the thread').toHaveCount(0);
  await openThread(ben, id, 'The oldest reply');
  await expect(replyBox(ben), 'Ben: the thread at rest opens with an empty box').toHaveText('');
  await expect(replyBox(ben), 'Ben: and its box has the focus').toBeFocused();
  await ben.page.keyboard.type(FIRST_KEYS);
  await expect(replyBox(ben), 'Ben: the keys reach the box at rest').toContainText(FIRST_KEYS.trim());
  const firstAtRest = (await replyBox(ben).textContent()) ?? '';
  test.info().annotations.push({ type: 'space-first', description: JSON.stringify({ keys: FIRST_KEYS, afterHandBack, atRest: firstAtRest }) });
  expect(firstAtRest, 'Ben: the premise: an empty reply box at rest does not keep a space typed first into it').not.toMatch(/^\s/);
  expect(afterHandBack, 'Ben: the control: the box the hand-back emptied holds what a box at rest holds for a space and letters').toBe(firstAtRest);
  await notInNote(ben, id, FIRST_KEYS.trim());
  await expect(held(ben), 'Ben: nothing is offered back for a box at rest').toHaveCount(0);

  // A second note: he types one sentence at a person's pace across her delete. Every character is in one place.
  const second = await sharedNote(actors, stack.baseUrl);
  const { actor: cal } = await peer(actors, second, 'cal', 'editor');
  const secondRoot = await post(second.ada, second.id, stack.baseUrl, { text: 'A first comment', quote: 'quick brown' });
  const earlier = await post(second.ada, second.id, stack.baseUrl, { text: 'An earlier reply', parentId: secondRoot });
  await openById(cal, secondRoot, 'An earlier reply');
  await expect(replyBox(cal), 'Cal: the reply box has the focus').toBeFocused();
  const sentence = 'Cal keeps typing this sentence at a steady pace while the first comment of the thread is deleted';
  const typing = cal.page.keyboard.type(sentence, { delay: 60 });
  await expect(replyBox(cal), 'Cal: his first words are in the box').toContainText('Cal keeps typing');
  await remove(second.ada, second.id, stack.baseUrl, secondRoot);
  await typing;
  await expect(held(cal), 'Cal: what was typed is offered back, once').toHaveCount(1, { timeout: PEER_TIMEOUT });
  const before = await offeredText(held(cal));
  const after = (await replyBox(cal).textContent()) ?? '';
  const keysAfter = sentence.slice(before.length);
  expect(sentence.startsWith(before), 'Cal: the notice offers the keys typed before the delete, each once').toBe(true);
  expect(after.length, 'Cal: keys typed after the delete are in the box').toBeGreaterThan(0);
  await notInNote(cal, second.id, 'steady pace');

  // The control: the same keys, at the same pace, typed into the empty reply box of a thread at rest. What Moss's box
  // does with them there is what the box emptied by the hand-back must do (a space typed first into an empty box
  // is the box's own to keep or not).
  await cal.page.keyboard.press('Escape');
  await expect(thread(cal), 'Cal: Escape closes the thread').toHaveCount(0);
  await openById(cal, earlier, 'An earlier reply');
  await expect(replyBox(cal), 'Cal: the thread at rest opens with an empty box').toHaveText('');
  await expect(replyBox(cal), 'Cal: and its box has the focus').toBeFocused();
  await cal.page.keyboard.type(keysAfter, { delay: 60 });
  await expect(replyBox(cal), 'Cal: the keys reach the box at rest').toContainText(keysAfter.trim().slice(-12));
  const atRest = (await replyBox(cal).textContent()) ?? '';
  test.info().annotations.push({ type: 'typing-across', description: JSON.stringify({ before, after, keysAfter, atRest }) });
  expect(after, 'Cal: the box emptied by the hand-back holds what a box at rest holds for the same keys').toBe(atRest);
  // Every key but a space typed first into the emptied box is exactly where it was typed.
  if (keysAfter.startsWith(' ')) expect(after.trim(), 'Cal: the box holds every key typed after the delete but its first space, each once').toBe(keysAfter.trim());
  else expect(before + after, 'Cal: what the notice offers, then what the box holds, is the sentence, each key once').toBe(sentence);
});

test("j15-social: an edit of one's own reply being typed when the thread's first comment is deleted is offered back @p:mean-1", async ({ actors, stack }) => {
  const { ada, ben, id, root } = await answeredThread(actors, stack.baseUrl);
  await message(ben, 'The oldest reply').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(ben.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await ben.page.getByRole('menuitem', { name: /^Edit / }).click();
  await expect(editBox(ben)).toBeFocused();
  await ben.page.keyboard.press('ControlOrMeta+a');
  await ben.page.keyboard.type('Words Ben has not saved');
  await expect(editBox(ben)).toHaveText('Words Ben has not saved');

  await remove(ada, id, stack.baseUrl, root);
  await expect(thread(ben).getByText('The first word'), 'Ben: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  const offer = await offeredBack(ben, 'edit', DELETED_EDIT, 'Words Ben has not saved');
  await expect(editBox(ben), 'Ben: edit mode is closed').toHaveCount(0);
  await expect(thread(ben).locator('[data-comment-message]').first(), 'Ben: his reply shows its stored text and leads the thread').toContainText('The oldest reply');
  await expect(thread(ben).getByText('Words Ben has not saved'), 'Ben: the unsaved words show in no thread').toHaveCount(0);
  await copyBack(ben, offer, 'Words Ben has not saved');

  // He opens Edit again and types them: they are saved, and reach Ada.
  await message(ben, 'The oldest reply').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(ben.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await ben.page.getByRole('menuitem', { name: /^Edit / }).click();
  await expect(editBox(ben)).toBeFocused();
  await ben.page.keyboard.press('ControlOrMeta+a');
  await ben.page.keyboard.type((await copies(ben))[0]!);
  await ben.page.keyboard.press(SUBMIT);
  await expect(editBox(ben), 'Ben: the save closes edit mode').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(message(ben, 'Words Ben has not saved'), 'Ben: his words are saved').toHaveCount(1);
  await expect(message(ada, 'Words Ben has not saved'), 'and reach Ada').toHaveCount(1, { timeout: PEER_TIMEOUT });
});

test("j15-social: the author's typed reply is offered back when she deletes her own first comment, and the focus is back in the reply box @p:mean-1", async ({ actors, stack }) => {
  const note = await answeredThread(actors, stack.baseUrl);
  const { ada, ben, id } = note;
  const origin = stack.baseUrl;
  await expect(replyBox(ada), 'Ada: the reply box has the focus').toBeFocused();
  await ada.page.keyboard.type('Ada has not sent this');
  await expect(replyBox(ada)).toHaveText('Ada has not sent this');

  await deleteThroughMenu(ada, 'The first word');
  await expect(thread(ada).getByText('The first word'), 'Ada: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  const offer = await offeredBack(ada, 'reply', DELETED_REPLY, 'Ada has not sent this');
  await expect(thread(ada).getByText('The oldest reply'), 'Ada: the thread stays open under the earlier reply').toBeVisible();
  await expect(replyBox(ada), 'Ada: the text is in one place: the reply box is empty').toHaveText('');
  await expect(replyBox(ada), 'Ada: the confirmation gives the focus back to the reply box').toBeFocused();
  await ada.page.keyboard.type('typed after');
  await expect(replyBox(ada), 'Ada: the next keys land in the reply box').toHaveText('typed after');
  await notInNote(ada, id, 'typed after');
  await copyBack(ada, offer, 'Ada has not sent this');
  await dismissAll(ada);
  await ada.page.keyboard.press('Escape');
  await expect(thread(ada), 'Ada: Escape closes the thread').toHaveCount(0);

  // With nothing typed: nothing is offered, and the focus is in the reply box.
  const quiet = await post(ada, id, origin, { text: 'A quiet first comment', quote: 'quick brown' });
  await post(ben, id, origin, { text: 'A quiet answer', parentId: quiet });
  await openById(ada, quiet, 'A quiet answer');
  await expect(replyBox(ada)).toBeFocused();
  await deleteThroughMenu(ada, 'A quiet first comment');
  await expect(thread(ada).getByText('A quiet first comment'), 'Ada: the first comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(thread(ada).getByText('A quiet answer'), 'Ada: the thread stays open').toBeVisible();
  await expect(replyBox(ada), 'Ada: the confirmation gives the focus back to the reply box').toBeFocused();
  await expect(held(ada), 'Ada typed nothing: nothing is offered').toHaveCount(0);

  // Her own window cut off, so that her delete comes back late.
  const late = await actors.sameAs(ada, { path: `/d/${id}`, severable: true });
  await live(late, id, 'live');
  const lateRoot = await post(ada, id, origin, { text: 'A late first comment', quote: 'fox jumps' });
  await post(ben, id, origin, { text: 'A late answer', parentId: lateRoot });
  await openById(late, lateRoot, 'A late answer');
  await expect(replyBox(late)).toBeFocused();
  await late.page.keyboard.type('Typed before a late delete');
  await expect(replyBox(late)).toHaveText('Typed before a late delete');
  late.expectReconnects(4, id);
  severOf(late).reset();
  await deleteThroughMenu(late, 'A late first comment');
  await expect(replyBox(late), 'Ada: the confirmation gives the focus back to the reply box').toBeFocused();
  await expect(replyBox(late), 'Ada: with her text still in it').toHaveText('Typed before a late delete');
  severOf(late).restore();
  await expect(thread(late).getByText('A late first comment'), 'Ada: her delete arrives').toHaveCount(0, { timeout: 30_000 });
  await offeredBack(late, 'reply', DELETED_REPLY, 'Typed before a late delete');
  await expect(replyBox(late), 'Ada: the reply box is empty').toHaveText('');
  await expect(replyBox(late), 'Ada: and keeps the keyboard').toBeFocused();
  await notInNote(late, id, 'late delete');
});

test('j15-social: a reply being typed when its whole thread is deleted, or its typist is lowered to view, is offered back @p:mean-1', async ({ actors, stack }) => {
  const { ada, ben, benPrincipal, id, root } = await answeredThread(actors, stack.baseUrl);
  const origin = stack.baseUrl;
  const second = await post(ada, id, origin, { text: 'Second thread', quote: 'second line' });
  await expect(ben.page.locator(`[data-comment-gutter-id="${second}"]`), 'Ben: the second thread arrives').toBeVisible({ timeout: PEER_TIMEOUT });

  await expect(replyBox(ben), 'Ben: the reply box has the focus').toBeFocused();
  await ben.page.keyboard.type('Typed in a thread that is deleted');
  await expect(replyBox(ben)).toHaveText('Typed in a thread that is deleted');
  await remove(ada, id, origin, root, true);
  await expect(thread(ben), 'Ben: the deleted thread closes').toHaveCount(0, { timeout: PEER_TIMEOUT });
  const first = await offeredBack(ben, 'reply', DELETED_REPLY, 'Typed in a thread that is deleted');
  await notInNote(ben, id, 'Typed in a thread');
  await first.getByRole('button', { name: 'Dismiss' }).click();
  await expect(held(ben)).toHaveCount(0);

  // Guards, green before and after: a thread he opens himself, and one he switches to in place, start empty.
  const third = await post(ada, id, origin, { text: 'Third thread', quote: 'quick brown' });
  await expect(ben.page.locator(`[data-comment-gutter-id="${third}"]`), 'Ben: the third thread arrives').toBeVisible({ timeout: PEER_TIMEOUT });
  await openById(ben, second, 'Second thread');
  await expect(replyBox(ben), 'Ben: a thread he opens starts with an empty box').toHaveText('');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type('Meant for the second thread only');
  await expect(replyBox(ben)).toHaveText('Meant for the second thread only');
  await openByEvent(ben, id, third, 'Third thread');
  await expect(replyBox(ben), 'Ben: the thread he switches to starts with an empty box').toHaveText('');
  await expect(held(ben), 'Ben: his own switch is his own: nothing is offered back').toHaveCount(0);

  // Lowered from edit to view while he types in the third thread.
  await replyBox(ben).click();
  await ben.page.keyboard.type('Typed before the lowering');
  await expect(replyBox(ben)).toHaveText('Typed before the lowering');
  ben.expectReconnects(3, id);
  const lowered = await ada.context.request.patch(`/api/docs/${id}/members`, { headers: { origin }, data: { principalId: benPrincipal.id!, role: 'viewer' } });
  expect(lowered.status(), 'Ada lowers Ben to view').toBe(200);
  await expect(replyBox(ben), 'Ben: a viewer has no reply box').toHaveCount(0, { timeout: 20_000 });
  await offeredBack(ben, 'reply', READ_ONLY_REPLY, 'Typed before the lowering');
  await expect(thread(ben).getByText('Third thread'), 'Ben: the thread stays open to read').toBeVisible();
});

test('j15-social: a reply typed while cut off is offered back when a reply and the delete of the first comment arrive together @p:mean-1', async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const origin = stack.baseUrl;
  const { actor: ben } = await cutOffPeer(actors, note);
  const typed = 'Typed before a reply and a delete arrived together';

  const first = await post(ada, id, origin, { text: 'First thread', quote: 'lazy dog' });
  await openById(ben, first, 'First thread');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await expect(replyBox(ben)).toHaveText(typed);
  // One update brings him her reply, which he never saw, and the delete that promotes it.
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  const answer = await post(ada, id, origin, { text: 'Ada answers, then deletes', parentId: first });
  await remove(ada, id, origin, first);
  severOf(ben).restore();
  await expect(ben.page.locator(`[data-comment-gutter-id="${answer}"]`), 'Ben: the promoted reply arrives').toBeVisible({ timeout: 30_000 });
  await expect(ben.page.locator(`[data-comment-gutter-id="${first}"]`), 'Ben: the first comment is gone').toHaveCount(0);
  await offeredBack(ben, 'reply', DELETED_REPLY, typed);
  await expect(thread(ben).getByText(typed), 'Ben: what he typed shows in no thread').toHaveCount(0);
  await notInNote(ben, id, typed);
});

test('j15-social: a reply typed in a thread whose id is used again for another thread is offered back, never left in that thread @p:mean-1', async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const origin = stack.baseUrl;
  const { actor: ben } = await cutOffPeer(actors, note);

  // The first comment's id used again.
  const typed = 'Typed in the thread that was deleted';
  const first = await post(ada, id, origin, { text: 'First thread', quote: 'quick brown' });
  await openById(ben, first, 'First thread');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await expect(replyBox(ben)).toHaveText(typed);
  // While he is cut off she deletes the whole thread and writes an unrelated one under the same id, on other words.
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  await remove(ada, id, origin, first, true);
  await post(ada, id, origin, { id: first, text: 'An unrelated thread', quote: 'second line' });
  severOf(ben).restore();
  await expect.poll(() => painted(ben, id), { message: 'Ben: the unrelated thread arrives, on its own words', timeout: 30_000 }).toEqual(['second line']);
  await expect(thread(ben).getByText(typed), 'Ben: what he typed is not in the thread now under that id').toHaveCount(0);
  await offeredBack(ben, 'reply', DELETED_REPLY, typed);
  await expect(thread(ben), 'Ben: the thread is closed').toHaveCount(0);
  await notInNote(ben, id, typed);
  await dismissAll(ben);

  // A reply's id used again.
  const typedAgain = 'Typed in the thread whose reply id was taken';
  const again = await post(ada, id, origin, { text: 'Another thread', quote: 'lazy dog' });
  const answer = await post(ada, id, origin, { text: 'Its answer', parentId: again });
  await openById(ben, again, 'Its answer');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typedAgain);
  await expect(replyBox(ben)).toHaveText(typedAgain);
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  await remove(ada, id, origin, again, true);
  await post(ada, id, origin, { id: answer, text: 'An unrelated thread under the answer id', quote: 'fox jumps' });
  severOf(ben).restore();
  await expect.poll(() => painted(ben, id), { message: 'Ben: the unrelated thread arrives, on its own words', timeout: 30_000 }).toEqual(['fox jumps', 'second line']);
  await expect(thread(ben).getByText(typedAgain), 'Ben: what he typed is not in the thread now under that id').toHaveCount(0);
  await offeredBack(ben, 'reply', DELETED_REPLY, typedAgain);
  await expect(thread(ben), 'Ben: the thread is closed').toHaveCount(0);
  await expect(ben.page.getByText('An unrelated thread under the answer id'), 'Ben: the unrelated thread is not opened for him').toHaveCount(0);
  await notInNote(ben, id, typedAgain);
});

test("j15-social: a reply sent as its thread's first comment is deleted is offered back @p:mean-1", async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const origin = stack.baseUrl;
  const { actor: ben } = await cutOffPeer(actors, note);
  const typed = 'Sent as the first comment went';

  const first = await post(ada, id, origin, { text: 'First thread', quote: 'lazy dog' });
  const answer = await post(ada, id, origin, { text: 'An earlier reply', parentId: first });
  await openById(ben, first, 'An earlier reply');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await expect(replyBox(ben)).toHaveText(typed);
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  await remove(ada, id, origin, first);
  // The server refuses the reply: its thread is gone (parent-missing).
  ben.expectHttp(409, `/api/docs/${id}/comments`);
  await ben.page.keyboard.press(SUBMIT);
  await offeredBack(ben, 'reply', DELETED_REPLY, typed, 'what was sent is offered back, once');
  await expect(message(ben, typed), 'Ben: the pending reply leaves the thread').toHaveCount(0);
  await expect(ben.page.getByText(THREAD_GONE), 'Ben: one event, one sentence').toHaveCount(0);

  severOf(ben).restore();
  await expect(ben.page.locator(`[data-comment-gutter-id="${first}"]`), 'Ben: the delete arrives').toHaveCount(0, { timeout: 30_000 });
  await expect(ben.page.locator(`[data-comment-gutter-id="${answer}"]`)).toBeVisible();
  await expect(held(ben), 'Ben: still offered once').toHaveCount(1);
  await expect(thread(ben).getByText(typed), 'Ben: the reply is in no thread').toHaveCount(0);
  await openByEvent(ada, id, answer, 'An earlier reply');
  await expect(message(ada, typed), 'and none reached Ada').toHaveCount(0);
});

test('j15-social: with two threads on the same words, one promoted and one deleted whole, a reply typed in either is offered back and shows in neither @p:mean-1', async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const origin = stack.baseUrl;
  const { actor: ben } = await cutOffPeer(actors, note);
  for (const typedIn of ['promoted', 'whole'] as const) {
    for (const promotedFirst of [true, false]) {
      const round = `${typedIn}, ${promotedFirst ? 'promoted first' : 'whole first'}`;
      const promoted = await post(ada, id, origin, { text: `Promoted ${round}`, quote: 'lazy dog' });
      const survivor = await post(ada, id, origin, { text: `Survivor ${round}`, parentId: promoted });
      const whole = await post(ada, id, origin, { text: `Whole ${round}`, quote: 'lazy dog' });
      const typed = `Typed in the ${round} thread`;
      for (const rootId of [promoted, whole]) {
        await expect(ben.page.locator(`[data-comment-gutter-id="${rootId}"]`), `Ben (${round}): the thread arrives`).toHaveCount(1, { timeout: PEER_TIMEOUT });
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
      await offeredBack(ben, 'reply', DELETED_REPLY, typed);
      await expect(thread(ben).getByText(typed), `Ben (${round}): what he typed shows in no thread`).toHaveCount(0);
      await notInNote(ben, id, typed);
      // The thread that lives on holds nothing of it.
      await expect(thread(ben).getByText(`Whole ${round}`), `Ben (${round}): the deleted thread is not shown`).toHaveCount(0);
      if ((await thread(ben).count()) === 0) await openByEvent(ben, id, survivor, `Survivor ${round}`);
      await expect(thread(ben).getByText(`Survivor ${round}`), `Ben (${round}): the thread that lives on is shown`).toBeVisible();
      await expect(replyBox(ben), `Ben (${round}): its box is empty`).toHaveText('');
      await dismissAll(ben);
      await ben.page.keyboard.press('Escape');
      await expect(thread(ben), `Ben (${round}): Escape closes the thread`).toHaveCount(0);
    }
  }
});

test("j15-social: in the author's second window an unsaved edit of a deleted first comment is offered back, and a delete confirmation on a comment that is gone closes @p:mean-1", async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const origin = stack.baseUrl;
  const { actor: ben } = await peer(actors, note, 'ben', 'commenter');
  const other = await actors.sameAs(ada, { path: `/d/${id}` });
  await live(other, id, 'live');

  // She edits her first comment in her second window and deletes it in the first.
  const first = await post(ada, id, origin, { text: 'Her first comment', quote: 'lazy dog' });
  await post(ben, id, origin, { text: 'Ben answers', parentId: first });
  await openById(other, first, 'Ben answers');
  await message(other, 'Her first comment').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(other.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await other.page.getByRole('menuitem', { name: /^Edit / }).click();
  await expect(editBox(other)).toBeFocused();
  await other.page.keyboard.press('ControlOrMeta+a');
  await other.page.keyboard.type('Her words not yet saved');
  await expect(editBox(other)).toHaveText('Her words not yet saved');
  await remove(ada, id, origin, first);
  await offeredBack(other, 'edit', DELETED_EDIT, 'Her words not yet saved', 'the unsaved edit is offered back');
  await expect(editBox(other), 'her second window: edit mode is gone').toHaveCount(0);
  await expect(thread(other).getByText('Ben answers'), 'her second window: the thread stays open').toBeVisible();
  await replyBox(other).click();
  await other.page.keyboard.type('The box takes keys');
  await expect(replyBox(other), 'her second window: the reply box takes keys').toHaveText('The box takes keys');
  await notInNote(other, id, 'The box takes keys');
  await dismissAll(other);
  await other.page.keyboard.press('Escape');
  await expect(thread(other)).toHaveCount(0);

  // The delete confirmation open on her first comment in the second window, deleted in the first.
  const confirmRoot = await post(ada, id, origin, { text: 'Another first comment', quote: 'quick brown' });
  // Ben's answer is the oldest, so it leads once the first comment is gone, and hers stays a reply.
  await post(ben, id, origin, { text: 'Ben answers too', parentId: confirmRoot });
  const confirmReply = await post(ada, id, origin, { text: 'Her own reply', parentId: confirmRoot });
  await openById(other, confirmRoot, 'Ben answers too');
  const confirmation = deleteConfirmation(other);
  await message(other, 'Another first comment').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(other.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await other.page.getByRole('menuitem', { name: /^Delete / }).click();
  await expect(confirmation, 'her second window: the confirmation is open').toBeVisible();
  await remove(ada, id, origin, confirmRoot);
  await expect(confirmation, 'her second window: the confirmation on the removed comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(held(other), 'her second window: nothing typed, nothing offered').toHaveCount(0);

  // The same with the confirmation open on her own reply, deleted in the first window.
  await expect(message(other, 'Her own reply'), 'her second window: her reply is in the thread').toHaveCount(1);
  await message(other, 'Her own reply').getByRole('button', { name: /^Comment actions for / }).click();
  await expect(other.page.getByRole('menu'), 'the actions menu opens').toBeVisible();
  await other.page.getByRole('menuitem', { name: /^Delete / }).click();
  await expect(confirmation, 'her second window: the confirmation is open').toBeVisible();
  await remove(ada, id, origin, confirmReply);
  await expect(confirmation, 'her second window: the confirmation on the removed comment is gone').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(message(other, 'Her own reply'), 'her second window: the reply is gone').toHaveCount(0);
  await expect(replyBox(other), 'her second window: the reply box is there').toBeVisible();
});

test('j15-social: a typed reply stays in its box through a resolve and reopen, a dropped connection and a lowering from edit to comment @p:mean-1', async ({ actors, stack }) => {
  const note = await sharedNote(actors, stack.baseUrl);
  const { ada, id } = note;
  const origin = stack.baseUrl;
  const { actor: ben, principal: benPrincipal } = await cutOffPeer(actors, note);
  const typed = 'Ben keeps this reply in its box';
  const first = await post(ada, id, origin, { text: 'A steady thread', quote: 'lazy dog' });
  await openById(ben, first, 'A steady thread');
  await expect(replyBox(ben)).toBeFocused();
  await ben.page.keyboard.type(typed);
  await expect(replyBox(ben)).toHaveText(typed);

  const resolve = async (resolved: boolean) => {
    const answered = await ada.context.request.post(`/api/docs/${id}/comments/${first}/resolve`, { headers: { origin }, data: { resolved } });
    expect(answered.status(), `Ada ${resolved ? 'resolves' : 'reopens'} the thread`).toBe(200);
  };
  const resolved = thread(ben).getByRole('button', { name: 'Resolve thread' });
  await resolve(true);
  await expect(resolved, 'Ben: the thread is resolved').toHaveAttribute('aria-pressed', 'true', { timeout: PEER_TIMEOUT });
  await resolve(false);
  await expect(resolved, 'Ben: the thread is open again').toHaveAttribute('aria-pressed', 'false', { timeout: PEER_TIMEOUT });
  await expect(replyBox(ben), 'Ben: the text is back on reopen').toHaveText(typed);
  await expect(held(ben), 'Ben: nothing is offered back through a resolve').toHaveCount(0);

  const connection = ui.pane(ben, id).locator(`[${CONNECTION_ATTR}]`);
  ben.expectReconnects(4, id);
  severOf(ben).reset();
  await expect(connection, 'Ben: the connection drops').not.toHaveAttribute(CONNECTION_ATTR, 'online', { timeout: PEER_TIMEOUT });
  severOf(ben).restore();
  await expect(connection, 'Ben: the connection is back').toHaveAttribute(CONNECTION_ATTR, 'online', { timeout: 30_000 });
  await expect(replyBox(ben), 'Ben: the text stays through a dropped connection').toHaveText(typed);
  await expect(held(ben), 'Ben: nothing is offered back through a dropped connection').toHaveCount(0);

  // Lowered to comment, his body turns read-only and he can still comment, so the text stays.
  ben.expectReconnects(3, id);
  const lowered = await ada.context.request.patch(`/api/docs/${id}/members`, { headers: { origin }, data: { principalId: benPrincipal.id!, role: 'commenter' } });
  expect(lowered.status(), 'Ada makes Ben a commenter').toBe(200);
  await expect(ui.body(ben, id), 'Ben: the body follows the lowering').toHaveAttribute(BODY_BINDING_ATTR, 'readonly', { timeout: 20_000 });
  await expect(replyBox(ben), 'Ben: the text stays in its box as a commenter').toHaveText(typed);
  await expect(held(ben), 'Ben: nothing is offered back as a commenter').toHaveCount(0);
  await notInNote(ben, id, typed);
  // Raised back to edit: an open window learns a raise when it opens the note again, and nothing changes meanwhile.
  const raised = await ada.context.request.patch(`/api/docs/${id}/members`, { headers: { origin }, data: { principalId: benPrincipal.id!, role: 'editor' } });
  expect(raised.status(), 'Ada makes Ben an editor again').toBe(200);
  await expect(replyBox(ben), 'Ben: the text stays in its box after the raise').toHaveText(typed);
  await expect(held(ben), 'Ben: nothing is offered back after the raise').toHaveCount(0);
});

const SEVERAL = 'Some of what you typed was not saved.';
const CLOSED = 'This suggestion was closed while you typed, so your last changes were not saved.';
const COPY_REFUSED = 'Couldn’t copy. Select the text to copy it.';

test('j15-social: several texts offered back share one card, each with its own Copy, Show text and Dismiss @p:mean-1', async ({ actors, stack }) => {
  const { ada, ben, docId: id } = await suggestNote(actors, 'Draft line one.\n\nDraft line two.', { severable: true });
  const origin = stack.baseUrl;
  await openIn(ben, id);
  const card = ben.page.locator(`[${BOTTOM_REGION_ATTR}] [role="alert"]`).filter({ has: held(ben) }).first();

  // Two replies typed in two threads, each deleted whole under him: one card holds both, each in a row of its own.
  for (const [n, quote] of [['one', 'line one'], ['two', 'line two']] as const) {
    const rootId = await post(ada, id, origin, { text: `Thread ${n}`, quote });
    await openById(ben, rootId, `Thread ${n}`);
    await expect(replyBox(ben)).toBeFocused();
    await ben.page.keyboard.type(`Reply ${n} not sent`);
    await expect(replyBox(ben)).toHaveText(`Reply ${n} not sent`);
    await remove(ada, id, origin, rootId, true);
    await expect(thread(ben), 'Ben: the deleted thread closes').toHaveCount(0, { timeout: PEER_TIMEOUT });
    await expect(held(ben), `Ben: ${n === 'one' ? 'one text' : 'two texts'} offered back`).toHaveCount(n === 'one' ? 1 : 2, { timeout: PEER_TIMEOUT });
  }
  await expect(card, 'Ben: one card says it once for both').toContainText(SEVERAL);
  await expect(ben.page.getByText(DELETED_REPLY), 'Ben: a row says why only once it is opened').toHaveCount(0);
  const rows = held(ben);
  await refuseCopies(ben);
  for (const [index, n] of [[0, 'one'], [1, 'two']] as const) {
    const row = rows.nth(index);
    await expect(row, `Ben: row ${index + 1} is labelled as a reply`).toContainText(/^Reply · /);
    // The first row is opened with Show text; the second by a Copy the clipboard refuses, which shows its text to select.
    if (index === 0) await row.getByRole('button', { name: 'Show text' }).click();
    else await row.getByRole('button', { name: 'Copy', exact: true }).click();
    await expect(row.locator('pre'), `Ben: row ${index + 1} shows its text`).toBeVisible();
    await expect(row, `Ben: row ${index + 1} says why`).toContainText(DELETED_REPLY);
    expect(await row.locator('pre').textContent(), `Ben: row ${index + 1} holds its own text`).toBe(`Reply ${n} not sent`);
    expect(await row.getByRole('button').allTextContents(), `Ben: row ${index + 1}, opened, has the card's own actions`).toEqual(['Copy', 'Hide text', 'Dismiss']);
    const refusal = index === 0 ? '' : COPY_REFUSED;
    await expect(row, `Ben: row ${index + 1} says nothing the card does not say`).toHaveText(new RegExp(`^Reply · .*CopyHide textDismiss${DELETED_REPLY}${refusal}Reply ${n} not sent$`));
  }
  await rows.nth(0).getByRole('button', { name: 'Dismiss' }).click();
  await expect(held(ben), 'Ben: Dismiss drops only its row').toHaveCount(1);
  expect(await offeredText(held(ben)), 'Ben: the other text stays').toBe('Reply two not sent');
  await expect(held(ben), 'Ben: one text left reads with its own sentence').toContainText(DELETED_REPLY);

  // A closed suggestion's text beside it: the card lists both, the suggestion's row as it always was.
  await caret(ben, id, 'Draft line one.', 15);
  await ben.page.keyboard.type(' Online words.');
  await settled(ben, id, 'the online suggestion');
  ben.expectReconnects(8);
  const sever = ben.sever!;
  sever.reset();
  await ben.page.keyboard.type(' Offline words.');
  const listed = (await (await ada.context.request.get(`/api/docs/${id}/suggestions`)).json()) as { suggestions: { id: string }[] };
  const rejected = await ada.context.request.post(`/api/docs/${id}/suggestions/${listed.suggestions[0]!.id}/reject`, { headers: { origin }, data: {} });
  expect(rejected.status(), 'Ada rejects his suggestion').toBe(200);
  sever.reset();
  sever.restore();
  const suggestionRow = card.locator('li').filter({ hasText: /^Suggestion 1 · / });
  await expect(suggestionRow, 'Ben: the closed suggestion has its row in the same card').toHaveCount(1, { timeout: 45_000 });
  await expect(card).toContainText(SEVERAL);
  await expect(card, 'Ben: the reply keeps its row').toContainText(/Reply · /);
  await expect(held(ben)).toHaveCount(1);
  await expect(ben.page.getByText(CLOSED), 'Ben: in a list no row says why until opened').toHaveCount(0);
  // A reply's row has the actions of a suggestion's row on the same card, closed and opened.
  const replyRow = held(ben);
  const actionsOf = (row: Locator) => row.locator(':scope > div').getByRole('button').allTextContents();
  if ((await replyRow.locator('pre').count()) > 0) await replyRow.getByRole('button', { name: 'Hide text' }).click();
  expect(await actionsOf(replyRow), "Ben: a reply's row, closed, has a suggestion's row's actions").toEqual(await actionsOf(suggestionRow));
  await replyRow.getByRole('button', { name: 'Show text' }).click();
  await suggestionRow.getByRole('button', { name: 'Show text' }).click();
  expect(await actionsOf(replyRow), "Ben: a reply's row, opened, has a suggestion's row's actions").toEqual(await actionsOf(suggestionRow));
  expect(await actionsOf(suggestionRow)).toEqual(['Copy', 'Hide text', 'Dismiss']);

  // The note ends for him: the terminal notice leads, and its recovery counts both texts.
  const trashed = await ada.context.request.delete(`/api/docs/${id}`, { headers: { origin } });
  expect(trashed.status()).toBe(200);
  await expect(ben.page.getByRole('button', { name: 'Recover unsaved text (2)' }), 'Ben: recovery counts the reply and the suggestion').toBeVisible({ timeout: PEER_TIMEOUT });
});
