// j15-picture-areas (docs/design/comments.md §15): comments on part of a picture. Add comment on a picture's bar, then
// a drag picks a part and a click the whole picture, in moss's own comment box. At rest the part shows moss's comment
// highlight; its icon stands in the gutter at the part's height; its author reshapes it by an edge; the keyboard and a
// phone's touch pick a part too, and a swipe over a picture at rest still scrolls. Unsent words stay with their part,
// an edge press that changes nothing saves nothing, the card opens clear of the part in a narrow pane, an agent's
// rename keeps a comment on its picture, and a detached thread names the picture it was on. A cut picture's comments
// follow it only where that cut is pasted back, from cell to cell too, a hundred at once and the same picture twice
// each to its own; a copy pasted first, a second paste and an undo move none.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Locator } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { BODY_BINDING_ATTR, DOC_STATE_ATTR, paneSelector } from '../lib/contract.ts';
import { grantDoc, type GrantRole } from '../lib/grants.ts';
import { expect, test, ui } from '../lib/test.ts';

const BIND_TIMEOUT = 15_000;
const PEER_TIMEOUT = 10_000;
const SUBMIT = 'ControlOrMeta+Enter';
const SEED = ['A mood board.', '![The pattern](assets/pattern.png)', 'Words under the picture.'].join('\n\n');
/** Long enough to scroll on a phone. */
const LONG = [SEED, ...Array.from({ length: 30 }, (_, i) => `Line ${i + 1} under the board.`)].join('\n\n');

interface Row {
  id: string; text: string; status?: string; area?: { x: number; y: number; w: number; h: number }; picture?: { src: string; alt: string; copy?: number };
  pictureChanged?: boolean; pictureLabel?: string;
}

/** Sets this person's picture-areas switch (packages/protocol/src/experiments.ts) on the server. */
async function areasSwitch(actor: Actor, baseUrl: string, on: boolean): Promise<void> {
  const set = await actor.context.request.put('/api/experiments/picture-areas', { headers: { origin: baseUrl }, data: { on } });
  expect(set.status(), `${actor.label}: the switch is ${on ? 'on' : 'off'}`).toBe(200);
}

async function board(actors: Actors, baseUrl: string, viewport?: { width: number; height: number; mobile?: boolean }, markdown = SEED): Promise<{ id: string; ada: Actor }> {
  const adaPrincipal = await actors.principal('ada');
  const ada = await actors.session(adaPrincipal, viewport ? { viewport } : {});
  await areasSwitch(ada, baseUrl, true);
  const created = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { markdown } });
  expect(created.status()).toBe(201);
  const { doc: { id } } = await created.json() as { doc: { id: string } };
  const uploaded = await ada.context.request.post(`/api/docs/${id}/assets?filename=pattern.png`, {
    headers: { origin: baseUrl, 'content-type': 'image/png' }, data: readFileSync(new URL('../fixtures/media/pattern.png', import.meta.url)),
  });
  expect(uploaded.status(), 'the picture is uploaded').toBe(201);
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id);
  await ada.observeEditor(id);
  return { id, ada };
}

async function peer(actors: Actors, owner: Actor, id: string, label: string, role: GrantRole): Promise<Actor> {
  const principal = await actors.principal(label);
  await grantDoc(owner, id, principal, role);
  const actor = await actors.session(principal);
  await areasSwitch(actor, new URL(owner.page.url()).origin, true);
  await actor.goto(`/d/${id}`);
  await expect(actor.page.locator(paneSelector(id)), `${label}: the pane goes live`).toHaveAttribute(DOC_STATE_ATTR, 'live', { timeout: BIND_TIMEOUT });
  await expect(ui.body(actor, id)).toHaveAttribute(BODY_BINDING_ATTR, role === 'editor' ? 'live' : 'readonly', { timeout: BIND_TIMEOUT });
  await actor.observeEditor(id);
  return actor;
}

const picture = (actor: Actor, id: string): Locator => ui.body(actor, id).locator('[data-block-decorator-key]:has(img[alt="The pattern"])').first();
const composerOf = (actor: Actor) => actor.page.getByRole('dialog', { name: 'Add comment' });

async function rows(actor: Actor, id: string): Promise<Row[]> {
  const response = await actor.context.request.get(`/api/docs/${id}/comments`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { comments: Row[] }).comments;
}

async function tap(actor: Actor, target: Locator): Promise<void> {
  const box = (await target.boundingBox())!;
  await actor.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
}

/** A long press through Chromium's DevTools protocol: Playwright's touchscreen only taps. */
async function longPress(actor: Actor, target: Locator): Promise<void> {
  const box = (await target.boundingBox())!;
  const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const cdp = await actor.context.newCDPSession(actor.page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] });
  await new Promise((resolve) => setTimeout(resolve, 800));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/**
 * Add comment: the picture then waits for a click or a drag. By touch, `from` says where: the full view a tap opens
 * (its Comment), or the bar a long press shows (Chromium only).
 */
async function addComment(actor: Actor, id: string, touch = false, from: 'full view' | 'long press' = 'full view'): Promise<Locator> {
  const block = picture(actor, id);
  await block.scrollIntoViewIfNeeded();
  const button = block.locator('[data-media-node-header] button:has([class*="lucide-sticky-note"])');
  if (touch && from === 'full view') {
    // A phone has no hover: a tap on the picture opens moss's full view, whose Comment marks it in the note.
    await tap(actor, block);
    const lightbox = actor.page.locator('[data-moss-media-lightbox]');
    await expect(lightbox, `${actor.label}: a tap opens the full view`).toBeVisible();
    const comment = lightbox.locator('[data-lightbox-comment]');
    await expect(comment, `${actor.label}: the full view offers Comment`).toBeVisible();
    await tap(actor, comment);
    await expect(lightbox, `${actor.label}: Comment closes the full view`).toHaveCount(0);
  } else if (touch) {
    // A long press shows the picture's bar in a layer on the page, beside the picture.
    await longPress(actor, block.locator('img').first());
    const bar = actor.page.locator('[data-picture-bar-layer] [data-media-node-header]');
    await expect(bar, `${actor.label}: a long press shows the bar`).toBeVisible();
    await tap(actor, bar.locator('button:has([class*="lucide-sticky-note"])'));
  } else {
    await block.hover();
    // A commenter's read-only body is aria-disabled, so the click is forced, as a person's click lands regardless.
    await button.click({ force: true });
  }
  const pick = block.locator('[data-picture-area-pick]');
  await expect(pick, `${actor.label}: Add comment waits on the picture`).toBeVisible();
  return pick;
}

