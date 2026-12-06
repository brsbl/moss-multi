// j01-paste helpers: pasting into a shared note through a real clipboard event and reading what the server and each
// screen then hold. The notes and the reference imports are created through POST /api/docs as declared setup.
import type { LexicalEditor } from 'lexical';
import { CLIENT_FRAME_MAX_BYTES } from '../../packages/protocol/src/limits.ts';
import type { Actor, Actors } from './actors.ts';
import { APP_STATE_ATTR, DOC_SOCKET_PATH, INPUT_REFUSAL_ATTR } from './contract.ts';
import { grantDoc } from './grants.ts';
import type { Stack } from './stack.ts';
import { expect, ui } from './test.ts';

/** Past the undo capture window (1 s), so the next edit is its own step. */
export const NEW_STEP_MS = 1_500;
/**
 * The longest a large paste may hold the tab at a time (T3.S6), on a runner of the reference speed. 2 s is the local
 * target. On CI runners the bound is 5 s per the M3 coordinator ruling: run 37642539162 measured one 2.5-3.0 s stall per
 * paste leg there. A loaded runner is slower at everything, so the bound is scaled by `runnerSlowdown`, measured in
 * the same page around the paste.
 */
export const MAX_STALL_MS = process.env.CI ? 5_000 : 2_000;
/** The most `runnerSlowdown` scales a stall bound by: past it, a stall fails however loaded the runner is. */
export const MAX_SLOWDOWN = 2.5;
/**
 * The calibration (`calibrationMs`) on an ordinary CI runner, per engine, in ms: about the 75th percentile of the
 * paste shards of full lane 38325253546 (chromium 17-44 ms, median 31; WebKit 26-76 ms, median 39), so ordinary noise
 * scales nothing. Locally the bound is not scaled.
 */
export const CALIBRATION_REFERENCE_MS: Record<string, number> = { chromium: 40, webkit: 45 };
export const UNDO = 'ControlOrMeta+z';
export const REDO = 'ControlOrMeta+Shift+z';

export async function importNote(actor: Actor, stack: Stack, title: string, markdown?: string): Promise<string> {
  const response = await actor.context.request.post('/api/docs', {
    headers: { origin: stack.baseUrl },
    data: markdown === undefined ? { title } : { title, markdown },
    timeout: 120_000,
  });
  expect(response.status(), `declared setup: ${title} is imported`).toBe(201);
  return ((await response.json()) as { doc: { id: string } }).doc.id;
}

export async function exported(actor: Actor, docId: string): Promise<string> {
  const response = await actor.context.request.get(`/api/docs/${docId}/content`, { timeout: 120_000 });
  expect(response.status()).toBe(200);
  return response.text();
}

/** What the server's import makes of `markdown`, through a throwaway note. */
export async function normalized(actor: Actor, stack: Stack, markdown: string): Promise<string> {
  return exported(actor, await importNote(actor, stack, 'Reference', markdown));
}

/**
 * Length and hash of the body's text as Lexical holds it; null while the page is too busy to answer in 10 s (a peer
 * applying a large paste), so a poll asks again.
 */
export const fingerprint = (actor: Actor, docId: string) =>
  ui.body(actor, docId).evaluate((element) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    const text = editor.getEditorState().read(() => editor.getEditorState()._nodeMap.get('root')!.getTextContent());
    let sum = 0;
    for (let i = 0; i < text.length; i += 1) sum = (sum * 31 + text.charCodeAt(i)) >>> 0;
    return { length: text.length, sum };
  }).catch((error: Error) => {
    if (error.name === 'TimeoutError') return null;
    throw error;
  });

/**
 * A real clipboard paste of plain text, as from a text editor (no text/markdown or HTML flavor). Resolves with the
 * milliseconds from the paste to the next painted frame: how long the tab was busy with it.
 */
