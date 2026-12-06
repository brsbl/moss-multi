// PROBE (T9.58f reconcile-pairing-2; never merged): fixed cases through the real reconcile under several pairings, as a
// restore lands them (reconcileBody) and as a push lands them (landPush), each with anchors and with a peer whose
// words were typed before the write and arrive after it; then the T6.1 property's rate under each pairing.
import fc from 'fast-check';
import { $getRoot, $isElementNode, $isTextNode, type LexicalNode, type SerializedEditorState, type TextNode } from 'lexical';
import { describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { anchorText, liveUnits, mintAnchor, type Anchor } from '@moss-multi/core/anchor-frame';
import { readFileSync } from 'node:fs';
import { PROBE, stableStringify, type EditMode, type PairMode } from '@moss-multi/core/reconcile';
import { payloadDocsFor } from './payload-docs.ts';
// This layer has no push: the push form is never run here.
const landPush = null as unknown as (...args: unknown[]) => { ok: boolean; reason?: string };
import { bodyState, reconcileBody } from './reconcile.ts';
import { exportDocMarkdown, importBody, mirrorOf, serverWrite } from './server-doc.ts';
import { markdownToState } from './converter/index.ts';

const RESTORE = 'test-restore';
const NOTE = 'note-1';
const say = (tag: string, value: unknown) => console.log(`PROBE-${tag} ${JSON.stringify(value)}`);

interface Config {
  name: string;
  mode: PairMode;
  unrelated: EditMode;
  stateUpdatable: boolean;
  retry: boolean;
}

/** `mode`, `mode:unrelated` or `mode:unrelated:state` (or `:retry`, T9.64). */
function configOf(name: string): Config {
  const [mode, unrelated = 'diff', state] = name.split(':');
  return { name, mode: mode as PairMode, unrelated: unrelated as EditMode, stateUpdatable: state === 'state', retry: state === 'retry' };
}
const ALL = 'stock,kept:whole,kept-tie:whole,kept-share:whole,ruled:gated,ruled-exact:gated,ruled:words,ruled:diff,stock:gated';
const CONFIGS = (process.env.PROBE_CONFIGS || ALL).split(',').map(configOf);
const FORMS = (process.env.PROBE_FORMS || 'restore').split(',') as Array<'restore' | 'push'>;

function under<T>(config: Config, run: () => T): T {
  const before = { mode: PROBE.mode, unrelated: PROBE.unrelated, stateUpdatable: PROBE.stateUpdatable, retryToday: PROBE.retryToday };
  Object.assign(PROBE, { mode: config.mode, unrelated: config.unrelated, stateUpdatable: config.stateUpdatable, retryToday: config.retry });
  try {
    return run();
  } finally {
    Object.assign(PROBE, before);
  }
}

function docOf(markdown: string): Y.Doc {
  const doc = new Y.Doc();
  importBody(doc, markdown);
  return doc;
}

function share(from: Y.Doc, to: Y.Doc): void {
  Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)), 'remote');
  const target = payloadDocsFor(to);
  for (const [id, doc] of payloadDocsFor(from).docs) {
    const held = target.hold(id);
    Y.applyUpdate(held, Y.encodeStateAsUpdate(doc, Y.encodeStateVector(held)), 'remote');
  }
}

function fork(live: Y.Doc): Y.Doc {
  const peer = new Y.Doc();
  share(live, peer);
  return peer;
}

function blockItems(doc: Y.Doc): Y.Item[] {
  const items: Y.Item[] = [];
  for (let item = doc.get('root', Y.XmlText)._start; item; item = item.right) {
    if (!item.deleted && item.content instanceof Y.ContentType) items.push(item);
  }
  return items;
}

const children = (state: SerializedEditorState) => state.root.children as unknown as Record<string, unknown>[];

function $firstText(node: LexicalNode | null): TextNode | null {
  if (!node) return null;
  if ($isTextNode(node)) return node;
  if ($isElementNode(node)) for (const child of node.getChildren()) {
    const found = $firstText(child);
    if (found) return found;
  }
  return null;
}

function firstTextOf(live: Y.Doc, index: number): string | null {
  const mirror = mirrorOf(live);
  try {
    return mirror.editor.getEditorState().read(() => $firstText($getRoot().getChildAtIndex(index))?.getTextContent() ?? null);
  } finally {
    mirror.dispose();
  }
}

function anchorOn(live: Y.Doc, quote: string): Anchor {
  const { text, units } = liveUnits(live);
  const at = text.indexOf(quote);
  expect(at, `"${quote}" is in the body`).toBeGreaterThanOrEqual(0);
  return mintAnchor(units[at]!, units[at + quote.length - 1]!);
}

function anchorAfter(live: Y.Doc, token: string, quote: string): Anchor {
  const { text, units } = liveUnits(live);
  const from = text.indexOf(token);
  const at = text.indexOf(quote, from);
  if (from < 0 || at < 0) throw new Error(`"${token}" then "${quote}" is not in ${JSON.stringify(text)}`);
  return mintAnchor(units[at]!, units[at + quote.length - 1]!);
}

const plain = (json: Record<string, unknown>): string =>
  (typeof json.text === 'string' ? json.text : Array.isArray(json.children) ? (json.children as Record<string, unknown>[]).map(plain).join('|') : `<${String(json.type)}>`);

// ---------------------------------------------------------------------------------------------------------------
// The fixed cases.
// ---------------------------------------------------------------------------------------------------------------
interface Case {
  name: string;
  before: string;
  after: string;
  /** Anchors: the first `quote` after `token` in the live note. */
  quotes: Array<[token: string, quote: string]>;
  /** The live blocks an edit keeps (their index): each should keep its item. */
  edited: number[];
  /** A peer also types inside the text node that holds each of these. */
  peerIn?: string[];
  /** The live blocks that must keep their item: the one right answer, or what ruling 20 decides. */
  keep?: number[];
}