async function send(actor: Actor, text: string): Promise<void> {
  const composer = composerOf(actor);
  await expect(composer, `${actor.label}: moss's comment box opens`).toBeVisible();
  await expect(composer.getByRole('textbox').first()).toBeFocused();
  await actor.page.keyboard.type(text);
  await actor.page.keyboard.press(SUBMIT);
  await expect(composer, `${actor.label}: the comment is sent`).toBeHidden({ timeout: PEER_TIMEOUT });
}

/** A mouse drag over the pick layer from (x0, y0) to (x1, y1), each 0 to 1 of the picture. */
async function drag(actor: Actor, pick: Locator, [x0, y0, x1, y1]: [number, number, number, number]): Promise<void> {
  const box = (await pick.boundingBox())!;
  await actor.page.mouse.move(box.x + box.width * x0, box.y + box.height * y0);
  await actor.page.mouse.down();
  await actor.page.mouse.move(box.x + box.width * x1, box.y + box.height * y1, { steps: 8 });
  await actor.page.mouse.up();
}

/** Opens the thread `commentId` from its gutter icon, once its part is painted (a whole-picture comment has none). */
async function openFromIcon(actor: Actor, id: string, commentId: string, part = true): Promise<Locator> {
  if (part) await expect(picture(actor, id).locator(`[data-comment-area="${commentId}"]`), `${actor.label}: the part is painted`).toHaveCount(1, { timeout: PEER_TIMEOUT });
  const icon = actor.page.locator(`[data-comment-gutter-id="${commentId}"]`);
  const card = actor.page.locator('.moss-comment-popover');
  await expect(async () => {
    if (await card.count() === 0) await icon.click();
    await expect(card).toBeVisible({ timeout: 2_000 });
  }, `${actor.label}: the icon opens the thread`).toPass({ timeout: PEER_TIMEOUT });
  return card;
}

const near = (value: number | undefined, to: number) => value !== undefined && Math.abs(value - to) < 0.02;

test('j15-picture-areas: a drag comments on part of a picture and a click on all of it; a commenter sees the part at rest and opens it from its icon at its height @p:mean-1 @p:ppl-2', async ({ actors, stack }) => {
  const { id, ada } = await board(actors, stack.baseUrl);
  const cara = await peer(actors, ada, id, 'cara', 'commenter');

  await drag(ada, await addComment(ada, id), [0.1, 0.2, 0.5, 0.6]);
  await expect(picture(ada, id).locator('[data-comment-area-draft]'), 'the part shows while the box is open').toHaveCount(1);
  await send(ada, 'This part.');
  await expect(picture(ada, id).locator('[data-comment-area-draft]'), 'and goes when it closes').toHaveCount(0);

  const pick = await addComment(cara, id);
  // Forced for the same reason as the button: the read-only body is aria-disabled.
  await pick.click({ force: true });
  await expect(picture(cara, id).locator('[data-comment-area-draft]'), 'a click picks no part').toHaveCount(0);
  await send(cara, 'All of it.');

  await expect.poll(async () => (await rows(ada, id)).map((row) => [row.text, row.picture?.src, !!row.area]).sort(), { timeout: PEER_TIMEOUT })
    .toEqual([['All of it.', 'assets/pattern.png', false], ['This part.', 'assets/pattern.png', true]]);
  const part = (await rows(ada, id)).find((row) => row.text === 'This part.')!;
  expect([part.area?.x, part.area?.y, part.area?.w, part.area?.h].map((v, i) => near(v, [0.1, 0.2, 0.4, 0.4][i]!)), `the stored part ${JSON.stringify(part.area)}`).toEqual([true, true, true, true]);
  expect(part.pictureChanged).toBe(false);

  // At rest the part is painted on the picture for both, and its icon stands at the part's top.
  for (const actor of [ada, cara]) {
    const area = picture(actor, id).locator(`[data-comment-area="${part.id}"]`);
    await expect(area, `${actor.label}: the part is painted`).toHaveCount(1, { timeout: PEER_TIMEOUT });
    await area.scrollIntoViewIfNeeded();
    const icon = actor.page.locator(`[data-comment-gutter-id="${part.id}"]`);
    await expect(icon).toBeVisible();
    const [areaBox, iconBox] = [(await area.boundingBox())!, (await icon.boundingBox())!];
    expect(Math.abs(areaBox.y - iconBox.y), `${actor.label}: the icon stands at the part's top`).toBeLessThan(4);
    expect(await area.evaluate((element) => getComputedStyle(element, '::before').mixBlendMode), 'the highlight only darkens the picture').toBe('multiply');
  }

  // Opened from its icon: moss's card, and the part shows the open lines.
  const card = await openFromIcon(cara, id, part.id);
  await expect(card).toContainText('This part.');
  await expect(picture(cara, id).locator(`[data-comment-area="${part.id}"]`)).toHaveClass(/comment-highlight-active/);
  await expect(cara.page.locator('[data-area-edge]'), 'no edges for someone else\'s comment').toHaveCount(0);
});

