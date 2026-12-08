// Every invariant detector can fail (S-test §3.8): each fixture violates exactly one invariant and must be flagged
// by that invariant alone; the clean fixture yields no findings.
import type { Page } from '@playwright/test';
import type { Actor } from '../lib/actors.ts';
import { BODY_BINDING_ATTR } from '../lib/contract.ts';
import * as ui from '../lib/ui.ts';
import { expect, test } from './fixtures.ts';

const DOC = 'doc-a';
const TYPED = 'Quick fox, wörld… é!';

interface Case {
  fixture: string;
  invariant: number;
  variant?: string;
  act?: (page: Page) => Promise<unknown>;
  /** Type this many characters, wait 300 ms, then type the rest. */
  stallAfter?: number;
}

const CASES: Case[] = [
  { fixture: 'console-error', invariant: 1 },
  { fixture: 'pageerror', invariant: 1 },
  { fixture: 'http-error', invariant: 1 },
  { fixture: 'stale-build', invariant: 2 },
  { fixture: 'two-sockets', invariant: 3, act: (page) => page.waitForFunction(() => (window as unknown as { sockets: WebSocket[] }).sockets.every((s) => s.readyState === 1)) },
  { fixture: 'remount', invariant: 4, variant: 'with a generation bump', act: (page) => page.evaluate(() => (window as unknown as { remount: (o: object) => void }).remount({ bump: true })) },
  { fixture: 'remount', invariant: 4, variant: 'at the same generation', act: (page) => page.evaluate(() => (window as unknown as { remount: (o: object) => void }).remount({ bump: false })) },
  { fixture: 'floating', invariant: 5 },
  { fixture: 'marker-leak', invariant: 6 },
  { fixture: 'dropped-keystroke', invariant: 7 },
  { fixture: 'reordered', invariant: 7 },
  { fixture: 'duplicated', invariant: 7, act: (page) => page.evaluate(() => (window as unknown as { echo: () => void }).echo()) },
  // macOS WebKit stalls 0.7-1.0 s between two keys of a short string in most runs (T9.55): the duplicate must not depend on the pace of typing.
  { fixture: 'duplicated', invariant: 7, variant: 'when the typing stalls', stallAfter: 5, act: (page) => page.evaluate(() => (window as unknown as { echo: () => void }).echo()) },
  // A field still binding is waited for, never skipped: one that never binds fails, and so does a rebind that loses text.
  { fixture: 'stuck-unbound', invariant: 7, act: (page) => page.locator('html[data-unbound]').waitFor({ state: 'attached' }) },
  { fixture: 'rebind-loses-text', invariant: 7, act: (page) => page.locator('html[data-unbound]').waitFor({ state: 'attached' }) },
  { fixture: 'editable-unbound', invariant: 9 },
  { fixture: 'read-only-separator', invariant: 9 },
];

/** The same user path on every fixture: observe the editor, then type into the body (the title may be unbound). */
async function exercise(actor: Actor, stallAfter = 0): Promise<void> {
  await expect(ui.body(actor, DOC)).toHaveAttribute(BODY_BINDING_ATTR, 'live');
  await actor.observeEditor(DOC);
  if (!stallAfter) {
    await ui.typeBody(actor, DOC, TYPED);
    return;
  }
  // The pause is the input under test, a person stopping mid-word, not a wait for the page.
  await ui.body(actor, DOC).click();
  await actor.page.keyboard.press(ui.toEnd);
  await actor.page.keyboard.type(TYPED.slice(0, stallAfter));
  await actor.page.waitForTimeout(300);
  await actor.page.keyboard.type(TYPED.slice(stallAfter));
  actor.typed({ docId: DOC, field: 'body', text: TYPED, ordered: true });
}

test('the clean fixture yields no findings', async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/clean.html`, { label: 'clean' });
  await exercise(actor);
  expect(await ui.fieldText(actor, DOC, 'body')).toBe(`Hello${TYPED}`);
  expect(await actors.findings()).toEqual([]);
});

for (const c of CASES) {
  test(`${c.fixture}${c.variant ? ` ${c.variant}` : ''} is flagged by invariant ${c.invariant} alone`, async ({ actors, server }) => {
    const actor = await actors.anonymous(`${server.url}/${c.fixture}.html`, { label: c.fixture });
    await exercise(actor, c.stallAfter);
    await c.act?.(actor.page);
    const findings = await actors.findings();
    test.info().annotations.push({ type: 'findings', description: JSON.stringify(findings) });
    expect(findings.length, `invariant ${c.invariant} must flag ${c.fixture}`).toBeGreaterThan(0);
    expect(findings.filter((f) => f.invariant !== c.invariant), `only invariant ${c.invariant} may flag ${c.fixture}`).toEqual([]);
  });
}

// macOS WebKit can stall most of a second between two keys (T9.55h): the rebind must not depend on the pace of typing.
for (const [variant, stallAfter] of [['', 0], [' when the typing stalls', 5]] as const) {
  test(`invariant 7 waits for a rebinding field and then reads its text${variant}`, async ({ actors, server }) => {
    const actor = await actors.anonymous(`${server.url}/rebind-keeps-text.html`, { label: 'rebind' });
    await exercise(actor, stallAfter);
    await actor.page.evaluate(() => (window as unknown as { rebind: () => void }).rebind());
    await actor.page.locator('html[data-unbound]').waitFor({ state: 'attached' });
    expect(await actors.findings()).toEqual([]);
  });
}

test('a read-only body\'s tab, focused in its tablist, is not a finding (T3.B17)', async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/read-only-tab.html`, { label: 'read-only-tab' });
  await exercise(actor);
  await actor.page.locator('[data-body-binding="readonly"] [role="tab"][tabindex="0"]').focus();
  expect(await actor.page.evaluate(() => document.activeElement?.getAttribute('role'))).toBe('tab');
  expect(await actors.findings()).toEqual([]);
});