const TAIL = 'Tail line.';
const SENTINEL = 'sentinel zq closing words';
const CASES: Case[] = [
  {
    name: 'seed A (-1728704967): two paragraphs dropped above an edited list, two added below it',
    before: ['k0x alpha', 'k1x alpha', 'k2x alpha', 'k3x alpha', '- k4xa alpha\n- k4xb', SENTINEL].join('\n\n'),
    after: ['k0x alpha', 'k1x alpha', '- k4xa QQ alpha\n- k4xb zz4', 'n1x golf', 'n0x golf', SENTINEL].join('\n\n'),
    quotes: [['k4xa', 'alpha'], ['k2x', 'alpha']],
    edited: [4], keep: [4],
  },
  {
    name: 'seed B (-462135419): a list dropped above a paragraph edited at both ends, a list added below it',
    before: ['- k0xa alpha\n- k0xb', 'k1x alpha alpha', SENTINEL].join('\n\n'),
    after: ['k1x QQ alpha alpha zz1', '- n0xa golf\n- n0xb', SENTINEL].join('\n\n'),
    quotes: [['k1x', 'alpha alpha'], ['k0xa', 'alpha']],
    edited: [1], keep: [1],
  },
  {
    name: 'seed C (-1982442235): a quote and a heading dropped above an edited paragraph, a quote and a heading added below it',
    before: ['> k0x alpha', '## k1x alpha', 'k2x alpha', SENTINEL].join('\n\n'),
    after: ['k2x QQ alpha zz2', '> n0x golf', '## n1x golf', SENTINEL].join('\n\n'),
    quotes: [['k2x', 'alpha'], ['k0x', 'alpha']],
    edited: [2], keep: [2],
  },
  {
    name: 'C1: an edited paragraph crossed by two list pairs and a heading pair',
    before: ['- k0xa echo\n- k0xb', '## k1x echo', '- k2xa echo\n- k2xb', 'k3x alpha', SENTINEL].join('\n\n'),
    after: ['k3x QQ alpha zz3', '- n0xa kilo\n- n0xb', '## n1x kilo', '- n2xa kilo\n- n2xb', SENTINEL].join('\n\n'),
    quotes: [['k3x', 'alpha']],
    edited: [3], keep: [3],
  },
  {
    name: 'C2: prose; two sentences dropped above an edited summary, two other sentences added below it',
    before: ['We spoke to the vendor and it is clear that the date is at risk.', 'There is a plan to move the team to the new office in the spring.', 'Summary: the launch moves to May.', TAIL].join('\n\n'),
    after: ['Summary, first draft: the launch moves to May, we think.', 'It is too early to say if the budget is enough for the year.', 'The plan is to hire two engineers and a designer in the autumn.', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['We spoke', 'the vendor'], ['There is', 'the team']],
    edited: [2], keep: [2],
  },
  {
    name: 'C3: text without spaces; a list dropped above a paragraph edited at both ends, a list added below it',
    before: ['- 牛乳を買う。\n- 佐藤に電話。', '発売は五月に延期します', TAIL].join('\n\n'),
    after: ['要約:発売は五月に延期します(暫定)', '- 報告を書く。\n- 金にメール。', TAIL].join('\n\n'),
    quotes: [['発売', '五月に延期'], ['牛乳', '買う']],
    edited: [1], keep: [1],
  },
  {
    name: 'C4: a heading above two reworded paragraphs; the target has a retitled heading below them',
    before: ['## Plan for May', 'Sam will draft the launch note and send it to the whole team before the review on Friday.', 'Kim owns the pricing page and needs the final numbers from finance.', TAIL].join('\n\n'),
    after: ['The launch note is drafted by Sam; the team gets it ahead of Friday.', 'Pricing page: Kim, once finance confirms the numbers.', '## Budget for May', TAIL].join('\n\n'),
    quotes: [['Sam will', 'launch note'], ['Kim owns', 'pricing page'], ['Plan', 'for May']],
    edited: [1, 2], keep: [1, 2],
  },
  {
    name: 'R1: a list above a paragraph changed at both ends; the target has another list below it',
    before: ['- Buy milk\n- Call Sam.', 'Summary: the launch moves to May.', TAIL].join('\n\n'),
    after: ['Draft summary: the launch moves to May, maybe.', '- Write the report\n- Email Kim.', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['Buy', 'milk']],
    edited: [1], keep: [1],
  },
  {
    name: 'R1 control: the list below the paragraph on both sides',
    before: ['Summary: the launch moves to May.', '- Buy milk\n- Call Sam.', TAIL].join('\n\n'),
    after: ['Draft summary: the launch moves to May, maybe.', '- Write the report\n- Email Kim.', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['Buy', 'milk']],
    edited: [0], keep: [0],
  },
  {
    name: 'R2: a list below two paragraphs; the target has the list, one item longer, above two other paragraphs',
    before: ['First thought here', 'Second thought here', '- step one\n- step two', TAIL].join('\n\n'),
    after: ['- step one\n- step two and a half', 'A fresh opening', 'Another fresh line', TAIL].join('\n\n'),
    quotes: [['Second thought here', 'step one'], ['First', 'thought']],
    edited: [2], keep: [2],
  },
  {
    name: 'P3: three paragraphs; two dropped above an edited summary, two added below it',
    before: ['Notes from the call', 'Open points from last week', 'Summary: the launch moves to May.', TAIL].join('\n\n'),
    after: ['Summary, first draft: the launch moves to May, we think.', 'Next steps are with Sam', 'Budget review is on Friday', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['Notes', 'the call']],
    edited: [2], keep: [2],
  },
  {
    name: 'P3 control: the two other paragraphs below the summary on both sides',
    before: ['Summary: the launch moves to May.', 'Notes from the call', 'Open points from last week', TAIL].join('\n\n'),
    after: ['Summary, first draft: the launch moves to May, we think.', 'Next steps are with Sam', 'Budget review is on Friday', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['Notes', 'the call']],
    edited: [0], keep: [0],
  },
  {
    name: 'H: a heading above a paragraph changed at both ends; the target has a retitled heading below it',
    before: ['## Plan for May', 'Summary: the launch moves to May', TAIL].join('\n\n'),
    after: ['Draft summary: the launch moves to May, maybe', '## Budget for May', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['Plan', 'for May']],
    edited: [0, 1], keep: [1],
  },
  {
    name: 'H control: the heading below the paragraph on both sides',
    before: ['Summary: the launch moves to May', '## Plan for May', TAIL].join('\n\n'),
    after: ['Draft summary: the launch moves to May, maybe', '## Budget for May', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['Plan', 'for May']],
    edited: [0, 1], keep: [0, 1],
  },
  {
    name: 'S: two edited paragraphs that swapped order (a long one and a short one)',
    before: ['Intro.', 'The launch moves to May because the vendor needs four more weeks for the audit.', 'Budget is fine.', TAIL].join('\n\n'),
    after: ['Intro.', 'Budget is fine, mostly.', 'In short: the launch moves to May because the vendor needs four more weeks.', TAIL].join('\n\n'),
    quotes: [['The launch', 'the vendor needs four more weeks'], ['Budget', 'is fine']],
    edited: [1, 2], keep: [2],
  },
  {
    name: 'U: one paragraph replaced by an unrelated one, nothing crossing',
    before: ['Intro.', 'Notes from the call', TAIL].join('\n\n'),
    after: ['Intro.', 'Next steps are with Sam', TAIL].join('\n\n'),
    quotes: [['Notes', 'the call'], ['Notes', 'Notes']],
    edited: [], keep: [1],
  },
  {
    name: 'U2: one sentence of a paragraph replaced by an unrelated one, the rest kept',
    before: ['Intro.', 'Summary: the launch moves to May. Notes from the call.', TAIL].join('\n\n'),
    after: ['Intro.', 'Summary: the launch moves to May. Next steps are with Sam.', TAIL].join('\n\n'),
    quotes: [['Summary', 'the launch moves to May'], ['Notes', 'the call']],
    edited: [1], keep: [1],
  },
  {
    name: 'E: an existing fixed case (reconcile.test.ts:246): a new line above an edited one',
    before: ['Intro line here.', 'The quick brown fox jumps.', TAIL].join('\n\n'),
    after: ['Intro line here.', 'A brand new line.', 'The quick brown fox jumps over.', TAIL].join('\n\n'),
    quotes: [['The quick', 'quick brown']],
    edited: [1], keep: [1],
  },
  {
    name: 'T: a typo fixed in a one-word heading',
    before: ['## Teh', 'Body stays.', TAIL].join('\n\n'),
    after: ['## The', 'Body stays, edited.', TAIL].join('\n\n'),
    quotes: [['Teh', 'Teh'], ['Body', 'stays']],
    edited: [0, 1], keep: [0, 1],
  },
  {
    name: 'F: a bold run cut out of a paragraph that stays, a peer typing in the bold run',
    before: ['Intro.', 'Notes **from** the call', TAIL].join('\n\n'),
    after: ['Intro.', 'Notes the call', TAIL].join('\n\n'),
    quotes: [['Notes', 'the call']],
    edited: [1],
    peerIn: ['from'],
  },
  {
    name: 'G: a paragraph with a bold run replaced by an unrelated one, a peer typing in the bold run',
    before: ['Intro.', 'Notes **from** the call', TAIL].join('\n\n'),
    after: ['Intro.', 'Next steps are with Sam', TAIL].join('\n\n'),
    quotes: [['Notes', 'the call']],
    edited: [],
    peerIn: ['from'],
  },
  {
    name: 'W: a one-word paragraph replaced by another word that shares its first and last letters',
    before: ['Intro.', 'Tent', TAIL].join('\n\n'),
    after: ['Intro.', 'Toast', TAIL].join('\n\n'),
    quotes: [['Tent', 'Tent']],
    edited: [], keep: [1],
  },
  {
    name: 'N: one paragraph replaced by an unrelated one that begins with the same word',
    before: ['Intro.', 'The plan slipped by a month', TAIL].join('\n\n'),
    after: ['Intro.', 'The budget holds for now', TAIL].join('\n\n'),
    quotes: [['The plan', 'slipped by a month'], ['The plan', 'The plan']],
    edited: [], keep: [1],
  },
  {
    name: 'K: a one-word heading that gains words on both sides, crossed by a paragraph that shares a last word with a new one',
    before: ['## Budget', 'Alpha notes about the budget', TAIL].join('\n\n'),
    after: ['Other thoughts on the budget', '## Draft Budget 2026', TAIL].join('\n\n'),
    quotes: [['Budget', 'Budget']],
    edited: [0], keep: [0],
  },
  {
    name: 'X: one long word changed at both ends, its middle kept (reconcile.test.ts:310)',
    before: ['Intro.', `A${'x'.repeat(300)}Z`, TAIL].join('\n\n'),
    after: ['Intro.', `B${'x'.repeat(300)}Y`, TAIL].join('\n\n'),
    quotes: [['Intro.', 'x'.repeat(40)]],
    edited: [1], keep: [1],
  },
  {
    name: 'L1: a dash list, its second item edited',
    before: ['Intro.', '- one item here\n- two item here', TAIL].join('\n\n'),
    after: ['Intro.', '- one item here\n- two item here, longer', TAIL].join('\n\n'),
    quotes: [['one', 'one item'], ['two', 'two item']],
    edited: [1], keep: [1],
  },
  {
    name: 'L2: a task list, its second item edited',
    before: ['Intro.', '- [ ] one item here\n- [x] two item here', TAIL].join('\n\n'),
    after: ['Intro.', '- [ ] one item here\n- [x] two item here, longer', TAIL].join('\n\n'),
    quotes: [['one', 'one item'], ['two', 'two item']],
    edited: [1], keep: [1],
  },
  {
    name: 'L3: a numbered list, its second item edited (control)',
    before: ['Intro.', '1. one item here\n2. two item here', TAIL].join('\n\n'),
    after: ['Intro.', '1. one item here\n2. two item here, longer', TAIL].join('\n\n'),
    quotes: [['one', 'one item'], ['two', 'two item']],
    edited: [1], keep: [1],
  },
  {
    name: 'L4: a dash list, an item added at its end',
    before: ['Intro.', '- one item here\n- two item here', TAIL].join('\n\n'),
    after: ['Intro.', '- one item here\n- two item here\n- three', TAIL].join('\n\n'),
    quotes: [['one', 'one item'], ['two', 'two item']],
    edited: [1], keep: [1],
  },
  {
    name: 'L5: a star list, its second item edited (the pushed file keeps the star)',
    before: ['Intro.', '* one item here\n* two item here', TAIL].join('\n\n'),
    after: ['Intro.', '* one item here\n* two item here, longer', TAIL].join('\n\n'),
    quotes: [['one', 'one item'], ['two', 'two item']],
    edited: [1], keep: [1],
  },
  {
    name: 'L6: a dash list pushed as a star list, its second item edited',
    before: ['Intro.', '- one item here\n- two item here', TAIL].join('\n\n'),
    after: ['Intro.', '* one item here\n* two item here, longer', TAIL].join('\n\n'),
    quotes: [['one', 'one item'], ['two', 'two item']],
    edited: [1], keep: [1],
  },

  {
    name: 'B1: a paragraph with a hard line break, the text after the break edited',
    before: ['Intro.', 'first line here\\\nsecond line here', TAIL].join('\n\n'),
    after: ['Intro.', 'first line here\\\nsecond line here, longer', TAIL].join('\n\n'),
    quotes: [['first', 'first line'], ['second', 'second line']],
    edited: [1], keep: [1],
  },
  {
    name: 'B2: a paragraph with a two-space line break, the text after the break edited',
    before: ['Intro.', 'first line here  \nsecond line here', TAIL].join('\n\n'),
    after: ['Intro.', 'first line here  \nsecond line here, longer', TAIL].join('\n\n'),
    quotes: [['first', 'first line'], ['second', 'second line']],
    edited: [1], keep: [1],
  },
  // The ordinary arrangements of the fix challenge (right today unless said), and their neighbours.
  {
    name: 'D1: a heading gains two words; an unrelated paragraph dropped above it, another added below',
    before: ['The vendor missed the end of the quarter.', '## Launch plan', TAIL].join('\n\n'),
    after: ['## Launch plan for May', 'The budget is fine until the end of the year.', TAIL].join('\n\n'),
    quotes: [['Launch', 'Launch plan'], ['The vendor', 'the end of the quarter']],
    edited: [1], keep: [1],
  },
  {
    name: 'D1r: the reverse write of D1 (the heading loses two words)',
    before: ['## Launch plan for May', 'The budget is fine until the end of the year.', TAIL].join('\n\n'),
    after: ['The vendor missed the end of the quarter.', '## Launch plan', TAIL].join('\n\n'),
    quotes: [['Launch', 'Launch plan'], ['The budget', 'the end of the year']],
    edited: [0], keep: [0],
  },
  {
    name: 'D1p: D1 with one word of the heading changed too ("plan" to "plans")',
    before: ['The vendor missed the end of the quarter.', '## Launch plan', TAIL].join('\n\n'),
    after: ['## Launch plans for May', 'The budget is fine until the end of the year.', TAIL].join('\n\n'),
    quotes: [['Launch', 'Launch'], ['The vendor', 'the end of the quarter']],
    edited: [1], keep: [1],
  },
  {
    name: 'D2: a one-line paragraph edited; an unrelated paragraph dropped above it, another added below (wrong today)',
    before: ['We agreed to cut scope at the end of the sprint.', 'Launch: 12 May.', TAIL].join('\n\n'),
    after: ['Launch: 19 May (was 12 May).', 'Sam will send the notes at the end of the week.', TAIL].join('\n\n'),
    quotes: [['Launch', 'Launch'], ['We agreed', 'cut scope']],
    edited: [1], keep: [1],
  },
  {
    name: 'D3: C4 with the words reordered: a heading above two reworded paragraphs, retitled below them',
    before: ['## Plan for May', 'Sam drafts the note.', 'Kim owns pricing and needs numbers from finance.', TAIL].join('\n\n'),
    after: ['Note drafted by Sam.', 'Pricing: Kim, once finance confirms numbers.', '## Budget for May', TAIL].join('\n\n'),
    quotes: [['Sam drafts', 'Sam'], ['Kim owns', 'finance'], ['Plan', 'for May']],
    edited: [1, 2], keep: [1, 2],
  },
  {
    name: 'D6: heading "Goals" corrected to "Goal"; the paragraph under it dropped, an unrelated one added above it',
    before: ['## Goals', 'We met the vendor on Monday.', TAIL].join('\n\n'),
    after: ['Kim joins the team in June.', '## Goal', TAIL].join('\n\n'),
    quotes: [['Goals', 'Goal'], ['We met', 'the vendor']],
    edited: [0], keep: [0],
  },
  {
    name: 'D6m: the mirror of D6 (the paragraph above dropped, another added below)',
    before: ['We met the vendor on Monday.', '## Goals', TAIL].join('\n\n'),
    after: ['## Goal', 'Kim joins the team in June.', TAIL].join('\n\n'),
    quotes: [['Goals', 'Goal'], ['We met', 'the vendor']],
    edited: [1], keep: [1],
  },
  {
    name: 'D6t: heading "Teh" corrected to "The" in the arrangement of D6',
    before: ['## Teh', 'We met the vendor on Monday.', TAIL].join('\n\n'),
    after: ['Kim joins the team in June.', '## The', TAIL].join('\n\n'),
    quotes: [['Teh', 'Teh'], ['We met', 'the vendor']],
    edited: [0], keep: [0],
  },
  {
    name: 'D7: heading "2025" to "2026"; a list dropped below it, another added above',
    before: ['## 2025', '- Ship the importer\n- Hire a designer', TAIL].join('\n\n'),
    after: ['- Close the books\n- Renew the lease', '## 2026', TAIL].join('\n\n'),
    quotes: [['2025', '202'], ['Ship', 'the importer']],
    edited: [0], keep: [0],
  },
  {
    name: 'D8: paragraphs only: "Done" to "Doing", an unrelated paragraph dropped below and another added above (wrong today)',
    before: ['Done', 'We met the vendor on Monday.', TAIL].join('\n\n'),
    after: ['Kim joins the team in June.', 'Doing', TAIL].join('\n\n'),
    quotes: [['Done', 'Do'], ['We met', 'the vendor']],
    edited: [0], keep: [0],
  },
  {
    name: 'D9: the first seed with plain words: two paragraphs dropped above heading "Plan" to "Plans", two added below (wrong today)',
    before: ['We met the vendor on Monday.', 'Sam owns the audit.', '## Plan', TAIL].join('\n\n'),
    after: ['## Plans', 'Kim joins the team in June.', 'Lunch is at noon.', TAIL].join('\n\n'),
    quotes: [['Plan', 'Plan'], ['We met', 'the vendor']],
    edited: [2], keep: [2],
  },
  {
    name: 'D9b: D9 with a two-word heading, both words corrected ("Teh plan" to "The plans") (wrong today)',
    before: ['We met the vendor on Monday.', 'Sam owns the audit.', '## Teh plan', TAIL].join('\n\n'),
    after: ['## The plans', 'Kim joins the team in June.', 'Lunch is at noon.', TAIL].join('\n\n'),
    quotes: [['Teh', 'plan'], ['We met', 'the vendor']],
    edited: [2], keep: [2],
  },
  {
    name: 'V1: the property failure of the first round (seed 1314554): an edited one-word paragraph crossed by a dropped and an added paragraph that share two words',
    before: ['k0x gamma beta', 'k1x gamma', 'k2x echo gamma beta echo', SENTINEL].join('\n\n'),
    after: ['k0x QQ gamma beta zz0', 'k1x QQ gamma zz1', 'n0x gamma beta delta', SENTINEL].join('\n\n'),
    quotes: [['k1x', 'gamma'], ['k0x', 'gamma beta']],
    edited: [0, 1], keep: [0, 1],
  },
  {
    name: 'J1: a one-word paragraph corrected by a letter, crossed by a dropped and an added quote that share two words (the hard generator, seed 5939250)',
    before: ['k0xbeta', '> k1x delta alpha', SENTINEL].join('\n\n'),
    after: ['> n1x alpha delta kilo', 'k0xbetas', '## n0x alpha echo gamma', SENTINEL].join('\n\n'),
    quotes: [['k0x', 'beta'], ['k1x', 'delta alpha']],
    edited: [0], keep: [0],
  },
  {
    name: 'J2: heading "Goals" corrected to "Goal", crossed by a paragraph the write also edits and keeps most of',
    before: ['## Goals', 'We met the vendor on Monday and agreed the date.', TAIL].join('\n\n'),
    after: ['We met the vendor on Tuesday and agreed the price.', '## Goal', TAIL].join('\n\n'),
    quotes: [['Goals', 'Goal'], ['We met', 'the vendor']],
    edited: [0, 1], keep: [0],
  },
  {
    name: 'J3: heading "8 Contract" to "8 Contracts", crossed by a dropped and an added paragraph that share half their words',
    before: ['The alias maps to vendor moss packages shared src.', '## 8 Contract', TAIL].join('\n\n'),
    after: ['## 8 Contracts', 'The content globs cover vendored renderer and shared code, apps web src and packages ui.', TAIL].join('\n\n'),
    quotes: [['8 Contract', 'Contract'], ['The alias', 'packages shared']],
    edited: [1], keep: [1],
  },
  // T9.64: the cases the second round's rule got wrong (X1 to X8, from the fix challenge), and a label beside its own paragraph.
  {
    name: 'X1: the line "Next steps" removed above a paragraph in which "Friday" becomes "Monday"; nothing added',
    before: ['Intro.', 'Next steps', 'The next steps are with Sam: call the vendor on Friday and confirm the date.', TAIL].join('\n\n'),
    after: ['Intro.', 'The next steps are with Sam: call the vendor on Monday and confirm the date.', TAIL].join('\n\n'),
    quotes: [['The next', 'call the vendor'], ['Next steps', 'Next steps']],
    edited: [2], keep: [2],
  },
  {
    name: 'X2: the line "Notes" removed above a paragraph in which "Friday" becomes "Monday"; nothing added',
    before: ['Intro.', 'Notes', 'Sam will draft the launch note and send it to the whole team on Friday.', TAIL].join('\n\n'),
    after: ['Intro.', 'Sam will draft the launch note and send it to the whole team on Monday.', TAIL].join('\n\n'),
    quotes: [['Sam will', 'the launch note'], ['Notes', 'Notes']],
    edited: [2], keep: [2],
  },
  {
    name: 'X3: the line "Thanks" removed below a paragraph that loses "for now"; nothing added',
    before: ['Intro.', 'Thanks to Kim the pricing page is ready, and the launch date holds for now.', 'Thanks', TAIL].join('\n\n'),
    after: ['Intro.', 'Thanks to Kim the pricing page is ready, and the launch date holds.', TAIL].join('\n\n'),
    quotes: [['Thanks to', 'the pricing page'], ['holds for now.', 'Thanks']],
    edited: [1], keep: [1],
  },
  {
    name: 'X4: "To do" dropped above heading "Launch plan for May" (to "Launch plan"); a paragraph added below',
    before: ['To do', '## Launch plan for May', TAIL].join('\n\n'),
    after: ['## Launch plan', 'Kim has to do the pricing page and to send it to finance.', TAIL].join('\n\n'),
    quotes: [['Launch', 'Launch plan'], ['To do', 'To do']],
    edited: [1], keep: [1],
  },
  {
    name: 'X5: heading "Launch plan 2025" to "Launch plan 2026"; "Notes" dropped below, a paragraph added above',
    before: ['## Launch plan 2025', 'Notes', TAIL].join('\n\n'),
    after: ['Sam took notes at the vendor call on Friday.', '## Launch plan 2026', TAIL].join('\n\n'),
    quotes: [['Launch', 'Launch plan'], ['Notes', 'Notes']],
    edited: [0], keep: [0],
  },
  {
    name: 'X6: heading "Plan" gains "for May"; "Open questions" dropped above, a paragraph added below',
    before: ['Open questions', '## Plan', TAIL].join('\n\n'),
    after: ['## Plan for May', 'Two questions are still open: who signs the order, and when.', TAIL].join('\n\n'),
    quotes: [['Plan', 'Plan'], ['Open', 'Open questions']],
    edited: [1], keep: [1],
  },
  {
    name: 'X7: "Background" dropped above heading "Launch plan for May" (to "Launch plan"); a paragraph added below',
    before: ['Background', '## Launch plan for May', TAIL].join('\n\n'),
    after: ['## Launch plan', 'Kim is back on Monday and takes the pricing page.', TAIL].join('\n\n'),
    quotes: [['Launch', 'Launch plan'], ['Background', 'Background']],
    edited: [1], keep: [1],
  },
  {
    name: 'X8: heading "Budget review" to "Budget overview"; a short line added above, a long paragraph dropped below',
    before: ['## Budget review', 'Kim has to do the pricing page and to send it to finance before the end of the week.', TAIL].join('\n\n'),
    after: ['Send it to finance.', '## Budget overview', TAIL].join('\n\n'),
    quotes: [['Budget', 'Budget'], ['Kim has', 'the pricing page']],
    edited: [0], keep: [0],
  },
  {
    name: 'Y1: the label "Launch date" removed above its own short paragraph, whose date changes; nothing added',
    before: ['Intro.', 'Launch date', 'Launch date: 12 May', TAIL].join('\n\n'),
    after: ['Intro.', 'Launch date: 19 May', TAIL].join('\n\n'),
    quotes: [['Launch date:', 'Launch date'], ['Intro.', 'Launch date']],
    edited: [2], keep: [2],
  },
  {
    name: 'Y2: Y1 with a paragraph added below',
    before: ['Intro.', 'Launch date', 'Launch date: 12 May', TAIL].join('\n\n'),
    after: ['Intro.', 'Launch date: 19 May', 'Sam books the room for the launch.', TAIL].join('\n\n'),
    quotes: [['Launch date:', 'Launch date'], ['Intro.', 'Launch date']],
    edited: [2], keep: [2],
  },
  {
    name: 'Y3: the label "Next steps" removed above its own paragraph, which is rewritten but for those two words',
    before: ['Intro.', 'Next steps', 'Next steps: call Sam', TAIL].join('\n\n'),
    after: ['Intro.', 'Next steps: email Kim today', TAIL].join('\n\n'),
    quotes: [['Next steps:', 'Next steps'], ['Intro.', 'Next steps']],
    edited: [2], keep: [2],
  },
  {
    name: 'Y4: an edited paragraph and a moved one: the paragraphs swap and both are edited (a move inside a gap)',
    before: ['Intro.', 'Sam will draft the launch note and send it to the team.', 'Kim owns the pricing page and needs the numbers.', TAIL].join('\n\n'),
    after: ['Intro.', 'Kim owns the pricing page and needs the final numbers.', 'Sam will draft the launch note and send it to the whole team.', TAIL].join('\n\n'),
    quotes: [['Sam will', 'the launch note'], ['Kim owns', 'the pricing page']],
    edited: [1, 2], keep: [1],
  },
  {
    name: 'Y5: an unchanged paragraph moved below another (a move across an unchanged block)',
    before: ['Intro.', 'Sam will draft the launch note.', 'Kim owns the pricing page.', TAIL].join('\n\n'),
    after: ['Intro.', 'Kim owns the pricing page.', 'Sam will draft the launch note.', TAIL].join('\n\n'),
    quotes: [['Sam will', 'the launch note'], ['Kim owns', 'the pricing page']],
    edited: [], keep: [2],
  },
  // Short texts a restore or a push rewrites, nothing crossing (ruling 23).
  ...([
    ['Plan', 'Plans', 'Plan'], ['Intro', 'Introduction', 'Intro'], ['Importnat', 'Important', 'Importnat'], ['Teh plan', 'The plans', 'plan'],
    ['Fix typos', 'Fixed typo', 'typos'], ['Organisation', 'Organization', 'Organisation'], ['Done', 'Doing', 'Done'], ['12', '13', '12'], ['Zoe', 'Zoë', 'Zoe'],
  ] as const).map(([from, to, quote], k) => ({
    name: `Q${k + 1}: heading "${from}" rewritten as "${to}", nothing crossing`,
    before: ['Opening words.', `## ${from}`, TAIL].join('\n\n'),
    after: ['Opening words.', `## ${to}`, TAIL].join('\n\n'),
    quotes: [[from.split(' ')[0]!, quote]] as Array<[string, string]>,
    edited: [1], keep: [1],
  })),
];