test("j15-picture-areas: the author reshapes the part by an edge and someone else cannot; the keyboard picks a part; Escape picks none @p:mean-1", async ({ actors, stack }) => {
  const { id, ada } = await board(actors, stack.baseUrl);
  const ben = await peer(actors, ada, id, 'ben', 'editor');

  await drag(ada, await addComment(ada, id), [0.1, 0.1, 0.4, 0.5]);
  await send(ada, 'Reshape me.');
  await expect.poll(async () => (await rows(ada, id)).length, { timeout: PEER_TIMEOUT }).toBe(1);
  const [made] = await rows(ada, id);

  await openFromIcon(ada, id, made!.id);
  const right = picture(ada, id).locator('[data-area-edge="right"]');
  await expect(right, 'the author gets edges on the open part').toBeVisible();
  const edge = (await right.boundingBox())!;
  const width = (await picture(ada, id).locator('[data-picture-areas]').boundingBox())!.width;
  await ada.page.mouse.move(edge.x + edge.width / 2, edge.y + edge.height / 2);
  await ada.page.mouse.down();
  await ada.page.mouse.move(edge.x + edge.width / 2 + width * 0.3, edge.y + edge.height / 2, { steps: 8 });
  await ada.page.mouse.up();
  await expect(ada.page.locator('.moss-comment-popover'), 'the card stays open while the part is reshaped').toBeVisible();
  await expect.poll(async () => (await rows(ada, id))[0]?.area?.w, { message: 'the wider part is stored', timeout: PEER_TIMEOUT }).toBeGreaterThan(0.55);

  // The keyboard nudges an edge too.
  const before = (await rows(ada, id))[0]!.area!.h;
  await picture(ada, id).locator('[data-area-edge="bottom"]').focus();
  for (let i = 0; i < 4; i += 1) await ada.page.keyboard.press('Shift+ArrowUp');
  await expect.poll(async () => (await rows(ada, id))[0]?.area?.h, { message: 'the shorter part is stored', timeout: PEER_TIMEOUT }).toBeLessThan(before);

  // A nudge she leaves at once is saved on the way out, not lost with the half second it waits for more keys.
  const shorter = (await rows(ada, id))[0]!.area!.h;
  await picture(ada, id).locator('[data-area-edge="bottom"]').focus();
  await ada.page.keyboard.press('Shift+ArrowUp');
  await ada.goto('/');
  await expect.poll(async () => (await rows(ada, id))[0]?.area?.h, { message: 'the nudge left at once is stored', timeout: PEER_TIMEOUT }).toBeLessThan(shorter - 0.03);
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id);
  // And one she reloads away from at once, which no unmount saves: the page's going does.
  await openFromIcon(ada, id, made!.id);
  const left = (await rows(ada, id))[0]!.area!.h;
  await picture(ada, id).locator('[data-area-edge="bottom"]').focus();
  await ada.page.keyboard.press('Shift+ArrowUp');
  await ada.page.reload();
  await ui.waitLive(ada, id);
  await ada.declareRemount(id);
  await expect.poll(async () => (await rows(ada, id))[0]?.area?.h, { message: 'the nudge reloaded away from is stored', timeout: PEER_TIMEOUT }).toBeLessThan(left - 0.03);

  // Someone else is not offered the edges, and the server refuses their reshape.
  await openFromIcon(ben, id, made!.id);
  await expect(ben.page.locator('[data-area-edge]')).toHaveCount(0);
  ben.expectHttp(403, `/api/docs/${id}/comments/${made!.id}`);
  const refused = await ben.context.request.patch(`/api/docs/${id}/comments/${made!.id}`, { headers: { origin: stack.baseUrl }, data: { area: { x: 0, y: 0, w: 1, h: 1 } } });
  expect(refused.status()).toBe(403);
  await ben.page.keyboard.press('Escape');

  // Keyboard: arrows pick a part, Shift and arrows size it, Enter opens the box on it.
  const pick = await addComment(ben, id);
  await pick.focus();
  await ben.page.keyboard.press('ArrowRight');
  await ben.page.keyboard.press('Shift+ArrowLeft');
  await expect(picture(ben, id).locator('[data-comment-area-draft]')).toHaveCount(1);
  await ben.page.keyboard.press('Enter');
  await send(ben, 'By keyboard.');
  await expect.poll(async () => (await rows(ada, id)).find((row) => row.text === 'By keyboard.')?.area?.w ?? 0, { timeout: PEER_TIMEOUT }).toBeGreaterThan(0);

  // Escape while picking leaves no comment and no box.
  const again = await addComment(ben, id);
  await again.focus();
  await ben.page.keyboard.press('Escape');
  await expect(picture(ben, id).locator('[data-picture-area-pick]')).toHaveCount(0);
  await expect(composerOf(ben)).toHaveCount(0);
});

test('j15-picture-areas: on a phone the full view\'s Comment or a long press starts a comment, a touch drag picks a part, a tap comments on all of it, and a swipe over the picture scrolls @p:mean-1', async ({ actors, stack, browserName }) => {
  actors.solo('one person on a phone picks parts of a picture; two people are covered by the legs above');
  const { id, ada } = await board(actors, stack.baseUrl, { width: 390, height: 844, mobile: true }, LONG);

  // A tap after Add comment: the whole picture.
  const tapped = await addComment(ada, id, true);
  const box = (await tapped.boundingBox())!;
  await ada.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await send(ada, 'Tapped.');
  await expect.poll(async () => (await rows(ada, id)).map((row) => [row.text, !!row.area]), { timeout: PEER_TIMEOUT }).toEqual([['Tapped.', false]]);

  // Playwright drives a touch drag only through Chromium's DevTools protocol; WebKit covers the tap above.
  if (browserName !== 'chromium') return;
  const cdp = await ada.context.newCDPSession(ada.page);
  const touch = async (points: [number, number][]) => {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: points[0]![0], y: points[0]![1] }] });
    for (const [x, y] of points.slice(1)) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const pick = await addComment(ada, id, true, 'long press');
  const at = (await pick.boundingBox())!;
  const path: [number, number][] = Array.from({ length: 9 }, (_, i) => [at.x + at.width * (0.2 + i * 0.05), at.y + at.height * (0.2 + i * 0.05)]);
  await touch(path);
  await send(ada, 'Dragged by touch.');
  await expect.poll(async () => (await rows(ada, id)).find((row) => row.text === 'Dragged by touch.')?.area?.w ?? 0, { timeout: PEER_TIMEOUT }).toBeGreaterThan(0.3);

  // On her open part an edge takes a drag only once a tap has chosen it: a swipe that starts on it scrolls the note.
  const dragged = (await rows(ada, id)).find((row) => row.text === 'Dragged by touch.')!;
  await openFromIcon(ada, id, dragged.id);
  const bottom = picture(ada, id).locator('[data-area-edge="bottom"]');
  await expect(bottom, 'the author gets edges on the open part').toHaveCount(1);
  const scrolledNow = () => ada.page.evaluate(() => [...document.querySelectorAll('*')].reduce((sum, element) => sum + element.scrollTop, 0));
  const edgeAt = (await bottom.boundingBox())!;
  const from = await scrolledNow();
  await touch(Array.from({ length: 10 }, (_, i) => [edgeAt.x + edgeAt.width / 2, edgeAt.y + edgeAt.height / 2 - i * 20] as [number, number]));
  await expect.poll(scrolledNow, { message: 'a swipe from the edge scrolls', timeout: 3_000 }).toBeGreaterThan(from);
  await ada.page.waitForTimeout(500);
  expect((await rows(ada, id)).find((row) => row.id === dragged.id)?.area, 'and the part is as it was').toEqual(dragged.area);
  // A tap chooses the edge; a drag then moves it.
  const chosen = (await bottom.boundingBox())!;
  await touch([[chosen.x + chosen.width / 2, chosen.y + chosen.height / 2]]);
  await expect(bottom, 'the tapped edge is chosen').toHaveAttribute('data-area-edge-armed', '');
  const ready = (await bottom.boundingBox())!;
  await touch(Array.from({ length: 6 }, (_, i) => [ready.x + ready.width / 2, ready.y + ready.height / 2 + i * 8] as [number, number]));
  await expect.poll(async () => (await rows(ada, id)).find((row) => row.id === dragged.id)?.area?.h ?? 0, { message: 'the chosen edge moved', timeout: PEER_TIMEOUT }).toBeGreaterThan(dragged.area!.h + 0.02);

  // At rest the picture takes no touch: a swipe over it scrolls the note.
  await ada.page.keyboard.press('Escape');
  const block = picture(ada, id);
  await block.scrollIntoViewIfNeeded();
  const rest = (await block.boundingBox())!;
  const scrolled = () => ada.page.evaluate(() => [...document.querySelectorAll('*')].reduce((sum, element) => sum + element.scrollTop, 0));
  const start = await scrolled();
  await touch(Array.from({ length: 10 }, (_, i) => [rest.x + rest.width / 2, rest.y + rest.height * 0.9 - i * 20] as [number, number]));
  await expect.poll(scrolled, { message: 'the swipe scrolled', timeout: 3_000 }).toBeGreaterThan(start);
});