test('a declared 4xx is not a finding', async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/http-error.html`, { label: 'declared' });
  actor.expectHttp(404, '/missing');
  await exercise(actor);
  await expect.poll(() => actor.telemetry.http.length).toBe(1);
  expect(await actors.findings()).toEqual([]);
});

test("a stamp read that runs in a document still loading is no finding; that document's own load is read (invariant 2)", async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/clean.html`, { label: 'held' });
  await actor.telemetry.settle();
  // The read a load starts can run in the next document while it still parses: an invite page leaves for what it
  // shares as it loads (run 47751614473). Here the next document has its build meta and not yet its client stamp.
  await actor.page.goto(`${server.url}/held.html`, { waitUntil: 'commit' });
  await actor.telemetry.stamp(actor.page);
  server.release();
  const held = () => actor.telemetry.stamps.filter((s) => s.url.endsWith('/held.html')).map((s) => s.client);
  await expect.poll(held, "the held document's own load is read, with its client stamp").toContain('selftest:client0');
  expect(await actors.findings()).toEqual([]);
});

test('a navigation that commits just after the final read\'s load wait is read once its document loads (invariant 2)', async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/clean.html`, { label: 'held' });
  await actor.telemetry.settle();
  // The final read's load wait passes on the loaded page, then a navigation the leg started commits (an invite page
  // leaving for what it shares), so the read lands in the next document while it parses; that document then loads.
  const page = actor.page;
  const { waitForLoadState, evaluate } = page;
  const read = evaluate.bind(page) as (fn: unknown, arg?: unknown) => Promise<unknown>;
  page.waitForLoadState = async (state, options) => {
    page.waitForLoadState = waitForLoadState;
    await waitForLoadState.call(page, state, options);
    await page.goto(`${server.url}/held.html`, { waitUntil: 'commit' });
    page.evaluate = (async (fn: unknown, arg?: unknown) => {
      page.evaluate = evaluate;
      try {
        return await read(fn, arg);
      } finally {
        server.release();
      }
    }) as unknown as Page['evaluate'];
  };
  try {
    const findings = await actors.findings();
    test.info().annotations.push({ type: 'findings', description: JSON.stringify(findings) });
    expect(findings, 'the next document is read once it loads, and its stamps pass').toEqual([]);
    expect(actor.telemetry.stamps.filter((s) => s.url.endsWith('/held.html')).at(-1)?.client, 'with its client stamp').toBe('selftest:client0');
  } finally {
    page.waitForLoadState = waitForLoadState;
    page.evaluate = evaluate;
    server.release();
  }
});

test('a document still loading at the end, held past the final read\'s budget, is reported unchecked, not passed (invariant 2)', async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/clean.html`, { label: 'held' });
  await actor.telemetry.settle();
  await actor.page.goto(`${server.url}/held.html`, { waitUntil: 'commit' });
  try {
    const findings = await actors.findings();
    test.info().annotations.push({ type: 'findings', description: JSON.stringify(findings) });
    expect(findings.map((f) => f.invariant), 'invariant 2 alone flags the held document').toEqual([2]);
    expect(findings[0].detail, 'as unchecked').toMatch(/\/held\.html: still loading at the end, its build stamps are unchecked/);
  } finally {
    server.release();
  }
});

test('a declared reconnect allows a second socket once the first has closed', async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/clean.html`, { label: 'reconnect' });
  actor.expectReconnects(1, DOC);
  await actor.page.evaluate(async () => {
    const open = () => new Promise<WebSocket>((done) => {
      const socket = new WebSocket(`ws://${location.host}/parties/doc-d-o/doc-a`);
      socket.onopen = () => done(socket);
    });
    const first = await open();
    await new Promise((done) => { first.onclose = done; first.close(); });
    await open();
  });
  expect(await actors.findings()).toEqual([]);
});

test('checkpoints flag the DOM invariants mid-test', async ({ actors, server }) => {
  const actor = await actors.anonymous(`${server.url}/floating.html`, { label: 'checkpoint' });
  await ui.waitLive(actor, DOC);
  await expect(actors.checkpoint('mid-test')).rejects.toThrow(/invariant 5/);
});
