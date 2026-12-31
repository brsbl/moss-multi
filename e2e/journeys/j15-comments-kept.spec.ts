// j15-comments-kept (docs/design/comments.md §16): words typed in a comment box are kept on the device as they are
// typed. A page reloaded, a frame its host removes with no warning, and a phone's page closed with no unload event each
// leave them, and the note opened again offers them back in its held card to copy, until she dismisses them: a new
// comment, a reply and an edit. Nothing is put back in a box and nothing is sent by itself: a send whose answer was lost
// and that landed is not offered, one that never arrived is offered once. A live page's words stay its own; an edit typed
// back to the stored words while its save is in flight is still kept; a box emptied or sent leaves nothing; a sign-out
// asks first, keeps them when it fails, and clears them once it succeeds.
import type { LexicalEditor } from 'lexical';
import type { Actor, Actors } from '../lib/actors.ts';
import { COMMENT_HELD_ATTR, NAMES } from '../lib/contract.ts';
import { expect, test, ui } from '../lib/test.ts';
import { reopen, swallowLifecycle } from '../lib/unsent.ts';

const PEER_TIMEOUT = 10_000;
const OFFER_TIMEOUT = 15_000;
const COMMENT_KEY = 'ControlOrMeta+Shift+A';
const SUBMIT = 'ControlOrMeta+Enter';
const PHONE = { width: 390, height: 844, mobile: true };
const SEED = 'The quick brown fox jumps over the lazy dog.\n\nWords under it.';
/** Typed and not finished: the page goes in the middle of a word. */
const HALF = 'Half a wor';
/** The comment journal's prefix in localStorage (apps/web/src/host/collab/unsent/journal.ts COMMENT_PREFIX). */
const COMMENT_JOURNAL = 'moss-multi:comment-journal:';

type Kind = 'words' | 'reply' | 'edit';
type Way = 'reload' | 'frame' | 'phone';
interface Row { id: string; text: string; parentId?: string }

const thread = (actor: Actor) => actor.page.locator('.moss-comment-popover');
const composer = (actor: Actor) => actor.page.getByRole('dialog', { name: 'Add comment' });
const replyBox = (actor: Actor) => thread(actor).locator('[data-comment-reply-composer] [contenteditable="true"]');
const editBox = (actor: Actor) => thread(actor).locator('[data-comment-edit-composer] [contenteditable="true"]');
const held = (actor: Actor) => actor.page.locator('[' + COMMENT_HELD_ATTR + ']');
const FROM_EARLIER: Record<Kind, string> = {
  words: 'You didn’t send this comment.',
  reply: 'You didn’t send this reply.',
  edit: 'You didn’t save this edit.',
};

/** The records kept on this page's device, and whether any shows `clear` in the clear. */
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

async function note(actors: Actors, baseUrl: string, viewport?: typeof PHONE, init?: () => void): Promise<{ ada: Actor; id: string }> {
  const ada = await actors.session(await actors.principal('ada'), { severable: true, ...(viewport ? { viewport } : {}) });
  if (init) await ada.context.addInitScript(init);
  const created = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown: SEED } });
  expect(created.status()).toBe(201);
  const { doc: { id } } = await created.json() as { doc: { id: string } };
  return { ada, id };
}

async function waitBound(actor: Actor, id: string): Promise<void> {
  await ui.waitLive(actor, id);
  await expect(ui.body(actor, id)).toHaveAttribute('data-body-binding', 'live', { timeout: OFFER_TIMEOUT });
}