export async function pastePlain(actor: Actor, docId: string, text: string): Promise<number> {
  return ui.body(actor, docId).evaluate((element, value) => {
    const data = new DataTransfer();
    data.setData('text/plain', value);
    const started = performance.now();
    element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: data }));
    return new Promise<number>((done) => requestAnimationFrame(() => setTimeout(() => done(performance.now() - started), 0)));
  }, text);
}

/**
 * A fixed piece of main-thread work shaped like a paste batch: 2,000 paragraphs built, laid out and dropped in a blank
 * frame of their own (so the note's size does not change it), and 200,000 small objects made and read. The median of
 * five runs, in ms.
 */
export const calibrationMs = (actor: Actor): Promise<number> =>
  actor.page.evaluate(() => {
    const frame = document.createElement('iframe');
    frame.style.cssText = 'position:fixed;left:-20000px;top:0;width:640px;height:400px;border:0';
    frame.setAttribute('aria-hidden', 'true');
    document.body.appendChild(frame);
    const runs: number[] = [];
    try {
      const doc = frame.contentDocument!;
      for (let run = 0; run < 5; run += 1) {
        const started = performance.now();
        const host = doc.createElement('div');
        for (let i = 0; i < 2_000; i += 1) {
          const paragraph = doc.createElement('p');
          paragraph.textContent = `Calibration paragraph ${i} ${'x'.repeat(i % 48)}`;
          host.appendChild(paragraph);
        }
        doc.body.appendChild(host);
        void host.offsetHeight;
        host.remove();
        const items: { i: number; text: string }[] = [];
        let length = 0;
        for (let i = 0; i < 200_000; i += 1) {
          items.push({ i, text: String(i) });
          length += items[i].text.length;
        }
        if (length < 0) throw new Error('unreachable');
        runs.push(performance.now() - started);
      }
    } finally {
      frame.remove();
    }
    runs.sort((a, b) => a - b);
    return runs[2];
  });

/** How much slower this runner is than the reference, now, from 1 to MAX_SLOWDOWN; 1 off CI. */
export async function runnerSlowdown(actor: Actor): Promise<{ factor: number; ms: number }> {
  const ms = await calibrationMs(actor);
  const engine = actor.page.context().browser()?.browserType().name() ?? 'chromium';
  const reference = CALIBRATION_REFERENCE_MS[engine] ?? CALIBRATION_REFERENCE_MS.chromium;
  const factor = process.env.CI ? Math.min(MAX_SLOWDOWN, Math.max(1, ms / reference)) : 1;
  console.log(`paste calibration (${engine}): ${ms.toFixed(1)} ms, reference ${reference} ms, slowdown ${factor.toFixed(2)}`);
  return { factor, ms };
}

/** The slower of the runner's speed before and after a paste leg. */
const slower = (a: { factor: number; ms: number }, b: { factor: number; ms: number }) => (b.factor > a.factor ? b : a);

/** What Ada's doc sockets do on the wire: the largest frame sent, how many sockets opened, and how each closed. */
export interface Wire {
  largestFrame: number;
  opened: number;
  closes: string[];
  /** The collaborator's doc socket closes, so a reopen of theirs names its cause too. */
  peer?: Wire;
}

const CLOSE_LOG = 'qa-doc-socket-close';

