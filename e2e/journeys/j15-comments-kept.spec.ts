// j15-comments-kept (docs/design/comments.md §16): words typed in a comment box are kept on the device as they are
// typed. A page reloaded, a frame its host removes with no warning, and a phone's page closed with no unload event each
// leave them, and the note opened again puts the box back where it was with the words in it: a new comment on words,
// one on part of a picture, a reply, and an edit. A box whose thread is gone offers its words back to copy; two tabs
// typing in one box both keep theirs, the closed one's offered back; a box emptied or sent leaves nothing behind, and a
// sign-out asks first and then clears it. A comment or reply sent offline, or whose answer the connection lost, is kept
// until the server confirms it and sent again by itself, once.
import { readFileSync } from 'node:fs';
import type { Locator } from '@playwright/test';
import type { LexicalEditor } from 'lexical';
import type { Actor, Actors } from '../lib/actors.ts';
import { COMMENT_HELD_ATTR, NAMES } from '../lib/contract.ts';
import { expect, test, ui } from '../lib/test.ts';
import { reopen, swallowLifecycle } from '../lib/unsent.ts';

const PEER_TIMEOUT = 10_000;
const RESTORE_TIMEOUT = 15_000;
const COMMENT_KEY = 'ControlOrMeta+Shift+A';
const SUBMIT = 'ControlOrMeta+Enter';
const PHONE = { width: 390, height: 844, mobile: true };
const SEED = ['The quick brown fox jumps over the lazy dog.', '![The pattern](assets/pattern.png)', 'Words under the picture.'].join('\n\n');
/** Typed and not finished: the page goes in the middle of a word. */
const HALF = 'Half a wor';

type Kind = 'words' | 'picture' | 'reply' | 'edit';
type Way = 'reload' | 'frame' | 'phone';
interface Row { id: string; text: string; parentId?: string; quote?: string; area?: { x: number; y: number; w: number; h: number } }

const thread = (actor: Actor) => actor.page.locator('.moss-comment-popover');
const composer = (actor: Actor) => actor.page.getByRole('dialog', { name: 'Add comment' });
const replyBox = (actor: Actor) => thread(actor).locator('[data-comment-reply-composer] [contenteditable="true"]');
const editBox = (actor: Actor) => thread(actor).locator('[data-comment-edit-composer] [contenteditable="true"]');
const held = (actor: Actor) => actor.page.locator('[' + COMMENT_HELD_ATTR + ']');
const picture = (actor: Actor, id: string): Locator => ui.body(actor, id).locator('[data-block-decorator-key]:has(img[alt="The pattern"])').first();

/** The comment journal's prefix in localStorage (apps/web/src/host/collab/unsent/journal.ts COMMENT_PREFIX). */
const COMMENT_JOURNAL = 'moss-multi:comment-journal:';

/** The records kept on this page's device, and whether any of them shows text in the clear. */
const keptRows = (actor: Actor, clear: string) =>
  actor.page.evaluate(({ prefix, clear }) => {
    const values = Object.keys(localStorage).filter((name) => name.startsWith(prefix)).map((name) => localStorage.getItem(name) ?? '');
    return { rows: values.length, clear: values.some((value) => value.includes(clear)) };
  }, { prefix: COMMENT_JOURNAL, clear });

async function expectKeptRows(actor: Actor, rows: number, message: string): Promise<void> {
  await expect.poll(async () => (await keptRows(actor, HALF)).rows, { message, timeout: PEER_TIMEOUT }).toBe(rows);
}

async function rows(actor: Actor, id: string): Promise<Row[]> {
  const response = await actor.context.request.get('/api/docs/' + id + '/comments');
  expect(response.status()).toBe(200);
  return ((await response.json()) as { comments: Row[] }).comments;
}

async function post(actor: Actor, id: string, origin: string, data: { text: string; quote?: string; parentId?: string }): Promise<string> {
  const commentId = crypto.randomUUID();
  const made = await actor.context.request.post('/api/docs/' + id + '/comments', {
    headers: { origin }, data: { id: commentId, text: data.text, ...(data.quote ? { anchor: { quote: data.quote } } : {}), ...(data.parentId ? { parentId: data.parentId } : {}) },
  });
  expect(made.status(), actor.label + ' writes "' + data.text + '"').toBe(201);
  return commentId;
}

