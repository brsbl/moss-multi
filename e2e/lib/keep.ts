// Keep what the remover did not see (j01-keep*): a block removed while a co-editor's words in it have not reached
// the remover stays, or comes back, holding only those words. These helpers set up a shared note, hold a peer's frames
// in flight (sever.hold) or drop a socket, and read every screen exactly, before and after a reload.
import type { LexicalEditor } from 'lexical';
import type { Actor, Actors } from './actors.ts';
import { APP_STATE_ATTR } from './contract.ts';
import { grantDoc } from './grants.ts';
import type { Principal } from './principals.ts';
import { expect, ui } from './test.ts';

export const PEER_TIMEOUT = 10_000;
/** Past the undo capture window (1 s), so the next edit is its own step. */
export const NEW_STEP_MS = 1_500;
export const UNDO = 'ControlOrMeta+z';
export const REDO = 'ControlOrMeta+Shift+z';
/** What Ben types into the block Ada removes. */
export const WORDS = ' BEN typed this';

export interface Note { ada: Actor; ben: Actor; carol: Actor | null; id: string; all: Actor[] }

/**
 * Ada creates a note from `markdown` and shares it with Ben (and Carol, who only watches); everyone has it open and
 * live. `adaSeverable` and `benSeverable` route that person's doc sockets through a sever.
 */
export async function shared(actors: Actors, baseUrl: string, markdown: string, { adaSeverable = false, benSeverable = false, carol = false, benInit }: {
  adaSeverable?: boolean; benSeverable?: boolean; carol?: boolean;
  /** Runs on Ben's context before his page first loads. */
  benInit?: (ben: Actor) => Promise<void>;
} = {}): Promise<Note> {
  const ada = await actors.session(await actors.principal('ada'), { severable: adaSeverable });
  const result = await ada.context.request.post('/api/docs', { headers: { origin: baseUrl }, data: { title: 'Keep', markdown } });
  expect(result.status()).toBe(201);
  const { doc: { id } } = await result.json() as { doc: { id: string } };
  const benPrincipal = await actors.principal('ben');
  await grantDoc(ada, id, benPrincipal);
  const carolPrincipal = carol ? await actors.principal('carol') : null;
  if (carolPrincipal) await grantDoc(ada, id, carolPrincipal);
  await ada.goto(`/d/${id}`);
  await ui.waitLive(ada, id); await ada.observeEditor(id);
  const open = async (principal: Principal, severable: boolean, init?: (actor: Actor) => Promise<void>) => {
    const actor = await actors.session(principal, { severable });
    if (init) await init(actor);
    await actor.goto(`/d/${id}`);
    await actor.page.locator(`html[${APP_STATE_ATTR}="ready"]`).waitFor({ state: 'attached' });
    await ui.waitLive(actor, id); await actor.observeEditor(id);
    return actor;
  };
  const ben = await open(benPrincipal, benSeverable, benInit);
  const carolActor = carolPrincipal ? await open(carolPrincipal, false) : null;
  return { ada, ben, carol: carolActor, id, all: carolActor ? [ada, ben, carolActor] : [ada, ben] };
}

/** The body as Lexical holds it: blocks joined by a blank line. */
export const docText = (actor: Actor, id: string): Promise<string> => ui.body(actor, id).evaluate(element => {
  const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
  return editor.getEditorState().read(() => editor.getEditorState()._nodeMap.get('root')!.getTextContent());
});
const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A paragraph whose text starts with `start`; the locator's text is trimmed, so a leading space is optional. */
export const paragraph = (actor: Actor, id: string, start: string) =>
  ui.body(actor, id).locator('p').filter({ hasText: new RegExp(`^\\s*${escaped(start.trimStart())}`) });
/** How many times `words` stand in `text`. */
export const count = (text: string, words: string): number => text.split(words).length - 1;