/**
 * The answer key (T9.64): for each case, where each block of `keep` must land in the target (its own target block).
 * "Right" is that every block of `keep` keeps its item and its item sits at that index. Printed with every row.
 */
const LANDS: Record<string, number[]> = {
  'seed A': [2], 'seed B': [0], 'seed C': [0], C1: [0], C2: [0], C3: [0], C4: [0, 1], R1: [0], 'R1 control': [0], R2: [0],
  P3: [0], 'P3 control': [0], H: [0], 'H control': [0, 1], S: [1], U: [1], U2: [1], E: [2], T: [0, 1], W: [1], N: [1], K: [1],
  X: [1], L1: [1], L2: [1], L3: [1], L4: [1], L5: [1], L6: [1], B1: [1], B2: [1], D1: [0], D1r: [1], D1p: [0], D2: [0],
  D3: [0, 1], D6: [1], D6m: [0], D6t: [1], D7: [1], D8: [1], D9: [0], D9b: [0], V1: [0, 1], J1: [1], J2: [1], J3: [0],
  X1: [1], X2: [1], X3: [1], X4: [0], X5: [1], X6: [0], X7: [0], X8: [1], Y1: [1], Y2: [1], Y3: [1], Y4: [2], Y5: [1],
  Q1: [1], Q2: [1], Q3: [1], Q4: [1], Q5: [1], Q6: [1], Q7: [1], Q8: [1], Q9: [1],
};
const caseKey = (test: { name: string }) => test.name.split(':')[0]!.replace(/ \(.*\)$/, '');

