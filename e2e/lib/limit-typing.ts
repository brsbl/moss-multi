// j01-limit-typing and j01-limit-structure (T9.63): a note brought to an exact room under its limits by honest paths
// (imported through POST /api/docs, then typed into, or filled by a second principal over the doc socket), and what a
// window's doc sockets, body and refusal notice did meanwhile. Nothing here makes a refusal, forges a frame or blocks a
// socket: refusals are read from the doc socket frames the page receives.
import type { LexicalEditor } from 'lexical';
import type { Actor, Actors } from './actors.ts';
import { BODY_BINDING_ATTR, DOC_SOCKET_PATH, INPUT_REFUSAL_ATTR, paneSelector } from './contract.ts';
import { cookieHeader, openDocClient, type DocClient } from './doc-client.ts';
import { grantDoc } from './grants.ts';
import { prose } from './large-notes.ts';
import { exported, importNote } from './paste.ts';
import { signIn, type Principal } from './principals.ts';
import type { Stack } from './stack.ts';
import { expect, ui } from './test.ts';
import { STRUCT_CAP, TEXT_CHAR_CAP } from '../../packages/protocol/src/limits.ts';

/** The start of the line she types in. */
export const LINE = 'Typing line.';
/** A long note opens in seconds on a CI runner. */
export const OPEN_TIMEOUT = 120_000;
/** The refusal notice shows for 4 s (`refusal.ts`). */
export const NOTICE_GONE_TIMEOUT = 10_000;

/** What a window's doc sockets did: how many opened, and how many write refusals arrived on them. */
export interface Wire { opens: number; refused: number }

/** Counts the page's doc socket opens and the `write-refused` frames it receives, from now on. */
export function watchWire(actor: Actor): Wire {
  const wire: Wire = { opens: 0, refused: 0 };
  actor.page.on('websocket', (socket) => {
    if (!new URL(socket.url()).pathname.startsWith(DOC_SOCKET_PATH)) return;
    wire.opens += 1;
    socket.on('framereceived', ({ payload }) => {
      const text = typeof payload === 'string' ? payload : payload.toString('latin1');
      if (text.includes('"t":"write-refused"')) wire.refused += 1;
    });
  });
  return wire;
}

/** The refusal notice band. */
export const notice = (actor: Actor) => actor.page.locator(`[${INPUT_REFUSAL_ATTR}]`);

/** Waits until the notice band is empty again. */
export const noticeGone = (actor: Actor, message: string) =>
  expect(notice(actor), message).toHaveText('', { timeout: NOTICE_GONE_TIMEOUT });

/**
 * From now on, in the page: every distinct binding state the body goes through (`live`, `readonly`, closed), and every
 * text the notice band shows. Read back with the returned functions.
 */
export async function watchPage(actor: Actor, docId: string) {
  await actor.page.evaluate(({ pane, body, refusal }) => {
    const states: string[] = [];
    const notices: string[] = [];
    const record = window as unknown as { __limitStates: string[]; __limitNotices: string[] };
    record.__limitStates = states;
    record.__limitNotices = notices;
    let state = '';
    let shown = '';
    const scan = () => {
      const next = document.querySelector(`${pane} [${body}]`)?.getAttribute(body) ?? 'none';
      if (next !== state) states.push((state = next));
      const text = document.querySelector(`[${refusal}]`)?.textContent ?? '';
      if (text !== shown && (shown = text)) notices.push(text);
    };
    new MutationObserver(scan).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: [body] });
    scan();
  }, { pane: paneSelector(docId), body: BODY_BINDING_ATTR, refusal: INPUT_REFUSAL_ATTR });
  return {
    states: () => actor.page.evaluate(() => (window as unknown as { __limitStates: string[] }).__limitStates.slice()),
    notices: () => actor.page.evaluate(() => (window as unknown as { __limitNotices: string[] }).__limitNotices.slice()),
  };
}

/**
 * The text of the first block in the live body that starts with `start` (that is `start`, with `exact`), or null: none,
 * or the body is not live.
 */
export const lineText = (actor: Actor, docId: string, start = LINE, exact = false) =>
  actor.page.evaluate(({ pane, body, start, exact }) => {
    const root = document.querySelector(`${pane} [${body}="live"]`);
    if (!root) return null;
    for (const block of root.querySelectorAll('p, li, h1, h2, h3, td, th')) {
      const text = block.textContent ?? '';
      if ((exact ? text === start : text.startsWith(start)) && !block.querySelector('p, li')) return text;
    }
    return null;
  }, { pane: paneSelector(docId), body: BODY_BINDING_ATTR, start, exact });