/** Ada's note, with words and a picture, and her picture-areas switch on. */
async function note(actors: Actors, baseUrl: string, viewport?: typeof PHONE, init?: () => void): Promise<{ ada: Actor; id: string }> {
  const ada = await actors.session(await actors.principal('ada'), { severable: true, ...(viewport ? { viewport } : {}) });
  if (init) await ada.context.addInitScript(init);
  const on = await ada.context.request.put('/api/experiments/picture-areas', { headers: { origin: baseUrl }, data: { on: true } });
  expect(on.status(), 'declared setup: the picture-areas switch is on').toBe(200);
  const created = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown: SEED } });
  expect(created.status()).toBe(201);
  const { doc: { id } } = await created.json() as { doc: { id: string } };
  const uploaded = await ada.context.request.post('/api/docs/' + id + '/assets?filename=pattern.png', {
    headers: { origin: baseUrl, 'content-type': 'image/png' }, data: readFileSync(new URL('../fixtures/media/pattern.png', import.meta.url)),
  });
  expect(uploaded.status(), 'the picture is uploaded').toBe(201);
  return { ada, id };
}

async function waitBound(actor: Actor, id: string): Promise<void> {
  await ui.waitLive(actor, id);
  await expect(ui.body(actor, id)).toHaveAttribute('data-body-binding', 'live', { timeout: RESTORE_TIMEOUT });
}

async function select(actor: Actor, id: string, needle: string): Promise<void> {
  await ui.body(actor, id).evaluate((element, needle) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    // Focused first, so the keys reach this editor's document, as in a frame.
    (element as HTMLElement).focus();
    editor.update(() => {
      const node = [...editor.getEditorState()._nodeMap.values()].find((n) => n.getType() === 'text' && n.getTextContent().includes(needle));
      if (!node) throw new Error('no text node holds "' + needle + '"');
      const at = node.getTextContent().indexOf(needle);
      (node as unknown as { select(a: number, b: number): void }).select(at, at + needle.length);
    }, { discrete: true });
  }, needle);
}

async function openThread(actor: Actor, commentId: string): Promise<void> {
  const icon = actor.page.locator('[data-comment-gutter-id="' + commentId + '"]');
  await expect(async () => {
    if (await thread(actor).count() === 0) await icon.click();
    await expect(thread(actor)).toBeVisible({ timeout: 2_000 });
  }, actor.label + ': the icon opens the thread').toPass({ timeout: PEER_TIMEOUT });
}

/** A drag over the picture's pick layer, each value 0 to 1 of the picture. */
async function drawPart(actor: Actor, id: string, [x0, y0, x1, y1]: [number, number, number, number]): Promise<void> {
  const block = picture(actor, id);
  await block.scrollIntoViewIfNeeded();
  await block.hover();
  await block.locator('[data-media-node-header] button:has([class*="lucide-sticky-note"])').click({ force: true });
  const pick = block.locator('[data-picture-area-pick]');
  await expect(pick, 'Add comment waits on the picture').toBeVisible();
  const box = (await pick.boundingBox())!;
  await actor.page.mouse.move(box.x + box.width * x0, box.y + box.height * y0);
  await actor.page.mouse.down();
  await actor.page.mouse.move(box.x + box.width * x1, box.y + box.height * y1, { steps: 8 });
  await actor.page.mouse.up();
}

const PART: [number, number, number, number] = [0.1, 0.2, 0.5, 0.6];

/** Opens the box of kind in actor's page, ready to type. Returns the comment a reply or edit is under. */
async function openBox(actor: Actor, id: string, kind: Kind, baseUrl: string): Promise<string | null> {
  if (kind === 'words') {
    await select(actor, id, 'quick brown');
    await actor.page.keyboard.press(COMMENT_KEY);
    await expect(composer(actor).getByRole('textbox').first(), 'the box opens on the words').toBeFocused();
    return null;
  }
  if (kind === 'picture') {
    await drawPart(actor, id, PART);
    await expect(composer(actor).getByRole('textbox').first(), 'the box opens on the part').toBeFocused();
    return null;
  }
  const root = await post(actor, id, baseUrl, { text: 'The thread to answer', quote: 'lazy dog' });
  await openThread(actor, root);
  if (kind === 'reply') {
    await expect(replyBox(actor), 'the reply box takes the focus').toBeFocused();
    return root;
  }
  await thread(actor).locator('[data-comment-message]').filter({ hasText: 'The thread to answer' }).getByRole('button', { name: /^Comment actions for / }).click();
  await actor.page.getByRole('menuitem', { name: /^Edit / }).click();
  await expect(editBox(actor)).toBeFocused();
  await actor.page.keyboard.press('ControlOrMeta+a');
  return root;
}