/** Watches the doc sockets `actor`'s page opens from now on; call before the page loads the app. */
async function watchWire(actor: Actor): Promise<Wire> {
  const wire: Wire = { largestFrame: 0, opened: 0, closes: [] };
  actor.page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith(DOC_SOCKET_PATH)) return;
    wire.opened += 1;
    socket.on('framesent', ({ payload }) => {
      wire.largestFrame = Math.max(wire.largestFrame, typeof payload === 'string' ? Buffer.byteLength(payload) : payload.byteLength);
    });
  });
  actor.page.on('console', (message) => {
    if (message.text().startsWith(CLOSE_LOG)) wire.closes.push(message.text().slice(CLOSE_LOG.length + 1));
  });
  // Each doc socket's close code and reason, so a reopen names its cause.
  await actor.page.addInitScript(({ path, log }) => {
    const Native = window.WebSocket;
    window.WebSocket = class extends Native {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        if (!String(url).includes(path)) return;
        Native.prototype.addEventListener.call(this, 'close', (event: Event) => {
          const { code, reason } = event as CloseEvent;
          console.log(`${log} ${code} ${reason} at ${Math.round(performance.now())} ms`);
        });
      }

      // A close the page asks for, logged with the code it asks for: a 1006 the browser reports may follow it.
      override close(code?: number, reason?: string): void {
        if (this.url.includes(path)) console.log(`${log} asked ${code ?? '-'} ${reason ?? ''} at ${Math.round(performance.now())} ms`);
        super.close(code, reason);
      }
    };
  }, { path: DOC_SOCKET_PATH, log: CLOSE_LOG });
  return wire;
}

/** Every frame Ada sent fit the client frame cap, and her doc socket never closed (a 1013 reconnects). */
export function expectWire(wire: Wire): void {
  expect(wire.largestFrame, 'no frame the client sends exceeds the frame cap').toBeLessThanOrEqual(CLIENT_FRAME_MAX_BYTES);
  expect(wire.opened, `the doc socket never closed and reopened (closes: ${wire.closes.join('; ') || 'none seen'})`).toBe(1);
  if (wire.peer) expect(wire.peer.closes, "the collaborator's doc socket never closed").toEqual([]);
}

/** A tick gap past this counts toward the total time the tab was held (`Stall.heldMs`). */
const HELD_GAP_MS = 200;

type StallProbe = {
  __stall: number; __stallAt: number; __stallStart: number; __held: number; __stallTimer?: ReturnType<typeof setInterval>;
  __loaf?: PerformanceEntry[]; __loafObserver?: PerformanceObserver;
};

/**
 * Starts measuring the longest the page's main thread is held (the gap between 25 ms ticks, less the 25 ms), the total
 * of the gaps past HELD_GAP_MS, and, where the engine has them, the long animation frames.
 */
export async function watchStalls(actor: Actor): Promise<void> {
  await actor.page.evaluate((heldGap) => {
    const probe = window as unknown as StallProbe;
    clearInterval(probe.__stallTimer);
    probe.__loafObserver?.disconnect();
    probe.__stall = 0;
    probe.__stallAt = 0;
    probe.__held = 0;
    probe.__loaf = [];
    if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
      probe.__loafObserver = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) if (entry.duration > heldGap) probe.__loaf!.push(entry);
      });
      probe.__loafObserver.observe({ type: 'long-animation-frame' });
    }
    const start = performance.now();
    probe.__stallStart = start;
    let last = start;
    probe.__stallTimer = setInterval(() => {
      const now = performance.now();
      const gap = now - last - 25;
      if (gap > heldGap) probe.__held += gap;
      if (gap > probe.__stall) {
        probe.__stall = gap;
        probe.__stallAt = last - start;
      }
      last = now;
    }, 25);
  }, HELD_GAP_MS);
}

export interface Stall {
  /** The longest gap, in ms, and when it began (ms from watchStalls). */
  ms: number;
  at: number;
  /** The sum of the gaps past HELD_GAP_MS, in ms. */
  heldMs: number;
  /** The paste's measures and marks (`moss-paste-*`, `moss-sync-*`) that overlap the longest gap. */
  during: string;
  /** Every `moss-paste-*` measure and mark since watchStalls, times from its start. */
  batches: string;
  /** The long animation frames overlapping the longest gap (Chromium; WebKit has none). */
  frames: string;
}

