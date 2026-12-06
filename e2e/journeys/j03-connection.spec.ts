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

import * as P2Y from 'yjs';
import { prose } from '../lib/large-notes.ts';

// ---------------------------------------------------------------------------------------------------------------
// T9.58d probes, second round (throwaway; never merged). Each prints one `PROBE2-x {json}` line per execution.
// ---------------------------------------------------------------------------------------------------------------
const P2_NAMES = { body: BODY_BINDING_ATTR, title: 'data-title-binding', refusal: 'data-input-refusal', unacked: SYNC_UNACKED_ATTR, terminal: TERMINAL_REASON_ATTR };
const p2report = (name: string, data: unknown) => console.log(`${name} ${JSON.stringify(data)}`);
const P2_LOWER = ' abcdefghijklmnopqrstuvwxyz0123456789';
const P2_UPPER = ' ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/** Page side: every keydown and beforeinput with where the focus was and the body's state, every focus move, every state change. */
async function p2record(actor: Actor, docId: string): Promise<void> {
  await actor.page.evaluate(({ selector, names }) => {
    const w = window as unknown as { __p2?: unknown };
    if (w.__p2) return;
    const rec = { keys: [] as string[], inputs: [] as string[], focus: [] as string[], states: [] as string[] };
    w.__p2 = rec;
    const paneEl = () => document.querySelector(selector);
    const bodyEl = () => paneEl()?.querySelector(`[${names.body}]`) ?? null;
    const where = (el: Element | null): string => {
      if (!el) return 'none';
      if (el === document.body) return 'page';
      const body = bodyEl();
      if (body && body.contains(el)) return 'body';
      if (el.closest(`[${names.title}]`)) return 'title';
      const label = el.getAttribute('aria-label') ?? el.getAttribute('role') ?? '';
      return `${el.closest('[data-actions-panel-wrapper]') ? 'panel:' : ''}${el.tagName.toLowerCase()}[${label}]`;
    };
    const caret = (): number | null => {
      const body = bodyEl();
      const selection = window.getSelection();
      if (!body || !selection || selection.rangeCount === 0 || !body.contains(selection.anchorNode)) return null;
      const range = document.createRange();
      range.selectNodeContents(body);
      range.setEnd(selection.anchorNode as Node, selection.anchorOffset);
      return range.toString().length;
    };
    window.addEventListener('keydown', (event) => {
      const body = bodyEl();
      rec.keys.push(`${Date.now()}|${event.key}|${where(document.activeElement)}|${body?.getAttribute(names.body) ?? null}|${caret()}`);
    }, true);
    window.addEventListener('beforeinput', (event) => {
      rec.inputs.push(`${Date.now()}|${(event as InputEvent).data}|${where(event.target as Element)}`);
    }, true);
    window.addEventListener('focusin', (event) => rec.focus.push(`${Date.now()}|in|${where(event.target as Element)}`), true);
    window.addEventListener('focusout', (event) => rec.focus.push(`${Date.now()}|out|${where(event.target as Element)}`), true);
    let last = '';
    const scan = () => {
      const pane = paneEl();
      const body = bodyEl();
      const title = pane?.querySelector(`[${names.title}]`);
      const refusal = [...document.querySelectorAll(`[${names.refusal}]`)].map((el) => el.textContent?.trim()).filter(Boolean).join('|');
      const hidden = body ? getComputedStyle(body).visibility === 'hidden' || (body as HTMLElement).offsetParent === null : null;
      const line = `${body?.getAttribute(names.body)}/${body?.getAttribute('contenteditable')}/hidden=${hidden}/title=${title?.getAttribute(names.title)}/unacked=${pane?.getAttribute(names.unacked)}/terminal=${pane?.getAttribute(names.terminal)}/${refusal}`;
      if (line !== last) rec.states.push(`${Date.now()}|${(last = line)}`);
    };
    new MutationObserver(scan).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
    scan();
  }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, names: P2_NAMES });
}

/** The recorder's lines with their times relative to `zero`. */
async function p2recorded(actor: Actor, zero: number) {
  const rec = await actor.page.evaluate(() => (window as unknown as { __p2?: { keys: string[]; inputs: string[]; focus: string[]; states: string[] } }).__p2 ?? null);
  if (!rec) return null;
  const relative = (lines: string[]) => lines.map((line) => {
    const cut = line.indexOf('|');
    return `${Number(line.slice(0, cut)) - zero}${line.slice(cut)}`;
  });
  return { keys: relative(rec.keys), inputs: relative(rec.inputs), focus: relative(rec.focus), states: relative(rec.states) };
}

/** Where the keyboard is: the active element, the caret's place in the body's text, and in the title or a field. */
async function p2focus(actor: Actor, docId: string) {
  return actor.page.evaluate(({ selector, names }) => {
    const pane = document.querySelector(selector);
    const body = pane?.querySelector(`[${names.body}]`) ?? null;
    const title = pane?.querySelector(`[${names.title}]`) ?? null;
    const active = document.activeElement;
    const selection = window.getSelection();
    const offsetIn = (root: Element | null): number | null => {
      if (!root || !selection || selection.rangeCount === 0 || !root.contains(selection.anchorNode)) return null;
      const range = document.createRange();
      range.selectNodeContents(root);
      range.setEnd(selection.anchorNode as Node, selection.anchorOffset);
      return range.toString().length;
    };
    const where = !active ? 'none' : active === document.body ? 'page' : body && body.contains(active) ? 'body' : title && title.contains(active) ? 'title'
      : `${active.closest('[data-actions-panel-wrapper]') ? 'panel:' : ''}${active.tagName.toLowerCase()}[${active.getAttribute('aria-label') ?? active.getAttribute('role') ?? ''}]`;
    const field = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement ? { value: active.value, at: active.selectionStart } : null;
    return { where, hasFocus: document.hasFocus(), bodyCaret: offsetIn(body), titleCaret: offsetIn(title), field, bodyLength: body?.textContent?.length ?? null };
  }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, names: P2_NAMES });
}

