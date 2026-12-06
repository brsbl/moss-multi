// j01-formula-index (T9.92): a formula that uses a value from another note follows that note's changes. The workspace
// channel announces each change; the tab reads the changed note again and recomputes the open note's formulas, with no
// reload, no remount and nothing new on screen.
import type { APIResponse, Request, Route, WebSocketRoute } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import { INPUT_REFUSAL_ATTR, NOTICE_BAND_ATTR } from '../lib/contract.ts';
import { grantDoc } from '../lib/grants.ts';
import type { Principal } from '../lib/principals.ts';
import { expect, test, ui } from '../lib/test.ts';

const PEER_TIMEOUT = 10_000;
/**
 * A copy of the DocDO's TOUCH_INTERVAL_MS (`packages/sync/src/doc/projections.ts`, whose D1 types the e2e build does
 * not have): a change is announced at once, then at most this often with a trailing touch.
 */
const TOUCH_INTERVAL_MS = 5_000;
/** A note's last announcement trails its last change by up to TOUCH_INTERVAL_MS; then a peer's bound. */
const FOLLOW_TIMEOUT = TOUCH_INTERVAL_MS + PEER_TIMEOUT;

const PRICE = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const QTY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const TOTAL = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

const CONTENT = /^\/api\/docs\/([^/]+)\/content$/;

async function create(actor: Actor, baseUrl: string, title: string, markdown: string): Promise<string> {
  const result = await actor.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { title, markdown } });
  expect(result.status()).toBe(201);
  return ((await result.json()) as { doc: { id: string } }).doc.id;
}

const pill = (actor: Actor, id: string) => ui.body(actor, id).locator('[data-formula-node-key]').first();
const shown = async (actor: Actor, id: string) => (await pill(actor, id).innerText()).trim();
const reads = (value: string) => new RegExp(`(^|\\D)${value}($|\\D)`);
const popover = (actor: Actor) => actor.page.getByRole('dialog', { name: /^Edit (formula|variable)$/ });
const formulaInput = (actor: Actor) => popover(actor).getByLabel(/^(Formula expression|Variable value)$/);

/** The total as `actor` sees it, polled until it reads `value`. */
const total = (actor: Actor, id: string, value: string, message: string, timeout = FOLLOW_TIMEOUT) =>
  expect.poll(() => shown(actor, id), { message, timeout }).toMatch(reads(value));

/** Sets `price` to `value` in one edit through its popover, and waits until the DocDO acks it. */
async function setPrice(actor: Actor, id: string, value: string) {
  await pill(actor, id).click();
  await expect(formulaInput(actor)).toHaveJSProperty('readOnly', false, { timeout: PEER_TIMEOUT });
  await formulaInput(actor).press('ControlOrMeta+a');
  await actor.page.keyboard.type(value);
  await actor.page.keyboard.press('Enter');
  await expect(popover(actor)).toHaveCount(0);
  await expect.poll(() => shown(actor, id), { message: `${actor.label}: the price reads ${value}`, timeout: PEER_TIMEOUT }).toMatch(reads(value));
  await ui.waitAcked(actor, id, PEER_TIMEOUT);
}

/** Every `/api/docs/<id>/content` request of the page, and whether it has settled. */
function contentReads(actor: Actor) {
  const log: { id: string; request: Request; settled: boolean }[] = [];
  const idOf = (request: Request) => {
    const match = CONTENT.exec(new URL(request.url()).pathname);
    return match ? decodeURIComponent(match[1]) : null;
  };
  actor.page.on('request', (request) => {
    const id = idOf(request);
    if (id) log.push({ id, request, settled: false });
  });
  const settle = (request: Request) => {
    const entry = log.find((candidate) => candidate.request === request);
    if (entry) entry.settled = true;
  };
  actor.page.on('requestfinished', settle);
  actor.page.on('requestfailed', settle);
  return {
    mark: () => log.length,
    ids: (since = 0) => log.slice(since).map((entry) => entry.id),
    count: (id: string, since = 0) => log.slice(since).filter((entry) => entry.id === id).length,
    answered: (id: string, since = 0) => log.slice(since).filter((entry) => entry.id === id && entry.settled).length,
  };
}

