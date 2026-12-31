// T9.64: what the server's own comment records show after a restore rewrites the text a comment sits on. A paired
// text is edited word by word: a word that stays keeps its items, a corrected word is edited by its letters, and any
// other word is replaced whole, so a comment stays on its own words or is listed detached with its old words. A
// second client's words typed before the restore and delivered after it land in the note, never inside a word.
import { $getRoot, $isElementNode, $isTextNode, $parseSerializedNode, type LexicalNode, type TextNode } from 'lexical';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as Y from 'yjs';
import { anchorText, encodePosition, liveUnits, positionItem, type Anchor } from '@moss-multi/core/anchor-frame';
import { describePreview } from '@moss-multi/core/suggest/describe';
import { sha256Hex } from '../../src/doc/bases.ts';
import { bodyState } from '../../src/reconcile.ts';
import { captureRestoreBase } from '../../src/restore-base.ts';
import { exportDocMarkdown, importBody } from '../../src/server-doc.ts';
import { openDoc, start, type Opened } from './do-harness.ts';
import { LiveClient, syncAll } from './live-client.ts';

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const ADA = { id: 'ada', role: 'editor' as const };
const TAIL = 'Tail line.';
/** The one-character runs a restore may write between a replaced run and its new text, inside one server write. */
const FILLERS = '0123456';

/** A comment: its id, the token after which its quote is first found, and the quote. */
type Mark = [id: string, token: string, quote: string];

interface Case {
  before: string;
  after: string;
  marks: Mark[];
  /** Where the second client types ` PEER<k>`: after each needle, in the text node holding it. */
  peers?: string[];
}

async function settle(...clients: LiveClient[]): Promise<void> {
  await syncAll(...clients);
  await syncAll(...clients);
}

function $textWith(needle: string): TextNode {
  const find = (node: LexicalNode): TextNode | null => {
    if ($isTextNode(node)) return node.getTextContent().includes(needle) ? node : null;
    if ($isElementNode(node)) for (const child of node.getChildren()) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  };
  const found = find($getRoot());
  if (!found) throw new Error(`no text node holds "${needle}"`);
  return found;
}

function update(client: LiveClient, fn: () => void): void {
  client.editor.update(fn, { discrete: true });
  if (client.errors.length) throw client.errors[0];
}

const idKey = (client: number, clock: number) => `${client}:${clock}`;

/** How the note reaches `after`: a restore of the saved version, a push of the file, or a push as a suggestion accepted. */
type Form = 'restore' | 'restore-held' | 'push' | 'push-held' | 'suggest';

/**
 * A note whose body reads `before`, with a comment on each mark; a second client types after each peer needle; then
 * the note is written to `after` from what Ada saw before that typing: a restore of a saved version of `after`, a push
 * of `after`, or a push of `after` as a suggestion that Ada previews and accepts. With a `-held` form the second
 * client's words reach the server before the write, otherwise after it. Returns the write's answer, the note as it
 * landed and after delivery, and for each comment the characters it covers that are its own or a corrected form of
 * them (`reads`, null when detached), and those that are neither its own nor the co-editor's (`foreign`).
 */