function $textWith(node: LexicalNode, needle: string): TextNode | null {
  if ($isTextNode(node)) return node.getTextContent().includes(needle) ? node : null;
  if ($isElementNode(node)) for (const child of node.getChildren()) {
    const found = $textWith(child, needle);
    if (found) return found;
  }
  return null;
}

/** A peer types ` PEER<i>` after the first word of every top-level block that has text, in one frame. */
function peerTypes(peer: Y.Doc, count: number, needles: string[] = []): number[] {
  const typed: number[] = [];
  serverWrite(peer, 'peer', () => {
    needles.forEach((needle, k) => {
      const node = $textWith($getRoot(), needle);
      if (!node) throw new Error(`no text node holds "${needle}"`);
      const text = node.getTextContent();
      const at = text.indexOf(needle) + needle.length;
      node.setTextContent(`${text.slice(0, at)}PEERIN${k}${text.slice(at)}`);
    });
    for (let index = 0; index < count; index++) {
      const node = $firstText($getRoot().getChildAtIndex(index));
      if (!node) continue;
      const text = node.getTextContent();
      const space = text.indexOf(' ');
      const at = space < 0 ? text.length : space;
      node.setTextContent(`${text.slice(0, at)} PEER${index}${text.slice(at)}`);
      typed.push(index);
    }
  });
  return typed;
}