/** The longest stall since watchStalls and what ran in it (Stall); measuring stops. */
export const longestStall = (actor: Actor): Promise<Stall> =>
  actor.page.evaluate(() => {
    const probe = window as unknown as StallProbe;
    clearInterval(probe.__stallTimer);
    probe.__loafObserver?.disconnect();
    const origin = probe.__stallStart;
    const from = origin + probe.__stallAt;
    const to = from + probe.__stall + 25;
    const ms = (value: number) => Math.round(value);
    const describe = (entry: PerformanceEntry, base: number) => {
      const { detail } = entry as PerformanceMark;
      const more = detail ? ` ${JSON.stringify(detail)}` : '';
      return entry.entryType === 'mark'
        ? `${entry.name} at ${ms(entry.startTime - base)} ms${more}`
        : `${entry.name} at ${ms(entry.startTime - base)} ms for ${ms(entry.duration)} ms${more}`;
    };
    const entries = [...performance.getEntriesByType('measure'), ...performance.getEntriesByType('mark')]
      .filter((entry) => /^moss-(paste|sync)-/.test(entry.name))
      .sort((a, b) => a.startTime - b.startTime);
    // Measures that overlap the stall, and marks in it or in the second before it.
    const during = entries
      .filter((entry) => entry.startTime < to && entry.startTime + entry.duration > from - (entry.entryType === 'mark' ? 1_000 : 0))
      .map((entry) => describe(entry, from))
      .join(', ');
    const batches = entries
      .filter((entry) => entry.name.startsWith('moss-paste-') && entry.startTime >= origin)
      .map((entry) => describe(entry, origin))
      .join('; ');
    type Script = { invoker: string; sourceURL: string; sourceFunctionName: string; duration: number; forcedStyleAndLayoutDuration: number };
    type Frame = PerformanceEntry & { renderStart: number; styleAndLayoutStart: number; scripts: Script[] };
    const frames = ((probe.__loaf ?? []) as Frame[])
      .filter((frame) => frame.startTime < to && frame.startTime + frame.duration > from)
      .map((frame) => {
        const scripts = frame.scripts
          .filter((script) => script.duration >= 20)
          .map((script) => `${script.invoker || '?'} ${script.sourceFunctionName || ''}@${(script.sourceURL || '').split('/').pop()} ${ms(script.duration)} ms (forced style and layout ${ms(script.forcedStyleAndLayoutDuration)} ms)`)
          .join(', ');
        const render = frame.renderStart
          ? `render at +${ms(frame.renderStart - frame.startTime)} ms, style and layout at +${ms(frame.styleAndLayoutStart - frame.startTime)} ms`
          : 'no render';
        return `frame at ${ms(frame.startTime - from)} ms for ${ms(frame.duration)} ms (${render}; scripts: ${scripts || 'none over 20 ms'})`;
      })
      .join('; ');
    return {
      ms: ms(probe.__stall), at: ms(probe.__stallAt), heldMs: ms(probe.__held),
      during: during || 'no paste batch', batches: batches || 'none', frames: frames || 'none recorded',
    };
  });

/**
 * With `severablePeer`, Ben's doc sockets run through a sever proxy, so a test can hold his edits in flight; with
 * `severableOwner`, Ada's do, so a test can hold what reaches her. `prepare`
 * runs once the note exists, before Ada or Ben open it. `references` are normalized (imported and exported) before
 * either opens it too: a large import holds the local stack's one workerd thread for seconds, and an open note's
 * socket, unanswered that long, closed on its 12 s heartbeat (j01-paste-list, CI).
 */