/** The caret at the end of the paragraph starting with `start`, then `left` characters back, through the editor. */
export async function caretAtEnd(actor: Actor, id: string, start: string, left = 0) {
  await paragraph(actor, id, start).first().click();
  // Lexical takes the selectionchange after a pointer press as the click's own; a key handled before it starts a new
  // undo step at the second character. No person types within 30 ms of a click, so wait until the editor took it.
  await ui.body(actor, id).evaluate((element) => new Promise<void>((done) => {
    const editor = (element as HTMLElement & { __lexicalEditor: { _inputState: { isSelectionChangeFromMouseDown: boolean } } }).__lexicalEditor;
    const until = performance.now() + 500;
    const check = () => {
      if (!editor._inputState.isSelectionChangeFromMouseDown || performance.now() >= until) done();
      else setTimeout(check, 5);
    };
    check();
  }));
  await ui.body(actor, id).evaluate((element, { start, left }) => {
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const nodes = [...editor.getEditorState()._nodeMap.values()];
      const block = nodes.find(node => node.getType() === 'paragraph' && node.getTextContent().startsWith(start));
      const text = block && (block as unknown as { getLastDescendant(): { getTextContentSize(): number; select(a: number, b: number): void } | null }).getLastDescendant();
      if (!text) throw new Error(`no paragraph "${start}"`);
      const at = text.getTextContentSize() - left;
      text.select(at, at);
    }, { discrete: true });
  }, { start, left });
}

/** Selects from the end of the paragraph starting with `from` through the end of the one starting with `to`. */
export async function selectAcross(actor: Actor, id: string, from: string, to: string) {
  await ui.body(actor, id).evaluate((element, { from, to }) => {
    type Text = { getKey(): string; getTextContentSize(): number; select(a: number, b: number): { focus: { set(key: string, offset: number, type: 'text'): void } } };
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const nodes = [...editor.getEditorState()._nodeMap.values()];
      const last = (start: string) => {
        const block = nodes.find(node => node.getType() === 'paragraph' && node.getTextContent().startsWith(start));
        const text = block && (block as unknown as { getLastDescendant(): Text | null }).getLastDescendant();
        if (!text) throw new Error(`no paragraph "${start}"`);
        return text;
      };
      const anchor = last(from); const focus = last(to);
      anchor.select(anchor.getTextContentSize(), anchor.getTextContentSize()).focus.set(focus.getKey(), focus.getTextContentSize(), 'text');
    }, { discrete: true });
  }, { from, to });
}

export type Where = number | 'end';
/** Selects from offset `from[1]` of the text node holding `from[0]` to offset `to[1]` of the one holding `to[0]`. */
export async function selectRange(actor: Actor, id: string, from: [string, Where], to: [string, Where]) {
  await ui.body(actor, id).evaluate((element, { from, to }) => {
    type Text = { getType(): string; getKey(): string; getTextContent(): string; getTextContentSize(): number; select(a: number, b: number): { focus: { set(key: string, offset: number, type: 'text'): void } } };
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const nodes = [...editor.getEditorState()._nodeMap.values()] as unknown as Text[];
      const find = (text: string) => {
        const node = nodes.find(candidate => candidate.getType() === 'text' && candidate.getTextContent().includes(text));
        if (!node) throw new Error(`no text "${text}"`);
        return node;
      };
      const at = (node: Text, where: number | 'end') => (where === 'end' ? node.getTextContentSize() : where);
      const anchor = find(from[0]); const focus = find(to[0]);
      anchor.select(at(anchor, from[1]), at(anchor, from[1])).focus.set(focus.getKey(), at(focus, to[1]), 'text');
    }, { discrete: true });
  }, { from, to });
}

/** The caret in the text node holding `text`, at `where`. */
export async function caretInText(actor: Actor, id: string, text: string, where: Where = 'end') {
  await ui.body(actor, id).getByText(text).first().click();
  await selectRange(actor, id, [text, where], [text, where]);
}