/** The box of kind is back with words in it, and where it was. */
async function expectBack(actor: Actor, id: string, kind: Kind, words: string): Promise<void> {
  if (kind === 'words' || kind === 'picture') {
    await expect(composer(actor), 'the box is open again').toBeVisible({ timeout: RESTORE_TIMEOUT });
    await expect(composer(actor).getByRole('textbox').first(), 'with the words typed').toHaveText(words);
    if (kind === 'picture') await expect(picture(actor, id).locator('[data-comment-area-draft]'), 'on the part drawn').toHaveCount(1);
    return;
  }
  await expect(thread(actor), 'the thread is open again').toBeVisible({ timeout: RESTORE_TIMEOUT });
  await expect(kind === 'reply' ? replyBox(actor) : editBox(actor), 'with the words typed').toHaveText(words, { timeout: PEER_TIMEOUT });
}

/** The box's words, finished and sent, land on what the box was on; the device then keeps nothing. */
async function finishAndSend(actor: Actor, id: string, kind: Kind, root: string | null): Promise<void> {
  const box = kind === 'reply' ? replyBox(actor) : kind === 'edit' ? editBox(actor) : composer(actor).getByRole('textbox').first();
  await box.click();
  await actor.page.keyboard.press('ControlOrMeta+End');
  await actor.page.keyboard.type('d, finished.');
  await actor.page.keyboard.press(SUBMIT);
  const text = HALF + 'd, finished.';
  await expect.poll(async () => (await rows(actor, id)).find((row) => row.text === text), { message: 'the comment is stored', timeout: PEER_TIMEOUT }).toBeTruthy();
  const row = (await rows(actor, id)).find((entry) => entry.text === text)!;
  if (kind === 'words') expect(row.quote, 'on the words selected').toBe('quick brown');
  if (kind === 'picture') {
    expect(row.area, 'on the part drawn').toBeTruthy();
    expect(Math.abs(row.area!.x - PART[0]) < 0.02 && Math.abs(row.area!.w - (PART[2] - PART[0])) < 0.02, 'the same part').toBe(true);
  }
  if (kind === 'reply') expect(row.parentId, 'under the thread').toBe(root);
  if (kind === 'edit') expect(row.id, 'the comment edited').toBe(root);
  await expectKeptRows(actor, 0, 'a box sent leaves nothing on the device');
}

/** The page goes in the middle of a word, by way; returns the next open of the note on the same device. */
async function goMidWord(actors: Actors, actor: Actor, id: string, way: Way): Promise<Actor> {
  if (way === 'reload') {
    await actor.page.reload();
    return actor;
  }
  if (way === 'frame') {
    // The host removes the frame: no unload reaches it in time to save anything.
    await actor.page.evaluate(() => document.querySelector('iframe')?.remove());
    return reopen(actors, actor, '/d/' + id, actor.label + '-back');
  }
  await actor.page.close();
  return reopen(actors, actor, '/d/' + id, actor.label + '-back');
}

const KINDS: Kind[] = ['words', 'picture', 'reply', 'edit'];
const WAYS: Way[] = ['reload', 'frame', 'phone'];

for (const way of WAYS) {
  for (const kind of KINDS) {
    const title = way === 'reload' ? 'a reload' : way === 'frame' ? 'its frame removed' : 'a 390x844 phone page closed with no unload event';
    test('j15-comments-kept: ' + kind + ' half typed outlive ' + title + ', and come back in their box @p:mean-1', async ({ actors, stack, browserName }) => {
      actors.solo('one person, one device: nobody else is in the note');
      test.skip(way === 'phone' && browserName !== 'webkit', 'the phone leg is the WebKit one');
      const { ada, id } = await note(actors, stack.baseUrl, way === 'phone' ? PHONE : undefined, way === 'phone' ? swallowLifecycle : undefined);
      let typing: Actor = ada;
      if (way === 'frame') {
        // A page of the same site that is nothing but a frame of the note, as an app that embeds it holds it.
        const host = stack.baseUrl + '/kept-frame-host';
        // Stamped with the stack's build, as every document of the app is.
        const version = await (await ada.context.request.get('/api/version')).json() as { commit: string; bundleHash: string; clientHash: string };
        const page = '<!doctype html><html ' + NAMES.clientBuild + '="' + version.commit + ':' + version.clientHash + '"><head><meta name="' + NAMES.buildMeta + '" content="' + version.commit + ':' + version.bundleHash + '"><title>Host</title></head>'
          + '<body><iframe title="Moss" src="/d/' + id + '" style="width:1200px;height:800px;border:0"></iframe></body></html>';
        await ada.context.route(host, (route) => route.fulfill({ contentType: 'text/html', body: page }));
        await ada.page.goto(host);
      } else {
        await ada.goto('/d/' + id);
      }
      const frame = way === 'frame' ? ada.page.frameLocator('iframe[title="Moss"]') : null;
      if (frame) {
        // The frame is driven through its own page: the actor's helpers reach its document.
        await expect(frame.locator('[data-body-binding="live"]')).toHaveCount(1, { timeout: RESTORE_TIMEOUT });
        typing = Object.assign(Object.create(ada), { page: framePage(ada, id) }) as Actor;
      } else {
        await waitBound(ada, id);
      }
      const root = await openBox(typing, id, kind, stack.baseUrl);
      await typing.page.keyboard.type(HALF);
      // The page goes as soon as the device has the words: what a person types is written as she types it.
      await expect.poll(async () => keptRows(typing, HALF), { message: 'the words are on the device, sealed', timeout: PEER_TIMEOUT }).toEqual({ rows: 1, clear: false });
      const back = await goMidWord(actors, ada, id, way);
      await waitBound(back, id);
      await expectBack(back, id, kind, HALF);
      await finishAndSend(back, id, kind, root);
      await actors.checkpoint(kind + '-' + way);
    });
  }
}