export async function setup<R extends Record<string, string> = Record<never, string>>(
  actors: Actors, stack: Stack, markdown?: string,
  { elsewhere = false, severablePeer = false, severableOwner = false, prepare, references }: {
    elsewhere?: boolean; severablePeer?: boolean; severableOwner?: boolean; prepare?: (ada: Actor, docId: string) => Promise<void>; references?: R;
  } = {},
) {
  const ada = await actors.session(await actors.principal('ada'), { severable: severableOwner });
  const normal = {} as Record<string, string>;
  for (const [name, reference] of Object.entries(references ?? {})) normal[name] = await normalized(ada, stack, reference);
  const docId = await importNote(ada, stack, 'Paste target', markdown);
  const otherId = elsewhere ? await importNote(ada, stack, 'Elsewhere', 'Another note.') : '';
  const principal = await actors.principal('ben');
  await grantDoc(ada, docId, principal);
  await prepare?.(ada, docId);
  const wire = await watchWire(ada);
  await ada.goto(`/d/${docId}`);
  const ben = await actors.session(principal, { severable: severablePeer });
  wire.peer = await watchWire(ben);
  await ben.goto(`/d/${docId}`);
  await ben.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached' });
  for (const actor of [ada, ben]) {
    await ui.waitLive(actor, docId);
    await actor.observeEditor(docId);
  }
  return { ada, ben, docId, otherId, wire, want: normal as R };
}

/**
 * Pastes `pasted` at the caret, then checks: the export is `whole`; Ben's body equals Ada's; typing lands after the
 * paste (`typed`); one undo removes the typing and the next the whole paste (`before`), for both; one redo brings the
 * paste back and the next the typing. With `maxStallMs`, the main thread is never held longer than that at a time
 * while the paste lands, and with `maxHeldMs` never longer than that in all (the sum of its holds past 200 ms, so a
 * hold split in two still counts whole); with `wire`, no frame passes the frame cap and the doc socket never closes,
 * through the paste, its undo and its redo. `history: false` stops after the typing: a paste just under the structure
 * limit leaves no room for its own redo, since an undone paste's structs stay in the note's history (A§5.1).
 */
