// j03-connection (T1.3; A§10.5, A§10.6): connection truth. A socket that stops delivering, whether black-holed by
// a routeWebSocket sever or stalled by a SIGSTOP of the whole stack, is caught by the client's own heartbeat (4408
// after 12 s of silence): the window's indicator and the notice in its bottom region say so within 14 s, its edits
// keep buffering, and on reconnect both windows converge byte for byte. A healthy idle socket shows nothing. A late
// first sync shows `retrying` and binds in place, and a 51st connection is terminal `conn-limit` with a Retry.
//
// Ada shares with Ben through the real Share dialog; the severed peer is a distinct principal.
import type { Locator, Response } from '@playwright/test';
import type { Actor, Actors } from '../lib/actors.ts';
import {
  APP_STATE_ATTR, BODY_BINDING_ATTR, CONNECTION_ATTR, CONNECTION_BANNER_ATTR, CONNECTION_CUE_ATTR, DOC_SOCKET_PATH, DOC_STATE_ATTR,
  FLOATING_TOOLBAR_ATTR, SYNC_UNACKED_ATTR, TERMINAL_REASON_ATTR, TOP_BAR_ATTR,
} from '../lib/contract.ts';
import { acceptInvite } from '../lib/grants.ts';
import { cookieHeader, holdDocSockets, openDocClient } from '../lib/doc-client.ts';
import { signIn, type Principal } from '../lib/principals.ts';
import { expect, test, ui } from '../lib/test.ts';
import { OUTDATED_ERROR, PROTOCOL_HEADER, PROTOCOL_PARAM } from '../../packages/protocol/src/client-protocol.ts';

const BOOT_TIMEOUT = 30_000;
const BIND_TIMEOUT = 15_000;
const ACK_TIMEOUT = 15_000;
const RECOVER_TIMEOUT = 30_000;
/** BUILDPLAN T1.3: a sever or a SIGSTOP shows the banner within 14 s (12 s of silence, then the 1 s check). */
const BANNER_BUDGET_MS = 14_000;
const HEARTBEAT_CLOSE = 4408;
const CONN_LIMIT_CLOSE = 4429;
const OUTDATED_CLOSE = 4426;
/**
 * A copy of the DocDO's TOUCH_INTERVAL_MS (`packages/sync/src/doc/projections.ts`, whose D1 types the e2e build does
 * not have): updated_at is stamped at most this often, so a note's last workspace push trails its last edit by up to it.
 */
const TOUCH_INTERVAL_MS = 5_000;

interface ConnEvent {
  kind: 'open' | 'close-call' | 'close' | 'connection' | 'banner' | 'cue' | 'unacked';
  url?: string;
  code?: number;
  value?: string;
  /** A cue's words when it changed. */
  text?: string;
  at: number;
}

/**
 * Init script: a timeline of the page's doc sockets (open, the page's own close() calls with their codes, close
 * events with theirs) and of every change to the connection indicators and banners. Sockets are recorded only when
 * the page's sockets are real (an unrouted window).
 */
function recordConnection({ path, connection, banner, cue, unacked, sockets }: {
  path: string; connection: string; banner: string; cue: string; unacked: string; sockets: boolean;
}): void {
  const log: ConnEvent[] = [];
  (window as unknown as { __j03: ConnEvent[] }).__j03 = log;
  if (sockets) {
    const Native = window.WebSocket;
    const listen = Native.prototype.addEventListener;
    class Recorded extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (!new URL(this.url).pathname.startsWith(path)) return;
        // The native method: a subclass's override must not see these listeners.
        listen.call(this, 'open', () => log.push({ kind: 'open', url: this.url, at: Date.now() }));
        listen.call(this, 'close', (event) => log.push({ kind: 'close', url: this.url, code: (event as CloseEvent).code, at: Date.now() }));
      }

      close(code?: number, reason?: string): void {
        if (new URL(this.url).pathname.startsWith(path)) log.push({ kind: 'close-call', url: this.url, code, at: Date.now() });
        super.close(code, reason);
      }
    }
    window.WebSocket = Recorded;
  }
  let connections = '';
  let banners = '';
  let cues = '';
  let unackeds = '';
  const scan = () => {
    const nowConnections = [...document.querySelectorAll(`[${connection}]`)].map((el) => el.getAttribute(connection)).join(',');
    const nowBanners = [...document.querySelectorAll(`[${banner}]`)].map((el) => el.getAttribute(banner)).join(',');
    const cueEls = [...document.querySelectorAll(`[${cue}]`)];
    const nowCues = cueEls.map((el) => el.getAttribute(cue)).join(',');
    const nowUnacked = [...document.querySelectorAll(`[${unacked}]`)].map((el) => el.getAttribute(unacked)).join(',');
    if (nowConnections !== connections) log.push({ kind: 'connection', value: (connections = nowConnections), at: Date.now() });
    if (nowBanners !== banners) log.push({ kind: 'banner', value: (banners = nowBanners), at: Date.now() });
    if (nowCues !== cues) log.push({ kind: 'cue', value: (cues = nowCues), text: cueEls.map((el) => el.textContent ?? '').join(','), at: Date.now() });
    if (nowUnacked !== unackeds) log.push({ kind: 'unacked', value: (unackeds = nowUnacked), at: Date.now() });
  };
  new MutationObserver(scan).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: [connection, banner, cue, unacked] });
}

const timeline = (actor: Actor): Promise<ConnEvent[]> => actor.page.evaluate(() => (window as unknown as { __j03?: ConnEvent[] }).__j03 ?? []);

/** A signed-in window for `principal` with the recorder installed, not navigated yet. */
async function windowFor(actors: Actors, principal: Principal, { label, severable = false }: { label: string; severable?: boolean }): Promise<Actor> {
  const actor = await actors.session(principal, { label, severable });
  await actor.context.addInitScript(recordConnection, {
    path: DOC_SOCKET_PATH, connection: CONNECTION_ATTR, banner: CONNECTION_BANNER_ATTR, cue: CONNECTION_CUE_ATTR, unacked: SYNC_UNACKED_ATTR, sockets: !severable,
  });
  return actor;
}

async function land(actor: Actor, path: string): Promise<void> {
  await actor.goto(path);
  await actor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached', timeout: BOOT_TIMEOUT });
}

/** The connection indicator in the pane's top bar. */
const indicator = (actor: Actor, docId: string): Locator => ui.pane(actor, docId).locator(`[${TOP_BAR_ATTR}] [${CONNECTION_ATTR}]`);
/** The connection notice, in the pane's bottom region (T9.40). */
const banner = (actor: Actor, docId: string): Locator => ui.pane(actor, docId).locator(`[${CONNECTION_BANNER_ATTR}]`);
/** Polls without waiting: the pane shows a visible notice of this kind now. */
const bannerShows = (actor: Actor, docId: string, kind: string) => (): Promise<boolean> =>
  ui.pane(actor, docId).locator(`[${CONNECTION_BANNER_ATTR}="${kind}"]`).isVisible();