/** `actor` presses `key` until their own screen reads `want`, at most `max` times; returns their screen after each press. */
export async function pressUntil(actor: Actor, id: string, key: string, want: string, max: number): Promise<string[]> {
  const trail: string[] = [];
  for (let i = 0; i < max; i++) {
    if ((await docText(actor, id)) === want) break;
    await actor.page.keyboard.press(key);
    await actor.page.waitForTimeout(200);
    trail.push(await docText(actor, id));
  }
  return trail;
}

/**
 * Every screen in `who` reads `want`. When `words` is given, each screen first holds them exactly once, so a missing
 * or doubled word is reported as that before any other difference.
 */
export async function screens(who: Actor[], id: string, want: string | RegExp, message: string, words?: string) {
  if (words) {
    for (const actor of who) {
      const once = `${message}: "${words.trim()}" stands exactly once on ${actor.label}'s screen`;
      await expect.poll(async () => count(await docText(actor, id), words), { message: once, timeout: PEER_TIMEOUT }).toBe(1).catch(async () => {
        const text = await docText(actor, id);
        expect(count(text, words), `${once}, which reads ${JSON.stringify(text)}`).toBe(1);
      });
    }
  }
  for (const actor of who) {
    const poll = expect.poll(() => docText(actor, id), { message: `${message} (${actor.label}'s screen)`, timeout: PEER_TIMEOUT });
    if (typeof want === 'string') await poll.toBe(want);
    else await poll.toMatch(want);
  }
}

/** Every write is acknowledged, then every page reloads and each screen in `who` reads `want` (`words` as in screens). */
export async function afterReload(actors: Actors, who: Actor[], id: string, want: string | RegExp, words?: string) {
  for (const actor of who) await ui.waitAcked(actor, id, 20_000);
  await actors.reloadAll();
  for (const actor of who) await ui.waitLive(actor, id);
  await screens(who, id, want, 'after a reload', words);
}

/** Holds Ben's frames and has him type `words` at his caret: they are on his screen only. */
export async function benTypesHeld(ben: Actor, id: string, words = WORDS) {
  if (!ben.sever) throw new Error('declared setup: Ben is severable');
  await ben.page.waitForTimeout(NEW_STEP_MS);
  ben.sever.hold(id);
  await ben.page.keyboard.type(words);
  await ben.page.waitForTimeout(400);
}

/** Ada's change reaches Ben's screen; then his held frames go to the server, in order. */
export async function deliverBen(ada: Actor, ben: Actor, id: string) {
  if (!ben.sever) throw new Error('declared setup: Ben is severable');
  await ui.waitAcked(ada, id).catch(() => {});
  await ben.page.waitForTimeout(1_000);
  ben.sever.deliverHeld();
  await ui.waitAcked(ben, id).catch(() => {});
}

/**
 * Ada makes a new line "Alpha" under the paragraph starting with `after` (with `gap`, the word is an undo step of its
 * own, apart from the Enter); it reaches Ben and, with `benCaret`, his caret goes to its end.
 */
export async function adaNewLine(ada: Actor, ben: Actor, id: string, { gap = false, after = 'Intro line', benCaret = true } = {}) {
  await caretAtEnd(ada, id, after);
  await ada.page.keyboard.press('Enter');
  if (gap) await ada.page.waitForTimeout(NEW_STEP_MS);
  await ada.page.keyboard.type('Alpha');
  await expect(paragraph(ben, id, 'Alpha')).toBeVisible({ timeout: PEER_TIMEOUT });
  await ui.waitAcked(ada, id);
  if (benCaret) await caretAtEnd(ben, id, 'Alpha');
}

/** Removes, through the editor, the nearest ancestor of the text holding `text` whose type matches `type`. */
export const removed = (text: string, type: string) => async (ada: Actor, id: string) => {
  await ui.body(ada, id).getByText(text).first().click();
  await ui.body(ada, id).evaluate((element, { text, type }) => {
    type Node = { getType(): string; getTextContent(): string; getParent(): Node | null; remove(): void };
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const nodes = [...editor.getEditorState()._nodeMap.values()] as unknown as Node[];
      const leaf = nodes.find(candidate => candidate.getType() === 'text' && candidate.getTextContent().includes(text));
      if (!leaf) throw new Error(`no text "${text}"`);
      let node: Node | null = leaf;
      while (node && !new RegExp(type).test(node.getType())) node = node.getParent();
      if (!node) throw new Error(`no ancestor matching ${type} above "${text}"`);
      node.remove();
    }, { discrete: true });
  }, { text, type });
};