async function write(test: Case, form: Form, watch?: (text: string) => void) {
  const pushes = !form.startsWith('restore');
  const opened: Opened = await start(openDoc());
  await opened.dobj.create({ folderId: 'folder-1', ownerId: 'ada', markdown: `${pushes ? test.before : test.after}\n` });
  const ada = await LiveClient.open(opened, ADA);
  const ben = await LiveClient.open(opened, { id: 'ben', role: 'editor' });
  onTestFinished(() => {
    ada.dispose();
    ben.dispose();
  });
  let versionId = '';
  if (!pushes) {
    const saved = await opened.dobj.saveVersion({ name: 'V', reviewer: ADA });
    if (!saved.ok) throw new Error(saved.reason);
    versionId = saved.version.id;
    // The whole body replaced by `before`'s blocks, as a paste over everything would.
    const fresh = new Y.Doc();
    importBody(fresh, test.before);
    const blocks = bodyState(fresh).root.children;
    update(ada, () => {
      const root = $getRoot();
      const old = root.getChildren();
      for (const json of blocks) root.append($parseSerializedNode(json));
      for (const node of old) node.remove();
    });
  }
  await settle(ada, ben);
  const doc = opened.dobj.document;
  expect(exportDocMarkdown(doc)).toBe(test.before);
  const own = new Map<string, Set<string>>();
  for (const [id, token, quote] of test.marks) {
    const { text, units } = liveUnits(doc);
    const at = text.indexOf(quote, text.indexOf(token));
    expect(at, `"${quote}" follows "${token}"`).toBeGreaterThanOrEqual(0);
    own.set(id, new Set(units.slice(at, at + quote.length).map(({ item, off }) => idKey(item.id.client, item.id.clock + off))));
    const anchor = { kind: 'text' as const, start: encodePosition(units[at]!, 0), end: encodePosition(units[at + quote.length - 1]!, -1) };
    expect(await opened.dobj.createComment({ author: 'ada', id, text: id, anchor })).toMatchObject({ ok: true, quote });
  }
  await settle(ada, ben);
  const base = captureRestoreBase(ada.doc, ada.payloads);
  const pulledEarly = await opened.dobj.exportMarkdown();
  (test.peers ?? []).forEach((needle, k) => {
    update(ben, () => {
      const node = $textWith(needle);
      node.spliceText(node.getTextContent().indexOf(needle) + needle.length, 0, ` PEER${k}`);
    });
  });
  if (form.endsWith('-held')) await settle(ben);
  if (watch) ben.doc.on('update', () => watch(liveUnits(ben.doc).text));
  let card: Array<[kind: string, text: string]> = [];
  let result: unknown;
  if (form === 'suggest') {
    // An agent pushes the file as a suggestion; Ada reads its card and accepts it.
    const pulled = await opened.dobj.exportMarkdown();
    const pushed = await opened.dobj.push({
      newText: `${test.after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, suggest: true, authorName: 'Scribe',
      reviewer: { id: 'agent-1', role: 'suggester' }, actor: { kind: 'agent', principalId: 'agent-1', sessionId: null, shareToken: null },
    });
    expect(pushed).toMatchObject({ ok: true, suggestionId: expect.any(String) });
    const id = (pushed as { suggestionId: string }).suggestionId;
    const preview = await opened.dobj.previewSuggestion({ id, reviewer: ADA });
    result = { preview };
    if (preview.ok && 'hunks' in preview) {
      card = describePreview({ hash: preview.hash, hunks: preview.hunks }).map((row) => [row.kind, row.text]);
      result = { preview: { ok: true }, accepted: await opened.dobj.acceptSuggestion({ id, reviewer: ADA, previewHash: preview.hash, digest: preview.digest }) };
    }
  } else if (pushes) {
    const pulled = form === 'push-held' ? pulledEarly : await opened.dobj.exportMarkdown();
    result = await opened.dobj.push({ newText: `${test.after}\n`, baseHash: await sha256Hex(pulled), baseText: pulled, force: true, reviewer: ADA });
  } else {
    result = await opened.dobj.restoreVersion({ base: { ...base, age: 0 }, id: versionId, reviewer: ADA });
  }
  const landed = exportDocMarkdown(doc);
  await settle(ben, ada);
  await settle(ada, ben);
  const delivered = exportDocMarkdown(doc);
  expect(exportDocMarkdown(ben.doc), 'the co-editor reads the same note').toBe(delivered);
  const { text, units } = liveUnits(doc);
  const indexOf = (value: string) => {
    const item = positionItem(value);
    return item ? units.findIndex((unit) => unit.item.id.client === item.client && unit.item.id.clock + unit.off === item.clock) : -1;
  };
  const reads: Record<string, string | null> = {};
  const foreign: Record<string, string> = {};
  for (const [id] of test.marks) {
    const anchor = doc.getMap<Anchor>('comments').get(`a:${id}`)!;
    const from = indexOf(anchor.start);
    const to = indexOf(anchor.end);
    reads[id] = null;
    foreign[id] = '';
    if (anchor.status !== 'anchored' || anchorText(doc, anchor) === null || from < 0 || to < from) continue;
    let words = '';
    for (let k = from; k <= to; k++) {
      const { item, off } = units[k]!;
      if (item.id.client === ben.doc.clientID) continue;
      words += text[k];
      if (!own.get(id)!.has(idKey(item.id.client, item.id.clock + off))) foreign[id] += text[k];
    }
    reads[id] = words;
  }
  /** Each late word: whether it is in the note, and whether a letter or digit touches it on either side. */
  const peers = (test.peers ?? []).map((_, k) => {
    const at = delivered.indexOf(`PEER${k}`);
    const end = at + `PEER${k}`.length;
    return { inNote: at >= 0, insideWord: at >= 0 && (/[\p{L}\p{N}]/u.test(delivered[at - 1] ?? '') || /[\p{L}\p{N}]/u.test(delivered[end] ?? '')) };
  });
  return { result, card, landed, delivered, reads, foreign, peers };
}

const restore = (test: Case, held = false, watch?: (text: string) => void) => write(test, held ? 'restore-held' : 'restore', watch);

const body = (...blocks: string[]) => blocks.join('\n\n');

// The cases of the pairing probe: P3, C2 and S are edited paragraphs that today's pairing pairs with other blocks.
const CASES: Record<string, Case> = {
  P3: {
    before: body('Notes from the call', 'Open points from last week', 'Summary: the launch moves to May.', TAIL),
    after: body('Summary, first draft: the launch moves to May, we think.', 'Next steps are with Sam', 'Budget review is on Friday', TAIL),
    marks: [['summary', 'Summary', 'the launch moves to May'], ['call', 'Notes', 'the call']],
    peers: ['the launch', 'Notes from'],
  },
  C2: {
    before: body('We spoke to the vendor and it is clear that the date is at risk.', 'There is a plan to move the team to the new office in the spring.', 'Summary: the launch moves to May.', TAIL),
    after: body('Summary, first draft: the launch moves to May, we think.', 'It is too early to say if the budget is enough for the year.', 'The plan is to hire two engineers and a designer in the autumn.', TAIL),
    marks: [['summary', 'Summary', 'the launch moves to May'], ['vendor', 'We spoke', 'the vendor']],
    peers: ['the launch', 'We spoke'],
  },
  S: {
    before: body('Intro.', 'The launch moves to May because the vendor needs four more weeks for the audit.', 'Budget is fine.', TAIL),
    after: body('Intro.', 'Budget is fine, mostly.', 'In short: the launch moves to May because the vendor needs four more weeks.', TAIL),
    marks: [['long', 'The launch', 'the vendor needs four more weeks'], ['short', 'Budget', 'is fine']],
    peers: ['the vendor', 'Budget is'],
  },
  H: {
    before: body('## Plan for May', 'Summary: the launch moves to May', TAIL),
    after: body('Draft summary: the launch moves to May, maybe', '## Budget for May', TAIL),
    marks: [['summary', 'Summary', 'the launch moves to May'], ['heading', 'Plan', 'for May']],
    peers: ['the launch', 'Plan'],
  },
  D1: {
    before: body('The vendor missed the end of the quarter.', '## Launch plan', TAIL),
    after: body('## Launch plan for May', 'The budget is fine until the end of the year.', TAIL),
    marks: [['heading', 'Launch', 'Launch plan'], ['vendor', 'The vendor', 'the end of the quarter']],
    peers: ['Launch', 'The vendor'],
  },
  D6: {
    before: body('## Goals', 'We met the vendor on Monday.', TAIL),
    after: body('Kim joins the team in June.', '## Goal', TAIL),
    marks: [['heading', 'Goals', 'Goal'], ['vendor', 'We met', 'the vendor']],
    peers: ['Goals', 'We met'],
  },
  D7: {
    before: body('## 2025', '- Ship the importer\n- Hire a designer', TAIL),
    after: body('- Close the books\n- Renew the lease', '## 2026', TAIL),
    marks: [['heading', '2025', '2025'], ['list', 'Ship', 'the importer']],
    peers: ['2025', 'Ship the'],
  },
  X1: {
    before: body('Next steps', 'The next steps are with Sam: call the vendor on Friday and confirm the date.', TAIL),
    after: body('The next steps are with Sam: call the vendor on Monday and confirm the date.', TAIL),
    marks: [['para', 'The next', 'call the vendor'], ['line', 'Next steps', 'Next steps']],
    peers: ['The next', 'Next'],
  },
  X4: {
    before: body('To do', '## Launch plan for May', TAIL),
    after: body('## Launch plan', 'Kim has to do the pricing page and to send it to finance.', TAIL),
    marks: [['para', 'Launch', 'Launch plan'], ['line', 'To do', 'To do']],
    peers: ['Launch', 'To'],
  },
  X6: {
    before: body('Open questions', '## Plan', TAIL),
    after: body('## Plan for May', 'Two questions are still open: who signs the order, and when.', TAIL),
    marks: [['para', 'Plan', 'Plan'], ['line', 'Open', 'Open questions']],
    peers: ['Plan', 'Open'],
  },
  RW1: {
    before: body('Intro.', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', TAIL),
    after: body('Intro.', 'The launch note is drafted by Sam; the team gets it ahead of Friday.', TAIL),
    marks: [['note', 'Sam will', 'launch note'], ['friday', 'Sam will', 'Friday']],
    peers: ['Sam will'],
  },
  RW2: {
    before: body('Intro.', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', TAIL),
    after: body('Intro.', 'Sam drafts the launch note and sends it to the team before Friday\'s review.', TAIL),
    marks: [['note', 'Sam will', 'launch note'], ['team', 'Sam will', 'the whole team']],
    peers: ['Sam will'],
  },
};

const heading = (from: string, to: string, marks: Mark[]): Case => ({ before: body('Opening words.', `## ${from}`, TAIL), after: body('Opening words.', `## ${to}`, TAIL), marks });

describe('T9.64 a restore leaves no comment on stray letters or on other words @p:mean-3', () => {
  it('one sentence replaced in a paragraph that stays: its comment is detached, the comment on the sentence that stays is kept', async () => {
    const out = await restore({
      before: body('Intro.', 'Summary: the launch moves to May. Notes from the call.', TAIL),
      after: body('Intro.', 'Summary: the launch moves to May. Next steps are with Sam.', TAIL),
      marks: [['summary', 'Summary', 'the launch moves to May'], ['call', 'Notes', 'the call']],
    });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ summary: 'the launch moves to May', call: null });
  });

  it('a paragraph replaced by an unrelated one: both of its comments are detached, and the late word is in the note and not inside a word', async () => {
    const out = await restore({
      before: body('Intro.', 'Notes from the call', TAIL),
      after: body('Intro.', 'Next steps are with Sam', TAIL),
      marks: [['notes', 'Notes', 'Notes'], ['call', 'Notes', 'the call']],
      peers: ['Notes from'],
    });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ notes: null, call: null });
    expect(out.peers).toEqual([{ inNote: true, insideWord: false }]);
  });

  it('three sentences replaced by three unrelated ones that share "the" and "is": every comment is detached', async () => {
    const out = await restore({
      before: body('Intro.', 'We spoke to the vendor and it is clear that the date is at risk. There is a plan to move the team to the new office in the spring. The audit found three open issues in the billing code.', TAIL),
      after: body('Intro.', 'It is too early to say if the budget is enough for the year. The plan is to hire two engineers and a designer in the autumn. Our support queue doubled after the last release went out.', TAIL),
      marks: [['vendor', 'We spoke', 'the vendor'], ['risk', 'We spoke', 'the date is at risk'], ['code', 'The audit', 'the billing code']],
    });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ vendor: null, risk: null, code: null });
  });

  it.each([['Tent', 'Toast'], ['Done', 'Doing'], ['12', '13']])('a word replaced by another word detaches its comment: "%s" to "%s"', async (from, to) => {
    const out = await restore(heading(from, to, [['word', from, from]]));
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ word: null });
  });

  it.each([
    ['"Ask Kim" to "Ask Tim" (a comment on "Ask Kim" stays on "Ask ")', body('Opening words.', 'Ask Kim about the budget.', TAIL), body('Opening words.', 'Ask Tim about the budget.', TAIL), ['ask', 'Ask', 'Ask Kim'], 'Ask '],
    ['"Monday" to "Sunday"', body('Opening words.', 'We meet on Monday.', TAIL), body('Opening words.', 'We meet on Sunday.', TAIL), ['day', 'We meet', 'Monday'], null],
    ['"100 hours" to "900 hours"', body('Opening words.', '100 hours of work.', TAIL), body('Opening words.', '900 hours of work.', TAIL), ['hours', '100', '100'], null],
    ['a heading "Plan 2025" to "Plan 2026"', body('Opening words.', '## Plan 2025', TAIL), body('Opening words.', '## Plan 2026', TAIL), ['year', '2025', '2025'], null],
  ] as Array<[string, string, string, Mark, string | null]>)('a word replaced by one spelled alike detaches its comment: %s', async (_name, before, after, mark, reads) => {
    const out = await restore({ before, after, marks: [mark] });
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ [mark[0]]: reads });
  });

  it.each([
    ['Teh plan', 'The plans', ['plan', 'Teh', 'plan'], 'plan'],
    ['Importnat', 'Important', ['word', 'Importnat', 'Importnat'], 'Important'],
    ['Organisation', 'Organization', ['word', 'Organisation', 'Organisation'], 'Organization'],
    ['Zoe', 'Zoë', ['word', 'Zoe', 'Zoe'], 'Zo'],
  ] as Array<[string, string, Mark, string]>)('a corrected word keeps its comment (ruling 23): "%s" to "%s"', async (from, to, mark, reads) => {
    const out = await restore(heading(from, to, [mark]));
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ [mark[0]]: reads });
  });

  it.each(['P3', 'C2', 'S'])('an edited paragraph between two dropped and two added paragraphs: no comment covers another paragraph\'s words, and every late word is in the note and not inside a word: %s', async (name) => {
    const out = await restore(CASES[name]!);
    expect(out.result).toMatchObject({ ok: true });
    expect(out.landed, 'the note is the version').toBe(CASES[name]!.after);
    expect(out.foreign, 'no comment covers other words').toEqual(Object.fromEntries(CASES[name]!.marks.map(([id]) => [id, ''])));
    for (const peer of out.peers) expect(peer).toEqual({ inNote: true, insideWord: false });
  });

  it.each(['P3', 'C2', 'S'])('a restore held behind a co-editor\'s delivered words: every character a comment covers is one of its own or the co-editor\'s: %s', async (name) => {
    const out = await restore(CASES[name]!, true);
    expect(out.result).toMatchObject({ ok: true });
    expect(out.foreign, 'no comment covers other words').toEqual(Object.fromEntries(CASES[name]!.marks.map(([id]) => [id, ''])));
  });

  it.each([
    ['P3', true], ['C2', true], ['S', true], ['RW1', true], ['RW2', true],
    ['H', false], ['D1', false], ['D6', false], ['D7', false], ['X1', false], ['X4', false], ['X6', false],
  ] as Array<[string, boolean]>)('a held restore goes through and keeps every word the co-editor delivered (T9.57; before it, %s went through: %s)', async (name) => {
    const out = await restore(CASES[name]!, true);
    // Its delete names only what the restore's base held, so the co-editor's words stay where they were typed.
    expect(out.result).toMatchObject({ ok: true });
    for (const peer of out.peers) expect(peer.inNote, 'the co-editor\'s word is in the note').toBe(true);
  });

  it.each([
    ['X1', 'call the vendor', 'Monday'], ['X4', 'Launch plan', '## Launch'], ['X6', 'Plan', '## Plan'],
  ])('a line removed above a block in which one word changes: the block keeps its comment and the late word, the line\'s comment is detached, as today: %s', async (name, quote, block) => {
    const out = await restore(CASES[name]!);
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ para: quote, line: null });
    expect(out.peers[0]).toEqual({ inNote: true, insideWord: false });
    expect(out.delivered.split('\n\n').find((text) => text.includes('PEER0')), 'the late word is in its block').toContain(block);
  });

  it.each([
    ['a heading word replaced: "Tent" to "Toast"', heading('Tent', 'Toast', [])],
    ['a paragraph replaced by an unrelated one', { before: body('Intro.', 'Notes from the call', TAIL), after: body('Intro.', 'Next steps are with Sam', TAIL), marks: [] }],
  ] as Array<[string, Case]>)('a second client applying the restore never reads a filler character: %s', async (_name, test) => {
    for (const filler of FILLERS) expect(test.before + test.after).not.toContain(filler);
    const seen: string[] = [];
    const out = await restore(test, false, (text) => seen.push(text));
    expect(out.result).toMatchObject({ ok: true });
    expect(seen.length, 'the second client received the restore').toBeGreaterThan(0);
    for (const text of seen) for (const filler of FILLERS) expect(text, 'no filler reaches a client').not.toContain(filler);
  });
});