export async function pasteAndCheck(
  { ada, ben, docId, wire }: { ada: Actor; ben: Actor; docId: string; wire?: Wire },
  pasted: string,
  want: { whole: string; typed: string },
  timeout: number,
  { maxBusyMs = Infinity, maxStallMs = Infinity, maxHeldMs = Infinity, history = true }: { maxBusyMs?: number; maxStallMs?: number; maxHeldMs?: number; history?: boolean } = {},
): Promise<number> {
  await ui.waitAcked(ada, docId, timeout);
  const before = await exported(ada, docId);
  const empty = await fingerprint(ada, docId);
  await ada.page.waitForTimeout(NEW_STEP_MS);

  const speedBefore = await runnerSlowdown(ada);
  await watchStalls(ada);
  // The collaborator's tab applies the same paste: timed too, printed only.
  await watchStalls(ben);
  const busyMs = await pastePlain(ada, docId, pasted);
  await ui.waitAcked(ada, docId, timeout);
  await expect.poll(() => exported(ada, docId), { message: 'every pasted character lands in the doc', timeout }).toBe(want.whole);
  const stall = await longestStall(ada);
  const runner = slower(speedBefore, await runnerSlowdown(ada));
  const scaled = (bound: number) => Math.round(bound * runner.factor);
  const speed = `the runner ran the calibration in ${runner.ms.toFixed(0)} ms, ${runner.factor.toFixed(2)}x the reference`;
  console.log(`paste stall: ${stall.ms} ms of ${scaled(maxStallMs)} allowed, held ${stall.heldMs} ms in all of ${scaled(maxHeldMs)}, busy ${Math.round(busyMs)} ms (${speed}; during: ${stall.during})`);
  console.log(`paste batches: ${stall.batches}`);
  console.log(`paste long frames: ${stall.frames}`);
  expect(busyMs, `the paste keeps the tab responsive (${speed})`).toBeLessThan(scaled(maxBusyMs));
  expect(stall.ms, `the tab is never held longer than ${scaled(maxStallMs)} ms at a time while the paste lands (the longest began ${stall.at} ms after the paste, held ${stall.heldMs} ms in all, during: ${stall.during}; long frames: ${stall.frames}; batches: ${stall.batches}; socket closes: ${wire?.closes.join(', ') || 'none seen'}; ${speed})`).toBeLessThanOrEqual(scaled(maxStallMs));
  expect(stall.heldMs, `the tab is held no longer than ${scaled(maxHeldMs)} ms in all while the paste lands (${speed})`).toBeLessThanOrEqual(scaled(maxHeldMs));
  const pastedPrint = await fingerprint(ada, docId);
  await expect.poll(() => fingerprint(ben, docId), { message: 'the collaborator sees the whole paste', timeout }).toEqual(pastedPrint);
  const peer = await longestStall(ben);
  console.log(`paste stall (collaborator): ${peer.ms} ms, held ${peer.heldMs} ms in all (long frames: ${peer.frames})`);

  await ada.page.waitForTimeout(NEW_STEP_MS);
  await ada.page.keyboard.type('Z');
  await ui.waitAcked(ada, docId, timeout);
  await expect.poll(() => exported(ada, docId), { message: 'the caret ends after the paste', timeout }).toBe(want.typed);
  if (!history) {
    if (wire) expectWire(wire);
    return busyMs;
  }

  await ada.page.waitForTimeout(NEW_STEP_MS);
  await ada.page.keyboard.press(UNDO);
  await ui.waitAcked(ada, docId, timeout);
  await expect.poll(() => exported(ada, docId), { message: 'the first undo removes only the typing', timeout }).toBe(want.whole);
  await ada.page.keyboard.press(UNDO);
  await ui.waitAcked(ada, docId, timeout);
  await expect.poll(() => exported(ada, docId), { message: 'one more undo removes the whole paste', timeout }).toBe(before);
  await expect.poll(() => fingerprint(ben, docId), { message: 'the collaborator sees the paste undone', timeout }).toEqual(empty);

  await ada.page.keyboard.press(REDO);
  await ui.waitAcked(ada, docId, timeout);
  await expect.poll(() => exported(ada, docId), { message: 'one redo brings the whole paste back to the server', timeout }).toBe(want.whole);
  await expect.poll(() => fingerprint(ben, docId), { message: 'the collaborator sees the paste redone', timeout }).toEqual(pastedPrint);

  // Redoing the paste keeps the redo chain: the typing undone after it comes back too.
  await ada.page.keyboard.press(REDO);
  await ui.waitAcked(ada, docId, timeout);
  await expect.poll(() => exported(ada, docId), { message: 'the next redo brings the typing back after the paste', timeout }).toBe(want.typed);
  if (wire) expectWire(wire);
  return busyMs;
}

/** A fenced block of `language` holding about `bytes` of `line(i)` lines. */
export function fence(language: string, bytes: number, line: (i: number) => string): string {
  const lines: string[] = [];
  for (let size = 0, i = 0; size < bytes; i += 1) {
    const next = line(i);
    lines.push(next);
    size += next.length + 1;
  }
  return `\`\`\`${language}\n${lines.join('\n')}\n\`\`\``;
}

/** What the refusal band says past the text limit, the structure limit, and the stored bytes or the frame cap (A§5.1). */
export const TEXT_NOTICE = 'This note has reached its size limit (1.02 million characters). Continue in a new note.';
export const STRUCTURE_NOTICE = 'This note is too big to add to: it has too many separate lines, cells or past edits. Continue in a new note.';
export const BYTES_NOTICE = 'This note is at its size limit, so your last change was not saved.';
/** A large paste cut short by a limit is rolled back (T3.B32). */
export const PASTE_ROLLED_BACK_NOTICE = "The paste didn't fit, so nothing was pasted.";
/** A rollback that kept the pasted blocks another writer had edited. */
export const PASTE_PARTLY_KEPT_NOTICE = "The paste didn't fit. It was removed, except for what someone else had already edited.";

/**
 * A paste's admission figures (the `moss-paste-admission` mark): what it adds (bytes, characters, structs), what the
 * tab counts as held, the bytes limit, and which limit it met, if any.
 */