async function push(actor: Actor, id: string, baseUrl: string, edit: (text: string) => string): Promise<void> {
  const pulled = await actor.context.request.get(`/api/docs/${id}/content`);
  expect(pulled.status()).toBe(200);
  const base = await pulled.text();
  const newText = edit(base);
  expect(newText, 'the edit changes the note').not.toBe(base);
  const pushed = await actor.context.request.post(`/api/docs/${id}/push`, {
    headers: { origin: baseUrl }, data: { newText, baseHash: createHash('sha256').update(base).digest('hex'), baseText: base },
  });
  expect(pushed.status(), await pushed.text()).toBe(200);
}

test("j15-picture-areas: on a phone the full view's Comment aims at the picture it shows: a second copy, after a swipe, zoomed, a part marked after it, never once an agent replaced it, never for a reader @p:mean-1", async ({ actors, stack, browserName }) => {
  const PHONE = { width: 390, height: 844, mobile: true };
  const markdown = ['A mood board.', '![The pattern](assets/pattern.png)', '![The tiles](assets/tiles.jpg)', '![The pattern](assets/pattern.png)', ...Array.from({ length: 20 }, (_, i) => 'Line ' + (i + 1) + '.')].join('\n\n');
  const { id, ada } = await board(actors, stack.baseUrl, PHONE, markdown);
  // The note opens before its second picture is uploaded: that picture's first load is a 404, and the reload a remount.
  ada.expectHttp(404, '/api/docs/' + id + '/assets/tiles.jpg');
  for (const [name, file, type] of [['tiles.jpg', 'pattern.jpg', 'image/jpeg'], ['tiles-new.webp', 'pattern.webp', 'image/webp']] as const) {
    const uploaded = await ada.context.request.post('/api/docs/' + id + '/assets?filename=' + name, {
      headers: { origin: stack.baseUrl, 'content-type': type }, data: readFileSync(new URL('../fixtures/media/' + file, import.meta.url)),
    });
    expect(uploaded.status(), name + ' is uploaded').toBe(201);
  }
  await ada.page.reload();
  await ui.waitLive(ada, id);
  await ada.declareRemount(id);
  const pictures = (actor: Actor) => ui.body(actor, id).locator('[data-block-decorator-key]:has(img[data-note-picture])');
  const lightbox = (actor: Actor) => actor.page.locator('[data-moss-media-lightbox]');
  const comment = (actor: Actor) => lightbox(actor).locator('[data-lightbox-comment]');
  const shows = (actor: Actor, file: string) => expect.poll(() => lightbox(actor).locator('img').first().evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0 ? img.currentSrc : ''), { timeout: PEER_TIMEOUT }).toContain(file);
  const fullView = async (actor: Actor, index: number) => {
    const block = pictures(actor).nth(index);
    await block.scrollIntoViewIfNeeded();
    await tap(actor, block.locator('img[data-note-picture]'));
    await expect(lightbox(actor), actor.label + ': a tap opens the full view').toBeVisible();
  };
  /** Comment in the full view: it closes, and the picture \`index\` in the note waits for a part or a tap. */
  const commentOn = async (index: number) => {
    // Tapped once it takes a tap: it shows only once the picture it is for has loaded.
    await comment(ada).tap();
    await expect(lightbox(ada), 'Comment closes the full view').toHaveCount(0);
    const pick = pictures(ada).nth(index).locator('[data-picture-area-pick]');
    await expect(pick, 'the picture it showed waits for a part').toBeVisible();
    return pick;
  };
  const whole = async (pick: Locator, text: string) => {
    const box = (await pick.boundingBox())!;
    await ada.page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await send(ada, text);
  };
  // A finger's moves come a frame or more apart. Sent at once they are a flick so fast that Chromium flings on, and
  // takes the next tap, wherever it lands, as the one that stops the fling: no click.
  const fingerPace = () => new Promise((resolve) => setTimeout(resolve, 50));
  const saved = async (text: string) => {
    await expect.poll(async () => (await rows(ada, id)).some((row) => row.text === text), { timeout: PEER_TIMEOUT }).toBe(true);
    return (await rows(ada, id)).find((row) => row.text === text)!;
  };

  // The second copy of a picture the note holds twice.
  await fullView(ada, 2);
  await shows(ada, 'pattern.png');
  await whole(await commentOn(2), 'On the second copy.');
  expect((await saved('On the second copy.')).picture, 'saved on the second copy').toMatchObject({ alt: 'The pattern', copy: 2 });

  // After a swipe to the next picture, once it shows.
  await fullView(ada, 0);
  if (browserName === 'chromium') {
    const at = (await lightbox(ada).locator('img').first().boundingBox())!;
    const cdp = await ada.context.newCDPSession(ada.page);
    const y = at.y + at.height / 2;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: at.x + at.width * 0.8, y }] });
    for (let step = 1; step <= 6; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: at.x + at.width * (0.8 - step * 0.1), y }] });
      await fingerPace();
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
  } else {
    // Under a finger the arrows are hidden and Playwright's WebKit sends no touch moves: go on with the arrow's own click.
    await lightbox(ada).getByRole('button', { name: 'Next image', includeHidden: true }).evaluate((button) => (button as HTMLButtonElement).click());
  }
  await shows(ada, 'tiles.jpg');
  await whole(await commentOn(1), 'After a swipe.');
  expect((await saved('After a swipe.')).picture, 'saved on the picture swiped to').toMatchObject({ alt: 'The tiles' });

  if (browserName === 'chromium') {
    // Zoomed in, Comment stays on top and takes the tap; then a part marked by touch after the full view.
    await fullView(ada, 0);
    await shows(ada, 'pattern.png');
    const at = (await lightbox(ada).locator('img').first().boundingBox())!;
    const [cx, cy] = [at.x + at.width / 2, at.y + at.height / 2];
    const cdp = await ada.context.newCDPSession(ada.page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: cx - 20, y: cy, id: 1 }, { x: cx + 20, y: cy, id: 2 }] });
    for (let step = 1; step <= 8; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: cx - 20 - step * 20, y: cy - step * 20, id: 1 }, { x: cx + 20 + step * 20, y: cy + step * 20, id: 2 }] });
      await fingerPace();
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const pick = await commentOn(0);
    const box = (await pick.boundingBox())!;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width * 0.2, y: box.y + box.height * 0.2 }] });
    for (let step = 1; step <= 8; step += 1) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: box.x + box.width * (0.2 + step * 0.05), y: box.y + box.height * (0.2 + step * 0.05) }] });
      await fingerPace();
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
    await send(ada, 'A part, from the full view.');
    const part = await saved('A part, from the full view.');
    expect(part.picture, 'on the first copy').toMatchObject({ alt: 'The pattern', copy: 1 });
    expect(part.area?.w ?? 0, 'with the part marked').toBeGreaterThan(0.3);
  }

  // An agent replaces the picture shown while the full view is open: Comment goes, and the view stays.
  await fullView(ada, 1);
  await shows(ada, 'tiles.jpg');
  await expect(comment(ada)).toBeVisible();
  const before = (await rows(ada, id)).length;
  await push(ada, id, stack.baseUrl, (text) => text.replace('assets/tiles.jpg', 'assets/tiles-new.webp'));
  await expect(comment(ada), 'Comment goes once the picture is replaced').toHaveCount(0, { timeout: PEER_TIMEOUT });
  await expect(lightbox(ada), 'and the full view stays open').toBeVisible();
  await expect(composerOf(ada), 'no comment box opens on anything else').toHaveCount(0);
  await lightbox(ada).getByRole('button', { name: 'Close lightbox' }).tap();
  await expect(lightbox(ada)).toHaveCount(0);
  expect((await rows(ada, id)).length).toBe(before);

  // A reader opens the full view and gets no Comment.
  const reader = await actors.principal('vera');
  await grantDoc(ada, id, reader, 'viewer');
  const vera = await actors.session(reader, { viewport: PHONE });
  await vera.goto('/d/' + id);
  await expect(ui.body(vera, id)).toHaveAttribute(BODY_BINDING_ATTR, 'readonly', { timeout: BIND_TIMEOUT });
  // The second copy: its comment is on all of it, so a tap opens the full view, not a part's comment.
  await fullView(vera, 2);
  await shows(vera, 'pattern.png');
  await expect(comment(vera), 'a reader has no Comment').toHaveCount(0);
  await lightbox(vera).getByRole('button', { name: 'Close lightbox' }).tap();
  await expect(lightbox(vera)).toHaveCount(0);
});