/** The quiet pending-write cue, in the pane's bottom region (T9.40). */
const cue = (actor: Actor, docId: string): Locator => ui.pane(actor, docId).locator(`[${CONNECTION_CUE_ATTR}]`);

const bodyText = (actor: Actor, docId: string): Promise<string> => ui.fieldText(actor, docId, 'body');

interface Shared {
  owner: Principal;
  peer: Principal;
  ada: Actor;
  docId: string;
}

/** Ada creates the note and shares it with Ben as an editor. */
async function sharedNote(actors: Actors, opening: string): Promise<Shared> {
  const owner = await actors.principal('ada');
  const ada = await windowFor(actors, owner, { label: 'ada' });
  await land(ada, '/');
  const docId = await ui.newNote(ada);
  await ui.waitBodyLive(ada, docId);
  await ui.typeBody(ada, docId, opening);
  await ui.waitAcked(ada, docId, ACK_TIMEOUT);
  const peer = await actors.principal('ben');
  await ui.shareWith(ada, docId, peer, 'Can edit');
  await ada.page.keyboard.press('Escape');
  await acceptInvite(ada, { docId }, peer);
  return { owner, peer, ada, docId };
}

/** Ben's window on Ada's shared note. */
async function peerWindow(actors: Actors, { peer, docId }: Shared, severable = false): Promise<Actor> {
  const bea = await windowFor(actors, peer, { label: 'ben', severable });
  await land(bea, `/d/${docId}`);
  return bea;
}

const converged = async (windows: Actor[], docId: string): Promise<boolean> => {
  const texts = await Promise.all(windows.map((actor) => bodyText(actor, docId)));
  return texts.every((text) => text === texts[0]);
};

const OPENING_1 = 'Both windows see this before the blackout';
const LOST_ACK = ' then an edit whose ack went missing';
const OFFLINE_EDIT = ' plus words typed into the void';
const MEANWHILE = ' while the other window kept going';

test('j03-connection: a black-holed socket shows the banner within 14 s while the other window is unaffected, and the offline edits converge byte for byte @p:col-4 @evidence @tierA', async ({ actors, measure }) => {
  const shared = await sharedNote(actors, OPENING_1);
  const { ada, docId } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  const sever = bea.sever;
  if (!sever) throw new Error('the second window is not severable');
  await ui.waitBodyLive(bea, docId);
  expect(await bodyText(bea, docId)).toBe(OPENING_1);
  for (const actor of [ada, bea]) await expect.soft(indicator(actor, docId), `${actor.label}: the indicator says online`).toHaveAttribute(CONNECTION_ATTR, 'online');
  await bea.observeEditor(docId);

  // An edit lands and its ack is lost in flight: only a later ack can settle it.
  sever.loseAcks();
  await ui.typeBody(bea, docId, LOST_ACK);
  await expect.poll(() => sever.census().acksLost, { message: 'the DocDO acked the edit, and the ack was lost', timeout: ACK_TIMEOUT }).toBeGreaterThan(0);
  await expect(ui.pane(bea, docId), 'the edit is unacked').toHaveAttribute(SYNC_UNACKED_ATTR, '1');

  sever.blackhole();
  await measure.until('banner after a black-hole', bannerShows(bea, docId, 'offline'), { budgetMs: BANNER_BUDGET_MS, timeoutMs: 25_000 });
  await expect(indicator(bea, docId), 'the indicator says offline').toHaveAttribute(CONNECTION_ATTR, 'offline');
  await expect(banner(bea, docId), 'the banner is what shows it (T9.30)').toBeVisible();
  await expect(ui.pane(bea, docId)).toHaveAttribute(DOC_STATE_ATTR, 'offline');
  await expect(indicator(ada, docId), 'the other window is unaffected').toHaveAttribute(CONNECTION_ATTR, 'online');
  await expect(banner(ada, docId), 'the other window shows no banner').toHaveCount(0);

  // Edits keep buffering behind the banner, while the other window keeps landing its own.
  await ui.typeBody(bea, docId, OFFLINE_EDIT);
  await ui.typeBody(ada, docId, MEANWHILE);
  await ui.waitAcked(ada, docId, ACK_TIMEOUT);
  await expect(ui.pane(bea, docId), 'the offline edit waits in the window').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  await expect(ui.pane(bea, docId)).toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  await actors.checkpoint('black-hole-banner');
  await bea.page.setViewportSize({ width: 390, height: 844 });
  // Below 640 px the notes panel overlays the canvas and is put away while a note is open (deviation 11).
  await expect(bea.page.locator('[data-overlay-surface]'), 'the notes panel is out of the way').toHaveCount(0);
  await expect(banner(bea, docId)).toBeInViewport();
  await actors.checkpoint('black-hole-mobile');
  await bea.page.setViewportSize({ width: 1440, height: 1000 });
  await expect(bea.page.getByRole('button', { name: 'Hide notes panel', exact: true }), 'back at 1440 the notes panel sits beside the note').toBeVisible();
  // The first socket, its heartbeat reconnect into the black hole, and at most one more before the restore.
  bea.expectReconnects(2, docId);
  sever.restore();

  await expect(banner(bea, docId), 'the banner clears on reconnect').toHaveCount(0, { timeout: RECOVER_TIMEOUT });
  await expect(indicator(bea, docId)).toHaveAttribute(CONNECTION_ATTR, 'online');
  await ui.waitAcked(bea, docId, RECOVER_TIMEOUT);
  await expect.poll(() => converged([ada, bea], docId), { message: 'both windows converge', timeout: RECOVER_TIMEOUT }).toBe(true);
  for (const text of [OPENING_1, LOST_ACK, OFFLINE_EDIT, MEANWHILE]) expect(await bodyText(ada, docId), `the merged body holds "${text}"`).toContain(text);
  await ui.expectNoRemount(bea, docId, 'through the outage');
  expect(ada.telemetry.sockets.filter((s) => s.docId === docId), 'the other window kept its one socket').toHaveLength(1);

  await actors.reloadAll();
  for (const actor of [ada, bea]) await ui.waitBodyLive(actor, docId);
  expect(await converged([ada, bea], docId), 'the server kept every byte').toBe(true);
});

const OPENING_2 = 'Typed before the stack stopped';
const PAUSED_A = ' and Ada kept typing through the stall';
const PAUSED_B = ' and her other window did too';

