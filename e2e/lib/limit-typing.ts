// T9.63 prototype helpers (throwaway, never merged): a window with the limit gate in a given form, its doc sockets
// watched, and the probe of a note at its structure limit.
import type { Actor, Actors } from './actors.ts';
import { BODY_BINDING_ATTR, DOC_SOCKET_PATH, INPUT_REFUSAL_ATTR } from './contract.ts';
import { cookieHeader, openDocClient, type DocClient } from './doc-client.ts';
import { grantDoc } from './grants.ts';
import { prose } from './large-notes.ts';
import { exported, importNote } from './paste.ts';
import { signIn } from './principals.ts';
import type { Stack } from './stack.ts';
import { expect, test, ui } from './test.ts';
import { STRUCT_CAP, TEXT_CHAR_CAP } from '../../packages/protocol/src/limits.ts';

export type Form = 'never' | 'bound' | 'off';
export const FIRST = 'Typing line.';
export const report = (name: string, data: unknown) => console.log(`T963-${name} ${JSON.stringify({ engine: test.info().project.name, ...(data as object) })}`);

export interface Wire { opens: number; refusals: string[]; closes: string[] }

/** A window for `label` with the gate in `form`, its doc sockets watched for opens and refusals. */
export async function windowWith(actors: Actors, label: string, form: Form): Promise<{ actor: Actor; wire: Wire }> {
  const actor = await actors.session(await actors.principal(label));
  await actor.context.addInitScript((gate) => {
    (window as unknown as { __t963: { gate: string } }).__t963 = { gate };
  }, form);
  const wire: Wire = { opens: 0, refusals: [], closes: [] };
  actor.page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith(DOC_SOCKET_PATH)) return;
    wire.opens += 1;
    socket.on('framereceived', ({ payload }) => {
      const text = typeof payload === 'string' ? payload : payload.toString('latin1');
      const at = text.indexOf('write-refused');
      if (at >= 0) wire.refusals.push(text.slice(Math.max(0, at - 6), at + 60).replace(/[^\x20-\x7e]/g, ''));
    });
    socket.on('close', () => wire.closes.push(String(Date.now())));
  });
  // A refusal in the base reopens the socket; declared so the suite's own invariant does not decide the leg.
  actor.expectReconnects(60);
  return { actor, wire };
}

/** The page's count of the note (the prototype's hook): characters and structs as the DocDO counts them. */
export const held = (actor: Actor) => actor.page.evaluate(() => {
  const probe = (window as unknown as { __t963?: { held?: () => { chars: number; structs: number }; log?: string[] } }).__t963;
  return probe?.held?.() ?? null;
});
export const gateLog = (actor: Actor) => actor.page.evaluate(() => (window as unknown as { __t963?: { log?: string[] } }).__t963?.log?.slice(-40) ?? []);

/** Every change of the body's binding state, in the page, from now on. */
export async function watchBody(actor: Actor, docId: string): Promise<() => Promise<string[]>> {
  await actor.page.evaluate(({ attr, docId }) => {
    const seen: string[] = [];
    (window as unknown as { __bodyStates: string[] }).__bodyStates = seen;
    let last = '';
    const scan = () => {
      const body = document.querySelector(`[data-doc-id="${docId}"] [${attr}]`);
      const state = body?.getAttribute(attr) ?? 'none';
      if (state !== last) seen.push((last = state));
    };
    new MutationObserver(scan).observe(document.body, { subtree: true, attributes: true, attributeFilter: [attr], childList: true });
    scan();
  }, { attr: BODY_BINDING_ATTR, docId });
  return () => actor.page.evaluate(() => (window as unknown as { __bodyStates: string[] }).__bodyStates.slice());
}

/** The first line of the note as the page shows it, and its length. */
export const firstLine = (actor: Actor, docId: string) => ui.body(actor, docId).locator('p').first().evaluate((p) => p.textContent ?? '');

/**
 * Ada's own note, `room` characters under the text limit, open in her window with the caret at the end of its first
 * line: imported a little under the limit (with `tail` after it), then padded by typing into that line.
 */
export async function noteAtTextLimit(actors: Actors, stack: Stack, form: Form, room: number, tail = '') {
  const { actor: ada, wire } = await windowWith(actors, 'ada', form);
  const parts = [FIRST];
  let total = FIRST.length;
  for (let i = 0; total < TEXT_CHAR_CAP - 4_000; i += 1) {
    const paragraph = prose(i, 280);
    parts.push(paragraph);
    total += paragraph.length;
  }
  const docId = await importNote(ada, stack, 'At the limit', parts.join('\n\n') + tail);
  await ada.goto(`/d/${docId}`);
  await ui.waitBodyLive(ada, docId, 240_000);
  await ada.observeEditor(docId);
  await ui.body(ada, docId).locator('p').first().click();
  await ada.page.keyboard.press('End');
  const count = await held(ada);
  expect(count, 'the prototype counts the note').not.toBeNull();
  await ada.page.keyboard.insertText('p'.repeat(TEXT_CHAR_CAP - count!.chars - room));
  await ui.waitAcked(ada, docId, 60_000);
  expect((await held(ada))!.chars, `declared setup: the note is ${room} characters under its limit`).toBe(TEXT_CHAR_CAP - room);
  const bodyStates = await watchBody(ada, docId);
  return { ada, wire, docId, bodyStates, opensBefore: wire.opens, refusalsBefore: wire.refusals.length };
}