test('j15-picture-areas: a commenter Tabs to Add comment and picks a part by keyboard; unsent words stay with their part @p:mean-1 @p:ppl-2', async ({ actors, stack }) => {
  const { id, ada } = await board(actors, stack.baseUrl);
  const cara = await peer(actors, ada, id, 'cara', 'commenter');
  const pickLayer = picture(cara, id).locator('[data-picture-area-pick]');
  const draft = picture(cara, id).locator('[data-comment-area-draft]');

  // Tab reaches the picture's Add comment; Enter, arrows, Shift and arrows, Enter: the box opens on that part.
  const addButton = picture(cara, id).locator('[data-media-node-header] button:has([class*="lucide-sticky-note"])');
  const focused = () => addButton.evaluate((button) => button === document.activeElement);
  for (let presses = 0; presses < 40 && !(await focused()); presses += 1) await cara.page.keyboard.press('Tab');
  await expect(addButton, 'Tab reaches Add comment on the picture').toBeFocused();
  await cara.page.keyboard.press('Enter');
  await expect(pickLayer, 'Enter waits on the picture, focused').toBeFocused();
  await cara.page.keyboard.press('ArrowRight');
  await cara.page.keyboard.press('Shift+ArrowLeft');
  await expect(draft).toHaveCount(1);
  await cara.page.keyboard.press('Enter');
  const composer = composerOf(cara);
  await expect(composer).toBeVisible();
  await expect(composer.getByRole('textbox').first()).toBeFocused();
  await cara.page.keyboard.type('Unsent on a part');
  await cara.page.keyboard.press('Escape');
  await expect(composer, 'closed unsent').toBeHidden();

  // A comment on the whole picture opens empty: those words belong to the part.
  await (await addComment(cara, id)).click({ force: true });
  await expect(composer).toBeVisible();
  await expect(composer.getByRole('textbox').first(), 'the words wait on their own part').not.toContainText('Unsent');
  await send(cara, 'Whole.');

  // The next keyboard pick starts on the part they were written on, and Enter brings them back.
  const again = await addComment(cara, id);
  await again.focus();
  await expect(draft, 'the pick starts on the part with words').toHaveCount(1);
  await cara.page.keyboard.press('Enter');
  await expect(composer.getByRole('textbox').first()).toContainText('Unsent on a part');
  await cara.page.keyboard.press(SUBMIT);
  await expect(composer).toBeHidden({ timeout: PEER_TIMEOUT });
  await expect.poll(async () => (await rows(ada, id)).map((row) => [row.text, !!row.area]).sort(), { timeout: PEER_TIMEOUT })
    .toEqual([['Unsent on a part', true], ['Whole.', false]]);
});