const START = body('Intro.', 'Alpha beta gamma delta epsilon.', 'Second paragraph stays.', 'Third paragraph stays.', TAIL);
const SAM = 'Sam will draft the launch note and send it to the whole team before the review on Friday.';
const START2 = body('Intro.', SAM, 'Second paragraph stays.', TAIL);
/** A file pushed onto a note nobody else touches. */
const alone = (before: string, after: string): Case => ({ before, after, marks: [] });

describe('T9.64 a push and a push as a suggestion @p:agt-1 @p:mean-3', () => {
  it.each([
    ['H1: one sentence replaced in a paragraph that stays', {
      before: body('Intro.', 'Summary: the launch moves to May. Notes from the call.', TAIL),
      after: body('Intro.', 'Summary: the launch moves to May. Next steps are with Sam.', TAIL),
      marks: [['summary', 'Summary', 'the launch moves to May'], ['call', 'Notes', 'the call']],
    }, { summary: 'the launch moves to May', call: null }],
    ['H2: a paragraph replaced by an unrelated one', {
      before: body('Intro.', 'Notes from the call', TAIL),
      after: body('Intro.', 'Next steps are with Sam', TAIL),
      marks: [['notes', 'Notes', 'Notes'], ['call', 'Notes', 'the call']],
      peers: ['Notes from'],
    }, { notes: null, call: null }],
    ['H4: "Tent" to "Toast"', heading('Tent', 'Toast', [['word', 'Tent', 'Tent']]), { word: null }],
    ['H4: "Done" to "Doing"', heading('Done', 'Doing', [['word', 'Done', 'Done']]), { word: null }],
    ['H4: "12" to "13"', heading('12', '13', [['word', '12', '12']]), { word: null }],
    ['H7: P3', CASES.P3!, null],
    ['H7: C2', CASES.C2!, null],
    ['H7: S', CASES.S!, null],
  ] as Array<[string, Case, Record<string, string | null> | null]>)('a push leaves no comment on stray letters or on other words, and no late word inside a word: %s', async (_name, test, reads) => {
    const out = await write(test, 'push');
    expect(out.result).toMatchObject({ ok: true });
    expect(out.landed, 'the note is the pushed file').toBe(test.after);
    if (reads) expect(out.reads).toEqual(reads);
    else expect(out.foreign, 'no comment covers other words').toEqual(Object.fromEntries(test.marks.map(([id]) => [id, ''])));
    for (const peer of out.peers) expect(peer).toEqual({ inNote: true, insideWord: false });
  });

  it.each([
    ['"Ask Kim" to "Ask Tim" (a comment on "Ask Kim" stays on "Ask ")', body('Opening words.', 'Ask Kim about the budget.', TAIL), body('Opening words.', 'Ask Tim about the budget.', TAIL), ['ask', 'Ask', 'Ask Kim'], 'Ask '],
    ['"Monday" to "Sunday"', body('Opening words.', 'We meet on Monday.', TAIL), body('Opening words.', 'We meet on Sunday.', TAIL), ['day', 'We meet', 'Monday'], null],
    ['"100 hours" to "900 hours"', body('Opening words.', '100 hours of work.', TAIL), body('Opening words.', '900 hours of work.', TAIL), ['hours', '100', '100'], null],
    ['a heading "Plan 2025" to "Plan 2026"', body('Opening words.', '## Plan 2025', TAIL), body('Opening words.', '## Plan 2026', TAIL), ['year', '2025', '2025'], null],
  ] as Array<[string, string, string, Mark, string | null]>)('a push of a word replaced by one spelled alike detaches its comment: %s', async (_name, before, after, mark, reads) => {
    const out = await write({ before, after, marks: [mark] }, 'push');
    expect(out.result).toMatchObject({ ok: true });
    expect(out.reads).toEqual({ [mark[0]]: reads });
  });

  it.each([
    ['D7', false], ['P3', true], ['C2', true], ['S', true], ['X1', true], ['X4', true],
  ] as Array<[string, boolean]>)('a held push lands or is refused exactly as today: %s lands: %s', async (name, lands) => {
    const out = await write(CASES[name]!, 'push-held');
    if (lands) {
      expect(out.result).toMatchObject({ ok: true });
      expect((out.result as { failedHunks: string[] }).failedHunks.length, 'it lands with failed hunks').toBeGreaterThan(0);
    } else {
      expect(out.result).toMatchObject({ ok: false, status: 409, reason: 'push-unverified' });
    }
  });

  it.each([
    // A word changed only in case is a corrected word, edited by its letters: "Second" keeps its "S".
    ['one word in each of two paragraphs', alone(START, START.replace('beta', 'BETA').replace('Second', 'SECOND')), [['delete', 'beta'], ['insert', 'BETA'], ['delete', 'econd'], ['insert', 'ECOND']]],
    ['X1', alone(CASES.X1!.before, CASES.X1!.after), [['delete', 'Next steps'], ['delete', 'Friday'], ['insert', 'Monday']]],
  ] as Array<[string, Case, Array<[string, string]>]>)('a suggestion card lists whole words: %s', async (_name, test, rows) => {
    const out = await write(test, 'suggest');
    expect(out.card).toEqual(rows);
    expect(out.result).toMatchObject({ accepted: { ok: true } });
  });

  it.each([
    ['one paragraph rewritten whole', alone(START, START.replace('Alpha beta gamma delta epsilon.', 'Nothing here is as it was before'))],
    ['P3', CASES.P3!], ['C2', CASES.C2!], ['S', CASES.S!],
  ] as Array<[string, Case]>)('a suggestion that today cannot be shown can be shown and accepted: %s', async (_name, test) => {
    const out = await write(test, 'suggest');
    expect(out.result, 'its card is shown and accepted').toMatchObject({ preview: { ok: true }, accepted: { ok: true } });
    expect(out.landed, 'the note is the pushed file').toBe(test.after);
  });

  it.each([
    ['one word replaced', alone(START, START.replace('beta', 'BETA'))],
    ['words added at two places of one paragraph', alone(START, START.replace('Alpha', 'Alpha one').replace('delta', 'delta two'))],
    ['one paragraph removed', alone(START, START.replace('Second paragraph stays.\n\n', ''))],
    ['a sentence appended', alone(START2, START2.replace(SAM, `${SAM} Kim reviews the pricing page first.`))],
  ] as Array<[string, Case]>)('a suggestion that can be shown today still can, with the same accept: %s', async (name, test) => {
    const out = await write(test, 'suggest');
    expect(out.result, 'its card is shown and accepted').toMatchObject({ preview: { ok: true }, accepted: { ok: true } });
    expect(out.landed, 'the note is the pushed file').toBe(test.after);
    if (name === 'a sentence appended') {
      // The card's rows, applied to the paragraph, give the pushed paragraph.
      const removed = out.card.filter(([kind]) => kind === 'delete').map(([, text]) => text).join('');
      const added = out.card.filter(([kind]) => kind === 'insert').map(([, text]) => text).join('');
      expect(SAM.endsWith(removed)).toBe(true);
      expect(SAM.slice(0, SAM.length - removed.length) + added).toBe(`${SAM} Kim reviews the pricing page first.`);
    }
  });

  // These read "Outdated" while a push's removals went into one op; each unbroken run is its own op now.
  it.each([
    ['a paragraph lightly reworded', alone(START2, START2.replace(SAM, 'Sam drafts the launch note and sends it to the team before Friday\'s review.'))],
    ['a paragraph heavily reworded', alone(START2, START2.replace(SAM, 'The launch note is drafted by Sam; the team gets it ahead of Friday.'))],
    ['two words replaced in one paragraph', alone(START, START.replace('beta', 'BETA').replace('delta', 'DELTA'))],
    ['two paragraphs that are not neighbours removed', alone(START, START.replace('Alpha beta gamma delta epsilon.\n\n', '').replace('Third paragraph stays.\n\n', ''))],
  ] as Array<[string, Case]>)('a suggestion that changes several places can be shown and accepted: %s', async (_name, test) => {
    const out = await write(test, 'suggest');
    expect(out.result, 'its card is shown and accepted').toMatchObject({ preview: { ok: true }, accepted: { ok: true } });
    expect(out.landed, 'the note is the pushed file').toBe(test.after);
  });
});