/** The line of the server's export that starts with `start`, or null. */
export async function servedLine(actor: Actor, docId: string, start = LINE): Promise<string | null> {
  return (await exported(actor, docId)).split('\n').find((line) => line.startsWith(start)) ?? null;
}

/** Where the body is scrolled, and where the caret is: its block's first characters and its offset in that block. */
export const viewOf = (actor: Actor, docId: string) =>
  actor.page.evaluate(({ pane, body }) => {
    const root = document.querySelector(`${pane} [${body}]`);
    let scroller: Element | null = root;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
    const selection = document.getSelection();
    const anchor = selection?.anchorNode ?? null;
    const element = anchor instanceof Element ? anchor : anchor?.parentElement ?? null;
    const block = element?.closest('p, li, h1, h2, h3, td, th') ?? null;
    let caret: number | null = null;
    if (anchor && block && root?.contains(block)) {
      const range = document.createRange();
      range.setStart(block, 0);
      range.setEnd(anchor, selection!.anchorOffset);
      caret = range.toString().length;
    }
    return { scrollTop: Math.round(scroller?.scrollTop ?? -1), block: (block?.textContent ?? '').slice(0, 24), caret, collapsed: selection?.isCollapsed ?? null };
  }, { pane: paneSelector(docId), body: BODY_BINDING_ATTR });

/** Where on the screen the block starting with `start` is: its top, in CSS pixels from the window's top. */
export const lineTop = (actor: Actor, docId: string, start = LINE) =>
  actor.page.evaluate(({ pane, body, start }) => {
    const root = document.querySelector(`${pane} [${body}]`);
    for (const block of root?.querySelectorAll('p, li') ?? []) {
      if ((block.textContent ?? '').startsWith(start)) return Math.round(block.getBoundingClientRect().top);
    }
    return null;
  }, { pane: paneSelector(docId), body: BODY_BINDING_ATTR, start });

/** How far down the body is scrolled, as a fraction of how far it can scroll. */
export const scrolledFraction = (actor: Actor, docId: string) =>
  actor.page.evaluate(({ pane, body }) => {
    let scroller = document.querySelector(`${pane} [${body}]`) as Element | null;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
    return scroller ? scroller.scrollTop / Math.max(1, scroller.scrollHeight - scroller.clientHeight) : 0;
  }, { pane: paneSelector(docId), body: BODY_BINDING_ATTR });

/**
 * The note's characters as the DocDO counts them (A§5.1), read from the page's editor: every text node's text (what
 * the binding writes as the body's Yjs text), and the text of every code, HTML and formula payload the body names.
 */
export const heldChars = (actor: Actor, docId: string) =>
  ui.body(actor, docId).evaluate((element) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    return editor.getEditorState().read(() => {
      let chars = 0;
      for (const node of editor.getEditorState()._nodeMap.values()) {
        const text = (node as unknown as { __text?: unknown }).__text;
        const read = (getter: string) => (node as unknown as Record<string, () => string>)[getter]().length;
        if (typeof text === 'string') chars += text.length;
        else if (node.getType() === 'code-block') chars += read('getCode');
        else if (node.getType() === 'html-block') chars += read('getRawHtml');
        else if (node.getType() === 'formula') chars += read('getFormula');
      }
      return chars;
    });
  });

/**
 * The editor's own caret, as `text@offset` of the text node it is in. A caret key is moved by the browser and Lexical
 * takes the move on the selectionchange after it, so a key pressed before then acts on the caret before the move.
 */
export const editorCaret = (actor: Actor, docId: string) =>
  ui.body(actor, docId).evaluate((element) => {
    const state = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor.getEditorState();
    const anchor = (state._selection as { anchor?: { key: string; offset: number } } | null)?.anchor;
    const node = anchor && state._nodeMap.get(anchor.key);
    return anchor && node ? `${state.read(() => node.getTextContent())}@${anchor.offset}` : 'no caret';
  });

/**
 * Whether the editor's own caret is where the page's is, as a block and a character offset in it: Lexical takes a click
 * or a caret key on the selectionchange after it, and a key pressed before then acts on the caret before the move.
 */