test("j15-picture-areas: an edge press that changes nothing saves nothing; only the open comment's part lights; the card opens clear of the part in a narrow pane @p:mean-1", async ({ actors, stack }) => {
  actors.solo('one author checks what her own presses save and where her card opens; two people are covered above');
  const { id, ada } = await board(actors, stack.baseUrl, { width: 640, height: 900 }, LONG);
  await drag(ada, await addComment(ada, id), [0.05, 0.1, 0.95, 0.6]);
  await send(ada, 'Wide part.');
  await (await addComment(ada, id)).click();
  await send(ada, 'All of it.');
  await expect.poll(async () => (await rows(ada, id)).length, { timeout: PEER_TIMEOUT }).toBe(2);
  const all = await rows(ada, id);
  const part = all.find((row) => row.text === 'Wide part.')!;
  const whole = all.find((row) => row.text === 'All of it.')!;
  const area = picture(ada, id).locator(`[data-comment-area="${part.id}"]`);
  const lines = area.locator('.moss-picture-area-line');

  // The whole picture's thread open: the part's lines stay dark.
  await openFromIcon(ada, id, whole.id, false);
  await expect.poll(() => lines.evaluateAll((els) => els.map((el) => getComputedStyle(el).opacity)), { message: "another comment's lines stay dark" }).toEqual(['0', '0']);
  await ada.page.keyboard.press('Escape');

  // Its own thread open from its icon: its lines light, and moss's card opens below the part rather than over it.
  const card = await openFromIcon(ada, id, part.id);
  await expect.poll(() => lines.evaluateAll((els) => els.map((el) => getComputedStyle(el).opacity))).toEqual(['1', '1']);
  const [partBox, cardBox] = [(await area.boundingBox())!, (await card.boundingBox())!];
  expect(cardBox.y, 'the card opens below the part').toBeGreaterThanOrEqual(partBox.y + partBox.height - 1);

  // A press on an edge with no move, and a drag back to where it began, change nothing.
  const before = (await rows(ada, id)).find((row) => row.id === part.id)!;
  const right = picture(ada, id).locator('[data-area-edge="right"]');
  const edge = (await right.boundingBox())!;
  const [ex, ey] = [edge.x + edge.width / 2, edge.y + edge.height / 2];
  await ada.page.mouse.move(ex, ey);
  await ada.page.mouse.down();
  await ada.page.mouse.up();
  await ada.page.mouse.down();
  await ada.page.mouse.move(ex - 40, ey, { steps: 4 });
  await ada.page.mouse.move(ex, ey, { steps: 4 });
  await ada.page.mouse.up();
  await ada.page.waitForTimeout(1_000);
  expect((await rows(ada, id)).find((row) => row.id === part.id), 'nothing was saved').toEqual(before);
});

test("j15-picture-areas: an agent's rename keeps a comment on its picture; a removed picture's thread is listed by the picture's name @p:mean-1", async ({ actors, stack }) => {
  actors.solo('an agent edit through the API and one reader of the list');
  const { id, ada } = await board(actors, stack.baseUrl);
  await drag(ada, await addComment(ada, id), [0.1, 0.2, 0.5, 0.6]);
  await send(ada, 'On the pattern.');
  await expect.poll(async () => (await rows(ada, id)).length, { timeout: PEER_TIMEOUT }).toBe(1);
  const [made] = await rows(ada, id);

  await push(ada, id, stack.baseUrl, (text) => text.replace('![The pattern]', '![The tile pattern]'));
  await expect.poll(async () => (await rows(ada, id))[0], { message: 'the renamed picture keeps its comment', timeout: PEER_TIMEOUT })
    .toMatchObject({ id: made!.id, status: 'anchored', picture: { alt: 'The tile pattern' }, pictureChanged: false });
  await expect(ui.body(ada, id).locator(`[data-comment-area="${made!.id}"]`), 'still painted on it').toHaveCount(1, { timeout: PEER_TIMEOUT });

  await push(ada, id, stack.baseUrl, (text) => text.replace(/!\[The tile pattern\]\(assets\/pattern\.png\)\n*/, ''));
  await expect.poll(async () => (await rows(ada, id))[0]?.status, { timeout: PEER_TIMEOUT }).toBe('orphaned');
  expect((await rows(ada, id))[0], 'an agent still reads which picture and which part').toMatchObject({ pictureLabel: 'The pattern', area: made!.area });
  const listed = ada.page.getByRole('button', { name: /On the pattern/ });
  await expect(async () => {
    if (await listed.count() === 0) await ui.pane(ada, id).getByRole('button', { name: /^Comments/ }).click();
    await expect(listed).toBeVisible({ timeout: 2_000 });
  }, 'the list opens with the thread').toPass({ timeout: PEER_TIMEOUT });
  await expect(listed.locator('[data-comment-detached]'), 'it names the picture it was on').toHaveText(/Detached · “The pattern”/);
});

test('j15-picture-areas: with the switch off a part shows as a comment on the whole picture and keeps its part; on again, it shows the part @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person turns her own switch off and on; the switch is per person');
  const { id, ada } = await board(actors, stack.baseUrl);
  await drag(ada, await addComment(ada, id), [0.1, 0.2, 0.5, 0.6]);
  await send(ada, 'The cuff.');
  await expect.poll(async () => (await rows(ada, id)).length, { timeout: PEER_TIMEOUT }).toBe(1);
  const [made] = await rows(ada, id);
  const area = picture(ada, id).locator(`[data-comment-area="${made!.id}"]`);
  await expect(area).toHaveCount(1, { timeout: PEER_TIMEOUT });

  // Off: the part is not drawn, the icon stands at the picture's top, its card opens with the picture's lines, and
  // Add comment opens moss's box at once.
  await areasSwitch(ada, stack.baseUrl, false);
  await expect(area, 'off: no part on the picture').toHaveCount(0, { timeout: PEER_TIMEOUT });
  const icon = ada.page.locator(`[data-comment-gutter-id="${made!.id}"]`);
  await expect(icon, 'off: still an ordinary comment').toBeVisible();
  const [blockBox, iconBox] = [(await picture(ada, id).locator('img').first().boundingBox())!, (await icon.boundingBox())!];
  expect(Math.abs(blockBox.y - iconBox.y), 'off: the icon stands at the picture\'s top').toBeLessThan(40);
  const card = ada.page.locator('.moss-comment-popover');
  await expect(async () => {
    if (await card.count() === 0) await icon.click();
    await expect(card).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: PEER_TIMEOUT });
  await expect(card).toContainText('The cuff.');
  await expect(picture(ada, id), 'off: the open lines are on the whole picture').toHaveClass(/comment-highlight-active/);
  await ada.page.keyboard.press('Escape');
  const block = picture(ada, id);
  await block.hover();
  await block.locator('[data-media-node-header] button:has([class*="lucide-sticky-note"])').click({ force: true });
  await expect(composerOf(ada), 'off: Add comment opens the box at once').toBeVisible();
  await expect(block.locator('[data-picture-area-pick]')).toHaveCount(0);
  await ada.page.keyboard.press('Escape');

  // Edited while off, as an app without the switch edits it: the words change, the part stays.
  const edited = await ada.context.request.patch(`/api/docs/${id}/comments/${made!.id}`, { headers: { origin: stack.baseUrl }, data: { text: 'The left cuff.' } });
  expect(edited.status()).toBe(200);
  await expect.poll(async () => (await rows(ada, id))[0], { timeout: PEER_TIMEOUT }).toMatchObject({ text: 'The left cuff.', area: made!.area, status: 'anchored' });

  // On again: the same part, drawn where it was.
  await areasSwitch(ada, stack.baseUrl, true);
  await expect(area, 'on: the part is back').toHaveCount(1, { timeout: PEER_TIMEOUT });
});

