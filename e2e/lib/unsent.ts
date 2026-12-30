// j03-unsent and j03-unsent-refused (A§10.6): edits the DocDO never acked, kept on the device, sent once when Moss
// opens again, or offered back. A closed or killed tab is a page of the same context closed with its frames undelivered;
// the same context's next page is the next open of Moss on that device (one browser profile, one IndexedDB).
import type { Locator } from '@playwright/test';
import * as Y from 'yjs';
import { Actor, type Actors, type Viewport } from './actors.ts';
import { CONNECTION_ATTR, UNSENT_DEVICE_ATTR, UNSENT_HANDBACK_ATTR, paneSelector } from './contract.ts';
import { cookieHeader, openDocClient, type DocClient } from './doc-client.ts';
import { signIn, type Principal } from './principals.ts';
import type { Stack } from './stack.ts';
import { Telemetry } from './telemetry.ts';
import { expect, ui } from './test.ts';
import { UNSENT_DB, UNSENT_STORE } from '../../packages/protocol/src/unsent.ts';

export const SEND_TIMEOUT = 30_000;

/** A note of the person's own, made through POST /api/docs, open and live in a severable window. */
export async function ownNote(actors: Actors, stack: Stack, { markdown = 'Shared line.', title = 'Unsent', viewport, principal, before }: {
  markdown?: string; title?: string; viewport?: Viewport; principal?: Principal; before?: (actor: Actor) => Promise<void>;
} = {}): Promise<{ ada: Actor; docId: string }> {
  const ada = await actors.session(principal ?? await actors.principal('ada'), { severable: true, ...(viewport ? { viewport } : {}) });
  if (before) await before(ada);
  const docId = await makeNote(ada, stack, markdown, title);
  await ada.goto(`/d/${docId}`);
  await ui.waitLive(ada, docId);
  await ui.waitAcked(ada, docId);
  return { ada, docId };
}

/** Another note of the actor's, through the same API. */
export async function makeNote(actor: Actor, stack: Stack, markdown: string, title = 'Unsent'): Promise<string> {
  const made = await actor.context.request.post('/api/docs', { headers: { origin: stack.baseUrl }, data: { title, markdown }, timeout: 15_000 });
  expect(made.status(), 'declared setup: the note is made').toBe(201);
  return ((await made.json()) as { doc: { id: string } }).doc.id;
}

/**
 * The next open of Moss on the same device: a new page of the actor's context (its cookies, its IndexedDB), landed
 * on `path›. Its doc sockets still run through the context's sever.
 */
export async function reopen(actors: Actors, from: Actor, path: string, label: string): Promise<Actor> {
  const page = await from.context.newPage();
  const telemetry = Telemetry.install(page, { routed: !!from.sever });
  await telemetry.ready;
  // The context's routed sockets are counted on the actor that made its sever: a new page is a new document there.
  from.telemetry.epoch += 1;
  const actor = new Actor(actors, label, from.context, page, telemetry, from.principal, from.sever);
  actors.list.push(actor);
  await actor.goto(path);
  return actor;
}

/** Init script: no page-lifecycle event reaches the app, as when iOS kills a backgrounded tab. */
export function swallowLifecycle(): void {
  const swallow = (event: Event) => event.stopImmediatePropagation();
  for (const type of ['pagehide', 'beforeunload', 'unload', 'visibilitychange', 'freeze']) {
    window.addEventListener(type, swallow, true);
    document.addEventListener(type, swallow, true);
  }
}

/** Init script: the browser refuses this site storage (Lockdown Mode, a blocked frame, a policy). */
export function denyStorage(): void {
  IDBFactory.prototype.open = function open(): IDBOpenDBRequest {
    throw new DOMException('The user denied permission to access the database.', 'SecurityError');
  };
}

export interface Stored { pending: number; handedBack: number }

/** The edits this device keeps, read from IndexedDB without creating the database when it is not there. */
export const storedEdits = (actor: Actor): Promise<Stored | null> =>
  actor.page.evaluate(({ name, store }) => new Promise<Stored | null>((resolve) => {
    let fresh = false;
    const request = indexedDB.open(name);
    request.onupgradeneeded = () => {
      fresh = true;
      request.transaction?.abort();
    };
    request.onerror = () => resolve(fresh ? { pending: 0, handedBack: 0 } : null);
    request.onsuccess = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(store)) {
        db.close();
        resolve({ pending: 0, handedBack: 0 });
        return;
      }
      const all = db.transaction(store).objectStore(store).getAll();
      all.onsuccess = () => {
        const rows = all.result as { state: string }[];
        db.close();
        resolve({ pending: rows.filter((row) => row.state === 'pending').length, handedBack: rows.filter((row) => row.state === 'handed-back').length });
      };
      all.onerror = () => resolve(null);
    };
  }), { name: UNSENT_DB, store: UNSENT_STORE });

/**
 * Rewrites every kept record as a bundle of client protocol `protocol› would have stored it: the words an older
 * bundle left on the device. Returns how many it rewrote.
 */