/** What an anchor reads after the write, against the words it was made on. */
function verdictOf(quote: string, resolves: string | null): string {
  if (resolves === quote) return 'own words';
  if (resolves === null) return 'detached';
  const words = (text: string) => text.match(/[\p{L}\p{N}]+/gu) ?? [];
  const own = new Set(words(quote));
  if (words(resolves).length > 0 && words(resolves).every((word) => own.has(word))) return 'some of its words';
  let at = 0;
  for (const char of resolves) {
    at = quote.indexOf(char, at) + 1;
    if (at === 0) return 'OTHER TEXT';
  }
  return 'letters of its words';
}

function runCase(test: Case, form: 'restore' | 'push', config: Config): Record<string, unknown> {
  return under(config, () => {
    const live = docOf(test.before);
    const liveJson = children(bodyState(live));
    const items = blockItems(live);
    const anchors = test.quotes.map(([token, quote]) => ({ token, quote, anchor: anchorAfter(live, token, quote) }));
    const peer = fork(live);
    const typed = peerTypes(peer, items.length, test.peerIn);
    const logs: Record<string, unknown>[] = [];
    PROBE.log = (entry) => { if (entry.parent === 'root') logs.push(entry); };
    let error: string | undefined;
    let expected = '';
    try {
      if (form === 'restore') {
        const targetDoc = docOf(test.after);
        expected = exportDocMarkdown(targetDoc);
        reconcileBody(live, bodyState(targetDoc), RESTORE);
      } else {
        expected = exportDocMarkdown(docOf(test.after), NOTE);
        const outcome = landPush(live, NOTE, { base: exportDocMarkdown(live, NOTE), newText: `${test.after}\n`, force: true }, 'test-push');
        if (!outcome.ok) error = `push refused: ${outcome.reason}`;
      }
    } catch (caught) {
      error = String(caught).slice(0, 200);
    } finally {
      PROBE.log = null;
    }
    const landedText = form === 'restore' ? exportDocMarkdown(live) : exportDocMarkdown(live, NOTE);
    const now = blockItems(live);
    const targetBlocks = children(bodyState(live));
    const resolved = anchors.map(({ token, quote, anchor }) => {
      const resolves = anchorText(live, anchor);
      return { in: token, quote, resolves, verdict: verdictOf(quote, resolves) };
    });
    let merged = '';
    let converged = false;
    let mergeError: string | undefined;
    try {
      share(peer, live);
      share(live, peer);
      merged = form === 'restore' ? exportDocMarkdown(live) : exportDocMarkdown(live, NOTE);
      converged = (form === 'restore' ? exportDocMarkdown(peer) : exportDocMarkdown(peer, NOTE)) === merged;
    } catch (caught) {
      mergeError = String(caught).slice(0, 200);
    }
    const mergedBlocks = merged.split('\n\n');
    const peers = typed.map((index) => {
      const marker = `PEER${index}`;
      const holder = mergedBlocks.find((blockText) => blockText.includes(marker));
      const kept = !items[index]!.deleted;
      return { marker, typedIn: plain(liveJson[index]!).slice(0, 40), blockKept: kept, lands: holder === undefined ? 'GONE' : holder };
    });
    (test.peerIn ?? []).forEach((needle, k) => {
      const holder = mergedBlocks.find((blockText) => blockText.includes(`PEERIN${k}`));
      peers.push({ marker: `PEERIN${k}`, typedIn: needle, blockKept: true, lands: holder === undefined ? 'GONE' : holder });
    });
    const root = logs[0];
    const seen = new Set<string>();
    const weights = ((root?.weights ?? []) as Array<[number, number, number | number[]]>).filter(([l, t]) => !seen.has(`${l}:${t}`) && seen.add(`${l}:${t}`))
      .map(([l, t, w]) => `live${l}~target${t}=${Array.isArray(w) ? (w as number[]).join('/') : Number(w.toFixed(4))}`);
    return {
      case: test.name.split(':')[0], form, config: config.name,
      landed: !error && landedText === expected, ...(error ? { error } : {}),
      live: liveJson.map((json, i) => `${i}:${String(json.type)}[${plain(json).slice(0, 48)}] -> ${items[i]!.deleted ? 'REMOVED' : `kept as ${now.indexOf(items[i]!)}`}`),
      created: targetBlocks.map((json, i) => (items.includes(now[i]!) ? null : `${i}:${String(json.type)}[${plain(json).slice(0, 48)}]`)).filter((entry) => entry !== null),
      editedKept: test.edited.map((index) => !items[index]!.deleted),
      keeps: test.keep ? (test.keep.every((index) => !items[index]!.deleted) ? 'right' : 'WRONG') : 'no rule',
      key: test.keep ? test.keep.map((index, k) => `${index}->${LANDS[caseKey(test)]?.[k] ?? '?'}`).join(' ') : 'no rule',
      pairing: test.keep
        ? test.keep.every((index, k) => !items[index]!.deleted && now.indexOf(items[index]!) === LANDS[caseKey(test)]?.[k]) ? 'right' : 'WRONG'
        : 'no rule',
      anchors: resolved,
      peers,
      converged, ...(mergeError ? { mergeError } : {}),
      merged,
      weights,
      match: root?.match,
    };
  });
}

describe('PROBE T9.58f pairing: node state, hydrated against freshly imported', () => {
  it('PROBE-NODESTATE: what a list, a code fence and a line break carry as node state on each side', () => {
    const states = (node: Record<string, unknown>, out: string[] = []): string[] => {
      if (node.$ !== undefined) out.push(`${String(node.type)}:${JSON.stringify(node.$)}`);
      else if (['list', 'linebreak', 'code-block', 'code'].includes(String(node.type))) out.push(`${String(node.type)}:none`);
      if (Array.isArray(node.children)) for (const child of node.children as Record<string, unknown>[]) states(child, out);
      return out;
    };
    const samples: Array<[string, string]> = [
      ['dash list', '- one\n- two'], ['star list', '* one\n* two'], ['plus list', '+ one\n+ two'], ['numbered list', '1. one\n2. two'], ['task list', '- [ ] one\n- [x] two'],
      ['backslash line break', 'first\\\nsecond'], ['two-space line break', 'first  \nsecond'],
      ['backtick fence', '```js\nconst a = 1;\n```'], ['tilde fence', '~~~js\nconst a = 1;\n~~~'], ['four-backtick fence', '````js\nconst a = 1;\n````'],
    ];
    for (const [name, markdown] of samples) {
      const hydrated = children(bodyState(docOf(markdown))).flatMap((node) => states(node));
      const imported = (markdownToState(markdown).root.children as unknown as Record<string, unknown>[]).flatMap((node) => states(node));
      say('NODESTATE', { name, hydrated, imported, same: JSON.stringify(hydrated) === JSON.stringify(imported), exports: exportDocMarkdown(docOf(markdown)) });
    }
  });
});

describe('PROBE T9.58f pairing: the list change', () => {
  it('PROBE-BOTH: every fixed case, with and without node state re-applied in place, as the code is and with the ruled pairing', () => {
    for (const test of CASES) {
      for (const form of FORMS) {
        for (const name of ['stock', 'stock:diff:state', 'ruled:gated', 'ruled:gated:state']) {
          let row: Record<string, unknown>;
          try {
            row = runCase(test, form, configOf(name));
          } catch (caught) {
            row = { case: test.name.split(':')[0], form, config: name, threw: String((caught as Error).stack ?? caught).slice(0, 400) };
          }
          say('BOTH', row);
        }
      }
    }
  }, 900_000);
});

describe('PROBE T9.58f pairing: fixed cases', () => {
  it('PROBE-TABLE: every fixed case under every pairing, as a restore and as a push', () => {
    const wanted = (process.env.PROBE_CASES || '').split(',').filter(Boolean);
    const rows: Record<string, unknown>[] = [];
    for (const test of CASES.filter((entry) => !wanted.length || wanted.some((prefix) => entry.name.startsWith(prefix)))) {
      say('CASE', { case: test.name.split(':')[0], name: test.name, before: test.before, after: test.after, keep: test.keep ?? null, lands: LANDS[caseKey(test)] ?? null });
      for (const form of FORMS) {
        for (const config of CONFIGS) {
          let row: Record<string, unknown>;
          try {
            row = runCase(test, form, config);
          } catch (caught) {
            row = { case: test.name.split(':')[0], form, config: config.name, threw: String((caught as Error).stack ?? caught).slice(0, 400) };
          }
          say('ROW', row);
          rows.push(row);
        }
        // Ruling 21 (T9.64): a block whose late words are in the note with the code as it is and gone under a pairing.
        const today = rows.find((row) => row.config === 'stock' && row.form === form);
        for (const row of rows.filter((other) => other.form === form && other.config !== 'stock')) {
          const peersToday = (today?.peers ?? []) as Array<{ marker: string; typedIn: string; lands: string }>;
          const peersNow = (row.peers ?? []) as Array<{ marker: string; typedIn: string; lands: string }>;
          const lost = peersNow.filter((peer) => peer.lands === 'GONE' && peersToday.some((other) => other.marker === peer.marker && other.lands !== 'GONE'));
          const gained = peersNow.filter((peer) => peer.lands !== 'GONE' && peersToday.some((other) => other.marker === peer.marker && other.lands === 'GONE'));
          const keyed = new Set((test.keep ?? []).map((index) => `PEER${index}`));
          say('R21', {
            case: caseKey(test), form, config: row.config,
            goneToday: peersToday.filter((peer) => peer.lands === 'GONE').map((peer) => peer.marker),
            goneNow: peersNow.filter((peer) => peer.lands === 'GONE').map((peer) => peer.marker),
            lostNow: lost.map((peer) => ({ marker: peer.marker, typedIn: peer.typedIn, blockTheKeyKeeps: keyed.has(peer.marker) })),
            keptNowNotToday: gained.map((peer) => peer.marker),
            pairingToday: today?.pairing, pairingNow: row.pairing,
          });
        }
        rows.length = 0;
      }
    }
  }, 600_000);
});