// local-only: SIGSTOPs and resumes the whole stack.
test('j03-connection: with the stack stopped every window shows the banner within 14 s on its own 4408, before any close frame, and resumes losing nothing @local-only @p:col-4', async ({ actors, stack, measure }) => {
  test.setTimeout(180_000);
  const shared = await sharedNote(actors, OPENING_2);
  const { ada, docId } = shared;
  const bea = await peerWindow(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  const windows = [ada, bea];
  for (const actor of windows) await expect.soft(indicator(actor, docId), `${actor.label}: the indicator says online`).toHaveAttribute(CONNECTION_ATTR, 'online');
  const held = await Promise.all(
    windows.map(async (actor) => {
      const opened = (await timeline(actor)).filter((e) => e.kind === 'open' && e.url?.includes(docId));
      const url = opened[opened.length - 1]?.url;
      if (!url) throw new Error(`${actor.label}: the recorder saw no doc socket open`);
      return url;
    }),
  );
  // Each window: the stalled socket, then a reconnect that waits on the stopped stack.
  for (const actor of windows) actor.expectReconnects(2, docId);

  await stack.pause();
  try {
    await Promise.all(
      windows.map((actor) =>
        measure.until(`banner on ${actor.label} with the stack stopped`, bannerShows(actor, docId, 'offline'), { budgetMs: BANNER_BUDGET_MS, timeoutMs: 25_000 }),
      ),
    );
    await ui.typeBody(ada, docId, PAUSED_A);
    await ui.typeBody(bea, docId, PAUSED_B);
  } finally {
    await stack.resume();
  }

  for (const actor of windows) {
    await expect(banner(actor, docId), `${actor.label}: the banner clears after resume`).toHaveCount(0, { timeout: RECOVER_TIMEOUT });
    await expect(indicator(actor, docId)).toHaveAttribute(CONNECTION_ATTR, 'online');
    await ui.waitAcked(actor, docId, RECOVER_TIMEOUT);
  }
  await expect.poll(() => converged(windows, docId), { message: 'both windows converge', timeout: RECOVER_TIMEOUT }).toBe(true);
  for (const text of [OPENING_2, PAUSED_A, PAUSED_B]) expect(await bodyText(ada, docId)).toContain(text);

  // The heartbeat, not the server, ended each stalled socket.
  for (const [i, actor] of windows.entries()) {
    const log = (await timeline(actor)).filter((e) => e.url === held[i]);
    const call = log.find((e) => e.kind === 'close-call');
    expect(call?.code, `${actor.label}: the client closed its stalled socket with ${HEARTBEAT_CLOSE}`).toBe(HEARTBEAT_CLOSE);
    expect(log.filter((e) => e.kind === 'close' && e.at < (call?.at ?? Number.POSITIVE_INFINITY)), `${actor.label}: no close frame arrived before the ${HEARTBEAT_CLOSE}`).toEqual([]);
  }
});

const OPENING_3 = 'A quiet note left alone';

test('j03-connection: a healthy socket idle for 20 s shows no banner and opens no second socket @p:col-4', async ({ actors }) => {
  const shared = await sharedNote(actors, OPENING_3);
  const { ada, docId } = shared;
  const bea = await peerWindow(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  const windows = [ada, bea];
  for (const actor of windows) await expect(indicator(actor, docId)).toHaveAttribute(CONNECTION_ATTR, 'online');
  const marks = await Promise.all(windows.map(async (actor) => (await timeline(actor)).length));
  for (const actor of windows) {
    // The recorder's positive control: it saw this window's socket open and its indicator reach online.
    const before = await timeline(actor);
    expect(before.some((e) => e.kind === 'open'), `${actor.label}: the recorder sees socket opens`).toBe(true);
    expect(before.some((e) => e.kind === 'connection' && e.value === 'online'), `${actor.label}: the recorder sees the indicator`).toBe(true);
  }

  await ada.page.waitForTimeout(20_000);

  for (const [i, actor] of windows.entries()) {
    const since = (await timeline(actor)).slice(marks[i]);
    expect(since.filter((e) => e.kind === 'connection' || e.kind === 'banner'), `${actor.label}: the indicator stayed online and no banner showed`).toEqual([]);
    expect(since.filter((e) => e.kind === 'cue'), `${actor.label}: no pending cue showed`).toEqual([]);
    expect(since.filter((e) => ['open', 'close-call', 'close'].includes(e.kind)), `${actor.label}: no socket closed or opened`).toEqual([]);
    expect(ui.socketsFor(actor, docId).map((s) => s.closedAt), `${actor.label}: one doc socket, still open`).toEqual([null]);
    await expect(indicator(actor, docId)).toHaveAttribute(CONNECTION_ATTR, 'online');
  }
});

const OPENING_4 = 'Waiting on a slow first sync';
const FIRST_SYNC_HOLD_MS = 10_000;

test('j03-connection: a first sync held back 10 s shows retrying and still connecting, then binds in place with no remount @p:R10@1', async ({ actors }) => {
  const shared = await sharedNote(actors, OPENING_4);
  const { docId } = shared;
  const bea = await windowFor(actors, shared.peer, { label: 'ben', severable: true });
  await actors.requireDistinct(2);
  const sever = bea.sever;
  if (!sever) throw new Error('the second window is not severable');
  sever.blackhole();
  await land(bea, `/d/${docId}`);
  await expect.poll(() => ui.socketsFor(bea, docId).length, { message: 'the doc socket opens into the hold', timeout: BIND_TIMEOUT }).toBe(1);
  const openedAt = ui.socketsFor(bea, docId)[0].openedAt;

  await expect(ui.pane(bea, docId), 'the pane says its first sync is late').toHaveAttribute(DOC_STATE_ATTR, 'retrying', { timeout: FIRST_SYNC_HOLD_MS });
  await expect(banner(bea, docId)).toHaveAttribute(CONNECTION_BANNER_ATTR, 'retrying');
  await expect(banner(bea, docId), 'the banner says it is still connecting').toContainText(/still connecting/i);
  await expect(ui.body(bea, docId), 'the body stays closed until it binds').toHaveAttribute(BODY_BINDING_ATTR, 'unbound');
  await bea.observeEditor(docId);
  await actors.checkpoint('retrying');

  await bea.page.waitForTimeout(Math.max(0, openedAt + FIRST_SYNC_HOLD_MS - Date.now()));
  sever.restore();
  await ui.waitBodyLive(bea, docId, RECOVER_TIMEOUT);
  await expect(banner(bea, docId), 'the banner clears').toHaveCount(0);
  expect(await bodyText(bea, docId), 'the doc arrives in place').toBe(OPENING_4);
  await ui.expectNoRemount(bea, docId, 'from retrying to live');
  expect(ui.socketsFor(bea, docId), 'the same socket recovered').toHaveLength(1);
});

const OPENING_5 = 'Fifty clients already hold this note';

test('j03-connection: a 51st connection goes terminal conn-limit with a Retry that binds once a slot frees @p:tech-8 @evidence', async ({ actors, stack }) => {
  const shared = await sharedNote(actors, OPENING_5);
  const { docId } = shared;
  // Ada's window holds one connection; 49 protocol-level sockets fill the doc to its 50.
  const held = await holdDocSockets(stack.baseUrl, docId, cookieHeader(await signIn(stack.baseUrl, shared.owner)), 49);
  try {
    const bea = await peerWindow(actors, shared);
    await actors.requireDistinct(2);
    await expect(ui.pane(bea, docId), 'the 51st connection is terminal').toHaveAttribute(TERMINAL_REASON_ATTR, 'conn-limit', { timeout: BIND_TIMEOUT });
    await expect(ui.pane(bea, docId)).toHaveAttribute(DOC_STATE_ATTR, 'terminal');
    await expect(banner(bea, docId)).toHaveAttribute(CONNECTION_BANNER_ATTR, 'conn-limit');
    const retry = banner(bea, docId).getByRole('button', { name: 'Retry', exact: true });
    await expect(retry, 'the banner offers a retry').toBeVisible();
    const closes = (await timeline(bea)).filter((e) => e.kind === 'close');
    expect(closes.map((e) => e.code), 'the DocDO closed the socket 4429').toEqual([CONN_LIMIT_CLOSE]);
    await bea.observeEditor(docId);
    await bea.page.waitForTimeout(3_000);
    expect(ui.socketsFor(bea, docId), 'a terminal close is never retried on its own').toHaveLength(1);
    await actors.checkpoint('conn-limit');

    await held.close();
    expect(held.open()).toBe(0);
    // The refused socket, then the one Retry opens.
    bea.expectReconnects(1, docId);
    await retry.click();
    await ui.waitBodyLive(bea, docId);
    await expect(ui.pane(bea, docId), 'the terminal reason clears').not.toHaveAttribute(TERMINAL_REASON_ATTR, /./);
    await expect(banner(bea, docId)).toHaveCount(0);
    expect(await bodyText(bea, docId), 'the note arrives in place').toBe(OPENING_5);
    await ui.expectNoRemount(bea, docId, 'from conn-limit to live');
  } finally {
    await held.close();
  }
});


/**
 * Init script: this window runs a bundle from before the client protocol, whose doc sockets name none, until the
 * session flag says a newer bundle has been deployed. The flag survives the reload the banner offers.
 */
function olderBundle({ path, param, flag }: { path: string; param: string; flag: string }): void {
  if (sessionStorage.getItem(flag) === '1') return;
  const Current = window.WebSocket;
  window.WebSocket = class extends Current {
    constructor(url: string | URL, protocols?: string | string[]) {
      const target = new URL(url, location.href);
      if (target.pathname.startsWith(path)) target.searchParams.delete(param);
      super(target, protocols);
    }
  };
}

const OPENING_6 = 'Written before the server moved on';
const OUTDATED_TRY = ' typed into the old bundle';
const UPDATED_EDIT = ' and typed after the reload';
const NEW_BUNDLE_FLAG = 'j03-new-bundle';

test('j03-connection: a bundle older than the server\'s client protocol is closed 4426 with reload to update, writes nothing, and a reload on the new bundle binds @p:col-4 @evidence', async ({ actors, stack }) => {
  const shared = await sharedNote(actors, OPENING_6);
  const { docId } = shared;
  const bea = await windowFor(actors, shared.peer, { label: 'ben' });
  await bea.context.addInitScript(olderBundle, { path: DOC_SOCKET_PATH, param: PROTOCOL_PARAM, flag: NEW_BUNDLE_FLAG });
  await land(bea, `/d/${docId}`);
  await actors.requireDistinct(2);

  await expect(ui.pane(bea, docId), 'the older bundle is refused').toHaveAttribute(TERMINAL_REASON_ATTR, 'outdated', { timeout: BIND_TIMEOUT });
  await expect(ui.pane(bea, docId)).toHaveAttribute(DOC_STATE_ATTR, 'terminal');
  await expect(banner(bea, docId)).toHaveAttribute(CONNECTION_BANNER_ATTR, 'outdated');
  await expect(banner(bea, docId), 'the banner says to reload for the update').toContainText(/reload/i);
  const reload = banner(bea, docId).getByRole('button', { name: 'Reload', exact: true });
  await expect(reload).toBeVisible();
  const closes = (await timeline(bea)).filter((e) => e.kind === 'close');
  expect(closes.map((e) => e.code), 'the server closed the socket 4426').toEqual([OUTDATED_CLOSE]);
  await actors.checkpoint('outdated');

  // Nothing it types lands: the body stays inert and the note on the server is unchanged.
  await expect(ui.body(bea, docId)).not.toHaveAttribute(BODY_BINDING_ATTR, 'live');
  await ui.pane(bea, docId).click({ position: { x: 200, y: 200 } });
  await bea.page.keyboard.type(OUTDATED_TRY);
  await bea.page.waitForTimeout(3_000);
  expect(ui.socketsFor(bea, docId), 'the refusal is never retried on its own').toHaveLength(1);
  expect(await bodyText(shared.ada, docId), "Ada's note is untouched").toBe(OPENING_6);
  const reader = await openDocClient(stack.baseUrl, docId, cookieHeader(await signIn(stack.baseUrl, shared.owner)));
  try {
    await reader.synced;
    expect(reader.text(), 'the server holds only what the current bundle wrote').toBe(OPENING_6);
  } finally {
    reader.close();
  }

  // REST refuses a bundle that names an older protocol, with the same verdict.
  bea.expectHttp(426, `/api/docs/${docId}/access`);
  const rest = await bea.page.evaluate(async ({ url, header }) => {
    const response = await fetch(url, { headers: { [header]: '0' }, credentials: 'same-origin' });
    return { status: response.status, body: (await response.json()) as { error?: string } };
  }, { url: `/api/docs/${encodeURIComponent(docId)}/access`, header: PROTOCOL_HEADER });
  expect(rest.status).toBe(426);
  expect(rest.body.error).toBe(OUTDATED_ERROR);

  // The new bundle is deployed; the banner's Reload picks it up and the note binds and writes. With no unsynced
  // edits in the window, Reload loads at once without asking (the control for the next leg).
  await bea.page.evaluate((flag) => sessionStorage.setItem(flag, '1'), NEW_BUNDLE_FLAG);
  await Promise.all([bea.page.waitForEvent('load'), reload.click()]);
  await ui.waitBodyLive(bea, docId);
  await expect(ui.pane(bea, docId)).not.toHaveAttribute(TERMINAL_REASON_ATTR, /./);
  expect(await bodyText(bea, docId), 'the reloaded window has the note').toBe(OPENING_6);
  await ui.typeBody(bea, docId, UPDATED_EDIT);
  await ui.waitAcked(bea, docId, ACK_TIMEOUT);
  await expect.poll(() => bodyText(shared.ada, docId), { timeout: RECOVER_TIMEOUT }).toBe(`${OPENING_6}${UPDATED_EDIT}`);
});

const OUTDATED_OPENING = 'An update arrives mid-sentence';
const OUTDATED_UNSYNCED = ' typed before the update, never acked';

test('j03-connection: Reload on an outdated window that holds unsynced edits asks first, and Cancel keeps the window and its edits @p:col-4', async ({ actors }) => {
  const shared = await sharedNote(actors, OUTDATED_OPENING);
  const { docId } = shared;
  const ben = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(ben, docId);
  const sever = ben.sever;
  if (!sever) throw new Error('Ben must be severable');
  const dialogs: string[] = [];
  ben.page.on('dialog', (dialog) => { dialogs.push(dialog.type()); void dialog.dismiss(); });

  // The edit never reaches the server, so it is not a durability promise (invariant 7).
  sever.blackhole();
  const body = ui.body(ben, docId);
  await body.click();
  await body.press('End');
  await body.pressSequentially(OUTDATED_UNSYNCED);
  await expect(ui.pane(ben, docId), 'the edit is unacked').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  sever.reset(OUTDATED_CLOSE);
  sever.restore();
  await expect(ui.pane(ben, docId), 'the window is outdated').toHaveAttribute(TERMINAL_REASON_ATTR, 'outdated', { timeout: BIND_TIMEOUT });
  const reload = banner(ben, docId).getByRole('button', { name: 'Reload', exact: true });
  await ben.page.evaluate(() => { (window as unknown as { __j03Kept?: boolean }).__j03Kept = true; });

  await reload.click();
  const confirmation = ben.page.getByRole('alertdialog');
  await expect(confirmation, 'Reload asks before discarding unsynced edits').toBeVisible();
  await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(confirmation).toHaveCount(0);
  await ben.page.waitForTimeout(1_000);
  expect(await ben.page.evaluate(() => (window as unknown as { __j03Kept?: boolean }).__j03Kept), 'Cancel does not navigate').toBe(true);
  expect(await bodyText(ben, docId), 'the unsynced edit stays on screen').toContain(OUTDATED_UNSYNCED);
  await expect(ui.pane(ben, docId)).toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  expect(dialogs, 'and no browser prompt').toEqual([]);

  // Reload anyway discards them and loads the current bundle.
  await reload.click();
  await Promise.all([ben.page.waitForEvent('load'), confirmation.getByRole('button', { name: 'Reload anyway', exact: true }).click()]);
  await ui.waitBodyLive(ben, docId);
  expect(await bodyText(ben, docId)).toBe(OUTDATED_OPENING);
  expect(dialogs).toEqual([]);
});

test('j03-connection: an outdated bundle refused at its first access check shows Reload, and neither retries nor opens a socket @p:col-4', async ({ actors }) => {
  actors.solo('one window\'s access gate against stubbed answers; no second person takes part');
  const ada = await windowFor(actors, await actors.principal('ada'), { label: 'ada' });
  const docId = `outdated-${Date.now().toString(36)}`;
  const path = `/api/docs/${docId}`;
  const access = (url: URL) => url.pathname === path;
  let asks = 0;
  let error = 'other';
  ada.expectHttp(426, path);
  await ada.page.route(access, async (route) => {
    asks += 1;
    await route.fulfill({ status: 426, contentType: 'application/json', body: JSON.stringify({ error }) });
  });
  const docSockets = () => ada.telemetry.sockets.filter((socket) => socket.epoch === ada.telemetry.epoch);

  // Control: a 426 that is not client-outdated is transient, and the gate retries in place.
  await ada.goto(`/d/${docId}`);
  await expect.poll(() => asks, { message: 'an unrelated 426 is retried', timeout: BOOT_TIMEOUT }).toBeGreaterThanOrEqual(2);
  await expect(ada.page.getByRole('status')).toContainText(/can.t reach/i);

  error = OUTDATED_ERROR;
  asks = 0;
  await ada.goto(`/d/${docId}`);
  const reload = ada.page.getByRole('button', { name: 'Reload', exact: true });
  await expect(reload, 'the gate offers the update').toBeVisible({ timeout: BOOT_TIMEOUT });
  await expect(ada.page.getByText(/has been updated/i)).toBeVisible();
  // Past the 1 s and 2 s retries.
  await ada.page.waitForTimeout(4_000);
  expect(asks, 'the refusal is never retried').toBe(1);
  expect(docSockets(), 'no socket opens').toEqual([]);
  await actors.checkpoint('outdated-gate');

  // Reload loads the deployed bundle, which asks the server once more.
  await ada.page.unroute(access);
  ada.expectHttp(404, path);
  await Promise.all([ada.page.waitForEvent('load'), reload.click()]);
  await expect(reload).toHaveCount(0, { timeout: BOOT_TIMEOUT });
});

test('j03-connection: a refused write rebinds fresh and a deleted doc locks in place @p:col-4', async ({ actors }) => {
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  const sever = bea.sever;
  if (!sever) throw new Error('missing sever');
  // Intentionally rejected text is not registered as a durability promise. The caret is placed first and the text is
  // one input event: 12 s after its last frame the page closes a silent socket 4408 and reconnects, the likely third
  // socket open when a loaded WebKit runner clicked and typed key by key into the black hole (run 38041880099).
  const body = ui.body(bea, docId);
  await body.click();
  await body.press('End');
  // The last word on his clipboard, for the paste after the refusal.
  for (let i = 0; i < 'sentence'.length; i += 1) await body.press('Shift+ArrowLeft');
  await body.press('ControlOrMeta+c');
  await body.press('End');
  sever.blackhole();
  await bea.page.keyboard.insertText(' rejected change');
  await expect(body).toContainText('rejected change');
  bea.expectReconnects(1, docId);
  sever.reset(4409);
  sever.restore();
  await expect.poll(() => bodyText(bea, docId), { timeout: RECOVER_TIMEOUT }).toBe('The server keeps this sentence');
  await ui.waitBodyLive(bea, docId);
  await ui.expectNoRemount(bea, docId, 'refusal replaces the binding, not the editor');
  // No click: the closed body held no caret, so WebKit edited at the start of the emptied note (not durable text).
  for (const key of ['Delete', 'q', 'ControlOrMeta+v']) await bea.page.keyboard.press(key);
  expect(await bodyText(bea, docId), 'keys pressed after a refused write and no click change nothing in the note').toBe('The server keeps this sentence');
  await ui.typeBody(bea, docId, ' and writing works again');
  await ui.waitAcked(bea, docId, ACK_TIMEOUT);
  await expect.poll(() => bodyText(shared.ada, docId)).toBe('The server keeps this sentence and writing works again');
  // The note really goes to Trash (declared setup, as j05 does). A 4410 the proxy invents on a note the server still
  // has is undone by design at the note's next workspace push (A§8: the pane asks REST and reopens a live note), and
  // that push comes up to TOUCH_INTERVAL_MS after the last edit, so a faked one raced the end of the leg.
  const origin = new URL(shared.ada.page.url()).origin;
  const accessPath = `/api/docs/${encodeURIComponent(docId)}/access`;
  const accessAnswers: Promise<{ at: number; status: number; deleted: unknown }>[] = [];
  const onAccess = (response: Response) => {
    if (response.request().method() !== 'GET' || new URL(response.url()).pathname !== accessPath) return;
    const at = Date.now();
    const deleted = response.json().then((answer: { deleted?: unknown }) => answer?.deleted, () => undefined);
    accessAnswers.push(deleted.then((value) => ({ at, status: response.status(), deleted: value })));
  };
  bea.page.on('response', onAccess);
  for (const actor of [shared.ada, bea]) actor.expectHttp(404, `/api/docs/${docId}/backlinks`);
  expect((await shared.ada.context.request.delete(`${origin}/api/docs/${docId}`, { headers: { origin } })).status(), 'declared setup: the note goes to Trash').toBe(200);
  const locked = async (when: string) => {
    await expect(ui.pane(bea, docId), when).toHaveAttribute(TERMINAL_REASON_ATTR, 'deleted');
    await expect(body, when).toHaveAttribute(BODY_BINDING_ATTR, 'terminal');
    await expect(body, when).toHaveAttribute('contenteditable', 'false');
    await expect(body, `${when}: terminal content stays visible in place`).toBeVisible();
    await expect(body, when).toHaveText('The server keeps this sentence and writing works again');
    await expect(banner(bea, docId), when).toHaveAttribute(CONNECTION_BANNER_ATTR, 'deleted');
  };
  await locked('as the trash lands');
  const lockedAt = Date.now();
  // A window in which nothing may reopen: if a workspace push follows (a trailing stamp of Ben's last edit was still
  // pending as the trash landed), the pane asks REST again and must stay locked; invariant 3 counts the sockets.
  await bea.page.waitForTimeout(TOUCH_INTERVAL_MS + 1_000);
  await locked('after the window in which a workspace push may follow');
  bea.page.off('response', onAccess);
  // Not asserted (a run with no push after the lock is valid): tells a run whose second look saw the pane ask again.
  const afterLock = (await Promise.all(accessAnswers)).filter((answer) => answer.at >= lockedAt);
  test.info().annotations.push({
    type: 'access answers after the lock',
    description: JSON.stringify({ count: afterLock.length, answers: afterLock.map(({ status, deleted }) => ({ status, deleted })) }),
  });
  await ui.expectNoRemount(bea, docId, 'terminal state keeps the content in place');
});


test('j03-connection: closing Settings during sign-out keeps the confirmation reachable and the note visible @p:col-4', async ({ actors }) => {
  const shared = await sharedNote(actors, 'The note stays here during sign-out');
  const { ada, docId } = shared;
  const ben = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(ben, docId);
  await ben.observeEditor(docId);
  await ui.openSettings(ben);
  await ben.page.keyboard.press('Escape');
  ben.sever!.blackhole();
  await ui.typeBody(ben, docId, ' with pending edits');
  await expect(ui.pane(ben, docId)).toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  let requests = 0;
  await ben.page.route('**/api/auth/sign-out', async route => {
    requests += 1;
    await route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });
  await ui.signOutThroughSettings(ben);
  await ben.page.keyboard.press('Escape');
  await expect(ben.page.getByRole('dialog')).toBeHidden();
  await expect(ui.body(ben, docId)).toHaveAttribute('contenteditable', 'false');
  await expect.soft(ui.body(ben, docId), 'paused text is visible').toBeVisible();
  const confirmation = ben.page.getByRole('alertdialog');
  await expect(confirmation, 'confirmation survives closing Settings during the ack wait').toBeVisible({ timeout: 8000 });
  await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  expect(requests).toBe(0);
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(ui.body(ben, docId)).toHaveAttribute('contenteditable', 'true');
  await ui.typeBody(ben, docId, ' and more after cancelling');
  ben.expectReconnects(2, docId);
  ben.sever!.restore();
  await ui.waitAcked(ben, docId, RECOVER_TIMEOUT);
  await expect.poll(() => bodyText(ada, docId)).toBe('The note stays here during sign-out with pending edits and more after cancelling');
  await ui.expectNoRemount(ben, docId, 'closing Settings and cancelling sign-out');
});

test('j03-connection: failed sign-out preserves offline edits and cancelling unsynced sign-out keeps the session @p:col-4', async ({ actors }) => {
  const shared = await sharedNote(actors, 'Sign-out must preserve this note');
  const { ada, docId } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  // Load Settings while connected, then return to the editor.
  await ui.openSettings(bea);
  await bea.page.keyboard.press('Escape');
  const sever = bea.sever!;
  sever.blackhole();
  await ui.typeBody(bea, docId, ' buffered through a failed sign-out');
  await expect(ui.pane(bea, docId)).toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  let requests = 0;
  bea.expectHttp(409, '/api/auth/sign-out');
  await bea.page.route('**/api/auth/sign-out', async route => {
    requests += 1;
    await route.fulfill({ status: 409, contentType: 'application/json', body: '{}' });
  });
  await ui.signOutThroughSettings(bea);
  const confirmation = bea.page.getByRole('alertdialog');
  await expect(confirmation).toBeVisible({ timeout: 8000 });
  expect(requests).toBe(0);
  await expect(confirmation.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click();
  await bea.page.keyboard.press('Escape');
  await expect(ui.body(bea, docId)).toHaveAttribute('contenteditable', 'true');
  await ui.signOutThroughSettings(bea);
  await expect(confirmation).toBeVisible({ timeout: 8000 });
  await confirmation.getByRole('button', { name: 'Sign out anyway', exact: true }).click();
  await expect(bea.page.getByRole('alert')).toContainText('Couldn’t sign you out');
  expect(requests).toBe(1);
  await bea.page.keyboard.press('Escape');
  await expect(ui.pane(bea, docId)).not.toHaveAttribute(TERMINAL_REASON_ATTR, /./);
  await expect(ui.body(bea, docId)).toHaveAttribute('contenteditable', 'true');
  bea.expectReconnects(2, docId);
  sever.restore();
  await ui.waitAcked(bea, docId, RECOVER_TIMEOUT);
  await expect.poll(() => bodyText(ada, docId)).toBe('Sign-out must preserve this note buffered through a failed sign-out');
  await ui.expectNoRemount(bea, docId, 'failed sign-out');
});

test('j03-connection: a real Settings chunk load failure preserves the shell and offline edits @p:R10@1', async ({ actors }) => {
  const shared = await sharedNote(actors, 'A failed import leaves the editor here');
  const { ada, docId } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  let failures = 0;
  bea.expectHttp(404, /\/assets\/SettingsModal-.*\.js(?:\?.*)?$/);
  await bea.page.route('**/assets/SettingsModal-*.js*', async route => {
    failures += 1;
    await route.fulfill({ status: 404, contentType: 'text/javascript', body: '' });
  });
  bea.sever!.blackhole();
  await ui.typeBody(bea, docId, ' with an unsynced addition');
  await (await ui.openAppMenu(bea.page)).getByRole('menuitem', { name: 'Settings', exact: true }).click();
  await expect.poll(() => failures).toBeGreaterThan(0);
  await expect(bea.page.locator('[data-input-refusal]')).toContainText('could not load');
  await expect(bea.page.locator('[data-moss-app-shell]')).toBeVisible();
  await expect(ui.pane(bea, docId)).toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  await ui.typeBody(bea, docId, ' and more after the failure');
  bea.expectReconnects(2, docId);
  bea.sever!.restore();
  await ui.waitAcked(bea, docId, RECOVER_TIMEOUT);
  await expect.poll(() => bodyText(ada, docId)).toBe('A failed import leaves the editor here with an unsynced addition and more after the failure');
  await ui.expectNoRemount(bea, docId, 'a failed lazy import');
  await bea.page.unroute('**/assets/SettingsModal-*.js*');
  await expect(bea.page.getByRole('button', { name: 'Retry loading' })).toBeInViewport();
  await bea.page.getByRole('button', { name: 'Retry loading' }).click();
  await expect(bea.page.getByRole('dialog')).toBeVisible();
  await bea.page.keyboard.press('Escape');
  await ui.expectNoRemount(bea, docId, 'retrying the lazy import');
});

test('j03-connection: a healthy connection is published in the top bar for assistive tech and draws nothing @p:col-4', async ({ actors }) => {
  const { ada, docId, peer } = await sharedNote(actors, 'A quiet connection');
  await actors.open(peer);
  await actors.requireDistinct(2);
  for (const size of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    await ada.page.setViewportSize(size);
    await expect(indicator(ada, docId)).toHaveAttribute(CONNECTION_ATTR, 'online');
    await expect(indicator(ada, docId), 'a live status, not a control').toHaveAttribute('role', 'status');
    const box = await indicator(ada, docId).boundingBox();
    expect(box === null || box.width <= 1, `${size.width}: no Connected capsule (T9.30)`).toBe(true);
  }
});

const CUE_DELAY_MS = 2_000;
const CUE_SETTLE_MS = 1_000;
const HEALTHY = [' typed', ' and acked', ' well inside two seconds'];
const SLOW = ' and an edit whose ack never comes';

/** Whether two boxes overlap. */
const overlaps = (a: { x: number; y: number; width: number; height: number }, b: typeof a): boolean =>
  a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

test('j03-connection: a write waiting 2 s for its ack shows a quiet cue whose words clear at the ack and which leaves after 1 s idle; healthy typing shows nothing, and an outage floats in the bottom region without moving the note (T9.40) @p:col-4', async ({ actors }) => {
  actors.solo("the cue is about one window's own writes; no peer takes part");
  const owner = await actors.principal('ada');
  const ada = await windowFor(actors, owner, { label: 'ada', severable: true });
  const sever = ada.sever;
  if (!sever) throw new Error('the window is not severable');
  await land(ada, '/');
  const docId = await ui.newNote(ada);
  await ui.waitBodyLive(ada, docId);
  await ui.typeTitle(ada, docId, 'Quiet saving');

  // Healthy typing, each burst acked well under 2 s: the cue never shows.
  const mark = (await timeline(ada)).length;
  for (const words of HEALTHY) {
    await ui.typeBody(ada, docId, words);
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
  }
  await ada.page.waitForTimeout(CUE_DELAY_MS + 500);
  expect((await timeline(ada)).slice(mark).filter((e) => e.kind === 'cue'), 'healthy typing shows no cue').toEqual([]);
  await expect(cue(ada, docId)).toHaveCount(0);
  const titleBox = await ui.title(ada, docId).boundingBox();
  if (!titleBox) throw new Error('the title is not laid out');

  // The ack is lost: the write stays pending, and the cue shows only once it has waited 2 s.
  sever.loseAcks();
  const typedAt = await ada.page.evaluate(() => Date.now());
  await ui.typeBody(ada, docId, SLOW);
  await expect(cue(ada, docId), 'the cue shows while the write waits').toHaveAttribute(CONNECTION_CUE_ATTR, 'pending', { timeout: 10_000 });
  const shown = (await timeline(ada)).find((e) => e.kind === 'cue' && e.value === 'pending');
  expect((shown?.at ?? 0) - typedAt, 'not before the write has waited 2 s').toBeGreaterThanOrEqual(CUE_DELAY_MS);
  const anchor = cue(ada, docId).getByRole('button', { name: /saving/i });
  await expect(anchor, 'the cue says it is saving').toContainText('Saving…');
  const toolbar = ada.page.locator(`[${FLOATING_TOOLBAR_ATTR}][data-toolbar-note="${docId}"]`);
  if (await toolbar.isVisible()) {
    const [cueBox, barBox] = await Promise.all([cue(ada, docId).boundingBox(), toolbar.boundingBox()]);
    expect(cueBox && barBox && !overlaps(cueBox, barBox), 'the cue stands clear of the editing toolbar').toBe(true);
  }
  // The cue is a control: it opens the connection details, and stays while they are open.
  await anchor.click();
  const details = ada.page.getByRole('menu');
  await expect(details.getByText('Connection status', { exact: true })).toBeVisible();
  await expect(details.getByText('Saving changes…', { exact: true }), 'the details say a write is waiting').toBeVisible();
  await ada.page.keyboard.press('Escape');
  await expect(details).toHaveCount(0);

  // Acks flow again: the next write's ack covers the lost one, the cue's words go at once, and it leaves after 1 s idle.
  sever.restore();
  await ui.typeBody(ada, docId, '.');
  await ui.waitAcked(ada, docId, ACK_TIMEOUT);
  await expect(cue(ada, docId), 'the cue leaves once idle').toHaveCount(0, { timeout: CUE_SETTLE_MS + 4_000 });
  const events = (await timeline(ada)).filter((e) => e.kind === 'cue');
  const settled = events.map((e) => e.value).lastIndexOf('settled');
  expect(settled, 'the cue settled before it left').toBeGreaterThanOrEqual(0);
  expect(events[settled].text ?? '', 'no saving words once acked').not.toMatch(/sav/i);
  expect(events.slice(settled + 1).map((e) => e.value), 'then it left').toEqual(['']);
  expect(events[settled + 1].at - events[settled].at, 'after 1 s idle').toBeGreaterThanOrEqual(CUE_SETTLE_MS - 100);
  // Its words cleared at the ack: the pane's last write acked no later than the cue settled.
  const acked = (await timeline(ada)).filter((e) => e.kind === 'unacked' && e.value === '0' && e.at <= events[settled].at + 250).at(-1);
  expect(acked, 'the cue settled at the ack').toBeDefined();
  expect(events[settled].at - (acked?.at ?? 0), 'within a frame or two of it').toBeLessThan(500);

  // An outage needs no 2 s wait: its notice floats in the bottom region, clear of the toolbar, and the note stays put.
  sever.blackhole();
  await ui.typeBody(ada, docId, ' offline');
  await expect.poll(bannerShows(ada, docId, 'offline'), { message: 'the outage notice shows', timeout: 25_000 }).toBe(true);
  await expect(cue(ada, docId), 'the notice stands in for the cue').toHaveCount(0);
  const [paneBox, noticeBox, titleNow] = await Promise.all([ui.pane(ada, docId).boundingBox(), banner(ada, docId).boundingBox(), ui.title(ada, docId).boundingBox()]);
  if (!paneBox || !noticeBox || !titleNow) throw new Error('the pane is not laid out');
  expect(noticeBox.y + noticeBox.height, 'the notice sits in the bottom region').toBeGreaterThan(paneBox.y + paneBox.height - 160);
  expect(Math.abs(noticeBox.x + noticeBox.width / 2 - (paneBox.x + paneBox.width / 2)), 'centred in the pane').toBeLessThan(2);
  expect(titleNow.y, 'the note does not move').toBeCloseTo(titleBox.y, 0);
  if (await toolbar.isVisible()) {
    const barBox = await toolbar.boundingBox();
    expect(barBox && !overlaps(noticeBox, barBox), 'the notice stands clear of the editing toolbar').toBe(true);
  }
  await expect(banner(ada, docId), 'a live status').toHaveAttribute('role', 'status');

  ada.expectReconnects(2, docId);
  sever.restore();
  await expect(banner(ada, docId), 'the notice clears on reconnect').toHaveCount(0, { timeout: RECOVER_TIMEOUT });
  await ui.waitAcked(ada, docId, RECOVER_TIMEOUT);
  await expect(cue(ada, docId), 'nothing stays once all is saved').toHaveCount(0, { timeout: CUE_SETTLE_MS + 4_000 });
});

const UNSYNCED = ' then words only this window holds';
const PEER_MEANWHILE = ' while Ada keeps typing';

test('j03-connection: closing the tab while an edit is unacked asks first and keeps the window; once acked, a reload never asks @p:col-4', async ({ actors }) => {
  const shared = await sharedNote(actors, 'Edits kept in this window');
  const { ada, docId } = shared;
  const ben = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(ben, docId);
  await ben.observeEditor(docId);
  const sever = ben.sever;
  if (!sever) throw new Error('Ben must be severable');
  const dialogs: string[] = [];
  ben.page.on('dialog', (dialog) => { dialogs.push(dialog.type()); void dialog.dismiss(); });

  sever.blackhole();
  await ui.typeBody(ben, docId, UNSYNCED);
  await expect(ui.pane(ben, docId), 'the edit is unacked').toHaveAttribute(SYNC_UNACKED_ATTR, '1');
  await ui.typeBody(ada, docId, PEER_MEANWHILE);
  await ben.page.close({ runBeforeUnload: true });
  await expect.poll(() => dialogs, { message: 'closing the tab asks before discarding unsynced edits' }).toEqual(['beforeunload']);
  expect(ben.page.isClosed(), 'declining keeps the window open').toBe(false);
  expect(await bodyText(ben, docId)).toContain(UNSYNCED);

  ben.expectReconnects(2, docId);
  sever.restore();
  await ui.waitAcked(ben, docId, RECOVER_TIMEOUT);
  await expect.poll(() => converged([ada, ben], docId), { message: 'both windows converge', timeout: RECOVER_TIMEOUT }).toBe(true);
  await ui.expectNoRemount(ben, docId, 'declining to close');
  ben.observations.clear();
  await ben.page.reload();
  await ui.waitBodyLive(ben, docId);
  expect(dialogs, 'an acked window reloads without asking').toEqual(['beforeunload']);
  for (const text of [UNSYNCED, PEER_MEANWHILE]) expect(await bodyText(ben, docId), `the reloaded body holds "${text}"`).toContain(text);
});

// Measurement only (a throwaway branch, never merged): how long after a connection comes back the words typed during
// the outage reach the server and the other window, for outages of several lengths. Printed as OUTAGE lines.
test('j03-connection: x-storage outage probe', async ({ actors }) => {
  test.setTimeout(600_000);
  const shared = await sharedNote(actors, 'Outage probe');
  const { ada, docId } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  const sever = bea.sever;
  if (!sever) throw new Error('the second window is not severable');
  await ui.waitBodyLive(bea, docId);
  bea.expectReconnects(40, docId);
  for (const outage of [5_000, 20_000, 60_000, 120_000]) {
    const word = ` w${outage}`;
    sever.blackhole();
    await ui.typeBody(bea, docId, word);
    await bea.page.waitForTimeout(outage);
    const back = Date.now();
    sever.restore();
    await ui.waitAcked(bea, docId, 120_000);
    const acked = Date.now() - back;
    await expect.poll(() => bodyText(ada, docId), { timeout: 120_000 }).toContain(word.trim());
    const seen = Date.now() - back;
    console.log(`OUTAGE ${JSON.stringify({ outageMs: outage, ackedAfterBackMs: acked, seenByOtherAfterBackMs: seen })}`);
  }
});