export const ageKept = (actor: Actor, protocol: number): Promise<number> =>
  actor.page.evaluate(({ name, store, protocol }) => new Promise<number>((resolve, reject) => {
    const request = indexedDB.open(name);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      const db = request.result;
      const tx = db.transaction(store, 'readwrite');
      const rows = tx.objectStore(store).getAll();
      let rewritten = 0;
      rows.onsuccess = () => {
        for (const row of rows.result as { protocol: number }[]) {
          tx.objectStore(store).put({ ...row, protocol });
          rewritten += 1;
        }
      };
      tx.oncomplete = () => {
        db.close();
        resolve(rewritten);
      };
      tx.onerror = () => reject(tx.error);
    };
  }), { name: UNSENT_DB, store: UNSENT_STORE, protocol });

/** How many edits are kept in each state, as none or some: the device keeps one record per write. */
export interface Kept { pending: 0 | 'some'; handedBack: 0 | 'some' }
const some = (n: number): 0 | 'some' => (n > 0 ? 'some' : 0);

export async function expectStored(actor: Actor, want: Kept, message: string, timeout = SEND_TIMEOUT): Promise<void> {
  await expect.poll(async () => {
    const stored = await storedEdits(actor);
    return stored && { pending: some(stored.pending), handedBack: some(stored.handedBack) };
  }, { message, timeout }).toEqual(want);
}

/** Waits until the device keeps at least one unsent edit. */
export async function expectKept(actor: Actor, message: string): Promise<void> {
  await expect.poll(async () => (await storedEdits(actor))?.pending ?? 0, { message, timeout: 10_000 }).toBeGreaterThan(0);
}

/** A fresh doc client of `principal›: the server's copy of the note. */
export async function serverCopy(stack: Stack, principal: Principal, docId: string): Promise<DocClient> {
  const client = await openDocClient(stack.baseUrl, docId, cookieHeader(await signIn(stack.baseUrl, principal)));
  await client.synced;
  return client;
}

/**
 * Every string in a shared type, blocks first to last: read from Yjs, not through a headless editor, which knows none of
 * Moss's decorator nodes (a code block) and so would drop the update that made one.
 */
function yText(type: Y.XmlText | Y.XmlElement): string {
  if (type instanceof Y.XmlElement) return type.toArray().map((child) => (child instanceof Y.XmlText || child instanceof Y.XmlElement ? yText(child) : '')).join('');
  return (type.toDelta() as { insert: unknown }[]).map(({ insert }) =>
    typeof insert === 'string' ? insert : insert instanceof Y.XmlText || insert instanceof Y.XmlElement ? `\n${yText(insert)}` : '').join('');
}

export async function serverText(stack: Stack, principal: Principal, docId: string): Promise<{ title: string; body: string }> {
  const client = await serverCopy(stack, principal, docId);
  try {
    return { title: client.doc.getText('title').toString(), body: yText(client.doc.get('root', Y.XmlText)) };
  } finally {
    client.close();
  }
}

/** The connection indicator's word on where this note's unacked edits are kept. */
export const keptWhere = (actor: Actor, docId: string): Locator =>
  actor.page.locator(`${paneSelector(docId)} [${CONNECTION_ATTR}]`).first();

export const expectKeptOn = (actor: Actor, docId: string, where: 'kept' | 'window') =>
  expect(keptWhere(actor, docId), `${actor.label}: unacked edits are kept ${where === 'kept' ? 'on the device' : 'in this window only'}`).toHaveAttribute(UNSENT_DEVICE_ATTR, where, { timeout: 15_000 });

/**
 * The text offered back for `reason› in Recover unsaved text, opened from the lead notice when the card is behind it,
 * with Show text pressed. Returns the entry.
 */
export async function handedBackEntry(actor: Actor, reason: string): Promise<Locator> {
  const entry = actor.page.locator(`[${UNSENT_HANDBACK_ATTR}="${reason}"]`).first();
  const disclose = actor.page.getByRole('button', { name: /^Recover unsaved text/ }).first();
  await expect(async () => {
    if (!(await entry.isVisible()) && (await disclose.isVisible())) await disclose.click({ timeout: 2_000 });
    await expect(entry).toBeVisible({ timeout: 2_000 });
  }, `${actor.label}: the words are offered back (${reason})`).toPass({ timeout: SEND_TIMEOUT });
  const show = entry.getByRole('button', { name: 'Show text', exact: true });
  if (await show.isVisible()) await show.click();
  return entry;
}

/**
 * Types at the end of the body without recording it for invariant 7: for words meant never to land (offered back
 * instead) or to land as the merge decides (a line a co-editor deleted).
 */
export async function typeUnrecorded(actor: Actor, docId: string, text: string): Promise<void> {
  await expect(async () => {
    await ui.body(actor, docId).click();
    expect(await ui.body(actor, docId).evaluate((element) => element.contains(document.activeElement))).toBe(true);
  }).toPass({ timeout: 10_000 });
  await actor.page.keyboard.press(ui.toEnd);
  await actor.page.keyboard.type(text);
}

/** How many times `needle› occurs in `haystack›. */
export const count = (haystack: string, needle: string): number => haystack.split(needle).length - 1;