/** Records in the page every call the bridge makes to moss's onDiskChange: [noteIds, contentNoteIds]. */
async function recordNamings(actor: Actor) {
  await actor.page.evaluate(() => {
    const w = window as unknown as {
      e2eNamings?: [string[], string[]][];
      electronAPI: { notes: { onDiskChange: (listener: (ids: string[], content: string[]) => void) => () => void } };
    };
    if (w.e2eNamings) return;
    const namings: [string[], string[]][] = [];
    w.e2eNamings = namings;
    w.electronAPI.notes.onDiskChange((ids, content) => namings.push([[...ids], [...(content ?? [])]]));
  });
}

const namings = (actor: Actor) => actor.page.evaluate(() => (window as unknown as { e2eNamings?: [string[], string[]][] }).e2eNamings ?? []);

/**
 * Waits until the tab has heard of a change to `id` since `mark` (the bridge called onDiskChange with it, after reading
 * its listing row), and says whether it also named the note's content then; both calls are made in one task.
 */
async function heard(actor: Actor, id: string, mark: number): Promise<boolean> {
  await expect.poll(async () => (await namings(actor)).slice(mark).some(([ids]) => ids.includes(id)),
    { message: `${actor.label}: the tab hears of the change`, timeout: FOLLOW_TIMEOUT }).toBe(true);
  return (await namings(actor)).slice(mark).some(([, content]) => content.includes(id));
}

const isListingOf = (url: string, id: string) => {
  const parsed = new URL(url);
  return parsed.pathname === '/api/workspace' && parsed.searchParams.getAll('ids').includes(id);
};

/**
 * "Prices" and "Totals", made by Ada; with `ben`, "Prices" is shared with Ben before she opens "Totals", whose total
 * reads 10 once the index has read "Prices".
 */
async function setup(actors: Actors, baseUrl: string, { ben = false, before }: { ben?: boolean; before?: (ada: Actor, prices: string) => Promise<void> } = {}) {
  const ada = await actors.session(await actors.principal('ada'));
  const prices = await create(ada, baseUrl, 'Prices', `Price {{5|5|id=${PRICE};name=price}} here.`);
  const totals = await create(ada, baseUrl, 'Totals', `Total {{@(price#${prices}#${PRICE})*2|0|id=${TOTAL}}} here.`);
  const benPrincipal = ben ? await actors.principal('ben') : null;
  if (benPrincipal) await grantDoc(ada, prices, benPrincipal);
  await before?.(ada, prices);
  await ada.goto(`/d/${totals}`);
  await ui.waitLive(ada, totals); await ada.observeEditor(totals);
  await recordNamings(ada);
  await total(ada, totals, '10', 'the index read the other note at load', PEER_TIMEOUT);
  return { ada, prices, totals, benPrincipal };
}

/** Ben, an editor of "Prices", with it open. */
async function open(actors: Actors, principal: Principal | null, id: string) {
  if (!principal) throw new Error('no principal');
  const actor = await actors.session(principal);
  await actor.goto(`/d/${id}`);
  await ui.waitLive(actor, id); await actor.observeEditor(id);
  return actor;
}

test("j01 formula index: a total follows another person's change to the value it uses", async ({ actors, stack }) => {
  const { ada, prices, totals, benPrincipal } = await setup(actors, stack.baseUrl, { ben: true });
  const ben = await open(actors, benPrincipal, prices);
  const contents = contentReads(ada);
  await setPrice(ben, prices, '7');
  await total(ada, totals, '14', "the total follows the other note's change");
  await setPrice(ben, prices, '8');
  await setPrice(ben, prices, '9');
  await total(ada, totals, '18', 'the total follows the last change');
  expect(contents.ids().filter((id) => id !== prices), "Ada's tab reads no other note's content").toEqual([]);
  await ui.expectNoRemount(ada, totals, 'after the changes');
});