// ---------------------------------------------------------------------------------------------------------------
// The T6.1 property, its body unchanged apart from the switches: `shared` lets inserted blocks use the base blocks'
// words, `widened` checks the anchor of every edited text block (where no adjacent lists merged), and the hard
// generator adds edits that leave no whole word (a one-word block changed by a letter) and edits that swap the words.
// ---------------------------------------------------------------------------------------------------------------
type Kind = 'p' | 'h' | 'ul' | 'code' | 'q';
type Edit = 'both' | 'letter' | 'swap';
const WORDS = ['alpha', 'beta', 'gamma', 'delta', 'echo'];
const NEW_WORDS = ['golf', 'hotel', 'kilo'];

function render(kind: Kind, token: string, words: string[], extra: string, mid = ''): string {
  const lead = mid ? [mid, ...words] : words;
  const body = [token, ...lead].join(' ') + extra;
  switch (kind) {
    case 'p': return body;
    case 'h': return `## ${body}`;
    case 'ul': return `- ${token}a ${lead.join(' ')}\n- ${token}b${extra}`;
    case 'code': return `\`\`\`js\n${body}\n\`\`\``;
    case 'q': return `> ${body}`;
  }
}

/** A block of one word (the token and the first word joined), for the letter edit: `tail` is "" before and "s" after. */
function renderOne(kind: Kind, token: string, word: string, tail: string): string {
  const body = `${token}${word}${tail}`;
  switch (kind) {
    case 'p': return body;
    case 'h': return `## ${body}`;
    case 'ul': return `- ${body}`;
    case 'code': return `\`\`\`js\n${body}\n\`\`\``;
    case 'q': return `> ${body}`;
  }
}

const kinds = fc.constantFrom<Kind>('p', 'p', 'h', 'ul', 'code', 'q');
const blockOf = (edits: Edit[]) => fc.record({
  kind: kinds,
  words: fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 4 }),
  edit: fc.constantFrom<Edit>(...edits),
  /** What a swap edit puts in place of the words. */
  swapped: fc.array(fc.constantFrom(...WORDS, ...NEW_WORDS), { minLength: 1, maxLength: 4 }),
});
const insertedOf = (words: string[]) => fc.record({
  kind: kinds,
  words: fc.array(fc.constantFrom(...words), { minLength: 1, maxLength: 3 }),
});
const scenarioOf = (insertWords: string[], edits: Edit[] = ['both']) => fc.record({
  base: fc.array(blockOf(edits), { minLength: 1, maxLength: 7 }),
  fates: fc.array(fc.constantFrom('keep', 'keep', 'edit', 'drop'), { minLength: 7, maxLength: 7 }),
  inserts: fc.array(fc.record({ at: fc.nat(8), block: insertedOf(insertWords) }), { maxLength: 3 }),
});
/** The suite's own generator: the same blocks, fates and inserts (the two extra fields of a block are not read). */
const scenario = scenarioOf(NEW_WORDS);
/** And an edit can leave no whole word, or swap the words. */
const hardScenario = scenarioOf([...WORDS, ...NEW_WORDS], ['both', 'both', 'letter', 'swap']);
type Scenario = typeof scenario extends fc.Arbitrary<infer T> ? T : never;

function build({ base, fates, inserts }: Scenario): { before: string; after: string } {
  const before = base.map((b, i) => (b.edit === 'letter' ? renderOne(b.kind, `k${i}x`, b.words[0]!, '') : render(b.kind, `k${i}x`, b.words, '')));
  const after: string[] = [];
  base.forEach((b, i) => {
    const fate = fates[i];
    if (fate === 'keep') after.push(before[i]!);
    else if (fate === 'edit') {
      if (b.edit === 'letter') after.push(renderOne(b.kind, `k${i}x`, b.words[0]!, 's'));
      else if (b.edit === 'swap') after.push(render(b.kind, `k${i}x`, b.swapped, ` zz${i}`, 'QQ'));
      else after.push(render(b.kind, `k${i}x`, b.words, ` zz${i}`, 'QQ'));
    }
  });
  inserts.forEach((insert, j) => {
    const { at, block: b } = insert;
    // T9.64 (reappear): an added block that holds every word of a dropped block, and more.
    const copy = (insert as { copy?: number }).copy;
    const source = copy === undefined ? undefined : base[copy];
    const text = source && fates[copy!] === 'drop' && source.kind !== 'code'
      ? render(source.kind, `k${copy}x`, [...source.words, ...b.words], '')
      : render(b.kind, `n${j}x`, b.words, '');
    after.splice(Math.min(at, after.length), 0, text);
  });
  return { before: [...before, SENTINEL].join('\n\n'), after: [...after, SENTINEL].join('\n\n') };
}

function checkScenario(s: Scenario, pickSeed: number, widened = false): void {
  const { before, after } = build(s);
  const live = docOf(before);
  const targetDoc = docOf(after);
  const target = bodyState(targetDoc);
  const expected = exportDocMarkdown(targetDoc);

  const liveState = bodyState(live);
  const targetSigs = children(target).map(stableStringify);
  const items = blockItems(live);
  expect(items.length).toBe(children(liveState).length);
  const untouched = children(liveState)
    .map((json, index) => ({ index, sig: stableStringify(json) }))
    .filter(({ sig }) => targetSigs.filter((other) => other === sig).length === 1)
    .map(({ index }) => index);
  expect(untouched.length).toBeGreaterThan(0);

  const anchors = untouched.map((index) => {
    const text = firstTextOf(live, index);
    return text ? { quote: text, anchor: anchorOn(live, text) } : null;
  }).filter((entry) => entry !== null);

  // Widened only where every scenario block is a block of its own on both sides (adjacent lists merge in markdown).
  const kept = s.base.filter((_, i) => s.fates[i] !== 'drop').length;
  const ownBlocks = items.length === s.base.length + 1 && children(target).length === kept + s.inserts.length + 1;
  s.base.forEach((b, i) => {
    // A swap edit keeps none of the block's words: nothing of it can be asked to stay.
    if (s.fates[i] !== 'edit' || b.kind === 'code' || b.edit === 'swap') return;
    if (!(widened && ownBlocks)) {
      if (s.base.filter((other) => other.kind === b.kind).length > 1) return;
      if (s.inserts.some(({ block: other }) => other.kind === b.kind)) return;
    }
    const quote = b.edit === 'letter' ? b.words[0]! : b.words.join(' ');
    anchors.push({ quote, anchor: anchorAfter(live, `k${i}x`, quote) });
  });

  const withText = untouched.filter((index) => firstTextOf(live, index) !== null);
  const peerBlock = withText[pickSeed % withText.length]!;
  const peerText = firstTextOf(live, peerBlock)!;
  const peerEdited = `${peerText.slice(0, 3)}PEER${peerText.slice(3)}`;
  const peer = fork(live);
  serverWrite(peer, 'peer', () => {
    const node = $firstText($getRoot().getChildAtIndex(peerBlock));
    node!.setTextContent(peerEdited);
  });

  reconcileBody(live, target, RESTORE);
  expect(exportDocMarkdown(live)).toBe(expected);
  for (const index of untouched) expect(items[index]!.deleted, `block ${index} keeps its item`).toBe(false);
  for (const { quote, anchor } of anchors) expect(anchorText(live, anchor)).toBe(quote);

  share(peer, live);
  share(live, peer);
  const merged = expected.replace(peerText, peerEdited);
  expect(exportDocMarkdown(live)).toBe(merged);
  expect(exportDocMarkdown(peer)).toBe(merged);
}

const PINS = {
  A: { seed: -1728704967, path: '34:3:2:5:5:7:7:7:9:9:11:12:12:12:12:16:15:14:14:14:14:17:17:17:17:9:12:12' },
  B: { seed: -462135419, path: '21:2:2:5:4:6:4:4:4:6:5:5:7:2:6:6:6' },
  C: { seed: -1982442235, path: '15:3:2:2:4:4:4:7:4:7:5:5:7:7:9:8:10:10:10' },
} as const;

const shape = (s: Scenario) => ({
  base: s.base.map((b, i) => `${b.kind}:${b.words.join('+')}:${s.fates[i]}${s.fates[i] === 'edit' && b.edit !== 'both' ? `(${b.edit}${b.edit === 'swap' ? `>${b.swapped.join('+')}` : ''})` : ''}`).join(' '),
  inserts: s.inserts.map(({ at, block: b }) => `${at}:${b.kind}:${b.words.join('+')}`).join(' '),
});