/** The picture whose alt text is `alt`. */
const named = (actor: Actor, id: string, alt: string): Locator => ui.body(actor, id).locator(`[data-block-decorator-key]:has(img[alt="${alt}"])`);

/** Selects the pictures named `alts` (the first of each name in the note) as one range, from the first to the last, in the editor itself. */
async function selectPictures(actor: Actor, id: string, ...alts: string[]): Promise<void> {
  await ui.body(actor, id).evaluate((element, alts) => {
    type Node = { getKey(): string; getType(): string; exportJSON(): { altText?: string }; getParent(): Node & { select(a: number, b: number): void }; getIndexWithinParent(): number };
    const editor = (element as HTMLElement & { __lexicalEditor: { update(fn: () => void, options: object): void; getEditorState(): { _nodeMap: Map<string, Node> } } }).__lexicalEditor;
    (element as HTMLElement).focus();
    const order = [...element.querySelectorAll('[data-block-decorator-key]')].map((block) => block.getAttribute('data-block-decorator-key'));
    editor.update(() => {
      const images = [...editor.getEditorState()._nodeMap.values()].filter((node) => node.getType() === 'image');
      const nodes = alts.flatMap((alt) => images.filter((node) => node.exportJSON().altText === alt).sort((a, b) => order.indexOf(a.getKey()) - order.indexOf(b.getKey())).slice(0, 1));
      if (nodes.length !== alts.length) throw new Error('not every picture is in the note');
      nodes[0]!.getParent().select(nodes[0]!.getIndexWithinParent(), nodes[nodes.length - 1]!.getIndexWithinParent() + 1);
    }, { discrete: true });
  }, alts);
}

/** A `kind` clipboard event on what is selected in `actor`'s body, as a cut or copy is; returns what it put on the clipboard. */
async function clip(actor: Actor, id: string, kind: 'cut' | 'copy'): Promise<Record<string, string>> {
  return ui.body(actor, id).evaluate((element, kind) => {
    const data = new DataTransfer();
    element.dispatchEvent(new ClipboardEvent(kind, { bubbles: true, cancelable: true, clipboardData: data }));
    return Object.fromEntries(data.types.map((type) => [type, data.getData(type)]));
  }, kind);
}

/** Pastes `clipboard` on a new line after the line `after` in `actor`'s body, as a paste does. */
async function pasteAfter(actor: Actor, id: string, after: string, clipboard: Record<string, string>): Promise<void> {
  // The caret is put at the line's end in the editor itself: a click and End may not have reached it when Enter does.
  await ui.body(actor, id).evaluate((element, after) => {
    type Node = { getType(): string; getTextContent(): string; selectEnd(): void };
    const editor = (element as HTMLElement & { __lexicalEditor: { update(fn: () => void, options: object): void; getEditorState(): { _nodeMap: Map<string, Node> } } }).__lexicalEditor;
    (element as HTMLElement).focus();
    editor.update(() => {
      const line = [...editor.getEditorState()._nodeMap.values()].find((node) => node.getType() === 'paragraph' && node.getTextContent() === after);
      if (!line) throw new Error('no line ' + after);
      line.selectEnd();
    }, { discrete: true });
  }, after);
  await actor.page.keyboard.press('Enter');
  await ui.body(actor, id).evaluate((element, entries) => {
    const data = new DataTransfer();
    for (const [type, value] of Object.entries(entries)) data.setData(type, value);
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, clipboard);
}

/** A comment on the whole picture `src`, made as an agent makes one. */
async function commentOn(actor: Actor, id: string, baseUrl: string, src: string, text: string): Promise<string> {
  const made = await actor.context.request.post(`/api/docs/${id}/comments`, { headers: { origin: baseUrl }, data: { id: crypto.randomUUID(), text, anchor: { kind: 'block', picture: src } } });
  expect(made.status(), `a comment on ${src}`).toBe(201);
  return ((await made.json()) as { comment: { id: string } }).comment.id;
}

const statusOf = async (actor: Actor, id: string, commentId: string) => (await rows(actor, id)).find((row) => row.id === commentId);

test('j15-picture-areas: a cut picture keeps its comments only where that cut is pasted back: not on a copy pasted first, not on a second paste; an undo puts them back; the emptied line may go first @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person moves her own picture; the server checks who removed it');
  const { id, ada } = await board(actors, stack.baseUrl, undefined, [SEED, 'The last line.'].join('\n\n'));
  await drag(ada, await addComment(ada, id), [0.1, 0.2, 0.5, 0.6]);
  await send(ada, 'The collar.');
  await expect.poll(async () => (await rows(ada, id)).length, { timeout: PEER_TIMEOUT }).toBe(1);
  const [made] = await rows(ada, id);
  const areas = ui.body(ada, id).locator(`[data-comment-area="${made!.id}"]`);
  await expect(areas).toHaveCount(1, { timeout: PEER_TIMEOUT });

  // A copy pasted first is another picture: the comment stays on the original.
  await selectPictures(ada, id, 'The pattern');
  await pasteAfter(ada, id, 'Words under the picture.', await clip(ada, id, 'copy'));
  await expect(named(ada, id, 'The pattern')).toHaveCount(2);
  await expect(named(ada, id, 'The pattern').first().locator(`[data-comment-area="${made!.id}"]`), 'still on the original').toHaveCount(1, { timeout: PEER_TIMEOUT });

  // Cut and undone: the comment is back on the original, and nothing asks to move it.
  await selectPictures(ada, id, 'The pattern');
  await clip(ada, id, 'cut');
  await expect.poll(async () => (await statusOf(ada, id, made!.id))?.status, { timeout: PEER_TIMEOUT }).toBe('orphaned');
  await ada.page.keyboard.press('ControlOrMeta+z');
  await expect.poll(async () => (await statusOf(ada, id, made!.id))?.status, { timeout: PEER_TIMEOUT, message: 'the undo puts it back' }).toBe('anchored');

  // Cut, the emptied line deleted, and pasted under the last line: the comment follows the pasted picture, with its part.
  await selectPictures(ada, id, 'The pattern');
  const clipboard = await clip(ada, id, 'cut');
  expect(Object.keys(clipboard), 'the cut put the picture on the clipboard').toContain('application/x-lexical-editor');
  await expect(named(ada, id, 'The pattern'), 'the cut takes the original out').toHaveCount(1);
  await ada.page.keyboard.press('Backspace');
  await expect.poll(async () => (await statusOf(ada, id, made!.id))?.status, { timeout: PEER_TIMEOUT }).toBe('orphaned');
  await pasteAfter(ada, id, 'The last line.', clipboard);
  await expect(named(ada, id, 'The pattern')).toHaveCount(2);
  await expect.poll(async () => statusOf(ada, id, made!.id), { timeout: PEER_TIMEOUT, message: 'the comment follows the pasted picture, with its part' })
    .toMatchObject({ status: 'anchored', area: made!.area, picture: { src: 'assets/pattern.png' } });
  await expect(named(ada, id, 'The pattern').last().locator(`[data-comment-area="${made!.id}"]`), 'drawn on the pasted picture, not the copy').toHaveCount(1, { timeout: PEER_TIMEOUT });
  await expect(areas).toHaveCount(1);

  // A second paste of the same cut is a copy: the comment stays where it is.
  await pasteAfter(ada, id, 'The last line.', clipboard);
  await expect(named(ada, id, 'The pattern')).toHaveCount(3);
  await ada.page.waitForTimeout(1_000);
  await expect(areas, 'one part, on the first paste').toHaveCount(1);
  await expect(named(ada, id, 'The pattern').nth(1).locator(`[data-comment-area="${made!.id}"]`)).toHaveCount(0);
});