/** The proxy's view of this window's doc sockets, where the sever keeps a log (m5 up). */
const p2sockets = (actor: Actor, zero: number): string[] => {
  const sever = actor.sever as unknown as { log?: () => { at: number; conn: number; kind: string; t?: string; side?: string; code?: number; reason?: string }[] } | null;
  return (sever?.log?.() ?? [])
    .filter((event) => event.kind === 'open' || event.kind === 'close' || event.kind === 'ctl' || event.t === 'write-refused')
    .map((event) => `${event.at - zero}:${event.kind === 'ctl' ? `ctl-${event.t}` : `#${event.conn + 1} ${event.kind}${event.kind === 'close' ? ` ${event.side} ${event.code}` : event.t === 'write-refused' ? ` write-refused ${event.reason}` : ''}`}`);
};

type P2Refusal = 'proxy' | 'guard';

function p2probeD(how: P2Refusal): void {
  test(`j03-connection: probe2-D-${how} typing key by key through a refused write, at 50 ms and at a person's pace @p:col-4`, async ({ actors }) => {
    const zero = Date.now();
    const shared = await sharedNote(actors, 'The server keeps this sentence');
    const { docId, ada } = shared;
    const bea = await peerWindow(actors, shared, true);
    await actors.requireDistinct(2);
    await ui.waitBodyLive(bea, docId);
    await bea.observeEditor(docId);
    bea.expectReconnects(8, docId);
    await p2record(bea, docId);
    const body = ui.body(bea, docId);
    const rounds: unknown[] = [];
    let error: string | undefined;
    try {
      for (const [delay, letters, refuseAfter] of [[50, P2_LOWER, 700], [150, P2_UPPER, 1_000]] as const) {
        await body.click();
        await body.press('End');
        const base = await bodyText(bea, docId);
        const startedAt = Date.now() - zero;
        const typing = bea.page.keyboard.type(letters, { delay });
        await bea.page.waitForTimeout(refuseAfter);
        const refusedAt = Date.now() - zero;
        p2refuse(bea, how);
        await typing;
        const typedUntil = Date.now() - zero;
        await ui.waitBodyLive(bea, docId);
        await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
        await bea.page.waitForTimeout(2_000);
        const text = await bodyText(bea, docId);
        const adaText = await bodyText(ada, docId);
        rounds.push({ delay, typed: letters.length, startedAt, refusedAt, typedUntil, base, text, same: adaText === text, ...(adaText === text ? {} : { adaText }), focus: await p2focus(bea, docId) });
      }
    } catch (caught) {
      error = (caught as Error).message.split('\n')[0];
    }
    p2report(`PROBE2-D-${how}`, { engine: test.info().project.name, rounds, error, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  });
}

function p2probeF(how: P2Refusal): void {
  test(`j03-connection: probe2-F-${how} where the keyboard is after a refused write, for a person who paused @p:col-4`, async ({ actors }) => {
    const zero = Date.now();
    const shared = await sharedNote(actors, 'The server keeps this sentence');
    const { docId, ada } = shared;
    const bea = await peerWindow(actors, shared, true);
    await actors.requireDistinct(2);
    await ui.waitBodyLive(bea, docId);
    await bea.observeEditor(docId);
    bea.expectReconnects(8, docId);
    await p2record(bea, docId);
    const body = ui.body(bea, docId);
    const out: Record<string, unknown> = {};
    try {
      await body.click();
      await body.press('End');
      await bea.page.keyboard.type(' abc', { delay: 40 });
      await ui.waitAcked(bea, docId, ACK_TIMEOUT);
      out.before = await p2focus(bea, docId);
      out.refusedAt = Date.now() - zero;
      p2refuse(bea, how);
      await expect(body).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
      await ui.waitBodyLive(bea, docId);
      await bea.page.waitForTimeout(500);
      out.rebound = await p2focus(bea, docId);
      out.typedAt = Date.now() - zero;
      await bea.page.keyboard.type('XYZ', { delay: 150 });
      await bea.page.waitForTimeout(1_500);
      out.paused = { text: await bodyText(bea, docId), ada: await bodyText(ada, docId), focus: await p2focus(bea, docId) };
      // The notice has gone (it shows 4 s); he types on, still without clicking.
      await bea.page.waitForTimeout(4_000);
      await bea.page.keyboard.type('QRS', { delay: 150 });
      await bea.page.waitForTimeout(1_500);
      out.later = { text: await bodyText(bea, docId), ada: await bodyText(ada, docId), focus: await p2focus(bea, docId) };
    } catch (caught) {
      out.error = (caught as Error).message.split('\n')[0];
    }
    p2report(`PROBE2-F-${how}`, { engine: test.info().project.name, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  });
}

/** A y-protocols sync update frame (message 0, step 2, then the length-prefixed update), as the provider sends one. */
function p2syncUpdate(update: Uint8Array): Buffer {
  const length: number[] = [];
  let n = update.byteLength;
  while (n > 0x7f) {
    length.push((n & 0x7f) | 0x80);
    n >>>= 7;
  }
  length.push(n);
  return Buffer.concat([Buffer.from([0, 2, ...length]), Buffer.from(update)]);
}

/** A frame that writes `comments`, which only the server may write: the DocDO refuses it `protected-type` and closes 4409. */
function p2guardFrame(): Buffer {
  const forged = new P2Y.Doc();
  forged.getMap('comments').set(`probe-${Date.now()}`, 'x');
  const update = P2Y.encodeStateAsUpdate(forged);
  forged.destroy();
  return p2syncUpdate(update);
}

function p2refuse(actor: Actor, how: P2Refusal): void {
  const sever = actor.sever;
  if (!sever) throw new Error('missing sever');
  if (how === 'proxy') {
    sever.reset(4409);
    sever.restore();
    return;
  }
  sever.inject(p2guardFrame());
}

p2probeD('proxy');
p2probeD('guard');
p2probeF('proxy');
p2probeF('guard');

const p2titles = async (actors: Actor[], docId: string) => Promise.all(actors.map(async (actor) => `${actor.label}: ${JSON.stringify(await ui.fieldText(actor, docId, 'title'))} / ${JSON.stringify(await bodyText(actor, docId))}`));

test('j03-connection: probe2-T-guard a write refused while he types in the title: where the keyboard is afterwards @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const out: Record<string, unknown> = {};
  try {
    const title = ui.title(bea, docId);
    await title.click();
    await bea.page.keyboard.press('End');
    await bea.page.keyboard.type('Plan', { delay: 60 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    out.before = { focus: await p2focus(bea, docId), shown: await p2titles([bea, ada], docId) };
    const typing = bea.page.keyboard.type(P2_UPPER, { delay: 150 });
    await bea.page.waitForTimeout(1_000);
    out.refusedAt = Date.now() - zero;
    p2refuse(bea, 'guard');
    await typing;
    out.typedUntil = Date.now() - zero;
    await ui.waitBodyLive(bea, docId);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await bea.page.waitForTimeout(2_000);
    out.through = { focus: await p2focus(bea, docId), shown: await p2titles([bea, ada], docId) };
    await bea.page.keyboard.type('xyz', { delay: 150 });
    await bea.page.waitForTimeout(1_500);
    out.paused = { focus: await p2focus(bea, docId), shown: await p2titles([bea, ada], docId) };
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
  }
  p2report('PROBE2-T-guard', { engine: test.info().project.name, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
});

const P2_PROPERTIES = (actor: Actor): Locator => actor.page.locator('[data-actions-panel-wrapper]');

test('j03-connection: probe2-P-guard a write refused while he types in a property field: where the keyboard is afterwards @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const out: Record<string, unknown> = {};
  const origin = new URL(ada.page.url()).origin;
  const served = async () => (await (await ada.context.request.get(`${origin}/api/docs/${docId}/content`)).text()).slice(0, 300);
  const panel = P2_PROPERTIES(bea);
  const header = panel.locator('section[aria-label="Frontmatter properties"]');
  const fields = async () => header.getByRole('textbox').evaluateAll((els) => els.map((el) => `${el.getAttribute('aria-label')}=${(el as HTMLInputElement).value}`)).catch(() => ['unreadable']);
  try {
    const show = bea.page.getByRole('button', { name: 'Show actions panel', exact: true });
    if (await show.isVisible()) await show.click();
    await panel.getByRole('tab', { name: 'Properties', exact: true }).click();
    const empty = panel.getByText('No properties yet', { exact: true });
    if (await empty.isVisible()) await panel.getByRole('button', { name: 'Add field' }).click();
    await header.getByRole('button', { name: 'Add field', exact: true }).click();
    await panel.getByRole('textbox', { name: 'New field name' }).fill('status');
    await panel.getByRole('textbox', { name: 'New field name' }).press('Enter');
    const fresh = panel.getByRole('textbox', { name: 'New field value' });
    await fresh.fill('draft');
    await fresh.press('Enter');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const box = header.getByRole('textbox', { name: 'status', exact: true });
    await expect(box).toHaveValue('draft', { timeout: 5_000 });
    await box.click();
    await bea.page.keyboard.press('End');
    out.before = { focus: await p2focus(bea, docId), fields: await fields(), served: await served() };
    const typing = bea.page.keyboard.type(P2_UPPER, { delay: 150 });
    await bea.page.waitForTimeout(1_000);
    out.refusedAt = Date.now() - zero;
    p2refuse(bea, 'guard');
    await typing;
    out.typedUntil = Date.now() - zero;
    await ui.waitBodyLive(bea, docId);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await bea.page.waitForTimeout(2_000);
    out.through = { focus: await p2focus(bea, docId), fields: await fields(), served: await served(), body: await bodyText(bea, docId) };
    await bea.page.keyboard.type('xyz', { delay: 150 });
    await bea.page.waitForTimeout(1_500);
    out.paused = { focus: await p2focus(bea, docId), fields: await fields(), served: await served(), body: await bodyText(bea, docId), adaBody: await bodyText(ada, docId) };
    // What a person does next: Enter or a click elsewhere commits the field.
    await bea.page.keyboard.press('Enter');
    await bea.page.waitForTimeout(1_500);
    out.committed = { focus: await p2focus(bea, docId), fields: await fields(), served: await served(), body: await bodyText(bea, docId) };
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
  }
  p2report('PROBE2-P-guard', { engine: test.info().project.name, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
});

/** protocol/limits TEXT_CHAR_CAP. */
const P2_TEXT_CHAR_CAP = 1_020_000;
const P2_FIRST = 'Typing line.';

test('j03-connection: probe2-cap a note at its text limit: the server refuses the next key; what a person who types on sees @p:col-4', async ({ actors, stack }) => {
  test.setTimeout(600_000);
  actors.solo('one person typing in her own note at its size limit');
  const zero = Date.now();
  const owner = await actors.principal('ada');
  const ada = await windowFor(actors, owner, { label: 'ada', severable: true });
  const out: Record<string, unknown> = {};
  let docId = '';
  // The first paragraph's text and the body's length, without shipping a megabyte per read.
  const head = async () => ada.page.evaluate(({ selector, names }) => {
    const body = document.querySelector(selector)?.querySelector(`[${names.body}]`);
    const first = body?.querySelector('p');
    return { first: first?.textContent ?? null, length: body?.textContent?.length ?? null, blocks: body?.childElementCount ?? null };
  }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, names: P2_NAMES });
  const refusals = () => (ada.sever?.log() ?? []).filter((event) => event.t === 'write-refused').length;
  const opens = () => (ada.sever?.log() ?? []).filter((event) => event.kind === 'open').length;
  try {
    const parts = [P2_FIRST];
    let total = P2_FIRST.length;
    for (let i = 0; total < P2_TEXT_CHAR_CAP - 600; i += 1) {
      const paragraph = prose(i, 280);
      parts.push(paragraph);
      total += paragraph.length;
    }
    const created = await ada.context.request.post('/api/docs', { headers: { origin: stack.baseUrl }, data: { title: 'At the limit', markdown: parts.join('\n\n') }, timeout: 120_000 });
    out.created = created.status();
    docId = ((await created.json()) as { doc: { id: string } }).doc.id;
    ada.expectReconnects(60, docId);
    out.importedAt = Date.now() - zero;
    await land(ada, `/d/${docId}`);
    await ui.waitBodyLive(ada, docId, 240_000);
    out.liveAt = Date.now() - zero;
    await p2record(ada, docId);
    const start = await head();
    out.start = { ...start, expected: total };
    const body = ui.body(ada, docId);
    const first = body.locator('p').first();
    await first.click();
    await ada.page.keyboard.press('End');
    // Up to 10 characters under the limit, in one input, saved.
    const room = P2_TEXT_CHAR_CAP - (start.length ?? total);
    if (room > 10) {
      await ada.page.keyboard.insertText('p'.repeat(room - 10));
      await ui.waitAcked(ada, docId, 60_000);
    }
    out.padded = { ...(await head()), refusals: refusals(), opens: opens() };
    (out.padded as { first: string | null }).first = (out.padded as { first: string | null }).first?.slice(-40) ?? null;

    // 1. She types on at a person's pace, 100 keys over 15 s, through the limit.
    const letters = Array.from({ length: 100 }, (_, i) => 'abcdefghijklmnopqrstuvwxyz0123456789'[i % 36]).join('');
    out.typingAt = Date.now() - zero;
    await ada.page.keyboard.type(letters, { delay: 150 });
    out.typedUntil = Date.now() - zero;
    await ui.waitBodyLive(ada, docId, 240_000);
    await ada.page.waitForTimeout(6_000);
    await ui.waitBodyLive(ada, docId, 240_000);
    const through = await head();
    out.through = { firstStart: through.first?.slice(0, 60), firstEnd: through.first?.slice(-60), length: through.length, refusals: refusals(), opens: opens(), focus: await p2focus(ada, docId) };

    // 2. She clicks back into her line, types until the limit refuses a key, waits for the note, and types three more keys.
    await first.click();
    await ada.page.keyboard.press('End');
    const seen = refusals();
    let tried = 0;
    for (; tried < 14 && refusals() === seen; tried += 1) {
      await ada.page.keyboard.type('0123456789ABCD'[tried]);
      await ada.page.waitForTimeout(1_200);
    }
    out.pausedAfterKeys = tried;
    out.refusedAt = Date.now() - zero;
    await ui.waitBodyLive(ada, docId, 240_000);
    await ada.page.waitForTimeout(500);
    out.rebound = { focus: await p2focus(ada, docId), refusals: refusals(), opens: opens() };
    out.xyzAt = Date.now() - zero;
    await ada.page.keyboard.type('XYZ', { delay: 150 });
    await ada.page.waitForTimeout(1_500);
    const soon = await head();
    out.soon = { firstStart: soon.first?.slice(0, 60), firstEnd: soon.first?.slice(-60), length: soon.length, refusals: refusals(), opens: opens(), focus: await p2focus(ada, docId) };
    await ui.waitBodyLive(ada, docId, 240_000);
    await ada.page.waitForTimeout(8_000);
    await ui.waitBodyLive(ada, docId, 240_000);
    const end = await head();
    const content = await ada.context.request.get(`/api/docs/${docId}/content`, { timeout: 120_000 });
    const text = await content.text();
    out.end = { firstStart: end.first?.slice(0, 60), firstEnd: end.first?.slice(-60), length: end.length, refusals: refusals(), opens: opens(), focus: await p2focus(ada, docId), servedStart: text.slice(0, 60), servedHasXYZ: /X|Y|Z/.test(text.slice(0, 2_000)) };
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
  }
  p2report('PROBE2-cap', { engine: test.info().project.name, ...out, recorded: await p2recorded(ada, zero).catch(() => null), sockets: p2sockets(ada, zero) });
});

test('j03-connection: probe2-K after a refused write the keyboard is back where he was typing, and no key typed after it is lost or lands elsewhere @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };
  try {
    // 1. He paused; a write is refused; he types on without clicking.
    await body.click();
    await body.press('End');
    await bea.page.keyboard.type(' abc', { delay: 40 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    p2refuse(bea, 'guard');
    await expect(body).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
    await ui.waitBodyLive(bea, docId);
    const back = await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('body').then(() => true, () => false);
    const rebound = await p2focus(bea, docId);
    out.rebound = rebound;
    check(back, `1: the focus after the rebind is on ${rebound.where}`);
    check(rebound.bodyCaret !== null && rebound.bodyCaret === rebound.bodyLength, `1: the caret is at ${rebound.bodyCaret} of ${rebound.bodyLength}`);
    await bea.page.keyboard.type('XYZ', { delay: 150 });
    const want = 'The server keeps this sentence abcXYZ';
    await expect.poll(() => bodyText(ada, docId), { timeout: 5_000 }).toBe(want).catch(() => undefined);
    out.paused = { text: await bodyText(bea, docId), ada: await bodyText(ada, docId) };
    check((out.paused as { text: string }).text === want, `1: his window reads ${JSON.stringify((out.paused as { text: string }).text)}`);
    check((out.paused as { ada: string }).ada === want, `1: the other window reads ${JSON.stringify((out.paused as { ada: string }).ada)}`);

    // 2. He never stops: at a person's pace through a refusal.
    await body.click();
    await body.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base = await bodyText(bea, docId);
    const typingAt = Date.now() - zero;
    const typing = bea.page.keyboard.type(P2_UPPER, { delay: 150 });
    await bea.page.waitForTimeout(1_000);
    p2refuse(bea, 'guard');
    await typing;
    await ui.waitBodyLive(bea, docId);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await expect.poll(async () => (await bodyText(ada, docId)) === (await bodyText(bea, docId)), { timeout: 5_000 }).toBe(true).catch(() => undefined);
    const text = await bodyText(bea, docId);
    const adaText = await bodyText(ada, docId);
    const recorded = await p2recorded(bea, zero);
    const closedAt = Number((recorded?.states ?? []).find((line) => Number(line.split('|')[0]) > typingAt && line.split('|')[1]?.startsWith('unbound'))?.split('|')[0] ?? NaN);
    const keys = (recorded?.keys ?? []).map((line) => line.split('|')).filter(([at, key]) => Number(at) > typingAt && P2_UPPER.includes(key ?? '~'));
    const tail = text.startsWith(base) ? text.slice(base.length) : null;
    let ordered = tail !== null;
    for (let i = 0, at = -1; tail !== null && i < tail.length; i += 1) {
      const next = P2_UPPER.indexOf(tail[i], at + 1);
      if (next < 0) ordered = false;
      at = next;
    }
    const before = keys.filter(([at]) => Number(at) <= closedAt).map(([, key]) => key);
    const after = keys.filter(([at]) => !(Number(at) <= closedAt)).map(([, key]) => key);
    const lostAfter = after.filter((key) => !(tail ?? '').includes(key));
    const lostBefore = before.filter((key) => !(tail ?? '').includes(key));
    out.through = { base, text, same: text === adaText, closedAt, typed: keys.length, typedBefore: before.length, lostBefore: lostBefore.join(''), typedAfter: after.length, lostAfter: lostAfter.join(''), ordered, focus: await p2focus(bea, docId) };
    check(tail !== null, `2: his words no longer follow what was there: ${JSON.stringify(text)}`);
    check(ordered, `2: the keys are out of order: ${JSON.stringify(tail)}`);
    check(lostAfter.length === 0, `2: typed after the refusal and not in the note: ${JSON.stringify(lostAfter.join(''))}`);
    check(text === adaText, `2: the other window reads ${JSON.stringify(adaText)}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  p2report('PROBE2-K', { engine: test.info().project.name, failures, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  expect(failures, 'the keyboard after a refused write').toEqual([]);
});

function p2probeE(delay: number, trashAfter: number): void {
  test(`j03-connection: probe2-E-${delay} keys typed as a real trash lands: does the locked window know which were saved @p:col-4`, async ({ actors }) => {
    const zero = Date.now();
    const shared = await sharedNote(actors, 'The server keeps this sentence');
    const { docId, ada } = shared;
    const bea = await peerWindow(actors, shared, true);
    await actors.requireDistinct(2);
    await ui.waitBodyLive(bea, docId);
    await bea.observeEditor(docId);
    bea.expectReconnects(6, docId);
    ada.expectReconnects(6, docId);
    for (const actor of [ada, bea]) actor.expectHttp(404, new RegExp(`/api/docs/${docId}`));
    await p2record(bea, docId);
    const out: Record<string, unknown> = {};
    try {
      const body = ui.body(bea, docId);
      await body.click();
      await body.press('End');
      const typing = bea.page.keyboard.type(' 0123456789', { delay });
      await bea.page.waitForTimeout(trashAfter);
      const origin = new URL(ada.page.url()).origin;
      out.trashAt = Date.now() - zero;
      const trashed = await ada.context.request.delete(`${origin}/api/docs/${docId}`, { headers: { origin } });
      out.trashStatus = trashed.status();
      out.terminalAt = await expect(ui.pane(bea, docId)).toHaveAttribute(TERMINAL_REASON_ATTR, 'deleted', { timeout: 5_000 }).then(() => Date.now() - zero, () => -1);
      await typing;
      await bea.page.waitForTimeout(1_500);
      const locked = await bea.page.evaluate(({ selector, names }) => {
        const pane = document.querySelector(selector);
        const bodyEl = pane?.querySelector(`[${names.body}]`);
        return { text: bodyEl?.textContent ?? null, unacked: pane?.getAttribute(names.unacked) ?? null, terminal: pane?.getAttribute(names.terminal) ?? null, banner: pane?.querySelector('[data-connection-banner]')?.textContent?.trim() ?? null };
      }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, names: P2_NAMES });
      const kept = await ada.context.request.get(`${origin}/api/trash/${docId}`);
      const markdown = ((await kept.json().catch(() => null)) as { markdown?: string } | null)?.markdown ?? null;
      const ahead = locked.text !== null && markdown !== null && locked.text.trim() !== markdown.trim();
      out.locked = locked;
      out.inTrash = { status: kept.status(), markdown };
      out.ahead = ahead;
      out.unsavedChars = markdown !== null && locked.text !== null ? locked.text.trim().length - markdown.trim().length : null;
      out.told = locked.unacked === '1';
      out.truthful = (locked.unacked === '1') === ahead;
    } catch (caught) {
      out.error = (caught as Error).message.split('\n')[0];
    }
    p2report(`PROBE2-E-${delay}`, { engine: test.info().project.name, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  });
}

p2probeE(60, 200);
p2probeE(150, 600);

const P2_SERVER_REFUSAL: P2Refusal = 'guard';

test('j03-connection: probe2-KT after a refused write the keyboard is back in the title where he was typing, and no key typed after it is lost @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await peerWindow(actors, shared, true);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };
  const titleOf = (actor: Actor) => ui.fieldText(actor, docId, 'title');
  try {
    const title = ui.title(bea, docId);
    await title.click();
    await bea.page.keyboard.press('End');
    await bea.page.keyboard.type('Plan', { delay: 60 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    // 1. He never stops: at a person's pace through a refusal.
    const typingAt = Date.now() - zero;
    const typing = bea.page.keyboard.type(P2_UPPER, { delay: 150 });
    await bea.page.waitForTimeout(1_000);
    p2refuse(bea, P2_SERVER_REFUSAL);
    await typing;
    await ui.waitBodyLive(bea, docId);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await expect.poll(async () => (await titleOf(ada)) === (await titleOf(bea)), { timeout: 5_000 }).toBe(true).catch(() => undefined);
    const text = await titleOf(bea);
    const adaText = await titleOf(ada);
    const recorded = await p2recorded(bea, zero);
    const closedAt = Number((recorded?.states ?? []).find((line) => Number(line.split('|')[0]) > typingAt && line.split('|')[1]?.startsWith('unbound'))?.split('|')[0] ?? NaN);
    const keys = (recorded?.keys ?? []).map((line) => line.split('|')).filter(([at, key]) => Number(at) > typingAt && P2_UPPER.includes(key ?? '~'));
    const tail = text.startsWith('Plan') ? text.slice(4) : null;
    let ordered = tail !== null;
    for (let i = 0, at = -1; tail !== null && i < tail.length; i += 1) {
      const next = P2_UPPER.indexOf(tail[i], at + 1);
      if (next < 0) ordered = false;
      at = next;
    }
    const before = keys.filter(([at]) => Number(at) <= closedAt).map(([, key]) => key);
    const after = keys.filter(([at]) => !(Number(at) <= closedAt)).map(([, key]) => key);
    const lostAfter = after.filter((key) => !(tail ?? '').includes(key));
    const lostBefore = before.filter((key) => !(tail ?? '').includes(key));
    const focus = await p2focus(bea, docId);
    const bodies = [await bodyText(bea, docId), await bodyText(ada, docId)];
    out.through = { text, same: text === adaText, closedAt, typed: keys.length, typedBefore: before.length, lostBefore: lostBefore.join(''), typedAfter: after.length, lostAfter: lostAfter.join(''), ordered, focus, bodies };
    check(tail !== null, `1: the title no longer starts with what was there: ${JSON.stringify(text)}`);
    check(ordered, `1: the keys are out of order: ${JSON.stringify(tail)}`);
    check(lostAfter.length === 0, `1: typed after the refusal and not in the title: ${JSON.stringify(lostAfter.join(''))}`);
    check(text === adaText, `1: the other window's title reads ${JSON.stringify(adaText)}`);
    check(focus.where === 'title', `1: the focus is on ${focus.where}`);
    check(bodies.every((body) => body === 'The server keeps this sentence'), `1: the body reads ${JSON.stringify(bodies)}`);

    // 2. He paused in the title; a write is refused; he types on without clicking.
    await title.click();
    await bea.page.keyboard.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base = await titleOf(bea);
    p2refuse(bea, P2_SERVER_REFUSAL);
    await expect(ui.body(bea, docId)).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
    await ui.waitBodyLive(bea, docId);
    const back = await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('title').then(() => true, () => false);
    const rebound = await p2focus(bea, docId);
    check(back, `2: the focus after the rebind is on ${rebound.where}`);
    await bea.page.keyboard.type('xyz', { delay: 150 });
    await expect.poll(() => titleOf(ada), { timeout: 5_000 }).toBe(`${base}xyz`).catch(() => undefined);
    out.paused = { base, rebound, text: await titleOf(bea), ada: await titleOf(ada), bodies: [await bodyText(bea, docId), await bodyText(ada, docId)] };
    check((out.paused as { text: string }).text === `${base}xyz`, `2: his title reads ${JSON.stringify((out.paused as { text: string }).text)}`);
    check((out.paused as { ada: string }).ada === `${base}xyz`, `2: the other window's title reads ${JSON.stringify((out.paused as { ada: string }).ada)}`);
    check((out.paused as { bodies: string[] }).bodies.every((body) => body === 'The server keeps this sentence'), `2: the body reads ${JSON.stringify((out.paused as { bodies: string[] }).bodies)}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  p2report('PROBE2-KT', { engine: test.info().project.name, failures, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  expect(failures, 'the keyboard in the title after a refused write').toEqual([]);
});

import { NAMES as P3_NAMES } from '../lib/contract.ts';
import { grantDoc as p3grant } from '../lib/grants.ts';
import { importNote as p3import, pastePlain as p3paste } from '../lib/paste.ts';
import { openIn as p3openIn, settled as p3settled, sharedNote as p3suggestNote } from '../lib/suggest.ts';
import type { Stack as P3Stack } from '../lib/stack.ts';

// ---------------------------------------------------------------------------------------------------------------
// T9.58d probes, third round (throwaway; never merged). Each prints one `PROBE3-x {json}` line per execution.
// The product switches are read by the candidate only: on a branch without it they change nothing.
// ---------------------------------------------------------------------------------------------------------------
type P3Flags = Partial<Record<'a' | 'caret' | 'hold' | 'r10' | 'capBack', boolean>>;
const P3_CARD = true;
const P3_REFUSAL: P2Refusal = 'guard';
const p3flags = (actor: Actor, flags: P3Flags) => actor.context.addInitScript((value) => {
  (window as unknown as { __x958?: unknown }).__x958 = value;
}, flags);
const p3report = (name: string, data: unknown) => console.log(`${name} ${JSON.stringify(data)}`);

/** Ben's severable window on the shared note, with the candidate's switches set before it loads. */
async function p3peer(actors: Actors, { peer, docId }: Shared, flags: P3Flags = {}): Promise<Actor> {
  const bea = await windowFor(actors, peer, { label: 'ben', severable: true });
  await p3flags(bea, flags);
  await land(bea, `/d/${docId}`);
  return bea;
}

/** The card that offers text back: its sentence and each payload's text, read through Show text. */
async function p3card(actor: Actor): Promise<{ sentence: string | null; texts: string[] }> {
  const cards = actor.page.locator(`[${P3_NAMES.suggestUnsaved}]`);
  if ((await cards.count()) === 0) return { sentence: null, texts: [] };
  const card = cards.first();
  for (let i = 0; i < 6; i += 1) {
    const show = card.getByRole('button', { name: 'Show text', exact: true });
    if ((await show.count()) === 0) break;
    await show.first().click();
  }
  const texts = await card.locator('pre').allTextContents();
  const sentence = ((await card.textContent()) ?? '').replace(/\s+/g, ' ').slice(0, 90);
  return { sentence, texts };
}

/** Dismisses every offered payload, so the next round starts with no card. */
async function p3dismiss(actor: Actor): Promise<void> {
  const cards = actor.page.locator(`[${P3_NAMES.suggestUnsaved}]`);
  for (let i = 0; i < 8 && (await cards.count()) > 0; i += 1) {
    const dismiss = cards.first().getByRole('button', { name: 'Dismiss', exact: true });
    if ((await dismiss.count()) === 0) break;
    await dismiss.first().click();
    await actor.page.waitForTimeout(50);
  }
}

/** Where the caret is: the focused part, the block holding the caret with the offset in it, the scroll, and whether the caret is on screen. */
async function p3place(actor: Actor, docId: string) {
  return actor.page.evaluate(({ selector, names }) => {
    const pane = document.querySelector(selector);
    const body = pane?.querySelector(`[${names.body}]`) ?? null;
    const title = pane?.querySelector(`[${names.title}]`) ?? null;
    const active = document.activeElement;
    const where = !active ? 'none' : active === document.body ? 'page' : body && body.contains(active) ? 'body' : title && title.contains(active) ? 'title' : active.tagName.toLowerCase();
    const selection = window.getSelection();
    const anchor = selection && selection.rangeCount > 0 ? selection.anchorNode : null;
    const inBody = !!anchor && !!body && body.contains(anchor);
    const inTitle = !!anchor && !!title && title.contains(anchor);
    let block: string | null = null;
    let offset: number | null = null;
    let visible: boolean | null = null;
    if (anchor && (inBody || inTitle)) {
      const start = anchor instanceof Element ? anchor : anchor.parentElement;
      const host = inTitle ? title : start?.closest('p, li, td, th, h1, h2, h3, h4, h5, h6, pre, blockquote') ?? body;
      if (host) {
        const range = document.createRange();
        range.selectNodeContents(host);
        range.setEnd(anchor, selection!.anchorOffset);
        offset = range.toString().length;
        block = (host.textContent ?? '').slice(0, 80);
      }
      const rects = selection!.getRangeAt(0).getClientRects();
      const rect = rects.length > 0 ? rects[0] : (start?.getBoundingClientRect() ?? null);
      visible = rect ? rect.top >= 0 && rect.bottom <= window.innerHeight : null;
    }
    let scroller: Element | null = body;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    return { where, selection: inBody ? 'body' : inTitle ? 'title' : anchor ? 'elsewhere' : 'none', block, offset, visible, scrollTop: scroller ? Math.round(scroller.scrollTop) : null };
  }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, names: P2_NAMES });
}


/** Puts the caret inside the first body text node holding `text`, at `offset`. */
async function p3caret(actor: Actor, docId: string, text: string, offset: number): Promise<void> {
  await ui.body(actor, docId).evaluate((root, { text, offset }) => {
    (root as HTMLElement).focus();
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const at = (node.textContent ?? '').indexOf(text);
      if (at < 0) continue;
      const range = document.createRange();
      range.setStart(node, at + offset);
      range.setEnd(node, at + offset);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
    throw new Error(`no body text "${text}"`);
  }, { text, offset });
  await actor.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

/** The body as lines, one per block, list item or table row. */
const p3lines = (actor: Actor, docId: string): Promise<string[]> =>
  ui.body(actor, docId).evaluate((el) => ((el as HTMLElement).innerText ?? '').split('\n').map((line) => line.replace(/\t/g, ' | ').trim()).filter(Boolean));

interface P3Account { closedAt: number[]; old: string; held: string; fresh: string; keys: number }

/** The keys of one typing run after `typingAt`, by where the keyboard was when each was pressed. */
function p3account(recorded: Awaited<ReturnType<typeof p2recorded>>, typingAt: number, letters: string): P3Account {
  const closedAt = (recorded?.states ?? []).map((line) => line.split('|')).filter(([at, state]) => Number(at) > typingAt && (state ?? '').startsWith('unbound')).map(([at]) => Number(at));
  const keys = (recorded?.keys ?? []).map((line) => line.split('|')).filter(([at, key]) => Number(at) > typingAt && (key ?? '').length === 1 && letters.includes(key ?? '~'));
  const first = closedAt[0] ?? Infinity;
  let old = '';
  let held = '';
  let fresh = '';
  for (const [at, key, where, state] of keys) {
    if ((where !== 'body' && where !== 'title') || state === 'unbound') held += key;
    else if (Number(at) <= first && state !== 'unbound') old += key;
    else fresh += key;
  }
  return { closedAt, old, held, fresh, keys: keys.length };
}

/** Whether `part` is `whole` with letters left out, in order. */
function p3ordered(part: string, whole: string): boolean {
  let at = -1;
  for (const letter of part) {
    at = whole.indexOf(letter, at + 1);
    if (at < 0) return false;
  }
  return true;
}

/**
 * The rule every typing run is held to: each key typed is in the note where he typed it, in order, or is offered back
 * in the card; none is in both, none is anywhere else, and no key typed while the note was closed is in the note.
 */
function p3rule(tail: string | null, cardText: string, account: P3Account, letters: string, card: boolean): string[] {
  const failures: string[] = [];
  if (tail === null) return ['his words no longer follow what was there'];
  const typed = account.old + account.held + account.fresh;
  if (!p3ordered(tail, letters)) failures.push(`the keys in the note are out of order: ${JSON.stringify(tail)}`);
  const typedBack = [...account.held].filter((key) => tail.includes(key)).join('');
  if (typedBack) failures.push(`typed while the note was closed and typed back into it: ${JSON.stringify(typedBack)}`);
  const doubled = [...tail].filter((key) => cardText.includes(key)).join('');
  if (doubled) failures.push(`in the note and in the card: ${JSON.stringify(doubled)}`);
  const missing = [...typed].filter((key) => !tail.includes(key) && !cardText.includes(key)).join('');
  if (card && missing) failures.push(`typed and neither in the note nor offered back: ${JSON.stringify(missing)}`);
  if (!card) {
    const lostLive = [...account.fresh].filter((key) => !tail.includes(key)).join('');
    if (account.closedAt.length < 2 && lostLive) failures.push(`typed after the caret was back and not in the note: ${JSON.stringify(lostLive)}`);
  }
  const strange = [...tail].filter((key) => !typed.includes(key)).join('');
  if (strange) failures.push(`in the note and never typed: ${JSON.stringify(strange)}`);
  return failures;
}

test('j03-connection: probe3-K after a refused write the caret is back where he was typing, and a key typed while the note was closed is offered back, never typed back @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };
  try {
    // 1. He paused; a write is refused; he types on without clicking.
    await body.click();
    await body.press('End');
    await bea.page.keyboard.type(' abc', { delay: 40 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    p2refuse(bea, P3_REFUSAL);
    await expect(body).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
    await ui.waitBodyLive(bea, docId);
    const back = await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('body').then(() => true, () => false);
    const rebound = await p2focus(bea, docId);
    out.rebound = rebound;
    out.place = await p3place(bea, docId);
    check(back, `1: the focus after the rebind is on ${rebound.where}`);
    check(rebound.bodyCaret !== null && rebound.bodyCaret === rebound.bodyLength, `1: the caret is at ${rebound.bodyCaret} of ${rebound.bodyLength}`);
    await bea.page.keyboard.type('XYZ', { delay: 150 });
    const want = 'The server keeps this sentence abcXYZ';
    await expect.poll(() => bodyText(ada, docId), { timeout: 5_000 }).toBe(want).catch(() => undefined);
    out.paused = { text: await bodyText(bea, docId), ada: await bodyText(ada, docId), card: P3_CARD ? await p3card(bea) : null };
    check((out.paused as { text: string }).text === want, `1: his window reads ${JSON.stringify((out.paused as { text: string }).text)}`);
    check((out.paused as { ada: string }).ada === want, `1: the other window reads ${JSON.stringify((out.paused as { ada: string }).ada)}`);
    check(!P3_CARD || (out.paused as { card: { texts: string[] } }).card.texts.length === 0, '1: a card offers text back though nothing was unsaved');

    // 2. He never stops: at a person's pace through a refusal.
    await body.click();
    await body.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base = await bodyText(bea, docId);
    const typingAt = Date.now() - zero;
    const typing = bea.page.keyboard.type(P2_UPPER, { delay: 150 });
    await bea.page.waitForTimeout(1_000);
    p2refuse(bea, P3_REFUSAL);
    await typing;
    await ui.waitBodyLive(bea, docId);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await expect.poll(async () => (await bodyText(ada, docId)) === (await bodyText(bea, docId)), { timeout: 5_000 }).toBe(true).catch(() => undefined);
    const focus = await p2focus(bea, docId);
    const text = await bodyText(bea, docId);
    const adaText = await bodyText(ada, docId);
    const recorded = await p2recorded(bea, zero);
    const account = p3account(recorded, typingAt, P2_UPPER);
    const card = P3_CARD ? await p3card(bea) : { sentence: null, texts: [] };
    const tail = text.startsWith(base) ? text.slice(base.length) : null;
    out.through = { base, text, same: text === adaText, account, card, focus };
    for (const failure of p3rule(tail, card.texts.join(''), account, P2_UPPER, P3_CARD)) check(false, `2: ${failure}`);
    check(text === adaText, `2: the other window reads ${JSON.stringify(adaText)}`);
    check(focus.where === 'body', `2: the focus is on ${focus.where}`);
    check(account.fresh.length > 0, '2: no key was typed after the caret was back');
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  p3report('PROBE3-K', { engine: test.info().project.name, failures, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  expect(failures, 'the keyboard after a refused write').toEqual([]);
});

test('j03-connection: probe3-KT after a refused write the caret is back in the title where he was typing, and a key typed while it was closed is offered back, never typed back @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };
  const titleOf = (actor: Actor) => ui.fieldText(actor, docId, 'title');
  try {
    const title = ui.title(bea, docId);
    await title.click();
    await bea.page.keyboard.press('End');
    await bea.page.keyboard.type('Plan', { delay: 60 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    // 1. He never stops: at a person's pace through a refusal.
    const typingAt = Date.now() - zero;
    const typing = bea.page.keyboard.type(P2_UPPER, { delay: 150 });
    await bea.page.waitForTimeout(1_000);
    p2refuse(bea, P3_REFUSAL);
    await typing;
    await ui.waitBodyLive(bea, docId);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await expect.poll(async () => (await titleOf(ada)) === (await titleOf(bea)), { timeout: 5_000 }).toBe(true).catch(() => undefined);
    const text = await titleOf(bea);
    const adaText = await titleOf(ada);
    const focus = await p2focus(bea, docId);
    const account = p3account(await p2recorded(bea, zero), typingAt, P2_UPPER);
    const card = P3_CARD ? await p3card(bea) : { sentence: null, texts: [] };
    const bodies = [await bodyText(bea, docId), await bodyText(ada, docId)];
    const tail = text.startsWith('Plan') ? text.slice(4) : null;
    out.through = { text, same: text === adaText, account, card, focus, bodies };
    for (const failure of p3rule(tail, card.texts.join(''), account, P2_UPPER, P3_CARD)) check(false, `1: ${failure}`);
    check(text === adaText, `1: the other window's title reads ${JSON.stringify(adaText)}`);
    check(focus.where === 'title', `1: the focus is on ${focus.where}`);
    check(bodies.every((each) => each === 'The server keeps this sentence'), `1: the body reads ${JSON.stringify(bodies)}`);
    if (P3_CARD) await p3dismiss(bea);

    // 2. He paused in the title; a write is refused; he types on without clicking.
    await title.click();
    await bea.page.keyboard.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base = await titleOf(bea);
    p2refuse(bea, P3_REFUSAL);
    await expect(ui.body(bea, docId)).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
    await ui.waitBodyLive(bea, docId);
    const back = await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('title').then(() => true, () => false);
    const rebound = await p2focus(bea, docId);
    check(back, `2: the focus after the rebind is on ${rebound.where}`);
    await bea.page.keyboard.type('xyz', { delay: 150 });
    await expect.poll(() => titleOf(ada), { timeout: 5_000 }).toBe(`${base}xyz`).catch(() => undefined);
    out.paused = { base, rebound, text: await titleOf(bea), ada: await titleOf(ada), bodies: [await bodyText(bea, docId), await bodyText(ada, docId)] };
    check((out.paused as { text: string }).text === `${base}xyz`, `2: his title reads ${JSON.stringify((out.paused as { text: string }).text)}`);
    check((out.paused as { ada: string }).ada === `${base}xyz`, `2: the other window's title reads ${JSON.stringify((out.paused as { ada: string }).ada)}`);
    check((out.paused as { bodies: string[] }).bodies.every((each) => each === 'The server keeps this sentence'), `2: the body reads ${JSON.stringify((out.paused as { bodies: string[] }).bodies)}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  p3report('PROBE3-KT', { engine: test.info().project.name, failures, ...out, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  expect(failures, 'the keyboard in the title after a refused write').toEqual([]);
});

test('j03-connection: probe3-R two refusals in a row while he types: every key is in the note where he typed it or offered back @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(12, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const rounds: unknown[] = [];
  const failures: string[] = [];
  try {
    // Round 1: the second refusal comes 600 ms after the first, when the fresh note is live and taking keys.
    // Round 2: the second comes as the fresh socket opens, before the note is back.
    for (const [round, letters] of [['after', P2_UPPER], ['before', P2_LOWER.slice(0, 27)]] as const) {
      await body.click();
      await body.press('End');
      await ui.waitAcked(bea, docId, ACK_TIMEOUT);
      const base = await bodyText(bea, docId);
      const typingAt = Date.now() - zero;
      const typing = bea.page.keyboard.type(letters, { delay: 150 });
      await bea.page.waitForTimeout(1_000);
      const opened = bea.sever!.census().connections;
      p2refuse(bea, P3_REFUSAL);
      if (round === 'after') {
        await bea.page.waitForTimeout(600);
        p2refuse(bea, P3_REFUSAL);
      } else {
        await expect.poll(() => bea.sever!.census().connections, { timeout: 5_000, intervals: [5] }).toBeGreaterThan(opened);
        bea.sever!.reset(4409);
        bea.sever!.restore();
      }
      await typing;
      await ui.waitBodyLive(bea, docId);
      await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
      await expect.poll(async () => (await bodyText(ada, docId)) === (await bodyText(bea, docId)), { timeout: 5_000 }).toBe(true).catch(() => undefined);
      const focus = await p2focus(bea, docId);
      const text = await bodyText(bea, docId);
      const adaText = await bodyText(ada, docId);
      const account = p3account(await p2recorded(bea, zero), typingAt, letters);
      const card = P3_CARD ? await p3card(bea) : { sentence: null, texts: [] };
      const tail = text.startsWith(base) ? text.slice(base.length) : null;
      rounds.push({ round, base, text, same: text === adaText, account, card, focus });
      for (const failure of p3rule(tail, card.texts.join(''), account, letters, P3_CARD)) failures.push(`${round}: ${failure}`);
      if (text !== adaText) failures.push(`${round}: the other window reads ${JSON.stringify(adaText)}`);
      if (focus.where !== 'body') failures.push(`${round}: the focus is on ${focus.where}`);
      if (P3_CARD) await p3dismiss(bea);
    }
  } catch (caught) {
    failures.push(`error: ${(caught as Error).message.split('\n')[0]}`);
  }
  p3report('PROBE3-R', { engine: test.info().project.name, failures, rounds, recorded: await p2recorded(bea, zero).catch(() => null), sockets: p2sockets(bea, zero) });
  expect(failures, 'two refusals in a row').toEqual([]);
});

const P3_FAST = ['a', 'b', 'c', 'd', 'Enter', 'e', 'f', 'g', 'Backspace', 'h', 'i', 'j', 'k', 'Enter', 'l', 'm', 'n', 'Backspace', 'o', 'p', 'q', 'r', 'Enter', 's', 't', 'u', 'Backspace', 'v', 'w', 'x', 'y', 'z'];

test('j03-connection: probe3-E typing at 50 ms through a refused write with Enter and Backspace among the keys @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  try {
    await body.click();
    await body.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const typingAt = Date.now() - zero;
    const typing = (async () => {
      for (const key of P3_FAST) {
        await bea.page.keyboard.press(key);
        await bea.page.waitForTimeout(50);
      }
    })();
    await bea.page.waitForTimeout(700);
    p2refuse(bea, P3_REFUSAL);
    await typing;
    await ui.waitBodyLive(bea, docId);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await bea.page.waitForTimeout(1_500);
    const recorded = await p2recorded(bea, zero);
    const keys = (recorded?.keys ?? []).map((line) => line.split('|')).filter(([at]) => Number(at) > typingAt).map(([at, key, where, state]) => ({ at: Number(at), key, where, state }));
    const held = keys.filter((key) => key.where !== 'body');
    const lines = await p3lines(bea, docId);
    const adaLines = await p3lines(ada, docId);
    const card = P3_CARD ? await p3card(bea) : { sentence: null, texts: [] };
    const noteText = lines.join('');
    const heldLetters = held.map((key) => key.key).filter((key) => (key ?? '').length === 1);
    out.result = { lines, same: JSON.stringify(lines) === JSON.stringify(adaLines), adaLines, card, held: held.map((key) => key.key), keys: keys.map((key) => `${key.at}:${key.key}:${key.where}:${key.state}`), focus: await p2focus(bea, docId), place: await p3place(bea, docId) };
    if (held.length === 0) failures.push('no key was typed while the note was closed');
    const typedBack = heldLetters.filter((key) => noteText.slice('The server keeps this sentence'.length).includes(key ?? '~'));
    if (typedBack.length) failures.push(`typed while the note was closed and typed back into it: ${typedBack.join('')}`);
    if (P3_CARD) {
      const offered = card.texts.join('');
      const missing = heldLetters.filter((key) => !offered.includes(key ?? '~'));
      if (missing.length) failures.push(`typed while the note was closed and not offered back: ${missing.join('')}`);
    }
    if (JSON.stringify(lines) !== JSON.stringify(adaLines)) failures.push('the two windows differ');
    if (!lines[0]?.startsWith('The server keeps this sentence')) failures.push(`the first line reads ${JSON.stringify(lines[0])}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  p3report('PROBE3-E', { engine: test.info().project.name, failures, ...out, sockets: p2sockets(bea, zero) });
  expect(failures, 'typing fast through a refused write').toEqual([]);
});

test('j03-connection: probe3-B after a refused write and no click: Enter, Backspace, Delete, a paste and an undo @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(12, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const rounds: unknown[] = [];
  let error: string | undefined;
  try {
    await body.click();
    await body.press('End');
    await bea.page.keyboard.type(' copied', { delay: 40 });
    for (let i = 0; i < 6; i += 1) await bea.page.keyboard.press('Shift+ArrowLeft');
    await bea.page.keyboard.press('ControlOrMeta+c');
    await body.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    for (const key of ['Enter', 'Backspace', 'Delete', 'ControlOrMeta+v', 'ControlOrMeta+z']) {
      await body.click();
      await body.press('End');
      await bea.page.keyboard.type(' w', { delay: 40 });
      await ui.waitAcked(bea, docId, ACK_TIMEOUT);
      await bea.page.waitForTimeout(1_200);
      const before = { lines: await p3lines(bea, docId), ada: await p3lines(ada, docId), title: await ui.fieldText(bea, docId, 'title'), url: bea.page.url() };
      p2refuse(bea, P3_REFUSAL);
      await expect(body).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
      await ui.waitBodyLive(bea, docId);
      await bea.page.waitForTimeout(400);
      const place = await p3place(bea, docId);
      await bea.page.keyboard.press(key);
      await bea.page.waitForTimeout(1_200);
      await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
      const after = { lines: await p3lines(bea, docId), ada: await p3lines(ada, docId), title: await ui.fieldText(bea, docId, 'title'), url: bea.page.url() };
      rounds.push({ key, place, before, after, changed: JSON.stringify(before.lines) !== JSON.stringify(after.lines), adaChanged: JSON.stringify(before.ada) !== JSON.stringify(after.ada), placeAfter: await p3place(bea, docId) });
      if (P3_CARD) await p3dismiss(bea);
    }
  } catch (caught) {
    error = (caught as Error).message.split('\n')[0];
  }
  p3report('PROBE3-B', { engine: test.info().project.name, rounds, error, sockets: p2sockets(bea, zero) });
});

const P3_SHAPES = ['Opening line.', '- first item\n- second item', 'Plain words here.', '| Left | Right |\n| --- | --- |\n| cell one | cell two |', 'Middle of this line.', 'Spare line.', 'Closing line.'].join('\n\n');

/** The note of probe3-S, made through POST /api/docs as declared setup, open in Ada's window and in Ben's severable one. */
async function p3shaped(actors: Actors, stack: P3Stack, markdown: string, flags: P3Flags = {}) {
  const owner = await actors.principal('ada');
  const ada = await windowFor(actors, owner, { label: 'ada' });
  const docId = await p3import(ada, stack, 'Shapes', markdown);
  const peer = await actors.principal('ben');
  await p3grant(ada, docId, peer);
  await land(ada, `/d/${docId}`);
  await ui.waitBodyLive(ada, docId);
  const bea = await windowFor(actors, peer, { label: 'ben', severable: true });
  await p3flags(bea, flags);
  await land(bea, `/d/${docId}`);
  await ui.waitBodyLive(bea, docId);
  return { ada, bea, docId };
}

test('j03-connection: probe3-S a write refused with one key in flight, in a list item, after a bold toggle, in a table cell, in a new paragraph, at the start and in the middle of a line @p:col-4', async ({ actors, stack }) => {
  const zero = Date.now();
  const { ada, bea, docId } = await p3shaped(actors, stack, P3_SHAPES);
  await actors.requireDistinct(2);
  await bea.observeEditor(docId);
  bea.expectReconnects(30, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const sever = bea.sever!;
  const rounds: unknown[] = [];
  let error: string | undefined;
  // Each shape: where he puts the caret, what he does there with the server still listening, and what he does with
  // the frames lost on the way (the key in flight, and in two shapes the Enter before it).
  const end = (text: string) => async () => { await p3caret(bea, docId, text, text.length); };
  const shapes: { name: string; at: () => Promise<void>; saved?: () => Promise<void>; lost: () => Promise<void> }[] = [
    { name: 'list item, Enter saved', at: end('second item'), saved: async () => { await bea.page.keyboard.press('Enter'); }, lost: async () => { await bea.page.keyboard.type('Q'); } },
    { name: 'list item, Enter in flight', at: end('first item'), lost: async () => { await bea.page.keyboard.press('Enter'); await bea.page.keyboard.type('Q'); } },
    { name: 'after a bold toggle', at: end('Plain words here.'), lost: async () => { await bea.page.keyboard.press('ControlOrMeta+b'); await bea.page.keyboard.type('Q'); } },
    { name: 'table cell', at: end('cell two'), lost: async () => { await bea.page.keyboard.type('Q'); } },
    { name: 'new paragraph, Enter saved', at: end('Closing line.'), saved: async () => { await bea.page.keyboard.press('Enter'); }, lost: async () => { await bea.page.keyboard.type('Q'); } },
    { name: 'new paragraph, Enter in flight', at: end('Spare line.'), lost: async () => { await bea.page.keyboard.press('Enter'); await bea.page.keyboard.type('Q'); } },
    { name: 'start of a line', at: async () => { await p3caret(bea, docId, 'cell one', 0); }, lost: async () => { await bea.page.keyboard.type('Q'); } },
    { name: 'middle of a line', at: async () => { await p3caret(bea, docId, 'Middle of this line.', 9); }, lost: async () => { await bea.page.keyboard.type('Q'); } },
    { name: 'saved text typed, then one key in flight', at: end('Opening line.'), saved: async () => { await bea.page.keyboard.type(' own'); }, lost: async () => { await bea.page.keyboard.type('Q'); } },
  ];
  {
    for (const shape of shapes) try {
      await shape.at();
      if (shape.saved) {
        await shape.saved();
        await ui.waitAcked(bea, docId, ACK_TIMEOUT);
      }
      await bea.page.waitForTimeout(300);
      const before = await p3lines(bea, docId);
      sever.blackhole();
      await shape.lost();
      const typedInto = await p3place(bea, docId);
      sever.reset(4409);
      sever.restore();
      await expect(body).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
      await ui.waitBodyLive(bea, docId);
      await bea.page.waitForTimeout(400);
      const place = await p3place(bea, docId);
      await bea.page.keyboard.type('XYZ', { delay: 100 });
      await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
      await expect.poll(async () => JSON.stringify(await p3lines(ada, docId)) === JSON.stringify(await p3lines(bea, docId)), { timeout: 5_000 }).toBe(true).catch(() => undefined);
      const after = await p3lines(bea, docId);
      const adaAfter = await p3lines(ada, docId);
      const card = P3_CARD ? await p3card(bea) : { sentence: null, texts: [] };
      await bea.page.waitForTimeout(600);
      const debug = await bea.page.evaluate(() => (window as unknown as { __x958debug?: unknown }).__x958debug ?? null);
      rounds.push({ shape: shape.name, before, typedInto, place, after, same: JSON.stringify(after) === JSON.stringify(adaAfter), ...(JSON.stringify(after) === JSON.stringify(adaAfter) ? {} : { adaAfter }), card, debug });
      if (P3_CARD) await p3dismiss(bea);
    } catch (caught) {
      error = `${shape.name}: ${(caught as Error).message.split('\n')[0]}`;
      rounds.push({ shape: shape.name, error });
    }
  }
  p3report('PROBE3-S', { engine: test.info().project.name, rounds, error, sockets: p2sockets(bea, zero) });
});

test('j03-connection: probe3-L a write refused while he types at the end of a long note: where the note is scrolled afterwards @p:col-4', async ({ actors, stack }) => {
  const zero = Date.now();
  const markdown = [...Array.from({ length: 160 }, (_, i) => `Filler paragraph ${i} of the long note, with enough words to fill a line or so of the page.`), 'Last line of the long note.'].join('\n\n');
  const { ada, bea, docId } = await p3shaped(actors, stack, markdown);
  await actors.requireDistinct(2);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const out: Record<string, unknown> = {};
  try {
    const last = body.getByText('Last line of the long note.', { exact: true });
    await last.scrollIntoViewIfNeeded();
    await last.click();
    await bea.page.keyboard.press('End');
    await bea.page.keyboard.type(' abc', { delay: 40 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    out.before = await p3place(bea, docId);
    p2refuse(bea, P3_REFUSAL);
    await expect(body).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
    await ui.waitBodyLive(bea, docId);
    await bea.page.waitForTimeout(600);
    out.rebound = await p3place(bea, docId);
    await bea.page.keyboard.type('XYZ', { delay: 150 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await bea.page.waitForTimeout(800);
    const lines = await p3lines(bea, docId);
    const adaLines = await p3lines(ada, docId);
    out.after = { place: await p3place(bea, docId), first: lines[0], last: lines.at(-1), adaFirst: adaLines[0], adaLast: adaLines.at(-1), lastInView: await last.isVisible().catch(() => null) };
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
  }
  p3report('PROBE3-L', { engine: test.info().project.name, ...out, sockets: p2sockets(bea, zero) });
});

test('j03-connection: probe3-G a write refused while he suggests: where the keyboard is afterwards and what is offered back @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const { ada, ben, docId } = await p3suggestNote(actors, 'Draft line one.\n\nDraft line two.', { severable: true });
  ben.expectReconnects(12);
  const out: Record<string, unknown> = {};
  const working = async () => (await (await ada.context.request.get(`/api/docs/${docId}/content?view=working`)).text()).slice(0, 300);
  try {
    await p3openIn(ben, docId);
    await p2record(ben, docId);
    const sever = ben.sever!;
    await p3caret(ben, docId, 'Draft line one.', 15);
    await ben.page.keyboard.type(' Online words.');
    await p3settled(ben, docId, 'the online suggestion');
    // 1. He never stops: at a person's pace through a refusal.
    const typingAt = Date.now() - zero;
    const typing = ben.page.keyboard.type(P2_UPPER, { delay: 150 });
    await ben.page.waitForTimeout(1_000);
    sever.reset(4409);
    sever.restore();
    await typing;
    await expect(ui.body(ben, docId)).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: 20_000 }).catch(() => undefined);
    await ui.waitAcked(ben, docId, ACK_TIMEOUT).catch(() => undefined);
    await ben.page.waitForTimeout(2_000);
    out.through = { lines: await p3lines(ben, docId), account: p3account(await p2recorded(ben, zero), typingAt, P2_UPPER), place: await p3place(ben, docId), card: await p3card(ben), working: await working() };
    await p3dismiss(ben);
    // 2. He paused; a write is refused; he types on without clicking.
    await p3caret(ben, docId, 'Draft line two.', 15);
    await ben.page.waitForTimeout(300);
    sever.reset(4409);
    sever.restore();
    await expect(ui.body(ben, docId)).toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 }).catch(() => undefined);
    await expect(ui.body(ben, docId)).toHaveAttribute(BODY_BINDING_ATTR, 'live', { timeout: 20_000 }).catch(() => undefined);
    await ben.page.waitForTimeout(600);
    const rebound = await p3place(ben, docId);
    await ben.page.keyboard.type('XYZ', { delay: 150 });
    await ui.waitAcked(ben, docId, ACK_TIMEOUT).catch(() => undefined);
    await ben.page.waitForTimeout(1_500);
    out.paused = { rebound, lines: await p3lines(ben, docId), place: await p3place(ben, docId), card: await p3card(ben), working: await working() };
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
  }
  p3report('PROBE3-G', { engine: test.info().project.name, ...out, recorded: await p2recorded(ben, zero).catch(() => null), sockets: p2sockets(ben, zero) });
});

/** A note at its text limit: an inline paste the server refuses and rolls nothing back for, then typing at the limit. */
function p3cap(variant: string, flags: P3Flags): void {
  test(`j03-connection: probe3-cap-${variant} a note near its text limit: a refused inline paste, then typing at the limit @p:col-4`, async ({ actors, stack }) => {
    test.setTimeout(600_000);
    actors.solo('one person typing in her own note at its size limit');
    const zero = Date.now();
    const owner = await actors.principal('ada');
    const ada = await windowFor(actors, owner, { label: 'ada', severable: true });
    await p3flags(ada, flags);
    const out: Record<string, unknown> = { variant, flags };
    let docId = '';
    const head = async () => ada.page.evaluate(({ selector, names }) => {
      const body = document.querySelector(selector)?.querySelector(`[${names.body}]`);
      const first = body?.querySelector('p');
      const refusal = [...document.querySelectorAll(`[${names.refusal}]`)].map((el) => el.textContent?.trim()).filter(Boolean).join('|');
      return { firstStart: first?.textContent?.slice(0, 40) ?? null, firstEnd: first?.textContent?.slice(-40) ?? null, length: body?.textContent?.length ?? null, refusal };
    }, { selector: `[data-editor-pane][data-doc-id="${docId}"]`, names: P2_NAMES });
    const tap = () => ((ada.sever as unknown as { log?: () => { t?: string; kind: string }[] } | null)?.log?.() ?? []);
    const refusals = () => tap().filter((event) => event.t === 'write-refused').length;
    const opens = () => tap().filter((event) => event.kind === 'open').length;
    try {
      const parts = [P2_FIRST];
      let total = P2_FIRST.length;
      for (let i = 0; total < P2_TEXT_CHAR_CAP - 600; i += 1) {
        const paragraph = prose(i, 280);
        parts.push(paragraph);
        total += paragraph.length;
      }
      docId = await p3import(ada, stack, 'At the limit', parts.join('\n\n'));
      ada.expectReconnects(80, docId);
      await land(ada, `/d/${docId}`);
      await ui.waitBodyLive(ada, docId, 240_000);
      await p2record(ada, docId);
      const start = await head();
      const body = ui.body(ada, docId);
      const first = body.locator('p').first();
      await first.click();
      await ada.page.keyboard.press('End');
      // 200 characters of room are left, in one input, saved.
      const room = P2_TEXT_CHAR_CAP - (start.length ?? total);
      await ada.page.keyboard.insertText('p'.repeat(room - 200));
      await ui.waitAcked(ada, docId, 60_000);
      out.padded = { ...(await head()), refusals: refusals(), opens: opens() };

      // 1. She pastes 300 characters into the line: 100 more than fit. Then, without a click, she types XYZ, which fits.
      out.pasteAt = Date.now() - zero;
      await p3paste(ada, docId, 'q'.repeat(300));
      await ada.page.waitForTimeout(1_500);
      await ui.waitBodyLive(ada, docId, 240_000);
      await ada.page.waitForTimeout(500);
      out.pasted = { ...(await head()), refusals: refusals(), opens: opens(), place: await p3place(ada, docId) };
      await ada.page.keyboard.type('XYZ', { delay: 150 });
      await ada.page.waitForTimeout(1_500);
      await ui.waitBodyLive(ada, docId, 240_000);
      await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
      const card = P3_CARD ? await p3card(ada) : { sentence: null, texts: [] };
      out.afterPaste = { ...(await head()), refusals: refusals(), opens: opens(), place: await p3place(ada, docId), card: { sentence: card.sentence, lengths: card.texts.map((text) => text.length), starts: card.texts.map((text) => text.slice(0, 12)) } };
      if (P3_CARD) await p3dismiss(ada);

      // 2. She fills the line to 10 characters under the limit and types 100 keys at a person's pace.
      await first.click();
      await ada.page.keyboard.press('End');
      const left = P2_TEXT_CHAR_CAP - ((await head()).length ?? 0);
      if (left > 10) {
        await ada.page.keyboard.insertText('r'.repeat(left - 10));
        await ui.waitAcked(ada, docId, 60_000);
      }
      const seen = { refusals: refusals(), opens: opens() };
      const letters = Array.from({ length: 100 }, (_, i) => 'abcdefghijklmnopqrstuvwxyz0123456789'[i % 36]).join('');
      const typingAt = Date.now() - zero;
      await ada.page.keyboard.type(letters, { delay: 150 });
      const typedUntil = Date.now() - zero;
      await ui.waitBodyLive(ada, docId, 240_000);
      await ada.page.waitForTimeout(6_000);
      await ui.waitBodyLive(ada, docId, 240_000);
      const recorded = await p2recorded(ada, zero);
      const keys = (recorded?.keys ?? []).map((line) => line.split('|')).filter(([at]) => Number(at) > typingAt);
      const notices = (recorded?.states ?? []).map((line) => line.split('|')).filter(([at]) => Number(at) > typingAt).map(([at, state]) => `${at}:${(state ?? '').split('/').slice(0, 1).join('')}:${(state ?? '').split('/').at(-1)?.slice(0, 24)}`);
      const end = await head();
      const cardEnd = P3_CARD ? await p3card(ada) : { sentence: null, texts: [] };
      out.typed = {
        ms: typedUntil - typingAt, refusals: refusals() - seen.refusals, opens: opens() - seen.opens, keys: keys.length,
        onPage: keys.filter(([, , where]) => where !== 'body').length, closes: (recorded?.states ?? []).map((line) => line.split('|')).filter(([at, state]) => Number(at) > typingAt && (state ?? '').startsWith('unbound')).length, ...end, place: await p3place(ada, docId),
        card: { sentence: cardEnd.sentence, lengths: cardEnd.texts.map((text) => text.length), starts: cardEnd.texts.map((text) => text.slice(0, 12)) },
        notices: notices.length > 60 ? [...notices.slice(0, 30), '...', ...notices.slice(-30)] : notices,
      };
      const content = await ada.context.request.get(`/api/docs/${docId}/content`, { timeout: 120_000 });
      const served = (await content.text()).split('\n')[0] ?? '';
      out.served = { firstEnd: served.slice(-40), length: served.length, hasXYZ: served.includes('XYZ') };
    } catch (caught) {
      out.error = (caught as Error).message.split('\n')[0];
    }
    p3report('PROBE3-cap', { engine: test.info().project.name, ...out, sockets: p2sockets(ada, zero).slice(0, 80) });
  });
}

p3cap('full', {});
p3cap('no-local-refusal', { r10: false });
p3cap('no-local-refusal-nothing-back', { r10: false, capBack: false });

test('j03-connection: probe3-H keys typed while the note stays closed after a refused write are never typed back, and from m5 are offered back @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const sever = bea.sever!;
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };
  try {
    await body.click();
    await body.press('End');
    await bea.page.keyboard.type(' abc', { delay: 40 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base = await bodyText(bea, docId);
    // The write is refused and the reconnect waits at the proxy, so the note stays closed while he types four keys.
    if (P3_REFUSAL === 'guard') {
      p2refuse(bea, 'guard');
      sever.blackhole();
    } else sever.reset(4409);
    await expect(body, 'the note closes').toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 });
    const typingAt = Date.now() - zero;
    await bea.page.keyboard.type('HELD', { delay: 150 });
    const notice = await bea.page.locator(`[${P2_NAMES.refusal}]`).allTextContents();
    const during = await p2focus(bea, docId);
    sever.restore();
    await ui.waitBodyLive(bea, docId);
    const back = await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('body').then(() => true, () => false);
    const rebound = await p2focus(bea, docId);
    const text = await bodyText(bea, docId);
    const account = p3account(await p2recorded(bea, zero), typingAt, 'HELD');
    const card = P3_CARD ? await p3card(bea) : { sentence: null, texts: [] };
    out.closed = { base, text, during: during.where, notice: notice.join('|').slice(0, 80), rebound, account, card };
    check(account.held === 'HELD', `the keys typed while the note was closed: ${JSON.stringify(account)}`);
    check(text === base, `typed back into the note: ${JSON.stringify(text)}`);
    check(back, `the focus after the rebind is on ${rebound.where}`);
    check(rebound.bodyCaret !== null && rebound.bodyCaret === rebound.bodyLength, `the caret is at ${rebound.bodyCaret} of ${rebound.bodyLength}`);
    if (P3_CARD) check(card.texts.join('') === 'HELD', `the card offers ${JSON.stringify(card.texts)}`);
    else check(notice.join('').length > 0, 'no notice was up while he typed into the closed note');
    await bea.page.keyboard.type('xyz', { delay: 150 });
    await expect.poll(() => bodyText(ada, docId), { timeout: 5_000 }).toBe(`${base}xyz`).catch(() => undefined);
    out.after = { text: await bodyText(bea, docId), ada: await bodyText(ada, docId) };
    check((out.after as { text: string }).text === `${base}xyz`, `his window reads ${JSON.stringify((out.after as { text: string }).text)}`);
    check((out.after as { ada: string }).ada === `${base}xyz`, `the other window reads ${JSON.stringify((out.after as { ada: string }).ada)}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  p3report('PROBE3-H', { engine: test.info().project.name, failures, ...out, sockets: p2sockets(bea, zero) });
  expect(failures, 'keys typed while the note is closed').toEqual([]);
});

// ---------------------------------------------------------------------------------------------------------------
// T9.63, design "held in order" (throwaway; never merged). Each prints one `T963-x {json}` line per execution and
// asserts the rule: the note holds a prefix of what he typed, the card the rest in order; no key reaches the note
// after a held one until he acts; no saved character is removed that no key was aimed at; Esc gives the caret back.
// ---------------------------------------------------------------------------------------------------------------
const T963_HOLDING = 'Your last changes were not saved, so what you type is kept here until you press Esc or click the note.';
const T963_HELD = 'Your last changes were not saved.';
const t963report = (name: string, data: unknown) => console.log(`${name} ${JSON.stringify(data)}`);
const t963flat = (text: string) => text.replace(/\n+/g, '\n');

/** The card's sentence, read without opening anything. */
async function t963sentence(actor: Actor): Promise<string | null> {
  const cards = actor.page.locator(`[${P3_NAMES.suggestUnsaved}]`);
  if ((await cards.count()) === 0) return null;
  return ((await cards.first().textContent()) ?? '').replace(/\s+/g, ' ').trim();
}

test('j03-connection: T963-H keys typed while the note is closed, with a Delete and a paste among them, are held in order and never reach the note; Esc gives the caret back @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const sever = bea.sever!;
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };
  try {
    // The clipboard holds a few letters of his own words.
    await body.click();
    await body.press('End');
    await bea.page.keyboard.type(' abc', { delay: 40 });
    for (let i = 0; i < 3; i += 1) await bea.page.keyboard.press('Shift+ArrowLeft');
    await bea.page.keyboard.press('ControlOrMeta+c');
    await body.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base = await bodyText(bea, docId);
    // Round 1. The write is refused and the reconnect waits at the proxy, so the note stays closed while he types.
    p2refuse(bea, 'guard');
    sever.blackhole();
    await expect(body, 'the note closes').toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 });
    for (const key of ['H', 'E', 'Delete', 'ControlOrMeta+v', 'L', 'Backspace', 'L', 'D']) {
      await bea.page.keyboard.press(key);
      await bea.page.waitForTimeout(120);
    }
    const closedNotice = await bea.page.locator(`[${P2_NAMES.refusal}]`).allTextContents();
    const during = await p2focus(bea, docId);
    sever.restore();
    await ui.waitBodyLive(bea, docId);
    await bea.page.waitForTimeout(400);
    // The note is back; he has not acted, so what he types is still held.
    for (const key of ['X', 'Enter', 'Y']) {
      await bea.page.keyboard.press(key);
      await bea.page.waitForTimeout(120);
    }
    await bea.page.waitForTimeout(600);
    const heldPlace = await p3place(bea, docId);
    const heldSentence = await t963sentence(bea);
    const heldText = [await bodyText(bea, docId), await bodyText(ada, docId)];
    out.held = { base, during: during.where, closedNotice: closedNotice.join('|').slice(0, 90), heldPlace, heldSentence, heldText };
    check(heldText.every((text) => text === base), `1: the note changed while keys were held: ${JSON.stringify(heldText)}`);
    check(heldPlace.where !== 'body', `1: the keyboard is in the body before he acted (${heldPlace.where})`);
    check(heldSentence?.includes(T963_HOLDING) ?? false, `1: the card reads ${JSON.stringify(heldSentence)}`);
    // He presses Esc: the caret goes back where he was, and he types on.
    await bea.page.keyboard.press('Escape');
    const back = await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('body').then(() => true, () => false);
    const rebound = await p2focus(bea, docId);
    check(back, `1: the focus after Esc is on ${rebound.where}`);
    check(rebound.bodyCaret !== null && rebound.bodyCaret === rebound.bodyLength, `1: the caret after Esc is at ${rebound.bodyCaret} of ${rebound.bodyLength}`);
    const heldCard = await p3card(bea);
    const offered = t963flat(heldCard.texts.join('\n'));
    check(/^HE(abc|bc|c)LDX\nY$/.test(offered), `1: the card offers ${JSON.stringify(offered)}`);
    await bea.page.keyboard.type('xyz', { delay: 120 });
    await expect.poll(() => bodyText(ada, docId), { timeout: 5_000 }).toBe(`${base}xyz`).catch(() => undefined);
    const after = { text: await bodyText(bea, docId), ada: await bodyText(ada, docId), sentence: await t963sentence(bea), offered };
    out.after = { rebound, ...after };
    check(after.text === `${base}xyz` && after.ada === `${base}xyz`, `1: after Esc the windows read ${JSON.stringify([after.text, after.ada])}`);
    check(after.sentence?.includes(T963_HELD) ?? false, `1: after Esc the card reads ${JSON.stringify(after.sentence)}`);
    await p3dismiss(bea);

    // Round 2. A Backspace past the held keys was aimed at saved text: it is not applied, and the record goes on.
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base2 = await bodyText(bea, docId);
    p2refuse(bea, 'guard');
    sever.blackhole();
    await expect(body, 'the note closes again').toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 });
    for (const key of ['Q', 'Backspace', 'Backspace']) {
      await bea.page.keyboard.press(key);
      await bea.page.waitForTimeout(120);
    }
    sever.restore();
    await ui.waitBodyLive(bea, docId);
    await bea.page.waitForTimeout(400);
    await bea.page.keyboard.press('R');
    await bea.page.waitForTimeout(300);
    const second = { text: await bodyText(bea, docId), ada: await bodyText(ada, docId), card: { texts: [] as string[] } };
    await bea.page.keyboard.press('Escape');
    await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('body').catch(() => undefined);
    second.card = await p3card(bea);
    await bea.page.keyboard.type('s', { delay: 120 });
    await expect.poll(() => bodyText(ada, docId), { timeout: 5_000 }).toBe(`${base2}s`).catch(() => undefined);
    out.second = { base2, ...second, after: [await bodyText(bea, docId), await bodyText(ada, docId)] };
    check(second.text === base2 && second.ada === base2, `2: a held Backspace changed the note: ${JSON.stringify([second.text, second.ada])}`);
    check(t963flat(second.card.texts.join('\n')) === 'R', `2: the card offers ${JSON.stringify(second.card.texts)}`);
    check((out.second as { after: string[] }).after.every((text) => text === `${base2}s`), `2: after Esc the windows read ${JSON.stringify((out.second as { after: string[] }).after)}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  t963report('T963-H', { engine: test.info().project.name, failures, ...out, sockets: p2sockets(bea, zero) });
  expect(failures, 'keys typed while the note is closed are held in order').toEqual([]);
});

const T963_FAST = ['a', 'b', 'c', 'd', 'Enter', 'e', 'f', 'g', 'Backspace', 'h', 'i', 'j', 'k', 'Enter', 'l', 'm', 'n', 'Backspace', 'o', 'p', 'q', 'r', 'Enter', 's', 't', 'u', 'Backspace', 'v', 'w', 'x', 'y', 'z'];

/** The text `keys` make, typed at the end of an empty line: letters, Enter as a new line, Backspace taking the one before. */
function t963typed(keys: readonly string[]): string {
  const chars: string[] = [];
  for (const key of keys) {
    if (key === 'Enter') chars.push('\n');
    else if (key === 'Backspace') chars.pop();
    else chars.push(key);
  }
  return chars.join('');
}
const t963letters = (text: string) => text.replace(/[^a-z]/g, '');

test('j03-connection: T963-E typing at 50 ms through a refused write with Enter and Backspace among the keys: the note holds a prefix, the card the rest, and no saved letter is removed @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'The server keeps this sentence');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  try {
    await body.click();
    await body.press('End');
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    const base = await bodyText(bea, docId);
    const typingAt = Date.now() - zero;
    const typing = (async () => {
      for (const key of T963_FAST) {
        await bea.page.keyboard.press(key);
        await bea.page.waitForTimeout(50);
      }
    })();
    await bea.page.waitForTimeout(700);
    p2refuse(bea, 'guard');
    await typing;
    await ui.waitBodyLive(bea, docId);
    await bea.page.waitForTimeout(1_500);
    const lines = await p3lines(bea, docId);
    const adaLines = await p3lines(ada, docId);
    const sentence = await t963sentence(bea);
    const heldWhere = (await p2focus(bea, docId)).where;
    // He acts: Esc gives the caret back at his place, the end of what the note kept.
    await bea.page.keyboard.press('Escape');
    await expect.poll(async () => (await p2focus(bea, docId)).where, { timeout: 3_000 }).toBe('body').catch(() => undefined);
    const card = await p3card(bea);
    const recorded = await p2recorded(bea, zero);
    const keys = (recorded?.keys ?? []).map((line) => line.split('|')).filter(([at]) => Number(at) > typingAt).map(([at, key, where, state]) => ({ at: Number(at), key, where, state }));
    const heldKeys = keys.filter((key) => key.where !== 'body' || key.state !== 'live').map((key) => key.key ?? '');
    const noteText = lines.join('\n');
    const tail = noteText.startsWith(base) ? noteText.slice(base.length) : null;
    out.result = { lines, same: JSON.stringify(lines) === JSON.stringify(adaLines), adaLines, card, sentence, heldWhere, held: heldKeys, place: await p3place(bea, docId) };
    if (tail === null) failures.push(`the note no longer starts with what was saved: ${JSON.stringify(lines[0])}`);
    else {
      const tailLetters = t963letters(tail);
      const offered = t963letters(card.texts.join(''));
      // No saved letter removed that no key was aimed at: every letter the keys up to the last one in the note leave is in the note.
      const lastIndex = Math.max(-1, ...[...tailLetters].map((letter) => T963_FAST.indexOf(letter)));
      const wanted = t963letters(t963typed(T963_FAST.slice(0, lastIndex + 1)));
      const removed = [...wanted].filter((letter) => !tailLetters.includes(letter)).join('');
      if (removed) failures.push(`letters in the note before its last typed one are gone: ${JSON.stringify(removed)} (the note's tail ${JSON.stringify(tail)})`);
      if (!p3ordered(tailLetters, T963_FAST.filter((key) => key.length === 1).join(''))) failures.push(`the note's letters are out of order: ${JSON.stringify(tailLetters)}`);
      const final = t963letters(t963typed(T963_FAST));
      const lost = [...final].filter((letter) => !tailLetters.includes(letter) && !offered.includes(letter)).join('');
      if (lost) failures.push(`typed and neither in the note nor offered back: ${JSON.stringify(lost)}`);
      const doubled = [...tailLetters].filter((letter) => offered.includes(letter)).join('');
      if (doubled) failures.push(`in the note and in the card: ${JSON.stringify(doubled)}`);
      const typedBack = heldKeys.filter((key) => key.length === 1 && tailLetters.includes(key)).join('');
      if (typedBack) failures.push(`held and typed back into the note: ${JSON.stringify(typedBack)}`);
      if (offered && !p3ordered(offered, final)) failures.push(`the card's letters are out of order: ${JSON.stringify(offered)}`);
    }
    if (JSON.stringify(lines) !== JSON.stringify(adaLines)) failures.push(`the two windows differ: ${JSON.stringify(adaLines)}`);
    const before = noteText;
    await bea.page.keyboard.type('Z', { delay: 100 });
    await bea.page.waitForTimeout(1_200);
    const afterLines = await p3lines(bea, docId);
    const afterAda = await p3lines(ada, docId);
    out.after = { afterLines, same: JSON.stringify(afterLines) === JSON.stringify(afterAda) };
    // The place is the end of what the note kept; when that ends with a saved Enter, Z opens the empty line.
    if (afterLines.join('\n') !== `${before}Z` && afterLines.join('\n') !== `${before}\nZ`) failures.push(`after Esc, Z is not at the end of what the note kept: ${JSON.stringify(afterLines)}`);
    out.debug = await bea.page.evaluate(() => JSON.stringify((globalThis as { __x958debug?: unknown }).__x958debug ?? null).slice(0, 600));
    out.keysTail = keys.slice(-6).map((key) => `${key.at}:${key.key}:${key.where}:${key.state}`);
    out.statesTail = (recorded?.states ?? []).slice(-6);
    out.noticeAtEnd = (await bea.page.locator(`[${P2_NAMES.refusal}]`).allTextContents()).join('|');
    if (JSON.stringify(afterLines) !== JSON.stringify(afterAda)) failures.push(`after Esc the two windows differ: ${JSON.stringify(afterAda)}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  t963report('T963-E', { engine: test.info().project.name, failures, ...out, sockets: p2sockets(bea, zero) });
  expect(failures, 'typing fast through a refused write').toEqual([]);
});

/** The caret at the very end of the note's first paragraph: End goes only to the end of a wrapped line. */
async function t963endOfFirst(actor: Actor, docId: string): Promise<void> {
  await ui.body(actor, docId).evaluate((root) => {
    (root as HTMLElement).focus();
    const first = root.querySelector('p');
    const walker = document.createTreeWalker(first ?? root, NodeFilter.SHOW_TEXT);
    let last: Node | null = null;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) last = node;
    if (!last) throw new Error('no text in the first paragraph');
    const range = document.createRange();
    range.setStart(last, last.textContent?.length ?? 0);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await actor.page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test('j03-connection: T963-cap a 300-character paste into a note with room for 200, then typing on without a click, then typing at the limit @p:col-4', async ({ actors, stack }) => {
  test.setTimeout(400_000);
  actors.solo('one person typing in her own note at its size limit');
  const owner = await actors.principal('ada');
  const ada = await windowFor(actors, owner, { label: 'ada', severable: true });
  // The window's own size check is the candidate's and is left off: the server refuses, as it does today.
  await p3flags(ada, { r10: false });
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  let docId = '';
  const firstLine = async () => ui.body(ada, docId).evaluate((el) => (el.querySelector('p')?.textContent ?? ''));
  const served = async () => {
    const content = await ada.context.request.get(`/api/docs/${docId}/content`, { timeout: 120_000 });
    return (await content.text()).split('\n')[0] ?? '';
  };
  const tap = () => ((ada.sever as unknown as { log?: () => { t?: string; kind: string }[] } | null)?.log?.() ?? []);
  const refusals = () => tap().filter((event) => event.t === 'write-refused').length;
  try {
    const parts = [P2_FIRST];
    let total = P2_FIRST.length;
    for (let i = 0; total < P2_TEXT_CHAR_CAP - 12_000; i += 1) {
      const paragraph = prose(i, 10_000);
      parts.push(paragraph);
      total += paragraph.length;
    }
    docId = await p3import(ada, stack, 'At the limit', parts.join('\n\n'));
    ada.expectReconnects(20, docId);
    await land(ada, `/d/${docId}`);
    await ui.waitBodyLive(ada, docId, 240_000);
    await p2record(ada, docId);
    const body = ui.body(ada, docId);
    await t963endOfFirst(ada, docId);
    const length = await body.evaluate((el) => el.textContent?.length ?? 0);
    await ada.page.keyboard.insertText('p'.repeat(P2_TEXT_CHAR_CAP - length - 200));
    await ui.waitAcked(ada, docId, 60_000);
    const line = await firstLine();
    const seen = refusals();
    // 1. She pastes 300 characters: 100 more than fit. The server refuses it. She types on at once, without a click.
    await p3paste(ada, docId, 'q'.repeat(300));
    for (const key of ['X', 'Y', 'Z', 'Backspace', 'W']) {
      await ada.page.keyboard.press(key);
      await ada.page.waitForTimeout(150);
    }
    await ui.waitBodyLive(ada, docId, 240_000);
    await ada.page.waitForTimeout(1_000);
    const sentence = await t963sentence(ada);
    const place = await p3place(ada, docId);
    await ada.page.keyboard.press('Escape');
    await expect.poll(async () => (await p2focus(ada, docId)).where, { timeout: 3_000 }).toBe('body').catch(() => undefined);
    const card = await p3card(ada);
    const heldLine = await firstLine();
    const held = { line: heldLine.slice(-12), served: (await served()).slice(-12), whole: heldLine === line, wholeServed: (await served()).endsWith(line.slice(-40)), card: card.texts.map((text) => `${text.slice(0, 6)}…${text.slice(-6)} (${text.length})`), sentence, refusals: refusals() - seen, place, after: await p3place(ada, docId) };
    out.held = held;
    if (held.refusals < 1) failures.push('1: the server refused nothing: this is not the honest path');
    if (!held.whole) failures.push(`1: the first line changed while keys were held: ends ${JSON.stringify(held.line)}`);
    if (!held.wholeServed) failures.push(`1: the served first line ends ${JSON.stringify(held.served)}`);
    const offered = t963flat(card.texts.join('\n'));
    if (offered !== `${'q'.repeat(300)}XYW`) failures.push(`1: the card offers ${JSON.stringify(offered.slice(0, 8))}…${JSON.stringify(offered.slice(-8))} (${offered.length})`);
    await ada.page.keyboard.type('ok', { delay: 150 });
    await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
    const after = { line: (await firstLine()).slice(-12), served: (await served()).slice(-12) };
    out.after = after;
    if (!after.line.endsWith('pok') || !after.served.endsWith('pok')) failures.push(`1: after Esc "ok" is not at the end of the line: ${JSON.stringify(after)}`);
    await p3dismiss(ada);

    // 2. 260 keys from the end of the line: one refusal at the limit, the rest held in order.
    await t963endOfFirst(ada, docId);
    const line2 = await firstLine();
    const seen2 = refusals();
    // About 200 characters of room are left: a run of 260 keys crosses the limit once, at a fast typist's pace.
    const letters = Array.from({ length: 260 }, (_, i) => 'abcdefghijklmnopqrstuvwxyz0123456789'[i % 36]).join('');
    const startedAt = Date.now();
    await ada.page.keyboard.type(letters, { delay: 30 });
    const ms = Date.now() - startedAt;
    await ui.waitBodyLive(ada, docId, 240_000);
    await ada.page.waitForTimeout(1_000);
    const now = await firstLine();
    const sentence2 = await t963sentence(ada);
    await ada.page.keyboard.press('Escape');
    const card2 = await p3card(ada);
    const tail = now.startsWith(line2) ? now.slice(line2.length) : null;
    const offered2 = t963flat(card2.texts.join('\n'));
    out.limit = { ms, refusals: refusals() - seen2, tail, offered: offered2, sentence: sentence2, end: now.slice(-14) };
    if (tail === null) failures.push(`2: the line lost saved text: ends ${JSON.stringify(now.slice(-14))}`);
    else if (`${tail}${offered2}` !== letters) failures.push(`2: the note's ${JSON.stringify(tail)} and the card's ${JSON.stringify(offered2)} are not the keys in order`);
    if (refusals() - seen2 > 1) failures.push(`2: ${refusals() - seen2} refusals for ${letters.length} keys`);
    if (refusals() - seen2 < 1) failures.push('2: the server refused none of the keys: the limit was not reached');
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  t963report('T963-cap', { engine: test.info().project.name, failures, ...out });
  expect(failures, 'a refused paste and typing at the limit').toEqual([]);
});

test('j03-connection: T963-co the other window types at 50 ms from before the refusal until after Esc: the caret goes back to his place and XYZ lands there @p:col-4', async ({ actors }) => {
  const zero = Date.now();
  const shared = await sharedNote(actors, 'His line here.');
  const { docId, ada } = shared;
  const bea = await p3peer(actors, shared);
  await actors.requireDistinct(2);
  await ui.waitBodyLive(bea, docId);
  await bea.observeEditor(docId);
  bea.expectReconnects(8, docId);
  await p2record(bea, docId);
  const body = ui.body(bea, docId);
  const sever = bea.sever!;
  const out: Record<string, unknown> = {};
  const failures: string[] = [];
  try {
    // Ada opens a second paragraph of her own and keeps her caret at its end.
    const adaBody = ui.body(ada, docId);
    await adaBody.click();
    await adaBody.press('ControlOrMeta+End');
    await ada.page.keyboard.press('Enter');
    await ada.page.keyboard.type('Her line here.', { delay: 30 });
    await ui.waitAcked(ada, docId, ACK_TIMEOUT);
    await expect.poll(() => p3lines(bea, docId), { timeout: 5_000 }).toEqual(['His line here.', 'Her line here.']);
    await body.locator('p').first().click();
    await body.press('End');
    await bea.page.keyboard.type(' abc', { delay: 40 });
    await ui.waitAcked(bea, docId, ACK_TIMEOUT);
    out.stage = 'set up';
    const herLetters = 'qwertyuiopasdfghjklmnbvcqwertyuiopasdfghjklmnbvcqwertyuiopasdfghjklmnbvcqwertyuiopasdfghjklmnbvc';
    const herTyping = ada.page.keyboard.type(herLetters, { delay: 50 });
    await bea.page.waitForTimeout(600);
    p2refuse(bea, 'guard');
    sever.blackhole();
    await expect(body, 'the note closes').toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 });
    out.stage = 'closed';
    await bea.page.keyboard.type('HELD', { delay: 120 });
    sever.restore();
    out.stage = 'restored';
    await ui.waitBodyLive(bea, docId);
    out.stage = 'back';
    await bea.page.waitForTimeout(500);
    await bea.page.keyboard.press('Escape');
    await bea.page.keyboard.type('XYZ', { delay: 120 });
    out.whileHerTyping = await p3place(bea, docId);
    await herTyping;
    await ui.waitAcked(ada, docId, ACK_TIMEOUT).catch(() => undefined);
    await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
    await expect.poll(async () => JSON.stringify(await p3lines(bea, docId)) === JSON.stringify(await p3lines(ada, docId)), { timeout: 8_000 }).toBe(true).catch(() => undefined);
    const lines = await p3lines(bea, docId);
    const adaLines = await p3lines(ada, docId);
    const record = await bea.page.evaluate(() => (globalThis as { __x958debug?: { record?: string[]; released?: string; placed?: number } }).__x958debug ?? null);
    out.result = { lines, adaLines, record: record?.record ?? null, released: record?.released ?? null, placed: record?.placed ?? null, focus: await p2focus(bea, docId) };
    if (JSON.stringify(lines) !== JSON.stringify(adaLines)) failures.push(`the two windows differ: ${JSON.stringify([lines, adaLines])}`);
    if (lines[0] !== 'His line here. abcXYZ') failures.push(`his line reads ${JSON.stringify(lines[0])}`);
    if (lines[1] !== `Her line here.${herLetters}`) failures.push(`her line reads ${JSON.stringify(lines[1])}`);
    if (lines.length !== 2) failures.push(`the note has ${lines.length} lines`);
    if (t963flat((record?.record ?? []).join('\n')) !== 'HELD') failures.push(`the record holds ${JSON.stringify(record?.record ?? null)}`);
  } catch (caught) {
    out.error = (caught as Error).message.split('\n')[0];
    failures.push(`error: ${out.error as string}`);
  }
  t963report('T963-co', { engine: test.info().project.name, failures, ...out, sockets: p2sockets(bea, zero) });
  expect(failures, 'a co-editor typing through the reopening').toEqual([]);
});

test('j03-connection: T963-S a refusal with the caret in a table cell, in the middle of a line and in a list item of a note with a table: Esc puts the caret back there, never at the top @p:col-4', async ({ actors, stack }) => {
  const zero = Date.now();
  const { ada, bea, docId } = await p3shaped(actors, stack, P3_SHAPES);
  await actors.requireDistinct(2);
  await bea.observeEditor(docId);
  bea.expectReconnects(12, docId);
  await p2record(bea, docId);
  const sever = bea.sever!;
  const body = ui.body(bea, docId);
  const rounds: unknown[] = [];
  const failures: string[] = [];
  try {
    for (const [shape, text, offset, wanted] of [
      ['table cell', 'cell one', 8, 'cell oneXYZ'],
      ['middle of a line', 'Middle of this line.', 7, 'Middle XYZof this line.'],
      ['list item', 'second item', 11, 'second itemXYZ'],
    ] as const) {
      await p3caret(bea, docId, text, offset);
      await ui.waitAcked(bea, docId, ACK_TIMEOUT);
      const before = await p3lines(bea, docId);
      p2refuse(bea, 'guard');
      sever.blackhole();
      await expect(body, 'the note closes').toHaveAttribute(BODY_BINDING_ATTR, 'unbound', { timeout: 5_000 });
      await bea.page.keyboard.type('Q', { delay: 100 });
      sever.restore();
      await ui.waitBodyLive(bea, docId);
      await bea.page.waitForTimeout(500);
      const heldLines = await p3lines(bea, docId);
      await bea.page.keyboard.press('Escape');
      const place = await p3place(bea, docId);
      await bea.page.keyboard.type('XYZ', { delay: 100 });
      await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
      await expect.poll(async () => JSON.stringify(await p3lines(ada, docId)), { timeout: 5_000 }).toBe(JSON.stringify(await p3lines(bea, docId))).catch(() => undefined);
      const after = await p3lines(bea, docId);
      const adaAfter = await p3lines(ada, docId);
      const landed = after.find((line) => line.includes('XYZ')) ?? null;
      rounds.push({ shape, place, landed, first: after[0], same: JSON.stringify(after) === JSON.stringify(adaAfter) });
      if (JSON.stringify(heldLines) !== JSON.stringify(before)) failures.push(`${shape}: the note changed while Q was held`);
      if (!landed?.includes(wanted)) failures.push(`${shape}: XYZ landed in ${JSON.stringify(landed)}`);
      if (after[0] !== before[0]) failures.push(`${shape}: the first line now reads ${JSON.stringify(after[0])}`);
      if (JSON.stringify(after) !== JSON.stringify(adaAfter)) failures.push(`${shape}: the two windows differ`);
      // Put the note back as it was for the next shape.
      for (let i = 0; i < 3; i += 1) await bea.page.keyboard.press('Backspace');
      await ui.waitAcked(bea, docId, ACK_TIMEOUT).catch(() => undefined);
      await p3dismiss(bea);
    }
  } catch (caught) {
    failures.push(`error: ${(caught as Error).message.split('\n')[0]}`);
  }
  t963report('T963-S', { engine: test.info().project.name, failures, rounds, sockets: p2sockets(bea, zero) });
  expect(failures, 'the caret after Esc in a note with a table').toEqual([]);
});