describe('PROBE T9.58f pairing: the property', () => {
  it('PROBE-SEEDS: the three recorded seeds, pinned, under every pairing', () => {
    // The pins are paths through the suite's own arbitrary, so they are replayed against that exact arbitrary.
    const block = fc.record({ kind: kinds, words: fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 4 }) });
    const suite = fc.record({
      base: fc.array(block, { minLength: 1, maxLength: 7 }),
      fates: fc.array(fc.constantFrom('keep', 'keep', 'edit', 'drop'), { minLength: 7, maxLength: 7 }),
      inserts: fc.array(fc.record({ at: fc.nat(8), block: insertedOf(NEW_WORDS) }), { maxLength: 3 }),
    }).map((s) => ({ ...s, base: s.base.map((b) => ({ ...b, edit: 'both' as Edit, swapped: [] as string[] })) }));
    for (const name of ['A', 'B', 'C'] as const) {
      for (const config of CONFIGS) {
        const out = under(config, () => fc.check(fc.property(suite, fc.nat(), (s, pick) => checkScenario(s, pick)), { ...PINS[name], endOnFailure: true, numRuns: 40 })) as unknown as Record<string, unknown>;
        const example = out.counterexample as [Scenario, number] | null;
        say('SEED', {
          seed: name, config: config.name, failed: out.failed, numRuns: out.numRuns,
          error: String((out.errorInstance as Error | undefined)?.message ?? out.error ?? '').split('\n')[0]!.slice(0, 120),
          ...(example ? shape(example[0]) : {}),
        });
      }
    }
  }, 600_000);

  it('PROBE-RATE: how often 40 cases from one seed fail, per pairing and per generator', () => {
    const seeds = Number(process.env.PROBE_RATE_SEEDS ?? 300);
    const from = Number(process.env.PROBE_RATE_FROM ?? 1);
    const wanted = (process.env.PROBE_RATE_VARIANTS || 'suite,widened,shared,hard,reappear').split(',');
    const block = fc.record({ kind: kinds, words: fc.array(fc.constantFrom(...WORDS), { minLength: 1, maxLength: 4 }) });
    const suite = fc.record({
      base: fc.array(block, { minLength: 1, maxLength: 7 }),
      fates: fc.array(fc.constantFrom('keep', 'keep', 'edit', 'drop'), { minLength: 7, maxLength: 7 }),
      inserts: fc.array(fc.record({ at: fc.nat(8), block: insertedOf(NEW_WORDS) }), { maxLength: 3 }),
    }).map((s) => ({ ...s, base: s.base.map((b) => ({ ...b, edit: 'both' as Edit, swapped: [] as string[] })) })) as fc.Arbitrary<Scenario>;
    const sharedSuite = fc.record({
      base: fc.array(block, { minLength: 1, maxLength: 7 }),
      fates: fc.array(fc.constantFrom('keep', 'keep', 'edit', 'drop'), { minLength: 7, maxLength: 7 }),
      inserts: fc.array(fc.record({ at: fc.nat(8), block: insertedOf([...WORDS, ...NEW_WORDS]) }), { maxLength: 3 }),
    }).map((s) => ({ ...s, base: s.base.map((b) => ({ ...b, edit: 'both' as Edit, swapped: [] as string[] })) })) as fc.Arbitrary<Scenario>;
    const reappear = fc.record({
      base: fc.array(block, { minLength: 1, maxLength: 7 }),
      fates: fc.array(fc.constantFrom('keep', 'keep', 'edit', 'drop'), { minLength: 7, maxLength: 7 }),
      inserts: fc.array(fc.record({ at: fc.nat(8), block: insertedOf(NEW_WORDS), copy: fc.nat(6) }), { maxLength: 3 }),
    }).map((s) => ({ ...s, base: s.base.map((b) => ({ ...b, edit: 'both' as Edit, swapped: [] as string[] })) })) as unknown as fc.Arbitrary<Scenario>;
    const variants: Array<[key: string, name: string, arbitrary: fc.Arbitrary<Scenario>, widened: boolean]> = [
      ['reappear', 'a dropped block whose words all reappear in an added one, every edited block checked', reappear, true],
      ['suite', 'the suite as it is', suite, false],
      ['widened', 'the suite, every edited block checked', suite, true],
      ['shared', 'shared words, every edited block checked', sharedSuite, true],
      ['hard', 'shared words, letter and swap edits, every edited block checked', hardScenario, true],
    ];
    for (const config of CONFIGS) {
      for (const [key, variant, arbitrary, widened] of variants) {
        if (!wanted.includes(key)) continue;
        const started = Date.now();
        let failed = 0;
        let cases = 0;
        const messages: Record<string, number> = {};
        const examples: unknown[] = [];
        under(config, () => {
          const property = fc.property(arbitrary, fc.nat(), (s, pick) => checkScenario(s, pick, widened));
          for (let k = from; k < from + seeds; k++) {
            const out = fc.check(property, { seed: k * 7919, numRuns: 40, endOnFailure: true }) as unknown as Record<string, unknown>;
            cases += Number(out.numRuns);
            if (!out.failed) continue;
            failed += 1;
            const message = String((out.errorInstance as Error | undefined)?.message ?? out.error ?? '').split('\n')[0]!.slice(0, 100);
            const kind = message.replace(/'[^']*'/g, "'<words>'").replace(/"[^"]*"/g, '"<text>"');
            messages[kind] = (messages[kind] ?? 0) + 1;
            const example = out.counterexample as [Scenario, number];
            if (examples.length < 8) examples.push({ seed: out.seed, path: out.counterexamplePath, message, ...shape(example[0]) });
          }
        });
        say('RATE', { config: config.name, variant, from, seeds, failed, cases, messages, ms: Date.now() - started, examples });
      }
    }
  }, 3_000_000);
});