export interface Admission {
  adds: number;
  held: number;
  heldLocal: number;
  heldServer: number;
  limit: number;
  largestFrame: number;
  fit: boolean;
  chars: number;
  heldChars: number;
  structs: number;
  heldStructs: number;
  met: 'text' | 'structure' | 'state' | null;
}

/**
 * Pastes `pasted` after the note's "Kept." and checks it is refused whole and visibly: nothing of it in the editor, on
 * the server or on the collaborator's screen, the tab never held past MAX_STALL_MS, the note still editable, and, with
 * `checkWire`, no frame past the cap and no doc socket closed.
 */
export async function expectRefusedPaste(
  { ada, ben, docId, wire }: { ada: Actor; ben: Actor; docId: string; wire: Wire },
  stack: Stack,
  pasted: string,
  { checkWire = true, admission: checkAdmission, notice = TEXT_NOTICE }: { checkWire?: boolean; admission?: (figures: Admission) => void; notice?: string } = {},
): Promise<void> {
  await ui.waitAcked(ada, docId, 30_000);
  const before = await exported(ada, docId);
  const benBefore = await exported(ben, docId);
  const print = await fingerprint(ada, docId);
  await ui.body(ada, docId).locator('p').filter({ hasText: /^Kept\.$/ }).click();
  await ada.page.keyboard.press('End');
  const speedBefore = await runnerSlowdown(ada);
  await watchStalls(ada);
  await pastePlain(ada, docId, pasted);
  // The admission's own figures (what the paste adds, what the tab counts as held), so a paste admitted that should
  // not have been says why.
  const admission = () => ada.page.evaluate(() => performance.getEntriesByName('moss-paste-admission').map((mark) => (mark as PerformanceMark).detail as Admission));
  if (checkAdmission) {
    let figures: Admission | undefined;
    await expect.poll(async () => (figures = (await admission()).at(-1)) !== undefined, { message: 'the paste is measured', timeout: 120_000 }).toBe(true);
    checkAdmission(figures!);
  }
  try {
    await expect(ada.page.locator(`[${INPUT_REFUSAL_ATTR}]`), 'the refusal is announced, naming the limit').toContainText(notice, { timeout: 120_000 });
  } catch (error) {
    throw new Error(`${(error as Error).message}\nadmission: ${JSON.stringify(await admission().catch(() => 'unreadable'))}; socket closes: ${wire.closes.join(', ') || 'none seen'}`, { cause: error });
  }
  console.log(`paste admission: ${JSON.stringify(await admission())}`);
  const stall = await longestStall(ada);
  const runner = slower(speedBefore, await runnerSlowdown(ada));
  const bound = Math.round(MAX_STALL_MS * runner.factor);
  console.log(`paste stall: ${stall.ms} ms of ${bound} allowed, refused paste (${runner.factor.toFixed(2)}x; during: ${stall.during})`);
  expect(stall.ms, `the refused paste never holds the tab longer than ${bound} ms at a time (during: ${stall.during}; the runner ran the calibration in ${runner.ms.toFixed(0)} ms, ${runner.factor.toFixed(2)}x the reference)`).toBeLessThanOrEqual(bound);
  await ui.waitAcked(ada, docId, 30_000);
  expect(await fingerprint(ada, docId), 'nothing of the paste is in the editor').toEqual(print);
  await ada.page.waitForTimeout(3_000);
  expect(await exported(ada, docId), 'nothing of the paste reached the server').toBe(before);
  expect(await exported(ben, docId), 'nor the collaborator\'s export').toBe(benBefore);
  expect(await fingerprint(ben, docId), 'nor the collaborator').toEqual(print);
  await ui.typeBody(ada, docId, ' Still typing.');
  await ui.waitAcked(ada, docId, 30_000);
  await expect.poll(() => exported(ada, docId), { message: 'the note stays editable', timeout: 30_000 }).toBe(await normalized(ada, stack, 'Kept. Still typing.'));
  if (checkWire) expectWire(wire);
}