/** The frame's document as a page-like handle: what the helpers call on a page, on the frame. */
function framePage(actor: Actor, id: string) {
  const frame = actor.page.frames().find((f) => f.url().includes('/d/' + id));
  if (!frame) throw new Error('the frame holds no note');
  return Object.assign(Object.create(frame), { keyboard: actor.page.keyboard, mouse: actor.page.mouse, evaluate: frame.evaluate.bind(frame) });
}

test('j15-comments-kept: a reply kept for a thread deleted meanwhile is offered back to copy, and dismissed it leaves nothing @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, id } = await note(actors, stack.baseUrl);
  await ada.goto('/d/' + id);
  await waitBound(ada, id);
  const root = await openBox(ada, id, 'reply', stack.baseUrl);
  await ada.page.keyboard.type(HALF);
  await expectKeptRows(ada, 1, 'the words are on the device');
  await ada.page.close();
  const gone = await ada.context.request.delete('/api/docs/' + id + '/comments/' + root, { headers: { origin: stack.baseUrl }, data: { scope: 'thread' } });
  expect(gone.ok(), 'the thread is deleted meanwhile').toBe(true);
  const back = await reopen(actors, ada, '/d/' + id, 'ada-back');
  await waitBound(back, id);
  await expect(held(back), 'the words are offered back').toHaveCount(1, { timeout: RESTORE_TIMEOUT });
  await expect(held(back)).toContainText('The thread you were replying to is gone, so your reply was not added.');
  if ((await held(back).locator('pre').count()) === 0) await held(back).getByRole('button', { name: 'Show text' }).click();
  await expect(held(back).locator('pre'), 'whole, as typed').toHaveText(HALF);
  await expect(thread(back), 'no thread opens').toHaveCount(0);
  await expectKeptRows(back, 1, 'the device keeps them while they are offered');
  await held(back).getByRole('button', { name: 'Dismiss' }).click();
  await expectKeptRows(back, 0, 'dismissed, the device lets them go');
});

test('j15-comments-kept: two tabs typing in one reply box both keep their words, the closed one’s offered back @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person, one device, two tabs');
  const { ada, id } = await note(actors, stack.baseUrl);
  await ada.goto('/d/' + id);
  await waitBound(ada, id);
  const root = await openBox(ada, id, 'reply', stack.baseUrl);
  await ada.page.keyboard.type('From the first tab');
  const second = await reopen(actors, ada, '/d/' + id, 'ada-second');
  await waitBound(second, id);
  await openThread(second, root!);
  await replyBox(second).click();
  await second.page.keyboard.type('From the second tab');
  await expect.poll(async () => (await keptRows(second, HALF)).rows, { message: 'each tab keeps a row of its own', timeout: PEER_TIMEOUT }).toBe(2);
  await ada.page.close();
  await second.page.close();
  const back = await reopen(actors, ada, '/d/' + id, 'ada-back');
  await waitBound(back, id);
  await expect(thread(back), 'the thread is open again').toBeVisible({ timeout: RESTORE_TIMEOUT });
  await expect(replyBox(back), 'with the newer words').toHaveText('From the second tab');
  await expect(held(back), 'the other tab’s words are offered back, never written over').toContainText('You wrote this reply in a tab you closed.', { timeout: RESTORE_TIMEOUT });
  if ((await held(back).locator('pre').count()) === 0) await held(back).getByRole('button', { name: 'Show text' }).click();
  await expect(held(back).locator('pre')).toHaveText('From the first tab');
});