/** The structs of a client's copy: the DocDO's count for a note with no payloads. */
export const structs = (client: DocClient) => [...client.doc.store.clients.values()].reduce((sum, list) => sum + list.length, 0);

/** Ben appends short paragraphs, each batch acked, until the note's structs reach `target` (at most a paragraph past it). */
export async function fillTo(ben: DocClient, target: number): Promise<void> {
  let per = 5;
  let n = 0;
  for (let count = structs(ben); count < target; ) {
    const batch = Math.max(1, Math.min(1_000, Math.floor(((target - count) / per) * 0.9)));
    ben.paragraphs(Array.from({ length: batch }, () => `Filler ${n++}`));
    await ben.acked();
    const after = structs(ben);
    per = Math.max(1, Math.ceil((after - count) / batch));
    count = after;
  }
}

// The experiment's step 1: a note at its structure limit, keys typed in the middle of a line at 150 ms, and after each
// refusal the person clicks back where she was (what giving the caret back would do). Refusals, time, what landed.
export function structureProbe(form: Form): void {
  for (const extra of [0, 1, 2, 3, 4]) {
    test(`j01-limit-structure: probe a note at its structure limit (${extra}), keys in the middle of a line, the caret given back after each refusal [${form}] @p:col-1`, async ({ actors, stack }) => {
      test.setTimeout(600_000);
      const { actor: ada, wire } = await windowWith(actors, 'ada', form);
      // Each bold word shifts where the filled note lands under the cap.
      const markdown = [`${FIRST} middle words here${' **b**'.repeat(extra)}`, 'Second line.'].join('\n\n');
      const docId = await importNote(ada, stack, 'Structure limit', markdown);
      const principal = await actors.principal('ben');
      await grantDoc(ada, docId, principal);
      const ben = await openDocClient(stack.baseUrl, docId, cookieHeader(await signIn(stack.baseUrl, principal)));
      const out: Record<string, unknown> = { form, extra };
      try {
        await ben.synced;
        await fillTo(ben, STRUCT_CAP - 4);
        out.server = structs(ben);
        await ada.goto(`/d/${docId}`);
        await ui.waitBodyLive(ada, docId, 240_000);
        out.window = await held(ada);
        const opensBefore = wire.opens;
        const refusalsBefore = wire.refusals.length;
        const bodyStates = await watchBody(ada, docId);
        const place = async () => {
          await ui.body(ada, docId).locator('p').first().click();
          await ada.page.keyboard.press('Home');
          for (let i = 0; i < 13; i += 1) await ada.page.keyboard.press('ArrowRight');
        };
        await place();
        const letters = 'abcdefghijklmnopqrst';
        const started = Date.now();
        let rebinds = 0;
        for (const letter of letters) {
          const states = (await bodyStates()).length;
          await ada.page.keyboard.press(letter);
          await ada.page.waitForTimeout(150);
          if ((await bodyStates()).length !== states) {
            rebinds += 1;
            await ui.waitBodyLive(ada, docId, 240_000);
            await place();
          }
          if (Date.now() - started > 240_000) break;
        }
        out.ms = Date.now() - started;
        out.rebinds = rebinds;
        await ada.page.waitForTimeout(1_000);
        await ui.waitBodyLive(ada, docId, 240_000).catch(() => undefined);
        await ui.waitAcked(ada, docId, 30_000).catch(() => undefined);
        out.refusals = wire.refusals.slice(refusalsBefore);
        out.opens = wire.opens - opensBefore;
        out.line = (await firstLine(ada, docId)).slice(0, 60);
        out.served = (await exported(ada, docId)).split('\n')[0]?.slice(0, 60);
        out.windowAfter = await held(ada);
        out.notice = await ada.page.locator(`[${INPUT_REFUSAL_ATTR}]`).textContent().catch(() => null);
        out.log = await gateLog(ada);
      } catch (caught) {
        out.error = (caught as Error).message.split('\n')[0];
      } finally {
        ben.close();
      }
      report('structure', out);
      // The rule that must hold in every form: nothing typed is saved anywhere but where she typed it.
      const served = String(out.served ?? '');
      expect(served.startsWith('Typing line. '), 'the line starts as it did').toBe(true);
      expect(/^Typing line\. [a-t]*middle words here/.test(served), 'every saved key is where she typed it, in order').toBe(true);
    });
  }
}