test("j01 formula index: a total follows its owner's change made in another tab", async ({ actors, stack }) => {
  actors.solo('one person acts: Ada, in two tabs');
  const { ada, prices, totals } = await setup(actors, stack.baseUrl);
  const second = await actors.sameAs(ada);
  await second.goto(`/d/${prices}`);
  await ui.waitLive(second, prices); await second.observeEditor(prices);
  await setPrice(second, prices, '7');
  await total(ada, totals, '14', "the total follows the other note's change");
  await ui.expectNoRemount(ada, totals, 'after the change');
});

for (const back of ['at once', 'after the change is announced'] as const) {
  test(`j01 formula index: a total follows its owner's change made in the same tab, back ${back}`, async ({ actors, stack }) => {
    actors.solo('one person acts: Ada, in one tab');
    const { ada, prices, totals } = await setup(actors, stack.baseUrl);
    ada.expectReconnects(1, totals);
    await ui.openNote(ada, prices);
    const contents = contentReads(ada);
    if (back === 'at once') {
      await setPrice(ada, prices, '7');
    } else {
      const announced = ada.page.waitForResponse((response) => isListingOf(response.url(), prices), { timeout: FOLLOW_TIMEOUT });
      const mark = (await namings(ada)).length;
      await setPrice(ada, prices, '7');
      await announced;
      // Once the bridge has named the note, the read that naming asked for is answered before she goes back.
      if (await heard(ada, prices, mark)) {
        await expect.poll(() => contents.count(prices) > 0 && contents.answered(prices) === contents.count(prices),
          { message: 'her tab has read "Prices" again', timeout: FOLLOW_TIMEOUT }).toBe(true);
      }
    }
    const returned = contents.mark();
    await ui.openNote(ada, totals);
    await total(ada, totals, '14', 'the total follows her own change');
    if (back !== 'at once') expect(contents.count(prices, returned), '"Prices" is not read again on her return').toBe(0);
  });
}

test('j01 formula index: a formula renamed in another note is offered by its new name', async ({ actors, stack }) => {
  const { ada, prices, totals, benPrincipal } = await setup(actors, stack.baseUrl, { ben: true });
  const ben = await open(actors, benPrincipal, prices);
  await pill(ben, prices).click();
  await expect(formulaInput(ben)).toHaveJSProperty('readOnly', false, { timeout: PEER_TIMEOUT });
  await popover(ben).getByLabel('Formula name').fill('cost');
  await popover(ben).getByLabel('Formula name').press('Enter');
  await expect(popover(ben)).toHaveCount(0);
  await ui.waitAcked(ben, prices, PEER_TIMEOUT);
  await pill(ada, totals).click();
  await expect(formulaInput(ada)).toHaveJSProperty('readOnly', false, { timeout: PEER_TIMEOUT });
  const options = popover(ada).getByRole('option');
  // The names are offered as she types, from the index as it is then: each poll selects all and types "cos" again.
  await expect.poll(async () => {
    await formulaInput(ada).press('ControlOrMeta+a');
    await ada.page.keyboard.type('cos');
    return options.count();
  }, { message: 'the renamed formula is offered', timeout: FOLLOW_TIMEOUT }).toBe(1);
  await expect(options, 'by its new name').toContainText('cost');
  await expect(options, 'with its value').toContainText('5');
  // Escape closes the name list, then the popover, writing nothing.
  await ada.page.keyboard.press('Escape');
  await expect(options).toHaveCount(0);
  await ada.page.keyboard.press('Escape');
  await expect(popover(ada)).toHaveCount(0);
  await total(ada, totals, '10', 'the total still reads 10', PEER_TIMEOUT);
});