// ---------------------------------------------------------------------------------------------------------------
// Ordinary arrangements over real prose (this repository's own documents), each with one right answer: a block the
// write only edits, with unrelated blocks dropped on one side of it and added on the other. Through the real
// reconcile, per pairing: how often the edited block keeps its item, and how often it does today and no longer would.
// ---------------------------------------------------------------------------------------------------------------
describe('PROBE T9.58f pairing: ordinary arrangements over prose', () => {
  it('PROBE-CORPUS: an edited block crossed by unrelated blocks, per pairing', () => {
    const clean = (text: string) => {
      const out = text.replace(/[^\p{L}\p{N} .,;:'-]/gu, ' ').replace(/\s+/g, ' ').trim();
      return /^[\p{L}]/u.test(out) ? out : `Note ${out}`;
    };
    const sentences: string[] = [];
    const headings: string[] = [];
    for (const path of ['PRODUCT.md', 'docs/ARCHITECTURE.md']) {
      let fenced = false;
      for (const raw of readFileSync(path, 'utf8').split('\n')) {
        if (raw.startsWith('```')) { fenced = !fenced; continue; }
        if (fenced || raw.startsWith('|') || !raw.trim()) continue;
        if (raw.startsWith('#')) { headings.push(clean(raw.replace(/^#+\s*/, ''))); continue; }
        for (const sentence of raw.replace(/^\s*(?:[-*]|\d+\.)\s+/, '').split(/(?<=[.!?])\s+/)) {
          const count = (sentence.match(/[\p{L}\p{N}]+/gu) ?? []).length;
          if (count >= 6 && count <= 30 && !sentence.trim().startsWith('[')) sentences.push(clean(sentence));
        }
      }
    }
    const lines = [...new Set(sentences)];
    const titles = [...new Set(headings)].filter((title) => (title.match(/[\p{L}\p{N}]+/gu) ?? []).length >= 1);
    const vocabulary = [...new Set(lines.flatMap((line) => line.match(/[\p{L}]{3,}/gu) ?? []))];
    let state = Number(process.env.PROBE_CORPUS_SEED ?? 20261129) >>> 0;
    const rnd = (n: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 4294967296) * n);
    };
    const pick = <T,>(list: T[]): T => list[rnd(list.length)]!;
    const W = /[\p{L}\p{N}]+/gu;
    const edit = (text: string, how: string): string | null => {
      const m = [...text.matchAll(W)];
      if (!m.length) return null;
      const put = (k: number, word: string) => text.slice(0, m[k]!.index) + word + text.slice(m[k]!.index + m[k]![0].length);
      if (how === 'add') return `${text} revised`;
      if (how === 'drop') return m.length < 2 ? null : text.slice(0, m[m.length - 1]!.index).trimEnd().replace(/[ ,;:'-]+$/, '');
      if (how === 'replace') return put(rnd(m.length), pick(vocabulary));
      if (how === 'typo') {
        const k = rnd(m.length);
        const word = m[k]![0];
        if (word.length < 3) return null;
        const at = 1 + rnd(word.length - 2);
        return put(k, word.slice(0, at) + word[at + 1] + word[at] + word.slice(at + 2));
      }
      if (how === 'plural') return put(m.length - 1, `${m[m.length - 1]![0]}s`);
      if (how === 'ends') return `Draft ${text.charAt(0).toLowerCase()}${text.slice(1)} to confirm`;
      if (how === 'r20' || how === 'r40' || how === 'r60') {
        const share = Number(how.slice(1)) * 10;
        let out = text;
        for (let k = m.length - 1; k >= 0; k--) if (rnd(1000) < share) out = out.slice(0, m[k]!.index) + pick(vocabulary) + out.slice(m[k]!.index + m[k]![0].length);
        return out;
      }
      if (how === 'cut') {
        if (m.length < 6) return null;
        const n = Math.floor(m.length * 0.3);
        const start = rnd(m.length - n);
        return (text.slice(0, m[start]!.index) + text.slice(m[start + n]!.index)).trim();
      }
      return null;
    };
    const perClass = Number(process.env.PROBE_CORPUS_N ?? 12);
    const tally = new Map<string, { n: number; right: Record<string, number>; lost: Record<string, number>; won: Record<string, number>; examples: unknown[] }>();
    const corpusForms = (process.env.PROBE_CORPUS_FORMS || 'restore').split(',');
    const run = (name: string, before: string[], after: string[], truth: number, lands: number) => {
      for (const form of corpusForms) runIn(form, name, before, after, truth, lands);
    };
    const runIn = (form: string, name0: string, before: string[], after: string[], truth: number, lands: number) => {
      const name = `${form}: ${name0}`;
      const live0 = docOf(before.join('\n\n'));
      const target0 = docOf(after.join('\n\n'));
      // Only arrangements that import as one block a line, so the block that must stay is the one counted.
      if (blockItems(live0).length !== before.length || blockItems(target0).length !== after.length) return;
      const row = tally.get(name) ?? { n: 0, right: {}, lost: {}, won: {}, examples: [] };
      tally.set(name, row);
      row.n += 1;
      let today = false;
      for (const config of CONFIGS) {
        const ok = under(config, () => {
          const live = docOf(before.join('\n\n'));
          const items = blockItems(live);
          try {
            if (form === 'push') {
              const outcome = landPush(live, NOTE, { base: exportDocMarkdown(live, NOTE), newText: `${after.join('\n\n')}\n`, force: true }, 'test-push');
              if (!outcome.ok) return false;
              return exportDocMarkdown(live, NOTE) === exportDocMarkdown(target0, NOTE) && blockItems(live).indexOf(items[truth]!) === lands;
            }
            reconcileBody(live, bodyState(docOf(after.join('\n\n'))), RESTORE);
          } catch {
            return false;
          }
          // Right: the target landed and the edited block's own item now holds its edited text (not another block's).
          return exportDocMarkdown(live) === exportDocMarkdown(target0) && blockItems(live).indexOf(items[truth]!) === lands;
        });
        if (config.name === 'stock') today = ok;
        if (ok) row.right[config.name] = (row.right[config.name] ?? 0) + 1;
        if (today && !ok) {
          row.lost[config.name] = (row.lost[config.name] ?? 0) + 1;
          if (row.examples.length < 3) row.examples.push({ config: config.name, before, after });
        }
        if (!today && ok) row.won[config.name] = (row.won[config.name] ?? 0) + 1;
      }
    };
    const parts = (process.env.PROBE_CORPUS_PARTS || 'ordinary,short').split(',');
    // T9.64: a short line dropped beside an edited block, with and without an added block on the other side.
    const LABELS = ['Next steps', 'Notes', 'To do', 'Thanks', 'Summary', 'Open questions', 'Background', 'Action items', 'Decisions', 'Risks', 'Timeline', 'Owners',
      'Status', 'Questions', 'Follow up', 'Agenda', 'Goals', 'Budget', 'Update', 'Context', 'Ideas', 'Done', 'Draft', 'Links'];
    if (parts.includes('short')) {
      const shortOf = (kind: string, base: string): string | null => {
        if (kind === 'label') return pick(LABELS);
        if (kind === 'heading words') {
          const words = pick(titles).match(W) ?? [];
          const out = words.slice(0, 1 + rnd(2)).join(' ');
          return /^[\p{L}]/u.test(out) ? out : null;
        }
        const words = base.match(W) ?? [];
        if (words.length < 3) return null;
        const k = rnd(words.length - 1);
        const out = `${words[k]} ${words[k + 1]}`;
        return /^[\p{L}]/u.test(out) ? out.charAt(0).toUpperCase() + out.slice(1) : null;
      };
      for (const size of [1, 3]) {
        const paragraphs: string[] = [];
        for (let k = 0; k + size <= lines.length; k += size) paragraphs.push(lines.slice(k, k + size).join(' '));
        const adds: string[][] = [1, 3, 6].map((n) => { const out: string[] = []; for (let k = 0; k + n <= lines.length; k += n) out.push(lines.slice(k, k + n).join(' ')); return out; });
        for (const kind of ['label', 'heading words', 'own words']) {
          for (const how of ['replace', 'typo', 'r20', 'cut']) {
            for (const added of [0, 1, 3, 6]) {
              for (let t = 0; t < perClass; t++) {
                const base = pick(paragraphs);
                const edited = edit(base, how);
                const line = shortOf(kind, base);
                if (!edited || edited === base || !line || line === base) continue;
                const add = added ? pick(adds[[1, 3, 6].indexOf(added)]!) : null;
                if (add === base || add === edited) continue;
                const above = rnd(2) === 0;
                const before = above ? [line, base, SENTINEL] : [base, line, SENTINEL];
                const after = add ? (above ? [edited, add, SENTINEL] : [add, edited, SENTINEL]) : [edited, SENTINEL];
                run(`short: ${kind} dropped beside a paragraph (${size}) ${how}, ${added ? `a paragraph of ${added} added` : 'nothing added'}`, before, after, above ? 1 : 0, add && !above ? 1 : 0);
              }
            }
          }
        }
      }
      // An edited heading crossed by a dropped short line and an added paragraph.
      for (const added of [1, 3, 6]) {
        const adds: string[] = [];
        for (let k = 0; k + added <= lines.length; k += added) adds.push(lines.slice(k, k + added).join(' '));
        for (const kind of ['label', 'heading words']) {
          for (const how of ['add', 'drop', 'replace', 'typo', 'plural']) {
            for (let t = 0; t < perClass; t++) {
              let title = pick(titles);
              if (!/^[\p{L}]/u.test(title)) title = `Note ${title}`;
              const edited = edit(title, how);
              const line = shortOf(kind, title);
              if (!edited || edited === title || !line) continue;
              const add = pick(adds);
              const above = rnd(2) === 0;
              const before = above ? [line, `## ${title}`, SENTINEL] : [`## ${title}`, line, SENTINEL];
              const after = above ? [`## ${edited}`, add, SENTINEL] : [add, `## ${edited}`, SENTINEL];
              run(`short: a heading ${how} crossed by a ${kind} line dropped and a paragraph of ${added} added`, before, after, above ? 1 : 0, above ? 0 : 1);
            }
          }
        }
      }
    }
    for (const size of parts.includes('ordinary') ? [1, 3, 6] : []) {
      const paragraphs: string[] = [];
      for (let k = 0; k + size <= lines.length; k += size) paragraphs.push(lines.slice(k, k + size).join(' '));
      const two = (): [string, string] => {
        const a = pick(paragraphs);
        let b = pick(paragraphs);
        while (b === a) b = pick(paragraphs);
        return [a, b];
      };
      // A short heading edited; one unrelated paragraph dropped on one side of it, another added on the other.
      for (const how of ['add', 'drop', 'replace', 'typo', 'plural']) {
        for (const cut of [0, 2, 1]) {
          for (let t = 0; t < perClass; t++) {
            let title = pick(titles);
            if (cut) title = (title.match(W) ?? ['Plan']).slice(0, cut).join(' ');
            if (!/^[\p{L}]/u.test(title)) title = `Note ${title}`;
            const edited = edit(title, how);
            if (!edited || edited === title) continue;
            const [a, b] = two();
            const above = rnd(2) === 0;
            for (const asLine of [false, true]) {
              const mark = asLine ? '' : '## ';
              const before = above ? [a, `${mark}${title}`, SENTINEL] : [`${mark}${title}`, a, SENTINEL];
              const after = above ? [`${mark}${edited}`, b, SENTINEL] : [b, `${mark}${edited}`, SENTINEL];
              run(`${asLine ? 'a one-line paragraph' : 'a heading'} (${cut ? `${cut} word${cut > 1 ? 's' : ''}` : 'as written'}) ${how}; paragraphs of ${size}`, before, after, above ? 1 : 0, above ? 0 : 1);
            }
          }
        }
      }
      // An edited paragraph; unrelated paragraphs dropped above it and added below it.
      for (const how of ['ends', 'r20', 'r40', 'r60', 'cut']) {
        for (const crossing of [1, 2]) {
          for (let t = 0; t < perClass; t++) {
            const base = pick(paragraphs);
            const edited = edit(base, how);
            if (!edited || edited === base) continue;
            const drops = Array.from({ length: crossing }, () => pick(paragraphs));
            const adds = Array.from({ length: crossing }, () => pick(paragraphs));
            if ([...drops, ...adds].includes(base) || drops.some((drop) => adds.includes(drop)) || new Set(drops).size !== crossing || new Set(adds).size !== crossing) continue;
            run(`a paragraph ${how}, ${crossing} crossing; paragraphs of ${size}`, [...drops, base, SENTINEL], [edited, ...adds, SENTINEL], crossing, 0);
          }
        }
      }
    }
    const names = CONFIGS.map((config) => config.name);
    const total = { n: 0, right: {} as Record<string, number>, lost: {} as Record<string, number>, won: {} as Record<string, number> };
    for (const [name, row] of tally) {
      say('CORPUS', { class: name, n: row.n, right: names.map((c) => row.right[c] ?? 0), rightTodayWrongWithIt: names.map((c) => row.lost[c] ?? 0), examples: row.examples });
      total.n += row.n;
      for (const c of names) {
        total.right[c] = (total.right[c] ?? 0) + (row.right[c] ?? 0);
        total.lost[c] = (total.lost[c] ?? 0) + (row.lost[c] ?? 0);
        total.won[c] = (total.won[c] ?? 0) + (row.won[c] ?? 0);
      }
    }
    say('CORPUS-TOTAL', { configs: names, sentences: lines.length, headings: titles.length, ...total });
  }, 3_000_000);
});