test('j15-picture-areas: a picture cut from one table cell and pasted in another keeps its comment @p:mean-1', async ({ actors, stack }) => {
  actors.solo('one person moves her own picture between cells');
  const table = ['A mood board.', '| Before | After |', '| --- | --- |', '| ![The pattern](assets/pattern.png) | Here |', '| Left | Right |', 'The last line.'];
  const { id, ada } = await board(actors, stack.baseUrl, undefined, [table[0], table.slice(1, 5).join('\n'), table[5]].join('\n\n'));
  const comment = await commentOn(ada, id, stack.baseUrl, 'assets/pattern.png', 'On the cell');
  await expect.poll(async () => (await statusOf(ada, id, comment))?.status, { timeout: PEER_TIMEOUT }).toBe('anchored');
  await selectPictures(ada, id, 'The pattern');
  const clipboard = await clip(ada, id, 'cut');
  await expect.poll(async () => (await statusOf(ada, id, comment))?.status, { timeout: PEER_TIMEOUT }).toBe('orphaned');
  await ui.body(ada, id).getByText('Right', { exact: true }).click();
  await ada.page.keyboard.press('End');
  await ui.body(ada, id).evaluate((element, entries) => {
    const data = new DataTransfer();
    for (const [type, value] of Object.entries(entries)) data.setData(type, value);
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, clipboard);
  await expect.poll(async () => (await statusOf(ada, id, comment))?.status, { timeout: PEER_TIMEOUT, message: 'it follows to the other cell' }).toBe('anchored');
  await expect(ui.body(ada, id).locator('td, th').filter({ hasText: 'Right' }).locator('img[alt="The pattern"]'), 'the picture is in the other cell').toHaveCount(1);
});

test('j15-picture-areas: a hundred commented pictures cut and pasted back all keep their comments, the same picture twice each its own @p:mean-1', async ({ actors, stack }) => {
  const photos = Array.from({ length: 98 }, (_, i) => `![Photo ${i}](assets/photo-${i}.png)`);
  const { id, ada } = await board(actors, stack.baseUrl, undefined, ['A large board.', '![Twin one](assets/pattern.png)', ...photos, '![Twin two](assets/pattern.png)', 'The last line.'].join('\n\n'));
  // Comments are made at most 60 a minute a person: Ben, a commenter, makes half of them.
  const ben = await peer(actors, ada, id, 'ben', 'commenter');
  // Only the twins' file is uploaded: the photos stand for pictures, and their files are not there.
  for (const actor of [ada, ben]) actor.expectHttp(404, /\/assets\/photo-\d+\.png$/);
  for (let i = 0; i < 98; i += 1) await commentOn(i < 48 ? ada : ben, id, stack.baseUrl, `assets/photo-${i}.png`, `On photo ${i}`);
  // The twins share a file: each gets its comment from its own bar.
  for (const twin of ['Twin one', 'Twin two']) {
    const block = named(ada, id, twin);
    await block.scrollIntoViewIfNeeded();
    await block.hover();
    await block.locator('[data-media-node-header] button:has([class*="lucide-sticky-note"])').click({ force: true });
    await block.locator('[data-picture-area-pick]').click();
    await send(ada, `On ${twin}`);
  }
  await expect.poll(async () => (await rows(ada, id)).filter((row) => row.status === 'anchored').length, { timeout: PEER_TIMEOUT }).toBe(100);
  await ui.body(ada, id).getByText('A large board.', { exact: true }).click();
  await ada.page.keyboard.press('ControlOrMeta+a');
  const clipboard = await clip(ada, id, 'cut');
  await expect.poll(async () => (await rows(ada, id)).filter((row) => row.status === 'orphaned').length, { timeout: PEER_TIMEOUT }).toBe(100);
  await ui.body(ada, id).evaluate((element, entries) => {
    const data = new DataTransfer();
    for (const [type, value] of Object.entries(entries)) data.setData(type, value);
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
  }, clipboard);
  await expect.poll(async () => (await rows(ada, id)).filter((row) => row.status === 'anchored').length, { timeout: 30_000, message: 'every comment follows, past one frame of follows' }).toBe(100);
  const twins = (await rows(ada, id)).filter((row) => row.text.startsWith('On Twin'));
  expect(twins.map((row) => [row.text, row.picture?.alt]).sort(), 'each twin keeps its own').toEqual([['On Twin one', 'Twin one'], ['On Twin two', 'Twin two']]);
});