async function select(actor: Actor, id: string, needle: string): Promise<void> {
  await ui.body(actor, id).evaluate((element, needle) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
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

/** Opens the box of `kind`, ready to type. Returns the thread a reply or edit is in. */
async function openBox(actor: Actor, id: string, kind: Kind, baseUrl: string): Promise<string | null> {
  if (kind === 'words') {
    await select(actor, id, 'quick brown');
    await actor.page.keyboard.press(COMMENT_KEY);
    await expect(composer(actor).getByRole('textbox').first(), 'the box opens on the words').toBeFocused();
    return null;
  }
  const root = crypto.randomUUID();
  const made = await actor.context.request.post('/api/docs/' + id + '/comments', { headers: { origin: baseUrl }, data: { id: root, text: 'The thread to answer', anchor: { quote: 'lazy dog' } } });
  expect(made.status()).toBe(201);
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

/** The held card offers `text` under `notice`, whole, and no box opens with it. */
async function expectOffered(actor: Actor, notice: string, text: string): Promise<void> {
  await expect(held(actor), 'the words are offered back').toHaveCount(1, { timeout: OFFER_TIMEOUT });
  await expect(held(actor)).toContainText(notice);
  if ((await held(actor).locator('pre').count()) === 0) await held(actor).getByRole('button', { name: 'Show text' }).click();
  await expect(held(actor).locator('pre'), 'whole, as typed').toHaveText(text);
  await expect(composer(actor), 'no box opens with them').toHaveCount(0);
  await expect(thread(actor), 'no thread opens with them').toHaveCount(0);
}

/** The page goes in the middle of a word, by `way`; returns the next open of the note on the same device. */
async function goMidWord(actors: Actors, actor: Actor, id: string, way: Way): Promise<Actor> {
  if (way === 'reload') {
    await actor.page.reload();
    return actor;
  }
  if (way === 'frame') await actor.page.evaluate(() => document.querySelector('iframe')?.remove());
  else await actor.page.close();
  return reopen(actors, actor, '/d/' + id, actor.label + '-back');
}

/** The frame's document as a page-like handle for the helpers. */
function framePage(actor: Actor, id: string) {
  const frame = actor.page.frames().find((f) => f.url().includes('/d/' + id));
  if (!frame) throw new Error('the frame holds no note');
  return Object.assign(Object.create(frame), { keyboard: actor.page.keyboard, mouse: actor.page.mouse, evaluate: frame.evaluate.bind(frame) });
}

for (const way of ['reload', 'frame', 'phone'] as const) {
  for (const kind of ['words', 'reply', 'edit'] as const) {
    const title = way === 'reload' ? 'a reload' : way === 'frame' ? 'its frame removed' : 'a 390x844 phone page closed with no unload event';
    test('j15-comments-kept: ' + kind + ' half typed outlive ' + title + ', and are offered back to copy until dismissed @p:mean-1', async ({ actors, stack, browserName }) => {
      actors.solo('one person, one device: nobody else is in the note');
      test.skip(way === 'phone' && browserName !== 'webkit', 'the phone leg is the WebKit one');
      const { ada, id } = await note(actors, stack.baseUrl, way === 'phone' ? PHONE : undefined, way === 'phone' ? swallowLifecycle : undefined);
      let typing: Actor = ada;
      if (way === 'frame') {
        // A page of the same site that is nothing but a frame of the note, as an app that embeds it holds it.
        const host = stack.baseUrl + '/kept-frame-host';
        const version = await (await ada.context.request.get('/api/version')).json() as { commit: string; bundleHash: string; clientHash: string };
        const page = '<!doctype html><html ' + NAMES.clientBuild + '="' + version.commit + ':' + version.clientHash + '"><head><meta name="' + NAMES.buildMeta + '" content="' + version.commit + ':' + version.bundleHash + '"><title>Host</title></head>'
          + '<body><iframe title="Moss" src="/d/' + id + '" style="width:1200px;height:800px;border:0"></iframe></body></html>';
        await ada.context.route(host, (route) => route.fulfill({ contentType: 'text/html', body: page }));
        await ada.page.goto(host);
        await expect(ada.page.frameLocator('iframe[title="Moss"]').locator('[data-body-binding="live"]')).toHaveCount(1, { timeout: OFFER_TIMEOUT });
        typing = Object.assign(Object.create(ada), { page: framePage(ada, id) }) as Actor;
      } else {
        await ada.goto('/d/' + id);
        await waitBound(ada, id);
      }
      await openBox(typing, id, kind, stack.baseUrl);
      await typing.page.keyboard.type(HALF);
      // The page goes as soon as the device has the words: they are written as she types them.
      await expect.poll(async () => keptRows(typing, HALF), { message: 'the words are on the device, sealed', timeout: PEER_TIMEOUT }).toEqual({ rows: 1, clear: false });
      const back = await goMidWord(actors, ada, id, way);
      await waitBound(back, id);
      await expectOffered(back, FROM_EARLIER[kind], HALF);
      await held(back).getByRole('button', { name: 'Dismiss' }).click();
      await expectKeptRows(back, 0, 'dismissed, the device lets them go');
      expect((await rows(back, id)).map((row) => row.text), 'nothing was sent').not.toContain(HALF);
      await actors.checkpoint(kind + '-' + way);
    });
  }
}

for (const how of ['offline', 'answer lost'] as const) {
  test('j15-comments-kept: a reply sent ' + (how === 'offline' ? 'offline' : 'with its answer lost') + ' is ' + (how === 'offline' ? 'offered back once' : 'not offered, as the note has it') + ', and never sent by itself @p:mean-1', async ({ actors, stack }) => {
    actors.solo('one person, one device');
    const { ada, id } = await note(actors, stack.baseUrl);
    await ada.goto('/d/' + id);
    await waitBound(ada, id);
    await openBox(ada, id, 'reply', stack.baseUrl);
    const text = 'Sent ' + how;
    // Offline, the send never reaches the server; with the answer lost, it lands and the page never hears so.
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
    await ada.page.close();
    const back = await reopen(actors, ada, '/d/' + id, 'ada-back');
    await waitBound(back, id);
    const stored = async () => (await rows(back, id)).filter((row) => row.text === text).length;
    if (how === 'offline') {
      await expectOffered(back, FROM_EARLIER.reply, text);
    } else {
      await expect.poll(async () => (await keptRows(back, text)).rows, { message: 'it landed: the device lets it go', timeout: OFFER_TIMEOUT }).toBe(0);
      await expect(held(back), 'nothing is offered').toHaveCount(0);
    }
    await back.page.waitForTimeout(2_000);
    expect(await stored(), 'never sent by itself').toBe(how === 'offline' ? 0 : 1);
  });
}

test("j15-comments-kept: a live page's words stay its own; closed, the next open offers them @p:mean-1", async ({ actors, stack }) => {
  actors.solo('one person, one device, two pages');
  const { ada, id } = await note(actors, stack.baseUrl);
  await ada.goto('/d/' + id);
  await waitBound(ada, id);
  await openBox(ada, id, 'reply', stack.baseUrl);
  await ada.page.keyboard.type('From the first page');
  await expect.poll(async () => (await keptRows(ada, 'From the first page')).rows, { timeout: PEER_TIMEOUT }).toBe(1);
  const second = await reopen(actors, ada, '/d/' + id, 'ada-second');
  await waitBound(second, id);
  await second.page.waitForTimeout(2_000);
  await expect(held(second), 'the first page is open: its words are its own').toHaveCount(0);
  await ada.page.close();
  await second.page.close();
  const third = await reopen(actors, ada, '/d/' + id, 'ada-third');
  await waitBound(third, id);
  await expectOffered(third, FROM_EARLIER.reply, 'From the first page');
});

test('j15-comments-kept: an edit typed back to the stored words while its save is in flight is still kept @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, id } = await note(actors, stack.baseUrl);
  await ada.goto('/d/' + id);
  await waitBound(ada, id);
  const root = await openBox(ada, id, 'edit', stack.baseUrl);
  let land: () => void = () => undefined;
  const landing = new Promise<void>((resolve) => { land = resolve; });
  await ada.page.route('**/api/docs/' + id + '/comments/' + root, async (route) => {
    if (route.request().method() === 'PATCH') await landing;
    await route.continue();
  });
  await ada.page.keyboard.type('Changed words');
  await ada.page.keyboard.press(SUBMIT);
  await expect(editBox(ada), 'the save goes out').toHaveCount(0, { timeout: PEER_TIMEOUT });
  // Opened again while the save waits, and typed back to the words the server still holds: it still needs a save.
  await thread(ada).locator('[data-comment-message]').first().getByRole('button', { name: /^Comment actions for / }).click();
  await ada.page.getByRole('menuitem', { name: /^Edit / }).click();
  await expect(editBox(ada)).toBeFocused();
  await ada.page.keyboard.press('ControlOrMeta+a');
  await ada.page.keyboard.type('The thread to answer');
  land();
  await expect.poll(async () => (await rows(ada, id)).find((row) => row.id === root)?.text, { message: 'the first save lands', timeout: PEER_TIMEOUT }).toBe('Changed words');
  await expectKeptRows(ada, 1, 'the words typed back are kept; the landed save and its opening go');
});

test('j15-comments-kept: a box emptied or sent leaves nothing; a sign-out asks first, keeps them when it fails, and clears them once it succeeds @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person, one device');
  const { ada, id } = await note(actors, stack.baseUrl);
  await ada.goto('/d/' + id);
  await waitBound(ada, id);
  await openBox(ada, id, 'reply', stack.baseUrl);
  await ada.page.keyboard.type('Gone again');
  await expect.poll(async () => (await keptRows(ada, 'Gone again')).rows, { timeout: PEER_TIMEOUT }).toBe(1);
  for (let i = 0; i < 'Gone again'.length; i++) await ada.page.keyboard.press('Backspace');
  await expectKeptRows(ada, 0, 'an empty box leaves nothing');
  await ada.page.keyboard.type('Sent at once');
  await ada.page.keyboard.press(SUBMIT);
  await expect(thread(ada).getByText('Sent at once'), 'the reply joins the thread').toBeVisible({ timeout: PEER_TIMEOUT });
  await expectKeptRows(ada, 0, 'sent and confirmed, the words go');
  await ada.page.keyboard.press('Escape');
  await select(ada, id, 'quick brown');
  await ada.page.keyboard.press(COMMENT_KEY);
  await expect(composer(ada).getByRole('textbox').first()).toBeFocused();
  await ada.page.keyboard.type(HALF);
  await expectKeptRows(ada, 1, 'a new comment’s words are kept');
  await ada.page.keyboard.press('Escape');
  // A sign-out the server refuses keeps them.
  ada.expectHttp(409, '/api/auth/sign-out');
  await ada.page.route('**/api/auth/sign-out', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: '{}' }));
  await ui.signOutThroughSettings(ada);
  const confirmation = ada.page.getByRole('alertdialog');
  await expect(confirmation, 'kept comment words are asked about').toBeVisible({ timeout: PEER_TIMEOUT });
  await confirmation.getByRole('button', { name: 'Sign out anyway', exact: true }).click();
  await expect(ada.page.getByRole('alert')).toContainText('Couldn’t sign you out');
  await expectKeptRows(ada, 1, 'a failed sign-out keeps them');
  await ada.page.keyboard.press('Escape');
  await ada.page.unroute('**/api/auth/sign-out');
  await ui.signOutThroughSettings(ada);
  await expect(confirmation).toBeVisible({ timeout: PEER_TIMEOUT });
  await confirmation.getByRole('button', { name: 'Sign out anyway', exact: true }).click();
  await expect.poll(() => ada.page.evaluate((prefix) => Object.keys(localStorage).filter((name) => name.startsWith(prefix)).length, COMMENT_JOURNAL), { message: 'signed out, the device lets them go', timeout: PEER_TIMEOUT }).toBe(0);
});