test('j01 formula index: a change made while the workspace channel was down is followed when it reconnects', async ({ actors, stack }) => {
  // Ada's workspace socket runs through a proxy that drops every server frame naming "Prices" while it is on.
  const proxy = { dropping: false, dropped: 0, page: null as WebSocketRoute | null, server: null as WebSocketRoute | null };
  const { ada, prices, totals, benPrincipal } = await setup(actors, stack.baseUrl, { ben: true, before: async (actor, id) => {
    await actor.page.routeWebSocket(/\/api\/workspace\/ws(?:\?|$)/, (page) => {
      const server = page.connectToServer();
      proxy.page = page;
      proxy.server = server;
      server.onMessage((message) => {
        if (proxy.dropping && String(message).includes(id)) {
          proxy.dropped += 1;
          return;
        }
        page.send(message);
      });
    });
  } });
  const ben = await open(actors, benPrincipal, prices);
  proxy.dropping = true;
  await setPrice(ben, prices, '7');
  await expect.poll(() => proxy.dropped, { message: 'the announcement of the change is dropped', timeout: FOLLOW_TIMEOUT }).toBeGreaterThan(0);
  expect(await shown(ada, totals), 'the total has not heard of it').toMatch(reads('10'));
  proxy.dropping = false;
  const { page, server } = proxy;
  await page?.close({ code: 1012, reason: 'dropped' });
  await server?.close();
  await total(ada, totals, '14', 'the change is followed after the reconnect');
});

test("j01 formula index: a change while the vault is still being read leaves every note's formulas in the index", async ({ actors, stack }) => {
  const ada = await actors.session(await actors.principal('ada'));
  const prices = await create(ada, stack.baseUrl, 'Prices', `Price {{5|5|id=${PRICE};name=price}} here.`);
  const quantities = await create(ada, stack.baseUrl, 'Quantities', `Quantity {{3|3|id=${QTY};name=qty}} here.`);
  const totals = await create(ada, stack.baseUrl, 'Totals',
    `Total {{@(price#${prices}#${PRICE})*@(qty#${quantities}#${QTY})|0|id=${TOTAL}}} here.`);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, prices, benPrincipal);
  // The first read of "Quantities" is held until the leg lets it through.
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let holding = true;
  let held = false;
  await ada.page.route((url) => CONTENT.exec(url.pathname)?.[1] === quantities, async (route: Route) => {
    if (!holding) return route.continue();
    holding = false;
    held = true;
    await released;
    await route.continue();
  });
  // Reads of "Prices" after the one that follows Ben's change wait until the end, so no later announcement of it (a
  // trailing touch) recomputes the total before the first read of the vault ends.
  let pricesReads = 0;
  let holdLater = true;
  const later: Route[] = [];
  await ada.page.route((url) => CONTENT.exec(url.pathname)?.[1] === prices, async (route: Route) => {
    pricesReads += 1;
    if (pricesReads <= 2 || !holdLater) return route.continue();
    later.push(route);
  });
  const contents = contentReads(ada);
  await ada.goto(`/d/${totals}`);
  await ui.waitLive(ada, totals); await ada.observeEditor(totals);
  await recordNamings(ada);
  await expect.poll(() => held, { message: 'the first read of "Quantities" is held', timeout: PEER_TIMEOUT }).toBe(true);
  await expect.poll(() => contents.answered(prices), { message: 'the first read of "Prices" is answered', timeout: PEER_TIMEOUT }).toBe(1);
  const ben = await open(actors, benPrincipal, prices);
  const mark = (await namings(ada)).length;
  await setPrice(ben, prices, '7');
  if (await heard(ada, prices, mark)) {
    await expect.poll(() => contents.answered(prices), { message: 'Ada\'s tab reads "Prices" a second time', timeout: FOLLOW_TIMEOUT }).toBeGreaterThanOrEqual(2);
  }
  release();
  await total(ada, totals, '21', "every note's formulas are in the index");
  holdLater = false;
  for (const route of later.splice(0)) await route.continue();
  await expect.poll(() => contents.answered(prices) === contents.count(prices), { message: 'the later reads are answered', timeout: PEER_TIMEOUT }).toBe(true);
});