/** Removes, through the editor, the cell holding `text` and the cell at the same place in every other row. */
export const columnRemoved = (text: string) => async (ada: Actor, id: string) => {
  await ui.body(ada, id).getByText(text).first().click();
  await ui.body(ada, id).evaluate((element, text) => {
    type Node = { getType(): string; getTextContent(): string; getParent(): Node | null; remove(): void; getIndexWithinParent(): number; getChildren(): Node[] };
    const editor = (element as HTMLElement & { __lexicalEditor: LexicalEditor }).__lexicalEditor;
    editor.update(() => {
      const nodes = [...editor.getEditorState()._nodeMap.values()] as unknown as Node[];
      const leaf = nodes.find(candidate => candidate.getType() === 'text' && candidate.getTextContent().includes(text));
      if (!leaf) throw new Error(`no text "${text}"`);
      let cell: Node | null = leaf;
      while (cell && !/cell/.test(cell.getType())) cell = cell.getParent();
      const row = cell?.getParent();
      const table = row?.getParent();
      if (!cell || !row || !table) throw new Error('no cell');
      const at = cell.getIndexWithinParent();
      for (const each of table.getChildren()) each.getChildren()[at]?.remove();
    }, { discrete: true });
  }, text);
};

/** Ada selects from `from` to `to` (through the editor, after a click on `from`'s text), then does `then`. */
export const selected = (from: [string, Where], to: [string, Where], then: (ada: Actor, id: string) => Promise<unknown>) => async (ada: Actor, id: string) => {
  await ui.body(ada, id).getByText(from[0]).first().click();
  await selectRange(ada, id, from, to);
  await then(ada, id);
};

export interface HeldCase {
  /** The leg's title after "j01 keep ...: ". */
  name: string;
  markdown: string;
  /** The text Ben's caret goes to the end of. */
  target: string;
  /** Ada's removal. */
  act: (ada: Actor, id: string) => Promise<void>;
  /** Ada's screen right after her removal, before Ben's words reach her. */
  acted: string | RegExp;
  /** Every screen once Ben's words arrive, and after a reload. */
  kept: string | RegExp;
}

/**
 * Ben types WORDS at the end of `target` with his frames held; Ada removes the block (`act`) and her screen reads
 * `acted`; his frames are delivered. Both screens, and both after a reload, read `kept`, his words in it exactly once.
 */
export async function heldCase(actors: Actors, baseUrl: string, c: HeldCase) {
  const { ada, ben, id } = await shared(actors, baseUrl, c.markdown, { benSeverable: true });
  await expect.poll(async () => (await docText(ada, id)) === (await docText(ben, id)), { timeout: PEER_TIMEOUT }).toBe(true);
  await caretInText(ben, id, c.target);
  await benTypesHeld(ben, id);
  await c.act(ada, id);
  const acted = expect.poll(() => docText(ada, id), { message: 'Ada\'s removal on her own screen', timeout: PEER_TIMEOUT });
  if (typeof c.acted === 'string') await acted.toBe(c.acted);
  else await acted.toMatch(c.acted);
  await deliverBen(ada, ben, id);
  await screens([ada, ben], id, c.kept, 'Ben\'s words are kept where Ada removed them', WORDS);
  await afterReload(actors, [ada, ben], id, c.kept, WORDS);
}

/** Page errors on each actor's page from now on. */
export function pageErrors(...who: Actor[]): string[] {
  const errors: string[] = [];
  for (const actor of who) actor.page.on('pageerror', (error) => errors.push(`${actor.label}: ${error.message}`));
  return errors;
}