test('j15-comments-kept: a box emptied or sent leaves nothing on the device, and a sign-out asks first, then clears it @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, id } = await note(actors, stack.baseUrl);
  await ada.goto('/d/' + id);
  await waitBound(ada, id);
  await openBox(ada, id, 'reply', stack.baseUrl);
  await ada.page.keyboard.type('Gone again');
  await expectKeptRows(ada, 1, 'typed, the words are kept');
  for (let i = 0; i < 'Gone again'.length; i++) await ada.page.keyboard.press('Backspace');
  await expectKeptRows(ada, 0, 'an empty box leaves nothing');
  await ada.page.keyboard.type('Sent at once');
  await expectKeptRows(ada, 1, 'typed again, kept again');
  await ada.page.keyboard.press(SUBMIT);
  await expect(thread(ada).getByText('Sent at once'), 'the reply joins the thread').toBeVisible({ timeout: PEER_TIMEOUT });
  await expectKeptRows(ada, 0, 'sent, the words go');
  await ada.page.keyboard.press('Escape');
  await select(ada, id, 'quick brown');
  await ada.page.keyboard.press(COMMENT_KEY);
  await expect(composer(ada).getByRole('textbox').first()).toBeFocused();
  await ada.page.keyboard.type(HALF);
  await expectKeptRows(ada, 1, 'a new comment’s words are kept');
  await ada.page.keyboard.press('Escape');
  await expectKeptRows(ada, 1, 'a closed box keeps its words');
  await ui.signOutThroughSettings(ada);
  const confirmation = ada.page.getByRole('alertdialog');
  await expect(confirmation, 'kept comment words are asked about').toBeVisible({ timeout: PEER_TIMEOUT });
  await confirmation.getByRole('button', { name: 'Sign out anyway', exact: true }).click();
  await expectKeptRows(ada, 0, 'signed out, the device lets them go');
});

for (const kind of ['reply', 'words'] as const) {
  for (const how of ['offline', 'answer lost'] as const) {
    test('j15-comments-kept: a ' + (kind === 'reply' ? 'reply' : 'comment') + ' sent ' + (how === 'offline' ? 'offline' : 'with its answer lost') + ' is kept until the server has it, then sent by itself once @p:mean-1', async ({ actors, stack }) => {
      actors.solo('one person, one device');
      const { ada, id } = await note(actors, stack.baseUrl);
      await ada.goto('/d/' + id);
      await waitBound(ada, id);
      await openBox(ada, id, kind, stack.baseUrl);
      const text = 'Sent ' + how;
      // Offline, the send never reaches the server; with the answer lost, it lands and the page never hears so. Both
      // are a fetch that fails, as the browser's own network error is.
      await ada.page.evaluate(({ path, lost }) => {
        const real = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.href);
          if (url.pathname !== path || (init?.method ?? 'GET') !== 'POST') return real(input, init);
          if (lost) await real(input, init);
          throw new TypeError('Failed to fetch');
        };
      }, { path: '/api/docs/' + id + '/comments', lost: how === 'answer lost' });
      await ada.page.keyboard.type(text);
      await ada.page.keyboard.press(SUBMIT);
      await expect.poll(async () => (await keptRows(ada, text)).rows, { message: 'the device keeps what was sent', timeout: PEER_TIMEOUT }).toBeGreaterThan(0);
      expect((await keptRows(ada, text)).clear, 'sealed').toBe(false);
      await ada.page.close();
      const back = await reopen(actors, ada, '/d/' + id, 'ada-back');
      // One that landed already answers that it exists: nothing more is added.
      if (how === 'answer lost') back.expectHttp(409, '/api/docs/' + id + '/comments');
      await waitBound(back, id);
      const stored = async () => (await rows(back, id)).filter((row) => row.text === text).length;
      await expect.poll(stored, { message: 'sent again by itself, and stored once', timeout: RESTORE_TIMEOUT }).toBe(1);
      await expect.poll(async () => (await keptRows(back, text)).rows, { message: 'confirmed, the device lets it go', timeout: PEER_TIMEOUT }).toBe(0);
      // The thread may be closed, and then there is no reply box at all: no box holds the words.
      if (kind === 'reply') await expect(replyBox(back).filter({ hasText: text }), 'its box does not come back with the words').toHaveCount(0);
      else await expect(composer(back), 'its box does not come back').toHaveCount(0);
      // Another open sends nothing more.
      await back.page.close();
      const again = await reopen(actors, ada, '/d/' + id, 'ada-again');
      await waitBound(again, id);
      await again.page.waitForTimeout(2_000);
      expect(await stored(), 'never twice').toBe(1);
    });
  }
}