const caretTaken = (actor: Actor, docId: string) =>
  ui.body(actor, docId).evaluate((element) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    const anchor = (editor.getEditorState()._selection as { anchor?: { key: string; offset: number; type: string } } | null)?.anchor;
    const selection = getSelection();
    if (!anchor || !selection?.anchorNode) return false;
    const at = (node: Node, offset: number) => {
      const block = (node instanceof Element ? node : node.parentElement)?.closest('p, li, td, th, h1, h2, h3, h4, h5, h6');
      if (!block) return null;
      const range = document.createRange();
      range.selectNodeContents(block);
      const size = node.nodeType === Node.TEXT_NODE ? (node as Text).length : node.childNodes.length;
      if (offset > size) return null;
      range.setEnd(node, offset);
      return { block, offset: range.toString().length };
    };
    const own = editor.getElementByKey(anchor.key);
    const ownNode = own && anchor.type === 'text' ? own.firstChild ?? own : own;
    const mine = ownNode ? at(ownNode, anchor.offset) : null;
    const page = at(selection.anchorNode, selection.anchorOffset);
    return !!mine && !!page && mine.block === page.block && mine.offset === page.offset;
  });

/** Clicks the block starting with `start` and puts the caret at its end, once the editor has taken it there. */
export async function caretAtEnd(actor: Actor, docId: string, start = LINE): Promise<void> {
  const block = ui.body(actor, docId).locator('p, li').filter({ hasText: new RegExp(`^${start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
  await block.scrollIntoViewIfNeeded();
  await block.click();
  await actor.page.keyboard.press('End');
  await expect.poll(() => caretTaken(actor, docId), { message: 'declared setup: the editor has taken her caret' }).toBe(true);
}

/** The caret at the end of a block that wraps: End goes only to the end of the line on screen. */
export async function caretAtBlockEnd(actor: Actor, docId: string, start = LINE): Promise<void> {
  await caretAtEnd(actor, docId, start);
  const block = ui.body(actor, docId).locator('p, li').filter({ hasText: new RegExp(`^${start.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) });
  await block.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
}

/** Prose paragraphs of about `size` characters holding `chars` characters in all. */
export function filler(chars: number, size = 2_000, seed = 0): string[] {
  const out: string[] = [];
  for (let total = 0, i = seed; total < chars; i += 1) {
    const paragraph = prose(i, Math.min(size, Math.max(1, chars - total - 1)));
    out.push(paragraph);
    total += paragraph.length;
  }
  return out;
}

export interface AtLimit {
  ada: Actor;
  docId: string;
  wire: Wire;
  /** Doc socket opens up to the end of setup. */
  opens: number;
  states: () => Promise<string[]>;
  notices: () => Promise<string[]>;
}

export interface LimitNote {
  /** Markdown before her line (after the first half of the filler). */
  before?: string;
  /** Markdown after the second half of the filler. */
  after?: string;
  /** Characters of filler the note leaves out (for text it holds elsewhere). */
  spare?: number;
  /** Ada's window size. */
  viewport?: { width: number; height: number };
  /** Another principal granted editing before Ada opens the note. */
  peer?: Principal;
  /** Her line first in the note and the note at its top, its title in sight; else half way down, scrolled to. */
  top?: boolean;
  /** Her window's doc sockets run through a sever proxy (S-test §3.6). */
  severable?: boolean;
}

/**
 * Ada's own note, `room` characters under its text limit, open in her window with the caret at the end of her line,
 * which sits half way down a long note: imported a little under the limit, then padded by typing into that line.
 */
export async function noteAtTextLimit(actors: Actors, stack: Stack, room: number, note: LimitNote = {}): Promise<AtLimit> {
  const ada = await actors.session(await actors.principal('ada'), { ...(note.viewport ? { viewport: note.viewport } : {}), ...(note.severable ? { severable: true } : {}) });
  const wire = watchWire(ada);
  const paragraphs = filler(TEXT_CHAR_CAP - 6_000 - (note.spare ?? 0));
  const half = Math.floor(paragraphs.length / 2);
  const markdown = (note.top
    ? [LINE, ...paragraphs, ...(note.after ? [note.after] : [])]
    : [...paragraphs.slice(0, half), ...(note.before ? [note.before] : []), LINE, ...paragraphs.slice(half), ...(note.after ? [note.after] : [])]
  ).join('\n\n');
  const docId = await importNote(ada, stack, 'At the limit', markdown);
  if (note.peer) await grantDoc(ada, docId, note.peer);
  await ada.goto(`/d/${docId}`);
  await ui.waitBodyLive(ada, docId, OPEN_TIMEOUT);
  await ada.observeEditor(docId);
  await caretAtEnd(ada, docId);
  const pad = TEXT_CHAR_CAP - (await heldChars(ada, docId)) - room;
  expect(pad, 'declared setup: the import leaves room to pad').toBeGreaterThan(0);
  await ada.page.keyboard.insertText('p'.repeat(pad));
  await ui.waitAcked(ada, docId, 60_000);
  expect(await heldChars(ada, docId), `declared setup: the note is ${room} characters under its text limit`).toBe(TEXT_CHAR_CAP - room);
  if (note.top) {
    await ui.body(ada, docId).evaluate((element) => {
      let scroller: Element | null = element;
      while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
      scroller!.scrollTop = 0;
    });
    await expect.poll(() => scrolledFraction(ada, docId), { message: 'declared setup: the note is at its top' }).toBe(0);
    const { states, notices } = await watchPage(ada, docId);
    return { ada, docId, wire, opens: wire.opens, states, notices };
  }
  // Her caret in the middle of the note's window: Moss scrolls a caret its toolbar covers into sight on its own, later,
  // smoothly and in some engines only, which a leg reading the scroll would take for the gate's.
  await ui.body(ada, docId).evaluate((element) => {
    let scroller: Element | null = element;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
    const caret = getSelection()!.getRangeAt(0).getBoundingClientRect();
    const box = scroller!.getBoundingClientRect();
    scroller!.scrollTop += caret.top - (box.top + box.height / 2);
  });
  await expect.poll(() => ui.body(ada, docId).evaluate((element) => {
    let scroller: Element | null = element;
    while (scroller && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
    const caret = getSelection()!.getRangeAt(0).getBoundingClientRect();
    const box = scroller!.getBoundingClientRect();
    return Math.abs(caret.top - (box.top + box.height / 2)) < 40;
  }), { message: 'declared setup: her caret is in the middle of the window' }).toBe(true);
  const { states, notices } = await watchPage(ada, docId);
  return { ada, docId, wire, opens: wire.opens, states, notices };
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

/** Her line at the structure limit: the words she types between. */
export const MIDDLE = 'middle words here';

/**
 * Ada's note filled by Ben over the doc socket to four structs under the structure limit, open in her window with
 * the caret in the middle of her line (before MIDDLE).
 */
export async function noteAtStructureLimit(actors: Actors, stack: Stack) {
  const ada = await actors.session(await actors.principal('ada'));
  const wire = watchWire(ada);
  const docId = await importNote(ada, stack, 'Structure limit', [`${LINE} ${MIDDLE}`, 'Second line.'].join('\n\n'));
  const principal = await actors.principal('ben');
  await grantDoc(ada, docId, principal);
  const ben = await openDocClient(stack.baseUrl, docId, cookieHeader(await signIn(stack.baseUrl, principal)));
  try {
    await ben.synced;
    await fillTo(ben, STRUCT_CAP - 4);
  } finally {
    ben.close();
  }
  await ada.goto(`/d/${docId}`);
  await ui.waitBodyLive(ada, docId, OPEN_TIMEOUT);
  await ada.observeEditor(docId);
  const { states, notices } = await watchPage(ada, docId);
  return { ada, docId, wire, opens: wire.opens, states, notices };
}

/**
 * Puts the caret in her line at the structure limit just before MIDDLE, after whatever she has typed there, once the
 * editor has taken it there.
 */
export async function caretInMiddle(actor: Actor, docId: string): Promise<void> {
  await ui.body(actor, docId).locator('p').filter({ hasText: new RegExp(`^${LINE.replace('.', '\\.')}`) }).click();
  await actor.page.keyboard.press('End');
  for (let i = 0; i < MIDDLE.length; i += 1) await actor.page.keyboard.press('ArrowLeft');
  await expect.poll(() => caretTaken(actor, docId), { message: 'declared setup: the editor has taken her caret' }).toBe(true);
}

/** Puts `text` on the clipboard by a real copy, from a field of its own that is then removed. */
export async function copyText(actor: Actor, text: string): Promise<void> {
  await actor.page.evaluate((value) => {
    const area = document.createElement('textarea');
    area.id = 'limit-clipboard';
    area.value = value;
    document.body.append(area);
    area.select();
  }, text);
  await actor.page.keyboard.press('ControlOrMeta+C');
  await actor.page.evaluate(() => document.getElementById('limit-clipboard')?.remove());
}