test("j01 formula index: a change announced while that note's read is on the wire is followed", async ({ actors, stack }) => {
  const { ada, prices, totals, benPrincipal } = await setup(actors, stack.baseUrl, { ben: true });
  const ben = await open(actors, benPrincipal, prices);
  // The first read of "Prices" from here on is answered by the server and held back from the page; later reads pass.
  let holding = true;
  let held: { route: Route; response: APIResponse } | null = null;
  await ada.page.route((url) => CONTENT.exec(url.pathname)?.[1] === prices, async (route: Route) => {
    if (!holding) return route.continue();
    holding = false;
    held = { route, response: await route.fetch() };
  });
  const first = (await namings(ada)).length;
  await setPrice(ben, prices, '7');
  if (await heard(ada, prices, first)) {
    await expect.poll(() => held !== null, { message: "the read of Ben's change is held", timeout: FOLLOW_TIMEOUT }).toBe(true);
  }
  const second = (await namings(ada)).length;
  await setPrice(ben, prices, '9');
  await heard(ada, prices, second);
  holding = false;
  const answer = held as { route: Route; response: APIResponse } | null;
  await answer?.route.fulfill({ response: answer.response });
  await total(ada, totals, '18', 'the total follows the last change');
});

test('j01 formula index: an open note named as changed is not reloaded and keeps its typing', async ({ actors, stack }) => {
  const ada = await actors.session(await actors.principal('ada'));
  const prices = await create(ada, stack.baseUrl, 'Prices', `Price {{5|5|id=${PRICE};name=price}} here.`);
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, prices, benPrincipal);
  await ada.goto(`/d/${prices}`);
  await ui.waitLive(ada, prices); await ada.observeEditor(prices);
  await recordNamings(ada);
  const ben = await open(actors, benPrincipal, prices);
  const sentence = ' Ada keeps writing here.';
  await ui.body(ada, prices).click();
  await ada.page.keyboard.press(ui.toEnd);
  ada.typed({ docId: prices, field: 'body', text: sentence, ordered: true });
  let last = 0;
  await Promise.all([
    ada.page.keyboard.type(sentence, { delay: 60 }),
    (async () => {
      await setPrice(ben, prices, '7');
      last = (await namings(ada)).length;
      await setPrice(ben, prices, '9');
    })(),
  ]);
  await ui.waitAcked(ada, prices, PEER_TIMEOUT);
  // Her tab has heard of Ben's last change.
  await heard(ada, prices, last);
  await expect.poll(() => ui.fieldText(ben, prices, 'body'), { message: "Ben receives Ada's sentence", timeout: PEER_TIMEOUT }).toContain(sentence);
  const text = await ui.fieldText(ada, prices, 'body');
  expect(text.split(sentence).length - 1, 'her sentence is whole and once in the body').toBe(1);
  const beforeCaret = await ui.body(ada, prices).evaluate((root) => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) return null;
    const range = document.createRange();
    range.setStart(root, 0);
    const at = selection.getRangeAt(0);
    range.setEnd(at.endContainer, at.endOffset);
    return range.toString();
  });
  expect(beforeCaret, 'her caret stays after her sentence').toMatch(/Ada keeps writing here\.$/);
  await expect(ui.pane(ada, prices).locator(`[${NOTICE_BAND_ATTR}]`), 'no notice shows').toHaveText('');
  await expect(ada.page.locator(`[${INPUT_REFUSAL_ATTR}]`), 'no refusal shows').toHaveText('');
  await ui.expectNoRemount(ada, prices, 'after the changes');
});
